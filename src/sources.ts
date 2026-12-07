import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ID, verifyEnvelope, type Manifest } from "./manifest.ts";

/**
 * Where releases come from. The agent only ever pulls: nothing on the server accepts code.
 *
 * A source answers "what is the newest release?" with an Offer. Signed sources have already
 * checked the signature, app and expiry before they return one; the engine then checks the version
 * against its high-water mark, and `install` checks the tarball's hash before unpacking it.
 */

export interface Offer {
  id: string;
  /** Set for signed releases; the engine refuses anything below its high-water mark. */
  version?: number;
  /** Signed time to start sending traffic to it (synchronized switch across servers). */
  activateAt?: string;
  /** false: don't route old pages to the previous release (security fixes). */
  skew?: boolean;
  /** Download, verify and unpack into `<root>/<id>`; returns that folder. Reuses it if present. */
  install(root: string): Promise<string>;
}

export interface Source {
  /**
   * Newest release; `undefined` if nothing changed since the last call. `null` means "run the baked
   * code" and is only for unsigned pointers: a signed source that finds nothing answers `undefined`,
   * so whoever controls the download location can't send servers back to older code.
   */
  poll(): Promise<Offer | null | undefined>;
  /** Forget caches so the next poll offers the newest release again (after a failed attempt). */
  reset?(): void;
}

export interface Fetcher {
  /** Text of a small file, or `undefined` when the server says it is unchanged (304). */
  text(url: string, etag?: { value?: string }): Promise<string | undefined>;
  stream(url: string): Promise<Readable>;
}

const MAX_TARBALL = 2 * 1024 ** 3;

/** Unpack `<id>.tgz` from `open()` into `<root>/<id>`, checking hash and size first if a manifest is given. */
export async function installTarball(
  root: string,
  id: string,
  open: () => Promise<Readable>,
  manifest?: Pick<Manifest, "sha256" | "size">,
): Promise<string> {
  if (!ID.test(id)) throw new Error(`bad release id ${id}`);
  const dest = path.join(root, id);
  if (fs.existsSync(path.join(dest, "server.js"))) return dest;
  await fs.promises.mkdir(root, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const tgz = path.join(root, `${id}.tgz.partial-${stamp}`);
  const tmp = `${dest}.partial-${stamp}`;
  try {
    // Download fully and check the hash before tar ever sees a byte of it.
    const hash = crypto.createHash("sha256");
    let size = 0;
    const limit = manifest?.size ?? MAX_TARBALL;
    const src = await open();
    await pipeline(
      src,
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
    if (manifest) {
      if (size !== manifest.size) throw new Error(`release ${id}: size ${size}, manifest says ${manifest.size}`);
      const got = hash.digest("hex");
      if (got !== manifest.sha256) throw new Error(`release ${id}: sha256 mismatch`);
    }
    await fs.promises.mkdir(tmp, { recursive: true });
    await run("tar", ["-xzf", tgz, "-C", tmp, "--no-same-owner"]);
    if (!fs.existsSync(path.join(tmp, "server.js"))) throw new Error(`release ${id} has no server.js`);
    await fs.promises.rm(dest, { recursive: true, force: true });
    await fs.promises.rename(tmp, dest);
    return dest;
  } catch (e) {
    await fs.promises.rm(tmp, { recursive: true, force: true });
    throw e;
  } finally {
    await fs.promises.rm(tgz, { force: true });
  }
}

function run(cmd: string, args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "inherit", "inherit"] });
    p.on("error", reject);
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))));
  });
}

/** Delete unpacked releases other than the ones named. */
export async function prune(root: string, keep: string[]) {
  const names = await fs.promises.readdir(root).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((n) => !keep.includes(n) && !n.includes(".partial-") && !n.endsWith(".json"))
      .map((n) => fs.promises.rm(path.join(root, n), { recursive: true, force: true })),
  );
}

export interface SignedOptions {
  app: string;
  publicKeys: string[];
}

/** Turn a release.json text into a verified Offer (throws if anything is off). */
function signedOffer(text: string, opts: SignedOptions, tarball: (id: string) => Promise<Readable>): Offer {
  const m = verifyEnvelope(text, opts);
  return { id: m.id, version: m.version, activateAt: m.activateAt, skew: m.skew, install: (root) => installTarball(root, m.id, () => tarball(m.id), m) };
}

/**
 * Any static host: `<base>/release.json` and `<base>/<id>.tgz`. Works with S3, R2, a CDN, nginx.
 * Also local folders (`file:` URLs or plain paths), which is what the tests use.
 */
