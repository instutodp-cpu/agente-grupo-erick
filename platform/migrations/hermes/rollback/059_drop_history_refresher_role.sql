-- Rollback of 059_create_history_refresher_role.sql (manual, reviewed).
-- Stop any scheduled job that uses the role BEFORE running this.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hermes_history_refresher') THEN
    RAISE EXCEPTION '059 não está aplicada';
  END IF;
END
$guard$;

REVOKE EXECUTE ON FUNCTION hermes_history.refresh_history_aggregates_if_stale() FROM hermes_history_refresher;
REVOKE USAGE ON SCHEMA hermes_history FROM hermes_history_refresher;
-- Fails (and nothing is changed) if the role still owns or is granted anything else.
DROP ROLE hermes_history_refresher;

COMMIT;
