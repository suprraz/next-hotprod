import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sameCommit, startEngine, type Engine } from "../src/engine.ts";
import { generateKeyPair } from "../src/manifest.ts";
import { pack } from "../src/pack.ts";
import { folderSource } from "../src/sources/index.ts";
import { keyTrust } from "../src/trust/index.ts";
import { fakeApp, freePort, get, tmpdir, type Mode } from "./helpers.ts";

const k = generateKeyPair();
const engines: Engine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((e) => e.stop()));
});

/** A release channel in a folder, and a way to publish to it. */
function channel() {
  const dir = tmpdir();
  return {
    dir,
    async publish(id: string, version: number, mode: Mode = "ok", activateInSeconds?: number, commit?: string) {
      const src = tmpdir();
      fakeApp(src, id, mode);
      await pack({ app: "demo", id, version, privateKey: k.privateKey, outDir: dir, dir: src, activateInSeconds, commit });
    },
  };
}

async function boot(ch: ReturnType<typeof channel>, root = tmpdir(), skewMs = 0, bakedMode: Mode = "ok", watchMs = 1_500, bakedCommit?: string) {
  const baked = tmpdir();
  fakeApp(baked, "baked", bakedMode);
  const port = freePort();
  const logs: string[] = [];
  const engine = await startEngine({
    port,
    host: "127.0.0.1",
    bakedDir: baked,
    bakedId: "baked",
    bakedCommit,
    releaseRoot: root,
    source: folderSource(ch.dir, { app: "demo", trust: keyTrust([k.publicKey]) }),
    pollMs: 3_600_000,
    watchMs,
    drainMs: 1_000,
    readyMs: 5_000,
    skewMs,
    log: (_l, msg, extra) => logs.push(`${msg} ${JSON.stringify(extra ?? {})}`),
    onFatal: () => logs.push("FATAL"),
  });
  engines.push(engine);
  return { engine, port, logs, root };
}

