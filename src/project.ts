import fs from "node:fs";
import path from "node:path";

/**
 * Zero-config: what `next-hotprod init` writes into package.json ("hotprod": { app, source,
 * identity }) stands in for the HOTPROD_* variables, which still win when set. Nothing in it is
 * secret: the source and the identity of the workflow that may sign are public facts.
 */
export interface ProjectSettings {
  app?: string;
  source?: string;
  identity?: string;
}

export function readProjectSettings(dir: string): ProjectSettings {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { hotprod?: unknown };
    const h = pkg.hotprod;
    if (!h || typeof h !== "object") return {};
    const pick = (k: string) => (typeof (h as Record<string, unknown>)[k] === "string" ? ((h as Record<string, string>)[k]) : undefined);
    return { app: pick("app"), source: pick("source"), identity: pick("identity") };
  } catch {
    return {};
  }
}

/**
 * The folder to serve when there is no release. A folder with server.js is used as is. From a
 * Next.js project root after `next build`, it is .next/standalone, with the static files and
 * public/ copied in (next build leaves them out of it).
 */
export function bakedDirFor(dir: string): string {
  if (fs.existsSync(path.join(dir, "server.js"))) return dir;
  const standalone = path.join(dir, ".next/standalone");
  if (!fs.existsSync(path.join(standalone, "server.js"))) return dir;
  const copy = (from: string, to: string) => {
    if (!fs.existsSync(from) || fs.existsSync(to)) return;
    try {
      fs.cpSync(from, to, { recursive: true });
    } catch (e) {
      // Read-only filesystem, e.g.: serve without them rather than not at all.
      console.warn(`next-hotprod: could not copy ${from} to ${to} (${(e as Error).message}); copy it there when you build the image`);
    }
  };
  copy(path.join(dir, ".next/static"), path.join(standalone, ".next/static"));
  copy(path.join(dir, "public"), path.join(standalone, "public"));
  return standalone;
}

/**
 * When the app in `dir` was built, in seconds: the time `next build` wrote it (BUILD_ID, else
 * server.js). Copies that keep file times (docker COPY, cp -p, tar) keep it. Undefined when the
 * time looks wrong (before 2020, or in the future), e.g. reproducible builds that zero it.
 */
export function builtAt(dir: string): number | undefined {
  for (const f of [".next/BUILD_ID", "server.js"]) {
    try {
      const t = Math.floor(fs.statSync(path.join(dir, f)).mtimeMs / 1000);
      if (t > 1_577_836_800 && t <= Date.now() / 1000 + 300) return t;
      return undefined;
    } catch {
      // try the next file
    }
  }
  return undefined;
}
