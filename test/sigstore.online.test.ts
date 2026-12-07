import { describe, expect, it } from "vitest";
import { sigstoreTrust } from "../src/trust/index.ts";

/**
 * Real Sigstore, end to end, with no fixtures to go stale: verifies the latest cosign release
 * binary against the keyless signature cosign publishes next to it, under the identity cosign's
 * README documents. It also checks that a wrong identity and a tampered file are refused. Needs
 * network access and the `sigstore` package, so it only runs with HOTPROD_ONLINE_TESTS=1 (CI).
 */
const online = process.env.HOTPROD_ONLINE_TESTS === "1";
const COSIGN_IDENTITY = "keyless@projectsigstore.iam.gserviceaccount.com";
const COSIGN_ISSUER = "https://accounts.google.com";

async function get(url: string, accept = "application/vnd.github+json"): Promise<Response> {
  const headers: Record<string, string> = { accept, "user-agent": "next-hotprod-tests" };
  if (process.env.GITHUB_TOKEN && url.startsWith("https://api.github.com")) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`GET ${url}: ${r.status}`);
  return r;
}

describe.runIf(online)("sigstore, online", () => {
  it("verifies a real keyless signature and refuses the wrong identity or a tampered file", async () => {
    const rel = (await (await get("https://api.github.com/repos/sigstore/cosign/releases/latest")).json()) as {
      assets: Array<{ name: string; browser_download_url: string }>;
    };
    const asset = (name: string) => rel.assets.find((a) => a.name === name)?.browser_download_url;
    const file = asset("cosign-linux-amd64");
    const bundleUrl = asset("cosign-linux-amd64.sigstore.json");
    expect(file && bundleUrl, `cosign-linux-amd64 and its bundle among ${rel.assets.map((a) => a.name).join(", ")}`).toBeTruthy();
    const bytes = Buffer.from(await (await get(file!, "application/octet-stream")).arrayBuffer());
    const bundle: unknown = await (await get(bundleUrl!, "application/octet-stream")).json();

    await sigstoreTrust({ identity: COSIGN_IDENTITY, issuer: COSIGN_ISSUER }).verifyBytes(bundle, bytes);
    await expect(sigstoreTrust({ identity: "someone-else@example.com", issuer: COSIGN_ISSUER }).verifyBytes(bundle, bytes)).rejects.toThrow(
      /sigstore verification failed/,
    );
    await expect(sigstoreTrust({ identity: COSIGN_IDENTITY }).verifyBytes(bundle, bytes)).rejects.toThrow(/sigstore verification failed/);
    const tampered = Buffer.concat([bytes, Buffer.from("x")]);
    await expect(sigstoreTrust({ identity: COSIGN_IDENTITY, issuer: COSIGN_ISSUER }).verifyBytes(bundle, tampered)).rejects.toThrow(
      /sigstore verification failed/,
    );
  }, 180_000);
});
