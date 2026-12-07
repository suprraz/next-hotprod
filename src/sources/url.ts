import { httpFetcher } from "./http.ts";
import { verifiedOffer } from "./install.ts";
import type { Fetcher, Source, TrustOptions } from "./types.ts";

/**
 * Any static https host serving `<base>/release.json` and `<base>/<id>.tgz`: S3, R2, Google Cloud
 * Storage, a CDN, nginx. Polls with ETags.
 */
export function urlSource(base: string, opts: TrustOptions & { token?: string; fetcher?: Fetcher }): Source {
  if (!base.startsWith("https://") && !opts.fetcher) throw new Error(`release URL must be https: ${base}`);
  const f = opts.fetcher ?? httpFetcher(opts.token);
  const join = (name: string) => (base.endsWith("/") ? base + name : `${base}/${name}`);
  const etag: { value?: string } = {};
  let lastText: string | undefined;
  const forget = () => {
    etag.value = undefined;
    lastText = undefined;
  };
  return {
    async poll() {
      let text: string | undefined;
      try {
        text = await f.text(join("release.json"), etag);
      } catch (e) {
        // Nothing published (or it vanished): keep what runs, and offer it again if it comes back.
        if ((e as { status?: number }).status === 404) return void forget();
        throw e;
      }
      if (text === undefined || text === lastText) return undefined;
      // Remembered before verifying, so a bad release.json is reported once, not on every poll.
      lastText = text;
      return verifiedOffer(text, opts, (id) => f.stream(join(`${id}.tgz`)));
    },
    reset: forget,
  };
}
