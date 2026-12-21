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

describe("posting never sends", () => {
  it("posts a button in the message thread and does not push to LINE", async () => {
    await send(payload({ text: "こんにちは" }), groupKv());
    expect(pushes()).toHaveLength(0);
    expect(slack("reactions.add")).toHaveLength(0);
    const posts = slack("chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ channel: GROUP_CH, thread_ts: "100.1" });
    expect(String(posts[0].text)).toContain("まだ送っていません");
    const blocks = posts[0].blocks as Array<{ type: string; elements?: Array<Record<string, unknown>> }>;
    const buttons = blocks.find((b) => b.type === "actions")?.elements ?? [];
    expect(buttons.map((b) => b.action_id)).toEqual(["line_send", "line_discard"]);
    expect(buttons[0].style).toBe("primary");
    expect(JSON.parse(buttons[0].value as string)).toEqual({ c: GROUP_CH, ts: "100.1" });
  });
  it("uses the thread parent as thread_ts and keeps it in the button value", async () => {
    await send(payload({ thread_ts: "90.0" }), groupKv());
    const post = slack("chat.postMessage")[0];
    expect(post.thread_ts).toBe("90.0");
    const blocks = post.blocks as Array<{ elements?: Array<{ value?: string }> }>;
    expect(JSON.parse(blocks[1].elements?.[0].value as string)).toEqual({ c: GROUP_CH, ts: "100.1", t: "90.0" });
  });
  it("posts a button for an inbox thread reply with a known target", async () => {
    await send(payload({ channel: INBOX, thread_ts: "50.5" }), groupKv({ "slack-thread-target:50.5": "Uline123" }));
    expect(slack("chat.postMessage")).toHaveLength(1);
    expect(pushes()).toHaveLength(0);
  });
  it("stores draft-button with a 7 day TTL", async () => {
    const kv = groupKv();
    await send(payload({}), kv);
    const put = kv.puts.find((p) => p.key === `draft-button:${GROUP_CH}:100.1`);
    expect(put?.value).toBe("9.9");
    expect(put?.opts).toEqual({ expirationTtl: 60 * 60 * 24 * 7 });
  });
  it("posts one button for a redelivered event_id", async () => {
    const kv = groupKv();
    await send(payload({}), kv);
    await send(payload({}), kv);
    expect(slack("chat.postMessage")).toHaveLength(1);
  });
  it("with files and text still offers the button; with files only just notes them", async () => {
    await send(payload({ subtype: "file_share", files: [{ id: "F1" }] }), groupKv());
    expect(slack("chat.postMessage")[0].blocks).toBeDefined();
    calls.length = 0;
    await send(payload({ subtype: "file_share", files: [{ id: "F1" }], text: "" }, "Ev9"), groupKv());
    const posts = slack("chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toBe("（ファイルはLINEに送っていません）");
    expect(posts[0].blocks).toBeUndefined();
    expect(pushes()).toHaveLength(0);
  });
});

describe("slackToLineText", () => {
  it("bare links, channels, specials, truncation at 5000", () => {
    expect(slackToLineText("<#C1|general> <!here> <mailto:a@b.c|a@b.c>")).toBe("#general @here a@b.c");
    const long = slackToLineText("あ".repeat(6000));
    expect(Array.from(long)).toHaveLength(5000);
    expect(long.endsWith("…")).toBe(true);
    expect(slackToLineText("a".repeat(5000))).toBe("a".repeat(5000));
  });
});

async function press(
  actionId: string,
  value: unknown,
  kv: MemoryKV,
  opts: { user?: string; sig?: string | null; secret?: string } = {},
) {
  const payloadJson = JSON.stringify({
    type: "block_actions",
    user: { id: opts.user ?? OWNER },
    container: { channel_id: (value as { c: string }).c, message_ts: "200.2" },
    actions: [{ action_id: actionId, value: JSON.stringify(value) }],
  });
  const body = new URLSearchParams({ payload: payloadJson }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const headers: Record<string, string> = { "X-Slack-Request-Timestamp": ts, "content-type": "application/x-www-form-urlencoded" };
  const sig = opts.sig === undefined ? await signSlack(body, ts, opts.secret) : opts.sig;
  if (sig !== null) headers["X-Slack-Signature"] = sig;
  const { ctx, flush } = makeCtx();
  const res = await worker.fetch(new Request("https://bridge.example/slack/interactions", { method: "POST", body, headers }), makeEnv(kv), ctx);
  await flush();
  return res;
}

describe("interactions", () => {
  let latest: { ok: boolean; messages?: unknown[]; error?: string };
  const fetched = () => calls.filter((c) => /conversations\.(history|replies)$/.test(c.url));
  beforeEach(() => {
    latest = { ok: true, messages: [{ ts: "100.1", text: "edited text" }] };
    calls = stubFetch((c) => {
      if (c.url === PUSH_URL) return new Response(JSON.stringify(pushBody), { status: pushStatus });
      if (c.url.endsWith("/message/quota/consumption")) return { totalUsage: usage };
      if (c.url.endsWith("/message/quota")) return quota;
      if (/conversations\.(history|replies)$/.test(c.url)) return latest;
      return { ok: true, ts: "9.9" };
    });
  });
  const V = { c: GROUP_CH, ts: "100.1" };

  it("rejects a bad or missing signature", async () => {
    expect((await press("line_send", V, groupKv(), { secret: "other" })).status).toBe(401);
    expect((await press("line_send", V, groupKv(), { sig: null })).status).toBe(401);
    expect(pushes()).toHaveLength(0);
  });
  it("lets only the owner press: others get an ephemeral and nothing is sent", async () => {
    const res = await press("line_send", V, groupKv(), { user: "U0OTHER" });
    expect(res.status).toBe(200);
    expect(pushes()).toHaveLength(0);
    expect(fetched()).toHaveLength(0);
    expect(slack("chat.postEphemeral")).toEqual([{ channel: GROUP_CH, user: "U0OTHER", text: "送信できるのはオーナーだけです。" }]);
    expect(slack("chat.update")).toHaveLength(0);
  });
  it("ignores unrelated actions", async () => {
    await press("something_else", V, groupKv());
    expect(calls).toHaveLength(0);
  });
  it("sends the LATEST text fetched from Slack, with a deterministic retry key", async () => {
    await press("line_send", V, groupKv());
    expect(pushes()).toHaveLength(1);
    const p = pushes()[0];
    expect(JSON.parse(p.body as string)).toEqual({ to: "Cgroup0000000001", messages: [{ type: "text", text: "edited text" }] });
    expect(p.headers["x-line-retry-key"]).toBe(await uuidFromString(`${GROUP_CH}:100.1`));
    const f = fetched()[0];
    expect(f.url).toMatch(/conversations\.history$/);
    expect(f.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(f.headers.authorization).toBe("Bearer xoxb-test");
    const q = new URLSearchParams(f.body);
    expect(Object.fromEntries(q)).toMatchObject({ channel: GROUP_CH, oldest: "100.1", latest: "100.1", inclusive: "true", limit: "1" });
  });
  it("on success reacts, updates the button message without actions, and checks quota", async () => {
    usage = 160;
    await press("line_send", V, groupKv());
    expect(slack("reactions.add")).toEqual([{ channel: GROUP_CH, timestamp: "100.1", name: "white_check_mark" }]);
    const upd = slack("chat.update")[0];
    expect(upd).toMatchObject({ channel: GROUP_CH, ts: "200.2" });
    expect(String(upd.text)).toMatch(/^✅ LINEに送信しました（\d\d:\d\d）。送信後にSlackで編集しても、LINEには反映されません。$/);
    expect(JSON.stringify(upd.blocks)).not.toContain("actions");
    expect(slack("chat.postMessage").some((b) => String(b.text).startsWith("LINEの送信数が今月"))).toBe(true);
  });
  it("uses conversations.replies for thread messages and picks the matching ts", async () => {
    latest = { ok: true, messages: [{ ts: "90.0", text: "parent" }, { ts: "100.1", text: "reply edited" }] };
    await press("line_send", { ...V, t: "90.0" }, groupKv());
    const f = fetched()[0];
    expect(f.url).toMatch(/conversations\.replies$/);
    expect(Object.fromEntries(new URLSearchParams(f.body))).toMatchObject({ channel: GROUP_CH, ts: "90.0", oldest: "100.1", latest: "100.1", inclusive: "true" });
    expect(JSON.parse(pushes()[0].body as string).messages[0].text).toBe("reply edited");
  });
  it("sends an inbox thread reply to the user", async () => {
    latest = { ok: true, messages: [{ ts: "50.5", text: "p" }, { ts: "100.1", text: "hi user" }] };
    await press("line_send", { c: INBOX, ts: "100.1", t: "50.5" }, groupKv({ "slack-thread-target:50.5": "Uline123" }));
    expect(JSON.parse(pushes()[0].body as string)).toEqual({ to: "Uline123", messages: [{ type: "text", text: "hi user" }] });
  });
  it("converts mrkdwn in the latest text", async () => {
    latest = { ok: true, messages: [{ ts: "100.1", text: "see <https://x.example/a|docs> &amp; <https://y.example> &lt;ok&gt;" }] };
    await press("line_send", V, groupKv());
    expect(JSON.parse(pushes()[0].body as string).messages[0].text).toBe("see docs (https://x.example/a) & https://y.example <ok>");
  });
  it("does not push twice on a second press", async () => {
    const kv = groupKv();
    await press("line_send", V, kv);
    await press("line_send", V, kv);
    expect(pushes()).toHaveLength(1);
    expect(kv.puts.find((p) => p.key === `draft-sent:${GROUP_CH}:100.1`)?.opts).toEqual({ expirationTtl: 60 * 60 * 24 * 30 });
    expect(slack("chat.update")).toHaveLength(2);
  });
  it("on failure clears the key, marks x, shows the error and keeps the buttons", async () => {
    pushStatus = 429;
    pushBody = { message: "You have reached your monthly limit." };
    const kv = groupKv();
    await press("line_send", V, kv);
    expect(kv.store.has(`draft-sent:${GROUP_CH}:100.1`)).toBe(false);
    expect(slack("reactions.add")).toEqual([{ channel: GROUP_CH, timestamp: "100.1", name: "x" }]);
    const upd = slack("chat.update")[0];
    expect(String(upd.text)).toContain("429");
    expect(String(upd.text)).toContain("You have reached your monthly limit.");
    expect(String(upd.text)).toContain("今月の送信上限");
    expect(JSON.stringify(upd.blocks)).toContain("line_send");
    expect(JSON.stringify(upd.blocks)).toContain("line_discard");
    // retry works
    pushStatus = 200;
    await press("line_send", V, kv);
    expect(pushes()).toHaveLength(2);
    expect(slack("reactions.add")[1].name).toBe("white_check_mark");
  });
  it("treats 409 as success", async () => {
    pushStatus = 409;
    await press("line_send", V, groupKv());
    expect(slack("reactions.add")[0].name).toBe("white_check_mark");
  });
  it("discard updates the message and does not push or fetch", async () => {
    await press("line_discard", V, groupKv());
    expect(pushes()).toHaveLength(0);
    expect(fetched()).toHaveLength(0);
    const upd = slack("chat.update")[0];
    expect(upd.text).toBe("送信しませんでした。");
    expect(JSON.stringify(upd.blocks)).not.toContain("actions");
  });
  it("does not send when the original message was deleted, and clears the key", async () => {
    latest = { ok: true, messages: [] };
    const kv = groupKv();
    await press("line_send", V, kv);
    expect(pushes()).toHaveLength(0);
    expect(kv.store.has(`draft-sent:${GROUP_CH}:100.1`)).toBe(false);
    expect(String(slack("chat.update")[0].text)).toBe("元のメッセージが見つからないため送れませんでした（削除された可能性があります）。");
  });
  it("notes files when the latest message has files and no text", async () => {
    latest = { ok: true, messages: [{ ts: "100.1", text: "", files: [{ id: "F1" }] }] };
    await press("line_send", V, groupKv());
    expect(pushes()).toHaveLength(0);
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
