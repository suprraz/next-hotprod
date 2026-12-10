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

In your Next.js project (on GitHub), once:

```sh
npx next-hotprod init      # then commit and push the files it adds
```

In production, start the app with `npx next-hotprod run` instead of `node server.js` or
`next start`. In a Dockerfile that copies `.next/standalone`:

```dockerfile
RUN npm install --prefix /opt/hotprod next-hotprod sigstore@5
CMD ["/opt/hotprod/node_modules/.bin/next-hotprod", "run"]
```

Then, to ship:

```sh
npx next-hotprod deploy
```

That's it: live within seconds of the build finishing. No keys, no secrets, no settings on the
server, and your own scripts are untouched. Want every push to deploy? `init --on-push` (skip it
if your host already deploys on push).

Private repo? Give servers `HOTPROD_TOKEN` (read-only), and consider
[signing with a key](docs/REFERENCE.md#signing-with-a-key), since keyless signing logs the repo
name publicly.

## Will it fit my setup?

- **Any host that runs a Node process**: a VM, Docker, ECS, App Runner, Fly, Railway, Kubernetes.
  Not serverless (Vercel, Lambda), where there is no process to swap into.
- **No persistent disk needed.** A new or replaced instance fetches the newest release before it
  takes traffic, so autoscaling never serves stale code. Your image stays the same; ship a new
  one only for a Node or OS upgrade.
- **Full and hot deploys together.** Keep deploying images your usual way (App Runner, ECS, Fly,
  Kubernetes) and use hot deploys for quick changes, or the other way round. A new image always
  wins over an older hot release, and a hot release made after the image still applies. Nothing
  to set.
- **Off switch.** `HOTPROD_HOT_DEPLOYS=off` turns hot deploys off: the server runs the app in its
  image and fetches nothing. Remove it to turn them back on.

## More

- [Reference](docs/REFERENCE.md): how it works, other release hosts (S3, any static URL), all
  settings, several servers, limits.
- [SECURITY.md](SECURITY.md): threat model.

Status: early (0.x), running one production app. MIT licensed.
