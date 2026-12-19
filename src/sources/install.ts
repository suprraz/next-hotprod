import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as tar from "tar";
import { checkFileList, eachFile, hashFile, type FileEntry, type FileList } from "../files.ts";
import { ID, verifyEnvelope, type Manifest } from "../manifest.ts";
import type { Offer, TrustOptions } from "./types.ts";

const MAX_UNSIGNED_TARBALL = 2 * 1024 ** 3;

/** Out of space, out of file handles, read-only disk: this machine's problem, whatever is unpacked. */
const MACHINE_ERRORS = new Set(["ENOSPC", "EDQUOT", "EROFS", "EMFILE", "ENFILE"]);
/** Before unpacking, a folder we can't write is also this machine's problem. */
const SETUP_ERRORS = new Set([...MACHINE_ERRORS, "EACCES", "EPERM"]);
const local = Symbol("local");

/**
 * True for an install error that is not the release's fault: this machine (disk full, unwritable
 * folder) or the network (timeout, reset, 5xx). The engine never counts those toward marking a release bad. During unpacking, EACCES
 * can come from the archive's own modes, so it counts there.
 */
export function isLocalError(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { [local]?: boolean })[local] === true;
}

function tagLocal(e: unknown, codes: Set<string>) {
  const code = (e as { code?: unknown })?.code;
  if (typeof code === "string" && codes.has(code) && typeof e === "object") Object.assign(e as object, { [local]: true });
  return e;
}

/** Written beside server.js when a signed release is unpacked, so a restart still knows its commit. */
export const RELEASE_INFO = ".hotprod-release.json";

export interface ReleaseInfo {
  id: string;
  version?: number;
  commit?: string;
}

function releaseInfo(m: Partial<Manifest>): ReleaseInfo {
  return { id: m.id!, version: m.version, commit: m.commit };
}

/** What a release folder says about itself, if anything. */
export function readReleaseInfo(dir: string): ReleaseInfo | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, RELEASE_INFO), "utf8")) as ReleaseInfo;
  } catch {
    return undefined;
  }
}

/** Opens a file published with the release: `<id>.tgz`, `<id>.files.json`, `<id>.delta.tgz`. */
export type OpenAsset = (name: string) => Promise<Readable>;

export interface InstallOptions {
  /**
   * Folders whose files may be reused: a file with the same path, size and sha256 is hardlinked
   * (or copied, across filesystems or when its mode differs) instead of downloaded. Typically the
   * live release, the last good one and the baked app.
   */
  reuse?: string[];
  /**
   * A folder to run as is when it already holds every file of the release, byte for byte (extra
   * files are fine): the baked app at boot. Then nothing is written and that folder is returned.
   */
  asIs?: string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * Turn a `release.json` text into an Offer, or throw. This is the one place a signed source turns
 * bytes from the network into something the engine will run: signature, app and expiry are checked
 * here; the downloads' hashes when it is installed.
 */
export async function verifiedOffer(text: string, trust: TrustOptions, open: OpenAsset): Promise<Offer> {
  const m = await verifyEnvelope(text, trust);
  return {
    id: m.id,
    version: m.version,
    activateAt: m.activateAt,
    skew: m.skew,
    commit: m.commit,
    install: (root, opts) => installRelease(root, m, open, opts),
  };
}

/** Network trouble or a slow server: retried later, never the release's fault. */
const NET_ERRORS = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "EHOSTUNREACH"]);
function transient(e: unknown): boolean {
  const err = e as { name?: string; code?: string; status?: number; cause?: { code?: string; name?: string } } | undefined;
  if (!err || typeof err !== "object") return false;
  if (err.name === "TimeoutError" || err.name === "AbortError" || err.cause?.name === "TimeoutError") return true;
  if (typeof err.status === "number") return err.status >= 500 || err.status === 429 || err.status === 401 || err.status === 403; // rate limit or access, not the release
  const code = err.code ?? err.cause?.code;
  return typeof code === "string" && (NET_ERRORS.has(code) || code.startsWith("UND_ERR_"));
}
/**
 * A 401 or 403 for one file: hosts such as S3 answer 403 for a missing object, so for an optional
 * file (the file list, the delta) it means "use the full tarball", not "retry later".
 */
