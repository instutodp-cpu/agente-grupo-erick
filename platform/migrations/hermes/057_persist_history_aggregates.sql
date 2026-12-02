-- Hermes business intelligence: persistent monthly aggregates (follow-up to 055/056).
--
-- 055 and 056 stay exactly as applied: their views are RENAMED to *_live
-- (same OID, definition, options and owner) and become the only source of
-- the snapshots. The Hermes contract names keep their columns and become
-- guarded views: the snapshot while it provably matches the source, the live
-- view otherwise (as slow as before, never stale). Until the first refresh,
-- nothing changes for the reader: the guard answers from the live views.
--
-- No source flag, raw table, index, trigger, V1 object or runtime is changed.
-- Refresh, by the owner, after each import of softcom_import.cadastro_de_vendas:
--   SELECT * FROM hermes_history.refresh_history_aggregates();
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF current_setting('track_counts') <> 'on' THEN
    RAISE EXCEPTION 'track_counts desligado: a atualidade dos agregados não pode ser verificada';
  END IF;
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'hermes_history'
        AND c.relname IN ('monthly_commercial_v2', 'monthly_seller_activity_v1')
        AND c.relkind = 'v'
        AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND 'security_barrier=true' = ANY (c.reloptions)) <> 2 THEN
    RAISE EXCEPTION 'views 055/056 ausentes, com outro dono ou sem security_barrier';
  END IF;
  IF to_regclass('hermes_history.monthly_commercial_v2_live') IS NOT NULL
     OR to_regclass('hermes_history.monthly_seller_activity_v1_live') IS NOT NULL
     OR to_regclass('hermes_history.history_aggregate_refresh') IS NOT NULL THEN
    RAISE EXCEPTION '057 já aplicada (objetos *_live ou de atualização existem)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'hermes_history_reader'
      AND NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb
        OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'hermes_history_reader com atributos inesperados';
  END IF;
END
$guard$;

-- 1. The applied 055/056 views, untouched, under new names. Only the owner
--    reads them (directly, or through the guarded views and the refresh).
ALTER VIEW hermes_history.monthly_commercial_v2 RENAME TO monthly_commercial_v2_live;
ALTER VIEW hermes_history.monthly_seller_activity_v1 RENAME TO monthly_seller_activity_v1_live;
REVOKE ALL ON hermes_history.monthly_commercial_v2_live FROM hermes_history_reader;
REVOKE ALL ON hermes_history.monthly_seller_activity_v1_live FROM hermes_history_reader;
COMMENT ON VIEW hermes_history.monthly_commercial_v2_live IS
  'Hermes: live computation from migration 055 (renamed by 057). Source of the snapshot; read through hermes_history.monthly_commercial_v2.';
COMMENT ON VIEW hermes_history.monthly_seller_activity_v1_live IS
  'Hermes: live computation from migration 056 (renamed by 057). Source of the snapshot; read through hermes_history.monthly_seller_activity_v1.';

-- 2. Snapshots: the exact rows of the live views, same columns and types.
CREATE TABLE hermes_history.monthly_commercial_v2_snapshot (
  month text NOT NULL,
  raw_store text NOT NULL,
  registered bigint NOT NULL,
  cancelled bigint NOT NULL,
  noncancelled bigint NOT NULL,
  valor_pago_noncancelled_sum numeric(18,2) NOT NULL,
  last_day text NOT NULL,
  PRIMARY KEY (month, raw_store)
);
CREATE TABLE hermes_history.monthly_seller_activity_v1_snapshot (
  month text NOT NULL,
  raw_store text NOT NULL,
  seller_code text NOT NULL,
  seller_label text NOT NULL,
  registered bigint NOT NULL,
  cancelled bigint NOT NULL,
  noncancelled bigint NOT NULL,
  valor_pago_noncancelled_sum numeric(18,2) NOT NULL,
  last_day text NOT NULL,
  PRIMARY KEY (month, raw_store, seller_code)
);

