import { verifyLineSignature } from "./crypto";
import type { Env } from "./env";
import { formatFollow, formatMessage, formatUnfollow } from "./format";
import { ONE_DAY, getJson, putJson, seenBefore } from "./kv";
import { postToSlack } from "./slack";
import type { LineEvent, LineProfile, LineWebhookPayload } from "./types";

const LINE_API = "https://api.line.me/v2/bot";

// NOTE: this Worker only reads from LINE. It never calls a LINE send API (reply/push),
// so nothing is ever sent back to the customer automatically.

export async function handleLineWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // The signature covers the raw bytes, so verify before any JSON parsing.
  const rawBody = await request.text();
  const valid = await verifyLineSignature(rawBody, request.headers.get("x-line-signature"), env.LINE_CHANNEL_SECRET);
  if (!valid) return new Response("invalid signature", { status: 401 });

  let payload: LineWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as LineWebhookPayload;
  } catch {
    return new Response("bad request", { status: 400 });
  }

  // The console's "Verify" button sends an empty events array.
  const events = Array.isArray(payload.events) ? payload.events : [];
  if (events.length === 0) return new Response("ok");

  ctx.waitUntil(
    processEvents(events, env).catch((err) => {
      console.error("line->slack failed", err);
    }),
  );
  return new Response("ok");
}

/** Events are handled sequentially so one sender's messages keep their order. */
async function processEvents(events: LineEvent[], env: Env): Promise<void> {
  for (const event of events) {
    try {
      await processEvent(event, env);
    } catch (err) {
      console.error("line event failed", event.webhookEventId, err);
    }
  }
}

async function processEvent(event: LineEvent, env: Env): Promise<void> {
  const source = event.source;
  if (source?.type !== "user" || !source.userId) {
    console.log("ignored non-user source", source?.type, event.type);
    return;
  }
  const userId = source.userId;

  if (event.type !== "message" && event.type !== "follow" && event.type !== "unfollow") {
    console.log("ignored event type", event.type);
    return;
  }

  // Also absorbs LINE redeliveries (deliveryContext.isRedelivery) of events already handled.
  if (event.webhookEventId && (await seenBefore(env.BRIDGE_KV, `line-seen:${event.webhookEventId}`, ONE_DAY))) {
    return;
  }

  const timestampMs = typeof event.timestamp === "number" ? event.timestamp : Date.now();

  if (event.type === "unfollow") {
    // A blocked user's profile can no longer be fetched; only a cached one is used.
    const cached = await getJson<LineProfile>(env.BRIDGE_KV, profileKey(userId));
    await postToSlack(env, {
      userId,
      name: cached?.displayName ?? userId,
      iconUrl: cached?.pictureUrl,
      text: formatUnfollow(userId),
      timestampMs,
    });
    return;
  }

  const profile = await getProfile(env, userId);
  const text = event.type === "follow" ? formatFollow(profile.displayName) : formatMessage(event.message ?? { type: "unknown" });
  await postToSlack(env, {
    userId,
    name: profile.displayName,
    iconUrl: profile.pictureUrl,
    text,
    timestampMs,
  });
}

function profileKey(userId: string): string {
  return `line-profile:${userId}`;
}

/** Profile from the 1-day KV cache, else LINE's profile API; falls back to the user ID on failure. */
async function getProfile(env: Env, userId: string): Promise<LineProfile> {
  const cached = await getJson<LineProfile>(env.BRIDGE_KV, profileKey(userId));
  if (cached?.displayName) return cached;

  try {
    const res = await fetch(`${LINE_API}/profile/${encodeURIComponent(userId)}`, {
      headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
    });
    if (!res.ok) {
      console.error("line profile fetch failed", res.status);
      return { displayName: userId };
    }
    const data = (await res.json()) as { displayName?: string; pictureUrl?: string };
    const profile: LineProfile = { displayName: data.displayName || userId, pictureUrl: data.pictureUrl };
    await putJson(env.BRIDGE_KV, profileKey(userId), profile, ONE_DAY);
    return profile;
  } catch (err) {
    console.error("line profile error", err);
    return { displayName: userId };
  }
}
