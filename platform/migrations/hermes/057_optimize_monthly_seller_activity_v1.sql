-- Follow-up to 056. Review and test in isolation before any authorized rollout.
-- No source flags, raw table, index, owner or grants are changed.
-- The existing view is required; CREATE OR REPLACE preserves its identity/ACL.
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

CREATE OR REPLACE VIEW hermes_history.monthly_seller_activity_v1 AS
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
valid AS (
  SELECT
    calendar.month, calendar.sale_day_text,
    raw_store, seller_code,
    coalesce(cancelled_text IN ('true','1','sim','s'), false) AS cancelled,
    CASE
      WHEN paid_text IS NULL THEN 0::numeric
      WHEN paid_text ~ '^-?[0-9]+([.,][0-9]{1,2})?$'
        THEN replace(paid_text, ',', '.')::numeric
      ELSE NULL
    END AS paid_amount
  FROM raw INNER JOIN calendar ON left(date_text, 10) = calendar.date_prefix
  WHERE (length(date_text) = 10 OR substr(date_text, 11, 1) IN (' ', 'T'))
    AND raw_store IN ('CALCADOS', 'SIRINHAEM', 'MAGAZINE',
    'SPORTS-(DESATIVADO)', 'ERICK SPORTS', 'VARIEDADES')
    AND seller_code ~ '^[0-9]+$'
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
GROUP BY 1, 2, 3;

COMMIT;

-- Rollback: keep sellers disabled and execute the separately reviewed script
-- rollback/057_restore_monthly_seller_activity_v1.sql (definition from 056).
