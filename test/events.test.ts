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
    log("info", "release live", { release: "r1", boot: true }); // boot: not a deploy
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
    for (let i = 0; i < 5; i++) {
      log("error", "release check failed; still serving the previous one", { release: "r1", failed: "r2", err: `port ${3001 + i} not ready after ${i}ms` });
    }
    log("error", "release check failed; still serving the previous one", { release: "r1", failed: "r3", err: "port 3001 not ready after 1ms" });
    await new Promise((r) => setTimeout(r, 0));
    expect(posts).toHaveLength(2);
  });

  it("sends every rollback, even to the same release within the hour", async () => {
    const { posts, log } = setup();
    log("info", "rolled back", { release: "r1" });
    log("info", "rolled back", { release: "r1" });
    await new Promise((r) => setTimeout(r, 0));
    expect(posts).toHaveLength(2);
  });

  it("cuts URLs at the query string and keeps its own fields", async () => {
    const { posts, log } = setup();
    log("error", "release check failed; still serving the previous one", {
      err: "GET https://b.s3.amazonaws.com/x/release.json?X-Amz-Signature=secret: HTTP 403",
      text: "overwritten?",
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.stringify(posts[0])).not.toContain("secret");
    expect(posts[0].text).toMatch(/^🔴 demo: release check failed/);
  });

  it("drops user:password from URLs and colours a rollback amber", async () => {
    const { posts, log } = setup();
    log("error", "release check failed; still serving the previous one", { err: "GET https://deploy:s3cr3t@releases.example.com/app/release.json: HTTP 500" });
    log("info", "rolled back", { release: "r1" });
    log("warn", "refusing release older than one already accepted", { release: "r0" });
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.stringify(posts)).not.toContain("s3cr3t");
    expect(posts[1].text).toMatch(/^🟡/);
    expect(posts).toHaveLength(3);
  });

  it("warns when the webhook answers with an error status", async () => {
    const logs: string[] = [];
    const post = (async () => new Response("no", { status: 404 })) as typeof fetch;
    const log = webhookLogger("https://hooks.example/x", "demo", (_l, msg) => logs.push(msg), post);
    log("info", "rolled back", { release: "r1" });
    await new Promise((r) => setTimeout(r, 10));
    expect(logs).toContain("could not send event to HOTPROD_EVENTS_URL");
  });
});
