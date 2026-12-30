# hotprod reference

Everything the [README](../README.md) leaves out.

## Signing with a key

Keyless signing needs nothing stored, but it records the repository name in Sigstore's public
logs. For a private repository, sign with an ed25519 key instead:

```sh
npx next-hotprod keygen --github     # signing key -> Actions secret HOTPROD_SIGNING_KEY, via gh
# prints HOTPROD_PUBLIC_KEYS=...     -> set it on your servers
```

The signing key is never printed or written to disk. Not on GitHub? `--out <file>` writes it to a
mode-600 file for your CI's secret store. In the example workflow, pass `HOTPROD_SIGNING_KEY` to
the Sign step and drop `--keyless`; servers set `HOTPROD_PUBLIC_KEYS` instead of
`HOTPROD_SIGSTORE_IDENTITY`. To move between the two, set both on servers: either signature is
accepted until you remove one.

Without the example workflow, the CI steps are:

```sh
ID=$(date -u +%Y%m%d-%H%M%S)-${GITHUB_SHA::7}
NEXT_DEPLOYMENT_ID=$ID npm run build
# The previous release's file list, so pack can add a delta (optional; skipped if missing).
PREV=$(gh release list --json tagName --jq '[.[] | select(.tagName | startswith("hotprod-"))][0].tagName')
[ -n "$PREV" ] && gh release download "$PREV" --pattern '*.files.json' --dir base || true
npx next-hotprod pack --keyless --app my-app --id $ID --next . --base base --out rel   # or HOTPROD_SIGNING_KEY=...
gh release create hotprod-$ID rel/* --latest=false
```

## How it works

```
CI     build job (no secrets)    next build -> tarball
       publish job (signing key) release.json: ed25519 over {app, id, version, sha256, size, expires,
                                 and the sha256 of the file list and the delta}
                                 -> GitHub Release hotprod-<id>: <id>.tgz (whole release),
                                    <id>.files.json (every file's sha256), <id>.delta.tgz (changed
                                    files only, with --base), release.json

server next-hotprod run          proxy on PORT, your app on a private port behind it
       every 30 s                poll the source (ETags; unchanged answers cost nothing)
                                 verify signature, app, expiry; refuse old versions
                                 download the file list, check its signed sha256
                                 reuse files already on disk (live release, last good, baked app)
                                 download the delta (or the full tarball if the delta lacks a
                                 file), check its sha256, unpack only the missing files
                                 check every file's sha256
                                 start the new app beside the old one, wait until healthy
                                 route new requests to it
                                 watch it for 60 s; on a crash or 3 failed health checks, route back
                                 drain the old app and stop it
```

At boot the server checks the source first and opens its port as soon as the newest release is
healthy, so a new instance never takes traffic on stale code, even behind a plain TCP health check.
The port opens a second or so after the app is up; the 60 s watch window then runs with traffic,
so platforms with strict boot health checks (Railway, Render, Fly, App Runner) see a fast boot.
If the release fails its watch, the server falls back to the baked app. Only if the source can't
be reached does it start the baked app, and it moves to the newest release on the next poll.

**Ephemeral disks** (App Runner, Fargate without a volume, autoscaled VMs): each instance downloads
the newest release when it starts. What a persistent `HOTPROD_ROOT` adds is replay protection
across restarts: without it, someone who controls your release source could serve an older,
still unexpired signed release to a fresh instance. Set `HOTPROD_MIN_VERSION` when you build the
image, to its build time in Unix seconds (`date +%s`), to bound that.

The folder the server started from is the floor: if no release can run, that does. After a
restart the server runs the last release that passed its watch window.

## Keyless signing

