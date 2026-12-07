import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { createProxy, type Proxy } from "./proxy.ts";
import { ID } from "./manifest.ts";
import { prune, type Offer, type Source } from "./sources.ts";

/**
 * The swap engine. Runs the Next.js standalone server behind a small proxy and swaps in new code
 * without dropping a request:
 *
 *   poll source -> refuse anything older than the high-water mark or known bad -> download, check
 *   hash, unpack -> start on a fresh port -> wait until healthy -> route new requests to it ->
 *   watch it for a while, keeping the old server warm -> if it dies or turns unhealthy, route back
 *   to the old server and mark the release bad -> otherwise let the old one finish its in-flight
 *   requests and stop it.
 *
 * The code baked into the image (or the folder you started from) is the floor: if nothing else
 * can run, that does.
 */

export type Logger = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

export interface EngineOptions {
  /** Public port the proxy listens on. */
  port: number;
  host?: string;
  /** The app the server starts with when there is no release (a Next.js standalone folder). */
  bakedDir: string;
  bakedId: string;
  /** Where releases are unpacked, and where state.json (high-water mark, bad releases) lives. */
  releaseRoot: string;
  source: Source | null;
  pollMs?: number;
  /** How long an old server may keep serving in-flight requests after a swap. */
  drainMs?: number;
  /** How long a new server may take to become healthy. */
  readyMs?: number;
  /** After a swap, how long the new server is watched (with the old one kept warm for rollback). */
  watchMs?: number;
  /** Path that answers < 400 when the app is up. */
  healthPath?: string;
  /**
   * After a swap, how long the old server keeps answering requests from pages it rendered
   * (skew protection), on top of finishing in-flight requests. 0 turns it off.
   */
  skewMs?: number;
  /** Refuse signed releases below this version even with no saved state (e.g. the image's own). */
  minVersion?: number;
  /** Extra environment for the app process. */
  childEnv?: (id: string) => Record<string, string>;
  log?: Logger;
  /** Called when no server can run at all; default exits the process so it gets replaced. */
  onFatal?: (err: unknown) => void;
}

export interface Engine {
  proxy: Proxy;
  /** Id of the release receiving new requests. */
  current(): string | undefined;
  /** Poll once now (tests, or a webhook nudge). */
  check(): Promise<void>;
  stop(): Promise<void>;
}

interface Backend {
  id: string;
  /** The Next.js deploymentId the build was made with, if any. */
  deploymentId?: string;
  /** Signed version, if the release came from a signed source. */
  version?: number;
  dir: string;
  port: number;
  child: ChildProcess;
  exited: Promise<void>;
  dead: boolean;
  stopping: boolean;
  watching: boolean;
}

interface State {
  highest: number;
  bad: string[];
  /** Last release that passed its watch window: what to run after a restart if nothing newer works. */
  good?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `next build` writes its config, deploymentId included, into the standalone server.js. */
function readDeploymentId(dir: string): string | undefined {
  try {
    const m = /"deploymentId":"([^"\\]{1,128})"/.exec(fs.readFileSync(path.join(dir, "server.js"), "utf8"));
    return m?.[1];
  } catch {
    return undefined;
  }
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

const defaultLog: Logger = (level, msg, extra = {}) =>
  console.log(JSON.stringify({ level, src: "hotswap", msg, ...extra }));

