import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { MemoryKV, makeCtx, makeEnv, signLine, stubFetch } from "./helpers";

const T0 = 1700000000000; // 2023-11-14 22:13:20 UTC = 2023-11-15 07:13:20 JST
const NEXT_JST_DAY = 1700060000000; // 2023-11-15 14:53:20 UTC = 2023-11-15 23:53:20 JST
const AFTER_MIDNIGHT = 1700064000000; // 2023-11-16 00:00:00 JST

function textEvent(over: Record<string, unknown> = {}, text = "こんにちは", id = "01A") {
  return {
    type: "message",
    webhookEventId: id,
    timestamp: T0,
    source: { type: "user", userId: "U1" },
    deliveryContext: { isRedelivery: false },
    message: { id: "m1", type: "text", text },
    ...over,
  };
}

function payload(events: unknown[]) {
  return JSON.stringify({ destination: "Ubot", events });
}

async function send(body: string, kv: MemoryKV, headers?: Record<string, string>) {
  const env = makeEnv(kv);
  const { ctx, flush } = makeCtx();
  const h = headers ?? { "x-line-signature": await signLine(body), "Content-Type": "application/json" };
  const res = await worker.fetch(
    new Request("https://bridge.example/line/webhook", { method: "POST", body, headers: h }),
    env,
    ctx,
  );
  await flush();
  return res;
}

