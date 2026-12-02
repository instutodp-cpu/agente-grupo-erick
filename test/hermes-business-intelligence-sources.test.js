'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

const analyst=require('../platform/services/api/src/runtime/hermes-analyst-templates');
const sellers=require('../platform/services/api/src/runtime/hermes-seller-templates');

const migration=(name)=>fs.readFileSync(path.join(__dirname,'..','platform','migrations','hermes',name),'utf8');

test('commercial source switch is exact, fail-closed, and carries the v2 cut-start contract',()=>{
  const base=analyst.sourceConfigFromEnv({});
  assert.equal(base.commercial,analyst.SOURCE);
  assert.equal(base.cutStarts.commercial,'2025-01');
  const v2=analyst.sourceConfigFromEnv({
    HERMES_HISTORY_COMMERCIAL_VIEW:'hermes_history.monthly_commercial_v2'
  });
  assert.equal(v2.commercial,analyst.COMMERCIAL_V2_SOURCE);
  assert.equal(v2.cutStarts.commercial,null);
  assert.throws(()=>analyst.sourceConfigFromEnv({
    HERMES_HISTORY_COMMERCIAL_VIEW:'public.vw_faturamento_mensal'
  }),/history_commercial_source_invalid/);
  assert.throws(()=>analyst.sourceConfigFromEnv({
    HERMES_HISTORY_COMMERCIAL_VIEW:'hermes_history.monthly_commercial_v2',
    HERMES_HISTORY_COMMERCIAL_CUT_START:'2025-01'
  }),/history_cut_start_mismatch/);
  const sql=analyst.sqlFor(v2);
  assert.match(sql.period,/hermes_history\.monthly_commercial_v2/);
  assert.doesNotMatch(sql.period,/public\.vw_/);
  assert.match(analyst.sqlFor(v2).stores,/MATERIALIZED/);
});

test('seller source is opt-in and only the versioned view is accepted',()=>{
  assert.equal(sellers.sourceFromEnv({}),null);
  assert.equal(sellers.sourceFromEnv({
    HERMES_HISTORY_SELLER_VIEW:sellers.SELLER_SOURCE
  }),null);
  assert.throws(()=>sellers.sourceFromEnv({
    HERMES_HISTORY_SELLER_ENABLED:'true'
  }),/seller_source_config_invalid/);
  assert.throws(()=>sellers.sourceFromEnv({
    HERMES_HISTORY_SELLER_ENABLED:'true',
    HERMES_HISTORY_SELLER_VIEW:'hermes_history.other_view'
  }),/seller_source_config_invalid/);
  assert.equal(sellers.sourceFromEnv({
    HERMES_HISTORY_SELLER_ENABLED:'true',
    HERMES_HISTORY_SELLER_VIEW:sellers.SELLER_SOURCE
  }),sellers.SELLER_SOURCE);
});

