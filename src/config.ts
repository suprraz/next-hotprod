import os from "node:os";
import path from "node:path";
import { parsePublicKeys } from "./manifest.ts";
import { githubSource, urlSource, type Source } from "./sources.ts";

type Env = Record<string, string | undefined>;

/**
 * The signed source described by the environment, or null when HOTSWAP_SOURCE is unset.
 *   HOTSWAP_SOURCE       github:owner/repo | https://host/path/ | /local/folder
 *   HOTSWAP_APP          app name the releases must be signed for
 *   HOTSWAP_PUBLIC_KEYS  trusted ed25519 public keys (from `next-hotswap keygen`), comma separated
 *   HOTSWAP_TOKEN        optional read-only token (GitHub: fine-grained, Contents: read)
 *   HOTSWAP_TAG_PREFIX   GitHub release tag prefix, default "hotswap-"
 */
export function sourceFromEnv(env: Env = process.env): Source | null {
  const spec = env.HOTSWAP_SOURCE;
  if (!spec) return null;
  const app = env.HOTSWAP_APP;
  if (!app) throw new Error("HOTSWAP_APP is required with HOTSWAP_SOURCE");
  const publicKeys = parsePublicKeys(env.HOTSWAP_PUBLIC_KEYS);
  if (publicKeys.length === 0) throw new Error("HOTSWAP_PUBLIC_KEYS is required with HOTSWAP_SOURCE");
  const token = env.HOTSWAP_TOKEN || undefined;
  if (spec.startsWith("github:")) {
    return githubSource(spec.slice("github:".length), { app, publicKeys, token, tagPrefix: env.HOTSWAP_TAG_PREFIX });
  }
  if (spec.startsWith("http://")) throw new Error("HOTSWAP_SOURCE must be https (or a local folder)");
  return urlSource(spec, { app, publicKeys, token });
}

export function defaultRoot(app: string | undefined, env: Env = process.env) {
  return env.HOTSWAP_ROOT || path.join(os.homedir(), ".next-hotswap", app || "app");
}

export function num(v: string | undefined, fallback: number | undefined) {
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${v}`);
  return n;
}
