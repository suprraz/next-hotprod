import fs from "node:fs";
import path from "node:path";
import { createProxy, type Proxy } from "./proxy.ts";
import { portPool, startServer, type AppServer } from "./server.ts";
import { isLocalError, prune, readReleaseInfo, type Offer, type Source } from "./sources/index.ts";
import { eachFile } from "./files.ts";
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
  /**
   * The git commit the baked app was built from. At boot, a signed release built from the same
   * commit runs straight from the image, with no download or file check: the two builds hold the
   * same code even when their files differ (a per-build deploymentId, say).
   */
  bakedCommit?: string;
  /** Unpacked releases and state.json. Ephemeral works; a persistent disk keeps replay protection across restarts. */
  releaseRoot: string;
  /** Where releases come from; null runs the baked app only. */
  source: Source | null;
  /** Default 30 s. */
  pollMs?: number;
  /**
   * How often to poll while the source says a release is being built (see Source.pending), for at
   * most 15 minutes per announced release. Default 5 s; 0 turns it off.
   */
  fastPollMs?: number;
  /**
   * The switch. false: serve exactly the baked app, ignore `source` and any release on disk, never
   * poll. Default true.
   */
  hotDeploys?: boolean;
  /** How long a new server may take to become healthy. Default 90 s. */
  readyMs?: number;
  /** How long a new server is watched, with the old one kept for rollback. Default 60 s. */
  watchMs?: number;
  /** How long the old server keeps running after a swap, for old pages and background work. 0 turns it off. Default 5 min. */
  skewMs?: number;
  /** How long an old server may take to finish in-flight requests. Default 5 min. */
  drainMs?: number;
  /** Path that answers < 400 when the app is up. Default "/". */
  healthPath?: string;
  /** Refuse signed releases below this version even with no saved state. */
  minVersion?: number;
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

/** Same commit: both full or abbreviated hex ids, one a prefix of the other (at least 7 digits). */
export function sameCommit(a: string | undefined, b: string | undefined): boolean {
  const hex = /^[0-9a-f]{7,64}$/;
  if (!a || !b) return false;
  a = a.trim().toLowerCase();
  b = b.trim().toLowerCase();
  if (!hex.test(a) || !hex.test(b)) return false;
  return a.length <= b.length ? b.startsWith(a) : a.startsWith(b);
}

/** How long one announced release keeps servers polling fast. */
export const FAST_POLL_FOR_MS = 15 * 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export const jsonLog: Logger = (level, msg, extra = {}) => console.log(JSON.stringify({ level, src: "hotprod", msg, ...extra }));

