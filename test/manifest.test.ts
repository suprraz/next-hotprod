import { describe, expect, it } from "vitest";
import { generateKeyPair, keyId, signManifest, verifyEnvelope, type Envelope, type Manifest } from "../src/manifest.ts";

const k = generateKeyPair();
const other = generateKeyPair();
const m: Manifest = {
  schema: 1,
  app: "demo",
  id: "r1",
  version: 100,
  sha256: "a".repeat(64),
  size: 10,
  created: new Date().toISOString(),
  expires: new Date(Date.now() + 86_400_000).toISOString(),
};
const opts = { app: "demo", publicKeys: [k.publicKey] };

describe("signed manifests", () => {
  it("accepts a release signed by a trusted key", () => {
    const env = signManifest(m, k.privateKey);
    expect(env.signatures[0].keyid).toBe(keyId(k.publicKey));
    expect(verifyEnvelope(JSON.stringify(env), opts)).toEqual(m);
  });

  it("accepts any of several trusted keys (rotation)", () => {
    const env = signManifest(m, other.privateKey);
    expect(verifyEnvelope(JSON.stringify(env), { app: "demo", publicKeys: [k.publicKey, other.publicKey] }).id).toBe("r1");
  });

  it("rejects an untrusted key", () => {
    const env = signManifest(m, other.privateKey);
    expect(() => verifyEnvelope(JSON.stringify(env), opts)).toThrow(/trusted key/);
  });

  it("rejects a signature copied onto a different manifest", () => {
    const env = signManifest(m, k.privateKey);
    const forged: Envelope = { ...env, signed: JSON.stringify({ ...m, sha256: "b".repeat(64) }) };
    expect(() => verifyEnvelope(JSON.stringify(forged), opts)).toThrow(/trusted key/);
  });

  it("rejects a keyid that claims to be trusted with a bad signature", () => {
    const env = signManifest(m, other.privateKey);
    env.signatures[0].keyid = keyId(k.publicKey);
    expect(() => verifyEnvelope(JSON.stringify(env), opts)).toThrow(/trusted key/);
  });

  it("rejects a release for another app", () => {
    const env = signManifest({ ...m, app: "other" }, k.privateKey);
    expect(() => verifyEnvelope(JSON.stringify(env), opts)).toThrow(/for app "other"/);
  });

  it("rejects an expired release", () => {
    const env = signManifest({ ...m, expires: new Date(Date.now() - 1000).toISOString() }, k.privateKey);
    expect(() => verifyEnvelope(JSON.stringify(env), opts)).toThrow(/expired/);
  });

  it("refuses to sign a manifest with an unsafe id", () => {
    expect(() => signManifest({ ...m, id: "../etc" }, k.privateKey)).toThrow(/id/);
  });

  it("requires at least one trusted key", () => {
    expect(() => verifyEnvelope(JSON.stringify(signManifest(m, k.privateKey)), { app: "demo", publicKeys: [] })).toThrow(/no trusted/);
  });
});