let calls: ReturnType<typeof stubFetch>;
let slackTs = 0;
let profileStatus = 200;
beforeEach(() => {
  slackTs = 0;
  profileStatus = 200;
  calls = stubFetch((c) => {
    if (c.url.startsWith("https://api.line.me/v2/bot/profile/")) {
      if (profileStatus !== 200) return new Response("{}", { status: profileStatus });
      return { displayName: "太郎", pictureUrl: "https://img.example/taro.png" };
    }
    if (c.url.includes("chat.postMessage")) {
      slackTs += 1;
      return { ok: true, ts: `1700000000.00000${slackTs}` };
    }
    return {};
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const slackPosts = () => calls.filter((c) => c.url.includes("chat.postMessage"));
const slackBody = (i: number) => JSON.parse(slackPosts()[i].body as string) as Record<string, unknown>;

describe("signature verification", () => {
  it("rejects an invalid signature with 401 and does nothing", async () => {
    const body = payload([textEvent()]);
    const res = await send(body, new MemoryKV(), { "x-line-signature": "bad" });
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects a missing signature with 401", async () => {
    const res = await send(payload([textEvent()]), new MemoryKV(), {});
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects a body that was signed with another secret", async () => {
    const body = payload([textEvent()]);
    const res = await send(body, new MemoryKV(), { "x-line-signature": await signLine(body, "other") });
    expect(res.status).toBe(401);
  });

  it("returns 200 for empty events (console verification)", async () => {
    const res = await send(payload([]), new MemoryKV());
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
  });

  it("returns 400 for a signed but malformed body", async () => {
    const body = "not json";
    const res = await send(body, new MemoryKV());
    expect(res.status).toBe(400);
  });
});

describe("LINE -> Slack", () => {
  it("posts a text message with name, icon and escaped text", async () => {
    const kv = new MemoryKV();
    const res = await send(payload([textEvent({}, "a & b <c>")]), kv);
    expect(res.status).toBe(200);

    const profile = calls.find((c) => c.url.includes("/profile/"))!;
    expect(profile.url).toBe("https://api.line.me/v2/bot/profile/U1");
    expect(profile.headers.authorization).toBe("Bearer line-access-token");

    expect(slackPosts()).toHaveLength(1);
    const post = slackPosts()[0];
    expect(post.url).toBe("https://slack.com/api/chat.postMessage");
    expect(post.headers.authorization).toBe("Bearer xoxb-test");
    expect(slackBody(0)).toEqual({
      channel: "C0TESTLINE",
      text: "a &amp; b &lt;c&gt;",
      username: "太郎（LINE）",
      icon_url: "https://img.example/taro.png",
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(kv.store.has("line-seen:01A")).toBe(true);
    expect(kv.puts.find((p) => p.key === "line-seen:01A")?.opts).toEqual({ expirationTtl: 86400 });
  });

  it("never calls a LINE send API", async () => {
    await send(payload([textEvent(), textEvent({ type: "follow", message: undefined }, "", "01B")]), new MemoryKV());
    const lineCalls = calls.filter((c) => c.url.includes("api.line.me"));
    expect(lineCalls.length).toBeGreaterThan(0);
    for (const c of lineCalls) {
      expect(c.url).toContain("/profile/");
      expect(c.init?.method ?? "GET").toBe("GET");
    }
  });

  it("formats sticker, image and file messages", async () => {
    const events = [
      textEvent({ message: { type: "sticker", id: "1" } }, "", "e1"),
      textEvent({ message: { type: "image", id: "2" } }, "", "e2"),
      textEvent({ message: { type: "file", id: "3", fileName: "a.pdf" } }, "", "e3"),
      textEvent({ message: { type: "location", id: "4", title: "T", address: "A", latitude: 1, longitude: 2 } }, "", "e4"),
      textEvent({ message: { type: "weird", id: "5" } }, "", "e5"),
    ];
    await send(payload(events), new MemoryKV());
    expect(slackPosts().map((_, i) => slackBody(i).text)).toEqual([
      "（スタンプ）",
      "（画像が届きました）",
      "（ファイルが届きました: a.pdf）",
      "（位置情報が届きました）\nT\nA\nhttps://www.google.com/maps?q=1,2",
      "（weirdが届きました）",
    ]);
  });

  it("posts follow and unfollow notices", async () => {
    const kv = new MemoryKV();
    await send(
      payload([
        textEvent({ type: "follow", message: undefined }, "", "f1"),
        textEvent({ type: "unfollow", message: undefined }, "", "f2"),
      ]),
      kv,
    );
    expect(slackBody(0).text).toBe("太郎 さんが友だち追加しました");
    expect(slackBody(1).text).toBe("U1 がブロックしました");
    // The unfollow does not fetch a profile of its own (user is blocked).
    expect(calls.filter((c) => c.url.includes("/profile/"))).toHaveLength(1);
  });

  it("ignores other event types", async () => {
    await send(payload([textEvent({ type: "postback" }), textEvent({ type: "join" }, "", "x2")]), new MemoryKV());
    expect(calls).toHaveLength(0);
  });

  it("ignores sources without a usable ID", async () => {
    const events = [
      textEvent({ source: { type: "user" } }, "hi", "g1"),
      textEvent({ source: { type: "group", userId: "U1" } }, "hi", "g2"),
      textEvent({ source: { type: "other" } }, "hi", "g3"),
    ];
    const kv = new MemoryKV();
    const res = await send(payload(events), kv);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(kv.store.size).toBe(0);
    expect(console.log).toHaveBeenCalled();
  });
});

describe("dedupe", () => {
  it("handles an event only once by webhookEventId", async () => {
    const kv = new MemoryKV();
    await send(payload([textEvent({}, "x", "dup")]), kv);
    const redelivery = textEvent({ deliveryContext: { isRedelivery: true } }, "x", "dup");
    await send(payload([redelivery]), kv);
    expect(slackPosts()).toHaveLength(1);
  });

  it("handles a redelivery that was never seen", async () => {
    const redelivery = textEvent({ deliveryContext: { isRedelivery: true } }, "x", "fresh");
    await send(payload([redelivery]), new MemoryKV());
    expect(slackPosts()).toHaveLength(1);
  });
});

describe("profile", () => {
  it("caches the profile in KV for one day", async () => {
    const kv = new MemoryKV();
    await send(payload([textEvent({}, "a", "p1")]), kv);
    await send(payload([textEvent({}, "b", "p2")]), kv);
    expect(calls.filter((c) => c.url.includes("/profile/"))).toHaveLength(1);
    expect(kv.puts.find((p) => p.key === "line-profile:U1")?.opts).toEqual({ expirationTtl: 86400 });
  });

  it("falls back to the user ID when the profile fetch fails", async () => {
    profileStatus = 500;
    const kv = new MemoryKV();
    await send(payload([textEvent()]), kv);
    expect(slackBody(0).username).toBe("U1（LINE）");
    expect(slackBody(0)).not.toHaveProperty("icon_url");
    expect(kv.store.has("line-profile:U1")).toBe(false);
  });

  it("falls back to the user ID when fetch throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        if (String(input).includes("api.line.me")) throw new Error("network");
        return new Response(JSON.stringify({ ok: true, ts: "1.1" }));
      }),
    );
    await send(payload([textEvent()]), new MemoryKV());
    expect(console.error).toHaveBeenCalled();
  });
});

describe("threading", () => {
  it("posts the first message at top level and stores its ts", async () => {
    const kv = new MemoryKV();
    await send(payload([textEvent()]), kv);
    expect(slackBody(0)).not.toHaveProperty("thread_ts");
    expect(kv.store.get("line-thread:U1:2023-11-15")).toBe("1700000000.000001");
    expect(kv.puts.find((p) => p.key === "line-thread:U1:2023-11-15")?.opts).toEqual({ expirationTtl: 172800 });
  });

  it("replies in the stored thread for the same sender and JST day", async () => {
    const kv = new MemoryKV();
    await send(payload([textEvent({}, "one", "t1")]), kv);
    await send(payload([textEvent({ timestamp: NEXT_JST_DAY }, "two", "t2")]), kv);
    expect(slackPosts()).toHaveLength(2);
    expect(slackBody(1).thread_ts).toBe("1700000000.000001");
    // Replies keep the sender name/icon too.
    expect(slackBody(1).username).toBe("太郎（LINE）");
  });

  it("starts a new thread after JST midnight", async () => {
    const kv = new MemoryKV();
    await send(payload([textEvent({}, "one", "t1")]), kv);
    await send(payload([textEvent({ timestamp: AFTER_MIDNIGHT }, "two", "t2")]), kv);
    expect(slackBody(1)).not.toHaveProperty("thread_ts");
    expect(kv.store.get("line-thread:U1:2023-11-16")).toBe("1700000000.000002");
  });

  it("keeps separate threads per sender", async () => {
    const kv = new MemoryKV();
    await send(payload([textEvent({}, "one", "t1")]), kv);
    await send(payload([textEvent({ source: { type: "user", userId: "U2" } }, "two", "t2")]), kv);
    expect(slackBody(1)).not.toHaveProperty("thread_ts");
    expect(kv.store.has("line-thread:U2:2023-11-15")).toBe(true);
  });

  it("does not store a thread ts when Slack rejects the post", async () => {
    calls = stubFetch((c) => (c.url.includes("chat.postMessage") ? { ok: false, error: "channel_not_found" } : { displayName: "太郎" }));
    const kv = new MemoryKV();
    await send(payload([textEvent()]), kv);
    expect([...kv.store.keys()].some((k) => k.startsWith("line-thread:"))).toBe(false);
  });
});
