# Architecture

About 1,400 lines of TypeScript with no runtime dependencies. Node runs the sources directly
(type stripping), so what you read is what runs.

## Modules

| File | Job |
|---|---|
| `src/manifest.ts` | The release format: manifest fields, the signed envelope, ed25519 keys, `signManifest`, and `verifyEnvelope` (trust check first, then the manifest). |
| `src/trust/` | Who may sign: `keyTrust` (ed25519 keys), `sigstoreTrust` (keyless: an exact Sigstore identity, via the optional `sigstore` package), `anyTrust`. |
| `src/sources/types.ts` | `Source` and `Offer`: the contract between where releases live and the engine. |
| `src/files.ts` | The file list (`<id>.files.json`): `scanTree`, `checkFileList`, hashing. |
| `src/sources/install.ts` | `verifiedOffer` (release.json text to a checked Offer); installing: from the file list, reusing files on disk and unpacking only missing ones from the delta or full tarball, else `installTarball` (download, hash check, unpack). Every signed source goes through it. |
| `src/sources/github.ts`, `url.ts`, `folder.ts` | The three sources. Each only finds `release.json` and opens `<id>.tgz`. |
| `src/sources/http.ts` | `fetch` with ETags, a token that never crosses a redirect, and timeouts. |
| `src/server.ts` | One app process: start `node server.js` on a free port, wait for health, stop it. |
| `src/proxy.ts` | The public HTTP server: routes to the current app, counts in-flight requests for draining, pins old deployment ids to old servers. |
| `src/state.ts` | `state.json`: high-water mark, bad releases, last good release. |
| `src/engine.ts` | The swap lifecycle (admit, install, start, wait, switch, watch, commit) and boot. |
| `src/pack.ts` | CI side: build the tarball and sign the manifest. |
| `src/config.ts` | Every environment variable, read in one place. |
| `src/cli.ts` | `keygen`, `pack`, `verify`, `run`. |
| `src/index.ts` | The public API. |

Data flows one way: `Source.poll()` returns a verified `Offer`; the engine admits it, calls
`offer.install()`, and hands the folder to `server.ts`; `proxy.ts` decides where requests go.

## Invariants

These are the rules a change must not break. Each has a test, except 5, which is structural (one queue in `engine.ts`).

1. **Nothing unverified runs.** Bytes from a source reach `tar` or `node` only after the signature
   (`verifyEnvelope`) and the hash and size of the download check out, and with a file list every
   file in the release folder, reused or unpacked, matches its signed sha256.
2. **Versions never go down.** A signed release below the high-water mark is refused, across
   restarts.
3. **Nothing found means keep running.** A signed source that finds no release answers
   `undefined` ("unchanged"), never `null` ("run the baked code").
4. **Traffic only moves to a healthy server**, and goes back to the previous one if the new one
   dies or fails 3 health checks within the watch window.
5. **One thing changes the live server at a time.** Polls, swaps, crash restarts and pruning run
   through one queue in the engine.
6. **The baked app is the floor.** If nothing else runs, it does; if even it fails, the process
   exits so the orchestrator replaces it.
7. **A signature covers exact bytes.** Every trust verifies over `envelope.signed` as sent, and
   the manifest is parsed only afterwards. Keyless accepts only message signatures, not attestations.
8. **Secrets don't leak.** The token is never sent across a redirect; the signing key is only read
   by `pack`.

## Tests

`test/` mirrors `src/`. The engine tests start real Node processes (`test/helpers.ts` writes a
tiny stand-in for a Next.js `server.js` that can be told to crash or turn unhealthy), so they
exercise ports, signals and timing for real. They take about 30 s.
