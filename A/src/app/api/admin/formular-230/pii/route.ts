import { NextResponse } from "next/server";
import { z } from "zod";
import { getSessionAuditActor, isRequestAuthenticatedAsync } from "@/lib/auth";
import { checkRateLimitAsync, getClientIp } from "@/lib/rateLimit";
import {
  InvalidJsonBodyError,
  PayloadTooLargeError,
  readJsonWithLimit,
} from "@/lib/request-guard";
import { verifySameOriginRequest } from "@/lib/security-utils";
import { MAX_PII_EXPORT_RECORDS, fetchFormular230PiiRecords } from "@/lib/db";
import {
  applyPrivateNoStoreHeaders,
  createProblemResponse,
  getCorrelationId,
  logStructured,
  withCorrelationHeader,
} from "@/lib/logger";

/**
 * Endpoint admin dedicat accesului la PII complet din Formulare 230 (HIGH-2 / SEC-004).
 * - POST + verificare Origin/Sec-Fetch-Site (CSRF), identic cu celelalte mutații admin.
 * - Sesiune admin validă (inclusiv revocare distribuită) — altfel 401.
 * - Rate limit propriu per IP (separat pentru fișă individuală vs. export borderou).
 * - Audit per înregistrare și câmp (fără valori PII) + `Cache-Control: private, no-store`.
 * Listarea rămâne mascată; acesta este singurul drum spre CNP complet / semnătură.
 */

const INSTANCE = "/api/admin/formular-230/pii";
const MAX_BODY_BYTES = 262_144;
const idSchema = z.string().trim().min(1).max(120);

const bodySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("record"), id: idSchema }).strict(),
  z
    .object({
      mode: z.literal("export"),
      ids: z.array(idSchema).min(1).max(MAX_PII_EXPORT_RECORDS),
    })
    .strict(),
]);

const RATE_LIMITS = {
  record: { limit: 60, windowMs: 10 * 60 * 1000 },
  export: { limit: 5, windowMs: 60 * 60 * 1000 },
} as const;

function problem(status: number, title: string, detail: string, correlationId: string) {
  return applyPrivateNoStoreHeaders(
    createProblemResponse({ status, title, detail, instance: INSTANCE, correlationId })
  );
}

export async function POST(req: Request) {
  const correlationId = getCorrelationId(req);

  if (!verifySameOriginRequest(req).allowed) {
    return problem(403, "Forbidden", "Cerere respinsă: origine invalidă (protecție CSRF).", correlationId);
  }

  if (!(await isRequestAuthenticatedAsync(req))) {
    return problem(401, "Unauthorized", "Acces neautorizat. Sesiune administrativă invalidă sau expirată.", correlationId);
  }
  const actor = getSessionAuditActor(req) || "admin-session:unknown";

  try {
    const parsed = bodySchema.parse(await readJsonWithLimit(req, MAX_BODY_BYTES));
    const { limit, windowMs } = RATE_LIMITS[parsed.mode];
    const rl = await checkRateLimitAsync(`admin-pii-${parsed.mode}:${getClientIp(req)}`, limit, windowMs);
    if (!rl.allowed) {
      logStructured("warn", "formular_230_pii_rate_limited", { correlationId, actor, mode: parsed.mode });
      return problem(
        rl.degraded ? 503 : 429,
        rl.degraded ? "Service Unavailable" : "Too Many Requests",
        "Prea multe cereri de acces la date personale. Încercați mai târziu.",
        correlationId
      );
    }

    const ids = parsed.mode === "record" ? [parsed.id] : parsed.ids;
    const fields = parsed.mode === "record" ? (["cnp", "signatureDataUrl"] as const) : (["cnp"] as const);
    const purpose = parsed.mode === "record" ? "formular_230_print" : "anaf_borderou_export";

    const records = await fetchFormular230PiiRecords(ids, fields, { purpose, actor, correlationId });
    if (records === null) {
      return problem(500, "Internal Server Error", "Eroare la citirea datelor protejate.", correlationId);
    }
    if (parsed.mode === "record" && records.length === 0) {
      return problem(404, "Not Found", "Formularul nu a fost găsit.", correlationId);
    }

    logStructured("info", "formular_230_pii_request", {
      correlationId,
      actor,
      purpose,
      requested: ids.length,
      returned: records.length,
    });

    return applyPrivateNoStoreHeaders(
      withCorrelationHeader(NextResponse.json({ success: true, records }), correlationId)
    );
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return problem(413, "Payload Too Large", "Dimensiunea cererii depășește limita permisă.", correlationId);
    }
    if (err instanceof InvalidJsonBodyError || err instanceof z.ZodError) {
      return problem(400, "Bad Request", "Cerere invalidă.", correlationId);
    }
    logStructured("error", "formular_230_pii_unhandled_error", { correlationId });
    return problem(500, "Internal Server Error", "Eroare internă de server.", correlationId);
  }
}
