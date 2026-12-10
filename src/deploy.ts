import { spawnSync } from "node:child_process";
import { readProjectSettings } from "./project.ts";

/**
 * `next-hotprod deploy`: run the project's hotprod workflow on its deploy branch and wait for the
 * signed release to be published; servers pick it up within one poll. Uses the GitHub CLI (gh),
 * signed in as you, so it needs no token of its own.
 */
export function deploy(dir: string, opts: { wait?: boolean } = {}): string[] {
  const s = readProjectSettings(dir);
  const repo = s.source?.startsWith("github:") ? s.source.slice("github:".length) : undefined;
  if (!repo) throw new Error('no "hotprod" settings with a github: source in package.json: run npx next-hotprod init first');
  const branch = s.identity?.match(/@refs\/heads\/(.+)$/)?.[1] ?? "main";
  const page = `https://github.com/${repo}/actions/workflows/hotprod.yml`;
  const gh = (...args: string[]) => spawnSync("gh", args, { cwd: dir, encoding: "utf8" });

  if (gh("--version").error) throw new Error(`deploy uses the GitHub CLI (gh), which isn't installed. Or click Run workflow at ${page}`);

  const ahead = spawnSync("git", ["rev-list", "--count", `origin/${branch}..HEAD`], { cwd: dir, encoding: "utf8" });
  const say: string[] = [];
  if (ahead.status === 0 && Number(ahead.stdout.trim()) > 0) {
    say.push(`note: ${ahead.stdout.trim()} local commit(s) not pushed; deploying what is on origin/${branch}`);
  }

  const before = gh("run", "list", "-R", repo, "--workflow", "hotprod.yml", "--limit", "1", "--json", "databaseId", "--jq", ".[0].databaseId").stdout.trim();
  const run = gh("workflow", "run", "hotprod.yml", "-R", repo, "--ref", branch);
  if (run.status !== 0) throw new Error(`could not start the workflow: ${run.stderr.trim() || run.stdout.trim()}`);

  // The new run takes a moment to appear.
  let id = "";
  for (let i = 0; i < 30 && (!id || id === before); i++) {
    spawnSync("sleep", ["2"]);
    id = gh("run", "list", "-R", repo, "--workflow", "hotprod.yml", "--limit", "1", "--json", "databaseId", "--jq", ".[0].databaseId").stdout.trim();
  }
  const url = id && id !== before ? `https://github.com/${repo}/actions/runs/${id}` : page;
  if (opts.wait === false || !id || id === before) return [...say, `deploy started: ${url}`];

  console.log(`building and signing ${branch}: ${url}`);
  const watch = spawnSync("gh", ["run", "watch", id, "-R", repo, "--exit-status", "--interval", "5"], { cwd: dir, stdio: "inherit" });
  if (watch.status !== 0) throw new Error(`the deploy workflow failed: ${url}`);
  return [...say, "released. Servers swap it in within 30 s and roll back on their own if it fails."];
}
