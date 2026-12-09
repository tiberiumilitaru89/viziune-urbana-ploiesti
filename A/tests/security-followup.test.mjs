// Regresii pentru remedierea follow-up (2026-12-10). Zero rețea: fetch este stub-uit.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getAdminEnvStatus, parseScryptHash } from "../src/env.ts";
import { CNP_FULLY_MASKED, maskCnp, mapAndDecryptFormular230Rows } from "../src/lib/db.ts";
import { encryptPII } from "../src/lib/pii-crypto.ts";

const __filename = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(__filename), "..");

// Valori de test generate local — NU sunt secrete reale.
const STUB_ADMIN_SECRET = "9f4c8a2e7b1d6f3a5c8e0b2d4f6a8c1e3b5d7f9a1c3e5b7d9f0a2c4e6b8d0f2a";
const STUB_PII_KEY = "3e7a1c5f9b2d4e8a6c0f2b4d6e8a0c2f4b6d8e0a2c4f6b8d0e2a4c6f8b0d2e4a";
const SHORT_13 = "short-13chars";
const LONG_OK = "test-only-password-20c";

function makeScryptHash(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

function minimalEnv() {
  return {
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
}

function runProdHarness(extraEnv) {
  const res = spawnSync(
    process.execPath,
    [
      "--conditions=react-server",
      "--import",
      "./tests/register-ts-paths.mjs",
      "--experimental-strip-types",
      "--no-warnings",
      "tests/harness/prod-boot-harness.mjs",
    ],
    {
      cwd: projectRoot,
      env: {
        ...minimalEnv(),
        NODE_ENV: "production",
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-stub",
        ADMIN_SECRET: STUB_ADMIN_SECRET,
        PII_ENCRYPTION_KEY: STUB_PII_KEY,
        ...extraEnv,
      },
      encoding: "utf8",
      timeout: 60_000,
    }
  );
  const line = (res.stdout || "").split("\n").find((l) => l.startsWith("HARNESS_RESULT "));
  assert.ok(line, `Harness failed (status ${res.status}). stderr: ${res.stderr}`);
  return { result: JSON.parse(line.slice("HARNESS_RESULT ".length)), stderr: res.stderr || "" };
}

function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) {
    prev[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

test("[FIX-01a] Production boot with 13-char ADMIN_PASSWORD: public routes + readyz work", () => {
  const { result } = runProdHarness({ ADMIN_PASSWORD: SHORT_13, HARNESS_LOGIN_ATTEMPT: SHORT_13 });

  assert.deepEqual(result.errors, [], "No public route may fail at module load");
  for (const r of ["readyz", "healthz", "formular-230", "audit-request", "donation", "partner-application", "public/data"]) {
    assert.ok(result.imported.includes(r), `${r} must import in production`);
  }
  assert.equal(result.readyz.status, 200, "readyz must be 200 (not 500) with a short admin password");
  assert.equal(result.readyz.body.status, "ready");
  assert.equal(result.healthz.status, 200);
  for (const r of ["formular-230", "audit-request", "donation", "partner-application"]) {
    assert.equal(result[`post:${r}`], 400, `POST /api/${r} must run its handler (Zod 400), not crash`);
  }
  assert.deepEqual(result.fetchHosts, ["example.supabase.co"], "Only the stubbed Supabase host may be contacted");
});

test("[FIX-01b] Production with 13-char ADMIN_PASSWORD: admin auth fails closed (503, no session)", () => {
  const { result } = runProdHarness({ ADMIN_PASSWORD: SHORT_13, HARNESS_LOGIN_ATTEMPT: SHORT_13 });

  assert.equal(result.adminLogin.status, 503, "Login must be refused with 503 even with the correct short password");
  assert.equal(result.adminLogin.hasCookie, false, "No session cookie may be issued");
  assert.match(result.adminLogin.error, /dezactivat/i);
  assert.equal(result.verifyAdminPassword, false);
  assert.equal(result.createSessionToken, "refused");
  assert.equal(result.adminDataGet, 401);
});

test("[FIX-01c] Production with valid admin config: login succeeds (control case)", () => {
  const { result } = runProdHarness({ ADMIN_PASSWORD: LONG_OK, HARNESS_LOGIN_ATTEMPT: LONG_OK });
  assert.equal(result.adminLogin.status, 200);
  assert.equal(result.adminLogin.hasCookie, true);
  assert.equal(result.createSessionToken, "issued");
  assert.equal(result.readyz.status, 200);
});

test("[FIX-01d] Malformed ADMIN_PASSWORD_SCRYPT_HASH fails admin closed with a clear message; valid hash works", () => {
  const malformed = runProdHarness({
    ADMIN_PASSWORD: LONG_OK,
    ADMIN_PASSWORD_SCRYPT_HASH: "scrypt:deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    HARNESS_LOGIN_ATTEMPT: LONG_OK,
  });
  assert.equal(malformed.result.adminLogin.status, 503);
  assert.equal(malformed.result.readyz.status, 200, "Public routes stay up with a malformed admin hash");
  assert.match(malformed.stderr, /admin_env_invalid/);
  assert.match(malformed.stderr, /ADMIN_PASSWORD_SCRYPT_HASH are format invalid/);

  const validHash = makeScryptHash(SHORT_13);
  const ok = runProdHarness({ ADMIN_PASSWORD_SCRYPT_HASH: validHash, HARNESS_LOGIN_ATTEMPT: SHORT_13 });
  assert.equal(ok.result.adminLogin.status, 200, "A well-formed scrypt hash is accepted (min16 applies to plaintext only)");
});

test("[FIX-01e] parseScryptHash accepts exactly the verifier format", () => {
  assert.ok(parseScryptHash(makeScryptHash("x")));
  const salt = "ab".repeat(16);
  const hash = "cd".repeat(32);
  assert.ok(parseScryptHash(`scrypt:${salt}:${hash}`));
  for (const bad of [
    "",
    "a".repeat(64),
    `scrypt:${hash}`,
    `bcrypt:${salt}:${hash}`,
    `scrypt:${salt}:${hash}:extra`,
    `scrypt:${salt.slice(1)}:${hash}`,
    `scrypt:${"ab".repeat(15)}:${hash}`,
    `scrypt:${salt}:${"cd".repeat(31)}`,
    `scrypt:${salt}:${"zz".repeat(32)}`,
    `scrypt:${salt}:${"cd".repeat(129)}`,
  ]) {
    assert.equal(parseScryptHash(bad), null, `must reject: ${bad.slice(0, 24)}`);
  }

  withEnv(
    { NODE_ENV: "production", NEXT_PHASE: undefined, ADMIN_SECRET: STUB_ADMIN_SECRET, ADMIN_PASSWORD: SHORT_13, ADMIN_PASSWORD_SCRYPT_HASH: undefined },
    () => {
      const status = getAdminEnvStatus();
      assert.equal(status.ok, false);
      assert.ok(status.errors.some((e) => e.includes("minim 16")));
      assert.equal(status.errors.join(" ").includes(SHORT_13), false, "Errors must never echo secret values");
    }
  );
  withEnv(
    { NODE_ENV: "production", NEXT_PHASE: "phase-production-build", ADMIN_SECRET: undefined, ADMIN_PASSWORD: undefined, ADMIN_PASSWORD_SCRYPT_HASH: undefined },
    () => assert.equal(getAdminEnvStatus().ok, true, "Build phase must not require admin secrets")
  );
});

test("[FIX-09] CNP mask keeps only the last 3 digits; non-matching values are fully masked", () => {
  assert.equal(maskCnp("1890101290016"), "**********016");
  assert.equal(maskCnp("1890101290016").includes("189"), false, "Sex/century/birth date must not leak");
  for (const weird of ["", "123", "0890101290016", "9890101290016", "1890101290016 ", "18901012900161", "abc1890101290016", "189-010-129-0016"]) {
    assert.equal(maskCnp(weird), CNP_FULLY_MASKED, `Value must be fully masked: ${JSON.stringify(weird)}`);
  }
  assert.equal(maskCnp(undefined), CNP_FULLY_MASKED);

  withEnv({ PII_ENCRYPTION_KEY: STUB_PII_KEY }, () => {
    const legacyPlain = "LEGACY-0722123456";
    const rows = mapAndDecryptFormular230Rows([
      {
        id: "f230-legacy",
        created_at: "2026-11-20T10:00:00Z",
        last_name: "Pop",
        first_name: "Ana",
        cnp: legacyPlain,
        email: "a@example.ro",
        phone: "0722000000",
        address: "Str. X 1",
        city: "Ploiești",
        county: "Prahova",
        signature_data_url: encryptPII("data:image/png;base64,AAAA"),
        distribute_for_2_years: true,
        consent_borderou: true,
        status: "inregistrat",
      },
    ]);
    assert.equal(rows[0].cnp, CNP_FULLY_MASKED, "Legacy/unexpected plaintext must never be listed in clear");
  });
});

// ---------------------------------------------------------------------------
// SEC-002: KV non-2xx = fail-closed în producție
// ---------------------------------------------------------------------------
const KV_ENV = {
  KV_REST_API_URL: "https://kv.stub.invalid",
  KV_REST_API_TOKEN: "kv-token-stub",
  UPSTASH_REDIS_REST_URL: undefined,
  UPSTASH_REDIS_REST_TOKEN: undefined,
};

async function withFetch(handler, fn) {
  const prev = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, body: init?.body ? String(init.body) : "" });
    return handler(url, init);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = prev;
  }
}

