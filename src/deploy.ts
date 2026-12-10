import { spawnSync } from "node:child_process";
import { readProjectSettings } from "./project.ts";

/**
 * `next-hotprod deploy`: run the project's hotprod workflow on its deploy branch and wait for the
 * signed release to be published; servers pick it up within one poll. Uses the GitHub CLI (gh),
 * signed in as you, so it needs no token of its own.
 */
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function deploy(dir: string, opts: { wait?: boolean } = {}): string[] {
  const s = readProjectSettings(dir);
  const repo = s.source?.startsWith("github:") ? s.source.slice("github:".length) : undefined;
  if (!repo) throw new Error('no "hotprod" settings with a github: source in package.json: run npx next-hotprod init first');
  const branch = s.identity?.match(/@refs\/heads\/(.+)$/)?.[1] ?? "main";
  const page = `https://github.com/${repo}/actions/workflows/hotprod.yml`;
  const gh = (...args: string[]) => spawnSync("gh", args, { cwd: dir, encoding: "utf8" });

  if (gh("--version").error) throw new Error(`deploy uses the GitHub CLI (gh), which isn't installed. Or click Run workflow at ${page}`);

  const say: string[] = [];
  const ahead = spawnSync("git", ["rev-list", "--count", `origin/${branch}..HEAD`], { cwd: dir, encoding: "utf8" });
  if (ahead.status === 0 && Number(ahead.stdout.trim()) > 0) {
    say.push(`note: ${ahead.stdout.trim()} local commit(s) not pushed; deploying what is on origin/${branch}`);
  }

  const started = Date.now() - 5_000;
  const run = gh("workflow", "run", "hotprod.yml", "-R", repo, "--ref", branch);
  if (run.status !== 0) throw new Error(`could not start the workflow: ${run.stderr.trim() || run.stdout.trim()}`);
  if (opts.wait === false) return [...say, `deploy started: ${page}`];

  // Our run: a manual dispatch on the branch, created after we asked. It takes a moment to appear.
  let id = "";
  for (let i = 0; i < 30 && !id; i++) {
    pause(2_000);
    const list = gh("run", "list", "-R", repo, "--workflow", "hotprod.yml", "--event", "workflow_dispatch", "--branch", branch,
      "--limit", "5", "--json", "databaseId,createdAt");
    const runs = (JSON.parse(list.stdout || "[]") as Array<{ databaseId: number; createdAt: string }>).filter((r) => Date.parse(r.createdAt) >= started);
    if (runs.length) id = String(runs.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0].databaseId);
  }
  if (!id) return [...say, `deploy started: ${page}`];
  const url = `https://github.com/${repo}/actions/runs/${id}`;
  console.log(`building and signing ${branch}: ${url}`);
  const watch = spawnSync("gh", ["run", "watch", id, "-R", repo, "--exit-status", "--interval", "5"], { cwd: dir, stdio: "inherit" });
  if (watch.status !== 0) throw new Error(`the deploy workflow failed: ${url}`);
  return [...say, "released. Servers swap it in within 30 s and roll back on their own if it fails."];
}
