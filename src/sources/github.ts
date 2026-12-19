import { httpFetcher } from "./http.ts";
import { verifiedOffer } from "./install.ts";
import type { Fetcher, Source, TrustOptions } from "./types.ts";

interface GhAsset {
  name: string;
  url: string;
}
interface GhRelease {
  tag_name: string;
  draft: boolean;
  assets: GhAsset[];
}

/**
 * GitHub Releases on `owner/repo`: the newest release whose tag starts with `tagPrefix` and that
 * carries `release.json` and `<id>.tgz`. A private repo needs a read-only token (a fine-grained
 * token with "Contents: read" on that one repo). Polls use ETags, and 304s don't count against
 * GitHub's rate limit.
 *
 * A newer release with the prefix but no `release.json` yet is one CI announced when its build
 * started (see examples/github-actions.yml): `pending()` names it, so servers check more often
 * until its files are uploaded.
 */
export function githubSource(
  repo: string,
  opts: TrustOptions & { token?: string; tagPrefix?: string; api?: string; fetcher?: Fetcher },
): Source {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`bad GitHub repo "${repo}" (want owner/name)`);
  const api = opts.api ?? "https://api.github.com";
  const prefix = opts.tagPrefix ?? "hotprod-";
  const f = opts.fetcher ?? httpFetcher(opts.token, { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" });
  const raw = opts.fetcher ?? httpFetcher(opts.token, { accept: "application/octet-stream" });
  const etag: { value?: string } = {};
  let lastText: string | undefined;
  let pending: string | undefined;
  return {
    async poll() {
      const list = await f.text(`${api}/repos/${repo}/releases?per_page=20`, etag);
      if (list === undefined) return undefined;
      // GitHub lists newest first.
      const ours = (JSON.parse(list) as GhRelease[]).filter((r) => !r.draft && r.tag_name.startsWith(prefix));
      const at = ours.findIndex((r) => r.assets.some((a) => a.name === "release.json"));
      const rel = at < 0 ? undefined : ours[at];
      // Newer than the newest published one and still without files: being built.
      pending = at === 0 ? undefined : ours[0]?.tag_name;
      if (!rel) {
        // Also forget lastText, so the same release is offered again if it comes back.
        lastText = undefined;
        return undefined;
      }
      const asset = (name: string) => rel.assets.find((a) => a.name === name);
      let text: string | undefined;
      try {
        text = await raw.text(asset("release.json")!.url);
      } catch (e) {
        etag.value = undefined; // so the next poll tries again
        throw e;
      }
      if (text === undefined || text === lastText) return undefined;
      lastText = text;
      return verifiedOffer(text, opts, async (name) => {
        const a = asset(name);
        if (!a) throw new Error(`release ${rel.tag_name} has no ${name}`);
        return raw.stream(a.url);
      });
    },
    reset() {
      etag.value = undefined;
      lastText = undefined;
    },
    // Only with a token: unauthenticated requests count against GitHub's 60 an hour even when
    // they answer 304, so polling every few seconds would lock the server out of its source.
    pending: () => (opts.token ? pending : undefined),
  };
}