function refused(e: unknown): boolean {
  const status = (e as { status?: unknown } | undefined)?.status;
  return status === 401 || status === 403;
}
function tagTransient(e: unknown) {
  if (transient(e)) Object.assign(e as object, { [local]: true });
  return e;
}

/**
 * Stream `open()` into `file`, checking the signed size and sha256 (or, unsigned, `limit`) on the
 * way. A slow or broken connection is tagged as not the release's fault.
 */
async function download(open: () => Promise<Readable>, file: string, what: string, expected?: { sha256: string; size: number }, limit = MAX_UNSIGNED_TARBALL) {
  const hash = crypto.createHash("sha256");
  let size = 0;
  const max = expected?.size ?? limit;
  let tooBig = false;
  try {
    await pipeline(
      await open(),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const c of chunks) {
          size += c.length;
          if (size > max) {
            tooBig = true;
            throw new Error(`${what} is larger than ${max} bytes`);
          }
          hash.update(c);
          yield c;
        }
      },
      fs.createWriteStream(file),
    );
  } catch (e) {
    throw tooBig ? e : tagLocal(tagTransient(e), MACHINE_ERRORS);
  }
  if (expected) {
    if (size !== expected.size) throw new Error(`${what}: size ${size}, manifest says ${expected.size}`);
    if (hash.digest("hex") !== expected.sha256) throw new Error(`${what}: sha256 mismatch`);
  }
}

/** A signed release: from its file list, reusing what is on disk, else the whole tarball. */
async function installRelease(root: string, m: Manifest, open: OpenAsset, opts: InstallOptions = {}): Promise<string> {
  const full = () => installTarball(root, m.id, () => open(`${m.id}.tgz`), m);
  if (!m.files) return full();
  const dest = path.join(root, m.id);
  if (fs.existsSync(path.join(dest, "server.js"))) return dest;
  await fs.promises.mkdir(root, { recursive: true }).catch((e) => {
    throw tagLocal(e, SETUP_ERRORS);
  });
  const stamp = `${process.pid}-${Date.now()}`;
  let list: FileList;
  const listFile = path.join(root, `${m.id}.files.json.partial-${stamp}`);
  try {
    await download(() => open(`${m.id}.files.json`), listFile, `release ${m.id} file list`, m.files);
    list = checkFileList(await fs.promises.readFile(listFile, "utf8"), m.id);
  } catch (e) {
    if (isLocalError(e) && !refused(e)) throw e;
    opts.log?.("file list unusable; downloading the whole release", { release: m.id, err: String(e) });
    return full();
  } finally {
    await fs.promises.rm(listFile, { force: true }).catch(() => {});
  }
  if (opts.asIs && (await holdsRelease(opts.asIs, list))) {
    opts.log?.("release matches the app in the image; running it as is", { release: m.id, files: list.entries.length });
    return opts.asIs;
  }
  return assemble(root, m, list, open, opts, stamp);
}

/** True if every entry of `list` is in `dir` with the same type, size and sha256 (or link target). */
async function holdsRelease(dir: string, list: FileList): Promise<boolean> {
  const differs = new Error("differs");
  try {
    // Cheap checks first, so a different release costs a few lstat calls, not a full read.
    await eachFile(list.entries, (e) => {
      const st = fs.lstatSync(path.join(dir, e.path));
      const ok =
        e.type === "dir" ? st.isDirectory() :
        e.type === "symlink" ? st.isSymbolicLink() && fs.readlinkSync(path.join(dir, e.path)) === e.link :
        st.isFile() && st.size === e.size;
      if (!ok) throw differs;
    });
    await eachFile(list.entries, async (e) => {
      if (e.type === "file" && (await hashFile(path.join(dir, e.path), e.size)) !== e.sha256) throw differs;
    });
    return true;
  } catch {
    return false;
  }
}

const TAR_FILE_TYPES = new Set(["File", "OldFile", "ContiguousFile"]);

/**
 * Build `<root>/<id>` from its file list: reuse matching files from `opts.reuse`, take the rest
 * from the delta tarball if it has them all, else from the full one, and check every file's
 * sha256 before the folder is renamed into place. Only paths in the list are written.
 */