export async function startEngine(o: EngineOptions): Promise<Engine> {
  const log = o.log ?? defaultLog;
  const pollMs = o.pollMs ?? 30_000;
  const drainMs = o.drainMs ?? 300_000;
  const readyMs = o.readyMs ?? 90_000;
  const watchMs = o.watchMs ?? 60_000;
  const skewMs = o.skewMs ?? 300_000;
  const onFatal = o.onFatal ?? (() => process.exit(1));
  let booted = false;
  const healthPath = o.healthPath ?? "/";
  const stateFile = path.join(o.releaseRoot, "state.json");

  const proxy = createProxy();
  const live = new Set<Backend>();
  let current: Backend | null = null;
  let nextPort = o.port + 1;
  let stopped = false;
  let busy: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  const attempts = new Map<string, number>();

  let state: State = { highest: o.minVersion ?? 0, bad: [] };
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8")) as State;
    state = {
      highest: Math.max(state.highest, saved.highest || 0),
      bad: Array.isArray(saved.bad) ? saved.bad : [],
      good: typeof saved.good === "string" && ID.test(saved.good) ? saved.good : undefined,
    };
  } catch {
    // First run.
  }
  const save = () => {
    fs.mkdirSync(o.releaseRoot, { recursive: true });
    fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(state));
    fs.renameSync(`${stateFile}.tmp`, stateFile);
  };
  const markBad = (id: string) => {
    state.bad = [...state.bad.filter((b) => b !== id), id].slice(-50);
    save();
  };

  /** Next port in o.port+1..o.port+99 that nothing is listening on (a leftover server would pass the health check). */
  async function allocPort() {
    for (let i = 0; i < 99; i++) {
      const p = nextPort;
      nextPort = nextPort >= o.port + 99 ? o.port + 1 : nextPort + 1;
      if (await portFree(p)) return p;
    }
    throw new Error("no free port for a new server");
  }

  function healthy(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const req = http.get({ host: "127.0.0.1", port, path: healthPath, timeout: 2_000 }, (res) => {
        res.resume();
        resolve((res.statusCode ?? 500) < 400);
      });
      req.on("error", () => resolve(false));
      req.on("timeout", () => req.destroy());
    });
  }

  async function start(id: string, dir: string): Promise<Backend> {
    const port = await allocPort();
    const child = spawn(process.execPath, ["server.js"], {
      cwd: dir,
      stdio: "inherit",
      env: { ...process.env, ...o.childEnv?.(id), PORT: String(port), HOSTNAME: "127.0.0.1", HOTSWAP_RELEASE: id },
    });
    const b: Backend = {
      id,
      deploymentId: readDeploymentId(dir),
      dir,
      port,
      child,
      dead: false,
      stopping: false,
      watching: false,
      exited: new Promise((resolve) => child.on("exit", () => resolve())),
    };
    live.add(b);
    void b.exited.then(() => {
      b.dead = true;
      live.delete(b);
    });
    const deadline = Date.now() + readyMs;
    while (Date.now() < deadline && !b.dead) {
      if (await healthy(port)) {
        child.on("exit", (code, signal) => onExit(b, code, signal));
        return b;
      }
      await sleep(250);
    }
    child.kill("SIGKILL");
    throw new Error(b.dead ? `release ${id} exited during startup` : `release ${id} not healthy after ${readyMs} ms`);
  }

  async function stop(b: Backend) {
    b.stopping = true;
    if (!b.dead) {
      b.child.kill("SIGTERM");
      const killed = setTimeout(() => b.child.kill("SIGKILL"), 10_000);
      await b.exited;
      clearTimeout(killed);
    }
    proxy.retire(b.port);
  }

  /** The live server died outside a watch window: restart it, or fall back to the baked code. */
  function onExit(b: Backend, code: number | null, signal: string | null) {
    if (b.stopping || b.watching || stopped || b !== current) return;
    log("error", "server exited", { release: b.id, code, signal });
    proxy.setTarget(null);
    current = null;
    // Serialized with polls and swaps, so a swap can't race the restart for `current`.
    busy = busy
      .then(() => sleep(1_000))
      .then(async () => {
        if (current || stopped) return; // a swap already put something live
        let next: Backend;
        try {
          next = await start(b.id, b.dir);
        } catch (e) {
          log("error", "restart failed, falling back to baked code", { release: b.id, err: String(e) });
          if (b.id !== o.bakedId && b.version !== undefined) markBad(b.id);
          next = await start(o.bakedId, o.bakedDir);
        }
        current = next;
        proxy.setTarget(next.port);
      })
      .catch((e) => {
        log("error", "no server could start", { err: String(e) });
        onFatal(e);
      });
  }

  async function carryStatic(from: string, to: string) {
    // Keep the previous release's hashed /_next/static files, so a browser still on an old page can
    // load its lazy chunks until Next.js's deploymentId check reloads it onto the new release.
    try {
      await fs.promises.cp(path.join(from, ".next/static"), path.join(to, ".next/static"), {
        recursive: true,
        force: false,
        errorOnExist: false,
      });
    } catch (e) {
      log("warn", "could not keep previous static files", { err: String(e) });
    }
  }

  /** Watch a fresh server; true if it stayed up and healthy for the whole window. */
  async function watch(b: Backend): Promise<boolean> {
    b.watching = true;
    const until = Date.now() + watchMs;
    const every = Math.min(2_000, Math.max(50, watchMs / 10));
    let fails = 0;
    while (Date.now() < until && !stopped && !b.dead) {
      fails = (await healthy(b.port)) ? 0 : fails + 1;
      if (fails >= 3) break;
      // Wake at once if it dies, so traffic goes back to the old server without waiting a tick.
      await Promise.race([sleep(Math.min(every, Math.max(50, until - Date.now()))), b.exited]);
    }
    b.watching = false;
    return !b.dead && fails < 3;
  }

  async function swapTo(offer: Offer | "baked" | { installed: string }) {
    const id = offer === "baked" ? o.bakedId : "installed" in offer ? offer.installed : offer.id;
    if (current?.id === id) return;
    // Only signed releases are remembered as bad: an unsigned pointer (code.sh) that is set to the
    // same id again is a deliberate retry. The last good release is always signed.
    const signed = (typeof offer === "object" && "version" in offer && offer.version !== undefined) || (typeof offer === "object" && "installed" in offer);
    const fail = () => {
      if (signed) markBad(id);
    };
    const t0 = Date.now();
    let dir = o.bakedDir;
    if (typeof offer === "object" && "installed" in offer) {
      dir = path.join(o.releaseRoot, offer.installed);
    } else if (offer !== "baked") {
      if (signed && state.bad.includes(id)) {
        log("warn", "skipping release marked bad", { release: id });
        return;
      }
      if (offer.version !== undefined) {
        if (offer.version < state.highest) {
          log("warn", "refusing release older than one already accepted", { release: id, version: offer.version, highest: state.highest });
          markBad(id);
          return;
        }
      }
      try {
        dir = await offer.install(o.releaseRoot);
      } catch (e) {
        // A failed download is retried on the next polls; three strikes and it is marked bad.
        const n = (attempts.get(id) ?? 0) + 1;
        attempts.set(id, n);
        if (n >= 3) fail();
        else o.source?.reset?.();
        throw e;
      }
      if (offer.version !== undefined && offer.version > state.highest) {
        state.highest = offer.version;
        save();
      }
    }
    const prev = current;
    if (prev) await carryStatic(prev.dir, dir);
    const activateAt = typeof offer === "object" && "activateAt" in offer && offer.activateAt ? Date.parse(offer.activateAt) : 0;
    let next: Backend;
    try {
      next = await start(id, dir);
    } catch (e) {
      fail();
      throw e;
    }
    next.version = typeof offer === "object" && "version" in offer ? offer.version : undefined;
    // Synchronized switch: started and healthy now, but traffic moves only at the signed time.
    // A server that boots after that time (or has no previous server) switches at once.
    if (prev && activateAt > Date.now()) {
      log("info", "release ready; waiting for its activation time", { release: id, activateAt: new Date(activateAt).toISOString() });
      await sleep(activateAt - Date.now());
      if (stopped || next.dead) {
        void stop(next);
        if (!stopped) fail();
        throw new Error(`release ${id} exited while waiting to activate`);
      }
    }
    current = next;
    proxy.setTarget(next.port);
    // Pages rendered by the previous release keep talking to it (see skewMs).
    const skewOff = typeof offer === "object" && "skew" in offer && offer.skew === false;
    const pinned = skewMs > 0 && !skewOff && prev?.deploymentId && prev.deploymentId !== next.deploymentId ? prev.deploymentId : undefined;
    if (pinned) proxy.pin(pinned, prev!.port);
    log("info", "release live", { release: id, previous: prev?.id, ms: Date.now() - t0 });

    const ok = await watch(next);
    // Shutting down during the watch says nothing about the release.
    if (stopped) return;
    if (!ok) {
      log("error", "new release failed after going live; rolling back", { release: id, previous: prev?.id });
      fail();
      void stop(next);
      if (pinned) proxy.pin(pinned, null);
      if (prev && !prev.dead && !stopped) {
        current = prev;
        proxy.setTarget(prev.port);
        log("info", "rolled back", { release: prev.id });
        return;
      }
      current = null;
      proxy.setTarget(null);
      // The floor itself is failing: nothing better to fall back to.
      if (offer === "baked") throw new Error(`baked code (${id}) failed after going live`);
      await swapTo("baked");
      return;
    }
    if (offer !== "baked" && state.good !== id) {
      state.good = id;
      save();
    }
    if (prev) {
      void (async () => {
        if (pinned) await sleep(skewMs - watchMs);
        if (pinned) proxy.pin(pinned, null);
        const drained = await proxy.drained(prev.port, drainMs);
        if (!drained) log("warn", "old release still busy at drain timeout; stopping it", { release: prev.id });
        await stop(prev);
        // Through `busy`, so it never deletes a release that a swap has just unpacked.
        busy = busy.then(() => prune(o.releaseRoot, [...[...live].map((b) => b.id), state.good ?? ""])).catch(() => {});
      })();
    }
  }

  /** One poll, serialized with any other swap. */
  function check(): Promise<void> {
    busy = busy.then(async () => {
      if (stopped || !o.source) return;
      try {
        const offer = await o.source.poll();
        // `undefined`: unchanged. `null` (unsigned pointer removed): run the baked code.
        if (offer === undefined) return;
        await swapTo(offer ?? "baked");
      } catch (e) {
        log("error", "release check failed; still serving the previous one", { release: current?.id, err: String(e) });
      }
      if (booted && !current && !stopped) {
        // Every fallback failed. Try the floor once more, else let the process be replaced.
        try {
          await swapTo("baked");
        } catch (e) {
          log("error", "no server could start", { err: String(e) });
          onFatal(e);
        }
      }
    });
    return busy;
  }

  await new Promise<void>((resolve) => proxy.server.listen(o.port, o.host ?? "0.0.0.0", resolve));
  if (o.source) await check();
  // Nothing new (or the newest is bad): run the last release that worked, if it is still on disk.
  if (!current && state.good && state.good !== o.bakedId && fs.existsSync(path.join(o.releaseRoot, state.good, "server.js"))) {
    try {
      await swapTo({ installed: state.good });
    } catch (e) {
      log("error", "last good release failed to start", { release: state.good, err: String(e) });
    }
  }
  if (!current) {
    try {
      await swapTo("baked");
    } catch (e) {
      await stopAll();
      throw e;
    }
  }

  booted = true;
  const loop = () => {
    timer = setTimeout(() => void check().then(() => !stopped && loop()), pollMs);
  };
  if (o.source) loop();

  async function stopAll() {
    stopped = true;
    clearTimeout(timer);
    proxy.server.close();
    await Promise.all([...live].map(stop));
  }

  return {
    proxy,
    current: () => current?.id,
    check,
    stop: stopAll,
  };
}
