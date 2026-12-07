# hotprod: `next-hotprod` (prototype)

Ship code to a self-hosted Next.js server in seconds, without a new container, without an upload
endpoint, and without trusting the place the code is downloaded from.

CI builds the app, signs it, and publishes it (GitHub Releases by default). A small supervisor on
the server polls for new releases, verifies them, starts the new code beside the old, switches
traffic once it is healthy, watches it, and switches back by itself if it falls over.

Lives in the DapT repo while it is proven on DapT; meant to become its own npm package.

## How it works

```
CI (build job, no secrets)  ->  tarball
CI (publish job, signing key) ->  release.json = ed25519 signature over {app, id, version, sha256, size, expires}
                              ->  GitHub Release "hotprod-<id>" with <id>.tgz + release.json

server: next-hotprod run
  every 30 s  poll the source (ETag; 304s are free)
              verify signature, app, expiry          -> else ignore and log
              version >= high-water mark, not bad   -> else refuse (replay protection)
              download, check sha256 + size          -> only then untar
              start `node server.js` on a free port, wait for the health path
              route new requests to it; old server keeps in-flight requests
              watch it (default 60 s) with the old server still warm
                dies or 3 failed health checks -> route back, mark the release bad
              else drain the old server and stop it
```

If nothing can be started, the code the server booted with (the "baked" folder) runs. After a
restart it runs the last release that passed its watch window.

## Security model

- **Nothing on the server accepts code.** The supervisor only makes outbound requests, so there
  is no endpoint to attack. A compromised download location (bucket, CDN, GitHub account without
  the key) can at worst withhold releases; it cannot serve code that runs.
- **Signatures**: ed25519 over the exact bytes of the manifest, checked before it is parsed. The
  tarball is trusted only through the signed sha256 and size, checked before `tar` runs.
- **Replay**: `version` must not go below the highest accepted one (kept in `state.json`), so an
  attacker can't re-serve an old, validly signed, vulnerable release. To roll back on purpose,
  publish the old code again as a new version (re-run the workflow on the old commit).
- **Freeze**: `expires` (90 days in DapT's workflow) stops an old release from being installed
  forever; re-run the workflow to re-sign.
- **App binding**: a release is signed for one app name and refused by any other.
- **Key rotation**: `HOTPROD_PUBLIC_KEYS` takes several keys; signatures carry a key id.
- **Key separation in CI**: the job that runs the build (and npm install scripts) never sees the
  signing key; a separate job with no dependency install signs and publishes.
- **Read-only token**: a private GitHub repo needs a fine-grained token with "Contents: read" on
  that one repo. The token is never sent on the redirect to GitHub's storage.

Not covered yet (see LATER.md): signing keys in a KMS or Sigstore keyless signing, a threshold of
signers, and alerting when a release is refused.

## Use

```sh
npx next-hotprod keygen     # HOTPROD_SIGNING_KEY -> CI secret, HOTPROD_PUBLIC_KEYS -> server
```

CI, after `next build` with `output: "standalone"`:

```sh
HOTPROD_SIGNING_KEY=... npx next-hotprod pack --app myapp --id "$(date -u +%Y%m%d-%H%M%S)-${SHA::7}" --next . --out release
gh release create "hotprod-<id>" release/<id>.tgz release/release.json --latest=false
```

Server (replaces `node server.js`):

```sh
HOTPROD_SOURCE=github:me/myapp HOTPROD_APP=myapp HOTPROD_PUBLIC_KEYS=... HOTPROD_TOKEN=... \
  npx next-hotprod run
```

| Variable | Default | |
|---|---|---|
| `HOTPROD_SOURCE` | (none: just run the baked app) | `github:owner/repo`, an `https://` folder with `release.json` and `<id>.tgz`, or a local folder |
| `HOTPROD_APP` | | app name releases must be signed for |
| `HOTPROD_PUBLIC_KEYS` | | trusted keys, comma separated |
| `HOTPROD_TOKEN` | | read-only token for a private source |
| `HOTPROD_TAG_PREFIX` | `hotprod-` | GitHub tag prefix |
| `PORT` | 3000 | public port; app servers use the next 99 |
| `HOTPROD_BAKED_DIR` | current folder | standalone app to run when there is no release |
| `HOTPROD_ROOT` | `~/.next-hotprod/<app>` | unpacked releases and `state.json`; keep it on a persistent disk |
| `HOTPROD_HEALTH_PATH` | `/` | answers < 400 when the app is up |
| `HOTPROD_POLL_MS` / `HOTPROD_WATCH_MS` / `HOTPROD_DRAIN_MS` | 30 s / 60 s / 5 min | |
| `HOTPROD_SKEW_MS` | 5 min | old pages keep reaching the old server this long; 0 = off |
| `HOTPROD_MIN_VERSION` | 0 | refuse anything older, even with no `state.json` |

## Old pages after a swap (skew protection)

Nothing reloads while someone is on a page. Build each release with its own Next.js
`deploymentId` (`NEXT_DEPLOYMENT_ID=<id> next build`): Next.js sends it as `x-deployment-id` on
client navigations and server actions, and the proxy routes those from the previous release to the
still-running old server for `HOTPROD_SKEW_MS` (default 5 min). A form opened before a deploy and
submitted after it reaches the code that rendered it. After the window, the next link click is a
full page load onto the new release. The previous release's `/_next/static` files are kept too.
The costs: two app servers in memory for that window, and anyone who sends the old
`x-deployment-id` can still reach the old code during it. For a security fix, sign the
release with `pack --no-skew` and the old server only finishes in-flight requests.

## Several servers

Each server polls and swaps on its own, so for a few seconds some run the new release and some the
old, as in any rolling deploy. Changes must work with old and new code side by side.

Optional synchronized switch: `pack --activate-in 120` signs an activation time into the release.
Every server downloads it, starts it and health-checks it as soon as it sees it, but moves traffic
only at that time, so the fleet switches within clock skew. A server that sees it late switches at once.

## Limits

- Swaps the app code only. A new Node version, OS packages or env vars still need a new image.
- Native modules in `node_modules` must be built for the server's OS and CPU, so build on the
  same platform (DapT builds arm64 on `ubuntu-24.04-arm`).
- Two app servers run side by side during a swap and its watch window: budget the memory.
- A server that rolls back does so alone; the others keep the release (fleet-wide rollback is in LATER.md).
