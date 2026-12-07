import os from "node:os";
import path from "node:path";
import type { EngineOptions } from "./engine.ts";
import { parsePublicKeys } from "./manifest.ts";
import { folderSource, githubSource, urlSource, type Source } from "./sources/index.ts";

/**
 * Every environment variable next-hotprod reads, in one place. README.md documents the same list.
 */
type Env = Record<string, string | undefined>;

/**
 * The signed source the environment describes, or null when HOTPROD_SOURCE is unset.
 *   HOTPROD_SOURCE       github:owner/repo | https://host/path/ | /local/folder
 *   HOTPROD_APP          app name releases must be signed for
 *   HOTPROD_PUBLIC_KEYS  trusted ed25519 public keys (from `next-hotprod keygen`), comma separated
 *   HOTPROD_TOKEN        optional read-only token (GitHub: fine-grained, Contents: read)
 *   HOTPROD_TAG_PREFIX   GitHub release tag prefix, default "hotprod-"
 */
export function sourceFromEnv(env: Env = process.env): Source | null {
  const spec = env.HOTPROD_SOURCE;
  if (!spec) return null;
  const app = env.HOTPROD_APP;
  if (!app) throw new Error("HOTPROD_APP is required with HOTPROD_SOURCE");
  const publicKeys = parsePublicKeys(env.HOTPROD_PUBLIC_KEYS);
  if (publicKeys.length === 0) throw new Error("HOTPROD_PUBLIC_KEYS is required with HOTPROD_SOURCE");
  const trust = { app, publicKeys };
  const token = env.HOTPROD_TOKEN || undefined;
  if (spec.startsWith("github:")) return githubSource(spec.slice("github:".length), { ...trust, token, tagPrefix: env.HOTPROD_TAG_PREFIX });
  if (spec.startsWith("https://")) return urlSource(spec, { ...trust, token });
  if (/^[a-z]+:\/\//.test(spec) && !spec.startsWith("file://")) throw new Error("HOTPROD_SOURCE must be github:, https:// or a local folder");
  return folderSource(spec.replace(/^file:\/\//, ""), trust);
}

/**
 * Engine options for `next-hotprod run`:
 *   PORT                 public port (default 3000)
 *   HOTPROD_BAKED_DIR    app to run with no release (default: current folder)
 *   HOTPROD_BAKED_ID     its release id (default "baked")
 *   HOTPROD_ROOT         releases and state.json (default ~/.next-hotprod/<app>)
 *   HOTPROD_HEALTH_PATH  default "/"
 *   HOTPROD_POLL_MS, HOTPROD_WATCH_MS, HOTPROD_SKEW_MS, HOTPROD_DRAIN_MS, HOTPROD_MIN_VERSION
 */
export function engineOptionsFromEnv(env: Env = process.env): EngineOptions {
  return {
    port: num(env.PORT) ?? 3000,
    bakedDir: env.HOTPROD_BAKED_DIR || process.cwd(),
    bakedId: env.HOTPROD_BAKED_ID || "baked",
    releaseRoot: env.HOTPROD_ROOT || path.join(os.homedir(), ".next-hotprod", env.HOTPROD_APP || "app"),
    source: sourceFromEnv(env),
    healthPath: env.HOTPROD_HEALTH_PATH || undefined,
    pollMs: num(env.HOTPROD_POLL_MS),
    watchMs: num(env.HOTPROD_WATCH_MS),
    skewMs: num(env.HOTPROD_SKEW_MS),
    drainMs: num(env.HOTPROD_DRAIN_MS),
    minVersion: num(env.HOTPROD_MIN_VERSION),
  };
}

export function num(v: string | undefined): number | undefined {
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${v}`);
  return n;
}
