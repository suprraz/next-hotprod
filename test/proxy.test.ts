import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createProxy, type Proxy } from "../src/proxy.ts";

const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function listen(s: http.Server): Promise<number> {
  servers.push(s);
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
}

/** A backend that names itself, echoes X-Forwarded-For, and streams /slow until released. */
async function backend(name: string) {
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const port = await listen(
    http.createServer((req, res) => {
      res.setHeader("x-backend", name);
      res.setHeader("x-seen-xff", String(req.headers["x-forwarded-for"] ?? ""));
      if (req.url === "/slow") {
        res.write("part1;");
        void gate.then(() => res.end("part2"));
      } else res.end(name);
    }),
  );
  return { port, release };
}

function get(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path, headers, agent: false }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
      })
      .on("error", reject);
  });
}

describe("supervisor proxy", () => {
  let proxy: Proxy;

  it("answers 503 before a backend is ready", async () => {
    proxy = createProxy();
    const port = await listen(proxy.server);
    expect((await get(port, "/")).status).toBe(503);
  });

  it("passes X-Forwarded-For through untouched", async () => {
    proxy = createProxy();
    const a = await backend("a");
    proxy.setTarget(a.port);
    const port = await listen(proxy.server);
    const r = await get(port, "/", { "x-forwarded-for": "6.6.6.6, 1.2.3.4" });
    expect(r.headers["x-seen-xff"]).toBe("6.6.6.6, 1.2.3.4");
  });

  it("swaps without dropping an in-flight streamed request", async () => {
    proxy = createProxy();
    const a = await backend("a");
    const b = await backend("b");
    proxy.setTarget(a.port);
    const port = await listen(proxy.server);

    const slow = get(port, "/slow");
    await new Promise((r) => setTimeout(r, 50));
    expect(proxy.inflight(a.port)).toBe(1);

    proxy.setTarget(b.port);
    expect((await get(port, "/")).body).toBe("b");

    const drained = proxy.drained(a.port, 5_000);
    a.release();
    expect(await drained).toBe(true);
    const r = await slow;
    expect(r.body).toBe("part1;part2");
    expect(r.headers["x-backend"]).toBe("a");
  });

  it("reports a drain timeout when the old backend stays busy", async () => {
    proxy = createProxy();
    const a = await backend("a");
    proxy.setTarget(a.port);
    const port = await listen(proxy.server);
    void get(port, "/slow").catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    expect(await proxy.drained(a.port, 100)).toBe(false);
    a.release();
  });
});
