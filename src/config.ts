import os from "node:os";
import path from "node:path";
import { parsePublicKeys } from "./manifest.ts";
import { githubSource, urlSource, type Source } from "./sources.ts";

type Env = Record<string, string | undefined>;

/**
 * The signed source described by the environment, or null when HOTPROD_SOURCE is unset.
 *   HOTPROD_SOURCE       github:owner/repo | https://host/path/ | /local/folder
 *   HOTPROD_APP          app name the releases must be signed for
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
  const token = env.HOTPROD_TOKEN || undefined;
  if (spec.startsWith("github:")) {
    return githubSource(spec.slice("github:".length), { app, publicKeys, token, tagPrefix: env.HOTPROD_TAG_PREFIX });
  }
  if (spec.startsWith("http://")) throw new Error("HOTPROD_SOURCE must be https (or a local folder)");
  return urlSource(spec, { app, publicKeys, token });
}

export function defaultRoot(app: string | undefined, env: Env = process.env) {
  return env.HOTPROD_ROOT || path.join(os.homedir(), ".next-hotprod", app || "app");
}

export function num(v: string | undefined, fallback: number | undefined) {
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${v}`);
  return n;
}
