import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `next-hotprod init`: set up a Next.js project in one command.
 *   - next.config: output: "standalone"
 *   - .github/workflows/hotprod.yml: build, sign keylessly, publish a GitHub Release when run
 *   - package.json: "hotprod" settings (app, source, signer) and next-hotprod and sigstore as
 *     dependencies. Scripts are left alone: hotprod has its own commands.
 * After that, `npx next-hotprod deploy` ships, and production runs `npx next-hotprod run` with
 * nothing to configure. With onPush, every push to the branch deploys as well.
 * Never overwrites a file it didn't write; says what it skipped.
 */

export interface InitOptions {
  dir: string;
  /** Install next-hotprod and sigstore with the project's package manager. Default true. */
  install?: boolean;
  /** owner/repo; default: the `origin` remote. */
  repo?: string;
  /** Branch that deploys; default: the remote's default branch, else main. */
  branch?: string;
  /** Also deploy on every push to the branch. Default false: deploys are `next-hotprod deploy`. */
  onPush?: boolean;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const ownVersion = (): string => JSON.parse(fs.readFileSync(path.join(here, "../package.json"), "utf8")).version;

const git = (dir: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
};

export function githubRepo(url: string | undefined): string | undefined {
  const m = url?.match(/github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** An app id from a package name: @scope/my-app -> my-app. */
export function appName(pkgName: string | undefined, dir: string): string {
  const base = (pkgName ?? path.basename(dir)).replace(/^@[^/]+\//, "");
  return base.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) || "app";
}

/** Add output: "standalone" to the exported object of a next.config source, or say why not. */
export function withStandalone(src: string): { src: string; changed: boolean } | { problem: string } {
  if (/output\s*:\s*["']standalone["']/.test(src)) return { src, changed: false };
  if (/\boutput\s*:/.test(src)) return { problem: 'next.config sets a different `output`; set output: "standalone" by hand' };
  const manual = { problem: 'could not tell which object is the config in next.config; add output: "standalone" to it by hand' };
  const insert = (re: RegExp) => (re.test(src) ? { src: src.replace(re, '$1\n  output: "standalone",'), changed: true } : undefined);
  // An object literal exported directly.
  const direct = insert(/((?:export\s+default|module\.exports\s*=)\s*(?:defineConfig\(\s*)?\{)/);
  if (direct) return direct;
  // export default nextConfig / module.exports = nextConfig, possibly wrapped: withX(nextConfig).
  const name = src.match(/(?:export\s+default|module\.exports\s*=)\s*(?:[\w.]+\(\s*)*([A-Za-z_$][\w$]*)\s*\)*\s*;?/)?.[1];
  if (!name) return manual;
  const decl = new RegExp(`((?:const|let|var)\\s+${name}\\s*(?::\\s*[\\w.]+\\s*)?=\\s*\\{)`);
  if ((src.match(new RegExp(decl.source, "g")) ?? []).length !== 1) return manual;
  return insert(decl) ?? manual;
}

export function workflow(template: string, app: string, branch: string, version: string, onPush = false): string {
  const when = onPush ? `Every push to ${branch}, and \`npx next-hotprod deploy\`,` : "`npx next-hotprod deploy` (or Run workflow in Actions)";
  return template
    .replace(/^# Example:[\s\S]*?(?=^name:)/m, `# Written by \`npx next-hotprod init\`. ${when} builds, signs (keyless, no secrets)\n# and publishes a release; servers running \`npx next-hotprod run\` pick it up within 30 s.\n# Build on the same OS and CPU as your servers (runs-on below).\n`)
    .replace(/^on:\n  workflow_dispatch:\n/m, onPush ? `on:\n  push:\n    branches: [${branch}]\n  workflow_dispatch:\n` : "on:\n  workflow_dispatch:\n")
    .replace("name: hotprod release  # save as .github/workflows/hotprod.yml", "name: hotprod release")
    .replaceAll("refs/heads/main", `refs/heads/${branch}`)
    .replaceAll("--app my-app", `--app ${app}`)
    .replace("next-hotprod@0 ", `next-hotprod@${version} `);
}

function installCommand(dir: string, pkgs: string[]): string[] {
  if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) return ["pnpm", "add", ...pkgs];
  if (fs.existsSync(path.join(dir, "yarn.lock"))) return ["yarn", "add", ...pkgs];
  if (fs.existsSync(path.join(dir, "bun.lockb")) || fs.existsSync(path.join(dir, "bun.lock"))) return ["bun", "add", ...pkgs];
  return ["npm", "install", ...pkgs];
}

export function init(o: InitOptions): string[] {
  const dir = path.resolve(o.dir);
  const say: string[] = [];
  const pkgFile = path.join(dir, "package.json");
  if (!fs.existsSync(pkgFile)) throw new Error(`no package.json in ${dir}: run this in your Next.js project`);
  const pkgText = fs.readFileSync(pkgFile, "utf8");
  const pkg = JSON.parse(pkgText) as Record<string, any>;
  const indent = pkgText.match(/^[ \t]+(?=")/m)?.[0] ?? "  ";
  if (!pkg.dependencies?.next && !pkg.devDependencies?.next) say.push("warning: next is not in package.json; is this a Next.js project?");

  const repo = o.repo ?? githubRepo(git(dir, "remote", "get-url", "origin"));
  if (!repo) throw new Error("no GitHub remote named origin: push the project to GitHub first, or pass --repo owner/repo");
  const branch = o.branch ?? git(dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")?.replace(/^origin\//, "") ?? "main";
  const app = appName(pkg.name, dir);
  const version = ownVersion();

  // 1. next.config
  const cfg = ["next.config.ts", "next.config.mjs", "next.config.js", "next.config.cjs"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  if (!cfg) {
    fs.writeFileSync(path.join(dir, "next.config.mjs"), 'export default {\n  output: "standalone",\n};\n');
    say.push('next.config.mjs: created with output: "standalone"');
  } else {
    const r = withStandalone(fs.readFileSync(cfg, "utf8"));
    if ("problem" in r) say.push(`${path.basename(cfg)}: ${r.problem}`);
    else if (r.changed) {
      fs.writeFileSync(cfg, r.src);
      say.push(`${path.basename(cfg)}: output: "standalone"`);
    }
  }

  // 2. workflow
  const wf = path.join(dir, ".github/workflows/hotprod.yml");
  if (fs.existsSync(wf)) say.push(".github/workflows/hotprod.yml: already there, left as is");
  else {
    const template = fs.readFileSync(path.join(here, "../examples/github-actions.yml"), "utf8");
    fs.mkdirSync(path.dirname(wf), { recursive: true });
    fs.writeFileSync(wf, workflow(template, app, branch, version, o.onPush));
    say.push(`.github/workflows/hotprod.yml: ${o.onPush ? `every push to ${branch} deploys` : "deploys when you run npx next-hotprod deploy"}`);
    if (installCommand(dir, [])[0] !== "npm") {
      say.push("  it builds with npm (setup-node `cache: npm`, `npm ci`); change those steps for your package manager");
    }
  }

  // 3. package.json
  const computed = {
    app,
    source: `github:${repo}`,
    identity: `https://github.com/${repo}/.github/workflows/hotprod.yml@refs/heads/${branch}`,
  };
  const existing = typeof pkg.hotprod === "object" && pkg.hotprod ? (pkg.hotprod as Record<string, unknown>) : {};
  const explicit = o.repo !== undefined || o.branch !== undefined;
  for (const [k, v] of Object.entries(computed)) {
    if (existing[k] !== undefined && existing[k] !== v) {
      say.push(explicit ? `package.json hotprod.${k}: ${String(existing[k])} -> ${v}` : `package.json hotprod.${k} kept as ${String(existing[k])} (pass --repo/--branch to change it)`);
    }
  }
  pkg.hotprod = explicit ? { ...existing, ...computed } : { ...computed, ...existing };
  fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, indent) + "\n");

  // 4. dependencies
  const deps = [`next-hotprod@^${version}`, "sigstore@^5"];
  const cmd = installCommand(dir, deps);
  if (o.install === false) say.push(`skipped install: run ${cmd.join(" ")}`);
  else {
    const r = spawnSync(cmd[0], cmd.slice(1), { cwd: dir, stdio: "inherit" });
    if (r.status !== 0) throw new Error(`${cmd.join(" ")} failed`);
  }

  const isPrivate = spawnSync("gh", ["repo", "view", repo, "--json", "isPrivate", "--jq", ".isPrivate"], { encoding: "utf8" }).stdout?.trim();
  say.push(
    "",
    "Done. Commit and push these files. Then:",
    "  production starts with   npx next-hotprod run   (instead of node server.js or next start)",
    "  ship a change            npx next-hotprod deploy",
    "No settings needed. In a Dockerfile that copies .next/standalone (which leaves next-hotprod out),",
    "install it in the image, beside the app:",
    `  RUN npm install --prefix /opt/hotprod next-hotprod@${version} sigstore@5`,
    '  CMD ["/opt/hotprod/node_modules/.bin/next-hotprod", "run"]',
  );
  if (isPrivate !== "false") {
    say.push(
      `${isPrivate === "true" ? "This repo is private:" : "If the repo is private,"} give servers HOTPROD_TOKEN (fine-grained, Contents: read).`,
      "Keyless signing records the repo name in Sigstore's public log; see docs/REFERENCE.md#signing-with-a-key.",
    );
  }
  return say;
}
