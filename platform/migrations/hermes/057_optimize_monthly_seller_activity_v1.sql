-- Follow-up to 056. Review and test in isolation before any authorized rollout.
-- No source flags, raw table, index, owner or grants are changed.
-- The existing view is required; CREATE OR REPLACE preserves its identity/ACL,
-- but REPLACES its options with the WITH clause given here: security_barrier is
-- re-declared (as in 055/056), and the final check below aborts otherwise.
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
WITH
-- A bounded dictionary of valid calendar dates, NOT a business time series.
-- Integer date arithmetic avoids timezone/DST dependence. The INNER JOIN
-- below admits only real source rows; missing months never gain zero rows.
calendar AS MATERIALIZED (
  SELECT keys.date_prefix,
    to_char(d, 'YYYY-MM') AS month,
    to_char(d, 'YYYY-MM-DD') AS sale_day_text
  FROM (
    SELECT date '2000-01-01' + i AS d
    FROM generate_series(0, current_date - date '2000-01-01') AS days(i)
  ) dates
  CROSS JOIN LATERAL (VALUES
    (to_char(d, 'YYYY-MM-DD')),
    (to_char(d, 'DD/MM/YYYY'))
  ) keys(date_prefix)
),
raw AS (
  SELECT
    NULLIF(btrim(data_da_venda::text), '') AS date_text,
    NULLIF(btrim(lojaorigem::text), '') AS raw_store,
    NULLIF(btrim(vendedor::text), '') AS seller_code,
    lower(NULLIF(btrim(cancelado::text), '')) AS cancelled_text,
    NULLIF(btrim(valor_pago::text), '') AS paid_text
  FROM softcom_import.cadastro_de_vendas
),
keyed AS (
  -- Join key: the 10-character date prefix, only when the text is exactly the
  -- date or the date followed by a space or T (as in 056); anything else gives
  -- NULL, which never matches. No selective filter runs before the join, so
  -- the planner's row estimate stays realistic: a hash join, never a nested
  -- loop over the raw table (a filtered query on the view stays bounded).
  SELECT raw.*,
    CASE WHEN length(date_text) = 10 OR substr(date_text, 11, 1) IN (' ', 'T')
      THEN left(date_text, 10) END AS date_key
  FROM raw
),
valid AS (
  SELECT
    calendar.month, calendar.sale_day_text,
    raw_store, seller_code,
    coalesce(cancelled_text IN ('true','1','sim','s'), false) AS cancelled,
    -- A cancelled sale never reaches the cast, whatever the planner does
    -- (it is also left out of the sum below).
    CASE
      WHEN coalesce(cancelled_text IN ('true','1','sim','s'), false) THEN NULL::numeric
      WHEN paid_text IS NULL THEN 0::numeric
      WHEN paid_text ~ '^-?[0-9]+([.,][0-9]{1,2})?$'
        THEN replace(paid_text, ',', '.')::numeric
      ELSE NULL
    END AS paid_amount
  FROM keyed INNER JOIN calendar ON keyed.date_key = calendar.date_prefix
)
SELECT
  month::text AS month,
  raw_store::text AS raw_store,
  seller_code::text AS seller_code,
  ('Código ' || seller_code)::text AS seller_label,
  count(*)::bigint AS registered,
  count(*) FILTER (WHERE cancelled)::bigint AS cancelled,
  count(*) FILTER (WHERE NOT cancelled)::bigint AS noncancelled,
  coalesce(sum(paid_amount) FILTER (WHERE NOT cancelled), 0)::numeric(18,2)
    AS valor_pago_noncancelled_sum,
  max(sale_day_text)::text AS last_day
FROM valid
GROUP BY 1, 2, 3
-- Store allowlist and numeric seller code, applied to the groups: same result
-- as filtering the rows (they are exactly the grouping keys).
HAVING raw_store IN ('CALCADOS', 'SIRINHAEM', 'MAGAZINE',
    'SPORTS-(DESATIVADO)', 'ERICK SPORTS', 'VARIEDADES')
  AND seller_code ~ '^[0-9]+$';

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

-- Rollback: keep sellers disabled and execute the separately reviewed script
-- rollback/057_restore_monthly_seller_activity_v1.sql (definition from 056).
