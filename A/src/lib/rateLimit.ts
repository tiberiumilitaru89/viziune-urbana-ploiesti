import "server-only";
import { extractTrustedClientIp } from "@/lib/security-utils";

/**
 * In-Memory Sliding Window Rate Limiter
 * Protejează endpoint-urile publice și administrative împotriva atacurilor de tip DoS și brute-force.
 */

type RateLimitRecord = {
  count: number;
  resetAt: number;
};

const MAX_STORE_ENTRIES = 10_000;
const store = new Map<string, RateLimitRecord>();

function purgeExpiredEntries(now: number): void {
  for (const [key, record] of store.entries()) {
    if (now > record.resetAt) {
      store.delete(key);
    }
  }
}

function setBoundedStoreEntry(key: string, record: RateLimitRecord): void {
  if (store.size >= MAX_STORE_ENTRIES && !store.has(key)) {
    purgeExpiredEntries(Date.now());
    while (store.size >= MAX_STORE_ENTRIES) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
    }
  }
  store.set(key, record);
}

// Curățare periodică la fiecare 10 minute pentru evitarea scurgerilor de memorie
if (typeof setInterval !== "undefined") {
  const timer = setInterval(() => {
    purgeExpiredEntries(Date.now());
  }, 10 * 60 * 1000);

  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof (timer as { unref: () => void }).unref === "function"
  ) {
    (timer as { unref: () => void }).unref();
  }
}

export type RateLimitResult = {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly resetInMs: number;
};

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number
): RateLimitResult {
  const now = Date.now();
  const record = store.get(key);

  if (!record || now > record.resetAt) {
    setBoundedStoreEntry(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: limit - 1, resetInMs: windowMs };
  }

  if (record.count >= limit) {
    return {
      allowed: false,
      remaining: 0,
      resetInMs: Math.max(0, record.resetAt - now),
    };
  }

  record.count += 1;
  return {
    allowed: true,
    remaining: limit - record.count,
    resetInMs: Math.max(0, record.resetAt - now),
  };
}

/**
 * Rate limiter distribuit hibrid (Upstash Redis / Vercel KV REST API + Fallback In-Memory)
 * Asigură persistența limitării între instanțele Serverless concurente.
 */
export async function checkRateLimitAsync(
  key: string,
  limit: number,
  windowMs: number
): Promise<RateLimitResult> {
  const kvUrl = (
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL ||
    ""
  ).trim();
  const kvToken = (
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN ||
    ""
  ).trim();

  if (kvUrl && kvToken) {
    try {
      const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000));
      const redisKey = `vup:rl:${key}`;
      const res = await fetch(`${kvUrl.replace(/\/$/, "")}/pipeline`, {
        method: "POST",
        signal: AbortSignal.timeout(1500),
        headers: {
          Authorization: `Bearer ${kvToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify([
          ["INCR", redisKey],
          ["EXPIRE", redisKey, windowSeconds, "NX"],
          ["PTTL", redisKey],
        ]),
      });

      if (res.ok) {
        const data = (await res.json()) as Array<{ result?: number }>;
        const currentCount = Number(data?.[0]?.result ?? 1);
        const pttl = Number(data?.[2]?.result ?? windowMs);
        const resetInMs = pttl > 0 ? pttl : windowMs;

        if (currentCount > limit) {
          setBoundedStoreEntry(key, { count: currentCount, resetAt: Date.now() + resetInMs });
          return {
            allowed: false,
            remaining: 0,
            resetInMs,
          };
        }

        setBoundedStoreEntry(key, { count: currentCount, resetAt: Date.now() + resetInMs });
        return {
          allowed: true,
          remaining: Math.max(0, limit - currentCount),
          resetInMs,
        };
      }
    } catch {
      // În producție, dacă KV e configurat dar nu răspunde → fail-closed (blocare)
      if (process.env.NODE_ENV === "production") {
        return {
          allowed: false,
          remaining: 0,
          resetInMs: windowMs,
        };
      }
      // Fallback determinist la store-ul din memorie doar în development/test
    }
  }

  return checkRateLimit(key, limit, windowMs);
}

export function getClientIp(req: Request): string {
  return extractTrustedClientIp(req);
}
