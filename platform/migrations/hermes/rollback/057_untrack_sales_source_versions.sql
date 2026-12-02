-- Rollback of 057_track_sales_source_versions.sql (manual, reviewed).
-- Removes the statement trigger from softcom_import.cadastro_de_vendas (the
-- table returns to its previous structure), its function and the write record.
-- Only after the rollback of 058: the persistent aggregates depend on it.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF to_regclass('hermes_history.source_change_log') IS NULL
     OR to_regprocedure('hermes_history.record_source_change()') IS NULL THEN
    RAISE EXCEPTION '057 não está aplicada';
  END IF;
  IF to_regclass('hermes_history.history_aggregate_refresh') IS NOT NULL
     OR to_regclass('hermes_history.monthly_commercial_v2_live') IS NOT NULL THEN
    RAISE EXCEPTION '058 ainda aplicada: rodar antes o rollback da 058';
  END IF;
END
$guard$;

DROP TRIGGER hermes_history_source_change ON softcom_import.cadastro_de_vendas;
DROP FUNCTION hermes_history.record_source_change();
DROP TABLE hermes_history.source_change_log;

DO $verify$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger
             WHERE tgrelid = 'softcom_import.cadastro_de_vendas'::regclass
               AND tgname = 'hermes_history_source_change') THEN
    RAISE EXCEPTION 'gatilho de registro ainda presente na tabela de vendas';
  END IF;
END
$verify$;

COMMIT;
