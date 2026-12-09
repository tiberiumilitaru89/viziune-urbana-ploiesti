-- =============================================================================
-- Migrație: jurnal persistent de acces PII (Formulare 230) — HIGH-2 / SEC-004
-- Fișier NEAPLICAT automat. Se rulează manual (SQL editor / supabase db push) de către operator.
-- Nu conține și nu stochează valori PII: doar id înregistrare, câmp, scop, actor pseudonim.
--
-- Ordine deploy:
--   1. Aplicați această migrație în Supabase (proiectul de producție) — aditivă, fără impact pe date.
--   2. Deploy cod (branch fix/security-remediation-followup). Codul scrie best-effort în tabel;
--      dacă migrația lipsește, accesul funcționează și se loghează `pii_access_log_persist_failed`
--      (auditul rămâne doar în logurile structurate `formular_230_pii_access`).
--
-- Verificare post-aplicare (read-only):
--   SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.pii_access_log'::regclass;
--     -- așteptat: true, true
--   SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'pii_access_log';
--     -- așteptat: 0 (acces doar service_role, care ocolește RLS)
--   SELECT has_table_privilege('anon', 'public.pii_access_log', 'SELECT'),
--          has_table_privilege('authenticated', 'public.pii_access_log', 'SELECT');
--     -- așteptat: false, false
--
-- Rollback vs Roll-Forward:
--   Roll-forward preferat (tabel aditiv, append-only). Rollback distruge jurnalul de audit și
--   necesită aprobare explicită + export prealabil:
--     -- BEGIN; DROP TABLE IF EXISTS public.pii_access_log; COMMIT;
--   Codul tolerează lipsa tabelului (best-effort), deci rollback-ul NU necesită redeploy.
-- =============================================================================

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.formulare_230') IS NULL THEN
    RAISE EXCEPTION 'Precondiție eșuată: public.formulare_230 nu există.';
  END IF;

  IF to_regclass('public.pii_access_log') IS NOT NULL THEN
    -- Idempotență: tabelul există deja; verificăm coloanele așteptate.
    IF (
      SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'pii_access_log'
        AND column_name IN ('id', 'created_at', 'record_id', 'field', 'purpose', 'actor', 'correlation_id')
    ) <> 7 THEN
      RAISE EXCEPTION 'Precondiție eșuată: public.pii_access_log există cu altă schemă.';
    END IF;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS public.pii_access_log (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  record_id      TEXT NOT NULL CHECK (char_length(record_id) BETWEEN 1 AND 120),
  field          TEXT NOT NULL CHECK (field IN ('cnp', 'signatureDataUrl')),
  purpose        TEXT NOT NULL CHECK (purpose IN ('anaf_borderou_export', 'formular_230_print')),
  actor          TEXT NOT NULL CHECK (char_length(actor) BETWEEN 1 AND 80),
  correlation_id TEXT NOT NULL CHECK (char_length(correlation_id) BETWEEN 1 AND 128)
);

CREATE INDEX IF NOT EXISTS pii_access_log_record_idx ON public.pii_access_log (record_id, created_at DESC);
CREATE INDEX IF NOT EXISTS pii_access_log_created_idx ON public.pii_access_log (created_at DESC);

-- Default-deny: RLS activ + forțat, zero politici => doar service_role (server) poate scrie/citi.
ALTER TABLE public.pii_access_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pii_access_log FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.pii_access_log FROM anon, authenticated;

COMMENT ON TABLE public.pii_access_log IS
  'Audit acces PII Formulare 230 (fără valori PII). Append-only din aplicație; retenție conform politicii GDPR.';

COMMIT;
