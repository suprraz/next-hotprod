import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import type { Fetcher } from "./types.ts";

/**
 * fetch with a bearer token that is never sent across a redirect (GitHub asset downloads redirect
 * to a signed storage URL, which must not see the token).
 */
export function httpFetcher(token?: string, headers: Record<string, string> = {}): Fetcher {
  async function get(url: string, extra: Record<string, string> = {}, timeoutMs = 30_000): Promise<Response> {
    const h: Record<string, string> = { "user-agent": "next-hotprod", ...headers, ...extra };
    if (token) h.authorization = `Bearer ${token}`;
    let res = await fetch(url, { headers: h, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    for (let hops = 0; res.status >= 300 && res.status < 400 && res.status !== 304; hops++) {
      const loc = res.headers.get("location");
      if (!loc || hops >= 5) throw Object.assign(new Error(`GET ${url}: bad redirect`), { status: res.status });
      const next = new URL(loc, url);
      if (next.protocol !== "https:" && new URL(url).protocol === "https:") throw new Error(`GET ${url}: redirect to non-https`);
      delete h.authorization;
      res = await fetch(next, { headers: h, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    }
    return res;
  }
  return {
    async text(url, etag) {
      const res = await get(url, etag?.value ? { "if-none-match": etag.value } : {});
      if (res.status === 304) return undefined;
      if (!res.ok) throw Object.assign(new Error(`GET ${url}: HTTP ${res.status}`), { status: res.status });
      if (etag) etag.value = res.headers.get("etag") ?? undefined;
      return res.text();
    },
    async stream(url) {
      const r = await get(url, {}, 600_000);
      if (!r.ok || !r.body) throw Object.assign(new Error(`GET ${url}: HTTP ${r.status}`), { status: r.status });
      return Readable.fromWeb(r.body as ReadableStream<Uint8Array>);
    },
  };
}
