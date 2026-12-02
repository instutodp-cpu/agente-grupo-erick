-- Manual rollback of 057 only. Not part of the forward migration sequence.
-- Restores the exact SELECT and options (security_barrier) from 056 without
-- dropping the view or its grants; the final check aborts on any deviation.
-- Keep the seller feature disabled throughout rollback and verification.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5s';
DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='hermes_history' AND c.relname='monthly_seller_activity_v1'
      AND c.relkind='v' AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
  ) THEN
    RAISE EXCEPTION 'seller_view_missing_or_owner_mismatch';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname='hermes_history_reader'
      AND NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb
        OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'hermes_history_reader com atributos inesperados';
  END IF;
END
$guard$;

CREATE OR REPLACE VIEW hermes_history.monthly_seller_activity_v1 WITH (security_barrier = true) AS
WITH raw AS MATERIALIZED (
  SELECT
    NULLIF(btrim(data_da_venda::text), '') AS date_text,
    NULLIF(btrim(lojaorigem::text), '') AS raw_store,
    NULLIF(btrim(vendedor::text), '') AS seller_code,
    lower(NULLIF(btrim(cancelado::text), '')) AS cancelled_text,
    NULLIF(btrim(valor_pago::text), '') AS paid_text
  FROM softcom_import.cadastro_de_vendas
),
-- Parse each distinct imported date once, not once per sale/aggregate.
-- MATERIALIZED is query-local evaluation, not a persisted materialized view.
normalized AS MATERIALIZED (
  SELECT date_text,
    CASE
      WHEN date_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([ T].*)?$'
        THEN replace(left(date_text, 10), '-', '')
      WHEN date_text ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}([ T].*)?$'
        THEN substr(date_text, 7, 4) || substr(date_text, 4, 2) || substr(date_text, 1, 2)
      ELSE NULL
    END AS ymd
  FROM (SELECT DISTINCT date_text FROM raw WHERE date_text IS NOT NULL) dates
),
parts AS (
  SELECT date_text, ymd,
    NULLIF(substr(ymd, 1, 4), '')::int AS year_number,
    NULLIF(substr(ymd, 5, 2), '')::int AS month_number,
    NULLIF(substr(ymd, 7, 2), '')::int AS day_number
  FROM normalized
),
parsed AS MATERIALIZED (
  SELECT date_text,
    CASE
      WHEN ymd IS NULL THEN NULL::date
      WHEN year_number NOT BETWEEN 2000 AND extract(year FROM current_date)::int THEN NULL::date
      WHEN month_number NOT BETWEEN 1 AND 12 THEN NULL::date
      WHEN day_number NOT BETWEEN 1 AND extract(day FROM (
        make_date(year_number, month_number, 1) + interval '1 month' - interval '1 day'
      ))::int THEN NULL::date
      WHEN make_date(year_number, month_number, day_number) > current_date THEN NULL::date
      ELSE make_date(year_number, month_number, day_number)
    END AS sale_day
  FROM parts
),
valid AS (
  SELECT
    sale_day,
    raw_store,
    seller_code,
    coalesce(cancelled_text IN ('true', '1', 'sim', 's'), false) AS cancelled,
    CASE
      WHEN paid_text IS NULL THEN 0::numeric
      WHEN paid_text ~ '^-?[0-9]+([.,][0-9]{1,2})?$'
        THEN replace(paid_text, ',', '.')::numeric
      ELSE NULL
    END AS paid_amount
  FROM raw JOIN parsed USING (date_text)
  WHERE sale_day IS NOT NULL
    AND raw_store IN (
      'CALCADOS',
      'SIRINHAEM',
      'MAGAZINE',
      'SPORTS-(DESATIVADO)',
      'ERICK SPORTS',
      'VARIEDADES'
    )
    AND seller_code ~ '^[0-9]+$'
)
SELECT
  to_char(date_trunc('month', sale_day), 'YYYY-MM')::text AS month,
  raw_store::text AS raw_store,
  seller_code::text AS seller_code,
  ('Código ' || seller_code)::text AS seller_label,
  count(*)::bigint AS registered,
  count(*) FILTER (WHERE cancelled)::bigint AS cancelled,
  count(*) FILTER (WHERE NOT cancelled)::bigint AS noncancelled,
  coalesce(sum(paid_amount) FILTER (WHERE NOT cancelled), 0)::numeric(18,2)
    AS valor_pago_noncancelled_sum,
  max(to_char(sale_day, 'YYYY-MM-DD'))::text AS last_day
FROM valid
GROUP BY 1, 2, 3, 4;

-- Final check inside the same transaction: anything unexpected aborts it,
-- so a wrong ACL, owner or option is never committed.
DO $verify$
DECLARE
  v CONSTANT regclass := 'hermes_history.monthly_seller_activity_v1'::regclass;
  reader CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = 'hermes_history_reader');
BEGIN
  IF (SELECT relowner FROM pg_class WHERE oid = v) <>
     (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'monthly_seller_activity_v1: dono diferente do papel que aplica';
  END IF;
  IF NOT coalesce((SELECT 'security_barrier=true' = ANY (reloptions) FROM pg_class WHERE oid = v), false) THEN
    RAISE EXCEPTION 'monthly_seller_activity_v1: security_barrier ausente';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = v AND a.grantee <> c.relowner
      AND (a.grantee <> reader OR a.privilege_type <> 'SELECT' OR a.is_grantable)
  ) THEN
    RAISE EXCEPTION 'monthly_seller_activity_v1: concessão inesperada na ACL (só o dono e SELECT para hermes_history_reader)';
  END IF;
  IF NOT has_table_privilege('hermes_history_reader', v, 'SELECT') THEN
    RAISE EXCEPTION 'monthly_seller_activity_v1: hermes_history_reader sem SELECT';
  END IF;
  IF has_table_privilege('hermes_history_reader', 'softcom_import.cadastro_de_vendas', 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
END
$verify$;

COMMIT;
