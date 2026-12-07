import { describe, expect, it } from "vitest";
import { sigstoreTrust } from "../src/trust/index.ts";

/**
 * Real Sigstore, end to end: verifies a published, keylessly signed release artifact (a
 * sigstore-python wheel, signed by that project's GitHub release workflow) against its identity,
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
    const rel = releases.find((r) => !r.draft && r.assets.some((a) => a.name.endsWith(".whl")) && r.assets.some((a) => /\.whl\.sigstore(\.json)?$/.test(a.name)));
    expect(rel, "a sigstore-python release with a wheel and its bundle").toBeDefined();
    const wheel = rel!.assets.find((a) => a.name.endsWith(".whl"))!;
    const bundleAsset = rel!.assets.find((a) => a.name.startsWith(wheel.name) && /\.sigstore(\.json)?$/.test(a.name))!;
    const bytes = Buffer.from(await (await get(wheel.browser_download_url, "application/octet-stream")).arrayBuffer());
    const bundle = await (await get(bundleAsset.browser_download_url, "application/octet-stream")).json();

    const identity = `https://github.com/sigstore/sigstore-python/.github/workflows/release.yml@refs/tags/${rel!.tag_name}`;
    await sigstoreTrust({ identity }).verifyBytes(bundle, bytes);
    await expect(
      sigstoreTrust({ identity: "https://github.com/evil/repo/.github/workflows/release.yml@refs/heads/main" }).verifyBytes(bundle, bytes),
    ).rejects.toThrow(/sigstore verification failed/);
    await expect(sigstoreTrust({ identity }).verifyBytes(bundle, Buffer.concat([bytes, Buffer.from("x")]))).rejects.toThrow(/sigstore verification failed/);
  }, 60_000);
});
