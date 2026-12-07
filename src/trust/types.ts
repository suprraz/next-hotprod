import type { Envelope } from "../manifest.ts";

/**
 * Who may sign releases. A Trust checks that an envelope carries a valid signature over exactly
 * `envelope.signed` from someone it trusts, and throws otherwise. It never looks inside `signed`;
 * the manifest checks come after it.
 */
export interface Trust {
  /** For logs and error messages, e.g. "2 ed25519 keys". */
  readonly describe: string;
  check(envelope: Envelope): Promise<void>;
}

/** Accepts a release that any of `trusts` accepts (e.g. while moving from a key to keyless). */
export function anyTrust(trusts: Trust[]): Trust {
  if (trusts.length === 0) throw new Error("no trust configured");
  if (trusts.length === 1) return trusts[0];
  return {
    describe: trusts.map((t) => t.describe).join(" or "),
    async check(envelope) {
      const errors: string[] = [];
      for (const t of trusts) {
        try {
          return await t.check(envelope);
        } catch (e) {
          errors.push(`${t.describe}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      throw new Error(`not signed by a trusted signer (${errors.join("; ")})`);
    },
  };
}