export function urlSource(base: string, opts: SignedOptions & { token?: string; fetcher?: Fetcher }): Source {
  const isDir = !/^https?:\/\//.test(base);
  const dir = isDir ? base.replace(/^file:(\/\/)?/, "") : "";
  const f = opts.fetcher ?? httpFetcher(opts.token);
  const etag: { value?: string } = {};
  let lastText: string | undefined;
  // Nothing published (or it vanished): keep what runs, and offer it again if it comes back.
  const missing = () => {
    etag.value = undefined;
    lastText = undefined;
    return undefined;
  };
  const join = (name: string) => (base.endsWith("/") ? base + name : `${base}/${name}`);
  return {
    async poll() {
      let text: string | undefined;
      if (isDir) {
        try {
          text = await fs.promises.readFile(path.join(dir, "release.json"), "utf8");
        } catch {
          return missing();
        }
      } else {
        try {
          text = await f.text(join("release.json"), etag);
        } catch (e) {
          if ((e as { status?: number }).status === 404) return missing();
          throw e;
        }
      }
      if (text === undefined || text === lastText) return undefined;
      // Remembered before verifying, so a bad release.json is reported once, not on every poll.
      lastText = text;
      return signedOffer(text, opts, (id) =>
        isDir ? Promise.resolve(fs.createReadStream(path.join(dir, `${id}.tgz`))) : f.stream(join(`${id}.tgz`)),
      );
    },
    reset() {
      etag.value = undefined;
      lastText = undefined;
    },
  };
}

interface GhAsset {
  name: string;
  url: string;
}
interface GhRelease {
  tag_name: string;
  draft: boolean;
  assets: GhAsset[];
}

/**
 * GitHub Releases on `owner/repo`: the newest release whose tag starts with `tagPrefix` and that
 * carries `release.json` and `<id>.tgz`. A private repo needs a read-only token (a fine-grained
 * token with "Contents: read" on that one repo). Polls use ETags, and 304s don't count against
 * GitHub's rate limit.
 */
export function githubSource(
  repo: string,
  opts: SignedOptions & { token?: string; tagPrefix?: string; api?: string; fetcher?: Fetcher },
): Source {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`bad GitHub repo "${repo}" (want owner/name)`);
  const api = opts.api ?? "https://api.github.com";
  const prefix = opts.tagPrefix ?? "hotswap-";
  const f = opts.fetcher ?? httpFetcher(opts.token, { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" });
  const raw = opts.fetcher ?? httpFetcher(opts.token, { accept: "application/octet-stream" });
  const etag: { value?: string } = {};
  let lastText: string | undefined;
  return {
    async poll() {
      const list = await f.text(`${api}/repos/${repo}/releases?per_page=20`, etag);
      if (list === undefined) return undefined;
      // GitHub lists newest first.
      const rel = (JSON.parse(list) as GhRelease[]).find(
        (r) => !r.draft && r.tag_name.startsWith(prefix) && r.assets.some((a) => a.name === "release.json"),
      );
      if (!rel) {
        // Also forget lastText, so the same release is offered again if it comes back.
        lastText = undefined;
        return undefined;
      }
      const asset = (name: string) => rel.assets.find((a) => a.name === name);
      let text: string | undefined;
      try {
        text = await raw.text(asset("release.json")!.url);
      } catch (e) {
        etag.value = undefined; // so the next poll tries again
        throw e;
      }
      if (text === undefined || text === lastText) return undefined;
      lastText = text;
      return signedOffer(text, opts, (id) => {
        const a = asset(`${id}.tgz`);
        if (!a) throw new Error(`release ${rel.tag_name} has no ${id}.tgz`);
        return raw.stream(a.url);
      });
    },
    reset() {
      etag.value = undefined;
      lastText = undefined;
    },
  };
}

/**
 * fetch with a bearer token that is never sent across a redirect (GitHub asset downloads redirect
 * to a signed storage URL, which must not see the token).
 */
export function httpFetcher(token?: string, headers: Record<string, string> = {}): Fetcher {
  async function get(url: string, extra: Record<string, string> = {}, timeoutMs = 30_000): Promise<Response> {
    const h: Record<string, string> = { "user-agent": "next-hotswap", ...headers, ...extra };
    if (token) h.authorization = `Bearer ${token}`;
    let res = await fetch(url, { headers: h, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    for (let hops = 0; res.status >= 300 && res.status < 400 && res.status !== 304; hops++) {
      const loc = res.headers.get("location");
      if (!loc || hops >= 5) throw Object.assign(new Error(`GET ${url}: bad redirect`), { status: res.status });
      const next = new URL(loc, url);
      if (next.protocol !== "https:" && new URL(url).protocol === "https:") throw new Error(`GET ${url}: redirect to non-https`);
      delete h.authorization;
      res = await fetch(next, { headers: h, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    }
    return res;
  }
  return {
    async text(url, etag) {
      const res = await get(url, etag?.value ? { "if-none-match": etag.value } : {});
      if (res.status === 304) return undefined;
      if (!res.ok) throw Object.assign(new Error(`GET ${url}: HTTP ${res.status}`), { status: res.status });
      if (etag) etag.value = res.headers.get("etag") ?? undefined;
      return res.text();
    },
    async stream(url) {
      const r = await get(url, {}, 600_000);
      if (!r.ok || !r.body) throw Object.assign(new Error(`GET ${url}: HTTP ${r.status}`), { status: r.status });
      return Readable.fromWeb(r.body as import("node:stream/web").ReadableStream<Uint8Array>);
    },
  };
}
