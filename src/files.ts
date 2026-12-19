import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

/**
 * The file list of a release, `<id>.files.json`: every path in the release folder with its type,
 * mode, size and sha256 (or a symlink's target). The signed manifest carries the list's own hash,
 * so the list is as trusted as the manifest. Servers use it to build a release out of files they
 * already have (the previous release, the baked app) and download only the rest.
 */

export interface FileEntry {
  /** Relative posix path, no `.` or `..` segments. */
  path: string;
  type: "file" | "dir" | "symlink";
  /** Permission bits (0o777 at most). Files and dirs. */
  mode?: number;
  size?: number;
  sha256?: string;
  /** Symlink target: relative, and must stay inside the release. */
  link?: string;
  /** In `<id>.delta.tgz`: changed since the base release. */
  delta?: true;
}

export interface FileList {
  schema: 1;
  /** Release id this list describes. */
  id: string;
  /** Release the delta was made against, if any. */
  base?: string;
  entries: FileEntry[];
}

const SHA256 = /^[0-9a-f]{64}$/;
/** Written by the server into a release folder; never part of a release. */
const SKIP = new Set([".hotprod-release.json"]);

/** Files up to this size are read in one synchronous call (see `eachFile`). */
export const SMALL_FILE = 1 << 20;

export async function hashFile(file: string, size?: number): Promise<string> {
  if (size !== undefined && size <= SMALL_FILE) return hashSmall(file);
  const h = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file, { highWaterMark: 1 << 20 }), h);
  return h.digest("hex");
}

export function hashSmall(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * Run `fn` over `items` in order. Per-file work is mostly synchronous calls: for thousands of small
 * files they are 10-20x faster than promises through libuv's 4 threads. To keep the proxy
 * answering meanwhile, it yields to the event loop every ~10 ms.
 */
export async function eachFile<T>(items: T[], fn: (item: T) => void | Promise<void>) {
  let slice = Date.now();
  for (const item of items) {
    const r = fn(item);
    if (r) await r;
    if (Date.now() - slice > 10) {
      await new Promise((resolve) => setImmediate(resolve));
      slice = Date.now();
    }
  }
}

/** Every file, folder and symlink under `dir`, hashed, sorted by path (parents before children). */
export async function scanTree(dir: string): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  const walk = async (rel: string) => {
    const names = (await fs.promises.readdir(path.join(dir, rel))).sort();
    for (const name of names) {
      const p = rel ? `${rel}/${name}` : name;
      if (!rel && SKIP.has(name)) continue;
      const st = await fs.promises.lstat(path.join(dir, p));
      if (st.isDirectory()) {
        out.push({ path: p, type: "dir", mode: st.mode & 0o777 });
        await walk(p);
      } else if (st.isSymbolicLink()) {
        out.push({ path: p, type: "symlink", link: await fs.promises.readlink(path.join(dir, p)) });
      } else if (st.isFile()) {
        out.push({ path: p, type: "file", mode: st.mode & 0o777, size: st.size });
      } else {
        throw new Error(`${p}: not a file, folder or symlink`);
      }
    }
  };
  await walk("");
  await eachFile(
    out.filter((e) => e.type === "file"),
    async (e) => {
      e.sha256 = await hashFile(path.join(dir, e.path), e.size);
    },
  );
  for (const e of out) checkEntryShape(e);
  return out;
}

function badPath(p: unknown): boolean {
  if (typeof p !== "string" || p.length === 0 || p.length > 4096 || p.startsWith("/") || /[\\\0]/.test(p)) return true;
  return p.split("/").some((s) => s === "" || s === "." || s === "..");
}

function checkEntryShape(e: FileEntry) {
  const bad = (what: string) => new Error(`invalid file list: ${what} (${String(e?.path)})`);
  if (typeof e !== "object" || e === null || badPath(e.path)) throw bad("path");
  if (e.delta !== undefined && (e.delta !== true || e.type !== "file")) throw bad("delta");
  if (e.type === "file" || e.type === "dir") {
    if (!Number.isInteger(e.mode) || e.mode! < 0 || e.mode! > 0o777) throw bad("mode");
  }
  if (e.type === "file") {
    if (!Number.isSafeInteger(e.size) || e.size! < 0) throw bad("size");
    if (typeof e.sha256 !== "string" || !SHA256.test(e.sha256)) throw bad("sha256");
  } else if (e.type === "symlink") {
    // Relative and inside the release, so nothing the release does reaches outside its folder.
    if (typeof e.link !== "string" || e.link.length === 0 || e.link.startsWith("/") || /[\\\0]/.test(e.link)) throw bad("link");
    const to = path.posix.normalize(path.posix.join(path.posix.dirname(e.path), e.link));
    if (to === ".." || to.startsWith("../")) throw bad("link leaves the release");
  } else if (e.type !== "dir") {
    throw bad("type");
  }
}

/**
 * Parse and check a file list. Paths are unique, every parent is a folder in the list (so no
 * path goes through a symlink), and there is a server.js.
 */
export function checkFileList(text: string, id: string): FileList {
  const list = JSON.parse(text) as FileList;
  if (list?.schema !== 1 || !Array.isArray(list.entries)) throw new Error("invalid file list");
  if (list.id !== id) throw new Error(`file list is for release ${String(list.id)}, not ${id}`);
  const types = new Map<string, FileEntry["type"]>();
  for (const e of list.entries) {
    checkEntryShape(e);
    if (types.has(e.path)) throw new Error(`invalid file list: ${e.path} twice`);
    const parent = path.posix.dirname(e.path);
    if (parent !== "." && types.get(parent) !== "dir") throw new Error(`invalid file list: ${e.path} has no parent folder before it`);
    types.set(e.path, e.type);
  }
  if (types.get("server.js") !== "file") throw new Error("invalid file list: no server.js");
  // Each link stays inside on its own (checkEntryShape), but a `..` after another symlink can still
  // lead out (`s -> .`, `d/t -> ../s/..`), so follow links through each other as the kernel would.
  const links = new Map(list.entries.filter((e) => e.type === "symlink").map((e) => [e.path, e.link!]));
  for (const p of links.keys()) {
    if (!staysInside(p, links)) throw new Error(`invalid file list: link leaves the release (${p})`);
  }
  return list;
}

/** Resolve symlink `p` through the other symlinks in the list; false if any step goes above the root. */
function staysInside(p: string, links: Map<string, string>): boolean {
  let hops = 0;
  const resolve = (dir: string[], target: string): string[] | undefined => {
    const at = [...dir];
    for (const s of target.split("/")) {
      if (s === "" || s === ".") continue;
      if (s === "..") {
        if (at.length === 0) return undefined;
        at.pop();
        continue;
      }
      at.push(s);
      const link = links.get(at.join("/"));
      if (link !== undefined) {
        if (++hops > 40) return undefined; // a loop: the kernel gives up too (ELOOP)
        const r = resolve(at.slice(0, -1), link);
        if (!r) return undefined;
        at.splice(0, at.length, ...r);
      }
    }
    return at;
  };
  const parts = p.split("/");
  return resolve(parts.slice(0, -1), links.get(p)!) !== undefined;
}
