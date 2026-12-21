import type { Env } from "./env";
import { jstDate } from "./format";
import { ONE_DAY } from "./kv";

const SLACK_API = "https://slack.com/api";
const THREAD_TTL = ONE_DAY * 2;
const THREAD_TARGET_TTL = ONE_DAY * 7;

/** KV key: inbox thread parent ts -> LINE userId (for Slack -> LINE replies). */
export const threadTargetKey = (ts: string) => `slack-thread-target:${ts}`;

export interface SlackPost {
  /** Sender's LINE user ID; only used for per-day threading in the inbox. */
  userId?: string;
  /** Display name shown as the Slack username (without the "（LINE）" suffix). Omit to post as the bot itself. */
  name?: string;
  iconUrl?: string;
  text: string;
  /** Event time in epoch milliseconds; decides which JST day's thread is used. */
  timestampMs: number;
}

export interface PostOptions {
  /** Destination channel ID. Defaults to the inbox (SLACK_CHANNEL_ID). */
  channel?: string;
  /** Per-sender, per-JST-day threading. Defaults to true (inbox behavior); group channels use false. */
  threaded?: boolean;
}

export interface SlackMessage {
  ts?: string;
  text?: string;
  files?: unknown[];
  subtype?: string;
}

export interface SlackResult {
  ok: boolean;
  error?: string;
  ts?: string;
  channel?: { id?: string };
  messages?: SlackMessage[];
}

/** Calls a Slack Web API method with a JSON body. Never throws. */
export async function slackCall(env: Env, method: string, body: Record<string, unknown>): Promise<SlackResult> {
  try {
    const res = await fetch(`${SLACK_API}/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as SlackResult;
    if (!res.ok && data.ok !== false) return { ok: false, error: `http_${res.status}` };
    return { ...data, ok: res.ok && data.ok === true };
  } catch (err) {
    console.error("slack call error", method, err);
    return { ok: false, error: "network_error" };
  }
}

/** Calls a read-only Slack Web API method with a form-encoded body (conversations.history / replies). Never throws. */
export async function slackGet(env: Env, method: string, params: Record<string, string>): Promise<SlackResult> {
  try {
    const res = await fetch(`${SLACK_API}/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(params).toString(),
    });
    const data = (await res.json().catch(() => ({}))) as SlackResult;
    if (!res.ok && data.ok !== false) return { ok: false, error: `http_${res.status}` };
    return { ...data, ok: res.ok && data.ok === true };
  } catch (err) {
    console.error("slack call error", method, err);
    return { ok: false, error: "network_error" };
  }
}

/**
 * Posts as "{name}（LINE）". In the inbox, the first post per sender per JST day becomes a plain
 * top-level parent and later posts reply in its thread (ts kept in KV). Group channels post at top level.
 */
export async function postToSlack(env: Env, post: SlackPost, opts: PostOptions = {}): Promise<boolean> {
  const threaded = opts.threaded ?? true;
  const threadKey = threaded && post.userId ? `line-thread:${post.userId}:${jstDate(post.timestampMs)}` : null;
  const threadTs = threadKey ? await env.BRIDGE_KV.get(threadKey) : null;

  const payload: Record<string, unknown> = {
    channel: opts.channel ?? env.SLACK_CHANNEL_ID,
    text: post.text,
    unfurl_links: false,
    unfurl_media: false,
  };
  if (post.name !== undefined) payload.username = `${post.name}（LINE）`;
  if (post.iconUrl) payload.icon_url = post.iconUrl;
  if (threadTs) payload.thread_ts = threadTs;

  const data = await slackCall(env, "chat.postMessage", payload);
  if (!data.ok) {
    console.error("slack chat.postMessage failed", data.error);
    return false;
  }
  if (threadKey && !threadTs && data.ts) {
    await env.BRIDGE_KV.put(threadKey, data.ts, { expirationTtl: THREAD_TTL });
    if (post.userId) await env.BRIDGE_KV.put(threadTargetKey(data.ts), post.userId, { expirationTtl: THREAD_TARGET_TTL });
  }
  return true;
}
