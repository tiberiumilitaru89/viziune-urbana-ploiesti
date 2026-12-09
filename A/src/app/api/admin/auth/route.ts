import { NextResponse } from "next/server";
import { z } from "zod";
import {
  LEGACY_SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_DURATION_SECONDS,
  createSessionToken,
  extractSessionTokenFromRequest,
  isAdminAuthConfigured,
  isRequestAuthenticatedAsync,
  revokeSessionToken,
  verifyAdminPassword,
} from "@/lib/auth";
import { applyPrivateNoStoreHeaders, logStructured } from "@/lib/logger";
import {
  ADMIN_LOGIN_GLOBAL_FAILURE_THRESHOLD,
  ADMIN_LOGIN_MAX_DELAY_MS,
  checkRateLimitAsync,
  computeProgressiveDelayMs,
  getClientIp,
  peekRateLimitCountAsync,
  resetRateLimitAsync,
} from "@/lib/rateLimit";
import {
  InvalidJsonBodyError,
  PayloadTooLargeError,
  readJsonWithLimit,
} from "@/lib/request-guard";
import { verifySameOriginRequest } from "@/lib/security-utils";

const MAX_AUTH_BODY_BYTES = 4_096;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES_PER_IP_ACCOUNT = 5;
// Aplicația are un singur cont administrativ; cheia include contul pentru a rămâne corectă dacă apar mai multe.
const ADMIN_ACCOUNT_ID = "admin";
const GLOBAL_FAILURE_KEY = "admin-login-fail:global";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const authBodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("logout") }).strict(),
  z
    .object({
      action: z.literal("login"),
      password: z.string().min(1).max(128),
    })
    .strict(),
]);

export async function GET(req: Request) {
  const authenticated = await isRequestAuthenticatedAsync(req);
  return applyPrivateNoStoreHeaders(
    NextResponse.json({
      success: true,
      authenticated,
    })
  );
}