-- 3. What the snapshot was built from. The source signature changes with ANY
--    write to the raw table (insert, update, delete, also aborted ones),
--    TRUNCATE or rewrite; a statistics reset also changes it (fail closed).
--    The two day bounds cover the only time dependence of 055/056 (dates up
--    to current_date): the snapshot equals the live views only while
--    last_included_day <= today < next_change_key.
CREATE TABLE hermes_history.history_aggregate_refresh (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  source_relfilenode oid NOT NULL,
  source_inserted bigint NOT NULL,
  source_updated bigint NOT NULL,
  source_deleted bigint NOT NULL,
  last_included_day text CHECK (last_included_day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  next_change_key text CHECK (next_change_key ~ '^[0-9]{8}$'),
  refreshed_on date NOT NULL,
  refreshed_at timestamptz NOT NULL,
  refreshed_by name NOT NULL,
  commercial_rows integer NOT NULL CHECK (commercial_rows >= 0),
  seller_rows integer NOT NULL CHECK (seller_rows >= 0),
  commercial_signature text NOT NULL,
  seller_rollup_signature text NOT NULL
);
-- Defense in depth: no policy, so only the owner (who bypasses RLS) reads them.
ALTER TABLE hermes_history.monthly_commercial_v2_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE hermes_history.monthly_seller_activity_v1_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE hermes_history.history_aggregate_refresh ENABLE ROW LEVEL SECURITY;

-- 4. Freshness, computed at read time. Statistics functions are cheap and need
--    no privilege on the raw table. Owner only (operators read it to decide
--    whether a refresh is due).
CREATE VIEW hermes_history.history_aggregate_status WITH (security_barrier = true) AS
SELECT
  r.refreshed_at,
  r.refreshed_on,
  r.refreshed_by,
  r.commercial_rows,
  r.seller_rows,
  r.last_included_day,
  r.next_change_key,
  r.commercial_signature,
  r.seller_rollup_signature,
  (current_setting('track_counts') = 'on'
    AND r.source_relfilenode = pg_relation_filenode('softcom_import.cadastro_de_vendas'::regclass)
    AND r.source_inserted = pg_stat_get_tuples_inserted('softcom_import.cadastro_de_vendas'::regclass)
    AND r.source_updated = pg_stat_get_tuples_updated('softcom_import.cadastro_de_vendas'::regclass)
    AND r.source_deleted = pg_stat_get_tuples_deleted('softcom_import.cadastro_de_vendas'::regclass)
    AND (r.last_included_day IS NULL OR r.last_included_day <= to_char(current_date, 'YYYY-MM-DD'))
    AND (r.next_change_key IS NULL OR to_char(current_date, 'YYYYMMDD') < r.next_change_key)
  ) AS fresh
FROM hermes_history.history_aggregate_refresh r;

-- 5. The Hermes contract, same names and columns as 055/056. The freshness is
--    evaluated once per query; each branch is gated by it, so the live branch
--    never runs while the snapshot is fresh, and the snapshot is never read
--    when it is not (no refresh yet, a write to the source, another day).
CREATE VIEW hermes_history.monthly_commercial_v2 WITH (security_barrier = true) AS
WITH freshness AS MATERIALIZED (
  SELECT coalesce((SELECT s.fresh FROM hermes_history.history_aggregate_status s), false) AS fresh
)
SELECT month, raw_store, registered, cancelled, noncancelled, valor_pago_noncancelled_sum, last_day
FROM hermes_history.monthly_commercial_v2_snapshot
WHERE (SELECT fresh FROM freshness)
UNION ALL
SELECT month, raw_store, registered, cancelled, noncancelled, valor_pago_noncancelled_sum, last_day
FROM hermes_history.monthly_commercial_v2_live
WHERE NOT (SELECT fresh FROM freshness);

CREATE VIEW hermes_history.monthly_seller_activity_v1 WITH (security_barrier = true) AS
WITH freshness AS MATERIALIZED (
  SELECT coalesce((SELECT s.fresh FROM hermes_history.history_aggregate_status s), false) AS fresh
)
SELECT month, raw_store, seller_code, seller_label, registered, cancelled, noncancelled,
  valor_pago_noncancelled_sum, last_day
FROM hermes_history.monthly_seller_activity_v1_snapshot
WHERE (SELECT fresh FROM freshness)
UNION ALL
SELECT month, raw_store, seller_code, seller_label, registered, cancelled, noncancelled,
  valor_pago_noncancelled_sum, last_day
FROM hermes_history.monthly_seller_activity_v1_live
WHERE NOT (SELECT fresh FROM freshness);

COMMENT ON VIEW hermes_history.monthly_commercial_v2 IS
  'Hermes contract: month x raw_store; valid real dates only; valor_pago from noncancelled records; six raw store codes; no invented months. Snapshot while fresh (057), live otherwise.';
COMMENT ON VIEW hermes_history.monthly_seller_activity_v1 IS
  'Hermes contract: month x raw_store x seller_code; seller_label is exactly Código + code; no names or cross-store identity inferred. Snapshot while fresh (057), live otherwise.';

-- 6. Refresh: the whole snapshot or nothing, in one transaction. Readers keep
--    the previous snapshot until COMMIT and are never blocked.
CREATE FUNCTION hermes_history.refresh_history_aggregates()
RETURNS TABLE (
  refreshed_at timestamptz,
  commercial_rows integer,
  seller_rows integer,
  last_included_day text,
  next_change_key text,
  commercial_signature text,
  seller_rollup_signature text
)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $refresh$
DECLARE
  src CONSTANT regclass := 'softcom_import.cadastro_de_vendas'::regclass;
  before_sig text;
  after_sig text;
  n_commercial integer;
  n_seller integer;
  last_day_in text;
  next_key text;
  sig_commercial text;
  sig_rollup text;
BEGIN
  IF current_setting('track_counts') <> 'on' THEN
    RAISE EXCEPTION 'track_counts desligado: a atualidade dos agregados não pode ser verificada';
  END IF;
  -- Each statement below must see the source as committed when it starts.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'rode a atualização em READ COMMITTED (padrão), não em %',
      current_setting('transaction_isolation');
  END IF;
  -- One refresh at a time; readers (ACCESS SHARE) are not blocked.
  LOCK TABLE hermes_history.history_aggregate_refresh IN EXCLUSIVE MODE;

  DELETE FROM hermes_history.monthly_commercial_v2_snapshot;
  DELETE FROM hermes_history.monthly_seller_activity_v1_snapshot;

  -- Signature BEFORE the data is read: every write it counts is visible to
  -- the statement below, which starts later. A write that lands after it is
  -- either caught by the second reading or makes the snapshot stale.
  PERFORM pg_stat_clear_snapshot();
  SELECT concat_ws(':', pg_relation_filenode(src), pg_stat_get_tuples_inserted(src),
    pg_stat_get_tuples_updated(src), pg_stat_get_tuples_deleted(src))
  INTO before_sig;

  -- One statement, one snapshot of the source for both aggregates.
  WITH c AS (
    INSERT INTO hermes_history.monthly_commercial_v2_snapshot
    SELECT month, raw_store, registered, cancelled, noncancelled, valor_pago_noncancelled_sum, last_day
    FROM hermes_history.monthly_commercial_v2_live
    RETURNING last_day
  ), s AS (
    INSERT INTO hermes_history.monthly_seller_activity_v1_snapshot
    SELECT month, raw_store, seller_code, seller_label, registered, cancelled, noncancelled,
      valor_pago_noncancelled_sum, last_day
    FROM hermes_history.monthly_seller_activity_v1_live
    RETURNING 1
  ), k AS (
    -- Earliest date after today written in either accepted format, of ANY
    -- row (store, calendar validity and year not checked): conservative.
    SELECT min(key) AS key FROM (
      SELECT CASE
          WHEN dk ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN replace(dk, '-', '')
          WHEN dk ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$' THEN substr(dk, 7, 4) || substr(dk, 4, 2) || substr(dk, 1, 2)
        END AS key
      FROM (
        SELECT CASE WHEN length(t) = 10 OR substr(t, 11, 1) IN (' ', 'T') THEN left(t, 10) END AS dk
        FROM (SELECT NULLIF(btrim(data_da_venda::text), '') AS t FROM softcom_import.cadastro_de_vendas) raw
      ) keyed
    ) keys
    WHERE key > to_char(current_date, 'YYYYMMDD')
  )
  SELECT (SELECT count(*) FROM c)::integer, (SELECT max(c.last_day) FROM c),
    (SELECT count(*) FROM s)::integer, (SELECT k.key FROM k)
  INTO n_commercial, last_day_in, n_seller, next_key;

  PERFORM pg_stat_clear_snapshot();
  SELECT concat_ws(':', pg_relation_filenode(src), pg_stat_get_tuples_inserted(src),
    pg_stat_get_tuples_updated(src), pg_stat_get_tuples_deleted(src))
  INTO after_sig;
  IF before_sig IS DISTINCT FROM after_sig THEN
    RAISE EXCEPTION 'a tabela de vendas mudou durante a atualização; nada foi gravado, rode de novo';
  END IF;

  -- Same formulas as the reconciliation of the production procedure (F4d2/F4d3).
  SELECT md5(string_agg(concat_ws('|', x.month, x.raw_store, x.registered, x.cancelled, x.noncancelled,
      x.valor_pago_noncancelled_sum, x.last_day), ';' ORDER BY x.month, x.raw_store))
  INTO sig_commercial
  FROM hermes_history.monthly_commercial_v2_snapshot x;
  SELECT md5(string_agg(concat_ws('|', y.month, y.raw_store, y.registered, y.cancelled, y.noncancelled,
      y.valor_pago_noncancelled_sum, y.last_day), ';' ORDER BY y.month, y.raw_store))
  INTO sig_rollup
  FROM (SELECT z.month, z.raw_store, sum(z.registered) AS registered, sum(z.cancelled) AS cancelled,
          sum(z.noncancelled) AS noncancelled,
          sum(z.valor_pago_noncancelled_sum)::numeric(18,2) AS valor_pago_noncancelled_sum,
          max(z.last_day) AS last_day
        FROM hermes_history.monthly_seller_activity_v1_snapshot z GROUP BY 1, 2) y;

  INSERT INTO hermes_history.history_aggregate_refresh AS r (
    singleton, source_relfilenode, source_inserted, source_updated, source_deleted,
    last_included_day, next_change_key, refreshed_on, refreshed_at, refreshed_by,
    commercial_rows, seller_rows, commercial_signature, seller_rollup_signature)
  VALUES (true, pg_relation_filenode(src), pg_stat_get_tuples_inserted(src),
    pg_stat_get_tuples_updated(src), pg_stat_get_tuples_deleted(src),
    last_day_in, next_key, current_date, now(), current_user,
    n_commercial, n_seller, coalesce(sig_commercial, ''), coalesce(sig_rollup, ''))
  ON CONFLICT (singleton) DO UPDATE SET
    source_relfilenode = EXCLUDED.source_relfilenode,
    source_inserted = EXCLUDED.source_inserted,
    source_updated = EXCLUDED.source_updated,
    source_deleted = EXCLUDED.source_deleted,
    last_included_day = EXCLUDED.last_included_day,
    next_change_key = EXCLUDED.next_change_key,
    refreshed_on = EXCLUDED.refreshed_on,
    refreshed_at = EXCLUDED.refreshed_at,
    refreshed_by = EXCLUDED.refreshed_by,
    commercial_rows = EXCLUDED.commercial_rows,
    seller_rows = EXCLUDED.seller_rows,
    commercial_signature = EXCLUDED.commercial_signature,
    seller_rollup_signature = EXCLUDED.seller_rollup_signature;

  RETURN QUERY SELECT now(), n_commercial, n_seller, last_day_in, next_key,
    coalesce(sig_commercial, ''), coalesce(sig_rollup, '');
END
$refresh$;

COMMENT ON FUNCTION hermes_history.refresh_history_aggregates() IS
  'Hermes: rebuild both snapshots from the *_live views in one transaction; owner only; run after each import of softcom_import.cadastro_de_vendas.';

-- 7. Grants: the reader keeps SELECT on the two contract views only.
REVOKE ALL ON FUNCTION hermes_history.refresh_history_aggregates() FROM PUBLIC;
REVOKE ALL ON hermes_history.monthly_commercial_v2_snapshot, hermes_history.monthly_seller_activity_v1_snapshot,
  hermes_history.history_aggregate_refresh, hermes_history.history_aggregate_status,
  hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1 FROM PUBLIC;
DO $grants$
DECLARE
  role_name text;
BEGIN
  -- Supabase default privileges may grant new relations and functions to the API roles.
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'hermes_history_reader'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON hermes_history.monthly_commercial_v2_snapshot, '
        'hermes_history.monthly_seller_activity_v1_snapshot, hermes_history.history_aggregate_refresh, '
        'hermes_history.history_aggregate_status, hermes_history.monthly_commercial_v2, '
        'hermes_history.monthly_seller_activity_v1 FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION hermes_history.refresh_history_aggregates() FROM %I', role_name);
    END IF;
  END LOOP;
  EXECUTE 'GRANT SELECT ON hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1 TO hermes_history_reader';
