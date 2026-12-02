-- Hermes business intelligence: persistent monthly aggregates (follow-up to
-- 055/056), guarded by the transactional write record of 057.
--
-- 055 and 056 stay exactly as applied: their views are RENAMED to *_live
-- (same OID, definition, options and owner) and become the only source of the
-- snapshots. The Hermes contract names keep their columns and become guarded
-- views: the snapshot while it provably matches the source, the live view
-- otherwise (as slow as before, never stale). Until the first refresh, nothing
-- changes for the reader: the guard answers from the live views.
--
-- "Provably" is MVCC, not statistics: the refresh records the snapshot
-- (pg_current_snapshot) of the very statement that reads the source, and the
-- guard looks for any write record (057) committed outside it. It also checks
-- that the recording trigger, its function, the record table, the source table
-- and both live views are catalog-identical to what the refresh saw, and the
-- two calendar bounds of 055/056 (dates up to current_date).
--
-- No source flag, raw data, index, V1 object or runtime is changed.
-- Refresh, by the owner, after each import of softcom_import.cadastro_de_vendas:
--   SELECT * FROM hermes_history.refresh_history_aggregates();
-- Unattended (scheduler; idempotent, serialized, audited, with backoff):
--   SELECT * FROM hermes_history.refresh_history_aggregates_if_stale();
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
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
    RAISE EXCEPTION '058 já aplicada (objetos *_live ou de atualização existem)';
  END IF;
  IF to_regclass('hermes_history.source_change_log') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                    WHERE tgfoid = to_regprocedure('hermes_history.record_source_change()')
                      AND tgrelid = to_regclass('softcom_import.cadastro_de_vendas')
                      AND tgenabled = 'A') THEN
    RAISE EXCEPTION '057 ausente: o registro transacional de escritas é pré-requisito';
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
  'Hermes: live computation from migration 055 (renamed by 058). Source of the snapshot; read through hermes_history.monthly_commercial_v2.';
COMMENT ON VIEW hermes_history.monthly_seller_activity_v1_live IS
  'Hermes: live computation from migration 056 (renamed by 058). Source of the snapshot; read through hermes_history.monthly_seller_activity_v1.';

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

-- 3. What the snapshot was built from, all read by the single statement that
--    read the source (same MVCC snapshot): that snapshot itself, and the
--    catalog row versions (xmin) of everything that could change the source
--    data without a write record: the source table (TRUNCATE, rewrite, ALTER,
--    rename), the trigger (disabled, dropped, replaced), its function, the
--    record table, and the two live views (redefined).
CREATE TABLE hermes_history.history_aggregate_refresh (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  source_snapshot pg_snapshot NOT NULL,
  source_oid oid NOT NULL,
  source_xmin xid NOT NULL,
  trigger_oid oid NOT NULL,
  trigger_xmin xid NOT NULL,
  trigger_function oid NOT NULL,
  trigger_function_xmin xid NOT NULL,
  change_log_xmin xid NOT NULL,
  commercial_live_xmin xid NOT NULL,
  seller_live_xmin xid NOT NULL,
  last_change_included_at timestamptz,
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
-- Audit of refreshes (successes of both kinds; failures of the unattended one).
CREATE TABLE hermes_history.history_aggregate_refresh_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  origin text NOT NULL CHECK (origin IN ('manual', 'automatic')),
  status text NOT NULL CHECK (status IN ('refreshed', 'failed')),
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  run_by name NOT NULL,
  detail text CHECK (length(detail) <= 500),
  commercial_rows integer,
  seller_rows integer,
  commercial_signature text,
  seller_rollup_signature text,
  source_snapshot_xmin xid8
);
-- Defense in depth: no policy, so only the owner (who bypasses RLS) reads them.
ALTER TABLE hermes_history.monthly_commercial_v2_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE hermes_history.monthly_seller_activity_v1_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE hermes_history.history_aggregate_refresh ENABLE ROW LEVEL SECURITY;
ALTER TABLE hermes_history.history_aggregate_refresh_runs ENABLE ROW LEVEL SECURITY;

