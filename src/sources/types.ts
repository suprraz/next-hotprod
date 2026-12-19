import type { Readable } from "node:stream";
import type { Trust } from "../trust/types.ts";
import type { InstallOptions } from "./install.ts";

/**
 * A source answers one question: "what is the newest release?". Sources only ever pull; nothing
 * on the server accepts code. Write your own by implementing `Source` (see CONTRIBUTING.md).
 */
export interface Source {
  /**
   * The newest release, or `undefined` if nothing changed since the last call.
   *
   * Signed sources must verify the release (see `verifiedOffer`) before returning it, and must
   * answer `undefined`, never `null`, when they find nothing: otherwise whoever controls the
   * download location could send servers back to older code. `null` ("run the baked code") is only
   * for unsigned channels whose operator removes the pointer on purpose.
   */
  poll(): Promise<Offer | null | undefined>;
  /** Forget caches so the next poll offers the newest release again (after a failed download). */
  reset?(): void;
  /**
   * A name for a release that CI announced but hasn't published yet (as of the last poll), else
   * undefined. While one is pending the engine polls faster, for a few minutes at most.
   */
  pending?(): string | undefined;
}

/** A release a source offers. */
export interface Offer {
  id: string;
  /** Set only for signed releases; the engine refuses anything below its high-water mark. */
  version?: number;
  /** Signed time to start sending traffic to it (synchronized switch across servers). */
  activateAt?: string;
  /** false: don't route old pages to the previous release (security fixes). */
  skew?: boolean;
  /** Signed git commit the release was built from, if the publisher gave one. */
  commit?: string;
  /**
   * Download, verify and unpack into `<root>/<id>`; returns that folder. Reuses it if present.
   * With `opts.reuse`, files already in those folders are reused when their signed hash matches.
   */
  install(root: string, opts?: InstallOptions): Promise<string>;
}

/** HTTP access a source needs; injectable for tests. */
export interface Fetcher {
  /** Text of a small file, or `undefined` when the server says it is unchanged (304). */
  text(url: string, etag?: { value?: string }): Promise<string | undefined>;
  stream(url: string): Promise<Readable>;
}

/** What every signed source needs to verify releases. */
export interface TrustOptions {
  /** App name releases must be signed for. */
  app: string;
  /** Who may sign releases: `keyTrust(publicKeys)`, `sigstoreTrust({ identity })`, or `anyTrust([...])`. */
  trust: Trust;
}
