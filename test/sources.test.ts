import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPair } from "../src/manifest.ts";
import { keyTrust } from "../src/trust/index.ts";
import { pack } from "../src/pack.ts";
import * as tar from "tar";
import { folderSource, githubSource, httpFetcher, installTarball, urlSource, type Fetcher } from "../src/sources/index.ts";
import { fakeApp, tmpdir } from "./helpers.ts";

const k = generateKeyPair();
const servers: http.Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function release(id: string, version: number, app = "demo") {
  const src = tmpdir();
  fakeApp(src, id);
  const out = tmpdir();
  await pack({ app, id, version, privateKey: k.privateKey, outDir: out, dir: src });
  return out;
}

describe("folderSource", () => {
  it("unpacks without a tar program on the machine", async () => {
    const dir = await release("r1", 1);
    const offer = await folderSource(dir, { app: "demo", trust: keyTrust([k.publicKey]) }).poll();
    const PATH = process.env.PATH;
    process.env.PATH = "/nonexistent";
    try {
      const installed = await offer!.install(tmpdir());
      expect(fs.existsSync(path.join(installed, "server.js"))).toBe(true);
    } finally {
      process.env.PATH = PATH;
    }
  });

  it("refuses a release whose tarball writes outside its folder, and writes nothing there", async () => {
    const base = tmpdir();
    const src = path.join(base, "src");
    fakeApp(src, "r1");
    fs.writeFileSync(path.join(base, "evil.txt"), "pwned");
    const tgz = path.join(base, "r1.tgz");
    tar.createSync({ gzip: true, file: tgz, cwd: src, preservePaths: true }, [".", "../evil.txt"]);
    const root = path.join(tmpdir(), "deep", "root");
    await expect(installTarball(root, "r1", async () => fs.createReadStream(tgz))).rejects.toThrow();
    expect(fs.existsSync(path.join(root, "evil.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "..", "evil.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "r1"))).toBe(false);
  });

  it("offers a verified release and installs it after checking the hash", async () => {
    const dir = await release("r1", 1);
    const s = folderSource(dir, { app: "demo", trust: keyTrust([k.publicKey]) });
    const offer = await s.poll();
    expect(offer).toMatchObject({ id: "r1", version: 1 });
    const root = tmpdir();
    const installed = await offer!.install(root);
    expect(fs.readFileSync(path.join(installed, "server.js"), "utf8")).toContain('"r1"');
    expect(await s.poll()).toBeUndefined();
  });

  it("refuses to unpack a tarball that doesn't match the manifest", async () => {
    const dir = await release("r1", 1);
    fs.appendFileSync(path.join(dir, "r1.tgz"), "tampered");
    const offer = await folderSource(dir, { app: "demo", trust: keyTrust([k.publicKey]) }).poll();
    const root = tmpdir();
    await expect(offer!.install(root)).rejects.toThrow(/larger than|size|sha256/);
    expect(fs.existsSync(path.join(root, "r1"))).toBe(false);
  });

  it("rejects a release.json signed with another key", async () => {
    const dir = await release("r1", 1);
    await expect(folderSource(dir, { app: "demo", trust: keyTrust([generateKeyPair().publicKey]) }).poll()).rejects.toThrow(/trusted key/);
  });

  it("answers 'unchanged', never 'go back to the baked code', when the release disappears", async () => {
    const dir = await release("r1", 1);
    const s = folderSource(dir, { app: "demo", trust: keyTrust([k.publicKey]) });
    expect(await s.poll()).toMatchObject({ id: "r1" });
    const saved = fs.readFileSync(path.join(dir, "release.json"));
    fs.rmSync(path.join(dir, "release.json"));
    expect(await s.poll()).toBeUndefined();
    // When it comes back it is offered again.
    fs.writeFileSync(path.join(dir, "release.json"), saved);
    expect(await s.poll()).toMatchObject({ id: "r1" });
  });
});

