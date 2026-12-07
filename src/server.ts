import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

/** One running Next.js standalone server (`node server.js`) on a private port. */
export interface AppServer {
  /** Release id it runs. */
  readonly id: string;
  readonly dir: string;
  readonly port: number;
  /** The Next.js deploymentId it was built with, if any (used for skew protection). */
  readonly deploymentId: string | undefined;
  /** Resolves when the process has exited, for any reason. */
  readonly exited: Promise<void>;
  readonly dead: boolean;
  /** Called when it exits on its own (not through `stop`). */
  onCrash?: (code: number | null, signal: string | null) => void;
  healthy(): Promise<boolean>;
  /** SIGTERM, then SIGKILL after 10 s. */
  stop(): Promise<void>;
}

export interface StartOptions {
  id: string;
  dir: string;
  port: number;
  healthPath: string;
  /** Give up (and kill it) if it isn't healthy within this time. */
  readyMs: number;
  env: NodeJS.ProcessEnv;
}

export async function startServer(o: StartOptions): Promise<AppServer> {
  const child: ChildProcess = spawn(process.execPath, ["server.js"], {
    cwd: o.dir,
    stdio: "inherit",
    env: { ...o.env, PORT: String(o.port), HOSTNAME: "127.0.0.1" },
  });
  let dead = false;
  let stopping = false;
  const exited = new Promise<void>((resolve) =>
    child.on("exit", (code, signal) => {
      dead = true;
      if (!stopping) server.onCrash?.(code, signal);
      resolve();
    }),
  );
  const server: AppServer = {
    id: o.id,
    dir: o.dir,
    port: o.port,
    deploymentId: readDeploymentId(o.dir),
    exited,
    get dead() {
      return dead;
    },
    healthy: () => probe(o.port, o.healthPath),
    async stop() {
      stopping = true;
      if (dead) return;
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(kill);
    },
  };
  const deadline = Date.now() + o.readyMs;
  while (Date.now() < deadline && !dead) {
    if (await server.healthy()) return server;
    await new Promise((r) => setTimeout(r, 250));
  }
  const reason = dead ? `release ${o.id} exited during startup` : `release ${o.id} not healthy after ${o.readyMs} ms`;
  stopping = true;
  child.kill("SIGKILL");
  await exited;
  throw new Error(reason);
}

/** GET healthPath; healthy means any status below 400 within 2 s. */
function probe(port: number, healthPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: healthPath, timeout: 2_000 }, (res) => {
      res.resume();
      resolve((res.statusCode ?? 500) < 400);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => req.destroy());
  });
}

/** `next build` writes its config, deploymentId included, into the standalone server.js. */
function readDeploymentId(dir: string): string | undefined {
  try {
    return /"deploymentId":"([^"\\]{1,128})"/.exec(fs.readFileSync(path.join(dir, "server.js"), "utf8"))?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Hands out ports from base+1..base+99, skipping any that something is listening on: a leftover
 * server there would answer the health check and pass for the new one.
 */
export function portPool(base: number) {
  let next = base + 1;
  return async function take(): Promise<number> {
    for (let i = 0; i < 99; i++) {
      const p = next;
      next = next >= base + 99 ? base + 1 : next + 1;
      if (await portFree(p)) return p;
    }
    throw new Error("no free port for a new server");
  };
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}
