# Contributing

## Setup

```sh
npm install
npm run check      # typecheck + tests
npm run build      # dist/: bundled cli.mjs and index.mjs, plus .d.ts files
```

Node 22.18+ runs the TypeScript sources directly: `node src/cli.ts keygen` works without a build.
Keep the code runnable that way: relative imports end in `.ts`, and only erasable TypeScript
(no enums, namespaces or parameter properties; `erasableSyntaxOnly` enforces this).

## Before you open a pull request

- Read the invariants in [ARCHITECTURE.md](ARCHITECTURE.md#invariants). If your change touches
  one, say how it still holds and point to the test.
- Add or update a test for any behavior change. Engine behavior is tested with real processes in
  `test/engine.test.ts`.
- No runtime dependencies. They would run with access to the server and the release token.
- Keep `README.md`'s configuration table and `src/config.ts` in step.

## Adding a release source

A source finds the newest `release.json` and opens the files published beside it by name. Verification is shared, so a
new source is mostly API calls. Implement `Source` from `src/sources/types.ts`:

```ts
import { httpFetcher, verifiedOffer, type Source, type TrustOptions } from "next-hotprod";

export function mySource(where: string, opts: TrustOptions & { token?: string }): Source {
  const http = httpFetcher(opts.token);
  let last: string | undefined;
  return {
    async poll() {
      const text = await http.text(`${where}/release.json`);
      if (text === undefined || text === last) return undefined; // unchanged
      last = text;
      // Verifies signature, app and expiry; install() checks each download's hash. The callback
      // gets a file name (`<id>.tgz`, `<id>.files.json`, `<id>.delta.tgz`), not the release id.
      return verifiedOffer(text, opts, (name) => http.stream(`${where}/${name}`));
    },
    reset() {
      last = undefined;
    },
  };
}
```

Rules: never return an Offer that didn't come from `verifiedOffer`; when nothing is published,
return `undefined`, not `null`; never send the token anywhere but your host. Then wire a prefix
for it in `sourceFromEnv` (`src/config.ts`), add tests next to `test/sources.test.ts`, and add a
row to the README's sources table.

## Releasing (maintainers)

Bump `version` in `package.json`, update the changelog in the release notes, `npm run check`,
then run the "Publish to npm" workflow from the Actions tab (trusted publishing, no token). It
stages the version; a maintainer approves it with 2FA under Staged Packages on npmjs.com.

`prepare` builds `dist/`, so the package also installs straight from git
(`npm install github:suprraz/next-hotprod#<commit>`) before or between npm releases.
