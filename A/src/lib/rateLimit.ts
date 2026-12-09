import "server-only";
import { extractTrustedClientIp } from "@/lib/security-utils";
import { getKvConfig, kvPipeline } from "@/lib/kv";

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
  /** true când blocarea provine din indisponibilitatea store-ului distribuit (fail-closed), nu din depășirea limitei */
  readonly degraded?: boolean;
};

export type RateLimitOptions = {
  /**
   * Impune store-ul distribuit în producție: fără KV configurat, cererea este blocată (fail-closed)
   * în loc de fallback la contorul per-instanță (care nu limitează nimic pe serverless).
   */
  readonly requireDistributed?: boolean;
};

function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === "production";
}

function degradedBlock(windowMs: number): RateLimitResult {
  return { allowed: false, remaining: 0, resetInMs: windowMs, degraded: true };
}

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
 *
 * Fail-closed în producție: excepție, timeout, status non-2xx (401/429/5xx) sau răspuns malformat
 * de la KV => cerere blocată cu `degraded: true`. Fallback-ul în memorie rămâne doar în dev/test.
 */
export async function checkRateLimitAsync(
  key: string,
  limit: number,
  windowMs: number,
  options: RateLimitOptions = {}
): Promise<RateLimitResult> {
  const kv = getKvConfig();

  if (!kv) {
    if (options.requireDistributed && isProductionRuntime()) {
      return degradedBlock(windowMs);
    }
    return checkRateLimit(key, limit, windowMs);
  }

  const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000));
  const redisKey = `vup:rl:${key}`;
  const results = await kvPipeline(kv, [
    ["INCR", redisKey],
    ["EXPIRE", redisKey, windowSeconds, "NX"],
    ["PTTL", redisKey],
  ]);
  const currentCount = results ? Number(results[0]?.result) : NaN;

  if (!results || !Number.isFinite(currentCount)) {
    if (isProductionRuntime()) {
      return degradedBlock(windowMs);
    }
    return checkRateLimit(key, limit, windowMs);
  }

  const pttl = Number(results[2]?.result ?? windowMs);
  const resetInMs = Number.isFinite(pttl) && pttl > 0 ? pttl : windowMs;
  setBoundedStoreEntry(key, { count: currentCount, resetAt: Date.now() + resetInMs });

  if (currentCount > limit) {
    return { allowed: false, remaining: 0, resetInMs };
  }
  return { allowed: true, remaining: Math.max(0, limit - currentCount), resetInMs };
}

/**
 * Citește contorul curent fără a-l incrementa. Fail-closed în producție: `degraded: true`
 * dacă KV nu răspunde corect (apelantul tratează ca „necunoscut => restrictiv”).
 */
export async function peekRateLimitCountAsync(
  key: string
): Promise<{ readonly count: number; readonly degraded: boolean }> {
  const kv = getKvConfig();
  if (!kv) {
    const record = store.get(key);
    const count = record && Date.now() <= record.resetAt ? record.count : 0;
    return { count, degraded: false };
  }
  const results = await kvPipeline(kv, [["GET", `vup:rl:${key}`]]);
  if (!results) {
    return { count: 0, degraded: isProductionRuntime() };
  }
  const raw = results[0]?.result;
  const count = raw === null || raw === undefined ? 0 : Number(raw);
  if (!Number.isFinite(count)) return { count: 0, degraded: isProductionRuntime() };
  return { count, degraded: false };
}

/** Resetează un contor (ex. după autentificare reușită). */
export async function resetRateLimitAsync(key: string): Promise<void> {
  store.delete(key);
  const kv = getKvConfig();
  if (!kv) return;
  await kvPipeline(kv, [["DEL", `vup:rl:${key}`]]);
}

export function getClientIp(req: Request): string {
  return extractTrustedClientIp(req);
}

/**
 * Întârziere progresivă (în loc de lockout total) pentru atacuri distribuite pe login:
 * sub prag => 0; peste prag => crește liniar cu fiecare eșec, plafonat.
 */
export const ADMIN_LOGIN_GLOBAL_FAILURE_THRESHOLD = 30;
export const ADMIN_LOGIN_DELAY_STEP_MS = 100;
export const ADMIN_LOGIN_MAX_DELAY_MS = 3_000;

export function computeProgressiveDelayMs(
  recentFailures: number,
  threshold = ADMIN_LOGIN_GLOBAL_FAILURE_THRESHOLD,
  stepMs = ADMIN_LOGIN_DELAY_STEP_MS,
  maxMs = ADMIN_LOGIN_MAX_DELAY_MS
): number {
  if (!Number.isFinite(recentFailures) || recentFailures < threshold) return 0;
  return Math.min(maxMs, (recentFailures - threshold + 1) * stepMs);
}
