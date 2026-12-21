import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { slackToLineText } from "../src/format";
import worker from "../src/index";
import { uuidFromString, verifySlackSignature } from "../src/crypto";
import { MemoryKV, SLACK_SECRET, makeCtx, makeEnv, signSlack, stubFetch } from "./helpers";

const OWNER = "U0OWNER";
const GROUP_CH = "CGROUP1";
const INBOX = "C0TESTLINE";
const PUSH_URL = "https://api.line.me/v2/bot/message/push";

function payload(event: Record<string, unknown>, eventId = "Ev1") {
  return {
    type: "event_callback",
    event_id: eventId,
    event: { type: "message", channel: GROUP_CH, user: OWNER, text: "hello", ts: "100.1", ...event },
  };
}

async function send(
  data: unknown,
  kv: MemoryKV,
  opts: { headers?: Record<string, string>; ts?: string; sig?: string | null; secret?: string } = {},
) {
  const body = JSON.stringify(data);
  const ts = opts.ts ?? String(Math.floor(Date.now() / 1000));
  const headers: Record<string, string> = { "X-Slack-Request-Timestamp": ts, ...opts.headers };
  const sig = opts.sig === undefined ? await signSlack(body, ts, opts.secret) : opts.sig;
  if (sig !== null) headers["X-Slack-Signature"] = sig;
  const { ctx, flush } = makeCtx();
  const res = await worker.fetch(new Request("https://bridge.example/slack/events", { method: "POST", body, headers }), makeEnv(kv), ctx);
  await flush();
  return res;
}

let calls: ReturnType<typeof stubFetch>;
let pushStatus: number;
let pushBody: unknown;
let quota: { type: string; value?: number };
let usage: number;

