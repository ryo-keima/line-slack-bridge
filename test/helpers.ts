import { vi } from "vitest";
import { bytesToBase64, bytesToHex, hmacSha256 } from "../src/crypto";
import type { Env } from "../src/env";

export const LINE_SECRET = "secret123";
export const SLACK_SECRET = "slack-signing-secret";

export class MemoryKV {
  store = new Map<string, string>();
  puts: Array<{ key: string; value: string; opts?: unknown }> = [];
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
  async put(key: string, value: string, opts?: unknown): Promise<void> {
    this.puts.push({ key, value, opts });
    this.store.set(key, value);
  }
}

export function makeEnv(kv: MemoryKV = new MemoryKV()): Env {
  return {
    BRIDGE_KV: kv as unknown as KVNamespace,
    SLACK_CHANNEL_ID: "C0TESTLINE",
    SLACK_OWNER_USER_ID: "U0OWNER",
    LINE_CHANNEL_SECRET: LINE_SECRET,
    LINE_CHANNEL_ACCESS_TOKEN: "line-access-token",
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_SIGNING_SECRET: SLACK_SECRET,
  };
}

/** Context whose waitUntil promises can be awaited by tests. */
export function makeCtx() {
  const promises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      promises.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return { ctx, flush: () => Promise.all(promises) };
}

export interface FetchCall {
  url: string;
  init?: RequestInit;
  headers: Record<string, string>;
  body: string | undefined;
}

type Handler = (call: FetchCall) => unknown;

/** Stub global fetch. Handler returns a JSON-serializable value (or a Response). */
export function stubFetch(handler: Handler) {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: unknown, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      init,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    const out = handler(call);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out ?? {}), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

export async function signLine(body: string, secret = LINE_SECRET): Promise<string> {
  return bytesToBase64(await hmacSha256(secret, body));
}

export async function signSlack(body: string, timestamp: string, secret = SLACK_SECRET): Promise<string> {
  return `v0=${bytesToHex(await hmacSha256(secret, `v0:${timestamp}:${body}`))}`;
}
