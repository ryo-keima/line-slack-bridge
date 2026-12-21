import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { channelBaseName, channelNameAttempt, slugify } from "../src/group";
import worker from "../src/index";
import { MemoryKV, makeCtx, makeEnv, signLine, stubFetch } from "./helpers";

const T0 = 1700000000000;

function ev(type: string, over: Record<string, unknown> = {}, id = "e1") {
  return {
    type,
    webhookEventId: id,
    timestamp: T0,
    source: { type: "group", groupId: "Cgroup0000000001", userId: "U1" },
    ...over,
  };
}
function msg(text: string, id = "e1", over: Record<string, unknown> = {}) {
  return ev("message", { message: { id: "m", type: "text", text }, ...over }, id);
}

async function send(events: unknown[], kv: MemoryKV) {
  const body = JSON.stringify({ destination: "Ubot", events });
  const { ctx, flush } = makeCtx();
  const res = await worker.fetch(
    new Request("https://bridge.example/line/webhook", {
      method: "POST",
      body,
      headers: { "x-line-signature": await signLine(body) },
    }),
    makeEnv(kv),
    ctx,
  );
  await flush();
  return res;
}

let calls: ReturnType<typeof stubFetch>;
let createResults: Array<{ ok: boolean; error?: string }>;
let memberStatus: number;
let profileStatus: number;
let summaryStatus: number;

