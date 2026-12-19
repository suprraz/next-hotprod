import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import * as tar from "tar";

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
  if (req.url === "/env") {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("HOTPROD_")));
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(env));
  }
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
  tar.createSync({ gzip: true, file: out, cwd: dir }, ["."]);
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

// Below Linux's ephemeral range (32768-60999), where outgoing connections can take a port at random.
let port = 12000 + Math.floor(Math.random() * 1000) * 10;
/** A block of ports for one engine (it uses port..port+99). */
export const freePort = () => (port += 100);