describe("engine", () => {
  it("runs the baked app when there is no release, then swaps to a published one", async () => {
    const ch = channel();
    const { engine, port, root } = await boot(ch);
    expect((await get(port)).body).toBe("baked");
    await ch.publish("r1", 1);
    await engine.check();
    expect(engine.current()).toBe("r1");
    expect((await get(port)).body).toBe("r1");
    // The previous release's static files are kept for browsers still on old pages.
    expect(fs.existsSync(path.join(root, "r1/.next/static/baked.js"))).toBe(true);
  });

  it("never goes back to an older version, even after a restart", async () => {
    const ch = channel();
    const root = tmpdir();
    await ch.publish("r5", 5);
    const a = await boot(ch, root);
    expect(a.engine.current()).toBe("r5");
    await a.engine.stop();
    engines.splice(engines.indexOf(a.engine), 1);

    await ch.publish("r4", 4); // replayed older release
    const b = await boot(ch, root);
    // The replayed r4 is refused; the server stays on r5, the last release that worked.
    expect(b.engine.current()).toBe("r5");
    expect(b.logs.join("\n")).toMatch(/refusing release older/);
  });

  it("keeps serving the old release when a new one never becomes healthy", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const { engine, port, logs } = await boot(ch);
    await ch.publish("r2", 2, "never-healthy");
    await engine.check();
    expect(engine.current()).toBe("r1");
    expect((await get(port)).body).toBe("r1");
    expect(logs.join("\n")).toMatch(/r2 not healthy/);
  });

  it("rolls back to the previous server when the new one crashes after going live", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const { engine, port, logs, root } = await boot(ch);
    await ch.publish("r2", 2, "crash-soon");
    await engine.check();
    expect(engine.current()).toBe("r1");
    expect((await get(port)).body).toBe("r1");
    expect(logs.join("\n")).toMatch(/rolling back/);
    expect(JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8")).bad).toContain("r2");
    // The bad release is not retried.
    await engine.check();
    expect(engine.current()).toBe("r1");
  });

  it("rolls back when the new server turns unhealthy after going live", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const { engine, port } = await boot(ch);
    await ch.publish("r2", 2, "sick-soon");
    await engine.check();
    expect(engine.current()).toBe("r1");
    expect((await get(port)).body).toBe("r1");
  });

  it("recovers with the next good release after a bad one", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const { engine, port } = await boot(ch);
    await ch.publish("r2", 2, "crash-soon");
    await engine.check();
    await ch.publish("r3", 3);
    await engine.check();
    expect(engine.current()).toBe("r3");
    expect((await get(port)).body).toBe("r3");
  });

  it("synchronized switch: two servers start a release early and switch to it together", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const a = await boot(ch);
    const b = await boot(ch);
    await ch.publish("r2", 2, "ok", 2);
    const t0 = Date.now();
    const checks = [a.engine.check(), b.engine.check()];
    await new Promise((r) => setTimeout(r, 1_000));
    // Started, but not serving yet.
    expect((await get(a.port)).body).toBe("r1");
    expect((await get(b.port)).body).toBe("r1");
    expect(a.logs.join("\n")).toMatch(/waiting for its activation time/);
    await new Promise((r) => setTimeout(r, 1_300));
    expect((await get(a.port)).body).toBe("r2");
    expect((await get(b.port)).body).toBe("r2");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_900);
    await Promise.all(checks);
  });

  it("skew protection: requests from old pages reach the old server until the window ends", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const { engine, port } = await boot(ch, tmpdir(), 2_500);
    await ch.publish("r2", 2);
    await engine.check();
    expect((await get(port)).body).toBe("r2");
    expect((await get(port, "/", { "x-deployment-id": "r1" })).body).toBe("r1");
    expect((await get(port, "/", { "x-deployment-id": "r2" })).body).toBe("r2");
    await new Promise((r) => setTimeout(r, 1_500));
    expect((await get(port, "/", { "x-deployment-id": "r1" })).body).toBe("r2");
  });

  it("keeps an old server built without a deploymentId running until the window ends", async () => {
    const ch = channel();
    const baked = tmpdir();
    fakeApp(baked, "baked");
    const file = path.join(baked, "server.js");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"deploymentId"', '"other"'));
    const port = freePort();
    const engine = await startEngine({ port, host: "127.0.0.1", bakedDir: baked, bakedId: "baked", releaseRoot: tmpdir(), source: folderSource(ch.dir, { app: "demo", trust: keyTrust([k.publicKey]) }), pollMs: 3_600_000, watchMs: 500, drainMs: 1_000, readyMs: 5_000, skewMs: 3_000, log: () => {} });
    engines.push(engine);
    const old = engine.proxy.target()!;
    await ch.publish("r1", 1);
    await engine.check();
    await new Promise((r) => setTimeout(r, 1_000));
    expect((await get(port)).body).toBe("r1");
    expect((await get(old)).body).toBe("baked"); // still running, though nothing is sent to it
    await new Promise((r) => setTimeout(r, 2_500));
    await expect(get(old)).rejects.toThrow();
  });

  it("a fresh instance with no saved state serves the newest release first, never the baked code", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const { port, logs } = await boot(ch);
    expect((await get(port)).body).toBe("r1");
    expect(logs.filter((l) => l.startsWith("release live")).map((l) => JSON.parse(l.slice(13)).release)).toEqual(["r1"]);
  });

  it("with hot deploys off, serves the image's code even if a release is on disk", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const root = tmpdir();
    const first = await boot(ch, root);
    expect((await get(first.port)).body).toBe("r1");
    await first.engine.stop();
    engines.splice(engines.indexOf(first.engine), 1);
    const baked = tmpdir();
    fakeApp(baked, "baked");
    const port = freePort();
    const engine = await startEngine({ port, host: "127.0.0.1", bakedDir: baked, bakedId: "baked", releaseRoot: root, source: folderSource(ch.dir, { app: "demo", trust: keyTrust([k.publicKey]) }), hotDeploys: false, watchMs: 500, readyMs: 5_000, log: () => {} });
    engines.push(engine);
    expect((await get(port)).body).toBe("baked");
    await ch.publish("r2", 2);
    await engine.check();
    expect((await get(port)).body).toBe("baked");
  });

  it("a release signed --no-skew cuts old pages off the previous release at once", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const { engine, port } = await boot(ch, tmpdir(), 5_000);
    const src = tmpdir();
    fakeApp(src, "r2");
    await pack({ app: "demo", id: "r2", version: 2, privateKey: k.privateKey, outDir: ch.dir, dir: src, noSkew: true });
    await engine.check();
    expect((await get(port, "/", { "x-deployment-id": "r1" })).body).toBe("r2");
  });

  it("a release signed --no-skew also cuts off versions still pinned from earlier swaps", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const { engine, port } = await boot(ch, tmpdir(), 20_000, "ok", 300);
    await ch.publish("r2", 2);
    await engine.check();
    expect((await get(port, "/", { "x-deployment-id": "r1" })).body).toBe("r1");
    const src = tmpdir();
    fakeApp(src, "r3");
    await pack({ app: "demo", id: "r3", version: 3, privateKey: k.privateKey, outDir: ch.dir, dir: src, noSkew: true });
    await engine.check();
    for (const id of ["r1", "r2"]) expect((await get(port, "/", { "x-deployment-id": id })).body).toBe("r3");
  });

  it("shutting down during the watch window does not mark the release bad", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const root = tmpdir();
    const { engine } = await boot(ch, root);
    await ch.publish("r2", 2);
    const swap = engine.check();
    await new Promise((r) => setTimeout(r, 700));
    expect(engine.current()).toBe("r2");
    await engine.stop();
    engines.splice(engines.indexOf(engine), 1);
    await swap;
    const state = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
    expect(state.bad).not.toContain("r2");
  });

  it("gives up instead of looping when the baked code itself keeps crashing", async () => {
    await expect(boot(channel(), tmpdir(), 0, "crash-soon")).rejects.toThrow(/baked code/);
  });

  it("after a restart, runs the last good release if the newest one is bad", async () => {
    const ch = channel();
    const root = tmpdir();
    await ch.publish("r1", 1);
    const a = await boot(ch, root);
    await ch.publish("r2", 2, "crash-soon");
    await a.engine.check();
    expect(a.engine.current()).toBe("r1");
    await a.engine.stop();
    engines.splice(engines.indexOf(a.engine), 1);

    const b = await boot(ch, root);
    expect(b.engine.current()).toBe("r1");
    expect((await get(b.port)).body).toBe("r1");
  });

  it("opens the port as soon as the boot release is healthy, without waiting for its watch window", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const port = freePort();
    let booted = false;
    const baked = tmpdir();
    fakeApp(baked, "baked");
    const started = startEngine({
      port,
      host: "127.0.0.1",
      bakedDir: baked,
      bakedId: "baked",
      releaseRoot: tmpdir(),
      source: folderSource(ch.dir, { app: "demo", trust: keyTrust([k.publicKey]) }),
      pollMs: 3_600_000,
      watchMs: 4_000,
      readyMs: 5_000,
      log: () => {},
    }).then((e) => {
      booted = true;
      engines.push(e);
      return e;
    });
    let body: string | undefined;
    for (let i = 0; i < 100 && !body; i++) {
      body = await get(port).then((r) => r.body, () => undefined);
      if (!body) await new Promise((r) => setTimeout(r, 100));
    }
    expect(body).toBe("r1");
    expect(booted).toBe(false); // still inside the watch window
    await (await started).stop();
  }, 30_000);

  it("tells the app which release it runs, whether it is baked or hot, and its commit", async () => {
    const ch = channel();
    const { engine, port, root } = await boot(ch);
    expect(JSON.parse((await get(port, "/env")).body)).toMatchObject({ HOTPROD_RELEASE_ID: "baked", HOTPROD_RELEASE_KIND: "baked", HOTPROD_BOOT: "1" });
    await ch.publish("r1", 1, "ok", undefined, "abc1234");
    await engine.check();
    const env = JSON.parse((await get(port, "/env")).body);
    expect(env).toMatchObject({ HOTPROD_RELEASE_ID: "r1", HOTPROD_RELEASE: "r1", HOTPROD_RELEASE_KIND: "hot", HOTPROD_COMMIT: "abc1234", HOTPROD_RELEASE_VERSION: "1", HOTPROD_BOOT: "0" });
    await engine.stop();
    // After a restart, the last good release still knows its commit.
    fs.rmSync(path.join(ch.dir, "release.json"));
    const again = await boot(ch, root);
    expect(JSON.parse((await get(again.port, "/env")).body)).toMatchObject({ HOTPROD_RELEASE_ID: "r1", HOTPROD_COMMIT: "abc1234", HOTPROD_BOOT: "1" });
  });

  it("at boot, a release built from the image's commit runs from the image, even if its files differ", async () => {
    const ch = channel();
    // Same commit, different build: r1's files (its deploymentId) are not the image's.
    await ch.publish("r1", 1, "ok", undefined, "abc1234def");
    const { engine, port, logs, root } = await boot(ch, tmpdir(), 0, "ok", 500, "ABC1234");
    expect((await get(port)).body).toBe("baked"); // the image's code
    expect(logs.some((l) => l.startsWith("release has the image's commit"))).toBe(true);
    expect(fs.existsSync(path.join(root, "r1"))).toBe(false); // nothing fetched or written
    expect(JSON.parse((await get(port, "/env")).body)).toMatchObject({
      HOTPROD_RELEASE_ID: "r1",
      HOTPROD_RELEASE_KIND: "hot",
      HOTPROD_COMMIT: "abc1234def",
      HOTPROD_RELEASE_VERSION: "1",
      HOTPROD_BOOT: "1",
    });
    await ch.publish("r2", 2, "ok", undefined, "abc1234def");
    await engine.check();
    expect((await get(port)).body).toBe("r2"); // after boot, a matching commit is installed as usual
  });

  it("at boot, a release from another commit is installed as usual", async () => {
    const ch = channel();
    await ch.publish("r1", 1, "ok", undefined, "fff0000");
    const { port, logs } = await boot(ch, tmpdir(), 0, "ok", 500, "abc1234");
    expect((await get(port)).body).toBe("r1");
    expect(logs.some((l) => l.startsWith("release has the image's commit"))).toBe(false);
  });

  it("at boot, a port that can't open fails at once and marks nothing good", async () => {
    const ch = channel();
    await ch.publish("r1", 1);
    const port = freePort();
    const blocker = net.createServer().listen(port, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    const root = tmpdir();
    const baked = tmpdir();
    fakeApp(baked, "baked");
    const t0 = Date.now();
    try {
      await expect(
        startEngine({
          port,
          host: "127.0.0.1",
          bakedDir: baked,
          bakedId: "baked",
          releaseRoot: root,
          source: folderSource(ch.dir, { app: "demo", trust: keyTrust([k.publicKey]) }),
          pollMs: 3_600_000,
          watchMs: 20_000,
          readyMs: 5_000,
          log: () => {},
        }),
      ).rejects.toThrow(/EADDRINUSE/);
    } finally {
      blocker.close();
    }
    expect(Date.now() - t0).toBeLessThan(10_000);
    const saved = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
    expect(saved.good).toBeUndefined();
    expect(saved.bad).toEqual([]);
  }, 30_000);

  it("when the boot release fails its watch with the port open, the baked app takes over", async () => {
    const ch = channel();
    await ch.publish("r1", 1, "sick-soon");
    const { port, logs } = await boot(ch);
    expect(logs.some((l) => l.startsWith("new release failed after going live"))).toBe(true);
    expect((await get(port)).body).toBe("baked");
  });

  it("builds a fresh server's first release from the baked app, then swaps by delta", async () => {
    const ch = channel();
    // The image was built from r1's code; r1 is the newest release when this server boots.
    const app = tmpdir();
    fakeApp(app, "r1");
    fs.mkdirSync(path.join(app, "node_modules/big"), { recursive: true });
    for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(app, `node_modules/big/${i}.js`), `module.exports = ${i};`);
    const r1 = await pack({ app: "demo", id: "r1", version: 1, privateKey: k.privateKey, outDir: ch.dir, dir: app });
    const baked = tmpdir();
    fs.cpSync(app, baked, { recursive: true });
    const port = freePort();
    const logs: string[] = [];
    const engine = await startEngine({
      port,
      host: "127.0.0.1",
      bakedDir: baked,
      bakedId: "baked",
      releaseRoot: tmpdir(),
      source: folderSource(ch.dir, { app: "demo", trust: keyTrust([k.publicKey]) }),
      pollMs: 3_600_000,
      watchMs: 500,
      drainMs: 500,
      readyMs: 5_000,
      skewMs: 0,
      log: (_l, msg, extra) => logs.push(`${msg} ${JSON.stringify(extra ?? {})}`),
    });
    engines.push(engine);
    expect((await get(port)).body).toBe("r1");
    // The image already holds r1 exactly: it runs from there, and nothing is written.
    expect(logs.some((l) => l.startsWith("release matches the app in the image"))).toBe(true);
    expect(logs.some((l) => l.startsWith("release installed"))).toBe(false);
    expect(JSON.parse((await get(port, "/env")).body)).toMatchObject({ HOTPROD_RELEASE_ID: "r1", HOTPROD_RELEASE_KIND: "hot" });

    fakeApp(app, "r2");
    await pack({ app: "demo", id: "r2", version: 2, privateKey: k.privateKey, outDir: ch.dir, dir: app, base: r1.files });
    await engine.check();
    expect((await get(port)).body).toBe("r2");
    expect(logs.filter((l) => l.startsWith("release installed")).at(-1)).toMatch(/"downloaded":2,"from":"delta"/);
    // Static files already linked from the previous release are left alone (no same-file copy).
    expect(logs.some((l) => l.startsWith("could not keep previous static files"))).toBe(false);
  });
});

