# hotprod: zero-downtime deploys for self-hosted Next.js

**Deploy self-hosted Next.js in seconds, without rebuilding your Docker image.** Push to main, and
your running server swaps in the new code with no new container, no dropped requests, and
automatic rollback if it breaks. A Vercel-style deploy experience on your own EC2, ECS, App Runner,
Fly, Railway, Docker or Kubernetes.

- **Fast.** New code is live seconds after CI finishes. No image build, no container restart.
- **Zero downtime.** The new version starts beside the old one and takes traffic only once healthy.
- **Safe.** A crash in the first minute rolls back on its own. Pages open during a deploy keep working.
- **Secure by default.** Every release is signed by your CI. Servers pull and verify; nothing on
  them accepts uploads, and there are no keys to manage.

## Try it

**1.** In `next.config`, set `output: "standalone"`.

**2.** Copy [`examples/github-actions.yml`](examples/github-actions.yml) to
`.github/workflows/hotprod.yml` and set your app name in it. Each run builds, signs and publishes a
release.

**3.** On your server, start the app through hotprod instead of `node server.js`:

```sh
# in your standalone app folder (.next/standalone, with static files copied in)
npm i next-hotprod sigstore
HOTPROD_SOURCE=github:me/my-app \
HOTPROD_APP=my-app \
HOTPROD_SIGSTORE_IDENTITY=https://github.com/me/my-app/.github/workflows/hotprod.yml@refs/heads/main \
  npx next-hotprod run
```

That's it. Every release your workflow publishes goes live within about 30 seconds, or a few
seconds with a `HOTPROD_TOKEN` (read-only; GitHub only allows fast checks with one).

Private repo? The token is required, and consider
[signing with a key](docs/REFERENCE.md#signing-with-a-key), since keyless signing logs the repo
name publicly.

## Will it fit my setup?

- **Any host that runs a Node process**: a VM, Docker, ECS, App Runner, Fly, Railway, Kubernetes.
  Not serverless (Vercel, Lambda), where there is no process to swap into.
- **No persistent disk needed.** A new or replaced instance fetches the newest release before it
  takes traffic, so autoscaling never serves stale code. Your image stays the same; ship a new
  one only for a Node or OS upgrade.
- **Off switch.** `HOTPROD_HOT_DEPLOYS=off` turns hot deploys off: the server runs the app in its
  image and fetches nothing, and needs no keys. Remove it to turn them back on.
- **No tools needed in the image.** Unpacking uses no `tar` binary, so distroless and other slim
  images work.
- **Rebuilding the image too?** Set `HOTPROD_COMMIT` in it to the commit it was built from. A new
  instance then runs the image as is when it matches the newest release, with nothing to fetch
  ([two lines in your Dockerfile](docs/REFERENCE.md#full-deploys-a-new-image)).
- **Releases ship as diffs.** Servers reuse unchanged files from what they already have, the baked
  app included, and download and write only what changed; every file's hash is checked first.
- **Setup is the 3 steps above**: one config line, one workflow file, one start command.

## More

- [Reference](docs/REFERENCE.md): how it works, other release hosts (S3, any static URL), all
  settings, several servers, limits.
- [SECURITY.md](SECURITY.md): threat model.

Status: early (0.x), running one production app. MIT licensed.