export async function POST(req: Request) {
  try {
    const originCheck = verifySameOriginRequest(req);
    if (!originCheck.allowed) {
      return applyPrivateNoStoreHeaders(
        NextResponse.json(
          { success: false, error: "Cerere respinsă: origine invalidă." },
          { status: 403 }
        )
      );
    }

    const ip = getClientIp(req);
    const body = await readJsonWithLimit(req, MAX_AUTH_BODY_BYTES);
    const parsed = authBodySchema.safeParse(body);

    if (!parsed.success) {
      return applyPrivateNoStoreHeaders(
        NextResponse.json(
          { success: false, error: "Cerere de autentificare invalidă." },
          { status: 400 }
        )
      );
    }

    if (parsed.data.action === "logout") {
      const currentToken = extractSessionTokenFromRequest(req);
      if (currentToken) {
        await revokeSessionToken(currentToken);
      }

      const response = NextResponse.json({
        success: true,
        message: "Deconectare reușită",
      });

      const isProd = process.env.NODE_ENV === "production";
      response.cookies.set({
        name: SESSION_COOKIE_NAME,
        value: "",
        httpOnly: true,
        secure: isProd,
        sameSite: "strict",
        path: "/",
        maxAge: 0,
      });

      if (LEGACY_SESSION_COOKIE_NAME !== SESSION_COOKIE_NAME) {
        response.cookies.set({
          name: LEGACY_SESSION_COOKIE_NAME,
          value: "",
          httpOnly: true,
          secure: isProd,
          sameSite: "strict",
          path: "/",
          maxAge: 0,
        });
      }

      return applyPrivateNoStoreHeaders(response);
    }

    // action === "login": fail-closed dacă secretele admin sunt invalide (validare lazy, doar pe
    // căile admin — rutele publice rămân funcționale). Detaliile (doar nume de variabile) sunt în
    // logul server `admin_env_invalid`; clientul primește un mesaj generic, fără detalii de config.
    if (!isAdminAuthConfigured()) {
      return applyPrivateNoStoreHeaders(
        NextResponse.json(
          {
            success: false,
            error:
              "Autentificarea administrativă este temporar dezactivată: configurația de securitate a serverului este incompletă. Contactați administratorul tehnic.",
          },
          { status: 503, headers: { "Retry-After": "300" } }
        )
      );
    }

    // Strat 1: per IP + cont — maxim 5 EȘECURI / 15 minute.
    // Contorul este incrementat atomic înainte de verificare (fără fereastră Check-Then-Act pentru
    // rafale paralele) și RESETAT la autentificare reușită, deci numără efectiv doar eșecurile.
    const ipAccountKey = `admin-login:${ip}:${ADMIN_ACCOUNT_ID}`;
    const limit = await checkRateLimitAsync(ipAccountKey, MAX_FAILURES_PER_IP_ACCOUNT, LOGIN_WINDOW_MS);

    if (!limit.allowed) {
      if (limit.degraded) {
        return applyPrivateNoStoreHeaders(
          NextResponse.json(
            { success: false, error: "Autentificarea este temporar indisponibilă. Încercați din nou peste câteva minute." },
            { status: 503, headers: { "Retry-After": "60" } }
          )
        );
      }
      const waitMinutes = Math.ceil(limit.resetInMs / 60000);
      return applyPrivateNoStoreHeaders(
        NextResponse.json(
          {
            success: false,
            error: `Prea multe încercări eșuate de autentificare. Încercați din nou peste ${waitMinutes} minute.`,
          },
          { status: 429 }
        )
      );
    }

    // Strat 2: GLOBAL — doar eșecurile sunt numărate; peste prag => alertă + întârziere progresivă,
    // NU lockout total (un atacator distribuit nu mai poate bloca administratorul legitim).
    const globalFailures = await peekRateLimitCountAsync(GLOBAL_FAILURE_KEY);
    const delayMs = globalFailures.degraded
      ? ADMIN_LOGIN_MAX_DELAY_MS
      : computeProgressiveDelayMs(globalFailures.count);
    if (delayMs > 0) {
      logStructured("warn", "admin_login_global_failure_alert", {
        recentFailures: globalFailures.count,
        threshold: ADMIN_LOGIN_GLOBAL_FAILURE_THRESHOLD,
        delayMs,
        storeDegraded: globalFailures.degraded,
      });
      await sleep(delayMs);
    }

    if (!verifyAdminPassword(parsed.data.password)) {
      await checkRateLimitAsync(GLOBAL_FAILURE_KEY, Number.MAX_SAFE_INTEGER, LOGIN_WINDOW_MS);
      logStructured("warn", "admin_login_failed", { attemptsRemaining: limit.remaining });
      return applyPrivateNoStoreHeaders(
        NextResponse.json(
          {
            success: false,
            error: "Parolă administrativă incorectă.",
            attemptsRemaining: limit.remaining,
          },
          { status: 401 }
        )
      );
    }

    await resetRateLimitAsync(ipAccountKey);

    // Generare sesiune semnată HMAC-SHA256
    const token = createSessionToken();
    const response = NextResponse.json({
      success: true,
      message: "Autentificare reușită.",
    });

    response.cookies.set({
      name: SESSION_COOKIE_NAME,
      value: token,
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: SESSION_DURATION_SECONDS,
    });

    return applyPrivateNoStoreHeaders(response);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return applyPrivateNoStoreHeaders(
        NextResponse.json(
          { success: false, error: "Cerere prea mare." },
          { status: 413 }
        )
      );
    }
    if (err instanceof InvalidJsonBodyError) {
      return applyPrivateNoStoreHeaders(
        NextResponse.json(
          { success: false, error: "Corp JSON invalid." },
          { status: 400 }
        )
      );
    }
    return applyPrivateNoStoreHeaders(
      NextResponse.json(
        { success: false, error: "Eroare internă de server la autentificare." },
        { status: 500 }
      )
    );
  }
}
