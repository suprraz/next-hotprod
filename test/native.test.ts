import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { binaryTarget, findNative, packageOf, unloadable } from "../src/native.ts";
import { tmpdir } from "./helpers.ts";

/** Minimal headers, enough for binaryTarget. */
function elf(machine: number) {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(0x7f454c46, 0);
  b[4] = 2;
  b[5] = 1;
  b.writeUInt16LE(machine, 18);
  return b;
}
function macho(cpu: number) {
  const b = Buffer.alloc(64);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(cpu, 4);
  return b;
}

describe("native add-ons", () => {
  it("reads OS and CPU from ELF and Mach-O headers", () => {
    expect(binaryTarget(elf(0x3e))).toEqual({ platform: "linux", arch: "x64" });
    expect(binaryTarget(elf(0xb7))).toEqual({ platform: "linux", arch: "arm64" });
    expect(binaryTarget(macho(0x0100000c))).toEqual({ platform: "darwin", arch: "arm64" });
    expect(binaryTarget(Buffer.from("module.exports = 1;".padEnd(64)))).toBeUndefined();
  });

  it("names the package, scoped or not", () => {
    expect(packageOf("node_modules/@img/sharp-linux-x64/lib/sharp.node")).toBe("@img/sharp-linux-x64");
    expect(packageOf("node_modules/a/node_modules/bcrypt/build/Release/bcrypt.node")).toBe("bcrypt");
  });

  it("flags a package only when none of its files fits this machine", async () => {
    const dir = tmpdir();
    const put = (rel: string, b: Buffer) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), b);
    };
    put("node_modules/multi/prebuilds/darwin-arm64/m.node", macho(0x0100000c));
    put("node_modules/multi/prebuilds/linux-x64/m.node", elf(0x3e));
    put("node_modules/macos-only/build/Release/x.node", macho(0x0100000c));
    const files = await findNative(dir);
    expect(files).toHaveLength(3);
    expect(unloadable(files, "linux", "x64")).toEqual(["macos-only (built for darwin arm64)"]);
    expect(unloadable(files, "darwin", "arm64")).toEqual([]);
  });
});
