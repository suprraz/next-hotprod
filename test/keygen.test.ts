import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { keygen } from "../src/keygen.ts";
import { parsePublicKeys, signManifest, verifyEnvelope, keyTrust, type Manifest } from "../src/index.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hotprod-keygen-"));
const manifest: Manifest = {
  schema: 1, app: "a", id: "r1", version: 1, sha256: "0".repeat(64), size: 1,
  created: new Date().toISOString(), expires: new Date(Date.now() + 60_000).toISOString(),
};
const publicKeyOf = (lines: string[]) => lines.find((l) => l.startsWith("HOTPROD_PUBLIC_KEYS="))!.split("=").slice(1).join("=");

describe("keygen", () => {
  it("writes the signing key to a mode-600 file, never prints it, and won't overwrite", async () => {
    const file = path.join(tmp(), "signing.key");
    const lines = await keygen({ out: file });
    const priv = fs.readFileSync(file, "utf8").trim();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(lines.join("\n")).not.toContain(priv);
    // The pair works: what the file signs, the printed public key verifies.
    await verifyEnvelope(JSON.stringify(signManifest(manifest, priv)), { app: "a", trust: keyTrust(parsePublicKeys(publicKeyOf(lines))) });
    await expect(keygen({ out: file })).rejects.toThrow(/EEXIST/);
  });

  it("pipes the signing key to `gh secret set` without touching disk", async () => {
    const dir = tmp();
    const got = path.join(dir, "stdin");
    // A fake gh that records its arguments and stdin.
    fs.writeFileSync(path.join(dir, "gh"), `#!/bin/sh\necho "$@" > "${got}.args"\ncat > "${got}"\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${dir}:${PATH}`;
    try {
      const lines = await keygen({ github: "me/app" });
      expect(fs.readFileSync(`${got}.args`, "utf8").trim()).toBe("secret set HOTPROD_SIGNING_KEY --repo me/app");
      const priv = fs.readFileSync(got, "utf8");
      expect(lines.join("\n")).not.toContain(priv);
      await verifyEnvelope(JSON.stringify(signManifest(manifest, priv)), { app: "a", trust: keyTrust(parsePublicKeys(publicKeyOf(lines))) });
    } finally {
      process.env.PATH = PATH;
    }
  });

  it("needs exactly one place for the key", async () => {
    await expect(keygen({})).rejects.toThrow(/say where/);
    await expect(keygen({ print: true, out: "x" })).rejects.toThrow(/say where/);
    expect((await keygen({ print: true })).some((l) => l.startsWith("HOTPROD_SIGNING_KEY="))).toBe(true);
  });

  it("CLI: --out prints only the public key", () => {
    const file = path.join(tmp(), "k");
    const out = execFileSync(process.execPath, ["src/cli.ts", "keygen", "--out", file], { encoding: "utf8" });
    expect(out).toContain("HOTPROD_PUBLIC_KEYS=");
    expect(out).not.toContain("HOTPROD_SIGNING_KEY=");
    expect(out).not.toContain(fs.readFileSync(file, "utf8").trim());
  });
});
