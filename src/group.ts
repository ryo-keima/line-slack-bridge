import type { Env } from "./env";
import { ONE_DAY } from "./kv";
import { getJson, putJson } from "./kv";
import { slackCall } from "./slack";
import type { LineProfile } from "./types";

const LINE_API = "https://api.line.me/v2/bot";
const MAX_CHANNEL_NAME = 80;
const LOCK_TTL = 60;
const LOCK_WAIT_TRIES = 3;
const LOCK_WAIT_MS = 1000;
const MAX_NAME_ATTEMPTS = 9;

/** A LINE group or multi-person room (no group). */
export interface Container {
  kind: "group" | "room";
  id: string;
}

export const mappingKey = (c: Container) => `line-group-channel:${c.id}`;
/** Reverse mapping: Slack channel ID -> {type, id} of the LINE group/room (no TTL). Used for Slack -> LINE. */
export const channelTargetKey = (channelId: string) => `slack-channel-target:${channelId}`;
const lockKey = (c: Container) => `line-group-creating:${c.id}`;
const gprofileKey = (c: Container, userId: string) => `line-gprofile:${c.id}:${userId}`;

function last8(id: string): string {
  return id.slice(-8).toLowerCase();
}

/** Lowercase, letters/digits (any script) plus "-" and "_" only; everything else becomes "-". */
export function slugify(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\p{M}_-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

function cap(s: string, max: number): string {
  return Array.from(s).slice(0, max).join("").replace(/-+$/, "");
}

/** Slack channel name (without any collision suffix) for a group/room. */
export function channelBaseName(c: Container, groupName?: string): string {
  if (c.kind === "room") return `line-room-${last8(c.id)}`;
  const slug = groupName ? slugify(groupName) : "";
  if (!slug) return `line-${last8(c.id)}`;
  return cap(`line-${slug}`, MAX_CHANNEL_NAME);
}

/** Attempt n (1-based) of the channel name: the base, then base-2, base-3, ... */
export function channelNameAttempt(base: string, n: number): string {
  if (n <= 1) return base;
  const suffix = `-${n}`;
  return cap(base, MAX_CHANNEL_NAME - suffix.length) + suffix;
}

export function connectText(c: Container, groupName?: string): string {
  return c.kind === "room"
    ? `LINEルームをつなぎました（roomId: ${c.id}）`
    : `LINEグループ「${groupName ?? c.id}」をつなぎました（groupId: ${c.id}）`;
}

/** Prefix used when a group message has to go to the inbox instead of its own channel. */
export function fallbackPrefix(c: Container, groupName?: string): string {
  return c.kind === "room" ? `【ルーム「${last8(c.id)}」】` : `【グループ「${groupName ?? c.id}」】`;
}

export async function getGroupName(env: Env, groupId: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${LINE_API}/group/${encodeURIComponent(groupId)}/summary`, {
      headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
    });
    if (!res.ok) {
      console.error("line group summary fetch failed", res.status);
      return undefined;
    }
    const data = (await res.json()) as { groupName?: string };
    return data.groupName || undefined;
  } catch (err) {
    console.error("line group summary error", err);
    return undefined;
  }
}

export interface EnsureResult {
  /** Channel ID of the group's own channel; undefined when it could not be obtained. */
  channel?: string;
  /** True when this call created the channel (and already posted the connect message). */
  created: boolean;
  groupName?: string;
  /** Why no channel is available. */
  failure?: "locked" | "create_failed";
}

/** Injectable so tests can wait deterministically without timers. */
export const lockTiming = { sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };

export async function putChannelTarget(env: Env, c: Container, channel: string): Promise<void> {
  await env.BRIDGE_KV.put(channelTargetKey(channel), JSON.stringify({ type: c.kind, id: c.id }));
}

/** Channel mapped to the group. Mappings stored before the reverse key existed get it written here (self-heal). */
export async function lookupChannel(env: Env, c: Container): Promise<string | null> {
  const channel = await env.BRIDGE_KV.get(mappingKey(c));
  if (channel && (await env.BRIDGE_KV.get(channelTargetKey(channel))) === null) {
    await putChannelTarget(env, c, channel);
  }
  return channel;
}

/** Returns the group's channel, creating it (private, owner invited, connect message posted) when needed. */
export async function ensureChannel(env: Env, c: Container): Promise<EnsureResult> {
  const kv = env.BRIDGE_KV;
  const existing = await lookupChannel(env, c);
  if (existing) return { channel: existing, created: false };

  // Best-effort lock: KV is not atomic, but this absorbs bursts of events from the same group.
  if ((await kv.get(lockKey(c))) !== null) {
    for (let i = 0; i < LOCK_WAIT_TRIES; i++) {
      await lockTiming.sleep(LOCK_WAIT_MS);
      const mapped = await lookupChannel(env, c);
      if (mapped) return { channel: mapped, created: false };
    }
    return { created: false, failure: "locked" };
  }
  await kv.put(lockKey(c), "1", { expirationTtl: LOCK_TTL });

  try {
    const groupName = c.kind === "group" ? await getGroupName(env, c.id) : undefined;
    const base = channelBaseName(c, groupName);

    let channel: string | undefined;
    let lastError: string | undefined;
    for (let n = 1; n <= MAX_NAME_ATTEMPTS; n++) {
      const res = await slackCall(env, "conversations.create", { name: channelNameAttempt(base, n), is_private: true });
      if (res.ok && res.channel?.id) {
        channel = res.channel.id;
        break;
      }
      lastError = res.error;
      if (res.error !== "name_taken") break;
    }
    if (!channel) {
      console.error("slack conversations.create failed", lastError, base);
      return { created: false, groupName, failure: "create_failed" };
    }

    const invite = await slackCall(env, "conversations.invite", { channel, users: env.SLACK_OWNER_USER_ID });
    if (!invite.ok && invite.error !== "already_in_channel") {
      console.error("slack conversations.invite failed", invite.error);
    }

    await kv.put(mappingKey(c), channel);
    await putChannelTarget(env, c, channel);
    await slackCall(env, "chat.postMessage", { channel, text: connectText(c, groupName) });
    return { channel, created: true, groupName };
  } finally {
    await kv.delete(lockKey(c));
  }
}

/** Display name and icon for a member of a group/room: member API, then plain profile API, then userId. */
export async function getMemberProfile(env: Env, c: Container, userId: string): Promise<LineProfile> {
  const cached = await getJson<LineProfile>(env.BRIDGE_KV, gprofileKey(c, userId));
  if (cached?.displayName) return cached;

  const headers = { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` };
  const urls = [
    `${LINE_API}/${c.kind}/${encodeURIComponent(c.id)}/member/${encodeURIComponent(userId)}`,
    `${LINE_API}/profile/${encodeURIComponent(userId)}`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers });
      if (!res.ok) {
        console.error("line member profile fetch failed", res.status);
        continue;
      }
      const data = (await res.json()) as { displayName?: string; pictureUrl?: string };
      if (!data.displayName) continue;
      const profile: LineProfile = { displayName: data.displayName, pictureUrl: data.pictureUrl };
      await putJson(env.BRIDGE_KV, gprofileKey(c, userId), profile, ONE_DAY);
      return profile;
    } catch (err) {
      console.error("line member profile error", err);
    }
  }
  return { displayName: userId };
}
