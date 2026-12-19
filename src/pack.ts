import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as tar from "tar";
import { checkFileList, scanTree, type FileList } from "./files.ts";
import { checkManifest, ID, signManifest, type Envelope, type Manifest } from "./manifest.ts";
import { sigstoreSign } from "./trust/sigstore.ts";

export interface PackOptions {
  app: string;
  id: string;
  /** Defaults to the current time in seconds, which only goes up. */
  version?: number;
  commit?: string;
  expiresDays?: number;
  /** Synchronized switch: servers send traffic to the release this many seconds after it is signed. */
  activateInSeconds?: number;
  /** Security fix: pages from the previous release must not keep reaching it. */
  noSkew?: boolean;
  /** ed25519 signing key (base64 PKCS#8). Give this, `keyless`, or both. */
  privateKey?: string;
  /** Also sign keylessly with Sigstore (CI with an OIDC identity; needs the `sigstore` package). */
  keyless?: boolean;
  outDir: string;
  /** Exactly one of: a Next.js project with `output: "standalone"` already built, a ready folder, or a ready tarball. */
  nextProject?: string;
  dir?: string;
  tarball?: string;
  /**
   * The previous release's `<id>.files.json` (or a folder holding one). Adds `<id>.delta.tgz` with
   * only the files that changed since it. Missing or unreadable: no delta, just a warning.
   */
  base?: string;
  /** Where warnings go. Default: stderr. */
  warn?: (msg: string) => void;
}

/** Assemble what `next build` leaves into one runnable folder: standalone + static + public. */
function assembleNext(project: string, into: string) {
  const standalone = path.join(project, ".next/standalone");
  if (!fs.existsSync(path.join(standalone, "server.js"))) {
    throw new Error(`${standalone}/server.js not found: set output: "standalone" in next.config and run next build`);
  }
  fs.cpSync(standalone, into, { recursive: true, verbatimSymlinks: true });
  fs.cpSync(path.join(project, ".next/static"), path.join(into, ".next/static"), { recursive: true });
  if (fs.existsSync(path.join(project, "public"))) fs.cpSync(path.join(project, "public"), path.join(into, "public"), { recursive: true });
}

/** The file list in `base` (a `.files.json`, or a folder with exactly one), or undefined with a warning. */
function readBase(base: string, warn: (m: string) => void): FileList | undefined {
  try {
    let file = base;
    if (fs.statSync(base).isDirectory()) {
      const found = fs.readdirSync(base).filter((n) => n.endsWith(".files.json"));
      if (found.length !== 1) throw new Error(`want one *.files.json in ${base}, found ${found.length}`);
      file = path.join(base, found[0]);
    }
    const text = fs.readFileSync(file, "utf8");
    return checkFileList(text, (JSON.parse(text) as { id?: string }).id ?? "");
  } catch (e) {
    warn(`no delta: base ${base} unusable (${e instanceof Error ? e.message : String(e)})`);
    return undefined;
  }
}

const sha = (file: string) => {
  const bytes = fs.readFileSync(file);
  return { sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
};

/**
 * Build `<out>/<id>.tgz` (the whole release), `<out>/<id>.files.json` (every path's sha256), with
 * `base` also `<out>/<id>.delta.tgz` (only what changed), and the signed `<out>/release.json`.
 */
export async function pack(o: PackOptions): Promise<{ manifest: Manifest; tarball: string; envelope: string; files?: string; delta?: string }> {
  const warn = o.warn ?? ((m: string) => console.error(`next-hotprod: ${m}`));
  if (!ID.test(o.id)) throw new Error(`bad release id ${o.id}`);
  if (!o.privateKey && !o.keyless) throw new Error("nothing to sign with: give a signing key, keyless, or both");
  if ([o.nextProject, o.dir, o.tarball].filter(Boolean).length !== 1) throw new Error("give exactly one of --next, --dir, --tarball");
  fs.mkdirSync(o.outDir, { recursive: true });
  const out = path.join(o.outDir, `${o.id}.tgz`);
  const filesOut = path.join(o.outDir, `${o.id}.files.json`);
  const deltaOut = path.join(o.outDir, `${o.id}.delta.tgz`);
  fs.rmSync(deltaOut, { force: true });
  fs.rmSync(filesOut, { force: true });
  let dir = o.dir!;
  let tmp: string | undefined;
  let list: FileList | undefined;
  let delta: Manifest["delta"];
  try {
    if (o.nextProject || o.tarball) {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hotprod-pack-"));
      dir = tmp;
      // A given tarball is shipped as is; it is unpacked here only to list its files.
      if (o.nextProject) assembleNext(o.nextProject, tmp);
      else await tar.extract({ file: o.tarball!, cwd: tmp, preserveOwner: false, strict: true });
    }
    if (!fs.existsSync(path.join(dir, "server.js"))) throw new Error(`${o.tarball ?? dir} has no server.js`);
    if (o.tarball) fs.copyFileSync(o.tarball, out);
    // node-tar, not the tar binary, so pack works on slim images too. Symlinks stay symlinks.
    else tar.createSync({ gzip: true, file: out, cwd: dir, portable: true }, ["."]);

    const base = o.base ? readBase(o.base, warn) : undefined;
    const before = new Map(base?.entries.filter((e) => e.type === "file").map((e) => [e.path, e.sha256]));
    // A tree the file list can't describe (a symlink leading out, a socket) still ships, as the
    // full tarball only, as it did before file lists existed.
    const entries = await scanTree(dir).catch((e: unknown) => {
      warn(`no file list or delta: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    const changed: string[] = [];
    if (base && entries) {
      for (const e of entries) {
        if (e.type === "file" && before.get(e.path) !== e.sha256) {
          e.delta = true;
          changed.push(e.path);
        }
      }
    }
    if (entries) {
      list = { schema: 1, id: o.id, ...(base ? { base: base.id } : {}), entries };
      fs.writeFileSync(filesOut, JSON.stringify(list));
    }
    if (list && base && changed.length) {
      tar.createSync({ gzip: true, file: deltaOut, cwd: dir, portable: true, noDirRecurse: true }, changed);
      delta = { base: base.id, ...sha(deltaOut) };
    }
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
  const bytes = fs.readFileSync(out);
  const now = new Date();
  const manifest: Manifest = {
    schema: 1,
    app: o.app,
    id: o.id,
    version: o.version ?? Math.floor(now.getTime() / 1000),
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    created: now.toISOString(),
    expires: new Date(now.getTime() + (o.expiresDays ?? 30) * 86_400_000).toISOString(),
    ...(o.commit ? { commit: o.commit } : {}),
    ...(o.noSkew ? { skew: false } : {}),
    ...(o.activateInSeconds ? { activateAt: new Date(now.getTime() + o.activateInSeconds * 1000).toISOString() } : {}),
    ...(list ? { files: sha(filesOut) } : {}),
    ...(delta ? { delta } : {}),
  };
  const envelope = path.join(o.outDir, "release.json");
  checkManifest(manifest);
  const signed: Envelope = o.privateKey ? signManifest(manifest, o.privateKey) : { signed: JSON.stringify(manifest), signatures: [] };
  if (o.keyless) signed.sigstore = await sigstoreSign(Buffer.from(signed.signed, "utf8"));
  fs.writeFileSync(envelope, JSON.stringify(signed, null, 2) + "\n");
  return { manifest, tarball: out, envelope, ...(list ? { files: filesOut } : {}), ...(delta ? { delta: deltaOut } : {}) };
}
