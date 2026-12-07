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
  return {
    async poll() {
      const list = await f.text(`${api}/repos/${repo}/releases?per_page=20`, etag);
      if (list === undefined) return undefined;
      // GitHub lists newest first.
      const rel = (JSON.parse(list) as GhRelease[]).find(
        (r) => !r.draft && r.tag_name.startsWith(prefix) && r.assets.some((a) => a.name === "release.json"),
      );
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
      return verifiedOffer(text, opts, (id) => {
        const a = asset(`${id}.tgz`);
        if (!a) throw new Error(`release ${rel.tag_name} has no ${id}.tgz`);
        return raw.stream(a.url);
      });
    },
    reset() {
      etag.value = undefined;
      lastText = undefined;
    },
  };
}
