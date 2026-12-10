import fs from "node:fs";
import path from "node:path";

/**
 * Native add-ons: packages that ship compiled `.node` files (sharp, bcrypt, better-sqlite3...).
 * They are the part of a release that can't move between machines: one compiled for macOS arm64
 * won't load on Linux x64. Each file's header says what it was compiled for, so a server can refuse
 * a release it could never run before starting it, instead of starting it and rolling back.
 */

export interface NativeFile {
  /** Path inside the release, e.g. node_modules/@img/sharp-linux-x64/lib/sharp.node */
  file: string;
  /** npm package that ships it, e.g. @img/sharp-linux-x64 */
  pkg: string;
  /** Node.js names: linux, darwin, win32; x64, arm64, ia32, arm. "any" for a universal binary. */
  platform: string;
  arch: string;
}

const ELF_ARCH: Record<number, string> = { 0x03: "ia32", 0x28: "arm", 0x3e: "x64", 0xb7: "arm64" };
const MACHO_ARCH: Record<number, string> = { 0x01000007: "x64", 0x0100000c: "arm64" };
const PE_ARCH: Record<number, string> = { 0x14c: "ia32", 0x8664: "x64", 0xaa64: "arm64" };

/** What a compiled file was built for, from its first bytes; undefined if it isn't a known binary. */
export function binaryTarget(head: Buffer): { platform: string; arch: string } | undefined {
  if (head.length < 64) return undefined;
  if (head.readUInt32BE(0) === 0x7f454c46) {
    const le = head[5] === 1;
    const machine = le ? head.readUInt16LE(18) : head.readUInt16BE(18);
    return { platform: head[7] === 9 ? "freebsd" : "linux", arch: ELF_ARCH[machine] ?? `elf-${machine}` };
  }
  const m = head.readUInt32LE(0);
  if (m === 0xfeedfacf || m === 0xfeedface) {
    const cpu = head.readUInt32LE(4);
    return { platform: "darwin", arch: MACHO_ARCH[cpu] ?? `macho-${cpu}` };
  }
  if (head.readUInt32BE(0) === 0xcafebabe) return { platform: "darwin", arch: "any" };
  if (head.readUInt16LE(0) === 0x5a4d) {
    const pe = head.readUInt32LE(0x3c);
    if (pe + 6 > head.length) return { platform: "win32", arch: "unknown" };
    return { platform: "win32", arch: PE_ARCH[head.readUInt16LE(pe + 4)] ?? "unknown" };
  }
  return undefined;
}

/** The npm package a path inside node_modules belongs to. */
export function packageOf(file: string): string {
  const parts = file.split(/[\\/]/);
  const i = parts.lastIndexOf("node_modules");
  if (i < 0 || i + 1 >= parts.length) return "(app)";
  return parts[i + 1].startsWith("@") ? `${parts[i + 1]}/${parts[i + 2]}` : parts[i + 1];
}

/** Every native add-on file in an unpacked release folder. */
export async function findNative(dir: string): Promise<NativeFile[]> {
  const out: NativeFile[] = [];
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir, { recursive: true });
  } catch {
    return out;
  }
  for (const rel of entries) {
    if (!rel.endsWith(".node")) continue;
    const full = path.join(dir, rel);
    let head: Buffer;
    try {
      const fh = await fs.promises.open(full, "r");
      try {
        head = Buffer.alloc(4096);
        const { bytesRead } = await fh.read(head, 0, head.length, 0);
        head = head.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    } catch {
      continue; // a folder named *.node, or unreadable
    }
    const t = binaryTarget(head);
    if (t) out.push({ file: rel, pkg: packageOf(rel), ...t });
  }
  return out;
}

const fits = (f: NativeFile, platform: string, arch: string) => f.platform === platform && (f.arch === arch || f.arch === "any");

/**
 * Packages with native add-ons, none of whose files can load here. Packages that ship prebuilt
 * files for many platforms are fine as long as one of them fits.
 */
export function unloadable(files: NativeFile[], platform: string = process.platform, arch: string = process.arch): string[] {
  const byPkg = new Map<string, NativeFile[]>();
  for (const f of files) byPkg.set(f.pkg, [...(byPkg.get(f.pkg) ?? []), f]);
  const bad: string[] = [];
  for (const [pkg, fs_] of byPkg) {
    if (!fs_.some((f) => fits(f, platform, arch))) {
      const built = [...new Set(fs_.map((f) => `${f.platform} ${f.arch}`))].join(", ");
      bad.push(`${pkg} (built for ${built})`);
    }
  }
  return bad;
}

/** Package names, for "this release adds native add-ons" messages. */
export const nativePackages = (files: NativeFile[]) => [...new Set(files.map((f) => f.pkg))].sort();
