import os from "node:os";
import path from "node:path";
import { jsonLog, type EngineOptions } from "./engine.ts";
import { webhookLogger } from "./events.ts";
import { bakedDirFor, builtAt, readProjectSettings } from "./project.ts";
import { parsePublicKeys } from "./manifest.ts";
import { anyTrust, keyTrust, sigstoreTrust, type Trust } from "./trust/index.ts";
import { folderSource, githubSource, urlSource, type Source } from "./sources/index.ts";

/**
 * Every environment variable next-hotprod reads, in one place. README.md documents the same list.
 */
type Env = Record<string, string | undefined>;

/**
 * The signed source the environment describes, or null when HOTPROD_SOURCE is unset.
 *   HOTPROD_SOURCE       github:owner/repo | https://host/path/ | /local/folder
 *   HOTPROD_APP          app name releases must be signed for
 *   who may sign         see trustFromEnv
 *   HOTPROD_TOKEN        optional read-only token (GitHub: fine-grained, Contents: read)
 *   HOTPROD_TAG_PREFIX   GitHub release tag prefix, default "hotprod-"
 */
export function sourceFromEnv(env: Env = process.env): Source | null {
  const spec = env.HOTPROD_SOURCE;
  if (!spec) return null;
  const app = env.HOTPROD_APP;
  if (!app) throw new Error("HOTPROD_APP is required with HOTPROD_SOURCE");
  const trust = { app, trust: trustFromEnv(env) };
  const token = env.HOTPROD_TOKEN || undefined;
  if (spec.startsWith("github:")) return githubSource(spec.slice("github:".length), { ...trust, token, tagPrefix: env.HOTPROD_TAG_PREFIX });
  if (spec.startsWith("https://")) return urlSource(spec, { ...trust, token });
  if (/^[a-z]+:\/\//.test(spec) && !spec.startsWith("file://")) throw new Error("HOTPROD_SOURCE must be github:, https:// or a local folder");
  return folderSource(spec.replace(/^file:\/\//, ""), trust);
}

/**
 * Who may sign releases. At least one of:
 *   HOTPROD_PUBLIC_KEYS        ed25519 public keys, comma separated
 *   HOTPROD_SIGSTORE_IDENTITY  keyless: the exact signer identity, e.g.
 *                              https://github.com/o/r/.github/workflows/release.yml@refs/heads/main
 *   HOTPROD_SIGSTORE_ISSUER    its OIDC issuer (default: GitHub Actions)
 * With both, a release signed either way is accepted (for moving from keys to keyless).
 */
export function trustFromEnv(env: Env = process.env): Trust {
  const trusts: Trust[] = [];
  const keys = parsePublicKeys(env.HOTPROD_PUBLIC_KEYS);
  if (keys.length) trusts.push(keyTrust(keys));
  if (env.HOTPROD_SIGSTORE_IDENTITY) {
    trusts.push(sigstoreTrust({ identity: env.HOTPROD_SIGSTORE_IDENTITY, issuer: env.HOTPROD_SIGSTORE_ISSUER || undefined }));
  }
  if (!trusts.length) throw new Error("set HOTPROD_PUBLIC_KEYS or HOTPROD_SIGSTORE_IDENTITY to say who may sign releases");
  return anyTrust(trusts);
}

/**
 * Engine options for `next-hotprod run`:
 *   PORT                 public port (default 3000)
 *   HOTPROD_BAKED_DIR    app to run with no release (default: current folder, or .next/standalone
 *                        from a project root)
 *   HOTPROD_BAKED_ID     its release id (default "baked")
 *   HOTPROD_ROOT         releases and state.json (default ~/.next-hotprod/<app>)
 *   HOTPROD_HEALTH_PATH  default "/"
 *   HOTPROD_POLL_MS, HOTPROD_WATCH_MS, HOTPROD_SKEW_MS, HOTPROD_DRAIN_MS, HOTPROD_MIN_VERSION
 *   HOTPROD_IMAGE_VERSION  when the baked app was built (default: its file times; 0 = ignore)
 *   HOTPROD_HOT_DEPLOYS    "off": the switch. Serve exactly the app in the image; fetch nothing
 *   HOTPROD_EVENTS_URL     webhook for deploy events (Slack incoming-webhook URLs work as is)
 */
export function engineOptionsFromEnv(env: Env = process.env, cwd: string = process.cwd()): EngineOptions {
  // Settings `next-hotprod init` put in package.json fill in whatever the environment leaves out.
  const p = readProjectSettings(cwd);
  env = {
    ...(p.app ? { HOTPROD_APP: p.app } : {}),
    ...(p.source ? { HOTPROD_SOURCE: p.source } : {}),
    ...(p.identity && !env.HOTPROD_PUBLIC_KEYS ? { HOTPROD_SIGSTORE_IDENTITY: p.identity } : {}),
    ...Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== "")),
  };
  if (env.HOTPROD_SKEW_MIN_FREE) {
    console.warn("HOTPROD_SKEW_MIN_FREE is no longer supported and is ignored; set HOTPROD_SKEW_MS=0 to turn the skew window off");
  }
  if (env.HOTPROD_EVENTS_URL && !/^https?:\/\//.test(env.HOTPROD_EVENTS_URL)) {
    throw new Error("HOTPROD_EVENTS_URL must be an http(s) URL");
  }
  const bakedDir = env.HOTPROD_BAKED_DIR || bakedDirFor(cwd);
  return {
    port: num(env.PORT) ?? 3000,
    bakedDir,
    imageVersion: num(env.HOTPROD_IMAGE_VERSION) ?? builtAt(bakedDir),
    bakedId: env.HOTPROD_BAKED_ID || "baked",
    releaseRoot: env.HOTPROD_ROOT || path.join(os.homedir(), ".next-hotprod", env.HOTPROD_APP || "app"),
    source: sourceFromEnv(env),
    healthPath: env.HOTPROD_HEALTH_PATH || undefined,
    pollMs: num(env.HOTPROD_POLL_MS),
    watchMs: num(env.HOTPROD_WATCH_MS),
    skewMs: num(env.HOTPROD_SKEW_MS),
    drainMs: num(env.HOTPROD_DRAIN_MS),
    hotDeploys: bool(env.HOTPROD_HOT_DEPLOYS),
    log: env.HOTPROD_EVENTS_URL ? webhookLogger(env.HOTPROD_EVENTS_URL, env.HOTPROD_APP || "app", jsonLog) : undefined,
    minVersion: num(env.HOTPROD_MIN_VERSION),
  };
}

export function num(v: string | undefined): number | undefined {
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${v}`);
  return n;
}

function bool(v: string | undefined): boolean | undefined {
  if (v === undefined || v.trim() === "") return undefined;
  v = v.trim().toLowerCase();
  if (["true", "1", "on"].includes(v)) return true;
  if (["false", "0", "off"].includes(v)) return false;
  throw new Error(`not true or false: ${v}`);
}
