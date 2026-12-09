import os from "node:os";
import type { Logger } from "./engine.ts";

/**
 * Deploy events to a webhook, like the deployment events App Runner and ECS emit: a release went
 * live, failed and rolled back, was refused, or a server crashed. Sends JSON with a `text` field, so
 * a Slack (or Discord `/slack`) incoming-webhook URL works as is. Fire and forget: a slow or failing
 * webhook never delays a swap. The same event for the same release is sent at most once an hour,
 * so a source that stays down doesn't post every poll.
 */
export function webhookLogger(url: string, app: string, next: Logger, post: typeof fetch = fetch): Logger {
  const sent = new Map<string, number>();
  const host = os.hostname();
  return (level, msg, extra = {}) => {
    next(level, msg, extra);
    const release = typeof extra.release === "string" ? extra.release : undefined;
    const boot = msg === "release live" && extra.previous === undefined;
    if (level === "info" && (msg !== "release live" || boot) && msg !== "rolled back") return;
    const key = `${msg}\0${release ?? ""}`;
    const now = Date.now();
    if ((sent.get(key) ?? 0) > now - 3_600_000) return;
    sent.set(key, now);
    const icon = level === "error" ? "🔴" : level === "warn" ? "🟡" : "🟢";
    const body = {
      text: `${icon} ${app}${release ? ` ${release}` : ""}: ${msg} (${host})`,
      app,
      host,
      level,
      event: msg,
      ...extra,
    };
    void post(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => next("warn", "could not send event to HOTPROD_EVENTS_URL", {}));
  };
}
