# Changelog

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
