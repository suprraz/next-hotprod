import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as tar from "tar";
import { ID, verifyEnvelope, type Manifest } from "../manifest.ts";
import type { Offer, TrustOptions } from "./types.ts";

const MAX_UNSIGNED_TARBALL = 2 * 1024 ** 3;

/** Out of space, out of file handles, read-only disk: this machine's problem, whatever is unpacked. */
const MACHINE_ERRORS = new Set(["ENOSPC", "EDQUOT", "EROFS", "EMFILE", "ENFILE"]);
/** Before unpacking, a folder we can't write is also this machine's problem. */
const SETUP_ERRORS = new Set([...MACHINE_ERRORS, "EACCES", "EPERM"]);
const local = Symbol("local");

/**
 * True for an install error caused by this machine (disk full, unwritable folder), not by the
 * release. The engine never counts those toward marking a release bad. During unpacking, EACCES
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

/**
 * Turn a `release.json` text into an Offer, or throw. This is the one place a signed source turns
 * bytes from the network into something the engine will run: signature, app and expiry are checked
 * here; the tarball's hash and size when it is installed.
 */
export async function verifiedOffer(text: string, trust: TrustOptions, openTarball: (id: string) => Promise<Readable>): Promise<Offer> {
  const m = await verifyEnvelope(text, trust);
  return {
    id: m.id,
    version: m.version,
    activateAt: m.activateAt,
    skew: m.skew,
    commit: m.commit,
    install: (root) => installTarball(root, m.id, () => openTarball(m.id), m),
  };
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
    const hash = crypto.createHash("sha256");
    let size = 0;
    const limit = expected?.size ?? MAX_UNSIGNED_TARBALL;
    await pipeline(
      await open(),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const c of chunks) {
          size += c.length;
          if (size > limit) throw new Error(`release ${id} is larger than ${limit} bytes`);
          hash.update(c);
          yield c;
        }
      },
      fs.createWriteStream(tgz),
    );
    if (expected) {
      if (size !== expected.size) throw new Error(`release ${id}: size ${size}, manifest says ${expected.size}`);
      if (hash.digest("hex") !== expected.sha256) throw new Error(`release ${id}: sha256 mismatch`);
    }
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
