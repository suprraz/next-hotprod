# Changelog

## 0.7.0

- The old server now always runs for `HOTPROD_SKEW_MS` after a swap, so background work can finish.
  Before, one without a `deploymentId` stopped after about a minute.
- `--no-skew` cuts off every older version, not only the one it replaces.

## 0.6.0

- **A full deploy no longer rewrites the image.** Set `HOTPROD_COMMIT` in the image to the commit
  it was built from. At boot, if the newest release was signed with that commit, the server runs
  the image as is: no download, no file check. Before, the two builds' files differed by their
  `deploymentId`, so a fresh server rebuilt the release from its image file by file (13k files
  took about 6 minutes on a small instance, close to the platform's health-check limit).
- **`HOTPROD_BOOT`** tells the app whether it started while hotprod booted (`1`: a new instance or
  a full deploy) or later (`0`: a hot swap, or a restart after a crash), so a deploy notice need not
  guess from start times.
- **Faster pickup.** The example workflow now creates the GitHub release, still empty, when its
  run starts, and uploads the files at the end. Servers that see a newer release with no files yet
  check every 5 s (`HOTPROD_FAST_POLL_MS`) instead of 30 s until it is published, for 15 minutes at
  most. Polls that find nothing new are free with a token (GitHub doesn't count 304s). A failed
  run deletes its empty release. Update your workflow to get this; the old one still works.
  Fast polling needs `HOTPROD_TOKEN` (without one, GitHub counts every poll).
- A 401 or 403 on a download (rate limited, or the token lost access) no longer counts toward
  marking a release bad. For the optional file list and delta it means "use the full tarball"
  (S3 answers 403 for a missing file).
- The temp-folder fallback for `HOTPROD_ROOT` (`<tmp>/next-hotprod`) is created private, and
  refused if another user owns it or can write to it.

## 0.5.0

- **Releases ship as diffs.** `pack` also writes `<id>.files.json` (every path with its sha256,
  mode, size, or symlink target; its hash is signed into the manifest). With `--base <previous
  files.json>` it writes `<id>.delta.tgz` with only the files that changed. A server builds the
  new release from files it already has (the live release, the last good one, the baked app):
  hardlinked when on the same filesystem and with the same mode, else copied.
  A fresh server whose image already has exactly the release's files runs the image directly
  and writes nothing. It downloads the
  delta if that has every missing file, else the full tarball (still always published), writes
  only the missing files, and checks every file's sha256 before the release goes live. A fresh
  instance diffs against its own image, so it writes almost nothing. On a 24k-file test release:
  first boot on unchanged code 0.4 s (full unpack 5.3 s), a 14% swap 1.3 s. Servers before this
  version keep using the full tarball.
- **Breaking** for custom sources: the last argument of `verifiedOffer` now gets a file name
  (`<id>.tgz`, `<id>.files.json`, `<id>.delta.tgz`) instead of the release id, and must return a
  promise. Change ``(id) => open(`${id}.tgz`)`` to `(name) => open(name)`.
- A timed-out or dropped download, or a 5xx/429 from the host, is never counted toward marking a
  release bad; it is retried on the next poll.
- No `tar` program needed: `pack` and unpacking use the bundled `tar` library, so slim images
  (distroless, App Runner, Alpine-minimal) work. A problem with the machine itself (disk full,
  read-only folder, missing program) no longer counts toward marking a release bad.
- At boot the port opens as soon as the first server is healthy, not after its 60 s watch window,
  so stricter platform health checks (Railway, Render, Fly, App Runner) pass. The watch still runs;
  if it fails, the failing app keeps answering until the baked app is ready. A port that can't
  open still fails the boot at once.
- `HOTPROD_HOT_DEPLOYS=off` needs no keys, even with `HOTPROD_SOURCE` set. A source with no
  `HOTPROD_PUBLIC_KEYS` or `HOTPROD_SIGSTORE_IDENTITY` runs the baked app with a warning instead of
  refusing to start (like the switch: never a release left on disk).
- `HOTPROD_ROOT` defaults to the system temp folder when the home folder is missing or read-only.
- `exports` has `next-hotprod/cli` and `next-hotprod/package.json`.
- The app gets `HOTPROD_RELEASE_ID`, `HOTPROD_RELEASE_KIND` (`hot` or `baked`), `HOTPROD_COMMIT`
  and `HOTPROD_RELEASE_VERSION`. A hot release remembers its commit across restarts.

## 0.4.0

- `HOTPROD_EVENTS_URL`: posts deploy events (live, failed and rolled back, refused, crashed; one post per server) to a
  webhook; Slack incoming-webhook URLs work as is. `webhookLogger` does the same from code.
- `HOTPROD_HOT_DEPLOYS=off`: a switch that turns hot deploys off (the server runs the app in its
  image and fetches nothing) without removing the other settings.
- Removed `HOTPROD_SKEW_MIN_FREE` (staged as 0.3.0, never released); setting it logs a warning.
- The public port opens only once the first server is healthy (it used to answer 503 while
  booting), so orchestrators with plain TCP health checks never route to an instance too early.
- Docs: where it runs (any long-running Node host, ephemeral disks included), how a fresh
  instance boots straight into the newest release, and replay protection without a persistent disk.

## 0.2.1

- Docs: a short README that leads with what you get and a keyless quick start; the full
  reference moved to `docs/REFERENCE.md`.

## 0.2.0

- **Breaking:** `keygen` needs a place for the signing key and never prints it unless asked:
  `--github [--repo owner/repo]` stores it as the Actions secret `HOTPROD_SIGNING_KEY` with the
  `gh` CLI (never on disk), `--out <file>` writes a mode-600 file (never overwrites), `--print`
  keeps the old output for scripts.
- Docs: shipping `sigstore` beside a bundled server, its trust-root cache folder, reading a private
  bucket with a custom `Fetcher`, and GitHub's immutable OIDC subject for AWS roles.

## 0.1.0

First release: signed (ed25519 or keyless Sigstore), pull-based hot swaps for Next.js standalone
servers, with version/expiry checks, health-checked rollback, synchronized switch and skew
protection.