beforeEach(() => {
  createResults = [];
  memberStatus = 200;
  profileStatus = 200;
  summaryStatus = 200;
  let created = 0;
  calls = stubFetch((c) => {
    const u = c.url;
    if (u.endsWith("/summary")) {
      return summaryStatus === 200 ? { groupId: "x", groupName: "株式会社テスト・商事 / 開発.team" } : new Response("{}", { status: summaryStatus });
    }
    if (/\/(group|room)\/[^/]+\/member\//.test(u)) {
      return memberStatus === 200 ? { displayName: "花子", pictureUrl: "https://img.example/hanako.png" } : new Response("{}", { status: memberStatus });
    }
    if (u.includes("/v2/bot/profile/")) {
      return profileStatus === 200 ? { displayName: "友だち太郎" } : new Response("{}", { status: profileStatus });
    }
    if (u.endsWith("conversations.create")) {
      const r = createResults.shift() ?? { ok: true };
      created += 1;
      return r.ok ? { ok: true, channel: { id: `CNEW${created}` } } : r;
    }
    if (u.endsWith("conversations.invite")) return { ok: true };
    if (u.endsWith("chat.postMessage")) return { ok: true, ts: "1.1" };
    return {};
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Lets real async work (crypto, mocked fetch) settle, then advances the fake setTimeout clock. */
async function tick(ms: number) {
  await new Promise((r) => setImmediate(r));
  await vi.advanceTimersByTimeAsync(ms);
}

const slackCalls = (method?: string) => calls.filter((c) => c.url.startsWith("https://slack.com/api/") && (!method || c.url.endsWith(method)));
const body = (c: { body?: string }) => JSON.parse(c.body as string) as Record<string, unknown>;
const posts = () => slackCalls("chat.postMessage").map(body);

describe("slugify / channel names", () => {
  it("slugs a Japanese name with symbols", () => {
    expect(slugify("株式会社テスト・商事 / 開発.team")).toBe("株式会社テスト-商事-開発-team");
  });
  it("lowercases, trims, collapses and strips dashes, keeps underscore", () => {
    expect(slugify("  --Hello   World__X!!  ")).toBe("hello-world__x");
  });
  it("normalizes full-width characters", () => {
    expect(slugify("ＡＢＣ　１２３")).toBe("abc-123");
  });
  it("falls back to the last 8 chars of the groupId when empty", () => {
    expect(slugify("！！！")).toBe("");
    expect(channelBaseName({ kind: "group", id: "CabcdefGHIJKLMNOP" }, "！！！")).toBe("line-ijklmnop");
    expect(channelBaseName({ kind: "group", id: "CabcdefGHIJKLMNOP" })).toBe("line-ijklmnop");
  });
  it("caps the total length at 80 and avoids a trailing dash", () => {
    const name = channelBaseName({ kind: "group", id: "C1" }, `${"あ".repeat(74)}-${"い".repeat(10)}`);
    expect(Array.from(name).length).toBeLessThanOrEqual(80);
    expect(name.endsWith("-")).toBe(false);
    expect(Array.from(channelNameAttempt("a".repeat(80), 9))).toHaveLength(80);
    expect(channelNameAttempt("line-x", 1)).toBe("line-x");
    expect(channelNameAttempt("line-x", 3)).toBe("line-x-3");
  });
  it("uses line-room-<last8> for rooms", () => {
    expect(channelBaseName({ kind: "room", id: "RABCDEFGH12345678" }, "ignored")).toBe("line-room-12345678");
  });
});

describe("group messages", () => {
  it("creates a private channel, invites the owner, stores the mapping, posts connect message then the message", async () => {
    const kv = new MemoryKV();
    await send([msg("こんにちは")], kv);

    const create = slackCalls("conversations.create");
    expect(create).toHaveLength(1);
    expect(create[0].headers.authorization).toBe("Bearer xoxb-test");
    expect(body(create[0])).toEqual({ name: "line-株式会社テスト-商事-開発-team", is_private: true });
    expect(calls.find((c) => c.url.endsWith("/group/Cgroup0000000001/summary"))?.headers.authorization).toBe("Bearer line-access-token");

    expect(body(slackCalls("conversations.invite")[0])).toEqual({ channel: "CNEW1", users: "U0OWNER" });
    expect(kv.store.get("line-group-channel:Cgroup0000000001")).toBe("CNEW1");
    expect(kv.puts.find((p) => p.key === "line-group-channel:Cgroup0000000001")?.opts).toBeUndefined();
    expect(kv.puts.find((p) => p.key === "line-group-creating:Cgroup0000000001")?.opts).toEqual({ expirationTtl: 60 });

    const p = posts();
    expect(p).toHaveLength(2);
    expect(p[0]).toEqual({
      channel: "CNEW1",
      text: "LINEグループ「株式会社テスト・商事 / 開発.team」をつなぎました（groupId: Cgroup0000000001）",
    });
    expect(p[1]).toEqual({
      channel: "CNEW1",
      text: "こんにちは",
      username: "花子（LINE）",
      icon_url: "https://img.example/hanako.png",
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(p[1]).not.toHaveProperty("thread_ts");
    // Creation lock is released; no LINE send API is ever called.
    expect(kv.store.has("line-group-creating:Cgroup0000000001")).toBe(false);
    for (const c of calls.filter((c) => c.url.includes("api.line.me"))) expect(c.init?.method ?? "GET").toBe("GET");
  });

  it("reuses the stored mapping without creating again, and never threads", async () => {
    const kv = new MemoryKV();
    await send([msg("one", "a1")], kv);
    await send([msg("two", "a2")], kv);
    expect(slackCalls("conversations.create")).toHaveLength(1);
    expect(slackCalls("conversations.invite")).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith("/summary"))).toHaveLength(1);
    const p = posts();
    expect(p).toHaveLength(3);
    expect(p[2].channel).toBe("CNEW1");
    expect(p[2].text).toBe("two");
    expect(p[2]).not.toHaveProperty("thread_ts");
    expect([...kv.store.keys()].some((k) => k.startsWith("line-thread:"))).toBe(false);
  });

  it("retries with -2, -3 on name_taken", async () => {
    createResults = [
      { ok: false, error: "name_taken" },
      { ok: false, error: "name_taken" },
      { ok: true },
    ];
    await send([msg("x")], new MemoryKV());
    expect(slackCalls("conversations.create").map((c) => body(c).name)).toEqual([
      "line-株式会社テスト-商事-開発-team",
      "line-株式会社テスト-商事-開発-team-2",
      "line-株式会社テスト-商事-開発-team-3",
    ]);
  });

  it("gives up after -9 and falls back to the inbox", async () => {
    createResults = Array.from({ length: 12 }, () => ({ ok: false, error: "name_taken" }));
    await send([msg("x")], new MemoryKV());
    expect(slackCalls("conversations.create")).toHaveLength(9);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].channel).toBe("C0TESTLINE");
  });

  it("falls back to the inbox with a prefix when creation fails, and logs", async () => {
    createResults = [{ ok: false, error: "missing_scope" }];
    const kv = new MemoryKV();
    await send([msg("hello")], kv);
    expect(slackCalls("conversations.create")).toHaveLength(1);
    expect(slackCalls("conversations.invite")).toHaveLength(0);
    const p = posts();
    expect(p).toHaveLength(1);
    expect(p[0].channel).toBe("C0TESTLINE");
    expect(p[0].text).toBe("【グループ「株式会社テスト・商事 / 開発.team」】hello");
    expect(p[0].username).toBe("花子（LINE）");
    expect(p[0]).not.toHaveProperty("thread_ts");
    expect(kv.store.has("line-group-channel:Cgroup0000000001")).toBe(false);
    expect(kv.store.has("line-group-creating:Cgroup0000000001")).toBe(false);
    expect(console.error).toHaveBeenCalledWith("slack conversations.create failed", "missing_scope", expect.any(String));
  });

  it("uses a groupId-based name when the summary fetch fails", async () => {
    summaryStatus = 404;
    await send([msg("x")], new MemoryKV());
    expect(body(slackCalls("conversations.create")[0]).name).toBe("line-00000001");
  });

  it("ignores already_in_channel on invite and still stores the mapping", async () => {
    const orig = calls;
    void orig;
    const kv = new MemoryKV();
    calls = stubFetch((c) => {
      if (c.url.endsWith("/summary")) return { groupName: "A" };
      if (c.url.endsWith("conversations.create")) return { ok: true, channel: { id: "CX" } };
      if (c.url.endsWith("conversations.invite")) return { ok: false, error: "already_in_channel" };
      if (c.url.includes("/member/")) return { displayName: "花子" };
      return { ok: true, ts: "1.1" };
    });
    await send([msg("x")], kv);
    expect(kv.store.get("line-group-channel:Cgroup0000000001")).toBe("CX");
    expect(console.error).not.toHaveBeenCalledWith("slack conversations.invite failed", expect.anything());
  });

  it("waits for another creator holding the lock and uses its mapping", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const kv = new MemoryKV();
    kv.store.set("line-group-creating:Cgroup0000000001", "1");
    const done = send([msg("x")], kv);
    await tick(1000);
    kv.store.set("line-group-channel:Cgroup0000000001", "CWINNER");
    await tick(1000);
    await done;
    expect(slackCalls("conversations.create")).toHaveLength(0);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].channel).toBe("CWINNER");
  });

  it("falls back to the inbox with a note when the lock never clears", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const kv = new MemoryKV();
    kv.store.set("line-group-creating:Cgroup0000000001", "1");
    let finished = false;
    const done = send([msg("x")], kv).then(() => {
      finished = true;
    });
    for (let i = 0; i < 50 && !finished; i++) await tick(1000);
    await done;
    expect(slackCalls("conversations.create")).toHaveLength(0);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].channel).toBe("C0TESTLINE");
    expect(String(posts()[0].text)).toContain("チャンネル作成中");
    expect(kv.store.has("line-group-creating:Cgroup0000000001")).toBe(true); // not ours to delete
  });

  it("dedupes group events by webhookEventId", async () => {
    const kv = new MemoryKV();
    await send([msg("x", "dup")], kv);
    await send([msg("x", "dup")], kv);
    expect(posts()).toHaveLength(2); // connect message + one message
  });
});

