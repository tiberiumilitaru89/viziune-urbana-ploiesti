/**
 * Validare de mediu (env) — LAZY și scoped pe domenii.
 *
 * Incident 2026-12-09: validarea admin rula la încărcarea modulului (importat transitiv de
 * `lib/supabase.ts`), astfel încât un ADMIN_PASSWORD prea scurt a doborât TOATE rutele
 * (inclusiv formularele publice și /api/readyz) cu 500 la boot.
 *
 * Design curent:
 * - Importul acestui modul NU are efecte secundare (zero parse la load).
 * - Secretele administrative (ADMIN_SECRET, ADMIN_PASSWORD / ADMIN_PASSWORD_SCRYPT_HASH) sunt
 *   validate doar pe căile admin/auth prin `getAdminEnvStatus()` / `assertAdminEnv()`.
 *   Fail-closed: dacă sunt invalide, autentificarea admin refuză (503) și sesiunile sunt respinse.
 * - Secretele necesare rutelor publice sunt validate la locul de utilizare
 *   (`lib/supabase.ts` pentru SUPABASE_*, `lib/pii-crypto.ts` pentru PII_ENCRYPTION_KEY).
 */

export function isBuildPhase(): boolean {
  return process.env.NEXT_PHASE === "phase-production-build";
}

function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === "production" && !isBuildPhase();
}

export const MIN_ADMIN_SECRET_LENGTH = 32;
export const MIN_PRODUCTION_ADMIN_PASSWORD_LENGTH = 16;
export const MAX_ADMIN_PASSWORD_LENGTH = 128;

/** Limite format scrypt — folosite și de verificatorul din `lib/auth.ts` (sursă unică). */
export const SCRYPT_MIN_SALT_HEX = 32; // 16 octeți
export const SCRYPT_MAX_SALT_HEX = 256; // 128 octeți
export const SCRYPT_MIN_HASH_HEX = 64; // 32 octeți
export const SCRYPT_MAX_HASH_HEX = 256; // 128 octeți (cap anti-DoS pe keylen)

export type ParsedScryptHash = {
  readonly salt: Buffer;
  readonly hash: Buffer;
};

const HEX_REGEX = /^[0-9a-fA-F]+$/;

/**
 * Parsează formatul exact așteptat de verificatorul de login:
 *   `scrypt:<saltHex>:<hashHex>`  (N=16384, r=8, p=1)
 * salt: hex par, 32..256 caractere; hash: hex par, 64..256 caractere.
 * Returnează null pentru orice abatere (fără excepții).
 */
export function parseScryptHash(encoded: string | null | undefined): ParsedScryptHash | null {
  if (typeof encoded !== "string") return null;
  const parts = encoded.trim().split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return null;
  const [, saltHex, hashHex] = parts;
  if (
    !saltHex ||
    !hashHex ||
    !HEX_REGEX.test(saltHex) ||
    !HEX_REGEX.test(hashHex) ||
    saltHex.length % 2 !== 0 ||
    hashHex.length % 2 !== 0 ||
    saltHex.length < SCRYPT_MIN_SALT_HEX ||
    saltHex.length > SCRYPT_MAX_SALT_HEX ||
    hashHex.length < SCRYPT_MIN_HASH_HEX ||
    hashHex.length > SCRYPT_MAX_HASH_HEX
  ) {
    return null;
  }
  return { salt: Buffer.from(saltHex, "hex"), hash: Buffer.from(hashHex, "hex") };
}

export type AdminEnvStatus =
  | { readonly ok: true }
  | { readonly ok: false; readonly errors: readonly string[] };

export class AdminEnvError extends Error {
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    super(`Configurație administrativă invalidă: ${errors.join(" | ")}`);
    this.name = "AdminEnvError";
    this.errors = errors;
  }
}

/**
 * Validează (fără cache — env-ul se poate schimba între teste) configurația necesară
 * DOAR căilor administrative. Mesajele conțin exclusiv NUMELE variabilelor, niciodată valori.
 */
export function getAdminEnvStatus(): AdminEnvStatus {
  const errors: string[] = [];
  const scryptRaw = process.env.ADMIN_PASSWORD_SCRYPT_HASH?.trim() || "";
  const plain = process.env.ADMIN_PASSWORD?.trim() || "";
  const adminSecret = process.env.ADMIN_SECRET?.trim() || "";

  // Format scrypt validat strict în orice mediu: un hash malformat nu poate autentifica niciodată.
  if (scryptRaw && !parseScryptHash(scryptRaw)) {
    errors.push(
      "ADMIN_PASSWORD_SCRYPT_HASH are format invalid (așteptat: scrypt:<salt hex 32-256>:<hash hex 64-256>, N=16384 r=8 p=1)."
    );
  }

  if (plain.length > MAX_ADMIN_PASSWORD_LENGTH) {
    errors.push(`ADMIN_PASSWORD depășește ${MAX_ADMIN_PASSWORD_LENGTH} caractere.`);
  }

  if (isProductionRuntime()) {
    if (adminSecret.length < MIN_ADMIN_SECRET_LENGTH) {
      errors.push(
        `În producție este obligatoriu un ADMIN_SECRET criptografic (minim ${MIN_ADMIN_SECRET_LENGTH} caractere).`
      );
    }
    if (!scryptRaw && !plain) {
      errors.push("În producție este obligatoriu ADMIN_PASSWORD_SCRYPT_HASH sau ADMIN_PASSWORD.");
    } else if (!scryptRaw && plain.length < MIN_PRODUCTION_ADMIN_PASSWORD_LENGTH) {
      errors.push(
        `În producție, ADMIN_PASSWORD trebuie să aibă minim ${MIN_PRODUCTION_ADMIN_PASSWORD_LENGTH} caractere sau folosiți ADMIN_PASSWORD_SCRYPT_HASH.`
      );
    }
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/** Aruncă AdminEnvError dacă configurația admin este invalidă (fail-closed pentru căile admin). */
export function assertAdminEnv(): void {
  const status = getAdminEnvStatus();
  if (!status.ok) {
    throw new AdminEnvError(status.errors);
  }
}
