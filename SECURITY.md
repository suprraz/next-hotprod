# Security

hotprod puts new code into production without a human at the server, so the design starts from
one question: **who can make a server run code?** The answer should be "only someone holding the
signing key", and even they cannot make it go backwards.

## Threat model

| Attacker controls | What they can do | Why not more |
|---|---|---|
| The network path to the source | Withhold or delay releases | TLS, then signatures: altered bytes fail verification |
| The release host (bucket, CDN, GitHub repo or account) | Withhold releases, delete them, re-serve old ones | Without the key they can't sign; old ones are refused (version), stale ones expire; a missing release means "keep what runs", never "go back" |
| The CI build job (a malicious dependency) | Ship whatever that build produces, signed | Nothing stops this: it is your code. Keep the signing key out of the build job so it can't be stolen and reused later |
| The signing key | Ship any code | Keep it in one CI secret; rotate by adding a new public key, then removing the old one. Or sign keylessly: then there is no key |
| With keyless signing: the trusted workflow on the trusted branch | Ship any code | Protect that branch and workflow file as you would a key. Other repos, workflows and branches are refused |
| A client of the app | Send an old `x-deployment-id` to reach the previous build during the skew window | Sign security fixes with `--no-skew` |
| The server's disk | Everything | Out of scope |

## What the server checks, in order

1. `release.json` is at most 64 KB and parses as an envelope.
2. **Signature** over the exact bytes of the manifest, before anything in it is read: ed25519 by a
   key in `HOTPROD_PUBLIC_KEYS`, or (keyless) a Sigstore message signature whose certificate names
   exactly `HOTPROD_SIGSTORE_IDENTITY`, issued by Sigstore's CA and recorded in its transparency
   log. A DSSE attestation is not accepted in place of a signature.
3. **Manifest**: well-formed fields; `id` limited to `[A-Za-z0-9._-]{1,64}` (it becomes a path).
4. **App**: `app` equals `HOTPROD_APP`, so a key shared by several apps can't cross them.
5. **Expiry**: `expires` is in the future (freeze protection: a host can't pin you to an old
   release forever).
6. **Version**: not below the highest version accepted (`state.json`, or `HOTPROD_MIN_VERSION`):
   no replay of old, validly signed, vulnerable releases. To roll back on purpose, publish the old
   code again as a new version.
7. **Not known bad**: releases that failed to start or failed their watch window are never retried.
8. **Tarball**: downloaded to a temporary file, size and sha256 checked against the manifest,
   and only then unpacked into a fresh folder by the bundled `tar` library (no `tar` program):
   no owners from the archive, nothing outside the folder (absolute paths, `..`, links leading
   out), and any such entry fails the whole release.
9. **File list and delta** (releases with `files` in the manifest): `<id>.files.json` and
   `<id>.delta.tgz` are checked against their signed sha256 and size like the tarball. The list's
   paths are relative, unique, without `.` or `..`, every parent is a folder in the list (so no
   path goes through a symlink), and symlinks are relative and stay inside the release. Files are
   reused from disk or unpacked from a tarball only at listed paths, and every file's sha256 is
   checked before the release can run. An unusable list falls back to the full tarball.

## Other properties

- **No inbound surface.** hotprod opens one port, the app's own; it only proxies to the app.
  There is no admin or deploy endpoint.
- **Tokens stay put.** `HOTPROD_TOKEN` is sent only to the configured host, never on a redirect
  (GitHub asset downloads redirect to signed storage URLs), and never over plain http.
- **Key separation in CI.** The example workflow builds in one job and signs in another that
  installs nothing from your repository.
- **Key rotation.** Signatures carry a key id; servers accept any key in `HOTPROD_PUBLIC_KEYS`.

## Known gaps

- One signature is enough; there is no threshold of signers yet.
- With keys, the signing key is a long-lived secret (keyless signing avoids it; KMS-held keys are
  on the roadmap).
- Keyless signing trusts GitHub's OIDC issuer and Sigstore's public infrastructure, and puts the
  signer's repository and workflow names in public logs.
- The high-water mark is only as durable as `HOTPROD_ROOT`. On ephemeral disks, set
  `HOTPROD_MIN_VERSION` (for example to the version your image was built from).
- A release that rolls back on one server does not roll back the others.

## Reporting a vulnerability

Please don't open a public issue. Use GitHub's private vulnerability reporting on this repository
("Security" tab, "Report a vulnerability").
