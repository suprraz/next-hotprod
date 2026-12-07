import { spawn } from "node:child_process";
import fs from "node:fs";
import { generateKeyPair, keyId } from "./manifest.ts";

export interface KeygenOptions {
  /** Write the signing key to this file (created with mode 0600; never overwritten). */
  out?: string;
  /** Store the signing key as the HOTPROD_SIGNING_KEY Actions secret with the `gh` CLI ("" = the current repo). */
  github?: string;
  /** Print the signing key to stdout instead (for scripts that capture it themselves). */
  print?: boolean;
}

/**
 * Make a signing key pair and put the private half in exactly one place: a 0600 file, a GitHub
 * Actions secret (piped to `gh`, never on disk), or stdout when asked. Returns the lines to show:
 * the public key and what to do next. The private key is never part of them.
 */
export async function keygen(o: KeygenOptions): Promise<string[]> {
  const places = [o.out !== undefined, o.github !== undefined, !!o.print].filter(Boolean).length;
  if (places !== 1) throw new Error("say where the signing key goes: --github [--repo owner/repo], --out <file> or --print");
  const k = generateKeyPair();
  const lines = [`# key id ${keyId(k.publicKey)}`, `HOTPROD_PUBLIC_KEYS=${k.publicKey}`];
  if (o.print) return [...lines, `HOTPROD_SIGNING_KEY=${k.privateKey}`];
  if (o.out !== undefined) {
    // "wx": fail instead of replacing a key that may already sign releases.
    fs.writeFileSync(o.out, `${k.privateKey}\n`, { mode: 0o600, flag: "wx" });
    return [...lines, `# signing key written to ${o.out} (mode 600). Store it as a CI secret named`, `# HOTPROD_SIGNING_KEY, then delete the file. Put HOTPROD_PUBLIC_KEYS on your servers.`];
  }
  const repo = o.github ? ["--repo", o.github] : [];
  await run("gh", ["secret", "set", "HOTPROD_SIGNING_KEY", ...repo], k.privateKey);
  return [...lines, `# signing key stored as the Actions secret HOTPROD_SIGNING_KEY${o.github ? ` on ${o.github}` : ""}; it was never written to disk.`, `# Put HOTPROD_PUBLIC_KEYS on your servers.`];
}

function run(cmd: string, args: string[], stdin: string) {
  return new Promise<void>((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "ignore", "inherit"] });
    p.on("error", (e) => reject(new Error(`${cmd}: ${e.message} (is the GitHub CLI installed and logged in?)`)));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")} exited with ${code}`))));
    p.stdin.end(stdin);
  });
}
