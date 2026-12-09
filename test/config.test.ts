import { describe, expect, it } from "vitest";
import { engineOptionsFromEnv, sourceFromEnv } from "../src/config.ts";
import { generateKeyPair } from "../src/manifest.ts";

const key = generateKeyPair().publicKey;
const base = { HOTPROD_APP: "demo", HOTPROD_PUBLIC_KEYS: key };

describe("configuration from the environment", () => {
  it("reads the hot deploys switch in any case", () => {
    for (const v of ["off", "OFF", "False", " 0 "]) expect(engineOptionsFromEnv({ HOTPROD_HOT_DEPLOYS: v }).hotDeploys).toBe(false);
    expect(engineOptionsFromEnv({}).hotDeploys).toBeUndefined();
    expect(() => engineOptionsFromEnv({ HOTPROD_HOT_DEPLOYS: "disabled" })).toThrow();
  });

  it("runs the baked app only when HOTPROD_SOURCE is unset", () => {
    expect(sourceFromEnv({})).toBeNull();
  });

  it("requires an app name and at least one public key with a source", () => {
    expect(() => sourceFromEnv({ HOTPROD_SOURCE: "github:o/r", HOTPROD_PUBLIC_KEYS: key })).toThrow(/HOTPROD_APP/);
    expect(() => sourceFromEnv({ HOTPROD_SOURCE: "github:o/r", HOTPROD_APP: "demo" })).toThrow(/HOTPROD_PUBLIC_KEYS/);
    expect(() => sourceFromEnv({ ...base, HOTPROD_SOURCE: "github:o/r", HOTPROD_PUBLIC_KEYS: "not-a-key" })).toThrow();
  });

  it("accepts github:, https:// and local folders, and refuses plain http", () => {
    expect(sourceFromEnv({ ...base, HOTPROD_SOURCE: "github:o/r" })).not.toBeNull();
    expect(sourceFromEnv({ ...base, HOTPROD_SOURCE: "https://cdn.example/app/" })).not.toBeNull();
    expect(sourceFromEnv({ ...base, HOTPROD_SOURCE: "/srv/releases" })).not.toBeNull();
    expect(() => sourceFromEnv({ ...base, HOTPROD_SOURCE: "http://cdn.example/app/" })).toThrow(/https/);
  });

  it("reads engine options with defaults", () => {
    const o = engineOptionsFromEnv({ PORT: "4000", HOTPROD_WATCH_MS: "1000", HOTPROD_ROOT: "/var/hotprod" });
    expect(o).toMatchObject({ port: 4000, watchMs: 1000, releaseRoot: "/var/hotprod", bakedId: "baked", source: null });
    expect(() => engineOptionsFromEnv({ PORT: "abc" })).toThrow(/not a number/);
  });
});