describe("group member profile", () => {
  async function seedMapping(kv: MemoryKV) {
    kv.store.set("line-group-channel:Cgroup0000000001", "CGRP");
  }

  it("uses the group member API and caches it for one day", async () => {
    const kv = new MemoryKV();
    await seedMapping(kv);
    await send([msg("a", "p1")], kv);
    await send([msg("b", "p2")], kv);
    const member = calls.filter((c) => c.url.includes("/group/Cgroup0000000001/member/U1"));
    expect(member).toHaveLength(1);
    expect(kv.puts.find((p) => p.key === "line-gprofile:Cgroup0000000001:U1")?.opts).toEqual({ expirationTtl: 86400 });
    expect(posts()[1].username).toBe("花子（LINE）");
  });

  it("falls back to /profile when the member API fails", async () => {
    memberStatus = 403;
    const kv = new MemoryKV();
    await seedMapping(kv);
    await send([msg("a")], kv);
    expect(calls.some((c) => c.url === "https://api.line.me/v2/bot/profile/U1")).toBe(true);
    expect(posts()[0].username).toBe("友だち太郎（LINE）");
  });

  it("falls back to the userId when both fail", async () => {
    memberStatus = 403;
    profileStatus = 404;
    const kv = new MemoryKV();
    await seedMapping(kv);
    await send([msg("a")], kv);
    expect(posts()[0].username).toBe("U1（LINE）");
    expect(posts()[0]).not.toHaveProperty("icon_url");
  });

  it("names a missing userId as an unknown member without any profile call", async () => {
    const kv = new MemoryKV();
    await seedMapping(kv);
    await send([msg("a", "e1", { source: { type: "group", groupId: "Cgroup0000000001" } })], kv);
    expect(posts()[0].username).toBe("（不明なメンバー）（LINE）");
    expect(calls.filter((c) => c.url.includes("api.line.me"))).toHaveLength(0);
  });
});