export async function startEngine(o: EngineOptions): Promise<Engine> {
  const log = o.log ?? jsonLog;
  const pollMs = o.pollMs ?? 30_000;
  const fastPollMs = o.fastPollMs ?? 5_000;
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
  const proxy = createProxy();
  const takePort = portPool(o.port);
  const live = new Set<AppServer>();
  /** Servers running signed releases: only those are ever marked bad. */
  const signed = new WeakSet<AppServer>();
  /** Servers inside their watch window: the watch, not the crash handler, deals with their exit. */
  const watching = new WeakSet<AppServer>();
  const downloadFailures = new Map<string, number>();
  /** Failed its watch with no previous server to go back to: still routed while the baked app starts. */
  const failing = new WeakSet<AppServer>();
  let current: AppServer | null = null;
  /** Signed facts about releases this process installed, for ones that run from the image's folder. */
  const infos = new Map<string, { commit?: string; version?: number }>();
  let stopped = false;
  let booted = false;
  let timer: NodeJS.Timeout | undefined;

  // One queue for polls, swaps, crash restarts and pruning.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (job: () => Promise<void>) => (queue = queue.then(job));

  function route(to: AppServer | null) {
    current = to;
    proxy.setTarget(to?.port ?? null);
    if (to) listen();
  }

  /**
   * Opens the public port the first time a healthy server is routed to, at boot that is before its
   * watch window ends: a slow boot would fail platform health checks (Railway, Render, Fly, App
   * Runner). The watch still runs, and a failure rolls back to the baked app as after any swap.
   */
  let listening: Promise<void> | undefined;
  let listenError: unknown;
  function listen() {
    listening ??= new Promise<void>((resolve, reject) => {
      const onError = (e: unknown) => {
        listenError = e;
        reject(e);
      };
      proxy.server.once("error", onError);
      proxy.server.listen(o.port, o.host ?? "0.0.0.0", () => {
        proxy.server.off("error", onError);
        log("info", "listening", { port: o.port, release: current?.id });
        resolve();
      });
    });
    listening.catch(() => {}); // awaited at the end of boot
  }

  /** What the app is told about itself; commit and kind are what a deploy notice needs. */
  function releaseEnv(id: string, dir: string): Record<string, string | undefined> {
    const baked = id === o.bakedId && dir === o.bakedDir;
    // A release run straight from the image's folder (it matched) has no info file there.
    const info = baked ? undefined : dir === o.bakedDir ? infos.get(id) : readReleaseInfo(dir);
    const ids = {
      HOTPROD_RELEASE: id, // older name, kept
      HOTPROD_RELEASE_ID: id,
      // "baked": the app in the image (a full deploy); "hot": a release swapped in.
      HOTPROD_RELEASE_KIND: baked ? "baked" : "hot",
      // "1": started while this process booted (a new instance or a full deploy); "0": a hot swap
      // or a restart after a crash.
      HOTPROD_BOOT: booted ? "0" : "1",
    };
    // For the baked app, whatever the image set (e.g. HOTPROD_COMMIT at build time) passes through.
    if (baked) return ids;
    return { ...ids, HOTPROD_COMMIT: info?.commit, HOTPROD_RELEASE_VERSION: info?.version !== undefined ? String(info.version) : undefined };
  }

  async function launch(id: string, dir: string): Promise<AppServer> {
    const env: NodeJS.ProcessEnv = { ...process.env, ...releaseEnv(id, dir), ...o.childEnv?.(id) };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    const s = await startServer({ id, dir, port: await takePort(), healthPath, readyMs, env });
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
    if (failing.has(s)) return route(null); // already being replaced by the baked app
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

  /**
   * Keep the previous release's hashed /_next/static files, for browsers still on old pages. Adds
   * only files the new release lacks (hardlinked, else copied); never writes into the image's folder.
   */
  async function carryStatic(from: string, to: string) {
    if (to === o.bakedDir) return;
    const src = path.join(from, ".next/static");
    const dst = path.join(to, ".next/static");
    try {
      const files = (await fs.promises.readdir(src, { recursive: true, withFileTypes: true })).filter((d) => d.isFile());
      await eachFile(files, (d) => {
        const rel = path.relative(src, path.join(d.parentPath, d.name));
        const target = path.join(dst, rel);
        if (fs.existsSync(target)) return;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        try {
          fs.linkSync(path.join(src, rel), target);
        } catch {
          fs.copyFileSync(path.join(src, rel), target);
        }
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
    }

    // 2. install
    let dir = o.bakedDir;
    if (c.kind === "last-good") dir = path.join(o.releaseRoot, c.id);
    if (offer && isSigned && !current && sameCommit(offer.commit, o.bakedCommit)) {
      // At boot, a release built from the image's own commit runs from the image: nothing fetched.
      log("info", "release has the image's commit; running the image as is", { release: id, commit: offer.commit });
      infos.set(id, { commit: offer.commit, version: offer.version });
      if (offer.version !== undefined) state.accept(offer.version);
    } else if (offer) {
      try {
        // Files that didn't change are taken from what is already on disk: the live release, the
        // last good one, and the baked app (so a fresh server writes only what changed since its image).
        const good = state.good ? path.join(o.releaseRoot, state.good) : undefined;
        const reuse = [current?.dir, good, o.bakedDir].filter((d): d is string => !!d);
        // At boot, a release that is exactly the image's code runs from the image: nothing written.
        const asIs = current ? undefined : o.bakedDir;
        infos.set(id, { commit: offer.commit, version: offer.version });
        dir = await offer.install(o.releaseRoot, { reuse, asIs, log: (msg, extra) => log("info", msg, extra) });
      } catch (e) {
        // Retried on the next polls; after three failed downloads it is marked bad. A problem with
        // this machine (disk full, unwritable folder) is not the release's fault and never counts.
        if (isLocalError(e)) {
          source?.reset?.();
          throw e;
        }
        const n = (downloadFailures.get(id) ?? 0) + 1;
        downloadFailures.set(id, n);
        if (n >= 3) fail();
        else source?.reset?.();
        throw e;
      }
      if (offer.version !== undefined) state.accept(offer.version);
    }

    // 3. start beside the current server (a failing one is replaced, never kept for rollback)
    const replacing = current && failing.has(current) ? current : null;
    const prev = replacing ? null : current;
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
    if (replacing) void retire(replacing);
    if (!booted && listening) {
      // At boot a port that can't open ends the boot here: never watch, or mark good, unseen code.
      await listening.catch(() => {});
      if (listenError) {
        void retire(next);
        route(null);
        throw listenError;
      }
    }
    const pinned =
      skewMs > 0 && offer?.skew !== false && prev?.deploymentId && prev.deploymentId !== next.deploymentId
        ? prev.deploymentId
        : undefined;
    if (pinned) proxy.pin(pinned, prev!.port);
    if (offer?.skew === false) proxy.unpinAll(); // earlier swaps may still be pinned
    log("info", "release live", { release: id, previous: prev?.id, ms: Date.now() - t0, boot: !booted });

    // 6. watch
    const ok = await watch(next);
    if (stopped) return; // shutting down says nothing about the release
    if (!ok) {
      log("error", "new release failed after going live; rolling back", { release: id, previous: prev?.id });
      fail();
      if (pinned) proxy.pin(pinned, null);
      if (prev && !prev.dead) {
        void retire(next);
        route(prev);
        return log("info", "rolled back", { release: prev.id });
      }
      if (c.kind === "baked") {
        void retire(next);
        route(null);
        throw new Error(`baked code (${id}) failed after going live`);
      }
      // Nothing to go back to (at boot, say): unless it is dead, the failing server keeps answering
      // until the baked app is ready, rather than the open port answering nothing.
      failing.add(next);
      if (next.dead) route(null);
      try {
        return await swapTo({ kind: "baked" });
      } catch (e) {
        if (current === next) route(null);
        void retire(next);
        throw e;
      }
    }

    // 7. commit
    if (c.kind !== "baked") state.markGood(id);
    if (prev) void retireLater(prev, pinned);
  }

  /** After the skew window (background work has no request to drain) and the drain, stop the old server and delete unused releases. */
  async function retireLater(prev: AppServer, pinned: string | undefined) {
    await sleep(skewMs - watchMs);
    if (pinned) proxy.pin(pinned, null);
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

  // Boot: newest release, else the last good one, else the baked code. The public port opens as
  // soon as one of them is healthy and routed to (see listen), so even a plain TCP health check
  // never sends traffic too early, and its watch window runs with the port already open.
  const bootFailed = async () => {
    if (!listenError) return;
    await stop();
    throw listenError;
  };
  if (source) await check();
  else if (hotDeploysOff) log("warn", "hot deploys off: serving the app in the image", {});
  await bootFailed();
  const good = state.good;
  if (!current && !hotDeploysOff && good && good !== o.bakedId && fs.existsSync(path.join(o.releaseRoot, good, "server.js"))) {
    try {
      await swapTo({ kind: "last-good", id: good });
    } catch (e) {
      log("error", "last good release failed to start", { release: good, err: String(e) });
    }
    await bootFailed();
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
    listen(); // no-op unless every server failed after going live
    await listening;
  } catch (e) {
    await stop();
    throw e;
  }
  booted = true;

  // While CI says a release is coming, check every fastPollMs, for FAST_POLL_FOR_MS at most (a
  // build that failed and left its announcement behind costs only that).
  let pending: { name: string; since: number } | undefined;
  function nextPollMs(): number {
    const name = source?.pending?.();
    if (!name || fastPollMs <= 0 || fastPollMs >= pollMs) {
      pending = undefined;
      return pollMs;
    }
    if (pending?.name !== name) {
      pending = { name, since: Date.now() };
      log("info", "a release is being built; checking more often", { pending: name, everyMs: fastPollMs });
    }
    return Date.now() - pending.since < FAST_POLL_FOR_MS ? fastPollMs : pollMs;
  }
  const loop = () => {
    timer = setTimeout(() => void check().then(() => !stopped && loop()), nextPollMs());
  };
  if (source) loop();

  return { proxy, current: () => current?.id, check, stop };
}
