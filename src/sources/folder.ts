import fs from "node:fs";
import path from "node:path";
import { verifiedOffer } from "./install.ts";
import type { Source, TrustOptions } from "./types.ts";

/**
 * A local folder with `release.json` and `<id>.tgz`: a mounted volume, or tests. Same rules as the
 * network sources: the release must be signed.
 */
export function folderSource(dir: string, opts: TrustOptions): Source {
  let lastText: string | undefined;
  return {
    async poll() {
      let text: string;
      try {
        text = await fs.promises.readFile(path.join(dir, "release.json"), "utf8");
      } catch {
        lastText = undefined; // offer it again if it comes back
        return undefined;
      }
      if (text === lastText) return undefined;
      lastText = text;
      return verifiedOffer(text, opts, async (name) => {
        // Opened before returning, so a missing file is an error here, not a stream error later.
        const fh = await fs.promises.open(path.join(dir, name));
        return fh.createReadStream();
      });
    },
    reset() {
      lastText = undefined;
    },
  };
}
