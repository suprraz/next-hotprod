import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export type Mode = "ok" | "never-healthy" | "crash-soon" | "sick-soon";

/** A stand-in for a Next.js standalone server.js that says which release it is. */
export function fakeApp(dir: string, name: string, mode: Mode = "ok") {
  fs.mkdirSync(path.join(dir, ".next/static"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".next/static", `${name}.js`), name);
  fs.writeFileSync(
    path.join(dir, "server.js"),
    `// Next.js inlines its config here: {"deploymentId":"${name}"}
const http = require("node:http");
const mode = ${JSON.stringify(mode)}, name = ${JSON.stringify(name)};
const born = Date.now();
http.createServer((req, res) => {
  const sick = mode === "never-healthy" || (mode === "sick-soon" && Date.now() - born > 300);
  res.writeHead(sick ? 500 : 200).end(name);
}).listen(Number(process.env.PORT), "127.0.0.1");
if (mode === "crash-soon") setTimeout(() => process.exit(3), 300);
`,
  );
}

export function tmpdir(prefix = "hotprod-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function tgz(dir: string, out: string) {
  const r = spawnSync("tar", ["-czf", out, "-C", dir, "."]);
  if (r.status !== 0) throw new Error("tar failed");
}

export function get(port: number, p = "/", headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: p, headers }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on("error", reject);
  });
}

let port = 41000 + Math.floor(Math.random() * 2000) * 10;
/** A block of ports for one engine (it uses port..port+99). */
export const freePort = () => (port += 100);