describe("group events", () => {
  it("join creates the channel and posts the connect message once", async () => {
    const kv = new MemoryKV();
    await send([ev("join", { source: { type: "group", groupId: "Cgroup0000000001" } })], kv);
    expect(slackCalls("conversations.create")).toHaveLength(1);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].channel).toBe("CNEW1");
    expect(String(posts()[0].text)).toContain("をつなぎました（groupId: Cgroup0000000001）");
  });

  it("join for an already mapped group posts the connect message again", async () => {
    const kv = new MemoryKV();
    kv.store.set("line-group-channel:Cgroup0000000001", "CGRP");
    await send([ev("join")], kv);
    expect(slackCalls("conversations.create")).toHaveLength(0);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].channel).toBe("CGRP");
    expect(String(posts()[0].text)).toContain("「株式会社テスト・商事 / 開発.team」をつなぎました");
  });

  it("leave posts into the group's channel and keeps the mapping", async () => {
    const kv = new MemoryKV();
    kv.store.set("line-group-channel:Cgroup0000000001", "CGRP");
    await send([ev("leave")], kv);
    expect(posts()).toEqual([
      { channel: "CGRP", text: "公式アカウントがグループから退出しました", unfurl_links: false, unfurl_media: false },
    ]);
    expect(kv.store.get("line-group-channel:Cgroup0000000001")).toBe("CGRP");
  });

  it("leave from an unmapped group creates nothing", async () => {
    await send([ev("leave")], new MemoryKV());
    expect(slackCalls()).toHaveLength(0);
  });

  it("memberJoined resolves names through the member profiles", async () => {
    const kv = new MemoryKV();
    kv.store.set("line-group-channel:Cgroup0000000001", "CGRP");
    await send(
      [ev("memberJoined", { joined: { members: [{ type: "user", userId: "U2" }, { type: "user", userId: "U3" }] } })],
      kv,
    );
    expect(posts()).toHaveLength(1);
    expect(posts()[0].text).toBe("花子、花子 さんがグループに参加しました");
    expect(calls.filter((c) => c.url.includes("/member/"))).toHaveLength(2);
  });

  it("memberLeft lists user IDs", async () => {
    const kv = new MemoryKV();
    kv.store.set("line-group-channel:Cgroup0000000001", "CGRP");
    await send([ev("memberLeft", { left: { members: [{ type: "user", userId: "U2" }, { type: "user", userId: "U3" }] } })], kv);
    expect(posts()[0].text).toBe("U2、U3 がグループを抜けました");
    expect(posts()[0].channel).toBe("CGRP");
  });

  it("ignores unrelated group event types", async () => {
    await send([ev("postback"), ev("follow", {}, "e2")], new MemoryKV());
    expect(calls).toHaveLength(0);
  });
});

describe("room source", () => {
  const room = (type: string, over: Record<string, unknown> = {}, id = "r1") => ({
    type,
    webhookEventId: id,
    timestamp: T0,
    source: { type: "room", roomId: "RABCDEFGH12345678", userId: "U1" },
    ...over,
  });

  it("creates line-room-<last8>, uses the room member endpoint, and posts", async () => {
    const kv = new MemoryKV();
    await send([room("message", { message: { type: "text", text: "yo" } })], kv);
    expect(calls.some((c) => c.url.endsWith("/summary"))).toBe(false);
    expect(body(slackCalls("conversations.create")[0])).toEqual({ name: "line-room-12345678", is_private: true });
    expect(calls.some((c) => c.url === "https://api.line.me/v2/bot/room/RABCDEFGH12345678/member/U1")).toBe(true);
    expect(kv.store.get("line-group-channel:RABCDEFGH12345678")).toBe("CNEW1");
    expect(posts()[0].text).toBe("LINEルームをつなぎました（roomId: RABCDEFGH12345678）");
    expect(posts()[1]).toMatchObject({ channel: "CNEW1", text: "yo", username: "花子（LINE）" });
  });
});

describe("1:1 stays in the inbox", () => {
  it("does not create channels for user sources", async () => {
    await send(
      [
        {
          type: "message",
          webhookEventId: "u1",
          timestamp: T0,
          source: { type: "user", userId: "U9" },
          message: { type: "text", text: "hi" },
        },
      ],
      new MemoryKV(),
    );
    expect(slackCalls("conversations.create")).toHaveLength(0);
    expect(posts()[0].channel).toBe("C0TESTLINE");
  });
});