test('commercial migration preserves the old view and restricts the new aggregate',()=>{
  const sql=migration('055_create_monthly_commercial_v2.sql');
  assert.match(sql,/CREATE VIEW hermes_history\.monthly_commercial_v2/);
  assert.match(sql,/softcom_import\.cadastro_de_vendas/);
  for(const store of ['CALCADOS','SIRINHAEM','MAGAZINE',String.raw`SPORTS-\(DESATIVADO\)`,'ERICK SPORTS','VARIEDADES'])
    assert.match(sql,new RegExp(store));
  for(const column of ['data_da_venda','lojaorigem','valor_pago','cancelado','registered','cancelled','noncancelled','last_day'])
    assert.match(sql,new RegExp(column));
  assert.match(sql,/GRANT SELECT ON hermes_history\.monthly_commercial_v2 TO hermes_history_reader/);
  assert.match(sql,/REVOKE ALL ON hermes_history\.monthly_commercial_v2 FROM PUBLIC/);
  assert.match(sql,/REVOKE ALL ON hermes_history\.monthly_commercial_v2 FROM anon/);
  assert.match(sql,/REVOKE ALL ON hermes_history\.monthly_commercial_v2 FROM authenticated/);
  assert.match(sql,/CREATE ROLE hermes_history_reader NOLOGIN NOINHERIT/);
  assert.match(sql,/hermes_history_reader com atributos inesperados/);
  assert.match(sql,/make_date/);
  assert.doesNotMatch(sql,/to_date\(/);
  assert.match(sql,/coalesce\(cancelled_text IN/);
  assert.doesNotMatch(sql,/AND paid_amount IS NOT NULL/);
  assert.match(sql,/REVOKE ALL ON TABLE softcom_import\.cadastro_de_vendas FROM hermes_history_reader/);
  assert.doesNotMatch(sql,/DROP VIEW IF EXISTS hermes_history\.monthly_commercial_2025_2026_v1/);
  assert.match(sql,/Rollback \(manual, reviewed/);
});

test('seller migration keeps codes per store and never invents names',()=>{
  const sql=migration('056_create_monthly_seller_activity_v1.sql');
  assert.match(sql,/CREATE VIEW hermes_history\.monthly_seller_activity_v1/);
  assert.match(sql,/GROUP BY 1, 2, 3, 4/);
  assert.match(sql,/seller_code/);
  assert.match(sql,/Código ' \|\| seller_code/);
  assert.match(sql,/GRANT SELECT ON hermes_history\.monthly_seller_activity_v1 TO hermes_history_reader/);
  assert.match(sql,/REVOKE ALL ON hermes_history\.monthly_seller_activity_v1 FROM PUBLIC/);
  assert.match(sql,/REVOKE ALL ON hermes_history\.monthly_seller_activity_v1 FROM anon/);
  assert.match(sql,/REVOKE ALL ON hermes_history\.monthly_seller_activity_v1 FROM authenticated/);
  assert.doesNotMatch(sql,/JOIN .*cadastro|nome.*vendedor/i);
  assert.match(sql,/make_date/);
  assert.doesNotMatch(sql,/to_date\(/);
  assert.match(sql,/coalesce\(cancelled_text IN/);
  assert.doesNotMatch(sql,/AND paid_amount IS NOT NULL/);
});

test('isolated migration test exercises malformed data and non-superuser application',()=>{
  const sql=fs.readFileSync(path.join(__dirname,'..','platform','scripts','hermes-business-intelligence-postgres.integration.js'),'utf8');
  assert.match(sql,/hermes_migration_runner/);
  assert.match(sql,/2026-02-31/);
  assert.match(sql,/31\/02\/2019/);
  assert.match(sql,/2099-01-01/);
  assert.match(sql,/cancelled.*noncancelled/s);
  assert.match(sql,/can_select/);
  assert.match(sql,/can_insert/);
  // Worst-case default privileges and the in-transaction ACL check.
  assert.match(sql,/ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner GRANT ALL ON TABLES TO anon, authenticated, service_role/);
  assert.match(sql,/ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role/);
  assert.match(sql,/ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner GRANT ALL ON SEQUENCES TO anon, authenticated, service_role/);
  // 057/058/059: every mandatory case of the transactional freshness, checked
  // right after the event (no sleep, no statistics), and the branch read from the reader's plan.
  for(const proof of [/'committed insert, queried at once'/,/'committed update'/,/'committed delete'/,
    /'committed write, writer still busy \(statistics not flushed\)'/,/'COPY'/,/'rolled-back import'/,/'rolled-back savepoint'/,
    /'rolled-back truncate'/,/'write in progress during the refresh'/,/'write committed between the final read and the refresh commit'/,
    /'first concurrent import committed'/,/'truncate and reload'/,/'statistics reset'/,/'cached statistics session'/,
    /session_replication_role='replica'/,/'trigger disabled and a write without record'/,/'trigger dropped'/,
    /'trigger function replaced'/,/VACUUM FULL/,/'write record truncated'/,/'live view redefined'/,
    /'source table renamed \(replaced\)'/,/'the recorded next day arrived'/,/'snapshot ahead of the reader day'/,
    /HERMES_POSTGRES_RESTART_COMMAND/,/'after restart and statistics reset'/,/status,'busy'/,/\^55P03: /,
    /status,'backoff'/,/status,'halted'/,/'after the backoff window'/,/hermes_history_refresher/,/never executed/,
    /rollback restores the 055\/056 views exactly/,/rollback restores the source table/,/elapsed<500/,/each<50/])
   assert.match(sql,proof);
  assert.doesNotMatch(sql,/pg_stat_force_next_flush|expectFresh/,'no waiting for statistics');
  assert.match(sql,/concessão inesperada na ACL/);
  assert.match(sql,/security_barrier=true/);
});

test('both migrations match the existing views and verify their own result before COMMIT',()=>{
  for(const [name,view] of [['055_create_monthly_commercial_v2.sql','monthly_commercial_v2'],
    ['056_create_monthly_seller_activity_v1.sql','monthly_seller_activity_v1']]){
    const sql=migration(name);
    // security_barrier like the V1 and product views found in production.
    assert.match(sql,new RegExp('CREATE VIEW hermes_history\\.'+view+' WITH \\(security_barrier = true\\) AS'));
    // Supabase default privileges may grant service_role: revoked like anon/authenticated.
    assert.match(sql,new RegExp("REVOKE ALL ON hermes_history\\."+view+" FROM service_role"));
    // The final check runs before COMMIT, in the same transaction.
    const verify=sql.indexOf('DO $verify$'),commit=sql.lastIndexOf('COMMIT;');
    assert.ok(verify>0&&verify<commit,name+' verify before COMMIT');
    for(const check of [/dono diferente do papel que aplica/,/security_barrier ausente/,
      /concessão inesperada na ACL/,/hermes_history_reader sem SELECT/,/acesso à tabela bruta/])
      assert.match(sql.slice(verify,commit),check);
    // Never alters role attributes (non-superuser postgres in Supabase).
    assert.doesNotMatch(sql,/ALTER ROLE/);
  }
});

test('the production application runbook carries the exact migration SQL and its gates',()=>{
  const crypto=require('node:crypto');
  const doc=fs.readFileSync(path.join(__dirname,'..','platform','docs','HERMES_BI_V2_PRODUCTION_APPLICATION.md'),'utf8');
  for(const name of ['055_create_monthly_commercial_v2.sql','056_create_monthly_seller_activity_v1.sql']){
    const file=fs.readFileSync(path.join(__dirname,'..','platform','migrations','hermes',name));
    const sha=crypto.createHash('sha256').update(file).digest('hex');
    // Appendix is a generated copy: same bytes (trailing newline aside) and same sha256 quoted.
    assert.ok(doc.includes('```sql\n'+file.toString('utf8').trimEnd()+'\n```'),name+' appendix drifted');
    assert.ok(doc.includes(name+'` (sha256 `'+sha+'`)'),name+' sha256 not quoted');
  }
  // The runbook never enables runtime flags and keeps the fail-closed gates.
  for(const gate of [/Fase 0/,/Rollback/,/divergencias = 0/,/security_barrier=true/,/2\.500 ms/,/Flags V2\/vendedores: DESLIGADAS/])
    assert.match(doc,gate);
  assert.doesNotMatch(doc,/HERMES_HISTORY_COMMERCIAL_VIEW=hermes_history|SELLER_ENABLED=true/);
});

test('the 057–059 production procedure carries the exact SQL and keeps its gates',()=>{
  const crypto=require('node:crypto');
  const doc=fs.readFileSync(path.join(__dirname,'..','platform','docs','HERMES_BI_AGGREGATES_PRODUCTION_APPLICATION.md'),'utf8');
  for(const name of ['057_track_sales_source_versions.sql','058_persist_history_aggregates.sql','059_create_history_refresher_role.sql',
    'rollback/057_untrack_sales_source_versions.sql','rollback/058_restore_live_history_views.sql','rollback/059_drop_history_refresher_role.sql']){
    const file=fs.readFileSync(path.join(__dirname,'..','platform','migrations','hermes',name));
    const sha=crypto.createHash('sha256').update(file).digest('hex');
    // Appendix is a generated copy: same bytes (trailing newline aside) and the same sha256 quoted twice.
    assert.ok(doc.includes('```sql\n'+file.toString('utf8').trimEnd()+'\n```'),name+' appendix drifted');
    assert.ok(doc.includes(name+'` (sha256 `'+sha+'`)'),name+' sha256 not quoted in the appendix');
    assert.ok(doc.includes('`'+name+'` → `'+sha+'`'),name+' sha256 not quoted in the rules');
  }
  for(const gate of [/Fase G0/,/\| C0 \|/,/\| C1 \|/,/\| C13 \|/,/2\.500 ms/,/1\.000 ms/,/never executed/,/so_no_retrato = 0/,
    /ALTERAÇÃO ESTRUTURAL NA TABELA DE ORIGEM/,/aprovação humana/,/B1p/,
    /fa990013048e6881a524f8c161bcc84b/,/7e199fc5fbf3c1ad18fd2ea3cb7b16a4/,/Flags V2\/vendedores: DESLIGADAS/,/### G9 — Rollback/,
    /B1–B9 são as \*\*mesmas\*\* de `HERMES_BI_V2_PRODUCTION_APPLICATION\.md`/])
    assert.match(doc,gate);
  assert.doesNotMatch(doc,/HERMES_HISTORY_COMMERCIAL_VIEW=hermes_history|SELLER_ENABLED=true|SET (LOCAL )?(statement_timeout|work_mem)/);
  // The 055/056 runbook points to it and orders the rollbacks.
  const v2=fs.readFileSync(path.join(__dirname,'..','platform','docs','HERMES_BI_V2_PRODUCTION_APPLICATION.md'),'utf8');
  assert.match(v2,/rodar \*\*antes\*\* os rollbacks de 059, 058 e 057/);
  assert.match(v2,/ERICK SPORTS e MAGAZINE começam em `2011-04`/);
  assert.doesNotMatch(v2,/CALCADOS começando em `2011-04`/);
});

test('every aggregate consumer is bound to the configured source, never to process.env',()=>{
  const memory=require('../platform/services/api/src/runtime/hermes-business-evidence-memory');
  const curator=require('../platform/services/api/src/runtime/hermes-automemory-curator');
  const coverage=require('../platform/services/api/src/runtime/hermes-history-coverage');
  const v1=analyst.sourceConfigFromEnv({});
  const v2=analyst.sourceConfigFromEnv({HERMES_HISTORY_COMMERCIAL_VIEW:analyst.COMMERCIAL_V2_SOURCE});
  const meta={template:'period',metric:'records',period:'2026-05',other_period:null,store:null,window:null};
  // Same period under both sources: only the configured one is usable.
  assert.equal(memory.compatible(meta,v2.commercial,coverage.BASELINE,v2),true);
  assert.equal(memory.compatible(meta,v2.commercial,coverage.BASELINE,v1),false);
  assert.equal(memory.compatible(meta,v1.commercial,coverage.BASELINE,v1),true);
  assert.equal(memory.compatible(null,v1.commercial,coverage.BASELINE,v1),false); // legacy
  const now=Date.parse('2026-11-30T12:00:00Z');
  const item={kind:'verified_aggregate',source:v2.commercial,aggregate:meta,
    expires_at:new Date(now+3600000).toISOString()};
  assert.equal(curator.usable(item,now,{coverage:coverage.BASELINE,sources:v2}),true);
  assert.equal(curator.usable(item,now,{coverage:coverage.BASELINE,sources:v1}),false);
  assert.equal(curator.usable({...item,aggregate:undefined},now,{coverage:coverage.BASELINE,sources:v2}),false);
  for(const file of [
    'platform/services/api/src/runtime/hermes-business-evidence-memory.js',
    'platform/services/api/src/runtime/hermes-automemory-curator.js',
    'platform/services/api/src/runtime/hermes-brain-automemory-publication.js',
    'platform/services/api/src/runtime/hermes-governed-agent.js',
    'platform/services/api/src/runtime/hermes-codex-fallback.js'
  ]){
    const source=fs.readFileSync(path.join(__dirname,'..',file),'utf8').replace(/\/\/.*$/gm,'');
    assert.match(source,/checkSources|compatible|usable|coverage,sources/,file);
    assert.doesNotMatch(source,/process\.env/,file);
  }
});

test('migrations applied in production are never rewritten',()=>{
 const crypto=require('node:crypto');
 // sha256 checked by the production application of 30/11–02/12 (PR #590 procedure).
 const applied={
  '055_create_monthly_commercial_v2.sql':'a19cfd46c33edb5fd556c80904c125b9335ae56804937f92e30c9d05dc3aa89e',
  '056_create_monthly_seller_activity_v1.sql':'1be2f3d5f689b33f3b3d26ee1aa21eeea321e2ec892cb73a1cf8c2be75e119d3'
 };
 for(const [name,sha] of Object.entries(applied)){
  const file=fs.readFileSync(path.join(__dirname,'..','platform','migrations','hermes',name));
  assert.equal(crypto.createHash('sha256').update(file).digest('hex'),sha,name+' is applied in production: add a new migration instead');
 }
});

test('057 records every write to the source in the writing transaction, and nothing else',()=>{
 const forward=migration('057_track_sales_source_versions.sql');
 const rollback=migration('rollback/057_untrack_sales_source_versions.sql');
 // The structural change on the source table is declared for human approval.
 assert.match(forward,/STRUCTURAL CHANGE ON THE SOURCE TABLE: HUMAN APPROVAL REQUIRED/);
 // One statement trigger, AFTER INSERT/UPDATE/DELETE/TRUNCATE, always enabled (also in replica mode).
 assert.match(forward,/CREATE TRIGGER hermes_history_source_change\n  AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON softcom_import\.cadastro_de_vendas\n  FOR EACH STATEMENT EXECUTE FUNCTION hermes_history\.record_source_change\(\);/);
 assert.match(forward,/ALTER TABLE softcom_import\.cadastro_de_vendas ENABLE ALWAYS TRIGGER hermes_history_source_change;/);
 assert.equal((forward.match(/ALTER TABLE softcom_import/g)||[]).length,1,'no other change to the source table');
 assert.doesNotMatch(forward,/FOR EACH ROW|ALTER TABLE softcom_import\.cadastro_de_vendas (ADD|DROP|ALTER|OWNER|RENAME)|CREATE INDEX|GRANT /);
 // The record: the transaction id, in the same transaction; no data, no statistics.
 assert.match(forward,/VALUES \(pg_current_xact_id\(\), statement_timestamp\(\)\)\n  ON CONFLICT \(xid\) DO NOTHING;/);
 assert.match(forward,/LANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path = pg_catalog, pg_temp/);
 assert.doesNotMatch(forward,/pg_stat_get|track_counts|EXCEPTION WHEN/);
 assert.match(forward,/ALTER TABLE hermes_history\.source_change_log ENABLE ROW LEVEL SECURITY;/);
 assert.match(forward,/REVOKE ALL ON FUNCTION hermes_history\.record_source_change\(\) FROM PUBLIC;/);
 const verify=forward.indexOf('DO $verify$'),commit=forward.lastIndexOf('COMMIT;');
 assert.ok(verify>0&&verify<commit,'057 verify before COMMIT');
 for(const check of [/tgtype = 60 AND tgenabled = 'A'/,/SECURITY DEFINER ou sem search_path fixo/,/concessão inesperada na ACL/,/acesso à tabela bruta/])
  assert.match(forward.slice(verify,commit),check);
 // Rollback: the trigger first, only after 058's rollback; the table returns to its previous structure.
 assert.match(rollback,/058 ainda aplicada: rodar antes o rollback da 058/);
 assert.deepEqual(rollback.match(/^DROP [^;]+;/gm),['DROP TRIGGER hermes_history_source_change ON softcom_import.cadastro_de_vendas;',
  'DROP FUNCTION hermes_history.record_source_change();','DROP TABLE hermes_history.source_change_log;']);
});

test('058 keeps 055/056 as applied and answers from the snapshot only while MVCC proves it current',()=>{
 const forward=migration('058_persist_history_aggregates.sql');
 const rollback=migration('rollback/058_restore_live_history_views.sql');
 // 055/056 are renamed, never redefined; no trigger, index or change on the raw table here.
 assert.match(forward,/ALTER VIEW hermes_history\.monthly_commercial_v2 RENAME TO monthly_commercial_v2_live;/);
 assert.match(forward,/ALTER VIEW hermes_history\.monthly_seller_activity_v1 RENAME TO monthly_seller_activity_v1_live;/);
 assert.doesNotMatch(forward,/CREATE OR REPLACE VIEW|DROP VIEW|DROP TABLE|ALTER ROLE|CREATE TRIGGER|CREATE INDEX|ALTER TABLE softcom_import|MATERIALIZED VIEW|statement_timeout|work_mem/);
 for(const view of ['history_aggregate_freshness','history_aggregate_status','monthly_commercial_v2','monthly_seller_activity_v1'])
  assert.match(forward,new RegExp('CREATE VIEW hermes_history\\.'+view+' WITH \\(security_barrier = true\\) AS'));
 // The P0: freshness never comes from statistics.
 assert.doesNotMatch(forward,/pg_stat_get_tuples|pg_stat_clear_snapshot|track_counts/);
 // MVCC: the snapshot of the statement that read the source, and committed write records outside it.
 assert.match(forward,/pg_current_snapshot\(\) AS snap,/);
 assert.match(forward,/WHERE l\.xid >= pg_snapshot_xmin\(r\.source_snapshot\)\n        AND NOT pg_visible_in_snapshot\(l\.xid, r\.source_snapshot\)\)/);
 // Catalog identity of everything that could change the data without a record.
 for(const check of ["tg.tgenabled = 'A'",'tg.xmin = r.trigger_xmin','fn.xmin = r.trigger_function_xmin','src.xmin = r.source_xmin',
   'lg.xmin = r.change_log_xmin','lc.xmin = r.commercial_live_xmin','ls.xmin = r.seller_live_xmin',
   "r.last_included_day <= to_char(current_date, 'YYYY-MM-DD')","to_char(current_date, 'YYYYMMDD') < r.next_change_key"])
  assert.ok(forward.includes(check),check);
 assert.match(forward,/\) IS TRUE AS fresh/);
 // Each contract view: the snapshot branch only while fresh, the live branch otherwise.
 assert.equal((forward.match(/WHERE \(SELECT fresh FROM freshness\)\nUNION ALL\n/g)||[]).length,2);
 assert.equal((forward.match(/WHERE NOT \(SELECT fresh FROM freshness\);/g)||[]).length,2);
 // Refresh: serialized, READ COMMITTED, one statement for data and metadata, recorded values never re-read.
 const refresh=forward.slice(forward.indexOf('CREATE FUNCTION hermes_history.refresh_history_aggregates(origin'),
  forward.indexOf('CREATE FUNCTION hermes_history.refresh_history_aggregates_if_stale'));
 assert.match(refresh,/LOCK TABLE hermes_history\.history_aggregate_refresh IN EXCLUSIVE MODE;/);
 assert.match(refresh,/transaction_isolation'\) <> 'read committed'/);
 assert.match(refresh,/a tabela de vendas foi substituída ou renomeada/);
 assert.match(refresh,/gatilho de registro desativado ou removido durante a atualização/);
 assert.equal((refresh.match(/pg_current_snapshot\(\)/g)||[]).length,1,'one snapshot, taken in the data statement');
 const values=refresh.slice(refresh.indexOf('INSERT INTO hermes_history.history_aggregate_refresh AS r'),refresh.indexOf('ON CONFLICT (singleton)'));
 assert.doesNotMatch(values,/pg_|SELECT/,'state values come from the data statement, never re-read');
 assert.match(refresh,/DELETE FROM hermes_history\.source_change_log WHERE xid < pg_snapshot_xmin\(m\.snap\);/);
 // Unattended refresh: idempotent, busy, backoff, halt, audited failure.
 const auto=forward.slice(forward.indexOf('CREATE FUNCTION hermes_history.refresh_history_aggregates_if_stale'));
 for(const step of [/'fresh'::text/,/IN EXCLUSIVE MODE NOWAIT/,/'busy'::text/,/'backoff'::text/,/IF streak >= 5 THEN/,/'halted'::text/,
   /EXCEPTION WHEN OTHERS THEN/,/'automatic', 'failed'/,/LANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path = pg_catalog, pg_temp/])
  assert.match(auto,step);
 // Grants: owner only, except SELECT on the two contract views for the reader.
 assert.match(forward,/REVOKE ALL ON FUNCTION hermes_history\.refresh_history_aggregates\(text\) FROM PUBLIC;/);
 assert.match(forward,/REVOKE ALL ON FUNCTION hermes_history\.refresh_history_aggregates_if_stale\(\) FROM PUBLIC;/);
 assert.match(forward,/REVOKE ALL ON SEQUENCE hermes_history\.history_aggregate_refresh_runs_id_seq FROM PUBLIC;/);
 assert.deepEqual(forward.match(/GRANT [A-Z]+ ON [^;']+/g),
  ['GRANT SELECT ON hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1 TO hermes_history_reader']);
 for(const table of ['monthly_commercial_v2_snapshot','monthly_seller_activity_v1_snapshot','history_aggregate_refresh','history_aggregate_refresh_runs'])
  assert.match(forward,new RegExp('ALTER TABLE hermes_history\\.'+table+' ENABLE ROW LEVEL SECURITY;'));
 for(const sql of [forward,rollback]){
  const verify=sql.indexOf('DO $verify$'),commit=sql.lastIndexOf('COMMIT;');
  assert.ok(verify>0&&verify<commit,'verify before COMMIT');
  for(const check of [/security_barrier ausente/,/concessão inesperada na ACL/,/acesso à tabela bruta/])
   assert.match(sql.slice(verify,commit),check);
  assert.match(sql,/SET LOCAL lock_timeout = '2s';/);
 }
 assert.match(forward.slice(forward.indexOf('DO $verify$')),/colunas de % diferentes das da view aplicada/);
 assert.match(forward,/057 ausente: o registro transacional de escritas é pré-requisito/);
 // Rollback: drops only 058 objects, renames the applied views back, re-grants the reader; refuses while 059 is applied.
 assert.match(rollback,/rodar antes o rollback da 059/);
 assert.match(rollback,/ALTER VIEW hermes_history\.monthly_commercial_v2_live RENAME TO monthly_commercial_v2;/);
 assert.match(rollback,/ALTER VIEW hermes_history\.monthly_seller_activity_v1_live RENAME TO monthly_seller_activity_v1;/);
 assert.match(rollback,/GRANT SELECT ON hermes_history\.monthly_commercial_v2, hermes_history\.monthly_seller_activity_v1\n  TO hermes_history_reader;/);
 assert.doesNotMatch(rollback,/CREATE (OR REPLACE )?VIEW|TRIGGER|ALTER ROLE/);
 assert.deepEqual(rollback.match(/^DROP [^;]+;/gm),[
  'DROP VIEW hermes_history.monthly_seller_activity_v1;','DROP VIEW hermes_history.monthly_commercial_v2;',
  'DROP VIEW hermes_history.history_aggregate_status;','DROP VIEW hermes_history.history_aggregate_freshness;',
  'DROP FUNCTION hermes_history.refresh_history_aggregates_if_stale();','DROP FUNCTION hermes_history.refresh_history_aggregates(text);',
  'DROP TABLE hermes_history.history_aggregate_refresh_runs;','DROP TABLE hermes_history.monthly_seller_activity_v1_snapshot;',
  'DROP TABLE hermes_history.monthly_commercial_v2_snapshot;','DROP TABLE hermes_history.history_aggregate_refresh;']);
});

test('059 gives the unattended refresh a dedicated identity that can do nothing else',()=>{
 const forward=migration('059_create_history_refresher_role.sql');
 const rollback=migration('rollback/059_drop_history_refresher_role.sql');
 assert.match(forward,/CREATE ROLE hermes_history_refresher NOLOGIN NOINHERIT;/);
 assert.deepEqual(forward.match(/^GRANT [^;]+;/gm),['GRANT USAGE ON SCHEMA hermes_history TO hermes_history_refresher;',
  'GRANT EXECUTE ON FUNCTION hermes_history.refresh_history_aggregates_if_stale() TO hermes_history_refresher;']);
 assert.doesNotMatch(forward,/PASSWORD|LOGIN [^N]|hermes_history_reader TO|GRANT [^;]*hermes_history_reader/);
 const verify=forward.indexOf('DO $verify$'),commit=forward.lastIndexOf('COMMIT;');
 assert.ok(verify>0&&verify<commit,'059 verify before COMMIT');
 for(const check of [/atributos inesperados/,/membro de outro papel/,/só a atualização automática/,/com acesso a %/])
  assert.match(forward.slice(verify,commit),check);
 assert.match(rollback,/DROP ROLE hermes_history_refresher;/);
});
