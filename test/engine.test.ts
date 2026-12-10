import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startEngine, type Engine } from "../src/engine.ts";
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
    async publish(id: string, version: number, mode: Mode = "ok", activateInSeconds?: number) {
      const src = tmpdir();
      fakeApp(src, id, mode);
      await pack({ app: "demo", id, version, privateKey: k.privateKey, outDir: dir, dir: src, activateInSeconds });
    },
  };
}

async function boot(ch: ReturnType<typeof channel>, root = tmpdir(), skewMs = 0, bakedMode: Mode = "ok") {
  const baked = tmpdir();
  fakeApp(baked, "baked", bakedMode);
  const port = freePort();
  const logs: string[] = [];
  const engine = await startEngine({
    port,
    host: "127.0.0.1",
    bakedDir: baked,
    bakedId: "baked",
    releaseRoot: root,
    source: folderSource(ch.dir, { app: "demo", trust: keyTrust([k.publicKey]) }),
    pollMs: 3_600_000,
    watchMs: 1_500,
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

  it("a new image (full deploy) wins over an older hot release; a newer one still applies", async () => {
    const ch = channel();
    await ch.publish("r1", 1_700_000_000);
    const baked = tmpdir();
    fakeApp(baked, "baked");
    const port = freePort();
    const engine = await startEngine({
      port, host: "127.0.0.1", bakedDir: baked, bakedId: "baked", releaseRoot: tmpdir(),
      source: folderSource(ch.dir, { app: "demo", trust: keyTrust([k.publicKey]) }),
      imageVersion: 1_800_000_000, pollMs: 3_600_000, watchMs: 500, readyMs: 5_000, log: () => {},
    });
    engines.push(engine);
    expect((await get(port)).body).toBe("baked");
    await ch.publish("r2", 1_900_000_000);
    await engine.check();
    expect((await get(port)).body).toBe("r2");
  });

  it("small custom version numbers are never compared with the image", async () => {
    const ch = channel();
    await ch.publish("r1", 42);
    const baked = tmpdir();
    fakeApp(baked, "baked");
    const port = freePort();
    const engine = await startEngine({
      port, host: "127.0.0.1", bakedDir: baked, bakedId: "baked", releaseRoot: tmpdir(),
      source: folderSource(ch.dir, { app: "demo", trust: keyTrust([k.publicKey]) }),
      imageVersion: 1_800_000_000, pollMs: 3_600_000, watchMs: 500, readyMs: 5_000, log: () => {},
    });
    engines.push(engine);
    expect((await get(port)).body).toBe("r1");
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
});
