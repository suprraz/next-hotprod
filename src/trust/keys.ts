import crypto from "node:crypto";
import { keyId, publicKeyObject } from "../manifest.ts";
import type { Trust } from "./types.ts";

/** Trust releases signed by any of these ed25519 public keys (base64 SPKI, from `keygen`). */
export function keyTrust(publicKeys: string[]): Trust {
  if (publicKeys.length === 0) throw new Error("no trusted public keys configured");
  const trusted = new Map(publicKeys.map((k) => [keyId(k), publicKeyObject(k)]));
  return {
    describe: `${publicKeys.length} ed25519 key${publicKeys.length === 1 ? "" : "s"}`,
    async check(envelope) {
      const bytes = Buffer.from(envelope.signed, "utf8");
      const ok = (envelope.signatures ?? []).some((s) => {
        const key = s && typeof s.keyid === "string" ? trusted.get(s.keyid) : undefined;
        if (!key || typeof s.sig !== "string") return false;
        try {
          return crypto.verify(null, bytes, key, Buffer.from(s.sig, "base64"));
        } catch {
          return false;
        }
      });
      if (!ok) throw new Error("no valid signature from a trusted key");
    },
  };
}
