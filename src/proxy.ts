import http from "node:http";

/**
 * Reverse proxy in front of the Next.js server(s). Every request goes to the current backend port;
 * requests already in flight on an older backend finish there, so a code swap drops nothing.
 * Headers pass through verbatim (minus hop-by-hop ones): X-Forwarded-For stays exactly as the load
 * balancer wrote it, which `peerIp` relies on.
 */

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
]);

function passHeaders(raw: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    if (!HOP_BY_HOP.has(raw[i].toLowerCase())) out.push(raw[i], raw[i + 1]);
  }
  return out;
}

export interface Proxy {
  server: http.Server;
  /** Route new requests to this port (null: answer 503 until a backend is ready). */
  setTarget(port: number | null): void;
  target(): number | null;
  /** Requests still open on a backend port. */
  inflight(port: number): number;
  /** Resolves when the port has no open requests, or after timeoutMs. True if it drained. */
  drained(port: number, timeoutMs: number): Promise<boolean>;
  /** Close the pooled keep-alive sockets to a backend that has been stopped. */
  retire(port: number): void;
  /**
   * Skew protection: requests from pages built by `deploymentId` (Next.js sends it as the
   * x-deployment-id header on client navigations and server actions) go to `port` instead of the
   * current backend, so an old page talks to the code that rendered it. `null` removes it.
   */
  pin(deploymentId: string, port: number | null): void;
  /** Remove every pin. */
  unpinAll(): void;
}

export function createProxy(host = "127.0.0.1"): Proxy {
  let current: number | null = null;
  const open = new Map<number, number>();
  const waiters = new Map<number, Array<() => void>>();
  const agents = new Map<number, http.Agent>();
  const pins = new Map<string, number>();

  const agentFor = (port: number) => {
    let a = agents.get(port);
    if (!a) {
      a = new http.Agent({ keepAlive: true, maxSockets: 256 });
      agents.set(port, a);
    }
    return a;
  };

  const done = (port: number) => {
    const n = (open.get(port) ?? 1) - 1;
    open.set(port, n);
    if (n === 0) {
      for (const w of waiters.get(port) ?? []) w();
      waiters.delete(port);
    }
  };

  const server = http.createServer((req, res) => {
    const dep = req.headers["x-deployment-id"];
    const port = (typeof dep === "string" && pins.get(dep)) || current;
    if (port === null) {
      res.writeHead(503, { "content-type": "text/plain", "retry-after": "2" }).end("starting");
      return;
    }
    open.set(port, (open.get(port) ?? 0) + 1);
    let finished = false;
    const finish = () => {
      if (!finished) {
        finished = true;
        done(port);
      }
    };

    const upstream = http.request(
      { host, port, method: req.method, path: req.url, headers: passHeaders(req.rawHeaders), agent: agentFor(port) },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.statusMessage, passHeaders(up.rawHeaders));
        // Streamed responses (chat steps) are forwarded chunk by chunk.
        up.pipe(res);
        up.on("end", finish);
        up.on("error", () => {
          res.destroy();
          finish();
        });
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }).end("bad gateway");
      else res.destroy();
      finish();
    });
    // The client went away: abort upstream so the app sees the abort, as it would without the proxy.
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
      finish();
    });
    req.pipe(upstream);
  });
  // Long chat steps stream for minutes; the load balancer enforces its own idle timeout.
  server.requestTimeout = 0;
  server.headersTimeout = 65_000;
  // Longer than the ALB idle timeout (60 s), so the ALB closes idle connections first.
  server.keepAliveTimeout = 65_000;

  return {
    server,
    setTarget(port) {
      current = port;
    },
    target: () => current,
    inflight: (port) => open.get(port) ?? 0,
    drained(port, timeoutMs) {
      if ((open.get(port) ?? 0) === 0) return Promise.resolve(true);
      return new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), timeoutMs);
        const list = waiters.get(port) ?? [];
        list.push(() => {
          clearTimeout(t);
          resolve(true);
        });
        waiters.set(port, list);
      });
    },
    pin(deploymentId, port) {
      if (port === null) pins.delete(deploymentId);
      else pins.set(deploymentId, port);
    },
    unpinAll() {
      pins.clear();
    },
    retire(port) {
      for (const [d, p] of pins) if (p === port) pins.delete(d);
      agents.get(port)?.destroy();
      agents.delete(port);
      open.delete(port);
    },
  };
}