END
$grants$;

-- 8. Final check inside the same transaction: anything unexpected aborts it,
--    so a wrong ACL, owner, option or column contract is never committed.
DO $verify$
DECLARE
  me CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  reader CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = 'hermes_history_reader');
  contract CONSTANT regclass[] := ARRAY['hermes_history.monthly_commercial_v2'::regclass,
    'hermes_history.monthly_seller_activity_v1'::regclass];
  live CONSTANT regclass[] := ARRAY['hermes_history.monthly_commercial_v2_live'::regclass,
    'hermes_history.monthly_seller_activity_v1_live'::regclass];
  private CONSTANT regclass[] := ARRAY['hermes_history.monthly_commercial_v2_live'::regclass,
    'hermes_history.monthly_seller_activity_v1_live'::regclass,
    'hermes_history.monthly_commercial_v2_snapshot'::regclass,
    'hermes_history.monthly_seller_activity_v1_snapshot'::regclass,
    'hermes_history.history_aggregate_refresh'::regclass,
    'hermes_history.history_aggregate_status'::regclass];
  refresh CONSTANT regprocedure := 'hermes_history.refresh_history_aggregates()'::regprocedure;
  i integer;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ANY (contract || private) AND relowner <> me)
     OR (SELECT proowner FROM pg_proc WHERE oid = refresh) <> me THEN
    RAISE EXCEPTION '057: dono diferente do papel que aplica';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ANY (contract || live || ARRAY['hermes_history.history_aggregate_status'::regclass])
             AND NOT coalesce('security_barrier=true' = ANY (reloptions), false)) THEN
    RAISE EXCEPTION '057: security_barrier ausente';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid IN ('hermes_history.monthly_commercial_v2_snapshot'::regclass,
               'hermes_history.monthly_seller_activity_v1_snapshot'::regclass,
               'hermes_history.history_aggregate_refresh'::regclass) AND NOT relrowsecurity) THEN
    RAISE EXCEPTION '057: RLS desligada numa tabela de agregados';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = ANY (contract) AND a.grantee <> c.relowner
      AND (a.grantee <> reader OR a.privilege_type <> 'SELECT' OR a.is_grantable)
  ) OR EXISTS (
    SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = ANY (private) AND a.grantee <> c.relowner
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
    WHERE p.oid = refresh AND a.grantee <> p.proowner
  ) OR (SELECT proacl IS NULL FROM pg_proc WHERE oid = refresh) THEN
    RAISE EXCEPTION '057: concessão inesperada na ACL (só o dono; SELECT do leitor só nas duas views do contrato)';
  END IF;
  FOR i IN 1..2 LOOP
    IF NOT has_table_privilege('hermes_history_reader', contract[i], 'SELECT') THEN
      RAISE EXCEPTION '057: hermes_history_reader sem SELECT em %', contract[i];
    END IF;
    -- Same column names, types and order as the applied 055/056 views.
    IF (SELECT array_agg(attname || ' ' || format_type(atttypid, atttypmod) ORDER BY attnum)
        FROM pg_attribute WHERE attrelid = contract[i] AND attnum > 0 AND NOT attisdropped)
       IS DISTINCT FROM
       (SELECT array_agg(attname || ' ' || format_type(atttypid, atttypmod) ORDER BY attnum)
        FROM pg_attribute WHERE attrelid = live[i] AND attnum > 0 AND NOT attisdropped) THEN
      RAISE EXCEPTION '057: colunas de % diferentes das da view aplicada', contract[i];
    END IF;
  END LOOP;
  IF has_table_privilege('hermes_history_reader', 'softcom_import.cadastro_de_vendas', 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
  IF NOT has_function_privilege('hermes_history_reader', 'pg_catalog.pg_stat_get_tuples_inserted(oid)', 'EXECUTE')
     OR NOT has_function_privilege('hermes_history_reader', 'pg_catalog.pg_relation_filenode(regclass)', 'EXECUTE') THEN
    RAISE EXCEPTION '057: o leitor não executa as funções de estatística usadas na verificação de atualidade';
  END IF;
END
$verify$;

COMMIT;

-- Rollback (manual, reviewed): rollback/057_restore_live_history_views.sql
-- drops the snapshot objects and renames the *_live views back (same OIDs,
-- definitions and options as applied by 055/056; SELECT for the reader).
