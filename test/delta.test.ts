import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as tar from "tar";
import { checkFileList, scanTree } from "../src/files.ts";
import { generateKeyPair, signManifest, type Manifest } from "../src/manifest.ts";
import { pack } from "../src/pack.ts";
import { folderSource, isLocalError, verifiedOffer } from "../src/sources/index.ts";
import { keyTrust } from "../src/trust/index.ts";
import { fakeApp, tmpdir } from "./helpers.ts";

const k = generateKeyPair();
const trust = { app: "demo", trust: keyTrust([k.publicKey]) };

/** A release folder: a fake app plus some files that don't change between builds. */
function build(name: string) {
  const dir = tmpdir();
  fakeApp(dir, name);
  fs.mkdirSync(path.join(dir, "node_modules/lib"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules/lib/index.js"), "module.exports = 1;\n");
  fs.writeFileSync(path.join(dir, "node_modules/lib/run.sh"), "#!/bin/sh\n");
  fs.chmodSync(path.join(dir, "node_modules/lib/run.sh"), 0o755);
  fs.symlinkSync("lib/index.js", path.join(dir, "node_modules/alias.js"));
  fs.mkdirSync(path.join(dir, "public"));
  fs.writeFileSync(path.join(dir, "public/logo.svg"), "<svg/>");
  fs.writeFileSync(path.join(dir, "public/copy.svg"), "<svg/>");
  return dir;
}

/** Records which assets an install opened. */
function channelOf(out: string) {
  const opened: string[] = [];
  const s = folderSource(out, trust);
  return {
    opened,
    async offer() {
      const text = fs.readFileSync(path.join(out, "release.json"), "utf8");
      return verifiedOffer(text, trust, async (name) => {
        opened.push(name);
        return (await fs.promises.open(path.join(out, name))).createReadStream();
      });
    },
    source: s,
  };
}

async function treeOf(dir: string) {
  return (await scanTree(dir)).map((e) => JSON.stringify(e));
}

describe("delta releases", () => {
  it("packs a file list and a delta of only what changed", async () => {
    const out = tmpdir();
    const r1 = await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: out, dir: build("r1") });
    expect(r1.delta).toBeUndefined();
    const r2 = await pack({ app: "demo", id: "r2", version: 2, privateKey: k.privateKey, outDir: out, dir: build("r2"), base: r1.files });
    expect(r2.manifest.delta).toMatchObject({ base: "r1" });
    const names: string[] = [];
    await tar.list({ file: r2.delta!, onReadEntry: (e) => names.push(e.path) });
    expect(names.sort()).toEqual([".next/static/r2.js", "server.js"]);
    const list = checkFileList(fs.readFileSync(r2.files!, "utf8"), "r2");
    expect(list.entries.find((e) => e.path === "node_modules/alias.js")).toEqual({ path: "node_modules/alias.js", type: "symlink", link: "lib/index.js" });
    expect(list.entries.find((e) => e.path === "node_modules/lib/run.sh")?.mode).toBe(0o755);
  });

  it("a tree the file list can't describe still packs, as the full tarball only", async () => {
    const dir = build("r1");
    fs.symlinkSync("/etc/hostname", path.join(dir, "outside"));
    const warnings: string[] = [];
    const r = await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: tmpdir(), dir, warn: (m) => warnings.push(m) });
    expect(r.files).toBeUndefined();
    expect(r.manifest.files).toBeUndefined();
    expect(warnings[0]).toMatch(/no file list/);
  });

  it("a missing base only skips the delta", async () => {
    const warnings: string[] = [];
    const r = await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: tmpdir(), dir: build("r1"), base: "/nonexistent", warn: (m) => warnings.push(m) });
    expect(r.delta).toBeUndefined();
    expect(warnings[0]).toMatch(/no delta/);
  });

  it("reuses unchanged files from disk, downloads only the delta, and the result matches the release exactly", async () => {
    const out = tmpdir();
    const r1 = await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: out, dir: build("r1") });
    const root = tmpdir();
    const ch1 = channelOf(out);
    const d1 = await (await ch1.offer()).install(root);
    expect(ch1.opened).toEqual(["r1.files.json", "r1.tgz"]); // nothing to reuse yet

    const src2 = build("r2");
    await pack({ app: "demo", id: "r2", version: 2, privateKey: k.privateKey, outDir: out, dir: src2, base: r1.files });
    const ch2 = channelOf(out);
    const logs: Array<Record<string, unknown>> = [];
    const d2 = await (await ch2.offer()).install(root, { reuse: [d1], log: (_m, x) => logs.push(x!) });
    expect(ch2.opened).toEqual(["r2.files.json", "r2.delta.tgz"]);
    expect(logs.at(-1)).toMatchObject({ from: "delta", downloaded: 2, linked: 4 });
    expect(await treeOf(d2)).toEqual(await treeOf(src2));
    // Unchanged files are hardlinks to the previous release.
    expect(fs.statSync(path.join(d2, "public/logo.svg")).ino).toBe(fs.statSync(path.join(d1, "public/logo.svg")).ino);
    expect(fs.readlinkSync(path.join(d2, "node_modules/alias.js"))).toBe("lib/index.js");
  });

  it("first boot: builds from the baked app, and takes the full tarball when the delta lacks something", async () => {
    const out = tmpdir();
    const r1 = await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: out, dir: build("r1") });
    const src2 = build("r2");
    fs.writeFileSync(path.join(src2, "public/new.txt"), "new");
    await pack({ app: "demo", id: "r2", version: 2, privateKey: k.privateKey, outDir: out, dir: src2, base: r1.files });
    // The baked app is older than the delta's base: its logo differs, which the delta doesn't carry.
    const baked = build("r0");
    fs.writeFileSync(path.join(baked, "public/logo.svg"), "<old/>");
    const ch = channelOf(out);
    const d = await (await ch.offer()).install(tmpdir(), { reuse: [baked] });
    expect(ch.opened).toEqual(["r2.files.json", "r2.tgz"]);
    expect(await treeOf(d)).toEqual(await treeOf(src2));
  });

  it("never trusts a reused file without its hash: a tampered file on disk is downloaded again", async () => {
    const out = tmpdir();
    const src = build("r1");
    await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: out, dir: src });
    const local = build("r1");
    fs.writeFileSync(path.join(local, "node_modules/lib/index.js"), "module.exports = 2;\n"); // same size
    const d = await (await channelOf(out).offer()).install(tmpdir(), { reuse: [local] });
    expect(fs.readFileSync(path.join(d, "node_modules/lib/index.js"), "utf8")).toBe("module.exports = 1;\n");
    expect(await treeOf(d)).toEqual(await treeOf(src));
  });

  it("writes only listed paths: extra or escaping tarball entries never land", async () => {
    const out = tmpdir();
    const src = build("r1");
    const r = await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: out, dir: src });
    // Re-sign a manifest whose full tarball carries an extra file.
    const evil = tmpdir();
    fs.cpSync(src, evil, { recursive: true, verbatimSymlinks: true });
    fs.writeFileSync(path.join(evil, "extra.js"), "pwned");
    const tgz = path.join(out, "r1.tgz");
    tar.createSync({ gzip: true, file: tgz, cwd: evil }, ["."]);
    const bytes = fs.readFileSync(tgz);
    const crypto = await import("node:crypto");
    const m: Manifest = { ...r.manifest, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
    fs.writeFileSync(path.join(out, "release.json"), JSON.stringify(signManifest(m, k.privateKey)));
    const d = await (await channelOf(out).offer()).install(tmpdir());
    expect(fs.existsSync(path.join(d, "extra.js"))).toBe(false);
  });

  it("refuses a release whose files don't match the signed list", async () => {
    const out = tmpdir();
    const src = build("r1");
    const r = await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: out, dir: src });
    const changed = tmpdir();
    fs.cpSync(src, changed, { recursive: true, verbatimSymlinks: true });
    fs.appendFileSync(path.join(changed, "node_modules/lib/index.js"), "evil();\n");
    const tgz = path.join(out, "r1.tgz");
    tar.createSync({ gzip: true, file: tgz, cwd: changed }, ["."]);
    const bytes = fs.readFileSync(tgz);
    const crypto = await import("node:crypto");
    const m: Manifest = { ...r.manifest, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
    fs.writeFileSync(path.join(out, "release.json"), JSON.stringify(signManifest(m, k.privateKey)));
    const root = tmpdir();
    const err = await (await channelOf(out).offer()).install(root).catch((e) => e);
    expect(String(err)).toMatch(/not matching their signed sha256/);
    expect(isLocalError(err)).toBe(false);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("a tampered file list falls back to the whole (signed) tarball", async () => {
    const out = tmpdir();
    const src = build("r1");
    await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: out, dir: src });
    fs.appendFileSync(path.join(out, "r1.files.json"), " ");
    const logs: string[] = [];
    const d = await (await channelOf(out).offer()).install(tmpdir(), { log: (msg) => logs.push(msg) });
    expect(logs).toContain("file list unusable; downloading the whole release");
    expect(fs.readFileSync(path.join(d, "server.js"), "utf8")).toContain('"r1"');
  });

  it("a 403 for the file list or delta (S3's answer for a missing object) falls back to the full tarball", async () => {
    const out = tmpdir();
    const r1 = await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: out, dir: build("r1") });
    const root = tmpdir();
    const d1 = await (await channelOf(out).offer()).install(root);
    await pack({ app: "demo", id: "r2", version: 2, privateKey: k.privateKey, outDir: out, dir: build("r2"), base: r1.files });
    const text = fs.readFileSync(path.join(out, "release.json"), "utf8");
    for (const missing of ["r2.delta.tgz", "r2.files.json"]) {
      const opened: string[] = [];
      const offer = await verifiedOffer(text, trust, async (name) => {
        opened.push(name);
        if (name === missing) throw Object.assign(new Error("HTTP 403"), { status: 403 });
        return (await fs.promises.open(path.join(out, name))).createReadStream();
      });
      const d = await offer.install(tmpdir(), { reuse: [d1] });
      expect(opened.at(-1)).toBe("r2.tgz");
      expect(fs.readFileSync(path.join(d, "server.js"), "utf8")).toContain('"r2"');
    }
  });

  it("a timed-out download is never the release's fault", async () => {
    const out = tmpdir();
    await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: out, dir: build("r1") });
    const text = fs.readFileSync(path.join(out, "release.json"), "utf8");
    const offer = await verifiedOffer(text, trust, async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    });
    const err = await offer.install(tmpdir()).catch((e) => e);
    expect(isLocalError(err)).toBe(true);
    const offer5xx = await verifiedOffer(text, trust, async () => {
      throw Object.assign(new Error("HTTP 503"), { status: 503 });
    });
    expect(isLocalError(await offer5xx.install(tmpdir()).catch((e) => e))).toBe(true);
    // Rate limited, or the token lost access: the host's answer, not the release's fault.
    for (const status of [401, 403]) {
      const o = await verifiedOffer(text, trust, async () => {
        throw Object.assign(new Error(`HTTP ${status}`), { status });
      });
      expect(isLocalError(await o.install(tmpdir()).catch((e) => e))).toBe(true);
    }
    const offer404 = await verifiedOffer(text, trust, async () => {
      throw Object.assign(new Error("HTTP 404"), { status: 404 });
    });
    expect(isLocalError(await offer404.install(tmpdir()).catch((e) => e))).toBe(false);
  });

  it("checks file lists strictly", () => {
    const ok = { path: "server.js", type: "file", mode: 0o644, size: 1, sha256: "a".repeat(64) };
    const list = (entries: unknown[]) => JSON.stringify({ schema: 1, id: "r1", entries });
    expect(() => checkFileList(list([ok]), "r1")).not.toThrow();
    expect(() => checkFileList(list([ok]), "r2")).toThrow(/not r2/);
    expect(() => checkFileList(list([ok, { ...ok, path: "../x" }]), "r1")).toThrow(/path/);
    expect(() => checkFileList(list([ok, { ...ok, path: "/etc/x" }]), "r1")).toThrow(/path/);
    expect(() => checkFileList(list([ok, ok]), "r1")).toThrow(/twice/);
    expect(() => checkFileList(list([ok, { ...ok, path: "a/b" }]), "r1")).toThrow(/parent/);
    expect(() => checkFileList(list([ok, { path: "l", type: "symlink", link: "l" }, { ...ok, path: "l/x" }]), "r1")).toThrow(/parent/);
    expect(() => checkFileList(list([ok, { path: "l", type: "symlink", link: "../../etc" }]), "r1")).toThrow(/leaves/);
    expect(() => checkFileList(list([ok, { path: "l", type: "symlink", link: "/etc" }]), "r1")).toThrow(/link/);
    // Each link looks inside on its own; followed through `s`, `d/t` leads out.
    const chain = [ok, { path: "d", type: "dir", mode: 0o755 }, { path: "d/t", type: "symlink", link: "../s/.." }, { path: "s", type: "symlink", link: "." }];
    expect(() => checkFileList(list(chain), "r1")).toThrow(/leaves/);
    const fine = [ok, { path: "d", type: "dir", mode: 0o755 }, { path: "d/t", type: "symlink", link: "../s" }, { path: "s", type: "symlink", link: "d" }];
    expect(() => checkFileList(list(fine), "r1")).not.toThrow();
    expect(() => checkFileList(list([{ ...ok, path: "x.js" }]), "r1")).toThrow(/server.js/);
  });
});
