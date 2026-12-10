import fs from "node:fs";
import path from "node:path";
import { ID } from "./manifest.ts";

/**
 * What the server remembers across restarts, in `<root>/state.json`. Keep `root` on a persistent
 * disk: the high-water mark is what stops replays of old, validly signed releases.
 */
export interface SavedState {
  /** Highest signed version ever accepted. Anything lower is refused. */
  highest: number;
  /** Signed releases that failed to start or failed their watch window. Never retried. */
  bad: string[];
  /** Last release that passed its watch window: what runs after a restart if nothing newer works. */
  good?: string;
  /** Its signed version, when known. */
  goodVersion?: number;
}

export interface State {
  readonly highest: number;
  readonly good: string | undefined;
  readonly goodVersion: number | undefined;
  isBad(id: string): boolean;
  markBad(id: string): void;
  markGood(id: string, version?: number): void;
  /** Raise the high-water mark to `version` (no-op if lower). */
  accept(version: number): void;
}

const MAX_BAD = 50;

export function loadState(root: string, minVersion = 0): State {
  const file = path.join(root, "state.json");
  const s: SavedState = { highest: minVersion, bad: [] };
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<SavedState>;
    if (Number.isSafeInteger(saved.highest)) s.highest = Math.max(s.highest, saved.highest!);
    if (Array.isArray(saved.bad)) s.bad = saved.bad.filter((b) => typeof b === "string");
    if (typeof saved.good === "string" && ID.test(saved.good)) s.good = saved.good;
    if (Number.isSafeInteger(saved.goodVersion)) s.goodVersion = saved.goodVersion;
  } catch {
    // First run, or unreadable: start from minVersion.
  }
  const save = () => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(s));
    fs.renameSync(`${file}.tmp`, file);
  };
  return {
    get highest() {
      return s.highest;
    },
    get good() {
      return s.good;
    },
    get goodVersion() {
      return s.goodVersion;
    },
    isBad: (id) => s.bad.includes(id),
    markBad(id) {
      s.bad = [...s.bad.filter((b) => b !== id), id].slice(-MAX_BAD);
      save();
    },
    markGood(id, version) {
      if (s.good === id && (version === undefined || s.goodVersion === version)) return;
      if (s.good !== id) s.goodVersion = undefined;
      s.good = id;
      if (version !== undefined) s.goodVersion = version;
      save();
    },
    accept(version) {
      if (version <= s.highest) return;
      s.highest = version;
      save();
    },
  };
}
