import { describe, expect, it } from "vitest";
import { webhookLogger } from "../src/events.ts";

function setup() {
  const posts: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const post = (async (_url: string, init: RequestInit) => {
    posts.push(JSON.parse(String(init.body)));
    return new Response("ok");
  }) as typeof fetch;
  const log = webhookLogger("https://hooks.example/x", "demo", (_l, msg) => logs.push(msg), post);
  return { posts, logs, log };
}

describe("deploy events webhook", () => {
  it("sends swaps, rollbacks and errors with a Slack-ready text, and still logs everything", async () => {
    const { posts, logs, log } = setup();
    log("info", "release live", { release: "r1" }); // boot: not a deploy
    log("info", "release ready; waiting for its activation time", { release: "r2" });
    log("info", "release live", { release: "r2", previous: "r1" });
    log("error", "new release failed after going live; rolling back", { release: "r2", previous: "r1" });
    log("info", "rolled back", { release: "r1" });
    await new Promise((r) => setTimeout(r, 0));
    expect(logs).toHaveLength(5);
    expect(posts.map((p) => p.event)).toEqual(["release live", "new release failed after going live; rolling back", "rolled back"]);
    expect(posts[0].text).toMatch(/^🟢 demo r2: release live/);
    expect(posts[1].text).toMatch(/^🔴/);
  });

  it("sends a repeated event for the same release once, not every poll", async () => {
    const { posts, log } = setup();
    for (let i = 0; i < 5; i++) log("error", "release check failed; still serving the previous one", { release: "r1" });
    await new Promise((r) => setTimeout(r, 0));
    expect(posts).toHaveLength(1);
  });
});