async function assemble(root: string, m: Manifest, list: FileList, open: OpenAsset, opts: InstallOptions, stamp: string): Promise<string> {
  const t0 = Date.now();
  const dest = path.join(root, m.id);
  const tmp = `${dest}.partial-${stamp}`;
  const reuse = [...new Set((opts.reuse ?? []).map((d) => path.resolve(d)))].filter((d) => d !== path.resolve(dest) && fs.existsSync(d));
  const stats = { linked: 0, copied: 0, downloaded: 0, from: "none" };
  /** sha256 -> a path in tmp with that content, for duplicates. */
  const have = new Map<string, string>();
  const isMachine = (e: unknown) => MACHINE_ERRORS.has((e as { code?: string })?.code ?? "");
  const files = list.entries.filter((e) => e.type === "file");

  /**
   * Put `e` in place from a file on disk with the same path, if one matches its hash. Synchronous
   * calls (see eachFile): a hardlink and one read per file.
   */
  async function reuseOne(e: FileEntry): Promise<boolean> {
    const dst = path.join(tmp, e.path);
    for (const d of reuse) {
      const src = path.join(d, e.path);
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(src);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size !== e.size) continue;
      let linked = false;
      try {
        // A hardlink shares the inode, so only when the mode is already right. Files the app
        // rewrites in place (ISR pages) then change in every release sharing them; the next
        // install re-hashes and fetches any that no longer match.
        if ((st.mode & 0o777) === e.mode) {
          try {
            fs.linkSync(src, dst);
            linked = true;
          } catch (err) {
            if (isMachine(err)) throw err; // else other filesystem, too many links, not allowed: copy
          }
        }
        if (!linked) fs.copyFileSync(src, dst);
        if ((await hashFile(dst, e.size)) === e.sha256) {
          if (!linked) fs.chmodSync(dst, e.mode!);
          linked ? stats.linked++ : stats.copied++;
          have.set(e.sha256!, dst);
          return true;
        }
      } catch (err) {
        if (isMachine(err)) throw err;
      }
      fs.rmSync(dst, { force: true });
    }
    return false;
  }

  /** Download one tarball, unpack only `wanted`, and return the entries still missing. */
  async function fetchInto(name: string, expected: { sha256: string; size: number }, wanted: FileEntry[]): Promise<FileEntry[]> {
    const tgz = path.join(root, `${name}.partial-${stamp}`);
    try {
      await download(() => open(name), tgz, `release ${m.id} ${name}`, expected);
      const want = new Set(wanted.map((e) => e.path));
      // node-tar, strict, owners never applied; only files the list asks for are written, into
      // folders made from the list, before any symlink exists.
      await tar.extract({
        file: tgz,
        cwd: tmp,
        preserveOwner: false,
        strict: true,
        filter: (p, entry) => TAR_FILE_TYPES.has((entry as { type?: string }).type ?? "") && want.has(p.replace(/^(\.\/)+/, "")),
      });
    } finally {
      await fs.promises.rm(tgz, { force: true }).catch(() => {});
    }
    const left: FileEntry[] = [];
    await eachFile(wanted, async (e) => {
      const dst = path.join(tmp, e.path);
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(dst);
      } catch {}
      if (st?.isFile() && st.size === e.size) {
        if ((st.mode & 0o600) !== 0o600) fs.chmodSync(dst, 0o600); // readable whatever mode the archive gave it
        if ((await hashFile(dst, e.size)) === e.sha256) {
          if ((st.mode & 0o777) !== e.mode || (st.mode & 0o600) !== 0o600) fs.chmodSync(dst, e.mode!);
          stats.downloaded++;
          have.set(e.sha256!, dst);
          return;
        }
      }
      if (st) fs.rmSync(dst, { recursive: true, force: true });
      left.push(e);
    });
    // Same content at another path (a duplicate, or a hardlink inside the tarball).
    const still: FileEntry[] = [];
    for (const e of left) {
      const twin = have.get(e.sha256!);
      if (twin) {
        const dst = path.join(tmp, e.path);
        await fs.promises.copyFile(twin, dst);
        if ((await hashFile(dst, e.size)) === e.sha256) {
          await fs.promises.chmod(dst, e.mode!);
          stats.downloaded++;
          continue;
        }
        await fs.promises.rm(dst, { force: true });
      }
      still.push(e);
    }
    return still;
  }

  let filling = false;
  try {
    await fs.promises.mkdir(tmp);
    // From here on, EACCES can come from the release's own modes, so it counts against it.
    filling = true;
    // Parents come before children in a checked list. Modes are set at the end, so a read-only
    // folder in the release doesn't stop us filling it.
    await eachFile(list.entries, (e) => {
      if (e.type === "dir") fs.mkdirSync(path.join(tmp, e.path), { mode: 0o700 });
    });
    const missing: FileEntry[] = [];
    await eachFile(files, async (e) => {
      if (!(await reuseOne(e))) missing.push(e);
    });
    let left = missing;
    if (left.length && m.delta && left.every((e) => e.delta)) {
      try {
        left = await fetchInto(`${m.id}.delta.tgz`, m.delta, left);
        stats.from = "delta";
      } catch (e) {
        if ((isLocalError(e) && !refused(e)) || isMachine(e)) throw e;
        opts.log?.("delta unusable; using the full tarball", { release: m.id, err: String(e) });
      }
    }
    if (left.length) {
      left = await fetchInto(`${m.id}.tgz`, m, left);
      stats.from = stats.from === "delta" ? "delta+full" : "full";
    }
    if (left.length) throw new Error(`release ${m.id}: ${left.length} files missing or not matching their signed sha256, e.g. ${left[0].path}`);
    await eachFile(list.entries, (e) => {
      if (e.type === "symlink") fs.symlinkSync(e.link!, path.join(tmp, e.path));
    });
    await eachFile([...list.entries].reverse(), (e) => {
      if (e.type === "dir" && e.mode !== 0o700) fs.chmodSync(path.join(tmp, e.path), e.mode!);
    });
    await fs.promises.writeFile(path.join(tmp, RELEASE_INFO), JSON.stringify(releaseInfo(m)));
    await fs.promises.rm(dest, { recursive: true, force: true });
    await fs.promises.rename(tmp, dest);
    opts.log?.("release installed", { release: m.id, files: files.length, ...stats, ms: Date.now() - t0 });
    return dest;
  } catch (e) {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw tagLocal(e, filling ? MACHINE_ERRORS : SETUP_ERRORS);
  }
}