async function withEnvAsync(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) {
    prev[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("[FIX-05a] Rate limiter: KV 401/429/5xx/malformed => blocked (degraded) in production, memory fallback in dev", async () => {
  const { checkRateLimitAsync } = await import("../src/lib/rateLimit.ts");

  for (const status of [401, 429, 500, 503]) {
    await withEnvAsync({ ...KV_ENV, NODE_ENV: "production" }, () =>
      withFetch(() => jsonRes({ error: "nope" }, status), async () => {
        const rl = await checkRateLimitAsync(`t-kv-${status}`, 5, 60_000);
        assert.equal(rl.allowed, false, `KV ${status} must fail closed in production`);
        assert.equal(rl.degraded, true);
      })
    );
  }

  await withEnvAsync({ ...KV_ENV, NODE_ENV: "production" }, () =>
    withFetch(() => jsonRes({ not: "an array" }), async () => {
      const rl = await checkRateLimitAsync("t-kv-malformed", 5, 60_000);
      assert.equal(rl.allowed, false);
      assert.equal(rl.degraded, true);
    })
  );

  await withEnvAsync({ ...KV_ENV, NODE_ENV: "production" }, () =>
    withFetch(() => jsonRes([{ result: 1 }, { result: 1 }, { result: 59_000 }]), async () => {
      const rl = await checkRateLimitAsync("t-kv-ok", 5, 60_000);
      assert.equal(rl.allowed, true);
      assert.equal(rl.degraded, undefined);
    })
  );

  await withEnvAsync({ ...KV_ENV, NODE_ENV: "test" }, () =>
    withFetch(() => jsonRes({ error: "down" }, 500), async () => {
      const rl = await checkRateLimitAsync("t-kv-dev", 5, 60_000);
      assert.equal(rl.allowed, true, "Dev/test falls back to the in-memory limiter");
    })
  );
});

test("[FIX-05b] Session revocation check: KV non-2xx => treated as revoked in production", async () => {
  const auth = await import("../src/lib/auth.ts");
  await withEnvAsync(
    { ...KV_ENV, NODE_ENV: "test", ADMIN_SECRET: STUB_ADMIN_SECRET, ADMIN_PASSWORD: LONG_OK, ADMIN_PASSWORD_SCRYPT_HASH: undefined },
    async () => {
      const token = auth.createSessionToken();
      for (const status of [401, 429, 500]) {
        await withEnvAsync({ NODE_ENV: "production" }, () =>
          withFetch(() => jsonRes({ error: "x" }, status), async () => {
            assert.equal(await auth.isSessionTokenRevokedAsync(token), true, `KV ${status} must deny in production`);
          })
        );
      }
      await withEnvAsync({ NODE_ENV: "production" }, () =>
        withFetch(() => jsonRes([{ result: null }]), async () => {
          assert.equal(await auth.isSessionTokenRevokedAsync(token), false, "Healthy KV, not revoked => allowed");
        })
      );
      await withFetch(() => jsonRes({ error: "x" }, 500), async () => {
        assert.equal(await auth.isSessionTokenRevokedAsync(token), false, "Dev keeps local-only fallback");
      });
    }
  );
});

test("[FIX-05c] readyz reports 503 degraded (not 429) when KV is down", async () => {
  const readyz = await import("../src/app/api/readyz/route.ts");
  await withEnvAsync({ ...KV_ENV, NODE_ENV: "production" }, () =>
    withFetch(() => jsonRes({ error: "down" }, 503), async () => {
      const res = await readyz.GET(new Request("https://www.viziuneurbanaploiesti.ro/api/readyz"));
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.status, "degraded");
      assert.equal(body.reason, "rate_limit_store_unavailable");
    })
  );
});

// ---------------------------------------------------------------------------
// MED-1: login limiter numără doar eșecurile, reset la succes, fără lockout global
// ---------------------------------------------------------------------------
function loginReq(ip, password) {
  return new Request("https://www.viziuneurbanaploiesti.ro/api/admin/auth", {
    method: "POST",
    headers: {
      host: "www.viziuneurbanaploiesti.ro",
      origin: "https://www.viziuneurbanaploiesti.ro",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "x-real-ip": ip,
    },
    body: JSON.stringify({ action: "login", password }),
  });
}

test("[FIX-04a] computeProgressiveDelayMs: zero below threshold, linear and capped above", async () => {
  const { computeProgressiveDelayMs } = await import("../src/lib/rateLimit.ts");
  assert.equal(computeProgressiveDelayMs(0), 0);
  assert.equal(computeProgressiveDelayMs(29), 0);
  assert.equal(computeProgressiveDelayMs(30), 100);
  assert.equal(computeProgressiveDelayMs(35), 600);
  assert.equal(computeProgressiveDelayMs(10_000), 3_000);
});

test("[FIX-04b] Admin login: failures-only per IP, reset on success, global failures delay but never lock out", async () => {
  const auth = await import("../src/app/api/admin/auth/route.ts");
  await withEnvAsync(
    {
      NODE_ENV: "test",
      KV_REST_API_URL: undefined,
      KV_REST_API_TOKEN: undefined,
      UPSTASH_REDIS_REST_URL: undefined,
      UPSTASH_REDIS_REST_TOKEN: undefined,
      ADMIN_SECRET: STUB_ADMIN_SECRET,
      ADMIN_PASSWORD: LONG_OK,
      ADMIN_PASSWORD_SCRYPT_HASH: undefined,
      TRUST_CLOUDFLARE_PROXY: undefined,
    },
    async () => {
      const ip = "203.0.113.77";
      for (let i = 0; i < 4; i++) {
        assert.equal((await auth.POST(loginReq(ip, "wrong-password"))).status, 401);
      }
      assert.equal((await auth.POST(loginReq(ip, LONG_OK))).status, 200, "Success within budget");
      // Contorul a fost resetat de succes: din nou 5 eșecuri permise, al 6-lea blocat.
      for (let i = 0; i < 5; i++) {
        assert.equal((await auth.POST(loginReq(ip, "wrong-password"))).status, 401, `failure ${i + 1} after reset`);
      }
      assert.equal((await auth.POST(loginReq(ip, LONG_OK))).status, 429, "6th attempt after 5 failures is blocked");

      // Atac distribuit: 35 de eșecuri de pe IP-uri distincte nu blochează un login corect (doar îl întârzie).
      for (let i = 0; i < 35; i++) {
        await auth.POST(loginReq(`198.51.100.${i + 1}`, "wrong-password"));
      }
      const started = Date.now();
      const ok = await auth.POST(loginReq("192.0.2.200", LONG_OK));
      assert.equal(ok.status, 200, "Global failures must not lock out the legitimate admin");
      assert.ok(Date.now() - started >= 500, "Progressive delay must apply above the global failure threshold");
    }
  );
});

// ---------------------------------------------------------------------------
// HIGH-2 / SEC-004: endpoint admin auditat pentru CNP complet (borderou ANAF, Formular 230 tipărit)
// ---------------------------------------------------------------------------
const VALID_CNP = "1890101290016";
const ADMIN_TEST_ENV = {
  NODE_ENV: "test",
  KV_REST_API_URL: undefined,
  KV_REST_API_TOKEN: undefined,
  UPSTASH_REDIS_REST_URL: undefined,
  UPSTASH_REDIS_REST_TOKEN: undefined,
  ADMIN_SECRET: STUB_ADMIN_SECRET,
  ADMIN_PASSWORD: LONG_OK,
  ADMIN_PASSWORD_SCRYPT_HASH: undefined,
  PII_ENCRYPTION_KEY: STUB_PII_KEY,
};

function captureConsole() {
  const lines = [];
  const orig = { info: console.info, warn: console.warn, error: console.error, log: console.log };
  for (const k of Object.keys(orig)) console[k] = (...args) => lines.push(args.map(String).join(" "));
  return { lines, restore: () => Object.assign(console, orig) };
}

function piiReq(body, { cookie, origin = true } = {}) {
  return new Request("https://www.viziuneurbanaploiesti.ro/api/admin/formular-230/pii", {
    method: "POST",
    headers: {
      host: "www.viziuneurbanaploiesti.ro",
      ...(origin ? { origin: "https://www.viziuneurbanaploiesti.ro", "sec-fetch-site": "same-origin" } : {}),
      "content-type": "application/json",
      "x-real-ip": "203.0.113.150",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("[FIX-02] PII endpoint: CSRF + auth + no-store + per-record audit without CNP; export returns CNP only; own rate limit", async () => {
  const route = await import("../src/app/api/admin/formular-230/pii/route.ts");
  const auth = await import("../src/lib/auth.ts");

  await withEnvAsync(ADMIN_TEST_ENV, async () => {
    const sigPng = "data:image/png;base64,iVBORw0KGgo=";
    const encCnp = encryptPII(VALID_CNP);
    const encSig = encryptPII(sigPng);
    const cookie = `${auth.SESSION_COOKIE_NAME}=${auth.createSessionToken()}`;

    const handler = (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/rest/v1/formulare_230")) {
        const select = u.searchParams.get("select") || "";
        const row = { id: "f230-a", cnp: encCnp };
        if (select.includes("signature_data_url")) row.signature_data_url = encSig;
        return jsonRes([row]);
      }
      if (u.pathname.endsWith("/rest/v1/pii_access_log") && init?.method === "POST") {
        return new Response(null, { status: 201 });
      }
      return jsonRes({ message: "unexpected" }, 500);
    };

    await withFetch(handler, async (calls) => {
      assert.equal((await route.POST(piiReq({ mode: "record", id: "f230-a" }, { cookie, origin: false }))).status, 403);
      assert.equal((await route.POST(piiReq({ mode: "record", id: "f230-a" }))).status, 401);
      assert.equal(calls.length, 0, "No DB access before CSRF/auth checks pass");

      const cap = captureConsole();
      let res;
      try {
        res = await route.POST(piiReq({ mode: "record", id: "f230-a" }, { cookie }));
      } finally {
        cap.restore();
      }
      assert.equal(res.status, 200);
      assert.match(res.headers.get("cache-control") || "", /private, no-store/);
      const body = await res.json();
      assert.equal(body.records[0].cnp, VALID_CNP, "Full CNP for the printed Formular 230");
      assert.equal(body.records[0].signatureDataUrl, sigPng);

      const accessLogs = cap.lines.filter((l) => l.includes("formular_230_pii_access"));
      assert.equal(accessLogs.length, 2, "One audit line per record and field");
      assert.ok(accessLogs.every((l) => l.includes("f230-a") && l.includes("formular_230_print")));
      assert.equal(cap.lines.some((l) => l.includes(VALID_CNP)), false, "CNP must never appear in logs");

      const auditInsert = calls.find((c) => c.url.includes("/rest/v1/pii_access_log"));
      assert.ok(auditInsert, "Audit row persisted");
      assert.equal(auditInsert.body.includes(VALID_CNP), false, "Audit table receives no CNP");
      assert.equal(auditInsert.body.includes(sigPng), false);

      calls.length = 0;
      const exp = await route.POST(piiReq({ mode: "export", ids: ["f230-a"] }, { cookie }));
      assert.equal(exp.status, 200);
      const expBody = await exp.json();
      assert.equal(expBody.records[0].cnp, VALID_CNP, "Borderou export gets the full CNP");
      assert.equal("signatureDataUrl" in expBody.records[0], false, "Export never decrypts signatures");
      const selectCall = calls.find((c) => c.url.includes("/rest/v1/formulare_230"));
      assert.equal(new URL(selectCall.url).searchParams.get("select"), "id,cnp");

      for (let i = 0; i < 4; i++) {
        assert.equal((await route.POST(piiReq({ mode: "export", ids: ["f230-a"] }, { cookie }))).status, 200);
      }
      assert.equal(
        (await route.POST(piiReq({ mode: "export", ids: ["f230-a"] }, { cookie }))).status,
        429,
        "Export has its own rate limit (5/hour)"
      );
    });
  });
});

test("[FIX-02b] Admin UI: borderou CSV and printed form use the audited endpoint, not list data", () => {
  const page = fs.readFileSync(path.join(projectRoot, "src", "app", "admin", "page.tsx"), "utf8");
  assert.ok(page.includes('"/api/admin/formular-230/pii"'));
  assert.ok(page.includes("escapeCsv(cnpById.get(item.id)"), "CSV must use full CNP from the endpoint");
  assert.equal(page.includes("escapeCsv(item.cnp)"), false, "CSV must not use masked list CNP");
  assert.ok(page.includes("openF230Preview(item)"), "Preview must fetch full PII on demand");
});

test("[FIX-03] Admin list never selects or decrypts signatures (on-demand only via audited path)", async () => {
  const db = await import("../src/lib/db.ts");
  assert.equal(db.FORMULAR_230_LIST_COLUMNS.includes("signature_data_url"), false);

  await withEnvAsync(ADMIN_TEST_ENV, async () => {
    const encSig = encryptPII("data:image/png;base64,iVBORw0KGgo=");
    await withFetch(
      (url) => {
        const u = new URL(url);
        assert.equal((u.searchParams.get("select") || "").includes("signature_data_url"), false);
        return jsonRes([
          {
            id: "f230-list",
            created_at: "2026-11-20T10:00:00Z",
            last_name: "Pop",
            first_name: "Ana",
            initiala_tata: null,
            cnp: encryptPII(VALID_CNP),
            email: "a@example.ro",
            phone: "0722000000",
            address: "Str. X 1",
            city: "Ploiești",
            county: "Prahova",
            signature_data_url: encSig, // chiar dacă ar sosi, nu se decriptează
            distribute_for_2_years: true,
            consent_borderou: true,
            status: "inregistrat",
          },
        ]);
      },
      async (calls) => {
        const cap = captureConsole();
        let list;
        try {
          list = await db.fetchFormulare230();
        } finally {
          cap.restore();
        }
        assert.equal(calls.length, 1);
        assert.equal(list.length, 1);
        assert.equal(list[0].signatureDataUrl, "");
        assert.equal(list[0].cnp, "**********016");
        assert.equal(cap.lines.some((l) => l.includes("formular_230_pii_access")), false, "Listing is not a PII access");
      }
    );
  });
});

// ---------------------------------------------------------------------------
// SEC-003 / MED-2: email cetățean fără date controlate de atacator; plafoane în KV (fail-closed prod)
// ---------------------------------------------------------------------------
const EMAIL_ENV_BASE = {
  RESEND_API_KEY: "re_test_stub",
  NOTIFICATION_FROM_EMAIL: undefined,
  KV_REST_API_URL: undefined,
  KV_REST_API_TOKEN: undefined,
  UPSTASH_REDIS_REST_URL: undefined,
  UPSTASH_REDIS_REST_TOKEN: undefined,
};

test("[FIX-06a] Citizen email body uses a fixed greeting and never includes submitter-controlled name", async () => {
  const email = await import("../src/lib/email.ts");
  const src = fs.readFileSync(path.join(projectRoot, "src", "lib", "email.ts"), "utf8");
  assert.equal(src.includes("recipientName"), false, "recipientName must be gone from the citizen email path");

  await withEnvAsync({ ...EMAIL_ENV_BASE, NODE_ENV: "test" }, () =>
    withFetch(() => jsonRes({ id: "email_1" }), async (calls) => {
      const evilName = '<a href="https://phish.example">Câștigați 1000 lei</a>';
      const ok = await email.sendCitizenConfirmation({
        toEmail: "victim1@example.ro",
        registrationNumber: "VUP-F230-ABC123",
        type: "formular_230",
        clientIp: "203.0.113.201",
        recipientName: evilName, // câmp vechi: trebuie ignorat complet
      });
      assert.equal(ok, true);
      const resend = calls.find((c) => c.url === "https://api.resend.com/emails");
      assert.ok(resend);
      const html = JSON.parse(resend.body).html;
      assert.ok(html.includes("Bună ziua,"));
      assert.equal(html.includes("phish.example"), false);
      assert.equal(html.includes("Câștigați"), false);
    })
  );
});

test("[FIX-06b] Production without KV: citizen email is not sent (fail-closed cap)", async () => {
  const email = await import("../src/lib/email.ts");
  await withEnvAsync({ ...EMAIL_ENV_BASE, NODE_ENV: "production" }, () =>
    withFetch(() => jsonRes({ id: "x" }), async (calls) => {
      const ok = await email.sendCitizenConfirmation({
        toEmail: "victim2@example.ro",
        registrationNumber: "VUP-1",
        type: "audit_request",
        clientIp: "203.0.113.202",
      });
      assert.equal(ok, false);
      assert.equal(calls.length, 0, "No Resend call when the distributed cap is unavailable");
    })
  );
});

// Rulat înaintea FIX-06c: acela oglindește contoare KV în store-ul local al procesului.
test("[FIX-06d] Per-recipient-domain and per-IP caps (dev fallback store)", async () => {
  const email = await import("../src/lib/email.ts");
  await withEnvAsync({ ...EMAIL_ENV_BASE, NODE_ENV: "test" }, async () => {
    for (let i = 0; i < email.CITIZEN_EMAIL_LIMITS.perRecipientDomainDaily; i++) {
      const r = await email.checkCitizenEmailCaps(`user${i}@flood-domain.example`, `192.0.2.${(i % 200) + 1}`);
      assert.equal(r.allowed, true, `domain send ${i + 1}`);
    }
    const blocked = await email.checkCitizenEmailCaps("another@flood-domain.example", "192.0.2.250");
    assert.deepEqual(blocked, { allowed: false, reason: "domain" });

    for (let i = 0; i < email.CITIZEN_EMAIL_LIMITS.perIpHourly; i++) {
      assert.equal((await email.checkCitizenEmailCaps(`ip${i}@d${i}.example`, "198.51.100.99")).allowed, true);
    }
    assert.deepEqual(await email.checkCitizenEmailCaps("ipx@dx.example", "198.51.100.99"), { allowed: false, reason: "ip" });
  });
});

test("[FIX-06c] Production with KV: global daily cap and KV errors block sending", async () => {
  const email = await import("../src/lib/email.ts");
  const kvEnv = { ...EMAIL_ENV_BASE, NODE_ENV: "production", KV_REST_API_URL: "https://kv.stub.invalid", KV_REST_API_TOKEN: "kv-token-stub" };

  await withEnvAsync(kvEnv, () =>
    withFetch(
      (url, init) => {
        if (url.startsWith("https://kv.stub.invalid")) {
          const isGlobal = String(init?.body || "").includes("email-citizen:global:");
          return jsonRes([{ result: isGlobal ? 201 : 1 }, { result: 1 }, { result: 3_600_000 }]);
        }
        return jsonRes({ id: "x" });
      },
      async (calls) => {
        const ok = await email.sendCitizenConfirmation({ toEmail: "v3@example.ro", registrationNumber: "R", type: "formular_230", clientIp: "198.51.100.3" });
        assert.equal(ok, false, "Global daily cap (200) reached in KV => not sent");
        assert.equal(calls.some((c) => c.url.includes("resend.com")), false);
      }
    )
  );

  await withEnvAsync(kvEnv, () =>
    withFetch(
      (url) => (url.startsWith("https://kv.stub.invalid") ? jsonRes({ error: "rate limited" }, 429) : jsonRes({ id: "x" })),
      async (calls) => {
        const ok = await email.sendCitizenConfirmation({ toEmail: "v4@example.ro", registrationNumber: "R", type: "formular_230", clientIp: "198.51.100.4" });
        assert.equal(ok, false, "KV 429 => fail-closed, no email");
        assert.equal(calls.some((c) => c.url.includes("resend.com")), false);
      }
    )
  );
});

// ---------------------------------------------------------------------------
// SEC-006: validare IHDR strictă (unsigned, dimensiuni > 0, lungime 13, tip IHDR)
// ---------------------------------------------------------------------------
function pngDataUrl({ width = 120, height = 60, ihdrLen = 13, ihdrType = "IHDR", truncateTo } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width >>> 0, 0);
  data.writeUInt32BE(height >>> 0, 4);
  data[8] = 8;
  data[9] = 6;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(ihdrLen >>> 0, 0);
  const chunk = (type, payload) => {
    const l = Buffer.alloc(4);
    l.writeUInt32BE(payload.length, 0);
    return Buffer.concat([l, Buffer.from(type, "latin1"), payload, Buffer.alloc(4)]);
  };
  let full = Buffer.concat([
    sig,
    len,
    Buffer.from(ihdrType, "latin1"),
    data,
    Buffer.alloc(4),
    chunk("IDAT", Buffer.alloc(80, 0xaa)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  if (truncateTo !== undefined) full = full.subarray(0, truncateTo);
  return `data:image/png;base64,${full.toString("base64")}`;
}

test("[FIX-07] PNG signature IHDR: unsigned dims, non-zero, exact length 13, type IHDR, no truncation", async () => {
  const { isValidPngSignatureDataUrl } = await import("../src/lib/security-utils.ts");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl()), true, "control: valid 120x60");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ width: 2000, height: 1000 })), true, "max bounds inclusive");

  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ width: 0xffffffff })), false, "0xFFFFFFFF width (was negative when signed)");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ height: 0xffffffff })), false, "0xFFFFFFFF height");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ width: 0x80000000 })), false, "0x80000000 width");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ width: 0 })), false, "zero width");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ height: 0 })), false, "zero height");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ width: 2001 })), false, "width over cap");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ ihdrLen: 12 })), false, "IHDR length 12");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ ihdrLen: 0xffffffff })), false, "IHDR length 0xFFFFFFFF");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ ihdrType: "IHDX" })), false, "wrong chunk type");
  assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ ihdrType: "ihdr" })), false, "lowercase chunk type");
  // Fișiere trunchiate (base64 corect): înainte de dimensiuni, în mijlocul IHDR, înainte de CRC.
  for (const cut of [16, 20, 24, 29, 32]) {
    assert.equal(isValidPngSignatureDataUrl(pngDataUrl({ truncateTo: cut })), false, `truncated at ${cut} bytes`);
  }
});

