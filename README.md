# hotprod

**Deploy self-hosted Next.js in seconds.** Push to main, and your running server swaps in the new
code with no new container, no dropped requests, and automatic rollback if it breaks.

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

That's it. Every release your workflow publishes goes live within about 30 seconds.

Private repo? Add `HOTPROD_TOKEN` (read-only), and consider
[signing with a key](docs/REFERENCE.md#signing-with-a-key), since keyless signing logs the repo
name publicly.

## Will it fit my setup?

- **Any host that runs a Node process**: a VM, Docker, ECS, App Runner, Fly, Railway, Kubernetes.
  Not serverless (Vercel, Lambda), where there is no process to swap into.
- **No persistent disk needed.** A new or replaced instance fetches the newest release before it
  takes traffic, so autoscaling never serves stale code. Your image stays the same; ship a new
  one only for a Node or OS upgrade.
- **Small instances.** Two servers run side by side only during a swap. When memory is tight,
  hotprod stops the old one right after the new one proves healthy (about a minute).
- **Setup is the 3 steps above**: one config line, one workflow file, one start command.

## More

- [Reference](docs/REFERENCE.md): how it works, other release hosts (S3, any static URL), all
  settings, several servers, limits.
- [SECURITY.md](SECURITY.md): threat model.

Status: early (0.x), running one production app. MIT licensed.
