import { verifySlackSignature } from "./crypto";
import type { Env } from "./env";
import { slackToLineText } from "./format";
import { checkQuota, pushText } from "./line-send";
import { ONE_DAY } from "./kv";
import { FILES_NOTICE, resolveTarget } from "./slack-events";
import { slackCall, slackGet, type SlackMessage } from "./slack";

// Slack button presses (POST /slack/interactions). Posting in Slack never sends to LINE; the owner
// presses 送信 and the message's latest text at that moment is pushed.

export const DRAFT_PROMPT =
  "LINEへはまだ送っていません。文面はこのメッセージを編集して直せます。送るときは「送信」を押してください。";
const NOT_FOUND_TEXT = "元のメッセージが見つからないため送れませんでした（削除された可能性があります）。";
const DISCARDED_TEXT = "送信しませんでした。";
const OWNER_ONLY_TEXT = "送信できるのはオーナーだけです。";
const SENT_TTL = ONE_DAY * 30;

const sentKey = (c: string, ts: string) => `draft-sent:${c}:${ts}`;

interface ButtonValue {
  c?: string;
  ts?: string;
  t?: string;
}

interface InteractionPayload {
  type?: string;
  user?: { id?: string };
  channel?: { id?: string };
  container?: { channel_id?: string; message_ts?: string };
  message?: { ts?: string };
  actions?: Array<{ action_id?: string; value?: string }>;
}

export function buildDraftBlocks(text: string, value: string): unknown[] {
  return [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      block_id: "line_draft",
      elements: [
        { type: "button", action_id: "line_send", style: "primary", text: { type: "plain_text", text: "送信" }, value },
        { type: "button", action_id: "line_discard", text: { type: "plain_text", text: "送らない" }, value },
      ],
    },
  ];
}

const plainBlocks = (text: string) => [{ type: "section", text: { type: "mrkdwn", text } }];

export async function handleSlackInteractions(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const rawBody = await request.text();
  const valid = await verifySlackSignature(
    rawBody,
    request.headers.get("X-Slack-Request-Timestamp"),
    request.headers.get("X-Slack-Signature"),
    env.SLACK_SIGNING_SECRET,
  );
  if (!valid) return new Response("invalid signature", { status: 401 });

  let payload: InteractionPayload;
  try {
    const raw = new URLSearchParams(rawBody).get("payload");
    if (!raw) return new Response("bad request", { status: 400 });
    payload = JSON.parse(raw) as InteractionPayload;
  } catch {
    return new Response("bad request", { status: 400 });
  }

  if (payload.type !== "block_actions") return new Response("");
  const action = payload.actions?.[0];
  if (action?.action_id !== "line_send" && action?.action_id !== "line_discard") return new Response("");

  ctx.waitUntil(
    processAction(payload, action.action_id, action.value, env).catch((err) => {
      console.error("slack interaction failed", err);
    }),
  );
  return new Response("");
}

async function processAction(payload: InteractionPayload, actionId: string, rawValue: string | undefined, env: Env): Promise<void> {
  const buttonChannel = payload.container?.channel_id ?? payload.channel?.id;
  const buttonTs = payload.container?.message_ts ?? payload.message?.ts;
  if (!buttonChannel || !buttonTs) return;

  if (!payload.user?.id || payload.user.id !== env.SLACK_OWNER_USER_ID) {
    if (payload.user?.id) {
      await slackCall(env, "chat.postEphemeral", { channel: buttonChannel, user: payload.user.id, text: OWNER_ONLY_TEXT });
    }
    return;
  }

  const update = (text: string, withButtons = false, value?: string) =>
    slackCall(env, "chat.update", {
      channel: buttonChannel,
      ts: buttonTs,
      text,
      blocks: withButtons && value ? buildDraftBlocks(text, value) : plainBlocks(text),
    });

  if (actionId === "line_discard") {
    await update(DISCARDED_TEXT);
    return;
  }

  let v: ButtonValue = {};
  try {
    v = JSON.parse(rawValue ?? "{}") as ButtonValue;
  } catch {
    // fall through to the missing-field check
  }
  const { c, ts, t } = v;
  if (!c || !ts) return;

  const key = sentKey(c, ts);
  if ((await env.BRIDGE_KV.get(key)) !== null) {
    // Already sent (double press): show the sent state again, never push twice.
    await update(sentText());
    return;
  }
  await env.BRIDGE_KV.put(key, "1", { expirationTtl: SENT_TTL });

  const original = await fetchLatest(env, c, ts, t);
  if (!original) {
    await env.BRIDGE_KV.delete(key);
    await update(NOT_FOUND_TEXT);
    return;
  }

  const to = await resolveTarget(env, c, ts, t);
  if (!to) {
    await env.BRIDGE_KV.delete(key);
    await update("送り先が見つからないため送れませんでした。");
    return;
  }

  const hasFiles = Array.isArray(original.files) && original.files.length > 0;
  const text = slackToLineText(original.text ?? "");
  const threadTs = t ?? ts;
  if (text === "") {
    await env.BRIDGE_KV.delete(key);
    await update(hasFiles ? FILES_NOTICE : "送る本文がありません。");
    return;
  }

  const result = await pushText(env, to, text, `${c}:${ts}`);
  if (!result.ok) {
    console.error("line push failed", result.status, result.message);
    await env.BRIDGE_KV.delete(key);
    await slackCall(env, "reactions.add", { channel: c, timestamp: ts, name: "x" });
    const detail = result.message ? `: ${result.message}` : "";
    const hint = result.status === 429 ? "（今月の送信上限に達した可能性があります）" : "";
    await update(`LINEへの送信に失敗しました（HTTP ${result.status}${detail}）${hint}`, true, rawValue);
    return;
  }

  await slackCall(env, "reactions.add", { channel: c, timestamp: ts, name: "white_check_mark" });
  await update(sentText());
  if (hasFiles) {
    await slackCall(env, "chat.postMessage", { channel: c, thread_ts: threadTs, text: FILES_NOTICE, unfurl_links: false });
  }
  await checkQuota(env);
}

function sentText(nowMs: number = Date.now()): string {
  const hhmm = new Date(nowMs + 9 * 60 * 60 * 1000).toISOString().slice(11, 16);
  return `✅ LINEに送信しました（${hhmm}）。送信後にSlackで編集しても、LINEには反映されません。`;
}

/** Latest version of the original message, or null when it is gone. */
async function fetchLatest(env: Env, c: string, ts: string, t?: string): Promise<SlackMessage | null> {
  // conversations.replies always includes the thread parent, so allow extra rows and match on ts.
  const params = { channel: c, oldest: ts, latest: ts, inclusive: "true", limit: t && t !== ts ? "10" : "1" };
  const res =
    t && t !== ts
      ? await slackGet(env, "conversations.replies", { ...params, ts: t })
      : await slackGet(env, "conversations.history", params);
  if (!res.ok) {
    console.error("slack message fetch failed", res.error);
    return null;
  }
  return res.messages?.find((m) => m.ts === ts) ?? null;
}