/**
 * Unpack `<id>.tgz` into `<root>/<id>` and return that folder (reused if already there).
 * With `expected`, the whole download is checked against the signed sha256 and size before `tar`
 * sees a byte of it. Without it (unsigned channels) the source's own access control is the trust.
 */
export async function installTarball(
  root: string,
  id: string,
  open: () => Promise<Readable>,
  expected?: Pick<Manifest, "sha256" | "size"> & Partial<Manifest>,
): Promise<string> {
  if (!ID.test(id)) throw new Error(`bad release id ${id}`);
  const dest = path.join(root, id);
  if (fs.existsSync(path.join(dest, "server.js"))) return dest;
  await fs.promises.mkdir(root, { recursive: true }).catch((e) => {
    throw tagLocal(e, SETUP_ERRORS);
  });
  const stamp = `${process.pid}-${Date.now()}`;
  const tgz = path.join(root, `${id}.tgz.partial-${stamp}`);
  const tmp = `${dest}.partial-${stamp}`;
  let unpacking = false;
  try {
    await download(open, tgz, `release ${id}`, expected);
    await fs.promises.mkdir(tmp, { recursive: true });
    unpacking = true;
    // node-tar, not the tar binary: slim images (distroless, App Runner) have none. It refuses
    // absolute paths, `..` and writes through symlinks; strict turns a corrupt archive into an error.
    await tar.extract({ file: tgz, cwd: tmp, preserveOwner: false, strict: true });
    if (!fs.existsSync(path.join(tmp, "server.js"))) throw new Error(`release ${id} has no server.js`);
    if (expected) await fs.promises.writeFile(path.join(tmp, RELEASE_INFO), JSON.stringify(releaseInfo({ ...expected, id })));
    await fs.promises.rm(dest, { recursive: true, force: true });
    await fs.promises.rename(tmp, dest);
    return dest;
  } catch (e) {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw tagLocal(e, unpacking ? MACHINE_ERRORS : SETUP_ERRORS);
  } finally {
    await fs.promises.rm(tgz, { force: true }).catch(() => {});
  }
}

/** Delete unpacked releases in `root` other than the ones named (and leave state files alone). */
export async function prune(root: string, keep: string[]) {
  const names = await fs.promises.readdir(root).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((n) => !keep.includes(n) && !n.includes(".partial-") && !n.endsWith(".json"))
      .map((n) => fs.promises.rm(path.join(root, n), { recursive: true, force: true })),
  );
}
