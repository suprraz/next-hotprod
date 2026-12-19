# Changelog

## Unreleased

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
