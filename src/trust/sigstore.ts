import type { Envelope } from "../manifest.ts";
import type { Trust } from "./types.ts";

/**
 * Keyless signing with Sigstore: CI signs with a short-lived certificate tied to its identity
 * (for GitHub Actions: the workflow file, repository and ref), so there is no signing key to
 * steal or rotate. The server trusts an identity instead of a key.
 *
 * Needs the optional `sigstore` package (`npm i sigstore`). Verification uses Sigstore's public
 * trust root, fetched and cached through TUF (`tuf-repo-cdn.sigstore.dev`).
 *
 * Note: signing records the identity (repository and workflow names) in Sigstore's public logs.
 */

export const GITHUB_ACTIONS_ISSUER = "https://token.actions.githubusercontent.com";

export interface SigstoreTrustOptions {
  /**
   * The exact certificate identity to trust. For GitHub Actions, the workflow:
   * `https://github.com/<owner>/<repo>/.github/workflows/<file>.yml@refs/heads/<branch>`.
   * Other CI systems and cloud service accounts sign as an email address; give that, with `issuer`.
   */
  identity: string;
  /** OIDC issuer of the identity. Default: GitHub Actions. */
  issuer?: string;
  /** Where to cache Sigstore's trust root. Default: sigstore's own cache folder. */
  tufCachePath?: string;
  /** A mirror of Sigstore's TUF repository. Default: Sigstore's public one. */
  tufMirrorURL?: string;
  /** Test hook: the verifier `createVerifier` would return. */
  verifier?: BundleVerifier;
}

/** The part of sigstore's BundleVerifier we use. */
export interface BundleVerifier {
  verify(bundle: unknown, data: Buffer): unknown;
}

/** How long a fetched trust root is used before it is refreshed. */
const REFRESH_MS = 24 * 3_600_000;

export interface SigstoreTrust extends Trust {
  /** Verify a message-signature bundle over arbitrary bytes against this identity. */
  verifyBytes(bundle: unknown, bytes: Buffer): Promise<void>;
}

export function sigstoreTrust(o: SigstoreTrustOptions): SigstoreTrust {
  const isEmail = /^[^\s@/]+@[^\s@/]+$/.test(o.identity);
  if (!isEmail && !/^https:\/\/\S+$/.test(o.identity)) throw new Error(`sigstore identity must be an https URI or an email address: ${o.identity}`);
  const issuer = o.issuer ?? GITHUB_ACTIONS_ISSUER;
  let cached: { verifier: BundleVerifier; at: number } | undefined;

  async function verifier(): Promise<BundleVerifier> {
    if (o.verifier) return o.verifier;
    if (cached && Date.now() - cached.at < REFRESH_MS) return cached.verifier;
    const sigstore = await loadSigstore();
    let v: BundleVerifier;
    try {
      v = await sigstore.createVerifier({
        ...(isEmail ? { certificateIdentityEmail: o.identity } : { certificateIdentityURI: o.identity }),
        certificateIssuer: issuer,
        tufCachePath: o.tufCachePath,
        tufMirrorURL: o.tufMirrorURL,
      });
    } catch (e) {
      // Couldn't fetch Sigstore's trust root: says nothing about the release, so try it again later.
      throw Object.assign(new Error(`could not load Sigstore's trust root: ${e instanceof Error ? e.message : String(e)}`), { retryable: true });
    }
    cached = { verifier: v, at: Date.now() };
    return v;
  }

  async function verifyBytes(bundle: unknown, bytes: Buffer) {
    if (!bundle || typeof bundle !== "object") throw new Error("release has no sigstore signature");
    // Only a message signature is over our exact bytes; a DSSE attestation signs something else.
    if (!(bundle as { messageSignature?: unknown }).messageSignature) throw new Error("sigstore bundle is not a message signature");
    const v = await verifier();
    try {
      v.verify(bundle, bytes);
    } catch (e) {
      throw new Error(`sigstore verification failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return {
    describe: `sigstore identity ${o.identity}`,
    verifyBytes,
    check: (envelope: Envelope) => verifyBytes(envelope.sigstore, Buffer.from(envelope.signed, "utf8")),
  };
}

/** Sign `bytes` keylessly (in CI with an OIDC identity, e.g. GitHub Actions with `id-token: write`). */
export async function sigstoreSign(bytes: Buffer): Promise<unknown> {
  return (await loadSigstore()).sign(bytes);
}

interface SigstoreModule {
  createVerifier(o: Record<string, unknown>): Promise<BundleVerifier>;
  sign(payload: Buffer): Promise<unknown>;
}

async function loadSigstore(): Promise<SigstoreModule> {
  // A variable specifier, so bundlers leave this optional dependency out unless it is installed.
  const name = "sigstore";
  try {
    return (await import(name)) as SigstoreModule;
  } catch {
    throw new Error("keyless signing needs the optional 'sigstore' package: npm i sigstore");
  }
}
