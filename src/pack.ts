import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkManifest, ID, signManifest, type Envelope, type Manifest } from "./manifest.ts";
import { findNative, type NativeFile } from "./native.ts";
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
}

function tar(args: string[]) {
  const r = spawnSync("tar", args, { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`tar ${args.join(" ")} failed`);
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

/** Build `<out>/<id>.tgz` and the signed `<out>/release.json` for it. */
export async function pack(o: PackOptions): Promise<{ manifest: Manifest; tarball: string; envelope: string; native: NativeFile[] }> {
  if (!ID.test(o.id)) throw new Error(`bad release id ${o.id}`);
  if (!o.privateKey && !o.keyless) throw new Error("nothing to sign with: give a signing key, keyless, or both");
  if ([o.nextProject, o.dir, o.tarball].filter(Boolean).length !== 1) throw new Error("give exactly one of --next, --dir, --tarball");
  fs.mkdirSync(o.outDir, { recursive: true });
  const out = path.join(o.outDir, `${o.id}.tgz`);
  let native: NativeFile[] = [];
  if (o.tarball) {
    fs.copyFileSync(o.tarball, out);
    const look = fs.mkdtempSync(path.join(os.tmpdir(), "hotprod-scan-"));
    try {
      tar(["-xzf", out, "-C", look]);
      native = await findNative(look);
    } finally {
      fs.rmSync(look, { recursive: true, force: true });
    }
  } else {
    let dir = o.dir!;
    let tmp: string | undefined;
    if (o.nextProject) {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hotprod-pack-"));
      assembleNext(o.nextProject, tmp);
      dir = tmp;
    }
    if (!fs.existsSync(path.join(dir, "server.js"))) throw new Error(`${dir} has no server.js`);
    native = await findNative(dir);
    tar(["-czf", out, "-C", dir, "."]);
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
  };
  const envelope = path.join(o.outDir, "release.json");
  checkManifest(manifest);
  const signed: Envelope = o.privateKey ? signManifest(manifest, o.privateKey) : { signed: JSON.stringify(manifest), signatures: [] };
  if (o.keyless) signed.sigstore = await sigstoreSign(Buffer.from(signed.signed, "utf8"));
  fs.writeFileSync(envelope, JSON.stringify(signed, null, 2) + "\n");
  return { manifest, tarball: out, envelope, native };
}