-- 4. Freshness, computed at read time from the reader's own MVCC snapshot.
--    Stale as soon as a write is committed (its record commits with it), with
--    no wait and no statistics. Any missing catalog row makes it false.
CREATE VIEW hermes_history.history_aggregate_freshness WITH (security_barrier = true) AS
SELECT (
    tg.tgenabled = 'A'
    AND tg.tgrelid = r.source_oid
    AND tg.tgfoid = r.trigger_function
    AND tg.xmin = r.trigger_xmin
    AND fn.xmin = r.trigger_function_xmin
    AND src.xmin = r.source_xmin
    AND lg.xmin = r.change_log_xmin
    AND lc.xmin = r.commercial_live_xmin
    AND ls.xmin = r.seller_live_xmin
    AND NOT EXISTS (
      SELECT 1 FROM hermes_history.source_change_log l
      WHERE l.xid >= pg_snapshot_xmin(r.source_snapshot)
        AND NOT pg_visible_in_snapshot(l.xid, r.source_snapshot))
    AND (r.last_included_day IS NULL OR r.last_included_day <= to_char(current_date, 'YYYY-MM-DD'))
    AND (r.next_change_key IS NULL OR to_char(current_date, 'YYYYMMDD') < r.next_change_key)
  ) IS TRUE AS fresh
FROM hermes_history.history_aggregate_refresh r
LEFT JOIN pg_catalog.pg_trigger tg ON tg.oid = r.trigger_oid
LEFT JOIN pg_catalog.pg_proc fn ON fn.oid = r.trigger_function
LEFT JOIN pg_catalog.pg_class src ON src.oid = r.source_oid
LEFT JOIN pg_catalog.pg_class lg ON lg.oid = 'hermes_history.source_change_log'::regclass
LEFT JOIN pg_catalog.pg_rewrite lc
  ON lc.ev_class = 'hermes_history.monthly_commercial_v2_live'::regclass AND lc.rulename = '_RETURN'
LEFT JOIN pg_catalog.pg_rewrite ls
  ON ls.ev_class = 'hermes_history.monthly_seller_activity_v1_live'::regclass AND ls.rulename = '_RETURN';

-- Operators and monitoring: freshness plus pending writes and the last runs.
CREATE VIEW hermes_history.history_aggregate_status WITH (security_barrier = true) AS
SELECT
  coalesce((SELECT f.fresh FROM hermes_history.history_aggregate_freshness f), false) AS fresh,
  r.refreshed_at,
  r.refreshed_on,
  r.refreshed_by,
  r.commercial_rows,
  r.seller_rows,
  r.last_included_day,
  r.next_change_key,
  r.commercial_signature,
  r.seller_rollup_signature,
  r.last_change_included_at,
  pending.pending_writes,
  pending.stale_since,
  greatest(r.last_change_included_at, pending.last_write_at) AS last_source_write_at,
  runs.last_run_at,
  runs.last_run_origin,
  runs.last_run_status,
  runs.last_run_detail,
  runs.consecutive_failures
FROM (SELECT 1) one
LEFT JOIN hermes_history.history_aggregate_refresh r ON true
LEFT JOIN LATERAL (
  SELECT count(*) AS pending_writes, min(l.changed_at) AS stale_since, max(l.changed_at) AS last_write_at
  FROM hermes_history.source_change_log l
  WHERE r.source_snapshot IS NULL
     OR (l.xid >= pg_snapshot_xmin(r.source_snapshot) AND NOT pg_visible_in_snapshot(l.xid, r.source_snapshot))
) pending ON true
LEFT JOIN LATERAL (
  SELECT last_run.finished_at AS last_run_at, last_run.origin AS last_run_origin,
    last_run.status AS last_run_status, last_run.detail AS last_run_detail,
    (SELECT count(*) FROM hermes_history.history_aggregate_refresh_runs f
     WHERE f.status = 'failed'
       AND f.id > coalesce((SELECT max(s.id) FROM hermes_history.history_aggregate_refresh_runs s
                            WHERE s.status = 'refreshed'), 0)) AS consecutive_failures
  FROM (SELECT 1) x
  LEFT JOIN LATERAL (SELECT * FROM hermes_history.history_aggregate_refresh_runs ORDER BY id DESC LIMIT 1) last_run ON true
) runs ON true;

