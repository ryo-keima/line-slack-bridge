import { uuidFromString } from "./crypto";
import type { Env } from "./env";
import { jstDate } from "./format";
import { ONE_DAY, seenBefore } from "./kv";
import { slackCall } from "./slack";

const LINE_API = "https://api.line.me/v2/bot";
const QUOTA_WARN_RATIO = 0.8;
const QUOTA_WARNED_TTL = ONE_DAY * 40;

export interface PushResult {
  ok: boolean;
  status: number;
  /** Error message from LINE (or a network error description). */
  message?: string;
}

/**
 * LINE Push API. `retryKey` seed (the Slack event_id) becomes X-Line-Retry-Key, so a redelivered
 * Slack event can never produce a second message. 409 means LINE already accepted that key.
 */
export async function pushText(env: Env, to: string, text: string, retryKeySeed: string): Promise<PushResult> {
  try {
    const res = await fetch(`${LINE_API}/message/push`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
        "X-Line-Retry-Key": await uuidFromString(retryKeySeed),
      },
      body: JSON.stringify({ to, messages: [{ type: "text", text }] }),
    });
    if (res.ok || res.status === 409) return { ok: true, status: res.status };
    const data = (await res.json().catch(() => ({}))) as { message?: string };
    return { ok: false, status: res.status, message: data.message };
  } catch (err) {
    console.error("line push error", err);
    return { ok: false, status: 0, message: "network_error" };
  }
}

async function lineGet<T>(env: Env, path: string): Promise<T | null> {
  const res = await fetch(`${LINE_API}${path}`, { headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` } });
  if (!res.ok) {
    console.error("line GET failed", path, res.status);
    return null;
  }
  return (await res.json()) as T;
}

/**
 * Warns in the inbox once per JST month when this month's sent messages reach 80% of the plan's limit.
 * Best effort: never throws. Skips the LINE calls entirely once the month's warning has been posted.
 */
export async function checkQuota(env: Env, nowMs: number = Date.now()): Promise<void> {
  try {
    const month = jstDate(nowMs).slice(0, 7);
    const warnedKey = `line-quota-warned:${month}`;
    if ((await env.BRIDGE_KV.get(warnedKey)) !== null) return;

    const quota = await lineGet<{ type?: string; value?: number }>(env, "/message/quota");
    if (!quota || quota.type !== "limited" || !quota.value) return;
    const consumption = await lineGet<{ totalUsage?: number }>(env, "/message/quota/consumption");
    if (!consumption || typeof consumption.totalUsage !== "number") return;

    const used = consumption.totalUsage;
    if (used / quota.value < QUOTA_WARN_RATIO) return;
    if (await seenBefore(env.BRIDGE_KV, warnedKey, QUOTA_WARNED_TTL)) return;

    await slackCall(env, "chat.postMessage", {
      channel: env.SLACK_CHANNEL_ID,
      text: `LINEの送信数が今月 ${used}/${quota.value} 通になりました`,
    });
  } catch (err) {
    console.error("line quota check failed", err);
  }
}
