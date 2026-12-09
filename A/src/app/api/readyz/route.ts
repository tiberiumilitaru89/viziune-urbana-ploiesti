import { NextResponse } from "next/server";
import { getCorrelationId, logStructured } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
import { checkRateLimitAsync, getClientIp } from "@/lib/rateLimit";

const READYZ_TIMEOUT_MS = 3_000;

export async function GET(req: Request) {
  const correlationId = getCorrelationId(req);

  // Rate-limit: maxim 30 apeluri / minut per IP
  const ip = getClientIp(req);
  const rl = await checkRateLimitAsync(`readyz:${ip}`, 30, 60 * 1000);
  if (rl.degraded) {
    // Store-ul distribuit (KV) e indisponibil: raportăm starea reală, nu un fals 429.
    logStructured("warn", "readyz_rate_limit_store_unavailable", { correlationId });
    return NextResponse.json(
      {
        status: "degraded",
        service: "viziune-urbana-ploiesti",
        reason: "rate_limit_store_unavailable",
        timestamp: new Date().toISOString(),
      },
      { status: 503, headers: { "Cache-Control": "no-store", "X-Correlation-ID": correlationId } }
    );
  }
  if (!rl.allowed) {
    return NextResponse.json(
      { status: "rate_limited", service: "viziune-urbana-ploiesti" },
      { status: 429, headers: { "Cache-Control": "no-store" } }
    );
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), READYZ_TIMEOUT_MS);

  try {
    const queryPromise = supabaseAdmin
      .from("metrics")
      .select("id")
      .limit(1)
      .abortSignal(controller.signal);

    const { error } = await queryPromise;
    if (error) {
      logStructured("warn", "readyz_db_check_failed", { correlationId });
      return NextResponse.json(
        {
          status: "degraded",
          service: "viziune-urbana-ploiesti",
          timestamp: new Date().toISOString(),
        },
        {
          status: 503,
          headers: {
            "Cache-Control": "no-store",
            "X-Correlation-ID": correlationId,
          },
        }
      );
    }

    return NextResponse.json(
      {
        status: "ready",
        service: "viziune-urbana-ploiesti",
        timestamp: new Date().toISOString(),
      },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "X-Correlation-ID": correlationId,
        },
      }
    );
  } catch {
    logStructured("warn", "readyz_db_check_exception", { correlationId });
    return NextResponse.json(
      {
        status: "degraded",
        service: "viziune-urbana-ploiesti",
        timestamp: new Date().toISOString(),
      },
      {
        status: 503,
        headers: {
          "Cache-Control": "no-store",
          "X-Correlation-ID": correlationId,
        },
      }
    );
  } finally {
    clearTimeout(timeout);
  }
}
