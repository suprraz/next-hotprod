import crypto from "node:crypto";
import type { Trust } from "./trust/types.ts";

/**
 * What a release says about itself, and the signed envelope that carries it.
 *
 * `release.json` is an envelope: `signed` is the manifest as exact JSON text, and each signature is
 * ed25519 over those bytes. The server verifies the bytes first and only then parses them, so a
 * tampered manifest is never interpreted. The tarball is trusted only through the manifest's
 * sha256 and size, checked before it is unpacked.
 *
 * Replay protection follows TUF: `version` must never go down (the agent keeps a high-water mark),
 * and `expires` stops an attacker who controls the download location from freezing a server on an
 * old, vulnerable release forever. `app` binds a release to one app, so a release signed for one
 * app can't be served to another that trusts the same key.
 */

export interface Manifest {
  schema: 1;
  /** Which app this release is for. */
  app: string;
  /** Release id: names the folder and the tarball (`<id>.tgz`). */
  id: string;
  /** Positive integer that only goes up between releases (the publish time in seconds works). */
  version: number;
  sha256: string;
  size: number;
  created: string;
  expires: string;
  commit?: string;
  /**
   * Optional synchronized switch: servers download and start the release as soon as they see it,
   * but send traffic to it only at this time, so a fleet switches within clock skew of each other.
   */
  activateAt?: string;
  /** false: old pages must not reach the previous release after the swap (use for security fixes). */
  skew?: boolean;
  /**
   * `<id>.files.json`: every path with its sha256 (see files.ts). With it, a server builds the
   * release from files it already has and downloads only what is missing. `sha256`/`size` above
   * stay the full tarball, the fallback (and all that servers older than 0.5 read).
   */
  files?: Asset;
  /** `<id>.delta.tgz`: only the files that changed since release `base`. */
  delta?: Asset & { base: string };
}

export interface Asset {
  sha256: string;
  size: number;
}

export interface Envelope {
  /** The manifest as exact JSON text: what every signature covers. */
  signed: string;
  /** ed25519 signatures (see trust/keys.ts). */
  signatures: Array<{ keyid: string; sig: string }>;
  /** Optional Sigstore bundle: a keyless message signature over `signed` (see trust/sigstore.ts). */
  sigstore?: unknown;
}

export const ID = /^[A-Za-z0-9._-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export interface KeyPair {
  /** SPKI DER, base64. Safe to share; goes on the server. */
  publicKey: string;
  /** PKCS#8 DER, base64. Secret; goes in CI. */
  privateKey: string;
}

export function generateKeyPair(): KeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
}

export function publicKeyObject(b64: string) {
  const key = crypto.createPublicKey({ key: Buffer.from(b64.trim(), "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("public key is not ed25519");
  return key;
}

function privateKeyObject(b64: string) {
  const key = crypto.createPrivateKey({ key: Buffer.from(b64.trim(), "base64"), format: "der", type: "pkcs8" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("signing key is not ed25519");
  return key;
}

/** Short fingerprint of a public key, so signatures say which key made them (for key rotation). */
export function keyId(publicKeyB64: string): string {
  const der = publicKeyObject(publicKeyB64).export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(der).digest("hex").slice(0, 16);
}

/** Comma or whitespace separated list of base64 public keys. */
export function parsePublicKeys(text: string | undefined): string[] {
  const keys = (text ?? "").split(/[\s,]+/).filter(Boolean);
  for (const k of keys) publicKeyObject(k);
  return keys;
}

export function signManifest(m: Manifest, privateKeyB64: string): Envelope {
  checkManifest(m);
  const key = privateKeyObject(privateKeyB64);
  const pub = crypto.createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
  const signed = JSON.stringify(m);
  const sig = crypto.sign(null, Buffer.from(signed, "utf8"), key).toString("base64");
  return { signed, signatures: [{ keyid: keyId(pub), sig }] };
}

export function checkManifest(m: Manifest) {
  const bad = (what: string) => new Error(`invalid manifest: ${what}`);
  if (m.schema !== 1) throw bad("schema");
  if (typeof m.app !== "string" || !ID.test(m.app)) throw bad("app");
  if (typeof m.id !== "string" || !ID.test(m.id)) throw bad("id");
  if (!Number.isSafeInteger(m.version) || m.version <= 0) throw bad("version");
  if (typeof m.sha256 !== "string" || !SHA256.test(m.sha256)) throw bad("sha256");
  if (!Number.isSafeInteger(m.size) || m.size <= 0) throw bad("size");
  if (Number.isNaN(Date.parse(m.created))) throw bad("created");
  if (Number.isNaN(Date.parse(m.expires))) throw bad("expires");
  if (m.activateAt !== undefined && (typeof m.activateAt !== "string" || Number.isNaN(Date.parse(m.activateAt)))) throw bad("activateAt");
  if (m.skew !== undefined && typeof m.skew !== "boolean") throw bad("skew");
  if (m.commit !== undefined && (typeof m.commit !== "string" || !/^[0-9a-f]{7,64}$/.test(m.commit))) throw bad("commit");
  const asset = (a: Partial<Asset> | undefined) =>
    typeof a === "object" && a !== null && typeof a.sha256 === "string" && SHA256.test(a.sha256) && Number.isSafeInteger(a.size) && a.size! > 0;
  if (m.files !== undefined && !asset(m.files)) throw bad("files");
  if (m.delta !== undefined && (!m.files || !asset(m.delta) || typeof m.delta.base !== "string" || !ID.test(m.delta.base))) throw bad("delta");
}

export interface VerifyOptions {
  app: string;
  /** Who may sign (see trust/). */
  trust: Trust;
  now?: Date;
}

/**
 * Checks an envelope's signature with `trust`, then the manifest inside it. Throws on anything
 * wrong; returns the manifest only if a trusted signer signed exactly these bytes, for this app,
 * and it hasn't expired. Version ordering is the caller's job (it needs the high-water mark).
 */
export async function verifyEnvelope(text: string, opts: VerifyOptions): Promise<Manifest> {
  if (text.length > 64 * 1024) throw new Error("release.json too large");
  const env = JSON.parse(text) as Partial<Envelope>;
  if (typeof env.signed !== "string") throw new Error("not a release envelope");
  if (env.signatures !== undefined && !Array.isArray(env.signatures)) throw new Error("not a release envelope");
  await opts.trust.check({ signed: env.signed, signatures: env.signatures ?? [], sigstore: env.sigstore });
  // Only now is anything inside `signed` read.
  const m = JSON.parse(env.signed) as Manifest;
  checkManifest(m);
  if (m.app !== opts.app) throw new Error(`release is for app "${m.app}", not "${opts.app}"`);
  if (Date.parse(m.expires) <= (opts.now ?? new Date()).getTime()) throw new Error(`release ${m.id} expired at ${m.expires}`);
  return m;
}
