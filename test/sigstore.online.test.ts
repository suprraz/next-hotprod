import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sigstoreTrust } from "../src/trust/index.ts";

/**
 * Real Sigstore, end to end: verifies a published, keylessly signed release artifact (a
 * sigstore-python release file, signed by that project's GitHub release workflow) against its identity,
 * and refuses it for any other identity. Needs network access and the `sigstore` package, so it
 * only runs with HOTPROD_ONLINE_TESTS=1 (CI sets it).
 */
const online = process.env.HOTPROD_ONLINE_TESTS === "1";

async function get(url: string, accept = "application/vnd.github+json"): Promise<Response> {
  const headers: Record<string, string> = { accept, "user-agent": "next-hotprod-tests" };
  if (process.env.GITHUB_TOKEN && url.startsWith("https://api.github.com")) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`GET ${url}: ${r.status}`);
  return r;
}

describe.runIf(online)("sigstore, online", () => {
  it("verifies a real keyless signature and refuses the wrong identity", async () => {
    const releases = (await (await get("https://api.github.com/repos/sigstore/sigstore-python/releases?per_page=10")).json()) as Array<{
      tag_name: string;
      draft: boolean;
      assets: Array<{ name: string; browser_download_url: string }>;
    }>;
    // Any release asset with a Sigstore bundle next to it (`<file>.sigstore.json` or `<file>.sigstore`).
    const isBundle = /\.sigstore(\.json)?$/;
    let pair: { file: string; bundle: string } | undefined;
    for (const r of releases.filter((r) => !r.draft)) {
      const byName = new Map(r.assets.map((a) => [a.name, a.browser_download_url]));
      const b = r.assets.find((a) => isBundle.test(a.name) && byName.has(a.name.replace(isBundle, "")));
      if (b) {
        pair = { file: byName.get(b.name.replace(isBundle, ""))!, bundle: b.browser_download_url };
        break;
      }
    }
    expect(pair, `an asset with a sigstore bundle; saw ${releases.flatMap((r) => r.assets.map((a) => a.name)).join(", ")}`).toBeDefined();
    const bytes = Buffer.from(await (await get(pair!.file, "application/octet-stream")).arrayBuffer());
    const bundle = (await (await get(pair!.bundle, "application/octet-stream")).json()) as {
      verificationMaterial: { certificate?: { rawBytes: string }; x509CertificateChain?: { certificates: Array<{ rawBytes: string }> } };
    };

    // The identity the project's release workflow signed with, read from the bundle's certificate.
    // Verification below checks it cryptographically; the negative case checks the identity matters.
    const vm = bundle.verificationMaterial;
    const der = vm.certificate?.rawBytes ?? vm.x509CertificateChain?.certificates?.[0]?.rawBytes;
    const san = new X509Certificate(Buffer.from(der ?? "", "base64")).subjectAltName ?? "";
    const identity = /URI:(https:\/\/github\.com\/sigstore\/sigstore-python\/\S+?)(,|$)/.exec(san)?.[1];
    expect(identity, `a sigstore-python workflow identity in ${san}`).toBeDefined();

    await sigstoreTrust({ identity: identity! }).verifyBytes(bundle, bytes);
    await expect(
      sigstoreTrust({ identity: "https://github.com/evil/repo/.github/workflows/release.yml@refs/heads/main" }).verifyBytes(bundle, bytes),
    ).rejects.toThrow(/sigstore verification failed/);
    await expect(sigstoreTrust({ identity: identity! }).verifyBytes(bundle, Buffer.concat([bytes, Buffer.from("x")]))).rejects.toThrow(/sigstore verification failed/);
  }, 60_000);
});