beforeEach(() => {
  pushStatus = 200;
  pushBody = {};
  quota = { type: "limited", value: 200 };
  usage = 10;
  calls = stubFetch((c) => {
    if (c.url === PUSH_URL) return new Response(JSON.stringify(pushBody), { status: pushStatus });
    if (c.url.endsWith("/message/quota/consumption")) return { totalUsage: usage };
    if (c.url.endsWith("/message/quota")) return quota;
    if (c.url.endsWith("chat.postMessage")) return { ok: true, ts: "9.9" };
    if (c.url.endsWith("reactions.add")) return { ok: true };
    return {};
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pushes = () => calls.filter((c) => c.url === PUSH_URL);
const slack = (m: string) => calls.filter((c) => c.url.endsWith(m)).map((c) => JSON.parse(c.body as string) as Record<string, unknown>);

function groupKv(extra: Record<string, string> = {}) {
  const kv = new MemoryKV();
  kv.store.set(`slack-channel-target:${GROUP_CH}`, JSON.stringify({ type: "group", id: "Cgroup0000000001" }));
  for (const [k, v] of Object.entries(extra)) kv.store.set(k, v);
  return kv;
}

describe("verification", () => {
  it("answers url_verification with the challenge", async () => {
    const res = await send({ type: "url_verification", challenge: "abc123" }, new MemoryKV());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("abc123");
  });
  it("rejects a wrong signature", async () => {
    expect((await send(payload({}), groupKv(), { secret: "other" })).status).toBe(401);
    expect(pushes()).toHaveLength(0);
  });
  it("rejects a missing signature", async () => {
    expect((await send(payload({}), groupKv(), { sig: null })).status).toBe(401);
  });
  it("rejects a stale timestamp even with a valid signature", async () => {
    const old = String(Math.floor(Date.now() / 1000) - 301);
    expect((await send(payload({}), groupKv(), { ts: old })).status).toBe(401);
    expect(pushes()).toHaveLength(0);
  });
  it("verifySlackSignature accepts within the window", async () => {
    const now = 1_700_000_000_000;
    const ts = String(now / 1000 - 299);
    expect(await verifySlackSignature("b", ts, await signSlack("b", ts), SLACK_SECRET, now)).toBe(true);
  });
  it("ignores Slack retries", async () => {
    const res = await send(payload({}), groupKv(), { headers: { "X-Slack-Retry-Num": "1" } });
    expect(res.status).toBe(200);
    expect(pushes()).toHaveLength(0);
  });
});

describe("filtering", () => {
  it("ignores bot messages", async () => {
    await send(payload({ bot_id: "B1" }), groupKv());
    expect(pushes()).toHaveLength(0);
  });
  it("ignores subtypes such as message_changed and channel_join", async () => {
    await send(payload({ subtype: "message_changed" }, "Ev2"), groupKv());
    await send(payload({ subtype: "channel_join" }, "Ev3"), groupKv());
    expect(pushes()).toHaveLength(0);
  });
  it("ignores non-owner users", async () => {
    await send(payload({ user: "U0OTHER" }), groupKv());
    expect(pushes()).toHaveLength(0);
  });
  it("ignores unknown channels", async () => {
    await send(payload({ channel: "CUNKNOWN" }), groupKv());
    expect(pushes()).toHaveLength(0);
    expect(slack("reactions.add")).toHaveLength(0);
  });
  it("ignores top-level messages in the inbox", async () => {
    await send(payload({ channel: INBOX }), groupKv());
    expect(pushes()).toHaveLength(0);
  });
  it("ignores inbox thread replies whose thread has no stored target", async () => {
    await send(payload({ channel: INBOX, thread_ts: "50.5" }), groupKv());
    expect(pushes()).toHaveLength(0);
  });
});

describe("sending", () => {
  it("pushes a group channel top-level message with a deterministic retry key", async () => {
    await send(payload({ text: "こんにちは" }), groupKv());
    expect(pushes()).toHaveLength(1);
    const p = pushes()[0];
    expect(p.headers.authorization).toBe("Bearer line-access-token");
    expect(JSON.parse(p.body as string)).toEqual({ to: "Cgroup0000000001", messages: [{ type: "text", text: "こんにちは" }] });
    const key = p.headers["x-line-retry-key"];
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(key).toBe(await uuidFromString("Ev1"));
  });
  it("pushes to a room target", async () => {
    const kv = new MemoryKV();
    kv.store.set(`slack-channel-target:${GROUP_CH}`, JSON.stringify({ type: "room", id: "Rroom1" }));
    await send(payload({}), kv);
    expect(JSON.parse(pushes()[0].body as string).to).toBe("Rroom1");
  });
  it("pushes a thread reply inside a group channel to the group", async () => {
    await send(payload({ thread_ts: "90.0" }), groupKv());
    expect(JSON.parse(pushes()[0].body as string).to).toBe("Cgroup0000000001");
  });
  it("pushes an inbox thread reply to the user from slack-thread-target", async () => {
    await send(payload({ channel: INBOX, thread_ts: "50.5" }), groupKv({ "slack-thread-target:50.5": "Uline123" }));
    expect(JSON.parse(pushes()[0].body as string).to).toBe("Uline123");
  });
  it("sends the same text again only once for the same event_id (dedupe)", async () => {
    const kv = groupKv();
    await send(payload({}), kv);
    await send(payload({}), kv);
    expect(pushes()).toHaveLength(1);
  });
  it("converts mrkdwn and truncates", async () => {
    await send(payload({ text: "see <https://x.example/a|docs> &amp; <https://y.example> &lt;ok&gt; <@U1>" }), groupKv());
    expect(JSON.parse(pushes()[0].body as string).messages[0].text).toBe("see docs (https://x.example/a) & https://y.example <ok> <@U1>");
  });
  it("slackToLineText: bare links, channels, specials, truncation at 5000", () => {
    expect(slackToLineText("<#C1|general> <!here> <mailto:a@b.c|a@b.c>")).toBe("#general @here a@b.c");
    const long = slackToLineText("あ".repeat(6000));
    expect(Array.from(long)).toHaveLength(5000);
    expect(long.endsWith("…")).toBe(true);
    expect(slackToLineText("a".repeat(5000))).toBe("a".repeat(5000));
  });
});

describe("feedback", () => {
  it("adds a check reaction on success", async () => {
    await send(payload({}), groupKv());
    expect(slack("reactions.add")).toEqual([{ channel: GROUP_CH, timestamp: "100.1", name: "white_check_mark" }]);
    expect(slack("chat.postMessage")).toHaveLength(0);
  });
  it("adds x and replies in the thread with the LINE status on failure", async () => {
    pushStatus = 429;
    pushBody = { message: "You have reached your monthly limit." };
    await send(payload({}), groupKv());
    expect(slack("reactions.add")).toEqual([{ channel: GROUP_CH, timestamp: "100.1", name: "x" }]);
    const reply = slack("chat.postMessage")[0];
    expect(reply.thread_ts).toBe("100.1");
    expect(String(reply.text)).toContain("429");
    expect(String(reply.text)).toContain("You have reached your monthly limit.");
  });
  it("treats 409 (retry key already accepted) as success", async () => {
    pushStatus = 409;
    await send(payload({}), groupKv());
    expect(slack("reactions.add")[0].name).toBe("white_check_mark");
  });
  it("sends the text and notes unsent files", async () => {
    await send(payload({ subtype: "file_share", files: [{ id: "F1" }] }), groupKv());
    expect(pushes()).toHaveLength(1);
    expect(slack("reactions.add")[0].name).toBe("white_check_mark");
    expect(String(slack("chat.postMessage")[0].text)).toBe("（ファイルはLINEに送っていません）");
  });
  it("only notes files when there is no text", async () => {
    await send(payload({ subtype: "file_share", files: [{ id: "F1" }], text: "" }), groupKv());
    expect(pushes()).toHaveLength(0);
    expect(slack("chat.postMessage")).toHaveLength(1);
  });
});

describe("quota warning", () => {
  it("warns once per month at >= 80%", async () => {
    usage = 160;
    const kv = groupKv();
    await send(payload({}, "Ev1"), kv);
    await send(payload({}, "Ev2"), kv);
    const warns = slack("chat.postMessage").filter((b) => String(b.text).startsWith("LINEの送信数が今月"));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ channel: INBOX, text: "LINEの送信数が今月 160/200 通になりました" });
    const put = kv.puts.find((p) => p.key.startsWith("line-quota-warned:"));
    expect(put?.key).toMatch(/^line-quota-warned:\d{4}-\d{2}$/);
    expect(put?.opts).toEqual({ expirationTtl: 60 * 60 * 24 * 40 });
  });
  it("does not warn below 80% or on an unlimited plan", async () => {
    usage = 159;
    await send(payload({}, "Ev1"), groupKv());
    quota = { type: "none" };
    usage = 999;
    await send(payload({}, "Ev2"), groupKv());
    expect(slack("chat.postMessage")).toHaveLength(0);
  });
  it("does not check quota after a failed push", async () => {
    pushStatus = 500;
    await send(payload({}), groupKv());
    expect(calls.some((c) => c.url.includes("/message/quota"))).toBe(false);
  });
});

describe("reverse mappings (LINE -> Slack side)", () => {
  async function lineGroupMessage(kv: MemoryKV, userId = "U1") {
    const { bytesToBase64, hmacSha256 } = await import("../src/crypto");
    const body = JSON.stringify({
      events: [{ type: "message", webhookEventId: `w${Math.random()}`, timestamp: 1700000000000, source: { type: "group", groupId: "Cgroup0000000001", userId }, message: { type: "text", text: "hi" } }],
    });
    const sig = bytesToBase64(await hmacSha256("secret123", body));
    const { ctx, flush } = makeCtx();
    await worker.fetch(new Request("https://bridge.example/line/webhook", { method: "POST", body, headers: { "x-line-signature": sig } }), makeEnv(kv), ctx);
    await flush();
  }
  it("stores slack-channel-target when the channel is created", async () => {
    calls = stubFetch((c) => {
      if (c.url.endsWith("conversations.create")) return { ok: true, channel: { id: "CNEW1" } };
      if (c.url.endsWith("chat.postMessage")) return { ok: true, ts: "1.1" };
      return { ok: true };
    });
    const kv = new MemoryKV();
    await lineGroupMessage(kv);
    expect(kv.store.get("line-group-channel:Cgroup0000000001")).toBe("CNEW1");
    expect(JSON.parse(kv.store.get("slack-channel-target:CNEW1") as string)).toEqual({ type: "group", id: "Cgroup0000000001" });
    expect(kv.puts.find((p) => p.key === "slack-channel-target:CNEW1")?.opts).toBeUndefined();
  });
  it("self-heals a mapping stored before the reverse key existed", async () => {
    calls = stubFetch(() => ({ ok: true, ts: "1.1" }));
    const kv = new MemoryKV();
    kv.store.set("line-group-channel:Cgroup0000000001", "COLD1");
    await lineGroupMessage(kv);
    expect(JSON.parse(kv.store.get("slack-channel-target:COLD1") as string)).toEqual({ type: "group", id: "Cgroup0000000001" });
  });
  it("stores slack-thread-target (7 days) when the inbox parent is posted", async () => {
    calls = stubFetch(() => ({ ok: true, ts: "777.1" }));
    const kv = new MemoryKV();
    const { bytesToBase64, hmacSha256 } = await import("../src/crypto");
    const body = JSON.stringify({
      events: [{ type: "message", webhookEventId: "w1", timestamp: 1700000000000, source: { type: "user", userId: "Uabc" }, message: { type: "text", text: "hi" } }],
    });
    const sig = bytesToBase64(await hmacSha256("secret123", body));
    const { ctx, flush } = makeCtx();
    await worker.fetch(new Request("https://bridge.example/line/webhook", { method: "POST", body, headers: { "x-line-signature": sig } }), makeEnv(kv), ctx);
    await flush();
    expect(kv.store.get("slack-thread-target:777.1")).toBe("Uabc");
    expect(kv.puts.find((p) => p.key === "slack-thread-target:777.1")?.opts).toEqual({ expirationTtl: 60 * 60 * 24 * 7 });
  });
});
