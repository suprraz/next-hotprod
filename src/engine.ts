import fs from "node:fs";
import path from "node:path";
import { createProxy, type Proxy } from "./proxy.ts";
import { portPool, startServer, type AppServer } from "./server.ts";
import { prune, type Offer, type Source } from "./sources/index.ts";
import { loadState } from "./state.ts";

/**
 * The swap engine: runs a Next.js standalone server behind a proxy and swaps in new releases
 * without dropping a request.
 *
 *   1. admit    refuse releases known bad, or older than the high-water mark
 *   2. install  download, check the signed hash, unpack           (sources/install.ts)
 *   3. start    run it on a free port beside the current server   (server.ts)
 *   4. wait     optional synchronized switch at the signed activation time
 *   5. switch   route new requests to it; pages from the old build keep reaching the old server
 *               for skewMs (proxy.ts)
 *   6. watch    for watchMs, with the old server still running; if the new one dies or fails
 *               3 health checks, route back and mark the release bad
 *   7. commit   remember it as the last good release; drain and stop the old server
 *
 * Every swap, poll and crash restart runs through one queue, so they never race for the live slot.
 * The baked code (the folder the server booted from) is the floor: if nothing else runs, it does.
 */

export type Logger = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

export interface EngineOptions {
  /** Public port the proxy listens on. App servers use the next 99 ports. */
  port: number;
  host?: string;
  /** The app to run when there is no release: a Next.js standalone folder. */
  bakedDir: string;
  bakedId: string;
  /** Unpacked releases and state.json. Ephemeral works; a persistent disk keeps replay protection across restarts. */
  releaseRoot: string;
  /** Where releases come from; null runs the baked app only. */
  source: Source | null;
  /** Default 30 s. */
  pollMs?: number;
  /**
   * The switch. false: serve exactly the baked app, ignore `source` and any release on disk, never
   * poll. Default true.
   */
  hotDeploys?: boolean;
  /** How long a new server may take to become healthy. Default 90 s. */
  readyMs?: number;
  /** How long a new server is watched, with the old one kept for rollback. Default 60 s. */
  watchMs?: number;
  /** How long old pages keep reaching the old server after a swap. 0 turns it off. Default 5 min. */
  skewMs?: number;
  /** How long an old server may take to finish in-flight requests. Default 5 min. */
  drainMs?: number;
  /** Path that answers < 400 when the app is up. Default "/". */
  healthPath?: string;
  /** Refuse signed releases below this version even with no saved state. */
  minVersion?: number;
  /**
   * When the baked app was built (seconds; the same scale as release versions). A release signed
   * before it is older than the image, so the image keeps serving: a full deploy (a new image)
   * always wins over an older hot release, and a hot release made after it still applies.
   */
  imageVersion?: number;
  /** Extra environment for the app process. */
  childEnv?: (id: string) => Record<string, string>;
  log?: Logger;
  /** Called when no server can run at all. Default: exit, so the orchestrator replaces the process. */
  onFatal?: (err: unknown) => void;
}

export interface Engine {
  proxy: Proxy;
  /** Id of the release receiving new requests. */
  current(): string | undefined;
  /** Poll once now and apply the result (tests, or an external nudge). */
  check(): Promise<void>;
  stop(): Promise<void>;
}