-- 5. The Hermes contract, same names and columns as 055/056. The freshness is
--    evaluated once per query; each branch is gated by it, so the live branch
--    never runs while the snapshot is fresh, and the snapshot is never read
--    when it is not (no refresh yet, a committed write, a catalog change,
--    another day).
CREATE VIEW hermes_history.monthly_commercial_v2 WITH (security_barrier = true) AS
WITH freshness AS MATERIALIZED (
  SELECT coalesce((SELECT f.fresh FROM hermes_history.history_aggregate_freshness f), false) AS fresh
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
  SELECT coalesce((SELECT f.fresh FROM hermes_history.history_aggregate_freshness f), false) AS fresh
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
  'Hermes contract: month x raw_store; valid real dates only; valor_pago from noncancelled records; six raw store codes; no invented months. Snapshot while fresh (058), live otherwise.';
COMMENT ON VIEW hermes_history.monthly_seller_activity_v1 IS
  'Hermes contract: month x raw_store x seller_code; seller_label is exactly Código + code; no names or cross-store identity inferred. Snapshot while fresh (058), live otherwise.';

-- 6. Refresh: the whole snapshot or nothing, in one transaction. Readers keep
--    the previous snapshot until COMMIT and are never blocked. Every value it
--    records comes from the one statement that read the source.
CREATE FUNCTION hermes_history.refresh_history_aggregates(origin text DEFAULT 'manual')
RETURNS TABLE (
  refreshed_at timestamptz,
  commercial_rows integer,
  seller_rows integer,
  last_included_day text,
  next_change_key text,
  commercial_signature text,
  seller_rollup_signature text,
  source_snapshot text
)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $refresh$
DECLARE
  live_c CONSTANT regclass := 'hermes_history.monthly_commercial_v2_live'::regclass;
  live_s CONSTANT regclass := 'hermes_history.monthly_seller_activity_v1_live'::regclass;
  recorder CONSTANT regprocedure := 'hermes_history.record_source_change()'::regprocedure;
  started CONSTANT timestamptz := clock_timestamp();
  trig_oid oid;
  src_oid oid;
  m record;
  sig_commercial text;
  sig_rollup text;
BEGIN
  IF origin IS NULL OR origin NOT IN ('manual', 'automatic') THEN
    RAISE EXCEPTION 'origem inválida: use manual ou automatic';
  END IF;
  -- The statement that reads the source must take its own, current snapshot.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'rode a atualização em READ COMMITTED (padrão), não em %',
      current_setting('transaction_isolation');
  END IF;
  -- One refresh at a time; readers (ACCESS SHARE) are not blocked.
  LOCK TABLE hermes_history.history_aggregate_refresh IN EXCLUSIVE MODE;

  -- 057 in place: exactly one recording trigger, always enabled, on the table
  -- the name points to, and both live views read that same table.
  IF (SELECT count(*) FROM pg_trigger WHERE tgfoid = recorder) <> 1 THEN
    RAISE EXCEPTION 'gatilho de registro ausente ou duplicado: reaplicar 057';
  END IF;
  SELECT t.oid, t.tgrelid INTO trig_oid, src_oid FROM pg_trigger t WHERE t.tgfoid = recorder;
  IF src_oid IS DISTINCT FROM to_regclass('softcom_import.cadastro_de_vendas')::oid THEN
    RAISE EXCEPTION 'a tabela de vendas foi substituída ou renomeada: o gatilho e as views leem outra tabela';
  END IF;
  IF (SELECT count(DISTINCT rw.ev_class) FROM pg_depend d JOIN pg_rewrite rw ON rw.oid = d.objid
      WHERE d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_class'::regclass
        AND d.refobjid = src_oid AND rw.ev_class IN (live_c, live_s)) <> 2 THEN
    RAISE EXCEPTION 'as views ao vivo não leem a tabela de vendas atual';
  END IF;

  DELETE FROM hermes_history.monthly_commercial_v2_snapshot;
  DELETE FROM hermes_history.monthly_seller_activity_v1_snapshot;

  -- ONE statement, ONE snapshot: both aggregates, the earliest future date of
  -- the source, the snapshot itself and the catalog row versions.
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
  SELECT
    (SELECT count(*) FROM c)::integer AS n_commercial,
    (SELECT max(c.last_day) FROM c) AS last_day_in,
    (SELECT count(*) FROM s)::integer AS n_seller,
    (SELECT k.key FROM k) AS next_key,
    pg_current_snapshot() AS snap,
    (SELECT x.xmin FROM pg_class x WHERE x.oid = src_oid) AS source_xmin,
    (SELECT x.xmin FROM pg_trigger x WHERE x.oid = trig_oid) AS trigger_xmin,
    (SELECT x.tgenabled FROM pg_trigger x WHERE x.oid = trig_oid) AS trigger_enabled,
    (SELECT x.xmin FROM pg_proc x WHERE x.oid = recorder) AS function_xmin,
    (SELECT x.xmin FROM pg_class x WHERE x.oid = 'hermes_history.source_change_log'::regclass) AS log_xmin,
    (SELECT x.xmin FROM pg_rewrite x WHERE x.ev_class = live_c AND x.rulename = '_RETURN') AS live_c_xmin,
    (SELECT x.xmin FROM pg_rewrite x WHERE x.ev_class = live_s AND x.rulename = '_RETURN') AS live_s_xmin,
    (SELECT max(l.changed_at) FROM hermes_history.source_change_log l) AS last_change
  INTO m;

  IF m.trigger_enabled IS DISTINCT FROM 'A' OR m.trigger_xmin IS NULL THEN
    RAISE EXCEPTION 'gatilho de registro desativado ou removido durante a atualização: nada foi gravado';
  END IF;

  -- Records of transactions that ended before that snapshot are included in
  -- it: they can never make it stale, so they are pruned.
  DELETE FROM hermes_history.source_change_log WHERE xid < pg_snapshot_xmin(m.snap);

  -- Same formulas as the reconciliation of the production procedure.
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
    singleton, source_snapshot, source_oid, source_xmin, trigger_oid, trigger_xmin,
    trigger_function, trigger_function_xmin, change_log_xmin, commercial_live_xmin, seller_live_xmin,
    last_change_included_at, last_included_day, next_change_key, refreshed_on, refreshed_at, refreshed_by,
    commercial_rows, seller_rows, commercial_signature, seller_rollup_signature)
  VALUES (true, m.snap, src_oid, m.source_xmin, trig_oid, m.trigger_xmin,
    recorder, m.function_xmin, m.log_xmin, m.live_c_xmin, m.live_s_xmin,
    m.last_change, m.last_day_in, m.next_key, current_date, now(), session_user,
    m.n_commercial, m.n_seller, coalesce(sig_commercial, ''), coalesce(sig_rollup, ''))
  ON CONFLICT (singleton) DO UPDATE SET
    source_snapshot = EXCLUDED.source_snapshot,
    source_oid = EXCLUDED.source_oid,
    source_xmin = EXCLUDED.source_xmin,
    trigger_oid = EXCLUDED.trigger_oid,
    trigger_xmin = EXCLUDED.trigger_xmin,
    trigger_function = EXCLUDED.trigger_function,
    trigger_function_xmin = EXCLUDED.trigger_function_xmin,
    change_log_xmin = EXCLUDED.change_log_xmin,
    commercial_live_xmin = EXCLUDED.commercial_live_xmin,
    seller_live_xmin = EXCLUDED.seller_live_xmin,
    last_change_included_at = EXCLUDED.last_change_included_at,
    last_included_day = EXCLUDED.last_included_day,
    next_change_key = EXCLUDED.next_change_key,
    refreshed_on = EXCLUDED.refreshed_on,
    refreshed_at = EXCLUDED.refreshed_at,
    refreshed_by = EXCLUDED.refreshed_by,
    commercial_rows = EXCLUDED.commercial_rows,
    seller_rows = EXCLUDED.seller_rows,
    commercial_signature = EXCLUDED.commercial_signature,
    seller_rollup_signature = EXCLUDED.seller_rollup_signature;

  INSERT INTO hermes_history.history_aggregate_refresh_runs (
    origin, status, started_at, finished_at, run_by, detail, commercial_rows, seller_rows,
    commercial_signature, seller_rollup_signature, source_snapshot_xmin)
  VALUES (origin, 'refreshed', started, clock_timestamp(), session_user, NULL, m.n_commercial, m.n_seller,
    coalesce(sig_commercial, ''), coalesce(sig_rollup, ''), pg_snapshot_xmin(m.snap));

  RETURN QUERY SELECT now(), m.n_commercial, m.n_seller, m.last_day_in, m.next_key,
    coalesce(sig_commercial, ''), coalesce(sig_rollup, ''), m.snap::text;
