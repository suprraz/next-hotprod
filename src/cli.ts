#!/usr/bin/env node
import fs from "node:fs";
import { parseArgs } from "node:util";
import { defaultRoot, num, sourceFromEnv } from "./config.ts";
import { startEngine } from "./engine.ts";
import { generateKeyPair, keyId, parsePublicKeys, verifyEnvelope } from "./manifest.ts";
import { pack } from "./pack.ts";

const USAGE = `next-hotswap: signed, pull-based code swaps for self-hosted Next.js

  next-hotswap keygen
      Print a new ed25519 key pair. The signing key goes in CI secrets, the public key on the server.

  next-hotswap pack --app <name> --id <id> (--next <project> | --dir <folder> | --tarball <file>)
                    [--version <n>] [--commit <sha>] [--expires-days 30] [--activate-in <seconds>] [--no-skew] [--out release]
      Write <out>/<id>.tgz and the signed <out>/release.json. Signing key: HOTSWAP_SIGNING_KEY.
      --activate-in: every server starts the release when it sees it, but switches traffic to it
      only this many seconds after signing, so a fleet switches together.
      --no-skew: old pages don't keep reaching the previous release (use for security fixes).

  next-hotswap verify <release.json> --app <name> [--tarball <file>]
      Check a release against HOTSWAP_PUBLIC_KEYS.

  next-hotswap run
      Serve the app in HOTSWAP_BAKED_DIR (default: current folder) on PORT, and swap in new signed
      releases from HOTSWAP_SOURCE. See the README for every variable.
`;

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  const env = process.env;
  switch (cmd) {
    case "keygen": {
      const k = generateKeyPair();
      console.log(`# key id ${keyId(k.publicKey)}`);
      console.log(`HOTSWAP_PUBLIC_KEYS=${k.publicKey}`);
      console.log(`HOTSWAP_SIGNING_KEY=${k.privateKey}`);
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
          next: { type: "string" },
          dir: { type: "string" },
          tarball: { type: "string" },
          out: { type: "string", default: "release" },
        },
      });
      if (!v.app || !v.id) throw new Error("--app and --id are required");
      const privateKey = env.HOTSWAP_SIGNING_KEY;
      if (!privateKey) throw new Error("HOTSWAP_SIGNING_KEY is not set");
      const r = pack({
        app: v.app,
        id: v.id,
        version: num(v.version, undefined),
        commit: v.commit,
        expiresDays: num(v["expires-days"], 30),
        activateInSeconds: num(v["activate-in"], undefined),
        noSkew: v["no-skew"],
        privateKey,
        outDir: v.out!,
        nextProject: v.next,
        dir: v.dir,
        tarball: v.tarball,
      });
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
      const m = verifyEnvelope(fs.readFileSync(positionals[0], "utf8"), { app: v.app, publicKeys: parsePublicKeys(env.HOTSWAP_PUBLIC_KEYS) });
      if (v.tarball) {
        const bytes = fs.readFileSync(v.tarball);
        const sha = (await import("node:crypto")).createHash("sha256").update(bytes).digest("hex");
        if (sha !== m.sha256 || bytes.length !== m.size) throw new Error("tarball does not match the manifest");
      }
      console.log(JSON.stringify(m, null, 2));
      return;
    }
    case "run": {
      const engine = await startEngine({
        port: num(env.PORT, 3000)!,
        bakedDir: env.HOTSWAP_BAKED_DIR || process.cwd(),
        bakedId: env.HOTSWAP_BAKED_ID || "baked",
        releaseRoot: defaultRoot(env.HOTSWAP_APP),
        source: sourceFromEnv(env),
        pollMs: num(env.HOTSWAP_POLL_MS, undefined),
        drainMs: num(env.HOTSWAP_DRAIN_MS, undefined),
        watchMs: num(env.HOTSWAP_WATCH_MS, undefined),
        skewMs: num(env.HOTSWAP_SKEW_MS, undefined),
        healthPath: env.HOTSWAP_HEALTH_PATH,
        minVersion: num(env.HOTSWAP_MIN_VERSION, undefined),
      });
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
  console.error(`next-hotswap: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
