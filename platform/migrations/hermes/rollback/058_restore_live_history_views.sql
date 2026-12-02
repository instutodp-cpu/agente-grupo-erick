-- Rollback of 058_persist_history_aggregates.sql (manual, reviewed).
-- Drops the snapshot objects and renames the *_live views back: the Hermes
-- contract views are again exactly the ones applied by 055/056 (same OIDs,
-- definitions, options and owner), with SELECT for hermes_history_reader.
-- Run the rollback of 059 first, if it was applied. 057 (the write record)
-- stays; its own rollback comes after this one. Nothing in the raw table,
-- V1 objects, flags or runtime is touched.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'hermes_history'
        AND c.relname IN ('monthly_commercial_v2_live', 'monthly_seller_activity_v1_live')
        AND c.relkind = 'v'
        AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) <> 2 THEN
    RAISE EXCEPTION 'views *_live ausentes ou com outro dono: 058 não está aplicada';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
             WHERE p.oid = to_regprocedure('hermes_history.refresh_history_aggregates_if_stale()')
               AND a.grantee <> p.proowner) THEN
    RAISE EXCEPTION 'a atualização automática tem concessões (059): rodar antes o rollback da 059';
  END IF;
END
$guard$;

DROP VIEW hermes_history.monthly_seller_activity_v1;
DROP VIEW hermes_history.monthly_commercial_v2;
DROP VIEW hermes_history.history_aggregate_status;
DROP VIEW hermes_history.history_aggregate_freshness;
DROP FUNCTION hermes_history.refresh_history_aggregates_if_stale();
DROP FUNCTION hermes_history.refresh_history_aggregates(text);
DROP TABLE hermes_history.history_aggregate_refresh_runs;
DROP TABLE hermes_history.monthly_seller_activity_v1_snapshot;
DROP TABLE hermes_history.monthly_commercial_v2_snapshot;
DROP TABLE hermes_history.history_aggregate_refresh;

ALTER VIEW hermes_history.monthly_commercial_v2_live RENAME TO monthly_commercial_v2;
ALTER VIEW hermes_history.monthly_seller_activity_v1_live RENAME TO monthly_seller_activity_v1;
COMMENT ON VIEW hermes_history.monthly_commercial_v2 IS
  'Hermes contract: month x raw_store; valid real dates only; valor_pago from noncancelled records; six raw store codes; no invented months.';
COMMENT ON VIEW hermes_history.monthly_seller_activity_v1 IS
  'Hermes contract: month x raw_store x seller_code; seller_label is exactly Código + code; no names or cross-store identity inferred.';
GRANT SELECT ON hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1
  TO hermes_history_reader;

-- Same final check as 055/056, for both views.
DO $verify$
DECLARE
  reader CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = 'hermes_history_reader');
  v regclass;
BEGIN
  FOREACH v IN ARRAY ARRAY['hermes_history.monthly_commercial_v2'::regclass,
    'hermes_history.monthly_seller_activity_v1'::regclass] LOOP
    IF (SELECT relowner FROM pg_class WHERE oid = v) <>
       (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
      RAISE EXCEPTION '%: dono diferente do papel que aplica', v;
    END IF;
    IF NOT coalesce((SELECT 'security_barrier=true' = ANY (reloptions) FROM pg_class WHERE oid = v), false) THEN
      RAISE EXCEPTION '%: security_barrier ausente', v;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = v AND a.grantee <> c.relowner
        AND (a.grantee <> reader OR a.privilege_type <> 'SELECT' OR a.is_grantable)
    ) THEN
      RAISE EXCEPTION '%: concessão inesperada na ACL (só o dono e SELECT para hermes_history_reader)', v;
    END IF;
    IF NOT has_table_privilege('hermes_history_reader', v, 'SELECT') THEN
      RAISE EXCEPTION '%: hermes_history_reader sem SELECT', v;
    END IF;
  END LOOP;
  IF has_table_privilege('hermes_history_reader', 'softcom_import.cadastro_de_vendas', 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
END
$verify$;

COMMIT;
