import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sigstoreTrust } from "../src/trust/index.ts";

/**
 * Real Sigstore, end to end: verifies a published, keylessly signed release artifact (from one of
 * Sigstore's own projects, signed by its GitHub release workflow) against that workflow's identity,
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

interface Bundle {
  messageSignature?: unknown;
  verificationMaterial: { certificate?: { rawBytes: string }; x509CertificateChain?: { certificates: Array<{ rawBytes: string }> } };
}

function certSan(bundle: Bundle): string {
  const vm = bundle.verificationMaterial;
  const der = vm.certificate?.rawBytes ?? vm.x509CertificateChain?.certificates?.[0]?.rawBytes;
  return der ? (new X509Certificate(Buffer.from(der, "base64")).subjectAltName ?? "") : "";
}

function githubIdentity(bundle: Bundle): string | undefined {
  return /URI:(https:\/\/github\.com\/\S+?)(,|$)/.exec(certSan(bundle))?.[1];
}

describe.runIf(online)("sigstore, online", () => {
  it("verifies a real keyless signature and refuses the wrong identity", async () => {
    // The first release asset with a Sigstore message-signature bundle next to it
    // (`<file>.sigstore.json` or `<file>.sigstore`), from projects that sign releases keylessly.
    const isBundle = /\.sigstore(\.json)?$/;
    const seen: string[] = [];
    let pair: { repo: string; file: string; bundle: Bundle } | undefined;
    search: for (const repo of ["sigstore/cosign", "sigstore/rekor", "sigstore/gitsign", "sigstore/timestamp-authority"]) {
      const releases = (await (await get(`https://api.github.com/repos/${repo}/releases?per_page=5`)).json()) as Array<{
        draft: boolean;
        assets: Array<{ name: string; browser_download_url: string; size: number }>;
      }>;
      for (const r of releases.filter((r) => !r.draft)) {
        const byName = new Map(r.assets.map((a) => [a.name, a]));
        for (const b of r.assets.filter((a) => isBundle.test(a.name))) {
          seen.push(`${repo}:${b.name}`);
          const file = byName.get(b.name.replace(isBundle, ""));
          if (!file || file.size > 200 * 1024 ** 2) continue;
          const bundle = (await (await get(b.browser_download_url, "application/octet-stream")).json()) as Bundle;
          if (!bundle.messageSignature) continue;
          // Signed by a GitHub Actions workflow (some projects sign with a cloud service account).
          if (!githubIdentity(bundle)) {
            seen.push(`(not a GitHub workflow identity: ${certSan(bundle)})`);
            continue;
          }
          pair = { repo, file: file.browser_download_url, bundle };
          break search;
        }
      }
    }
    expect(pair, `a release asset with a message-signature bundle; saw ${seen.join(", ") || "no bundles"}`).toBeDefined();
    const { repo, bundle } = pair!;
    const bytes = Buffer.from(await (await get(pair!.file, "application/octet-stream")).arrayBuffer());

    // The identity the project's release workflow signed with, read from the bundle's certificate.
    // Verification below checks it cryptographically; the negative case checks the identity matters.
    const identity = githubIdentity(bundle);
    expect(identity?.startsWith(`https://github.com/${repo}/`), `a ${repo} workflow identity in ${certSan(bundle)}`).toBe(true);

    await sigstoreTrust({ identity: identity! }).verifyBytes(bundle, bytes);
    await expect(
      sigstoreTrust({ identity: "https://github.com/evil/repo/.github/workflows/release.yml@refs/heads/main" }).verifyBytes(bundle, bytes),
    ).rejects.toThrow(/sigstore verification failed/);
    await expect(sigstoreTrust({ identity: identity! }).verifyBytes(bundle, Buffer.concat([bytes, Buffer.from("x")]))).rejects.toThrow(/sigstore verification failed/);
  }, 180_000);
});