END
$refresh$;
COMMENT ON FUNCTION hermes_history.refresh_history_aggregates(text) IS
  'Hermes: rebuild both snapshots from the *_live views in one transaction; owner only; run after each import of softcom_import.cadastro_de_vendas.';

-- 7. Unattended refresh, for a scheduler: idempotent (no-op while fresh),
--    serialized (busy if a refresh runs), audited (a failure is recorded and
--    the previous snapshot kept), with backoff (5, 10, 20, 40, 60 min after
--    consecutive failures) and a halt after 5 failures in a row (a successful
--    manual refresh resumes it). SECURITY DEFINER so a dedicated role (059)
--    needs EXECUTE on this function only; no arguments, fixed search_path.
CREATE FUNCTION hermes_history.refresh_history_aggregates_if_stale()
RETURNS TABLE (status text, detail text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $auto$
DECLARE
  streak bigint;
  last_failure timestamptz;
  started CONSTANT timestamptz := clock_timestamp();
  done record;
BEGIN
  IF coalesce((SELECT f.fresh FROM hermes_history.history_aggregate_freshness f), false) THEN
    RETURN QUERY SELECT 'fresh'::text, NULL::text;
    RETURN;
  END IF;
  SELECT count(*), max(f.finished_at) INTO streak, last_failure
  FROM hermes_history.history_aggregate_refresh_runs f
  WHERE f.status = 'failed'
    AND f.id > coalesce((SELECT max(s.id) FROM hermes_history.history_aggregate_refresh_runs s
                         WHERE s.status = 'refreshed'), 0);
  IF streak >= 5 THEN
    RETURN QUERY SELECT 'halted'::text, 'cinco falhas seguidas: verificar e rodar a atualização manual'::text;
    RETURN;
  END IF;
  IF streak > 0 AND clock_timestamp() < last_failure
       + make_interval(mins => least(60, 5 * power(2, streak - 1)::integer)) THEN
    RETURN QUERY SELECT 'backoff'::text, format('%s falha(s) seguida(s); próxima tentativa depois de %s',
      streak, last_failure + make_interval(mins => least(60, 5 * power(2, streak - 1)::integer)));
    RETURN;
  END IF;
  BEGIN
    LOCK TABLE hermes_history.history_aggregate_refresh IN EXCLUSIVE MODE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RETURN QUERY SELECT 'busy'::text, 'outra atualização em andamento'::text;
    RETURN;
  END;
  BEGIN
    SELECT * INTO done FROM hermes_history.refresh_history_aggregates('automatic');
  EXCEPTION WHEN OTHERS THEN
    -- The failed attempt is rolled back (previous snapshot kept, still stale,
    -- so readers get the live answer); only its record remains.
    INSERT INTO hermes_history.history_aggregate_refresh_runs (origin, status, started_at, finished_at, run_by, detail)
    VALUES ('automatic', 'failed', started, clock_timestamp(), session_user, left(SQLSTATE || ': ' || SQLERRM, 500));
    RETURN QUERY SELECT 'failed'::text, left(SQLSTATE || ': ' || SQLERRM, 500);
    RETURN;
  END;
  RETURN QUERY SELECT 'refreshed'::text,
    format('%s agregados comerciais, %s de vendedores', done.commercial_rows, done.seller_rows);
END
$auto$;
COMMENT ON FUNCTION hermes_history.refresh_history_aggregates_if_stale() IS
  'Hermes: unattended refresh (fresh/refreshed/busy/backoff/halted/failed), audited; EXECUTE only for the dedicated role of 059.';

-- 8. Grants: the reader keeps SELECT on the two contract views only.
REVOKE ALL ON FUNCTION hermes_history.refresh_history_aggregates(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION hermes_history.refresh_history_aggregates_if_stale() FROM PUBLIC;
REVOKE ALL ON hermes_history.monthly_commercial_v2_snapshot, hermes_history.monthly_seller_activity_v1_snapshot,
  hermes_history.history_aggregate_refresh, hermes_history.history_aggregate_refresh_runs,
  hermes_history.history_aggregate_freshness, hermes_history.history_aggregate_status,
  hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1 FROM PUBLIC;
REVOKE ALL ON SEQUENCE hermes_history.history_aggregate_refresh_runs_id_seq FROM PUBLIC;
DO $grants$
DECLARE
  role_name text;
BEGIN
  -- Supabase default privileges may grant new relations, sequences and functions to the API roles.
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'hermes_history_reader'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON hermes_history.monthly_commercial_v2_snapshot, '
        'hermes_history.monthly_seller_activity_v1_snapshot, hermes_history.history_aggregate_refresh, '
        'hermes_history.history_aggregate_refresh_runs, hermes_history.history_aggregate_freshness, '
        'hermes_history.history_aggregate_status, hermes_history.monthly_commercial_v2, '
        'hermes_history.monthly_seller_activity_v1 FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON SEQUENCE hermes_history.history_aggregate_refresh_runs_id_seq FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION hermes_history.refresh_history_aggregates(text), '
        'hermes_history.refresh_history_aggregates_if_stale() FROM %I', role_name);
    END IF;
  END LOOP;
  EXECUTE 'GRANT SELECT ON hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1 TO hermes_history_reader';
END
$grants$;

-- 9. Final check inside the same transaction: anything unexpected aborts it,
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
    'hermes_history.history_aggregate_refresh_runs'::regclass,
    'hermes_history.history_aggregate_refresh_runs_id_seq'::regclass,
    'hermes_history.history_aggregate_freshness'::regclass,
    'hermes_history.history_aggregate_status'::regclass];
  tables CONSTANT regclass[] := ARRAY['hermes_history.monthly_commercial_v2_snapshot'::regclass,
    'hermes_history.monthly_seller_activity_v1_snapshot'::regclass,
    'hermes_history.history_aggregate_refresh'::regclass,
    'hermes_history.history_aggregate_refresh_runs'::regclass];
  functions CONSTANT regprocedure[] := ARRAY['hermes_history.refresh_history_aggregates(text)'::regprocedure,
    'hermes_history.refresh_history_aggregates_if_stale()'::regprocedure];
  i integer;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ANY (contract || private) AND relowner <> me)
     OR EXISTS (SELECT 1 FROM pg_proc WHERE oid = ANY (functions) AND proowner <> me) THEN
    RAISE EXCEPTION '058: dono diferente do papel que aplica';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ANY (contract || live || ARRAY[
               'hermes_history.history_aggregate_freshness'::regclass, 'hermes_history.history_aggregate_status'::regclass])
             AND NOT coalesce('security_barrier=true' = ANY (reloptions), false)) THEN
    RAISE EXCEPTION '058: security_barrier ausente';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ANY (tables) AND NOT relrowsecurity) THEN
    RAISE EXCEPTION '058: RLS desligada numa tabela de agregados';
  END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = functions[1])
     OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = functions[2])
     OR EXISTS (SELECT 1 FROM pg_proc WHERE oid = ANY (functions)
                AND NOT coalesce('search_path=pg_catalog, pg_temp' = ANY (proconfig), false)) THEN
    RAISE EXCEPTION '058: funções de atualização sem o modo de segurança ou o search_path esperados';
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
    WHERE p.oid = ANY (functions) AND a.grantee <> p.proowner
  ) OR EXISTS (SELECT 1 FROM pg_proc WHERE oid = ANY (functions) AND proacl IS NULL) THEN
    RAISE EXCEPTION '058: concessão inesperada na ACL (só o dono; SELECT do leitor só nas duas views do contrato)';
  END IF;
  FOR i IN 1..2 LOOP
    IF NOT has_table_privilege('hermes_history_reader', contract[i], 'SELECT') THEN
      RAISE EXCEPTION '058: hermes_history_reader sem SELECT em %', contract[i];
    END IF;
    -- Same column names, types and order as the applied 055/056 views.
    IF (SELECT array_agg(attname || ' ' || format_type(atttypid, atttypmod) ORDER BY attnum)
        FROM pg_attribute WHERE attrelid = contract[i] AND attnum > 0 AND NOT attisdropped)
       IS DISTINCT FROM
       (SELECT array_agg(attname || ' ' || format_type(atttypid, atttypmod) ORDER BY attnum)
        FROM pg_attribute WHERE attrelid = live[i] AND attnum > 0 AND NOT attisdropped) THEN
      RAISE EXCEPTION '058: colunas de % diferentes das da view aplicada', contract[i];
    END IF;
  END LOOP;
  IF has_table_privilege('hermes_history_reader', 'softcom_import.cadastro_de_vendas', 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
  IF NOT has_function_privilege('hermes_history_reader', 'pg_catalog.pg_visible_in_snapshot(xid8, pg_snapshot)', 'EXECUTE')
     OR NOT has_function_privilege('hermes_history_reader', 'pg_catalog.pg_snapshot_xmin(pg_snapshot)', 'EXECUTE') THEN
    RAISE EXCEPTION '058: o leitor não executa as funções de snapshot usadas na verificação de atualidade';
  END IF;
END
$verify$;

COMMIT;

-- Rollback (manual, reviewed): rollback/058_restore_live_history_views.sql
-- drops the snapshot objects and renames the *_live views back (same OIDs,
-- definitions and options as applied by 055/056; SELECT for the reader).
