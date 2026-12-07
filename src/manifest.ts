import crypto from "node:crypto";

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
}

export interface Envelope {
  signed: string;
  signatures: Array<{ keyid: string; sig: string }>;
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

function publicKeyObject(b64: string) {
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

function checkManifest(m: Manifest) {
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
}

export interface VerifyOptions {
  publicKeys: string[];
  app: string;
  now?: Date;
}

/**
 * Checks an envelope's signature, then the manifest inside it. Throws on anything wrong; returns
 * the manifest only if a trusted key signed exactly these bytes, for this app, and it hasn't expired.
 * Version ordering is the caller's job (it needs the high-water mark).
 */
export function verifyEnvelope(text: string, opts: VerifyOptions): Manifest {
  if (opts.publicKeys.length === 0) throw new Error("no trusted public keys configured");
  if (text.length > 64 * 1024) throw new Error("release.json too large");
  const env = JSON.parse(text) as Partial<Envelope>;
  if (typeof env.signed !== "string" || !Array.isArray(env.signatures)) throw new Error("not a release envelope");
  const bytes = Buffer.from(env.signed, "utf8");
  const trusted = new Map(opts.publicKeys.map((k) => [keyId(k), publicKeyObject(k)]));
  const ok = env.signatures.some((s) => {
    const key = s && typeof s.keyid === "string" ? trusted.get(s.keyid) : undefined;
    if (!key || typeof s.sig !== "string") return false;
    try {
      return crypto.verify(null, bytes, key, Buffer.from(s.sig, "base64"));
    } catch {
      return false;
    }
  });
  if (!ok) throw new Error("no valid signature from a trusted key");
  const m = JSON.parse(env.signed) as Manifest;
  checkManifest(m);
  if (m.app !== opts.app) throw new Error(`release is for app "${m.app}", not "${opts.app}"`);
  if (Date.parse(m.expires) <= (opts.now ?? new Date()).getTime()) throw new Error(`release ${m.id} expired at ${m.expires}`);
  return m;
}
