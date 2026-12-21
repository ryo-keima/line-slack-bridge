import { verifySlackSignature } from "./crypto";
import type { Env } from "./env";
import { slackToLineText } from "./format";
import { channelTargetKey } from "./group";
import { checkQuota, pushText } from "./line-send";
import { ONE_DAY, getJson, seenBefore } from "./kv";
import { slackCall, threadTargetKey } from "./slack";

// Slack -> LINE. Loop prevention needs no marker: LINE never echoes push messages back as webhook
// events, and this Worker's own Slack posts carry bot_id and are ignored below.

export interface SlackEvent {
  type?: string;
  channel?: string;
  user?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  subtype?: string;
  bot_id?: string;
  files?: unknown[];
}

interface SlackPayload {
  type?: string;
  challenge?: string;
  event_id?: string;
  event?: SlackEvent;
}

/** Subtypes that are still ordinary user messages (edits, joins, deletes etc. are not). */
const ALLOWED_SUBTYPES = new Set(["file_share", "thread_broadcast"]);

const FILES_NOTICE = "（ファイルはLINEに送っていません）";

export function shouldSendToLine(event: SlackEvent, env: Env): boolean {
  if (event.type !== "message") return false;
  if (event.subtype && !ALLOWED_SUBTYPES.has(event.subtype)) return false;
  if (event.bot_id) return false;
  if (!event.channel || !event.ts) return false;
  // Only the owner may send to LINE.
  return !!event.user && event.user === env.SLACK_OWNER_USER_ID;
}

export async function handleSlackEvents(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const rawBody = await request.text();
  const valid = await verifySlackSignature(
    rawBody,
    request.headers.get("X-Slack-Request-Timestamp"),
    request.headers.get("X-Slack-Signature"),
    env.SLACK_SIGNING_SECRET,
  );
  if (!valid) return new Response("invalid signature", { status: 401 });

  let payload: SlackPayload;
  try {
    payload = JSON.parse(rawBody) as SlackPayload;
  } catch {
    return new Response("bad request", { status: 400 });
  }

  if (payload.type === "url_verification") {
    return new Response(payload.challenge ?? "", { headers: { "content-type": "text/plain" } });
  }

  // Slack retries when we are slow; the original delivery is already being processed.
  if (request.headers.has("X-Slack-Retry-Num")) return new Response("ok");

  if (payload.type !== "event_callback" || !payload.event) return new Response("ok");
  const event = payload.event;
  if (!shouldSendToLine(event, env)) return new Response("ok");

  ctx.waitUntil(
    sendSlackToLine(payload.event_id, event, env).catch((err) => {
      console.error("slack->line failed", err);
    }),
  );
  return new Response("ok");
}

/** LINE push destination (userId / groupId / roomId) for a Slack message, or null when it must not be sent. */
async function resolveTarget(event: SlackEvent, env: Env): Promise<string | null> {
  const channel = event.channel as string;
  if (channel === env.SLACK_CHANNEL_ID) {
    // Inbox: only replies inside a per-user thread. Top-level messages are not sent.
    if (!event.thread_ts || event.thread_ts === event.ts) return null;
    const userId = await env.BRIDGE_KV.get(threadTargetKey(event.thread_ts));
    if (!userId) console.log("no LINE user for inbox thread", event.thread_ts);
    return userId;
  }
  const target = await getJson<{ type?: string; id?: string }>(env.BRIDGE_KV, channelTargetKey(channel));
  if (!target?.id) {
    console.log("slack channel is not mapped to a LINE group", channel);
    return null;
  }
  return target.id;
}

async function sendSlackToLine(eventId: string | undefined, event: SlackEvent, env: Env): Promise<void> {
  const channel = event.channel as string;
  const ts = event.ts as string;
  if (eventId && (await seenBefore(env.BRIDGE_KV, `slack-seen:${eventId}`, ONE_DAY))) return;

  const to = await resolveTarget(event, env);
  if (!to) return;

  const hasFiles = Array.isArray(event.files) && event.files.length > 0;
  const text = slackToLineText(event.text ?? "");
  const threadTs = event.thread_ts ?? ts;
  const reply = (replyText: string) =>
    slackCall(env, "chat.postMessage", { channel, thread_ts: threadTs, text: replyText, unfurl_links: false });
  const react = (name: string) => slackCall(env, "reactions.add", { channel, timestamp: ts, name });

  if (text === "") {
    if (hasFiles) await reply(FILES_NOTICE);
    return;
  }

  const result = await pushText(env, to, text, eventId ?? `${channel}:${ts}`);
  if (!result.ok) {
    console.error("line push failed", result.status, result.message);
    await react("x");
    const detail = result.message ? `: ${result.message}` : "";
    const hint = result.status === 429 ? "（今月の送信上限に達した可能性があります）" : "";
    await reply(`LINEへの送信に失敗しました（HTTP ${result.status}${detail}）${hint}`);
    return;
  }

  await react("white_check_mark");
  if (hasFiles) await reply(FILES_NOTICE);
  await checkQuota(env);
}
