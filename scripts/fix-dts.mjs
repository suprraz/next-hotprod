// tsc keeps `./x.ts` in emitted .d.ts files; consumers resolve `./x.js` to `./x.d.ts`.
import fs from "node:fs";
import path from "node:path";

for (const f of fs.readdirSync("dist", { recursive: true })) {
  if (!String(f).endsWith(".d.ts")) continue;
  const p = path.join("dist", String(f));
  fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace(/(from "\.{1,2}\/[^"]+)\.ts"/g, '$1.js"'));
}
