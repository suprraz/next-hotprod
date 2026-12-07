import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadState } from "../src/state.ts";
import { tmpdir } from "./helpers.ts";

describe("saved state", () => {
  it("persists the high-water mark, bad releases and the last good one", () => {
    const root = tmpdir();
    const a = loadState(root);
    a.accept(5);
    a.accept(3); // never goes down
    a.markBad("r6");
    a.markGood("r5");
    const b = loadState(root);
    expect(b.highest).toBe(5);
    expect(b.isBad("r6")).toBe(true);
    expect(b.good).toBe("r5");
  });

  it("starts from minVersion, and never below it", () => {
    const root = tmpdir();
    loadState(root).accept(2);
    expect(loadState(root, 10).highest).toBe(10);
  });

  it("ignores a corrupt or hostile state file", () => {
    const root = tmpdir();
    fs.writeFileSync(path.join(root, "state.json"), JSON.stringify({ highest: "9", bad: [1, "x"], good: "../etc" }));
    const s = loadState(root);
    expect(s.highest).toBe(0);
    expect(s.isBad("x")).toBe(true);
    expect(s.good).toBeUndefined();
  });
});
