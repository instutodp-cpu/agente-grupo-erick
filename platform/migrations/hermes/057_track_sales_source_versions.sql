-- Hermes business intelligence: transactional record of every write to the
-- sales source, for the persistent aggregates of 058.
--
-- *** STRUCTURAL CHANGE ON THE SOURCE TABLE: HUMAN APPROVAL REQUIRED BEFORE
-- *** ANY PRODUCTION APPLICATION. It adds ONE statement-level trigger to
-- *** softcom_import.cadastro_de_vendas (AFTER INSERT/UPDATE/DELETE/TRUNCATE,
-- *** ENABLE ALWAYS). Columns, rows, indexes, grants and owner do not change.
--
-- Per writing statement the trigger inserts, in the SAME transaction as the
-- write, the id of the writing transaction into hermes_history.source_change_log
-- (one row per transaction; later statements of it are no-ops). A write is
-- therefore visible exactly when its record is (MVCC): no statistics, no lag.
-- A rolled-back write leaves no record. Concurrent writers never wait for each
-- other (different keys). ENABLE ALWAYS keeps it firing under
-- session_replication_role = replica. COPY and TRUNCATE are covered.
--
-- If the record cannot be written, the write fails (consistency over
-- availability of an import). The function runs as its owner (SECURITY
-- DEFINER, fixed search_path, no arguments), so writers need no privilege on
-- hermes_history; nobody but the owner can execute it directly.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
DECLARE
  -- Catalog lookup: answers even for a role without USAGE on softcom_import.
  src CONSTANT oid := (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                       WHERE n.nspname = 'softcom_import' AND c.relname = 'cadastro_de_vendas');
BEGIN
  IF to_regnamespace('hermes_history') IS NULL THEN
    RAISE EXCEPTION 'schema hermes_history ausente: aplicar 055/056 antes';
  END IF;
  IF src IS NULL
     OR (SELECT relkind FROM pg_class WHERE oid = src) <> 'r'
     OR (SELECT relowner FROM pg_class WHERE oid = src)
        <> (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'softcom_import.cadastro_de_vendas ausente, não é tabela comum ou tem outro dono';
  END IF;
  IF to_regclass('hermes_history.source_change_log') IS NOT NULL
     OR to_regprocedure('hermes_history.record_source_change()') IS NOT NULL THEN
    RAISE EXCEPTION '057 já aplicada (registro de escritas existe)';
  END IF;
END
$guard$;

CREATE TABLE hermes_history.source_change_log (
  xid xid8 PRIMARY KEY,
  changed_at timestamptz NOT NULL
);
ALTER TABLE hermes_history.source_change_log ENABLE ROW LEVEL SECURITY;
COMMENT ON TABLE hermes_history.source_change_log IS
  'Hermes: one row per transaction that wrote to softcom_import.cadastro_de_vendas (statement trigger, same transaction). Owner only.';

CREATE FUNCTION hermes_history.record_source_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $record$
BEGIN
  INSERT INTO hermes_history.source_change_log (xid, changed_at)
  VALUES (pg_current_xact_id(), statement_timestamp())
  ON CONFLICT (xid) DO NOTHING;
  RETURN NULL;
END
$record$;
COMMENT ON FUNCTION hermes_history.record_source_change() IS
  'Hermes: statement trigger of softcom_import.cadastro_de_vendas; records the writing transaction. Owner only.';

CREATE TRIGGER hermes_history_source_change
  AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON softcom_import.cadastro_de_vendas
  FOR EACH STATEMENT EXECUTE FUNCTION hermes_history.record_source_change();
ALTER TABLE softcom_import.cadastro_de_vendas ENABLE ALWAYS TRIGGER hermes_history_source_change;

REVOKE ALL ON FUNCTION hermes_history.record_source_change() FROM PUBLIC;
REVOKE ALL ON hermes_history.source_change_log FROM PUBLIC;
DO $grants$
DECLARE
  role_name text;
BEGIN
  -- Supabase default privileges may grant new relations and functions to the API roles.
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'hermes_history_reader'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON hermes_history.source_change_log FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION hermes_history.record_source_change() FROM %I', role_name);
    END IF;
  END LOOP;
END
$grants$;

-- Final check inside the same transaction: anything unexpected aborts it.
DO $verify$
DECLARE
  me CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  src CONSTANT regclass := 'softcom_import.cadastro_de_vendas'::regclass;
  log CONSTANT regclass := 'hermes_history.source_change_log'::regclass;
  fn CONSTANT regprocedure := 'hermes_history.record_source_change()'::regprocedure;
BEGIN
  -- Exactly one recording trigger, on the sales table: AFTER, per statement,
  -- INSERT + DELETE + UPDATE + TRUNCATE (tgtype 4 + 8 + 16 + 32), always enabled.
  IF (SELECT count(*) FROM pg_trigger WHERE tgfoid = fn) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgfoid = fn AND tgrelid = src
                    AND tgname = 'hermes_history_source_change' AND tgtype = 60 AND tgenabled = 'A'
                    AND NOT tgisinternal) THEN
    RAISE EXCEPTION '057: gatilho de registro ausente, duplicado ou com outra forma';
  END IF;
  IF (SELECT relowner FROM pg_class WHERE oid = log) <> me
     OR (SELECT proowner FROM pg_proc WHERE oid = fn) <> me THEN
    RAISE EXCEPTION '057: dono diferente do papel que aplica';
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = fn)
     OR NOT coalesce((SELECT 'search_path=pg_catalog, pg_temp' = ANY (proconfig) FROM pg_proc WHERE oid = fn), false) THEN
    RAISE EXCEPTION '057: função de registro sem SECURITY DEFINER ou sem search_path fixo';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = log) THEN
    RAISE EXCEPTION '057: RLS desligada no registro de escritas';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = log AND a.grantee <> c.relowner)
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = fn AND a.grantee <> p.proowner)
     OR (SELECT proacl IS NULL FROM pg_proc WHERE oid = fn) THEN
    RAISE EXCEPTION '057: concessão inesperada na ACL (registro e função só do dono)';
  END IF;
  IF has_table_privilege('hermes_history_reader', src, 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
END
$verify$;

COMMIT;

-- Rollback (manual, reviewed): rollback/057_untrack_sales_source_versions.sql,
-- only after the rollback of 058.
