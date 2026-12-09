# Changelog

## Unreleased

- `HOTPROD_EVENTS_URL`: posts deploy events (live, failed and rolled back, refused, crashed) to a
  webhook; Slack incoming-webhook URLs work as is. `webhookLogger` does the same from code.
- `HOTPROD_PULL_ON_BOOT` (default `true`): set `false` for image first: new instances start on
  their baked code and apply only releases signed after they started, e.g. when hot releases are
  for emergencies only.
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
