import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jsonLog, type EngineOptions } from "./engine.ts";
import { webhookLogger } from "./events.ts";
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
 *   HOTPROD_BAKED_DIR    app to run with no release (default: current folder)
 *   HOTPROD_BAKED_ID     its release id (default "baked")
 *   HOTPROD_COMMIT       the commit the image was built from: at boot, a release signed with the
 *                        same commit runs from the image as is
 *   HOTPROD_ROOT         releases and state.json (default ~/.next-hotprod/<app>, or the system
 *                        temp folder when the home folder is missing or read-only)
 *   HOTPROD_HEALTH_PATH  default "/"
 *   HOTPROD_POLL_MS, HOTPROD_FAST_POLL_MS, HOTPROD_WATCH_MS, HOTPROD_SKEW_MS, HOTPROD_DRAIN_MS, HOTPROD_MIN_VERSION
 *   HOTPROD_HOT_DEPLOYS    "off": the switch. Serve exactly the app in the image; fetch nothing,
 *                          and no other HOTPROD_ setting is needed or checked
 * With HOTPROD_SOURCE but no HOTPROD_PUBLIC_KEYS or HOTPROD_SIGSTORE_IDENTITY, it also serves just
 * the app in the image, with a warning, rather than refusing to start.
 *   HOTPROD_EVENTS_URL     webhook for deploy events (Slack incoming-webhook URLs work as is)
 */
export function engineOptionsFromEnv(env: Env = process.env): EngineOptions {
  if (env.HOTPROD_SKEW_MIN_FREE) {
    console.warn("HOTPROD_SKEW_MIN_FREE is no longer supported and is ignored; set HOTPROD_SKEW_MS=0 to turn the skew window off");
  }
  if (env.HOTPROD_EVENTS_URL && !/^https?:\/\//.test(env.HOTPROD_EVENTS_URL)) {
    throw new Error("HOTPROD_EVENTS_URL must be an http(s) URL");
  }
  let hotDeploys = bool(env.HOTPROD_HOT_DEPLOYS);
  let source: Source | null = null;
  if (hotDeploys !== false && env.HOTPROD_SOURCE) {
    if (!env.HOTPROD_PUBLIC_KEYS?.trim() && !env.HOTPROD_SIGSTORE_IDENTITY) {
      jsonLog("warn", "HOTPROD_SOURCE is set but nobody may sign releases (set HOTPROD_PUBLIC_KEYS or HOTPROD_SIGSTORE_IDENTITY): serving the app in the image only", {});
      // Exactly the app in the image, as with the switch: not a release left on disk either.
      hotDeploys = false;
    } else {
      source = sourceFromEnv(env);
    }
  }
  return {
    port: num(env.PORT) ?? 3000,
    bakedDir: env.HOTPROD_BAKED_DIR || process.cwd(),
    bakedId: env.HOTPROD_BAKED_ID || "baked",
    bakedCommit: env.HOTPROD_COMMIT?.trim() || undefined,
    releaseRoot: env.HOTPROD_ROOT || defaultRoot(env.HOTPROD_APP || "app"),
    source,
    healthPath: env.HOTPROD_HEALTH_PATH || undefined,
    pollMs: num(env.HOTPROD_POLL_MS),
    fastPollMs: num(env.HOTPROD_FAST_POLL_MS),
    watchMs: num(env.HOTPROD_WATCH_MS),
    skewMs: num(env.HOTPROD_SKEW_MS),
    drainMs: num(env.HOTPROD_DRAIN_MS),
    hotDeploys,
    log: env.HOTPROD_EVENTS_URL ? webhookLogger(env.HOTPROD_EVENTS_URL, env.HOTPROD_APP || "app", jsonLog) : undefined,
    minVersion: num(env.HOTPROD_MIN_VERSION),
  };
}

/**
 * ~/.next-hotprod/<app>, unless the home folder is missing or read-only (common in containers):
 * then the same under the system temp folder. Checks the nearest existing folder. The temp folder
 * is shared with every user of the machine, so `<tmp>/next-hotprod` is created private (0700) and
 * refused if someone else owns it or can write to it: a release or state.json planted there would run.
 */
export function defaultRoot(app: string, home: string | undefined = safeHomedir(), tmp = os.tmpdir()): string {
  if (home) {
    const preferred = path.join(home, ".next-hotprod", app);
    if (writable(preferred)) return preferred;
  }
  const top = path.join(tmp, "next-hotprod");
  try {
    fs.mkdirSync(top, { mode: 0o700 });
  } catch (e) {
    if ((e as { code?: string }).code !== "EEXIST") throw e;
  }
  const st = fs.lstatSync(top);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o022) !== 0) {
    throw new Error(`${top} is not a private folder of this user; set HOTPROD_ROOT`);
  }
  return path.join(top, app);
}

function safeHomedir(): string | undefined {
  try {
    return os.homedir() || undefined;
  } catch {
    return undefined;
  }
}

function writable(dir: string): boolean {
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(d)) {
      try {
        fs.accessSync(d, fs.constants.W_OK);
        return fs.statSync(d).isDirectory();
      } catch {
        return false;
      }
    }
    if (path.dirname(d) === d) return false;
  }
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