/** What swapTo can switch to. */
type Candidate =
  | { kind: "release"; offer: Offer }
  | { kind: "last-good"; id: string }
  | { kind: "baked" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export const jsonLog: Logger = (level, msg, extra = {}) => console.log(JSON.stringify({ level, src: "hotprod", msg, ...extra }));

export async function startEngine(o: EngineOptions): Promise<Engine> {
  const log = o.log ?? jsonLog;
  const pollMs = o.pollMs ?? 30_000;
  const readyMs = o.readyMs ?? 90_000;
  const watchMs = o.watchMs ?? 60_000;
  const skewMs = o.skewMs ?? 300_000;
  const drainMs = o.drainMs ?? 300_000;
  const healthPath = o.healthPath ?? "/";
  // Exit after a moment, so a webhook logger can still send the "no server could start" event.
  const onFatal =
    o.onFatal ??
    (() => {
      setTimeout(() => process.exit(1), 3_000);
    });
  const hotDeploysOff = o.hotDeploys === false;
  /** The switch wins over however the source was built. */
  const source = hotDeploysOff ? null : o.source;

  const state = loadState(o.releaseRoot, o.minVersion);
  /**
   * Full deploys beat older hot releases. Only for versions that are times in seconds (the default);
   * small custom version numbers (pack --version 42) are never compared with the image.
   */
  const olderThanImage = (version: number) => !!o.imageVersion && version > 1_000_000_000 && version < o.imageVersion;
  const supersededLogged = new Set<string>();
  const proxy = createProxy();
  const takePort = portPool(o.port);
  const live = new Set<AppServer>();
  /** Servers running signed releases: only those are ever marked bad. */
  const signed = new WeakSet<AppServer>();
  /** Servers inside their watch window: the watch, not the crash handler, deals with their exit. */
  const watching = new WeakSet<AppServer>();
  const downloadFailures = new Map<string, number>();
  let current: AppServer | null = null;
  let stopped = false;
  let booted = false;
  let timer: NodeJS.Timeout | undefined;

  // One queue for polls, swaps, crash restarts and pruning.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (job: () => Promise<void>) => (queue = queue.then(job));

  function route(to: AppServer | null) {
    current = to;
    proxy.setTarget(to?.port ?? null);
  }

  async function launch(id: string, dir: string): Promise<AppServer> {
    const s = await startServer({
      id,
      dir,
      port: await takePort(),
      healthPath,
      readyMs,
      env: { ...process.env, ...o.childEnv?.(id), HOTPROD_RELEASE: id },
    });
    live.add(s);
    void s.exited.then(() => live.delete(s));
    s.onCrash = (code, signal) => onCrash(s, code, signal);
    return s;
  }

  async function retire(s: AppServer) {
    await s.stop();
    proxy.retire(s.port);
  }

  /** The live server died outside a watch window: restart it, else fall back to the baked code. */
  function onCrash(s: AppServer, code: number | null, signal: string | null) {
    if (stopped || s !== current || watching.has(s)) return;
    log("error", "server exited", { release: s.id, code, signal });
    route(null);
    void enqueue(async () => {
      await sleep(1_000);
      if (current || stopped) return; // a swap already put something live
      try {
        route(await launch(s.id, s.dir));
      } catch (e) {
        log("error", "restart failed, falling back to baked code", { release: s.id, err: String(e) });
        if (signed.has(s)) state.markBad(s.id);
        route(await launch(o.bakedId, o.bakedDir));
      }
    }).catch((e) => {
      log("error", "no server could start", { err: String(e) });
      onFatal(e);
    });
  }

  /** True if `s` stays up and healthy for the whole watch window. */
  async function watch(s: AppServer): Promise<boolean> {
    watching.add(s);
    const until = Date.now() + watchMs;
    const every = Math.min(2_000, Math.max(50, watchMs / 10));
    let fails = 0;
    while (Date.now() < until && !stopped && !s.dead && fails < 3) {
      fails = (await s.healthy()) ? 0 : fails + 1;
      // Wake at once if it dies, so traffic goes back to the old server without waiting a tick.
      await Promise.race([sleep(Math.max(50, Math.min(every, until - Date.now()))), s.exited]);
    }
    watching.delete(s);
    return !s.dead && fails < 3;
  }

  /** Keep the previous release's hashed /_next/static files, for browsers still on old pages. */
  async function carryStatic(from: string, to: string) {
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

  async function swapTo(c: Candidate) {
    const id = c.kind === "release" ? c.offer.id : c.kind === "last-good" ? c.id : o.bakedId;
    if (current?.id === id) return;
    const offer = c.kind === "release" ? c.offer : undefined;
    // Signed releases are remembered as bad; an unsigned pointer set to the same id again is a retry.
    const isSigned = offer?.version !== undefined || c.kind === "last-good";
    const fail = () => isSigned && state.markBad(id);
    const t0 = Date.now();

    // 1. admit
    if (offer && isSigned) {
      if (state.isBad(id)) return log("warn", "skipping release marked bad", { release: id });
      if (offer.version! < state.highest) {
        log("warn", "refusing release older than one already accepted", { release: id, version: offer.version, highest: state.highest });
        return state.markBad(id);
      }
      if (olderThanImage(offer.version!)) {
        if (!supersededLogged.has(id)) {
          supersededLogged.add(id);
          log("warn", "release is older than the image; serving the image", { release: id, version: offer.version, image: o.imageVersion });
        }
        return;
      }
    }

    // 2. install
    let dir = o.bakedDir;
    if (c.kind === "last-good") dir = path.join(o.releaseRoot, c.id);
    if (offer) {
      try {
        dir = await offer.install(o.releaseRoot);
      } catch (e) {
        // Retried on the next polls; after three failed downloads it is marked bad.
        const n = (downloadFailures.get(id) ?? 0) + 1;
        downloadFailures.set(id, n);
        if (n >= 3) fail();
        else source?.reset?.();
        throw e;
      }
      if (offer.version !== undefined) state.accept(offer.version);
    }

    // 3. start beside the current server
    const prev = current;
    if (prev) await carryStatic(prev.dir, dir);
    let next: AppServer;
    try {
      next = await launch(id, dir);
    } catch (e) {
      fail();
      throw e;
    }
    if (isSigned) signed.add(next);

    // 4. synchronized switch: ready now, traffic only at the signed time (if there is a server to keep)
    const activateAt = offer?.activateAt ? Date.parse(offer.activateAt) : 0;
    if (prev && activateAt > Date.now()) {
      log("info", "release ready; waiting for its activation time", { release: id, activateAt: offer!.activateAt });
      await sleep(activateAt - Date.now());
      if (stopped || next.dead) {
        void retire(next);
        if (!stopped) fail();
        throw new Error(`release ${id} exited while waiting to activate`);
      }
    }

    // 5. switch, keeping old pages on the old server (skew protection)
    route(next);
    const pinned =
      skewMs > 0 && offer?.skew !== false && prev?.deploymentId && prev.deploymentId !== next.deploymentId
        ? prev.deploymentId
        : undefined;
    if (pinned) proxy.pin(pinned, prev!.port);
    log("info", "release live", { release: id, previous: prev?.id, ms: Date.now() - t0, boot: !booted });

    // 6. watch
    const ok = await watch(next);
    if (stopped) return; // shutting down says nothing about the release
    if (!ok) {
      log("error", "new release failed after going live; rolling back", { release: id, previous: prev?.id });
      fail();
      void retire(next);
      if (pinned) proxy.pin(pinned, null);
      if (prev && !prev.dead) {
        route(prev);
        return log("info", "rolled back", { release: prev.id });
      }
      route(null);
      if (c.kind === "baked") throw new Error(`baked code (${id}) failed after going live`);
      return swapTo({ kind: "baked" });
    }

    // 7. commit
    if (c.kind !== "baked") state.markGood(id, offer?.version);
    if (prev) void retireLater(prev, pinned);
  }

  /** After the skew window and the drain, stop the old server and delete unused releases. */
  async function retireLater(prev: AppServer, pinned: string | undefined) {
    if (pinned) {
      await sleep(skewMs - watchMs);
      proxy.pin(pinned, null);
    }
    if (!(await proxy.drained(prev.port, drainMs))) {
      log("warn", "old release still busy at drain timeout; stopping it", { release: prev.id });
    }
    await retire(prev);
    void enqueue(() => prune(o.releaseRoot, [...[...live].map((s) => s.id), state.good ?? ""])).catch(() => {});
  }

  function check(): Promise<void> {
    return enqueue(async () => {
      if (stopped || !source) return;
      try {
        const offer = await source.poll();
        // `undefined`: unchanged. `null`: an unsigned pointer was removed, so run the baked code.
        if (offer !== undefined) {
          try {
            await swapTo(offer ? { kind: "release", offer } : { kind: "baked" });
          } catch (e) {
            // Say which release failed, not just which one is still serving.
            if (offer && e && typeof e === "object") Object.assign(e, { failed: offer.id });
            throw e;
          }
        }
      } catch (e) {
        log("error", "release check failed; still serving the previous one", {
          release: current?.id,
          failed: (e as { failed?: string })?.failed,
          err: String(e),
        });
        // A temporary failure (not a bad release): make the source offer it again next time.
        if ((e as { retryable?: boolean }).retryable) source.reset?.();
      }
      if (booted && !current && !stopped) {
        // Every fallback failed: try the floor once more, else let the process be replaced.
        try {
          await swapTo({ kind: "baked" });
        } catch (e) {
          log("error", "no server could start", { err: String(e) });
          onFatal(e);
        }
      }
    });
  }

  async function stop() {
    stopped = true;
    clearTimeout(timer);
    proxy.server.close();
    await Promise.all([...live].map(retire));
  }

  // Boot: newest release, else the last good one, else the baked code. The public port opens only
  // once one of them is healthy, so even a plain TCP health check never sends traffic too early.
  if (source) await check();
  else if (hotDeploysOff) log("info", "hot deploys off (HOTPROD_HOT_DEPLOYS=off): serving the app in the image", {});
  const good = state.good;
  // A release signed before the image was built is older than it: the image wins. Without a saved
  // version (state from an older next-hotprod), the time it was unpacked stands in.
  const goodOlder = () =>
    olderThanImage(state.goodVersion ?? Math.floor(fs.statSync(path.join(o.releaseRoot, good!)).mtimeMs / 1000));
  if (!current && !hotDeploysOff && good && good !== o.bakedId && fs.existsSync(path.join(o.releaseRoot, good, "server.js")) && !goodOlder()) {
    try {
      await swapTo({ kind: "last-good", id: good });
    } catch (e) {
      log("error", "last good release failed to start", { release: good, err: String(e) });
    }
  }
  if (!current) {
    try {
      await swapTo({ kind: "baked" });
    } catch (e) {
      await stop();
      throw e;
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      proxy.server.once("error", reject);
      proxy.server.listen(o.port, o.host ?? "0.0.0.0", () => {
        proxy.server.off("error", reject);
        resolve();
      });
    });
  } catch (e) {
    await stop();
    throw e;
  }
  booted = true;

  const loop = () => {
    timer = setTimeout(() => void check().then(() => !stopped && loop()), pollMs);
  };
  if (source) loop();

  return { proxy, current: () => current?.id, check, stop };
}
