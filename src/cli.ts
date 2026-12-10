#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import { parseArgs } from "node:util";
import { engineOptionsFromEnv, num, trustFromEnv } from "./config.ts";
import { startEngine } from "./engine.ts";
import { keygen } from "./keygen.ts";
import { verifyEnvelope } from "./manifest.ts";
import { pack } from "./pack.ts";

const USAGE = `next-hotprod: signed, pull-based code swaps for self-hosted Next.js

  next-hotprod keygen (--github [--repo owner/repo] | --out <file> | --print)
      Make an ed25519 key pair and print the public key (HOTPROD_PUBLIC_KEYS, for your servers).
      The signing key goes to one place only: --github stores it as the Actions secret
      HOTPROD_SIGNING_KEY with the gh CLI (never on disk), --out writes a mode-600 file,
      --print writes it to stdout.

  next-hotprod pack --app <name> --id <id> (--next <project> | --dir <folder> | --tarball <file>)
                    [--version <n>] [--commit <sha>] [--expires-days 30] [--activate-in <seconds>] [--no-skew] [--keyless] [--out release]
      Write <out>/<id>.tgz and the signed <out>/release.json. Signing key: HOTPROD_SIGNING_KEY.
      --activate-in: every server starts the release when it sees it, but switches traffic to it
      only this many seconds after signing, so a fleet switches together.
      --no-skew: old pages don't keep reaching the previous release (use for security fixes).
      --keyless: also sign with Sigstore using CI's identity (needs the 'sigstore' package and,
      on GitHub Actions, permission id-token: write). Without HOTPROD_SIGNING_KEY, keyless only.

  next-hotprod verify <release.json> --app <name> [--tarball <file>]
      Check a release against HOTPROD_PUBLIC_KEYS and/or HOTPROD_SIGSTORE_IDENTITY.

  next-hotprod run
      Serve the app in HOTPROD_BAKED_DIR (default: current folder) on PORT, and swap in new signed
      releases from HOTPROD_SOURCE. See the README for every variable.
`;

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  const env = process.env;
  switch (cmd) {
    case "keygen": {
      const { values: v } = parseArgs({
        args: rest,
        options: { github: { type: "boolean" }, repo: { type: "string" }, out: { type: "string" }, print: { type: "boolean" } },
      });
      // Without --repo, gh uses the repository of the current folder.
      const github = v.github ? (v.repo ?? "") : undefined;
      for (const line of await keygen({ out: v.out, github, print: v.print })) console.log(line);
      return;
    }
    case "pack": {
      const { values: v } = parseArgs({
        args: rest,
        options: {
          app: { type: "string" },
          id: { type: "string" },
          version: { type: "string" },
          commit: { type: "string" },
          "expires-days": { type: "string" },
          "activate-in": { type: "string" },
          "no-skew": { type: "boolean" },
          keyless: { type: "boolean" },
          next: { type: "string" },
          dir: { type: "string" },
          tarball: { type: "string" },
          out: { type: "string", default: "release" },
        },
      });
      if (!v.app || !v.id) throw new Error("--app and --id are required");
      const privateKey = env.HOTPROD_SIGNING_KEY || undefined;
      if (!privateKey && !v.keyless) throw new Error("set HOTPROD_SIGNING_KEY, or pass --keyless");
      const r = await pack({
        keyless: v.keyless,
        app: v.app,
        id: v.id,
        version: num(v.version),
        commit: v.commit,
        expiresDays: num(v["expires-days"]) ?? 30,
        activateInSeconds: num(v["activate-in"]),
        noSkew: v["no-skew"],
        privateKey,
        outDir: v.out!,
        nextProject: v.next,
        dir: v.dir,
        tarball: v.tarball,
      });
      if (r.native.length) {
        const targets = [...new Set(r.native.map((f) => `${f.platform} ${f.arch}`))].join(", ");
        const pkgs = [...new Set(r.native.map((f) => f.pkg))].join(", ");
        const msg = `native add-ons in this release: ${pkgs} (built for ${targets}). Servers on another OS or CPU will refuse it; build on the same platform as your servers.`;
        console.error(env.GITHUB_ACTIONS ? `::warning title=next-hotprod::${msg}` : `warning: ${msg}`);
      }
      console.log(JSON.stringify({ tarball: r.tarball, envelope: r.envelope, ...r.manifest }, null, 2));
      return;
    }
    case "verify": {
      const { values: v, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { app: { type: "string" }, tarball: { type: "string" } },
      });
      if (!positionals[0] || !v.app) throw new Error("usage: verify <release.json> --app <name>");
      const m = await verifyEnvelope(fs.readFileSync(positionals[0], "utf8"), { app: v.app, trust: trustFromEnv(env) });
      if (v.tarball) {
        const bytes = fs.readFileSync(v.tarball);
        const sha = crypto.createHash("sha256").update(bytes).digest("hex");
        if (sha !== m.sha256 || bytes.length !== m.size) throw new Error("tarball does not match the manifest");
      }
      console.log(JSON.stringify(m, null, 2));
      return;
    }
    case "run": {
      const engine = await startEngine(engineOptionsFromEnv(env));
      const shutdown = () => void engine.stop().then(() => process.exit(0));
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      return;
    }
    default:
      process.stdout.write(USAGE);
      if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 2;
  }
}

main(process.argv.slice(2)).catch((e) => {
  console.error(`next-hotprod: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
