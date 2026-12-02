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

test('seller performance follow-up is additive and has a definition-only rollback',()=>{
 const forward=migration('057_optimize_monthly_seller_activity_v1.sql');
 const rollback=migration('rollback/057_restore_monthly_seller_activity_v1.sql');
 for(const sql of [forward,rollback]){
  // CREATE OR REPLACE replaces the view options: security_barrier is re-declared,
  // and the same final check as 055/056 runs before COMMIT.
  assert.match(sql,/CREATE OR REPLACE VIEW hermes_history\.monthly_seller_activity_v1 WITH \(security_barrier = true\) AS/);
  const verify=sql.indexOf('DO $verify$'),commit=sql.lastIndexOf('COMMIT;');
  assert.ok(verify>0&&verify<commit,'057 verify before COMMIT');
  for(const check of [/security_barrier ausente/,/concessão inesperada na ACL/,/acesso à tabela bruta/])
   assert.match(sql.slice(verify,commit),check);
  assert.match(sql,/seller_view_missing_or_owner_mismatch/);
  assert.match(sql,/hermes_history_reader com atributos inesperados/);
  assert.doesNotMatch(sql,/^\s*(DROP|GRANT|REVOKE|ALTER ROLE|CREATE INDEX|CREATE MATERIALIZED VIEW)\b/m);
 }
 // Join on a key that is NULL for invalid text; store/seller rules on the groups:
 // no selective row filter before the join (keeps hash joins, never a nested loop).
 assert.match(forward,/INNER JOIN calendar ON keyed\.date_key = calendar\.date_prefix/);
 assert.match(forward,/HAVING raw_store IN \(/);
 const validCte=forward.slice(forward.indexOf('valid AS ('),forward.indexOf('\n)\nSELECT',forward.indexOf('valid AS (')));
 assert.ok(validCte.includes('INNER JOIN calendar'),'valid CTE found');
 assert.doesNotMatch(validCte,/\bWHERE\b/);
 assert.match(forward,/current_date - date '2000-01-01'/);
 assert.doesNotMatch(forward,/LEFT JOIN|FULL JOIN|date_text::date|to_date\(/);
 const original=migration('056_create_monthly_seller_activity_v1.sql')
  .split('CREATE VIEW hermes_history.monthly_seller_activity_v1 WITH (security_barrier = true) AS\n')[1].split(';\n\nCOMMENT ON VIEW')[0];
 assert.ok(original&&original.length>500,'056 body found');
 assert.equal(rollback.split('CREATE OR REPLACE VIEW hermes_history.monthly_seller_activity_v1 WITH (security_barrier = true) AS\n')[1]
  .split(';\n\n-- Final check')[0],original);
 // A cancelled sale never reaches the numeric cast in 057.
 assert.match(forward,/WHEN coalesce\(cancelled_text IN \('true','1','sim','s'\), false\) THEN NULL::numeric/);
});