Instead of a key, CI can sign with its own identity through [Sigstore](https://www.sigstore.dev):
GitHub gives each workflow run a short-lived identity token, Sigstore turns it into a certificate
valid for about 10 minutes that names the workflow, and the server trusts that name. There is no
signing key to store, leak or rotate.

```sh
# CI (GitHub Actions job with `permissions: id-token: write`)
npm i sigstore
npx next-hotprod pack --keyless --app my-app --id $ID --next . --out rel

# server
npm i sigstore
HOTPROD_SIGSTORE_IDENTITY=https://github.com/me/my-app/.github/workflows/hotprod.yml@refs/heads/main \
  HOTPROD_SOURCE=github:me/my-app HOTPROD_APP=my-app npx next-hotprod run
```

The identity is exact: another repository, workflow file or branch is refused. Version, expiry and
hash checks are the same as with keys. `sigstore` is an optional dependency, needed only on
machines that sign or verify this way, and verification fetches Sigstore's trust root
(`tuf-repo-cdn.sigstore.dev`) and refreshes it daily.

**Bundled servers.** next-hotprod loads `sigstore` at runtime by name, so a bundler (esbuild,
webpack) leaves it out. If you bundle your server, ship `sigstore` beside the bundle: e.g. a small
`package.json` with only `sigstore` and `npm ci --omit=dev` into a `node_modules` next to it. Its trust
root cache lives under `$XDG_DATA_HOME` (default `~/.local/share`): point that at a writable
folder if your server user has no home.

Signing records the identity (repository, workflow, commit) in Sigstore's **public** transparency
logs. That's ideal for open-source apps; for a private repository it publishes its name, so
consider [a key](#signing-with-a-key).

## Release sources

| `HOTPROD_SOURCE` | Where releases come from |
|---|---|
| `github:owner/repo` | The newest GitHub Release whose tag starts with `hotprod-`. A private repo needs `HOTPROD_TOKEN`: a fine-grained token with *Contents: read* on that repo only. |
| `https://host/path/` | Any static host serving `release.json` and `<id>.tgz`: S3, R2, GCS, a CDN, nginx. |
| `/a/local/folder` | The same two files in a folder, e.g. a mounted volume. |

**A private bucket, from code.** `urlSource(base, { app, trust, fetcher })` takes any `Fetcher`
(`text(url, etag)` and `stream(url)`), so a server can read a private S3 bucket with its own cloud
role instead of a token: wrap `GetObjectCommand`, return `undefined` on 304 and throw
`{ status: 404 }` when `release.json` is missing. With GitHub Actions publishing to AWS through
OIDC, note that repositories created after July 2026 get an immutable subject,
`repo:<owner>@<owner-id>/<repo>@<repo-id>:ref:refs/heads/main`, in the token: match that in the
IAM role's trust policy.

Trust comes from the signature, not the host, so a compromised bucket or repo can withhold
releases but cannot make a server run its code. New sources are small; see
[CONTRIBUTING.md](../CONTRIBUTING.md#adding-a-release-source).

## Configuration

| Variable | Default | |
|---|---|---|
| `HOTPROD_SOURCE` | none: just run the app | see above |
| `HOTPROD_APP` | | app name releases must be signed for |
| `HOTPROD_PUBLIC_KEYS` | | trusted public keys, comma separated (several for key rotation) |
| `HOTPROD_SIGSTORE_IDENTITY` | | keyless: the exact signer identity to trust: a GitHub workflow URI (see above), or an email for other CI systems and cloud service accounts |
| `HOTPROD_SIGSTORE_ISSUER` | GitHub Actions | keyless: the identity's OIDC issuer |
| `HOTPROD_TOKEN` | | read-only token for a private source |
| `HOTPROD_TAG_PREFIX` | `hotprod-` | GitHub release tag prefix |
| `PORT` | `3000` | public port; app servers use the next 99 ports |
| `HOTPROD_BAKED_DIR` | current folder | the app to run when there is no release |
| `HOTPROD_BAKED_ID` | `baked` | its release id in logs |
| `HOTPROD_COMMIT` | | the git commit the image was built from (e.g. `ARG COMMIT` + `ENV HOTPROD_COMMIT=$COMMIT` in the Dockerfile). At boot, a release signed with the same commit (`pack --commit`) runs from the image as is: nothing is downloaded or checked, even when the two builds' files differ (each build has its own `deploymentId`). Full or abbreviated ids, at least 7 digits |
| `HOTPROD_ROOT` | `~/.next-hotprod/<app>`, or `<system temp>/next-hotprod/<app>` when the home folder is missing or read-only | unpacked releases and `state.json`. Ephemeral is fine (a fresh instance fetches the newest release before serving); a persistent disk also keeps the replay protection across restarts (see How it works). |
| `HOTPROD_HEALTH_PATH` | `/` | answers below 400 when the app is up |
| `HOTPROD_POLL_MS` | `30000` | how often to check for a release |
| `HOTPROD_FAST_POLL_MS` | `5000` | how often to check while a release is being built: GitHub source with `HOTPROD_TOKEN` only (unauthenticated polls count against GitHub's 60 an hour), when the workflow creates the release, still empty, at the start of its run (as the example does). For 15 minutes at most per release; `0` = off |
| `HOTPROD_WATCH_MS` | `60000` | how long a new release is watched before it counts as good |
| `HOTPROD_SKEW_MS` | `300000` | how long the old server keeps running after a swap, for old pages and background work; set it longer than your longest job; `0` = off |
| `HOTPROD_DRAIN_MS` | `300000` | how long in-flight requests may take to finish on the old server |
| `HOTPROD_EVENTS_URL` | | webhook for deploy events: a release went live, failed and rolled back, was refused, or a server crashed. Posts JSON with a `text` field, so a Slack incoming-webhook URL works as is. Swaps and rollbacks are always sent; a repeating error once an hour. Credentials and query strings are stripped from URLs. Each server posts its own events |
| `HOTPROD_HOT_DEPLOYS` | `on` | `off`: the switch. Run exactly the app in the image (not a release left on disk) and fetch nothing, with the other settings left in place; no keys needed. Takes effect on restart. With `HOTPROD_SOURCE` set but neither `HOTPROD_PUBLIC_KEYS` nor `HOTPROD_SIGSTORE_IDENTITY`, the server also runs just the app in the image, with a warning |
| `HOTPROD_MIN_VERSION` | `0` | refuse anything older, even with no `state.json` |

Logs are one JSON object per line on stdout (`"src":"hotprod"`).

### What your app is told

Each app process gets these environment variables, for example for a deploy notice:

| Variable | |
|---|---|
| `HOTPROD_RELEASE_ID` | the release id it runs (`HOTPROD_RELEASE` is the same, kept for older apps) |
| `HOTPROD_RELEASE_KIND` | `hot` for a release swapped in, `baked` for the app in the image (a full deploy) |
| `HOTPROD_COMMIT` | the commit signed into the release (`pack --commit`); for the baked app, whatever the image set |
| `HOTPROD_RELEASE_VERSION` | the signed version of a hot release |
| `HOTPROD_BOOT` | `1` when the server started while hotprod booted (a new instance or a full deploy), `0` for a hot swap or a restart after a crash |

Wrapper scripts can find the CLI with `import.meta.resolve("next-hotprod/cli")` (or
`require.resolve`), and the package's `package.json` at `next-hotprod/package.json`.

## `pack` options

| Option | |
|---|---|
| `--app`, `--id` | required. `--id` names the tarball and folder (`[A-Za-z0-9._-]`, up to 64). |
| `--next <dir>` / `--dir <dir>` / `--tarball <file>` | a Next.js project after `next build`, a ready folder with `server.js`, or a ready tarball |
| `--version <n>` | must only go up; defaults to the current time in seconds |
| `--expires-days <n>` | default 30; re-sign (re-run CI) before it passes |
| `--activate-in <s>` | synchronized switch for several servers, see below |
| `--no-skew` | for security fixes: old pages stop reaching the old code at once |
| `--keyless` | sign with Sigstore using CI's identity; with `HOTPROD_SIGNING_KEY` set too, signs both ways |
| `--base <file or dir>` | the previous release's `<id>.files.json` (or a folder with one): also write `<id>.delta.tgz` with only the changed files. Missing: no delta, a warning. |

`pack` writes `<id>.tgz`, `<id>.files.json`, `release.json` and, with `--base`, `<id>.delta.tgz`
into `--out`. Publish all of them. Servers take unchanged files from what is on disk, hardlinked
when on the same filesystem and with the same mode, otherwise copied. A hardlinked file is shared
between releases, so a file the app rewrites in place (an ISR page under `.next/server/app`)
changes in all of them; the next install notices the hash change and fetches that file again.
A fresh server whose image already holds exactly the release's files runs the image as is and
writes nothing. So does one whose image was built from the release's commit, when the image sets
`HOTPROD_COMMIT`; without it, a full deploy diffs its image against the release file by file.

## Old pages after a swap

Nothing reloads while someone is on a page. Build each release with its own `deploymentId`
(`NEXT_DEPLOYMENT_ID=<id> next build`). Next.js sends it as `x-deployment-id` on client
navigations and server actions, and for `HOTPROD_SKEW_MS` after a swap the proxy routes those from
the previous build to the old server, which is still running. A form opened before a deploy and
submitted after it reaches the code that rendered it. After the window, the next link click is a
full page load of the new release. The previous release's `/_next/static` files are kept as well.

The cost is two app servers in memory for that window. Anyone can send an old `x-deployment-id`,
so for a security fix sign the release with `--no-skew`.

## Full deploys (a new image)

When you also ship a new image, tell it which commit it holds, so a fresh server runs it as is
instead of comparing it with the newest release file by file:

```dockerfile
ARG COMMIT
ENV HOTPROD_COMMIT=$COMMIT
```

and build with `docker build --build-arg COMMIT=$(git rev-parse HEAD) .` (in GitHub Actions,
`--build-arg COMMIT=${{ github.sha }}`). The release must be packed with the same commit
(`pack --commit`, as the example workflow does). Your app sees `HOTPROD_BOOT=1` when it starts
this way, so a deploy notice can tell a full deploy from a hot swap.

## Several servers

Each server polls and swaps on its own, so for a few seconds some run the new release and some
the old, as in any rolling deploy: changes must work with both side by side. To narrow that,
`pack --activate-in 120` signs an activation time into the release. Every server downloads,
starts and health-checks it as soon as it sees it, but moves traffic only at that time. A server
that rolls back does so alone.

## Limits

- Swaps app code only. A new Node version, OS packages or environment variables need a new image.
- Native modules must be built for the servers' OS and CPU: build on the same platform.
- Two app servers share the machine during a swap, its watch window and the skew window.

