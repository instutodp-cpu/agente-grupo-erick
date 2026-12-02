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
  // 057: staleness on every kind of write and the snapshot/live branch read from the reader's plan.
  for(const proof of [/stale\('insert'/,/stale\('update'/,/stale\('delete'/,/stale\('aborted insert'/,
    /stale\('statistics reset'/,/stale\('truncate and reload'/,/the recorded next day arrived/,/never executed/,
    /rollback restores the 055\/056 views exactly/,/elapsed<500/])
   assert.match(sql,proof);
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

test('the 057 production procedure carries the exact SQL and keeps its gates',()=>{
  const crypto=require('node:crypto');
  const doc=fs.readFileSync(path.join(__dirname,'..','platform','docs','HERMES_BI_AGGREGATES_PRODUCTION_APPLICATION.md'),'utf8');
  for(const name of ['057_persist_history_aggregates.sql','rollback/057_restore_live_history_views.sql']){
    const file=fs.readFileSync(path.join(__dirname,'..','platform','migrations','hermes',name));
    const sha=crypto.createHash('sha256').update(file).digest('hex');
    // Appendix is a generated copy: same bytes (trailing newline aside) and the same sha256 quoted twice.
    assert.ok(doc.includes('```sql\n'+file.toString('utf8').trimEnd()+'\n```'),name+' appendix drifted');
    assert.ok(doc.includes(name+'` (sha256 `'+sha+'`)'),name+' sha256 not quoted in the appendix');
    assert.ok(doc.includes('`'+name+'` → `'+sha+'`'),name+' sha256 not quoted in the rules');
  }
  for(const gate of [/Fase G0/,/\| C1 \|/,/\| C12 \|/,/2\.500 ms/,/1\.000 ms/,/never executed/,/so_no_retrato = 0/,
    /fa990013048e6881a524f8c161bcc84b/,/7e199fc5fbf3c1ad18fd2ea3cb7b16a4/,/Flags V2\/vendedores: DESLIGADAS/,/### Rollback \(G9\)/,
    /mesmas\*\* B1–B9 de `HERMES_BI_V2_PRODUCTION_APPLICATION\.md`/])
    assert.match(doc,gate);
  assert.doesNotMatch(doc,/HERMES_HISTORY_COMMERCIAL_VIEW=hermes_history|SELLER_ENABLED=true|SET (LOCAL )?(statement_timeout|work_mem)/);
  // The 055/056 runbook points to it and orders the rollbacks.
  const v2=fs.readFileSync(path.join(__dirname,'..','platform','docs','HERMES_BI_V2_PRODUCTION_APPLICATION.md'),'utf8');
  assert.match(v2,/rodar \*\*antes\*\* o rollback da 057/);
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

test('persistent aggregates keep 055/056 as applied and answer from the snapshot only while it is fresh',()=>{
 const forward=migration('057_persist_history_aggregates.sql');
 const rollback=migration('rollback/057_restore_live_history_views.sql');
 // 055/056 are renamed, never redefined; no trigger, index or change on the raw table.
 assert.match(forward,/ALTER VIEW hermes_history\.monthly_commercial_v2 RENAME TO monthly_commercial_v2_live;/);
 assert.match(forward,/ALTER VIEW hermes_history\.monthly_seller_activity_v1 RENAME TO monthly_seller_activity_v1_live;/);
 assert.doesNotMatch(forward,/CREATE OR REPLACE VIEW|DROP VIEW|DROP TABLE|ALTER ROLE|CREATE TRIGGER|CREATE INDEX|ALTER TABLE softcom_import|SECURITY DEFINER|MATERIALIZED VIEW|statement_timeout|work_mem/);
 for(const view of ['history_aggregate_status','monthly_commercial_v2','monthly_seller_activity_v1'])
  assert.match(forward,new RegExp('CREATE VIEW hermes_history\\.'+view+' WITH \\(security_barrier = true\\) AS'));
 // Each contract view: the snapshot branch only while fresh, the live branch otherwise.
 assert.equal((forward.match(/WHERE \(SELECT fresh FROM freshness\)\nUNION ALL\n/g)||[]).length,2);
 assert.equal((forward.match(/WHERE NOT \(SELECT fresh FROM freshness\);/g)||[]).length,2);
 assert.equal((forward.match(/coalesce\(\(SELECT s\.fresh FROM hermes_history\.history_aggregate_status s\), false\)/g)||[]).length,2);
 // Freshness: any write, truncate/rewrite or statistics reset; and the calendar bounds.
 for(const signal of ["current_setting('track_counts') = 'on'",'pg_relation_filenode(','pg_stat_get_tuples_inserted(',
  'pg_stat_get_tuples_updated(','pg_stat_get_tuples_deleted(',"r.last_included_day <= to_char(current_date, 'YYYY-MM-DD')",
  "to_char(current_date, 'YYYYMMDD') < r.next_change_key"])
  assert.ok(forward.includes(signal),signal);
 // Refresh: serialized, READ COMMITTED, source signature read before and after, all or nothing.
 assert.match(forward,/LOCK TABLE hermes_history\.history_aggregate_refresh IN EXCLUSIVE MODE/);
 assert.match(forward,/transaction_isolation'\) <> 'read committed'/);
 assert.equal((forward.match(/PERFORM pg_stat_clear_snapshot\(\);/g)||[]).length,2);
 assert.match(forward,/a tabela de vendas mudou durante a atualização/);
 assert.match(forward,/FROM hermes_history\.monthly_commercial_v2_live\n    RETURNING last_day/);
 assert.match(forward,/FROM hermes_history\.monthly_seller_activity_v1_live\n    RETURNING 1/);
 // Grants: owner only, except SELECT on the two contract views for the reader.
 assert.match(forward,/REVOKE ALL ON FUNCTION hermes_history\.refresh_history_aggregates\(\) FROM PUBLIC;/);
 assert.deepEqual(forward.match(/GRANT [A-Z]+ ON [^;']+/g),
  ['GRANT SELECT ON hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1 TO hermes_history_reader']);
 for(const table of ['monthly_commercial_v2_snapshot','monthly_seller_activity_v1_snapshot','history_aggregate_refresh'])
  assert.match(forward,new RegExp('ALTER TABLE hermes_history\\.'+table+' ENABLE ROW LEVEL SECURITY;'));
 for(const sql of [forward,rollback]){
  const verify=sql.indexOf('DO $verify$'),commit=sql.lastIndexOf('COMMIT;');
  assert.ok(verify>0&&verify<commit,'verify before COMMIT');
  for(const check of [/security_barrier ausente/,/concessão inesperada na ACL/,/acesso à tabela bruta/])
   assert.match(sql.slice(verify,commit),check);
  assert.match(sql,/SET LOCAL lock_timeout = '2s';/);
 }
 assert.match(forward.slice(forward.indexOf('DO $verify$')),/colunas de % diferentes das da view aplicada/);
 // Rollback: drops only 057 objects, renames the applied views back, re-grants the reader.
 assert.match(rollback,/ALTER VIEW hermes_history\.monthly_commercial_v2_live RENAME TO monthly_commercial_v2;/);
 assert.match(rollback,/ALTER VIEW hermes_history\.monthly_seller_activity_v1_live RENAME TO monthly_seller_activity_v1;/);
 assert.match(rollback,/GRANT SELECT ON hermes_history\.monthly_commercial_v2, hermes_history\.monthly_seller_activity_v1\n  TO hermes_history_reader;/);
 assert.doesNotMatch(rollback,/CREATE (OR REPLACE )?VIEW|softcom_import\.cadastro_de_vendas(?! *', 'SELECT')|ALTER ROLE/);
 assert.deepEqual(rollback.match(/^DROP [^;]+;/gm),[
  'DROP VIEW hermes_history.monthly_seller_activity_v1;','DROP VIEW hermes_history.monthly_commercial_v2;',
  'DROP VIEW hermes_history.history_aggregate_status;','DROP FUNCTION hermes_history.refresh_history_aggregates();',
  'DROP TABLE hermes_history.monthly_seller_activity_v1_snapshot;','DROP TABLE hermes_history.monthly_commercial_v2_snapshot;',
  'DROP TABLE hermes_history.history_aggregate_refresh;']);
});
