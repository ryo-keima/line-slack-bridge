import type { Env } from "./env";
import { jstDate } from "./format";
import { ONE_DAY } from "./kv";

const SLACK_API = "https://slack.com/api";
const THREAD_TTL = ONE_DAY * 2;

export interface SlackPost {
  userId: string;
  /** Display name shown as the Slack username (without the "（LINE）" suffix). */
  name: string;
  iconUrl?: string;
  text: string;
  /** Event time in epoch milliseconds; decides which JST day's thread is used. */
  timestampMs: number;
}

/**
 * Posts to the configured channel as "{name}（LINE）". The first post per sender per JST day
 * becomes a plain top-level parent; later posts reply in its thread (ts kept in KV).
 */
export async function postToSlack(env: Env, post: SlackPost): Promise<void> {
  const threadKey = `line-thread:${post.userId}:${jstDate(post.timestampMs)}`;
  const threadTs = await env.BRIDGE_KV.get(threadKey);

  const payload: Record<string, unknown> = {
    channel: env.SLACK_CHANNEL_ID,
    text: post.text,
    username: `${post.name}（LINE）`,
    unfurl_links: false,
    unfurl_media: false,
  };
  if (post.iconUrl) payload.icon_url = post.iconUrl;
  if (threadTs) payload.thread_ts = threadTs;

  const res = await fetch(`${SLACK_API}/chat.postMessage`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; ts?: string };
  if (!res.ok || !data.ok) {
    console.error("slack chat.postMessage failed", res.status, data.error);
    return;
  }
  if (!threadTs && data.ts) {
    await env.BRIDGE_KV.put(threadKey, data.ts, { expirationTtl: THREAD_TTL });
  }
}
