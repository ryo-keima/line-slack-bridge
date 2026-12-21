import { verifyLineSignature } from "./crypto";
import type { Env } from "./env";
import {
  BOT_LEFT_TEXT,
  UNKNOWN_MEMBER,
  formatFollow,
  formatMemberJoined,
  formatMemberLeft,
  formatMessage,
  formatUnfollow,
} from "./format";
import { type Container, connectText, ensureChannel, fallbackPrefix, getGroupName, getMemberProfile, lookupChannel } from "./group";
import { ONE_DAY, getJson, putJson, seenBefore } from "./kv";
import { type SlackPost, postToSlack } from "./slack";
import type { LineEvent, LineProfile, LineWebhookPayload } from "./types";

const LINE_API = "https://api.line.me/v2/bot";

// NOTE: this handler only reads from LINE. LINE is written to only by the owner's explicit
// Slack messages (see slack-events.ts); nothing is ever sent back to a customer automatically.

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

const USER_EVENTS = new Set(["message", "follow", "unfollow"]);
const GROUP_EVENTS = new Set(["message", "join", "leave", "memberJoined", "memberLeft"]);

async function processEvent(event: LineEvent, env: Env): Promise<void> {
  const source = event.source;
  let container: Container | null = null;
  if (source?.type === "group" && source.groupId) container = { kind: "group", id: source.groupId };
  else if (source?.type === "room" && source.roomId) container = { kind: "room", id: source.roomId };
  else if (source?.type !== "user" || !source.userId) {
    console.log("ignored unsupported source", source?.type, event.type);
    return;
  }

  if (!(container ? GROUP_EVENTS : USER_EVENTS).has(event.type)) {
    console.log("ignored event type", event.type);
    return;
  }

  // Also absorbs LINE redeliveries (deliveryContext.isRedelivery) of events already handled.
  if (event.webhookEventId && (await seenBefore(env.BRIDGE_KV, `line-seen:${event.webhookEventId}`, ONE_DAY))) {
    return;
  }

  const timestampMs = typeof event.timestamp === "number" ? event.timestamp : Date.now();

  if (container) {
    await processGroupEvent(event, container, env, timestampMs);
    return;
  }

  const userId = source!.userId as string;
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

interface Destination {
  channel: string;
  /** Text prepended to posts that had to fall back to the inbox. */
  prefix: string;
  created: boolean;
  groupName?: string;
}

/** The group's own channel (created on demand), or the inbox with a prefix when that is impossible. */
async function resolveDestination(env: Env, c: Container): Promise<Destination> {
  const r = await ensureChannel(env, c);
  if (r.channel) return { channel: r.channel, prefix: "", created: r.created, groupName: r.groupName };
  const prefix =
    r.failure === "locked"
      ? `${fallbackPrefix(c, r.groupName)}（チャンネル作成中のためここに転送）`
      : fallbackPrefix(c, r.groupName);
  return { channel: env.SLACK_CHANNEL_ID, prefix, created: false, groupName: r.groupName };
}

async function processGroupEvent(event: LineEvent, c: Container, env: Env, timestampMs: number): Promise<void> {
  const opts = (channel: string) => ({ channel, threaded: false });

  if (event.type === "leave") {
    // Keep the mapping; only report into the existing channel (no channel is created just to say goodbye).
    const channel = await lookupChannel(env, c);
    if (channel) await postToSlack(env, { text: BOT_LEFT_TEXT, timestampMs }, opts(channel));
    else console.log("leave from unmapped group", c.id);
    return;
  }

  const dest = await resolveDestination(env, c);
  const post = (post: SlackPost) => postToSlack(env, { ...post, text: dest.prefix + post.text }, opts(dest.channel));

  switch (event.type) {
    case "join": {
      if (dest.created) return; // ensureChannel already posted the connect message
      const groupName = dest.groupName ?? (c.kind === "group" ? await getGroupName(env, c.id) : undefined);
      await post({ text: connectText(c, groupName), timestampMs });
      return;
    }
    case "memberJoined": {
      const members = (event.joined?.members ?? []).filter((m) => m.userId);
      if (members.length === 0) return;
      const names = await Promise.all(members.map(async (m) => (await getMemberProfile(env, c, m.userId as string)).displayName));
      await post({ text: formatMemberJoined(names), timestampMs });
      return;
    }
    case "memberLeft": {
      const ids = (event.left?.members ?? []).flatMap((m) => (m.userId ? [m.userId] : []));
      if (ids.length === 0) return;
      await post({ text: formatMemberLeft(ids), timestampMs });
      return;
    }
    default: {
      // message; userId can be missing in groups.
      const userId = event.source?.userId;
      const profile = userId ? await getMemberProfile(env, c, userId) : { displayName: UNKNOWN_MEMBER, pictureUrl: undefined };
      await post({
        name: profile.displayName,
        iconUrl: profile.pictureUrl,
        text: formatMessage(event.message ?? { type: "unknown" }),
        timestampMs,
      });
    }
  }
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
