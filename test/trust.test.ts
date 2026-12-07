import { describe, expect, it } from "vitest";
import { trustFromEnv } from "../src/config.ts";
import { generateKeyPair, signManifest, verifyEnvelope, type Envelope, type Manifest } from "../src/manifest.ts";
import { pack } from "../src/pack.ts";
import { anyTrust, keyTrust, sigstoreTrust } from "../src/trust/index.ts";
import type { BundleVerifier } from "../src/trust/sigstore.ts";
import { fakeApp, tmpdir } from "./helpers.ts";

const k = generateKeyPair();
const m: Manifest = {
  schema: 1,
  app: "demo",
  id: "r1",
  version: 1,
  sha256: "a".repeat(64),
  size: 10,
  created: new Date().toISOString(),
  expires: new Date(Date.now() + 86_400_000).toISOString(),
};
async function sigstoreInstalled() {
  const name = "sigstore";
  return import(name).then(
    () => true,
    () => false,
  );
}

const identity = "https://github.com/o/r/.github/workflows/release.yml@refs/heads/main";

/** Stands in for sigstore's verifier: accepts bundles whose fake signature covers the bytes. */
const fakeVerifier: BundleVerifier = {
  verify(bundle, data) {
    const b = bundle as { messageSignature: { fake: string } };
    if (b.messageSignature.fake !== data.toString("base64")) throw new Error("signature does not match");
  },
};
const keyless = (signed: string): Envelope => ({
  signed,
  signatures: [],
  sigstore: { messageSignature: { fake: Buffer.from(signed).toString("base64") } },
});

describe("keyless (sigstore) trust", () => {
  const trust = sigstoreTrust({ identity, verifier: fakeVerifier });

  it("accepts a bundle that signs exactly the manifest bytes", async () => {
    const env = keyless(JSON.stringify(m));
    expect(await verifyEnvelope(JSON.stringify(env), { app: "demo", trust })).toEqual(m);
  });

  it("rejects a bundle copied onto a different manifest", async () => {
    const env = { ...keyless(JSON.stringify(m)), signed: JSON.stringify({ ...m, sha256: "b".repeat(64) }) };
    await expect(verifyEnvelope(JSON.stringify(env), { app: "demo", trust })).rejects.toThrow(/sigstore verification failed/);
  });

  it("rejects a release without a bundle, and a DSSE attestation in place of a signature", async () => {
    const plain = signManifest(m, k.privateKey);
    await expect(verifyEnvelope(JSON.stringify(plain), { app: "demo", trust })).rejects.toThrow(/no sigstore signature/);
    const dsse = { ...plain, sigstore: { dsseEnvelope: {} } };
    await expect(verifyEnvelope(JSON.stringify(dsse), { app: "demo", trust })).rejects.toThrow(/not a message signature/);
  });

  it("accepts an https URI or an email address as the identity", () => {
    expect(() => sigstoreTrust({ identity: "http://example.com/x" })).toThrow(/https URI or an email/);
    expect(() => sigstoreTrust({ identity: "not an identity" })).toThrow(/https URI or an email/);
    expect(sigstoreTrust({ identity: "ci@example.iam.gserviceaccount.com", issuer: "https://accounts.google.com" }).describe).toContain("@");
  });

  it("without the optional sigstore package, says how to get it", async () => {
    if (await sigstoreInstalled()) return;
    await expect(sigstoreTrust({ identity }).check(keyless("{}"))).rejects.toThrow(/npm i sigstore/);
  });

  it("a failure to load Sigstore's trust root is retryable, not a verdict on the release", async () => {
    if (!(await sigstoreInstalled())) return;
    const unreachable = sigstoreTrust({ identity, tufMirrorURL: "https://127.0.0.1:9", tufCachePath: tmpdir() });
    const err = (await unreachable.check(keyless("{}")).catch((e) => e)) as Error & { retryable?: boolean };
    expect(err.message).toMatch(/trust root/);
    expect(err.retryable).toBe(true);
  });
});

describe("combining trusts", () => {
  it("accepts a release signed either way while moving from keys to keyless", async () => {
    const trust = anyTrust([keyTrust([k.publicKey]), sigstoreTrust({ identity, verifier: fakeVerifier })]);
    await expect(verifyEnvelope(JSON.stringify(signManifest(m, k.privateKey)), { app: "demo", trust })).resolves.toEqual(m);
    await expect(verifyEnvelope(JSON.stringify(keyless(JSON.stringify(m))), { app: "demo", trust })).resolves.toEqual(m);
    const unsigned = { signed: JSON.stringify(m), signatures: [] };
    await expect(verifyEnvelope(JSON.stringify(unsigned), { app: "demo", trust })).rejects.toThrow(/not signed by a trusted signer/);
  });

  it("is configured from the environment", () => {
    expect(trustFromEnv({ HOTPROD_SIGSTORE_IDENTITY: identity }).describe).toContain("sigstore");
    expect(trustFromEnv({ HOTPROD_PUBLIC_KEYS: k.publicKey, HOTPROD_SIGSTORE_IDENTITY: identity }).describe).toContain(" or ");
    expect(() => trustFromEnv({})).toThrow(/HOTPROD_PUBLIC_KEYS or HOTPROD_SIGSTORE_IDENTITY/);
  });

  it("pack refuses to make an unsigned release", async () => {
    const src = tmpdir();
    fakeApp(src, "r1");
    await expect(pack({ app: "demo", id: "r1", outDir: tmpdir(), dir: src })).rejects.toThrow(/nothing to sign with/);
  });
});
