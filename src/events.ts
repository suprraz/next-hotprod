import os from "node:os";
import type { Logger } from "./engine.ts";

/**
 * Deploy events to a webhook, like the deployment events App Runner and ECS emit. Sends JSON with
 * a `text` field, so a Slack (or Discord `/slack`) incoming-webhook URL works as is. Fire and
 * forget: a slow or failing webhook never delays a swap.
 *
 * Swaps and rollbacks are always sent. Errors that repeat (a source that stays down) are sent once
 * an hour per distinct error. URLs in error text are cut at the query string, so a presigned or
 * tokenized source URL never reaches the webhook. Each server posts its own events, so a fleet of N
 * servers posts each swap N times.
 */
const ALWAYS = new Set(["release live", "rolled back", "new release failed after going live; rolling back"]);
const REPEATING = new Set([
  "server exited",
  "restart failed, falling back to baked code",
  "no server could start",
  "release check failed; still serving the previous one",
  "last good release failed to start",
  "refusing release older than one already accepted",
  "skipping release marked bad",
  "release can't be hot deployed: native add-ons built for another machine",
  "release adds native add-ons; they load here, but check that system libraries they need are in the image",
]);
const HOUR = 3_600_000;

/** Cut URLs at the query string and drop any user:password@ part. */
const redact = (v: unknown) =>
  typeof v === "string"
    ? v.replace(/(https?:\/\/)[^\s/@]+@/g, "$1***@").replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, "$1?…")
    : v;
/** Errors that differ only in numbers, ids or ports count as the same error. */
const shape = (v: unknown) => String(v ?? "").replace(/https?:\/\/\S+/g, "URL").replace(/[0-9a-f]{6,}|\d+/gi, "#").slice(0, 120);

export function webhookLogger(url: string, app: string, next: Logger, post: typeof fetch = fetch): Logger {
  const sent = new Map<string, number>();
  const host = os.hostname();
  return (level, msg, extra = {}) => {
    next(level, msg, extra);
    if (msg === "release live" && extra.boot) return; // an instance starting is not a deploy
    if (!ALWAYS.has(msg) && !REPEATING.has(msg)) return;
    const failed = typeof extra.failed === "string" ? extra.failed : undefined;
    const release = failed ?? (typeof extra.release === "string" ? extra.release : undefined);
    const err = redact(extra.err);
    if (REPEATING.has(msg)) {
      const now = Date.now();
      for (const [k, t] of sent) if (t <= now - HOUR) sent.delete(k);
      const key = `${msg}\0${release ?? ""}\0${String(extra.failed ?? "")}\0${shape(err)}`;
      if (sent.has(key)) return;
      sent.set(key, now);
    }
    const icon = level === "error" ? "🔴" : level === "warn" || msg === "rolled back" ? "🟡" : "🟢";
    const details = Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, redact(v)]));
    const body = {
      details,
      text: `${icon} ${app}${release ? ` ${release}` : ""}: ${msg}${err ? ` (${err})` : ""} [${host}]`,
      app,
      host,
      level,
      event: msg,
    };
    void post(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      })
      .catch((e) => next("warn", "could not send event to HOTPROD_EVENTS_URL", { err: String(e) }));
  };
}