describe("sameCommit", () => {
  it("matches full and abbreviated ids, in any case, and nothing else", () => {
    expect(sameCommit("abc1234", "ABC1234def0")).toBe(true);
    expect(sameCommit("abc1234def0", "abc1234")).toBe(true);
    expect(sameCommit("abc1234", "abc1235")).toBe(false);
    expect(sameCommit("abc123", "abc123")).toBe(false); // too short to mean one commit
    expect(sameCommit(undefined, "abc1234")).toBe(false);
    expect(sameCommit("abc1234", "")).toBe(false);
    expect(sameCommit("main", "main")).toBe(false);
  });
});

describe("fast polling", () => {
  it("polls every fastPollMs while the source says a release is being built, then goes back", async () => {
    let polls = 0;
    let pending: string | undefined = "hotprod-r1";
    const logs: string[] = [];
    const baked = tmpdir();
    fakeApp(baked, "baked");
    const engine = await startEngine({
      port: freePort(),
      host: "127.0.0.1",
      bakedDir: baked,
      bakedId: "baked",
      releaseRoot: tmpdir(),
      source: { poll: async () => void polls++, pending: () => pending },
      pollMs: 3_600_000,
      fastPollMs: 100,
      watchMs: 200,
      readyMs: 5_000,
      log: (_l, msg) => logs.push(msg),
    });
    engines.push(engine);
    await new Promise((r) => setTimeout(r, 800));
    expect(polls).toBeGreaterThanOrEqual(4);
    expect(logs.filter((l) => l.startsWith("a release is being built")).length).toBe(1);
    pending = undefined;
    await new Promise((r) => setTimeout(r, 300));
    const after = polls;
    await new Promise((r) => setTimeout(r, 500));
    expect(polls).toBe(after);
  });
});
