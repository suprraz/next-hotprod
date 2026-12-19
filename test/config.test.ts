import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { defaultRoot, engineOptionsFromEnv, sourceFromEnv } from "../src/config.ts";
import { tmpdir } from "./helpers.ts";
import { generateKeyPair } from "../src/manifest.ts";

const key = generateKeyPair().publicKey;
const base = { HOTPROD_APP: "demo", HOTPROD_PUBLIC_KEYS: key };

describe("configuration from the environment", () => {
  it("reads the hot deploys switch in any case", () => {
    for (const v of ["off", "OFF", "False", " 0 "]) expect(engineOptionsFromEnv({ HOTPROD_HOT_DEPLOYS: v }).hotDeploys).toBe(false);
    expect(engineOptionsFromEnv({}).hotDeploys).toBeUndefined();
    expect(engineOptionsFromEnv({ HOTPROD_COMMIT: " abc1234 " }).bakedCommit).toBe("abc1234");
    expect(engineOptionsFromEnv({}).bakedCommit).toBeUndefined();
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

  it("with hot deploys off, needs no keys or app name even with a source set", () => {
    const o = engineOptionsFromEnv({ HOTPROD_SOURCE: "github:o/r", HOTPROD_HOT_DEPLOYS: "off" });
    expect(o).toMatchObject({ hotDeploys: false, source: null });
  });

  it("with a source but nobody trusted to sign, runs the baked app instead of refusing to start", () => {
    expect(engineOptionsFromEnv({ HOTPROD_SOURCE: "github:o/r", HOTPROD_APP: "demo" })).toMatchObject({ source: null, hotDeploys: false });
    expect(engineOptionsFromEnv({ ...base, HOTPROD_SOURCE: "github:o/r" }).source).not.toBeNull();
  });

  it("puts releases in the home folder when it is writable, else in the temp folder", () => {
    const home = tmpdir();
    const tmp = tmpdir();
    expect(defaultRoot("demo", home, tmp)).toBe(path.join(home, ".next-hotprod", "demo"));
    expect(defaultRoot("demo", path.join(home, "missing", "deep"), tmp)).toBe(path.join(home, "missing", "deep", ".next-hotprod", "demo"));
    expect(defaultRoot("demo", "", tmp)).toBe(path.join(tmp, "next-hotprod", "demo"));
    const file = path.join(home, "not-a-folder");
    fs.writeFileSync(file, "");
    expect(defaultRoot("demo", file, tmp)).toBe(path.join(tmp, "next-hotprod", "demo"));
    if (process.getuid?.() !== 0) {
      const ro = tmpdir();
      fs.chmodSync(ro, 0o555);
      expect(defaultRoot("demo", ro, tmp)).toBe(path.join(tmp, "next-hotprod", "demo"));
    }
    // The shared temp folder: made private, and refused when anyone else could write to it.
    expect(fs.statSync(path.join(tmp, "next-hotprod")).mode & 0o777).toBe(0o700);
    const shared = tmpdir();
    fs.mkdirSync(path.join(shared, "next-hotprod"));
    fs.chmodSync(path.join(shared, "next-hotprod"), 0o777);
    expect(() => defaultRoot("demo", "", shared)).toThrow(/not a private folder/);
  });
});
