// Regresii pentru remedierea follow-up (2026-12-10). Zero rețea: fetch este stub-uit.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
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