describe("urlSource", () => {
  it("reads release.json and the tarball from any static host", async () => {
    const dir = await release("r1", 1);
    const fetcher: Fetcher = {
      text: async (url) => {
        expect(url).toBe("https://cdn.example/app/release.json");
        return fs.readFileSync(path.join(dir, "release.json"), "utf8");
      },
      stream: async (url) => {
        expect(url).toBe("https://cdn.example/app/r1.tgz");
        return fs.createReadStream(path.join(dir, "r1.tgz"));
      },
    };
    const offer = await urlSource("https://cdn.example/app", { app: "demo", trust: keyTrust([k.publicKey]), fetcher }).poll();
    expect(fs.existsSync(path.join(await offer!.install(tmpdir()), "server.js"))).toBe(true);
  });

  it("answers 'unchanged' on a 404", async () => {
    const fetcher: Fetcher = {
      text: async () => {
        throw Object.assign(new Error("nope"), { status: 404 });
      },
      stream: async () => {
        throw new Error("unreachable");
      },
    };
    expect(await urlSource("https://cdn.example/app", { app: "demo", trust: keyTrust([k.publicKey]), fetcher }).poll()).toBeUndefined();
  });

  it("refuses plain http", () => {
    expect(() => urlSource("http://cdn.example/app", { app: "demo", trust: keyTrust([k.publicKey]) })).toThrow(/https/);
  });
});

describe("githubSource", () => {
  it("picks the newest hotprod release and downloads its assets", async () => {
    const dir = await release("r2", 2);
    const files: Record<string, string> = {
      "https://api/repos/o/r/releases?per_page=20": JSON.stringify([
        { tag_name: "v9", draft: false, assets: [] },
        { tag_name: "hotprod-r3", draft: true, assets: [{ name: "release.json", url: "draft" }] },
        {
          tag_name: "hotprod-r2",
          draft: false,
          assets: [
            { name: "release.json", url: "asset/json" },
            { name: "r2.tgz", url: "asset/tgz" },
          ],
        },
      ]),
      "asset/json": fs.readFileSync(path.join(dir, "release.json"), "utf8"),
    };
    const fetcher: Fetcher = {
      text: async (url) => files[url],
      stream: async (url) => {
        expect(url).toBe("asset/tgz");
        return fs.createReadStream(path.join(dir, "r2.tgz"));
      },
    };
    const s = githubSource("o/r", { app: "demo", trust: keyTrust([k.publicKey]), api: "https://api", token: "t", fetcher });
    const offer = await s.poll();
    expect(offer).toMatchObject({ id: "r2", version: 2 });
    expect(fs.existsSync(path.join(await offer!.install(tmpdir()), "server.js"))).toBe(true);
    expect(s.pending!()).toBeUndefined();
  });

  it("names a newer release that has no files yet as pending, until its files are uploaded", async () => {
    const dir = await release("r2", 2);
    const r2 = { tag_name: "hotprod-r2", draft: false, assets: [{ name: "release.json", url: "asset/json" }] };
    let list = [{ tag_name: "hotprod-r3", draft: false, assets: [] as unknown[] }, r2];
    const fetcher: Fetcher = {
      text: async (url) => (url.includes("/releases") ? JSON.stringify(list) : fs.readFileSync(path.join(dir, "release.json"), "utf8")),
      stream: async () => fs.createReadStream(path.join(dir, "r2.tgz")),
    };
    const s = githubSource("o/r", { app: "demo", trust: keyTrust([k.publicKey]), api: "https://api", token: "t", fetcher });
    expect(await s.poll()).toMatchObject({ id: "r2" });
    expect(s.pending!()).toBe("hotprod-r3");
    list = [r2];
    await s.poll();
    expect(s.pending!()).toBeUndefined();
    list = [{ tag_name: "hotprod-r1", draft: false, assets: [] }]; // the very first release, building
    expect(await s.poll()).toBeUndefined();
    expect(s.pending!()).toBe("hotprod-r1");
    // Without a token, polls that find nothing new still count against GitHub's limit: never fast.
    const anon = githubSource("o/r", { app: "demo", trust: keyTrust([k.publicKey]), api: "https://api", fetcher });
    await anon.poll();
    expect(anon.pending!()).toBeUndefined();
  });
});

describe("httpFetcher", () => {
  it("sends the token to the origin but never across a redirect, and honors ETags", async () => {
    const seen: Array<{ url: string; auth?: string }> = [];
    const s = http.createServer((req, res) => {
      seen.push({ url: req.url!, auth: req.headers.authorization });
      if (req.url === "/start") res.writeHead(302, { location: "/storage" }).end();
      else if (req.headers["if-none-match"] === '"v1"') res.writeHead(304).end();
      else res.writeHead(200, { etag: '"v1"' }).end("payload");
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const f = httpFetcher("secret");
    const etag: { value?: string } = {};
    expect(await f.text(`${base}/start`, etag)).toBe("payload");
    expect(seen).toEqual([
      { url: "/start", auth: "Bearer secret" },
      { url: "/storage", auth: undefined },
    ]);
    expect(await f.text(`${base}/storage`, etag)).toBeUndefined();
    const body = await f.stream(`${base}/storage`);
    expect(body).toBeInstanceOf(Readable);
  });
});
