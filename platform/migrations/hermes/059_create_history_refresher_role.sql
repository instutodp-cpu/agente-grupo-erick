-- Hermes business intelligence: dedicated, least-privilege identity for the
-- unattended refresh of the persistent aggregates (058).
--
-- OPTIONAL: apply only when the automation is approved. The role cannot log
-- in, inherits nothing and can do exactly one thing: execute
-- hermes_history.refresh_history_aggregates_if_stale() (SECURITY DEFINER,
-- idempotent, serialized, audited, with backoff). It reads no data (not the
-- contract views, not the raw table, not the snapshots or the audit) and
-- cannot run the manual refresh. Hermes (hermes_history_reader) gains nothing.
-- No password or secret is created here; how a scheduler assumes this role is
-- decided when the automation is approved (see the production procedure).
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF to_regprocedure('hermes_history.refresh_history_aggregates_if_stale()') IS NULL THEN
    RAISE EXCEPTION '058 ausente: a atualização automática é pré-requisito';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hermes_history_refresher') THEN
    RAISE EXCEPTION 'hermes_history_refresher já existe: 059 já aplicada ou papel de outra origem';
  END IF;
END
$guard$;

CREATE ROLE hermes_history_refresher NOLOGIN NOINHERIT;
COMMENT ON ROLE hermes_history_refresher IS
  'Hermes: executes hermes_history.refresh_history_aggregates_if_stale() only (unattended refresh). No login, no data access.';
GRANT USAGE ON SCHEMA hermes_history TO hermes_history_refresher;
GRANT EXECUTE ON FUNCTION hermes_history.refresh_history_aggregates_if_stale() TO hermes_history_refresher;

DO $verify$
DECLARE
  refresher CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = 'hermes_history_refresher');
  relation regclass;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE oid = refresher
             AND (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole
                  OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION '059: hermes_history_refresher com atributos inesperados';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = refresher) THEN
    RAISE EXCEPTION '059: hermes_history_refresher é membro de outro papel';
  END IF;
  IF NOT has_function_privilege(refresher, 'hermes_history.refresh_history_aggregates_if_stale()', 'EXECUTE')
     OR has_function_privilege(refresher, 'hermes_history.refresh_history_aggregates(text)', 'EXECUTE')
     OR has_function_privilege(refresher, 'hermes_history.record_source_change()', 'EXECUTE') THEN
    RAISE EXCEPTION '059: execução diferente da esperada (só a atualização automática)';
  END IF;
  FOR relation IN
    SELECT c.oid FROM pg_class c
    WHERE c.relnamespace IN ('hermes_history'::regnamespace, 'softcom_import'::regnamespace)
      AND c.relkind IN ('r', 'v', 'm', 'p', 'f', 'S')
  LOOP
    IF has_table_privilege(refresher, relation, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION '059: hermes_history_refresher com acesso a %', relation;
    END IF;
  END LOOP;
  IF has_schema_privilege(refresher, 'hermes_history', 'CREATE')
     OR has_schema_privilege(refresher, 'softcom_import', 'USAGE') THEN
    RAISE EXCEPTION '059: hermes_history_refresher com privilégio de schema inesperado';
  END IF;
END
$verify$;

COMMIT;

-- Rollback (manual, reviewed): rollback/059_drop_history_refresher_role.sql
