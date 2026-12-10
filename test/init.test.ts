import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { engineOptionsFromEnv } from "../src/config.ts";
import { appName, githubRepo, init, withStandalone } from "../src/init.ts";
import { tmpdir } from "./helpers.ts";

function project(config?: string) {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@acme/shop", scripts: { start: "next start" }, dependencies: { next: "16.0.0" } }));
  if (config) fs.writeFileSync(path.join(dir, "next.config.ts"), config);
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["remote", "add", "origin", "git@github.com:acme/shop.git"], { cwd: dir });
  return dir;
}

describe("init", () => {
  it("sets up a project so that git push deploys and npm start needs no settings", () => {
    const dir = project('import type { NextConfig } from "next";\n\nconst nextConfig: NextConfig = {\n  reactStrictMode: true,\n};\n\nexport default nextConfig;\n');
    const out = init({ dir, install: false });
    expect(out.join("\n")).toContain("npx next-hotprod deploy");

    expect(fs.readFileSync(path.join(dir, "next.config.ts"), "utf8")).toContain('const nextConfig: NextConfig = {\n  output: "standalone",');

    const wf = fs.readFileSync(path.join(dir, ".github/workflows/hotprod.yml"), "utf8");
    expect(wf).toContain("on:\n  workflow_dispatch:\n");
    expect(wf).not.toContain("push:");
    expect(wf).toContain("--app shop");
    expect(wf).not.toContain("my-app");

    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    expect(pkg.scripts).toEqual({ start: "next start" });
    expect(pkg.hotprod).toEqual({
      app: "shop",
      source: "github:acme/shop",
      identity: "https://github.com/acme/shop/.github/workflows/hotprod.yml@refs/heads/main",
    });

    // The server side reads those settings with no environment at all.
    const o = engineOptionsFromEnv({}, dir);
    expect(o.source).not.toBeNull();
    expect(o.releaseRoot).toContain(path.join(".next-hotprod", "shop"));
  });

  it("--on-push also deploys every push to the default branch", () => {
    const dir = project();
    init({ dir, install: false, onPush: true });
    expect(fs.readFileSync(path.join(dir, ".github/workflows/hotprod.yml"), "utf8")).toContain("on:\n  push:\n    branches: [main]\n  workflow_dispatch:");
  });

  it("keeps the file's indentation", () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, "package.json"), '{\n\t"name": "tabs",\n\t"dependencies": { "next": "16" }\n}\n');
    init({ dir, install: false });
    expect(fs.readFileSync(path.join(dir, "package.json"), "utf8")).toMatch(/^\t"name"/m);
  });

  it("leaves an existing workflow alone and is safe to run twice", () => {
    const dir = project();
    init({ dir, install: false });
    const again = init({ dir, install: false });
    expect(again.join("\n")).toContain("already there");
  });

  it("parses remotes, names and configs", () => {
    expect(githubRepo("https://github.com/a/b.git")).toBe("a/b");
    expect(githubRepo("git@github.com:a/b")).toBe("a/b");
    expect(githubRepo("https://gitlab.com/a/b")).toBeUndefined();
    expect(appName("@x/My App!", "/tmp")).toBe("My-App-");
    expect(withStandalone("module.exports = {\n};")).toEqual({ src: 'module.exports = {\n  output: "standalone",\n};', changed: true });
    expect(withStandalone('export default { output: "export" }')).toHaveProperty("problem");
    // Edits the exported object, not the first one in the file.
    const two = 'const securityHeaders = { a: 1 };\nconst nextConfig = {\n  b: 2,\n};\nexport default withBundle(nextConfig);\n';
    const r = withStandalone(two) as { src: string };
    expect(r.src).toContain('const nextConfig = {\n  output: "standalone",');
    expect(r.src).toContain("const securityHeaders = { a: 1 };");
    expect(withStandalone("export default makeConfig();")).toHaveProperty("problem");
  });
});
