export const ONE_DAY = 60 * 60 * 24;
export const ONE_HOUR = 60 * 60;

/**
 * Returns true if `key` was already present; otherwise records it (with TTL) and returns false.
 * Note: KV is eventually consistent, so this is best-effort dedupe, not a lock.
 */
export async function seenBefore(kv: KVNamespace, key: string, ttl: number): Promise<boolean> {
  if ((await kv.get(key)) !== null) return true;
  await kv.put(key, "1", { expirationTtl: ttl });
  return false;
}

export async function getJson<T>(kv: KVNamespace, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function putJson(kv: KVNamespace, key: string, value: unknown, ttl: number): Promise<void> {
  await kv.put(key, JSON.stringify(value), { expirationTtl: ttl });
}
