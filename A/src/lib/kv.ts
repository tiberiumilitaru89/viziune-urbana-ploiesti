import "server-only";

/**
 * Client minimal Upstash Redis / Vercel KV REST (pipeline).
 * Contract fail-closed: ORICE abatere (excepție de rețea, timeout, status non-2xx — 401/429/5xx —,
 * JSON malformat sau eroare per-comandă) returnează `null`. Apelanții decid politica:
 * în producție `null` = blocare / sesiune considerată revocată.
 */

export type KvConfig = { readonly kvUrl: string; readonly kvToken: string };

export const KV_TIMEOUT_MS = 1500;

export function getKvConfig(): KvConfig | null {
  const kvUrl = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "").trim();
  const kvToken = (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "").trim();
  if (!kvUrl || !kvToken) return null;
  return { kvUrl: kvUrl.replace(/\/$/, ""), kvToken };
}

export type KvCommand = ReadonlyArray<string | number>;
export type KvResult = { readonly result?: unknown };

export async function kvPipeline(
  kv: KvConfig,
  commands: readonly KvCommand[]
): Promise<KvResult[] | null> {
  try {
    const res = await fetch(`${kv.kvUrl}/pipeline`, {
      method: "POST",
      signal: AbortSignal.timeout(KV_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${kv.kvToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commands),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    if (!Array.isArray(data) || data.length !== commands.length) return null;
    for (const entry of data) {
      if (!entry || typeof entry !== "object" || "error" in entry) return null;
    }
    return data as KvResult[];
  } catch {
    return null;
  }
}