// ---------------------------------------------------------------------------
// SEC-007: ADMIN_SECRET scurt refuzat în dev fără ALLOW_INSECURE_DEV_SECRETS=1
// ---------------------------------------------------------------------------
test("[FIX-08] Short ADMIN_SECRET (<32) is rejected in dev unless ALLOW_INSECURE_DEV_SECRETS=1; documented in .env.example", async () => {
  const auth = await import("../src/lib/auth.ts");
  const base = { NODE_ENV: "development", ADMIN_SECRET: "too-short-secret", ADMIN_PASSWORD: LONG_OK, ADMIN_PASSWORD_SCRYPT_HASH: undefined };

  withEnv({ ...base, ALLOW_INSECURE_DEV_SECRETS: undefined }, () => {
    assert.throws(() => auth.createSessionToken(), /ADMIN_SECRET are sub 32/);
  });
  withEnv({ ...base, ALLOW_INSECURE_DEV_SECRETS: "1" }, () => {
    const token = auth.createSessionToken();
    assert.equal(auth.verifySessionToken(token), true, "Explicit opt-in allows local debugging");
  });
  withEnv({ ...base, ADMIN_SECRET: STUB_ADMIN_SECRET, ALLOW_INSECURE_DEV_SECRETS: undefined }, () => {
    assert.equal(auth.verifySessionToken(auth.createSessionToken()), true, "32+ char secret works without opt-in");
  });

  const example = fs.readFileSync(path.join(projectRoot, ".env.example"), "utf8");
  for (const name of ["ALLOW_INSECURE_DEV_SECRETS", "ADMIN_SECRET", "ADMIN_PASSWORD_SCRYPT_HASH", "PII_ENCRYPTION_KEY", "KV_REST_API_URL"]) {
    assert.match(example, new RegExp(`^${name}=$`, "m"), `${name} documented without a value`);
  }
});

test("[FIX-10] Zero-secret build check: build-phase test env carries no admin secrets", () => {
  const src = fs.readFileSync(path.join(projectRoot, "tests", "security-regression.test.mjs"), "utf8");
  const start = src.indexOf("[VUP-SEC-011]");
  const buildBlock = src.slice(start, src.indexOf("missingKeyResult", start));
  assert.ok(buildBlock.includes('NEXT_PHASE: "phase-production-build"'));
  for (const name of ["ADMIN_PASSWORD", "ADMIN_PASSWORD_SCRYPT_HASH", "ADMIN_SECRET", "PII_ENCRYPTION_KEY", "SUPABASE_SERVICE_ROLE_KEY"]) {
    assert.equal(new RegExp(`\\b${name}:`).test(buildBlock), false, `build-phase harness must not set ${name}`);
  }
  const ci = fs.readFileSync(path.join(projectRoot, "..", ".github", "workflows", "ci.yml"), "utf8");
  assert.ok(ci.includes("npm run build"), "CI keeps the zero-secret production build step");
  assert.equal(/ADMIN_PASSWORD|ADMIN_SECRET|PII_ENCRYPTION_KEY|secrets\./.test(ci), false, "CI build must run without secrets");
});
