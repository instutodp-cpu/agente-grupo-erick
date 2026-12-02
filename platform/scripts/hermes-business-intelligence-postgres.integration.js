'use strict';
// Runs only against the disposable PostgreSQL service in the CI job.
// It never connects to Supabase, production, a VPS, or a real business database.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {Pool}=require(require.resolve('pg',{paths:[path.resolve(__dirname,'../services/api')]}));

const DATABASE_URL=process.env.HERMES_POSTGRES_TEST_DATABASE_URL;
const SAFE_DB=/^postgres(?:ql)?:\/\/(?:[^@/]+(?::[^@/]*)?@)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/hermes_test(?:_[a-z0-9_-]+)?(?:\?.*)?$/i;
if(!SAFE_DB.test(DATABASE_URL||'')) throw new Error('hermes_bi_isolated_database_required');
const migration=name=>fs.readFileSync(
 path.resolve(__dirname,'../migrations/hermes',name),'utf8'
);
const createRoles=async pool=>{
 await pool.query(`DO $roles$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $roles$`);
 await pool.query('CREATE ROLE hermes_migration_runner NOLOGIN NOINHERIT CREATEROLE');
 await pool.query('CREATE ROLE hermes_test_importer NOLOGIN');
 await pool.query('GRANT CREATE ON DATABASE hermes_test TO hermes_migration_runner');
};
// Default privileges and grants of the test roles, so they can be dropped.
const dropTestRoles=async pool=>{
 await pool.query(`DO $drop$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='hermes_migration_runner') THEN
  EXECUTE 'DROP OWNED BY hermes_migration_runner';
 END IF;
END $drop$`);
 await pool.query('DROP ROLE IF EXISTS hermes_history_refresher');
 await pool.query('DROP ROLE IF EXISTS hermes_test_importer');
 await pool.query('DROP ROLE IF EXISTS hermes_migration_runner');
 await pool.query('DROP ROLE IF EXISTS hermes_unexpected_grantee');
 await pool.query('DROP ROLE IF EXISTS hermes_history_reader');
};
const setRole=async(pool,role,work)=>{
 const client=await pool.connect();
 try{
  await client.query('SET ROLE '+role);
  return await work(client);
 }catch(error){
  try{await client.query('ROLLBACK')}catch{}
  throw error;
 }finally{
  try{await client.query('RESET ROLE')}catch{}
  client.release();
 }
};
const asRole=async(pool,role,work)=>{
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  await client.query('SET LOCAL ROLE '+role);
  const result=await work(client);
  await client.query('ROLLBACK');
  return result;
 }catch(error){
  try{await client.query('ROLLBACK')}catch{}
  throw error;
 }finally{client.release()}
};

const MIGRATIONS={
 track:'057_track_sales_source_versions.sql',
 persist:'058_persist_history_aggregates.sql',
 role:'059_create_history_refresher_role.sql'
};
const ROLLBACKS={
 role:'rollback/059_drop_history_refresher_role.sql',
 persist:'rollback/058_restore_live_history_views.sql',
 track:'rollback/057_untrack_sales_source_versions.sql'
};
const AGGREGATES=[
 ['hermes_history.monthly_commercial_v2','month,raw_store'],
 ['hermes_history.monthly_seller_activity_v1','month,raw_store,seller_code']
];
const RAW='softcom_import.cadastro_de_vendas';
const IMPORTER='hermes_test_importer';
const applyAsRunner=(pool,name)=>setRole(pool,'hermes_migration_runner',c=>c.query(migration(name)));
const rowsOf=async(pool,relation,order)=>(await pool.query('SELECT * FROM '+relation+' ORDER BY '+order)).rows;
// The two contract views plus the renamed 055/056 views, by name.
const identity=async pool=>(await pool.query(`SELECT c.relname,c.oid::int AS oid,c.relowner::int AS owner,
  c.reloptions::text AS options,c.relacl::text AS acl,pg_get_viewdef(c.oid,true) AS definition
  FROM pg_class c WHERE c.relnamespace='hermes_history'::regnamespace AND c.relkind='v'
   AND c.relname IN ('monthly_commercial_v2','monthly_seller_activity_v1',
    'monthly_commercial_v2_live','monthly_seller_activity_v1_live') ORDER BY 1`)).rows;
const rawTriggers=async pool=>(await pool.query(`SELECT tgname,tgtype::int AS type,tgenabled::text AS enabled
  FROM pg_trigger WHERE tgrelid='${RAW}'::regclass AND NOT tgisinternal ORDER BY 1`)).rows;
// No wait, no retry: the record of a write commits with the write.
const freshness=async pool=>(await pool.query(
 'SELECT fresh FROM hermes_history.history_aggregate_freshness')).rows[0]?.fresh??null;
const statusOf=async pool=>(await pool.query('SELECT * FROM hermes_history.history_aggregate_status')).rows[0];
const refresh=async pool=>(await setRole(pool,'hermes_migration_runner',
 c=>c.query('SELECT * FROM hermes_history.refresh_history_aggregates()'))).rows[0];
const automatic=async(pool,role='hermes_migration_runner')=>(await setRole(pool,role,
 c=>c.query('SELECT * FROM hermes_history.refresh_history_aggregates_if_stale()'))).rows[0];
const runCount=async pool=>(await pool.query('SELECT count(*)::int AS n FROM hermes_history.history_aggregate_refresh_runs')).rows[0].n;
// A session of its own (several are open at once in the concurrency cases).
async function session(pool,role){
 const client=await pool.connect();
 if(role)await client.query('SET ROLE '+role);
 return {
  q:(text,values)=>client.query(text,values),
  async end(){try{await client.query('ROLLBACK')}catch{} try{await client.query('RESET ALL; RESET ROLE')}catch{} client.release()}
 };
}
// One write by the importer role (no privilege on hermes_history), committed.
async function importerWrites(pool,sql){
 const w=await session(pool,IMPORTER);
 try{await w.q(sql)}finally{await w.end()}
}
// The contract views give exactly the rows of the applied 055/056 views,
// whichever branch answers.
async function sameAsLive(pool,label){
 for(const [view,order] of AGGREGATES){
  assert.deepEqual(await rowsOf(pool,view,order),await rowsOf(pool,view+'_live',order),label+' '+view+' = live');
 }
}
// Which branch answered, from the reader's own plan: the other one never ran.
async function answeredBy(pool,branch,label){
 for(const [view] of AGGREGATES){
  const plan=(await asRole(pool,'hermes_history_reader',c=>c.query(
   'EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) SELECT * FROM '+view))).rows.map(r=>r['QUERY PLAN']).join('\n');
  const snapshot=/Seq Scan on \S+_snapshot \(never executed\)/.test(plan);
  const live=/Seq Scan on cadastro_de_vendas \(never executed\)/.test(plan);
  assert.deepEqual({snapshot,live},branch==='snapshot'?{snapshot:false,live:true}:{snapshot:true,live:false},
   label+' '+view+' answered by '+branch);
 }
}
// Immediately after the event, no sleep: freshness, the branch that answers,
// and exact equality with the live views.
async function expectState(pool,fresh,label){
 assert.equal(await freshness(pool),fresh,label+': fresh='+fresh);
 await answeredBy(pool,fresh?'snapshot':'live',label);
 await sameAsLive(pool,label);
}
async function staleThenRefreshed(pool,label){
 await expectState(pool,false,label);
 await refresh(pool);
 await expectState(pool,true,label+' + refresh');
}
const OWNER_ONLY='{hermes_migration_runner=X/hermes_migration_runner}';
async function verifyPrivileges(pool){
 const relations=await pool.query(`SELECT c.relname,c.relkind::text AS kind,c.reloptions::text AS options,c.relrowsecurity AS rls,
   (SELECT array_agg(DISTINCT coalesce(r.rolname::text,'PUBLIC') ORDER BY coalesce(r.rolname::text,'PUBLIC'))
    FROM aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid=a.grantee) AS grantees
   FROM pg_class c WHERE c.relnamespace='hermes_history'::regnamespace AND c.relkind IN ('r','v','S')
    AND c.relname<>'monthly_commercial_2025_2026_v1' ORDER BY 1`);
 const owner=['hermes_migration_runner'],shared=['hermes_history_reader','hermes_migration_runner'];
 const sb='{security_barrier=true}';
 assert.deepEqual(relations.rows,[
  {relname:'history_aggregate_freshness',kind:'v',options:sb,rls:false,grantees:owner},
  {relname:'history_aggregate_refresh',kind:'r',options:null,rls:true,grantees:owner},
  {relname:'history_aggregate_refresh_runs',kind:'r',options:null,rls:true,grantees:owner},
  {relname:'history_aggregate_refresh_runs_id_seq',kind:'S',options:null,rls:false,grantees:owner},
  {relname:'history_aggregate_status',kind:'v',options:sb,rls:false,grantees:owner},
  {relname:'monthly_commercial_v2',kind:'v',options:sb,rls:false,grantees:shared},
  {relname:'monthly_commercial_v2_live',kind:'v',options:sb,rls:false,grantees:owner},
  {relname:'monthly_commercial_v2_snapshot',kind:'r',options:null,rls:true,grantees:owner},
  {relname:'monthly_seller_activity_v1',kind:'v',options:sb,rls:false,grantees:shared},
  {relname:'monthly_seller_activity_v1_live',kind:'v',options:sb,rls:false,grantees:owner},
  {relname:'monthly_seller_activity_v1_snapshot',kind:'r',options:null,rls:true,grantees:owner},
  {relname:'source_change_log',kind:'r',options:null,rls:true,grantees:owner}
 ]);
 const functions=(await pool.query(`SELECT p.oid::regprocedure::text AS fn,p.prosecdef AS definer,p.proacl::text AS acl,
   p.proconfig::text AS config FROM pg_proc p WHERE p.pronamespace='hermes_history'::regnamespace ORDER BY 1`)).rows;
 assert.deepEqual(functions,[
  {fn:'hermes_history.record_source_change()',definer:true,acl:OWNER_ONLY,config:'{"search_path=pg_catalog, pg_temp"}'},
  {fn:'hermes_history.refresh_history_aggregates(text)',definer:false,acl:OWNER_ONLY,
   config:'{"search_path=pg_catalog, pg_temp",lock_timeout=5s}'},
  {fn:'hermes_history.refresh_history_aggregates_if_stale()',definer:true,acl:OWNER_ONLY,
   config:'{"search_path=pg_catalog, pg_temp",lock_timeout=5s}'}
 ]);
 assert.deepEqual(await rawTriggers(pool),[{tgname:'hermes_history_source_change',type:60,enabled:'A'}]);
 const contract=AGGREGATES.map(([view])=>view);
 const privateObjects=['hermes_history.monthly_commercial_v2_live','hermes_history.monthly_seller_activity_v1_live',
  'hermes_history.monthly_commercial_v2_snapshot','hermes_history.monthly_seller_activity_v1_snapshot',
  'hermes_history.history_aggregate_refresh','hermes_history.history_aggregate_refresh_runs',
  'hermes_history.history_aggregate_freshness','hermes_history.history_aggregate_status',
  'hermes_history.source_change_log',RAW];
 for(const role of ['hermes_history_reader','anon','authenticated','service_role']){
  for(const relation of [...contract,...privateObjects]){
   const can=(await pool.query(`SELECT has_table_privilege($1,$2,'SELECT') AS s,has_table_privilege($1,$2,'INSERT') AS i,
     has_table_privilege($1,$2,'UPDATE') AS u,has_table_privilege($1,$2,'DELETE') AS d`,[role,relation])).rows[0];
   assert.deepEqual(can,{s:role==='hermes_history_reader'&&contract.includes(relation),i:false,u:false,d:false},role+' '+relation);
  }
  for(const fn of functions){
   assert.equal((await pool.query(`SELECT has_function_privilege($1,$2,'EXECUTE') AS x`,[role,fn.fn])).rows[0].x,false,role+' '+fn.fn);
  }
 }
 // Effective, not only catalog: the reader reads the contract and nothing else.
 for(const view of contract)await asRole(pool,'hermes_history_reader',c=>c.query('SELECT * FROM '+view+' LIMIT 1'));
 for(const relation of privateObjects){
  await assert.rejects(asRole(pool,'hermes_history_reader',c=>c.query('SELECT 1 FROM '+relation+' LIMIT 1')),
   e=>e.code==='42501',relation);
 }
 for(const call of ['refresh_history_aggregates()','refresh_history_aggregates_if_stale()']){
  await assert.rejects(asRole(pool,'hermes_history_reader',c=>c.query('SELECT * FROM hermes_history.'+call)),e=>e.code==='42501');
 }
 for(const role of ['anon','authenticated','service_role']){
  for(const view of contract){
   await assert.rejects(asRole(pool,role,c=>c.query('SELECT 1 FROM '+view+' LIMIT 1')),e=>e.code==='42501');
  }
 }
}

// 057 + 058 on top of the applied 055/056: trigger in place, rename (same OID,
// definition, options), fallback before the first refresh, exact snapshot,
// owner-only refresh, exact rollback, twice.
async function verifyPersistentAggregates(pool,label){
 const before=await identity(pool);
 assert.equal(before.length,2,label+' only the 055/056 views');
 for(const view of before)assert.equal(view.options,'{security_barrier=true}');
 const triggersBefore=await rawTriggers(pool);
 const rows={};
 for(const [view,order] of AGGREGATES)rows[view]=await rowsOf(pool,view,order);
 const v1=(await pool.query("SELECT pg_get_viewdef('hermes_history.monthly_commercial_2025_2026_v1'::regclass,true) AS sql")).rows;
 const renamed=async()=>{
  const now=await identity(pool);
  for(const old of before){
   const live=now.find(v=>v.relname===old.relname+'_live');
   assert.ok(live,label+' '+old.relname+' renamed');
   assert.deepEqual({oid:live.oid,owner:live.owner,options:live.options,definition:live.definition},
    {oid:old.oid,owner:old.owner,options:old.options,definition:old.definition},label+' '+old.relname+' kept as applied');
   // PostgreSQL 17 adds MAINTAIN (m) to the owner's privileges.
   assert.equal(live.acl.replace('=arwdDxtm/','=arwdDxt/'),'{hermes_migration_runner=arwdDxt/hermes_migration_runner}',
    label+' live view owner only');
  }
 };
 for(let cycle=0;cycle<2;cycle++){
  await applyAsRunner(pool,MIGRATIONS.track);
  assert.deepEqual(await rawTriggers(pool),[...triggersBefore,{tgname:'hermes_history_source_change',type:60,enabled:'A'}]);
  await applyAsRunner(pool,MIGRATIONS.persist);
  await renamed();
  assert.equal(await freshness(pool),null,label+' no refresh yet');
  await answeredBy(pool,'live',label+' before the first refresh');
  for(const [view,order] of AGGREGATES)assert.deepEqual(await rowsOf(pool,view,order),rows[view],label+' fallback rows');
  const result=await refresh(pool);
  assert.equal(result.commercial_rows,rows[AGGREGATES[0][0]].length);
  assert.equal(result.seller_rows,rows[AGGREGATES[1][0]].length);
  await expectState(pool,true,label+' after refresh');
  for(const [view,order] of AGGREGATES)assert.deepEqual(await rowsOf(pool,view,order),rows[view],label+' snapshot rows');
  await verifyPrivileges(pool);
  await assert.rejects(applyAsRunner(pool,MIGRATIONS.track),/057 já aplicada/);
  await assert.rejects(applyAsRunner(pool,MIGRATIONS.persist),/058 já aplicada/);
  await assert.rejects(applyAsRunner(pool,ROLLBACKS.track),/058 ainda aplicada/);
  await applyAsRunner(pool,ROLLBACKS.persist);
  assert.deepEqual(await identity(pool),before,label+' rollback restores the 055/056 views exactly');
  for(const [view,order] of AGGREGATES)assert.deepEqual(await rowsOf(pool,view,order),rows[view],label+' rows after rollback');
  await applyAsRunner(pool,ROLLBACKS.track);
  assert.deepEqual(await rawTriggers(pool),triggersBefore,label+' rollback restores the source table');
  assert.equal((await pool.query("SELECT to_regclass('hermes_history.source_change_log') AS r")).rows[0].r,null);
  assert.deepEqual((await pool.query("SELECT pg_get_viewdef('hermes_history.monthly_commercial_2025_2026_v1'::regclass,true) AS sql")).rows,v1);
 }
 await assert.rejects(applyAsRunner(pool,ROLLBACKS.persist),/058 não está aplicada/);
 await assert.rejects(applyAsRunner(pool,ROLLBACKS.track),/057 não está aplicada/);
 await assert.rejects(applyAsRunner(pool,MIGRATIONS.persist),/057 ausente/);
 await applyAsRunner(pool,MIGRATIONS.track);
 await applyAsRunner(pool,MIGRATIONS.persist);
 await refresh(pool);
 await expectState(pool,true,label+' reapplied');
 console.log('Hermes BI persistent aggregates '+label+': trigger, rename, fallback, exact snapshot, privileges and exact rollback PASS ('+
  rows[AGGREGATES[0][0]].length+' commercial, '+rows[AGGREGATES[1][0]].length+' seller aggregates)');
}

// Transactional freshness: every case checked right after the event, with
// no sleep and no statistics; the answer is always exactly the live one.
async function verifyTransactionalFreshness(pool){
 const row=(day,store='CALCADOS',paid='3.00')=>`INSERT INTO ${RAW} VALUES ('${day}','${store}','7','false','${paid}')`;
 await expectState(pool,true,'start');
 // Committed writes of every kind, by a role without any privilege on hermes_history.
 await importerWrites(pool,row('2026-01-22'));
 await staleThenRefreshed(pool,'committed insert, queried at once');
 await importerWrites(pool,`UPDATE ${RAW} SET valor_pago='4.00' WHERE data_da_venda='2026-01-22'`);
 await staleThenRefreshed(pool,'committed update');
 await importerWrites(pool,`DELETE FROM ${RAW} WHERE data_da_venda='2026-01-22'`);
 await staleThenRefreshed(pool,'committed delete');
 // The audited P0: a writer that commits and keeps working (never idle) leaves
 // its statistics unflushed. A statistics guard answered with the old
 // snapshot here; the write record is committed with the data.
 {
  const w=await session(pool,IMPORTER);
  try{
   const busy=w.q(`BEGIN; ${row('2026-01-30')}; COMMIT; SELECT pg_sleep(2);`);
   let seen=false;
   for(let i=0;i<40&&!seen;i++){
    seen=(await pool.query(`SELECT count(*)::int AS n FROM ${RAW} WHERE data_da_venda='2026-01-30'`)).rows[0].n===1;
    if(!seen)await new Promise(r=>setTimeout(r,25));
   }
   assert.ok(seen,'the committed row is visible while the writer is still busy');
   await expectState(pool,false,'committed write, writer still busy (statistics not flushed)');
   await busy;
  }finally{await w.end()}
  await importerWrites(pool,`DELETE FROM ${RAW} WHERE data_da_venda='2026-01-30'`);
  await staleThenRefreshed(pool,'busy writer row removed');
 }
 await pool.query(`COPY ${RAW} FROM PROGRAM 'printf "2026-01-29,CALCADOS,7,false,2.00\\n"' WITH (FORMAT csv)`);
 await staleThenRefreshed(pool,'COPY');
 await importerWrites(pool,`DELETE FROM ${RAW} WHERE data_da_venda='2026-01-29'`);
 await staleThenRefreshed(pool,'COPY row removed');
 // Rolled-back imports leave no record: the snapshot stays valid.
 await importerWrites(pool,`BEGIN; ${row('2026-01-23')}; ROLLBACK;`);
 await expectState(pool,true,'rolled-back import');
 await importerWrites(pool,`BEGIN; SAVEPOINT s; ${row('2026-01-23')}; ROLLBACK TO SAVEPOINT s; COMMIT;`);
 await expectState(pool,true,'rolled-back savepoint');
 await importerWrites(pool,`BEGIN; TRUNCATE ${RAW}; ROLLBACK;`);
 await expectState(pool,true,'rolled-back truncate');
 // A write in progress during the refresh: excluded from the snapshot and
 // invisible to readers until it commits, then stale at once.
 {
  const w=await session(pool,IMPORTER);
  try{
   await w.q('BEGIN');await w.q(row('2026-01-24'));
   await refresh(pool);
   await expectState(pool,true,'write in progress during the refresh');
   await w.q('COMMIT');
   await staleThenRefreshed(pool,'that write committed after the refresh');
  }finally{await w.end()}
 }
 // A write committed after the refresh read the source but before the refresh committed.
 {
  const r=await session(pool,'hermes_migration_runner');
  try{
   await r.q('BEGIN');await r.q('SELECT * FROM hermes_history.refresh_history_aggregates()');
   await importerWrites(pool,`DELETE FROM ${RAW} WHERE data_da_venda='2026-01-24'`);
   await r.q('COMMIT');
   await staleThenRefreshed(pool,'write committed between the final read and the refresh commit');
  }finally{await r.end()}
 }
 // Concurrent imports: they never wait for each other; each commit is seen at once.
 {
  const a=await session(pool,IMPORTER),b=await session(pool,IMPORTER);
  try{
   await a.q('BEGIN');await a.q(row('2026-01-25'));
   await b.q('BEGIN');await b.q("SET LOCAL lock_timeout='1s'");await b.q(row('2026-01-26','MAGAZINE'));
   await refresh(pool);
   await expectState(pool,true,'two imports open during the refresh');
   await a.q('COMMIT');
   await expectState(pool,false,'first concurrent import committed');
   await b.q('COMMIT');
   await staleThenRefreshed(pool,'second concurrent import committed');
  }finally{await a.end();await b.end()}
 }
 // TRUNCATE and reload in one transaction.
 await importerWrites(pool,`BEGIN; CREATE TEMP TABLE keep ON COMMIT DROP AS SELECT * FROM ${RAW};
  TRUNCATE ${RAW}; INSERT INTO ${RAW} SELECT * FROM keep; COMMIT;`);
 await staleThenRefreshed(pool,'truncate and reload');
 // Statistics are irrelevant: resets and a cached statistics snapshot change nothing.
 await pool.query('SELECT pg_stat_reset()');
 await pool.query(`SELECT pg_stat_reset_single_table_counters('${RAW}'::regclass)`);
 await expectState(pool,true,'statistics reset');
 {
  const reader=await session(pool);
  try{
   await reader.q('BEGIN');await reader.q("SET LOCAL stats_fetch_consistency='snapshot'");
   await reader.q(`SELECT n_tup_ins FROM pg_stat_user_tables WHERE relid='${RAW}'::regclass`);
   assert.equal((await reader.q('SELECT fresh FROM hermes_history.history_aggregate_freshness')).rows[0].fresh,true);
   await importerWrites(pool,row('2026-01-27'));
   assert.equal((await reader.q('SELECT fresh FROM hermes_history.history_aggregate_freshness')).rows[0].fresh,false,
    'a session with cached statistics sees the committed write at once');
   await reader.q('COMMIT');
  }finally{await reader.end()}
  await staleThenRefreshed(pool,'cached statistics session');
 }
 // Paths that change the data without DML, or that try to skip the record.
 await pool.query("SET session_replication_role='replica'");
 try{await pool.query(row('2026-01-28'))}finally{await pool.query('RESET session_replication_role')}
 await staleThenRefreshed(pool,'write under session_replication_role=replica (trigger ALWAYS)');
 await setRole(pool,'hermes_migration_runner',c=>c.query(`ALTER TABLE ${RAW} DISABLE TRIGGER hermes_history_source_change`));
 await importerWrites(pool,`DELETE FROM ${RAW} WHERE data_da_venda='2026-01-28'`);
 await expectState(pool,false,'trigger disabled and a write without record');
 await assert.rejects(refresh(pool),/desativado/);
 await setRole(pool,'hermes_migration_runner',c=>c.query(`ALTER TABLE ${RAW} ENABLE ALWAYS TRIGGER hermes_history_source_change`));
 await staleThenRefreshed(pool,'trigger re-enabled after an unrecorded write');
 await setRole(pool,'hermes_migration_runner',c=>c.query(`DROP TRIGGER hermes_history_source_change ON ${RAW}`));
 await expectState(pool,false,'trigger dropped');
 await assert.rejects(refresh(pool),/ausente ou duplicado/);
 await setRole(pool,'hermes_migration_runner',c=>c.query(`CREATE TRIGGER hermes_history_source_change
   AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${RAW}
   FOR EACH STATEMENT EXECUTE FUNCTION hermes_history.record_source_change();
  ALTER TABLE ${RAW} ENABLE ALWAYS TRIGGER hermes_history_source_change;`));
 await staleThenRefreshed(pool,'trigger recreated');
 await setRole(pool,'hermes_migration_runner',c=>c.query(`CREATE OR REPLACE FUNCTION hermes_history.record_source_change()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  BEGIN INSERT INTO hermes_history.source_change_log (xid, changed_at) VALUES (pg_current_xact_id(), statement_timestamp())
  ON CONFLICT (xid) DO NOTHING; RETURN NULL; END $f$`));
 await staleThenRefreshed(pool,'trigger function replaced');
 await pool.query(`VACUUM FULL ${RAW}`);
 await staleThenRefreshed(pool,'table rewritten without DML (VACUUM FULL)');
 await setRole(pool,'hermes_migration_runner',c=>c.query('TRUNCATE hermes_history.source_change_log'));
 await staleThenRefreshed(pool,'write record truncated');
 const liveDefinition=(await pool.query("SELECT pg_get_viewdef('hermes_history.monthly_seller_activity_v1_live'::regclass,true) AS d")).rows[0].d;
 await setRole(pool,'hermes_migration_runner',c=>c.query(
  'CREATE OR REPLACE VIEW hermes_history.monthly_seller_activity_v1_live WITH (security_barrier = true) AS '+liveDefinition));
 await staleThenRefreshed(pool,'live view redefined');
 await setRole(pool,'hermes_migration_runner',c=>c.query(`ALTER TABLE ${RAW} RENAME TO cadastro_de_vendas_old`));
 await expectState(pool,false,'source table renamed (replaced)');
 await assert.rejects(refresh(pool),/substituída ou renomeada/);
 await setRole(pool,'hermes_migration_runner',c=>c.query('ALTER TABLE softcom_import.cadastro_de_vendas_old RENAME TO cadastro_de_vendas'));
 await staleThenRefreshed(pool,'source table name restored');
 // Calendar: a row dated tomorrow is outside today's views and inside
 // tomorrow's. The refresh records the first such day; reaching it (simulated
 // by moving the recorded bound) turns the snapshot off.
 await importerWrites(pool,`INSERT INTO ${RAW} VALUES (to_char(current_date+1,'DD/MM/YYYY'),'MAGAZINE','7','false','5.00')`);
 await expectState(pool,false,'future row written');
 const future=await refresh(pool);
 assert.equal(future.next_change_key,(await pool.query("SELECT to_char(current_date+1,'YYYYMMDD') AS k")).rows[0].k);
 await expectState(pool,true,'future row outside today');
 await pool.query("UPDATE hermes_history.history_aggregate_refresh SET next_change_key=to_char(current_date,'YYYYMMDD')");
 await expectState(pool,false,'the recorded next day arrived');
 await refresh(pool);
 await pool.query("UPDATE hermes_history.history_aggregate_refresh SET last_included_day=to_char(current_date+1,'YYYY-MM-DD')");
 await expectState(pool,false,'snapshot ahead of the reader day');
 await importerWrites(pool,`DELETE FROM ${RAW} WHERE data_da_venda=to_char(current_date+1,'DD/MM/YYYY')`);
 await staleThenRefreshed(pool,'future row removed');
 // The refresh needs READ COMMITTED and leaves the previous snapshot when it fails.
 await assert.rejects(setRole(pool,'hermes_migration_runner',async c=>{
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try{await c.query('SELECT * FROM hermes_history.refresh_history_aggregates()')}
  finally{await c.query('ROLLBACK')}
 }),/READ COMMITTED/);
 await expectState(pool,true,'failed refresh keeps the snapshot');
 const pending=await statusOf(pool);
 assert.equal(Number(pending.pending_writes),0);
 console.log('Hermes BI transactional freshness PASS: committed insert/update/delete at once; committed write with the writer still busy; rollback, savepoint and truncate rollback keep it; '+
  'write during refresh; write between final read and commit; concurrent imports; truncate and reload; statistics reset and cached '+
  'statistics; replica mode; trigger disabled, dropped, function replaced; VACUUM FULL; record truncated; live view redefined; '+
  'table renamed; calendar');
}

// Unattended refresh: idempotent, serialized, audited, with backoff and halt;
// the dedicated role of 059 can do that and nothing else.
async function verifyAutomation(pool){
 const row=day=>`INSERT INTO ${RAW} VALUES ('${day}','SIRINHAEM','9','false','1.00')`;
 const before=await runCount(pool),state=(await pool.query('SELECT refreshed_at FROM hermes_history.history_aggregate_refresh')).rows[0];
 assert.deepEqual(await automatic(pool),{status:'fresh',detail:null});
 assert.equal(await runCount(pool),before,'a fresh snapshot is a no-op');
 assert.deepEqual((await pool.query('SELECT refreshed_at FROM hermes_history.history_aggregate_refresh')).rows[0],state);
 await importerWrites(pool,row('2026-02-01'));
 assert.equal((await automatic(pool)).status,'refreshed');
 await expectState(pool,true,'automatic refresh');
 assert.deepEqual((await pool.query(`SELECT origin,status FROM hermes_history.history_aggregate_refresh_runs ORDER BY id DESC LIMIT 1`)).rows,
  [{origin:'automatic',status:'refreshed'}]);
 // Serialized: a refresh already holding the lock makes it return busy at once.
 await importerWrites(pool,row('2026-02-02'));
 {
  const holder=await session(pool,'hermes_migration_runner');
  try{
   await holder.q('BEGIN');await holder.q('LOCK TABLE hermes_history.history_aggregate_refresh IN EXCLUSIVE MODE');
   assert.equal((await automatic(pool)).status,'busy');
  }finally{await holder.end()}
 }
 // A failing attempt is recorded, keeps the previous snapshot (readers get the
 // exact live answer), then backs off; a manual refresh resumes.
 {
  const holder=await session(pool,'hermes_migration_runner');
  try{
   await holder.q('BEGIN');await holder.q('LOCK TABLE hermes_history.monthly_commercial_v2_snapshot IN ACCESS EXCLUSIVE MODE');
   const failed=await automatic(pool);
   assert.equal(failed.status,'failed');
   assert.match(failed.detail,/^55P03: /);
  }finally{await holder.end()}
 }
 await expectState(pool,false,'after a failed automatic refresh');
 let status=await statusOf(pool);
 assert.equal(status.last_run_status,'failed');assert.equal(Number(status.consecutive_failures),1);
 assert.equal(Number(status.pending_writes),1);assert.ok(status.stale_since);
 assert.equal((await automatic(pool)).status,'backoff');
 await refresh(pool);
 status=await statusOf(pool);
 assert.equal(Number(status.consecutive_failures),0);assert.equal(status.fresh,true);
 assert.equal((await automatic(pool)).status,'fresh');
 // Backoff window elapsed: it tries again.
 await pool.query(`INSERT INTO hermes_history.history_aggregate_refresh_runs (origin,status,started_at,finished_at,run_by,detail)
  VALUES ('automatic','failed',now()-interval '11 minutes',now()-interval '10 minutes',current_user,'teste')`);
 await importerWrites(pool,row('2026-02-03'));
 assert.equal((await automatic(pool)).status,'refreshed','after the backoff window');
 // Five failures in a row halt it until a manual refresh.
 await pool.query(`INSERT INTO hermes_history.history_aggregate_refresh_runs (origin,status,started_at,finished_at,run_by,detail)
  SELECT 'automatic','failed',now()-interval '3 hours',now()-interval '3 hours',current_user,'teste' FROM generate_series(1,5)`);
 await importerWrites(pool,row('2026-02-04'));
 assert.equal((await automatic(pool)).status,'halted');
 await expectState(pool,false,'halted: still exact through the live views');
 await refresh(pool);
 assert.equal((await automatic(pool)).status,'fresh');
 // 059: the dedicated role runs the unattended refresh and nothing else.
 await applyAsRunner(pool,MIGRATIONS.role);
 await assert.rejects(applyAsRunner(pool,MIGRATIONS.role),/já existe/);
 await assert.rejects(applyAsRunner(pool,ROLLBACKS.persist),/rollback da 059/);
 const attrs=(await pool.query(`SELECT rolcanlogin,rolinherit,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
  FROM pg_roles WHERE rolname='hermes_history_refresher'`)).rows[0];
 assert.deepEqual(Object.values(attrs),[false,false,false,false,false,false,false]);
 await importerWrites(pool,`DELETE FROM ${RAW} WHERE lojaorigem='SIRINHAEM' AND vendedor='9'`);
 assert.equal((await automatic(pool,'hermes_history_refresher')).status,'refreshed');
 assert.equal((await automatic(pool,'hermes_history_refresher')).status,'fresh');
 await expectState(pool,true,'refreshed by the dedicated role');
 for(const relation of [...AGGREGATES.map(([v])=>v),'hermes_history.history_aggregate_status',
   'hermes_history.history_aggregate_refresh_runs','hermes_history.monthly_commercial_v2_snapshot',RAW]){
  await assert.rejects(asRole(pool,'hermes_history_refresher',c=>c.query('SELECT 1 FROM '+relation+' LIMIT 1')),
   e=>e.code==='42501','refresher '+relation);
 }
 await assert.rejects(asRole(pool,'hermes_history_refresher',
  c=>c.query('SELECT * FROM hermes_history.refresh_history_aggregates()')),e=>e.code==='42501');
 await applyAsRunner(pool,ROLLBACKS.role);
 assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname='hermes_history_refresher'")).rows[0].n,0);
 await assert.rejects(applyAsRunner(pool,ROLLBACKS.role),/059 não está aplicada/);
 console.log('Hermes BI automatic refresh PASS: no-op when fresh, refresh, busy, failure recorded with the snapshot kept, '+
  'backoff, retry after the window, halt after 5 failures, manual resume, dedicated role limited to it');
}

// Optional (local runs): restart the database and check that freshness does
// not depend on anything lost in a restart. CI's service cannot be restarted.
async function verifyRestart(pool){
 const command=process.env.HERMES_POSTGRES_RESTART_COMMAND;
 if(!command){
  console.log('Hermes BI restart: skipped (set HERMES_POSTGRES_RESTART_COMMAND to run it on a local database)');
  return pool;
 }
 await expectState(pool,true,'before restart');
 await pool.end();
 require('node:child_process').execSync(command,{stdio:'ignore'});
 let next;
 for(let i=0;i<60;i++){
  next=new Pool({connectionString:DATABASE_URL,max:8,connectionTimeoutMillis:5000});
  try{await next.query('SELECT 1');break}catch{await next.end().catch(()=>{});next=null;await new Promise(r=>setTimeout(r,1000))}
 }
 assert.ok(next,'database back after restart');
 await expectState(next,true,'after restart');
 await next.query('SELECT pg_stat_reset()');
 await expectState(next,true,'after restart and statistics reset');
 await importerWrites(next,`INSERT INTO ${RAW} VALUES ('2026-02-05','CALCADOS','7','false','1.00')`);
 await staleThenRefreshed(next,'write after restart');
 console.log('Hermes BI restart PASS: fresh kept across a restart and a statistics reset; next write seen at once');
 return next;
}

async function main(){
 let pool=new Pool({connectionString:DATABASE_URL,max:8,connectionTimeoutMillis:5000});
 try{
  await pool.query('DROP VIEW IF EXISTS hermes_history.seller_dependency_probe');
  await pool.query('DROP VIEW IF EXISTS hermes_history.monthly_seller_activity_v1');
  await pool.query('DROP VIEW IF EXISTS hermes_history.monthly_commercial_v2');
  await pool.query('DROP SCHEMA IF EXISTS hermes_history CASCADE');
  await pool.query('DROP SCHEMA IF EXISTS softcom_import CASCADE');
  await dropTestRoles(pool);
  await createRoles(pool);

  await setRole(pool,'hermes_migration_runner',async client=>{
   await client.query('CREATE SCHEMA softcom_import');
   await client.query(`CREATE TABLE softcom_import.cadastro_de_vendas(
     data_da_venda text, lojaorigem text, vendedor text, cancelado text, valor_pago text
   )`);
   await client.query(`INSERT INTO softcom_import.cadastro_de_vendas
     (data_da_venda,lojaorigem,vendedor,cancelado,valor_pago) VALUES
     ('2026-01-15','CALCADOS','7','false','10.50'),
     ('15/01/2026','CALCADOS','7','sim','20,00'),
     ('2026-01-16','CALCADOS','7',NULL,'5.00'),
     ('2026-01-17','CALCADOS','7','','6.00'),
     ('2026-01-18','CALCADOS','7','false','abc'),
     ('2026-01-19','CALCADOS','7','false','10.5000'),
     ('2026-02-31','CALCADOS','7',NULL,'4.00'),
     ('31/02/2019','CALCADOS','7','false','4.00'),
     ('1999-12-31','CALCADOS','7','false','4.00'),
     ('2099-01-01','CALCADOS','7','false','4.00'),
     ('invalid-date','CALCADOS','8','false','4.00'),
     ('2026-01-20','OUTRA LOJA','9','false','9.00'),
     ('2026-01-21','MAGAZINE','codigo-invalido','false','8.00')`);
  });
  // Worst case of Supabase default privileges, set after the raw table exists
  // (as in production): every NEW relation of the applying role granted to the
  // API roles. The migrations must revoke them from the views they create.
  await pool.query('ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner GRANT ALL ON TABLES TO anon, authenticated, service_role');
  await pool.query('ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role');
  await pool.query('ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner GRANT ALL ON SEQUENCES TO anon, authenticated, service_role');
  // Fail closed: an unexpected grantee (e.g. from default privileges) aborts
  // the whole migration inside its transaction; nothing is created.
  await pool.query('CREATE ROLE hermes_unexpected_grantee NOLOGIN');
  await pool.query('ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner GRANT SELECT ON TABLES TO hermes_unexpected_grantee');
  await setRole(pool,'hermes_migration_runner',async client=>{
   await assert.rejects(client.query(migration('055_create_monthly_commercial_v2.sql')),
    error=>/concessão inesperada na ACL/.test(error.message));
   await client.query('ROLLBACK');
  });
  assert.equal((await pool.query("SELECT to_regclass('hermes_history.monthly_commercial_v2') AS v")).rows[0].v,null);
  await pool.query('ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner REVOKE SELECT ON TABLES FROM hermes_unexpected_grantee');
  await pool.query('DROP ROLE hermes_unexpected_grantee');

  await setRole(pool,'hermes_migration_runner',async client=>{
   await client.query(migration('055_create_monthly_commercial_v2.sql'));
   await client.query(migration('056_create_monthly_seller_activity_v1.sql'));
  });

  const commercial=await pool.query(`SELECT month,raw_store,registered,cancelled,noncancelled,
    valor_pago_noncancelled_sum,last_day
    FROM hermes_history.monthly_commercial_v2 ORDER BY raw_store`);
  assert.deepEqual(commercial.rows,[
   {month:'2026-01',raw_store:'CALCADOS',registered:'6',cancelled:'1',noncancelled:'5',
    valor_pago_noncancelled_sum:'21.50',last_day:'2026-01-19'},
   {month:'2026-01',raw_store:'MAGAZINE',registered:'1',cancelled:'0',noncancelled:'1',
    valor_pago_noncancelled_sum:'8.00',last_day:'2026-01-21'}
  ]);

  const sellers=await pool.query(`SELECT month,raw_store,seller_code,seller_label,registered,
    cancelled,noncancelled,valor_pago_noncancelled_sum,last_day
    FROM hermes_history.monthly_seller_activity_v1`);
  assert.deepEqual(sellers.rows,[
   {month:'2026-01',raw_store:'CALCADOS',seller_code:'7',seller_label:'Código 7',
    registered:'6',cancelled:'1',noncancelled:'5',valor_pago_noncancelled_sum:'21.50',
    last_day:'2026-01-19'}
  ]);

  const matrix=await pool.query(`SELECT role_name,relation_name,
    has_table_privilege(role_name,relation_name,'SELECT') AS can_select,
    has_table_privilege(role_name,relation_name,'INSERT') AS can_insert,
    has_table_privilege(role_name,relation_name,'UPDATE') AS can_update,
    has_table_privilege(role_name,relation_name,'DELETE') AS can_delete
    FROM (VALUES
      ('hermes_history_reader','hermes_history.monthly_commercial_v2'),
      ('hermes_history_reader','hermes_history.monthly_seller_activity_v1'),
      ('anon','hermes_history.monthly_commercial_v2'),
      ('anon','hermes_history.monthly_seller_activity_v1'),
      ('authenticated','hermes_history.monthly_commercial_v2'),
      ('authenticated','hermes_history.monthly_seller_activity_v1'),
      ('service_role','hermes_history.monthly_commercial_v2'),
      ('service_role','hermes_history.monthly_seller_activity_v1'),
      ('hermes_history_reader','softcom_import.cadastro_de_vendas'),
      ('anon','softcom_import.cadastro_de_vendas'),
      ('authenticated','softcom_import.cadastro_de_vendas')
    ) AS x(role_name,relation_name)
    ORDER BY role_name,relation_name`);
  for(const row of matrix.rows){
   const reader=row.role_name==='hermes_history_reader';
   const aggregate=row.relation_name.startsWith('hermes_history.');
   assert.equal(row.can_select,reader&&aggregate,row.role_name+' SELECT '+row.relation_name);
   assert.equal(row.can_insert,false);
   assert.equal(row.can_update,false);
   assert.equal(row.can_delete,false);
  }

  // Same option as the existing V1 and product views; ACL only owner + reader.
  const options=await pool.query(`SELECT c.relname,c.reloptions::text AS options,
    (SELECT array_agg(DISTINCT coalesce(r.rolname::text,'PUBLIC') ORDER BY coalesce(r.rolname::text,'PUBLIC'))
     FROM aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid=a.grantee) AS grantees
    FROM pg_class c WHERE c.relnamespace='hermes_history'::regnamespace ORDER BY 1`);
  assert.deepEqual(options.rows,[
   {relname:'monthly_commercial_v2',options:'{security_barrier=true}',grantees:['hermes_history_reader','hermes_migration_runner']},
   {relname:'monthly_seller_activity_v1',options:'{security_barrier=true}',grantees:['hermes_history_reader','hermes_migration_runner']}
  ]);
  assert.equal((await asRole(pool,'hermes_history_reader',
   c=>c.query('SELECT count(*)::int AS n FROM hermes_history.monthly_commercial_v2'))).rows[0].n,2);
  assert.equal((await asRole(pool,'hermes_history_reader',
   c=>c.query('SELECT count(*)::int AS n FROM hermes_history.monthly_seller_activity_v1'))).rows[0].n,1);
  for(const role of ['hermes_history_reader','anon','authenticated']){
   await assert.rejects(
    asRole(pool,role,c=>c.query('SELECT count(*) FROM softcom_import.cadastro_de_vendas')),
    error=>error.code==='42501'
   );
  }
  for(const role of ['anon','authenticated']){
   for(const relation of ['hermes_history.monthly_commercial_v2','hermes_history.monthly_seller_activity_v1']){
    await assert.rejects(
     asRole(pool,role,c=>c.query('SELECT count(*) FROM '+relation)),
     error=>error.code==='42501'
    );
   }
  }
  console.log('Hermes BI migration isolation: PASS');


  // Exercise date grammar, leap days, negative/blank/invalid amounts, equal
  // codes across stores and values that must NEVER be cast on excluded rows.
  await pool.query("CREATE VIEW hermes_history.monthly_commercial_2025_2026_v1 AS SELECT 42 AS sentinel");
  await pool.query(`INSERT INTO softcom_import.cadastro_de_vendas VALUES
    ('2000-02-29','CALCADOS','007','false','-3,25'),
    ('2000-02-30','CALCADOS','7','false','1'),
    ('2024-02-29T23:59:59','CALCADOS','7','false','0.01'),
    ('29/02/2024 00:00:00','MAGAZINE','7','TRUE','0.02'),
    ('2024-02-29Xinvalid','MAGAZINE','7','false','100'),
    (' 2026-01-01 ',' CALCADOS ',' 007 ','unknown',NULL),
    ('2026-01-01T','MAGAZINE','007','false',''),
    ('2026-01-01Ttail','MAGAZINE','007','false','abc'),
    ('2026-01-01  tail','MAGAZINE','007','false','1.001'),
    ('2026-00-10','CALCADOS','7','false','1'),
    ('2026-13-01','CALCADOS','7','false','1'),
    ('0000-01-01','CALCADOS','7','false','1'),
    ('9999-01-01','CALCADOS','7','false','1');
   INSERT INTO softcom_import.cadastro_de_vendas
    SELECT d,'CALCADOS','77',c,repeat('9',131073)
    FROM (VALUES ('2026-02-31','false'),('not-a-date','false'),
     ('2099-01-01','false'),('2026-01-01','true')) x(d,c);
   INSERT INTO softcom_import.cadastro_de_vendas VALUES
    (current_date::text,'CALCADOS','7','false','2.00'),
    ((current_date+1)::text,'CALCADOS','7','false','2.00');`);
  // A writer like the import process: privileges on the raw table only,
  // nothing on hermes_history (the trigger function runs as its owner).
  await setRole(pool,'hermes_migration_runner',c=>c.query(`GRANT USAGE ON SCHEMA softcom_import TO ${IMPORTER};
   GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ${RAW} TO ${IMPORTER};`));
  // 057/058 fail closed before anything changes: an unexpected grantee from the
  // default privileges (tables, sequences or functions), a reader with
  // unexpected attributes, or a role that does not own the source and views.
  const untouched=await identity(pool),noTriggers=await rawTriggers(pool);
  await pool.query('CREATE ROLE hermes_unexpected_grantee NOLOGIN');
  for(const [objects,privilege] of [['TABLES','SELECT'],['SEQUENCES','USAGE'],['FUNCTIONS','EXECUTE']]){
   await pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner GRANT ${privilege} ON ${objects} TO hermes_unexpected_grantee`);
   try{
    if(objects!=='SEQUENCES')await assert.rejects(applyAsRunner(pool,MIGRATIONS.track),/057: concessão inesperada na ACL/);
    assert.deepEqual(await rawTriggers(pool),noTriggers,objects+': no trigger left on the source table');
    await pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner REVOKE ${privilege} ON ${objects} FROM hermes_unexpected_grantee`);
    await applyAsRunner(pool,MIGRATIONS.track);
    await pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner GRANT ${privilege} ON ${objects} TO hermes_unexpected_grantee`);
    await assert.rejects(applyAsRunner(pool,MIGRATIONS.persist),/058: concessão inesperada na ACL/);
    assert.deepEqual(await identity(pool),untouched,objects+': nothing renamed or created');
   }finally{
    await pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner REVOKE ${privilege} ON ${objects} FROM hermes_unexpected_grantee`);
    if((await pool.query("SELECT to_regclass('hermes_history.source_change_log') AS r")).rows[0].r)
     await applyAsRunner(pool,ROLLBACKS.track);
   }
  }
  await pool.query('DROP ROLE hermes_unexpected_grantee');
  await applyAsRunner(pool,MIGRATIONS.track);
  await pool.query('ALTER ROLE hermes_history_reader INHERIT');
  try{
   await assert.rejects(applyAsRunner(pool,MIGRATIONS.persist),/hermes_history_reader com atributos inesperados/);
  }finally{await pool.query('ALTER ROLE hermes_history_reader NOINHERIT')}
  await assert.rejects(setRole(pool,'anon',c=>c.query(migration(MIGRATIONS.persist))),/views 055\/056 ausentes/);
  await applyAsRunner(pool,ROLLBACKS.track);
  await assert.rejects(setRole(pool,'anon',c=>c.query(migration(MIGRATIONS.track))),/ausente, não é tabela comum ou tem outro dono/);
  await assert.rejects(applyAsRunner(pool,MIGRATIONS.role),/058 ausente/);
  assert.deepEqual(await identity(pool),untouched);
  assert.deepEqual(await rawTriggers(pool),noTriggers);
  await verifyPersistentAggregates(pool,'edge fixtures');
  await verifyTransactionalFreshness(pool);
  await verifyAutomation(pool);
  pool=await verifyRestart(pool);

  // Production-sized synthetic history; no customer or production data.
  // Keep this gate on the actual runtime SQL, not a simplified benchmark.
  // Sellers: about ten per store, codes shared by neighbouring stores, as in the
  // audited data (148 codes, 3.742 store×month×seller aggregates); a ticket
  // ranking (≥ 10 non-cancelled sales) has real rows in a single month too.
  await pool.query('TRUNCATE softcom_import.cadastro_de_vendas');
  await pool.query(`INSERT INTO softcom_import.cadastro_de_vendas
SELECT CASE WHEN i%2=0 THEN to_char(d,'YYYY-MM-DD') ELSE to_char(d,'DD/MM/YYYY') END,
 (ARRAY['CALCADOS','SIRINHAEM','MAGAZINE','SPORTS-(DESATIVADO)','ERICK SPORTS','VARIEDADES'])[1+((i/84)%6)::int],
 (1+((i/84)/6)%10+5*((i/84)%6))::text,
 CASE WHEN i%17=0 THEN 'sim' WHEN i%31=0 THEN NULL WHEN i%37=0 THEN '' ELSE 'false' END,
 ((100+(i%10000))/100.0)::numeric(18,2)::text
FROM generate_series(0,439713) AS g(i)
CROSS JOIN LATERAL (SELECT (date '2019-07-01'+((i%84)::text||' months')::interval+((i/84%28)::text||' days')::interval)::date AS d) s;
-- As audited: the eight 2011 records belong to ERICK SPORTS and MAGAZINE; CALCADOS starts in 2019-07.
INSERT INTO softcom_import.cadastro_de_vendas SELECT '2011-04-12',CASE WHEN k%2=0 THEN 'ERICK SPORTS' ELSE 'MAGAZINE' END,'1','false','10.00' FROM generate_series(1,8) AS k;
INSERT INTO softcom_import.cadastro_de_vendas VALUES(NULL,'CALCADOS','1','false','10.00'),('','CALCADOS','1','false','10.00');
ANALYZE softcom_import.cadastro_de_vendas;`);

  // Model the raw table's physical width as well as its row count.
  // Production preflight: 365,494,272 heap bytes, work_mem 2184kB, jit off.
  // Entirely synthetic unused padding: no production export, no new runtime field.
  await pool.query(`ALTER TABLE softcom_import.cadastro_de_vendas ADD COLUMN synthetic_padding text;
   ALTER TABLE softcom_import.cadastro_de_vendas ALTER COLUMN synthetic_padding SET STORAGE PLAIN;
   UPDATE softcom_import.cadastro_de_vendas SET synthetic_padding=repeat('synthetic-only-',55);
   ANALYZE softcom_import.cadastro_de_vendas;`);
  await pool.query("SET work_mem='2184kB'");
  await pool.query("SET jit=off");
  console.log('Hermes BI synthetic heap bytes: '+(await pool.query(
   "SELECT pg_relation_size('softcom_import.cadastro_de_vendas')::text AS bytes")).rows[0].bytes);
  // The reload made the snapshot stale at once: the contract answers from the
  // live views until the refresh. Then the whole 057/058 cycle on the wide data.
  assert.equal(await freshness(pool),false,'wide history loaded');
  await applyAsRunner(pool,ROLLBACKS.persist);
  await applyAsRunner(pool,ROLLBACKS.track);
  await verifyPersistentAggregates(pool,'wide full history');
  {
   const started=performance.now();
   const result=await refresh(pool);
   console.log('Hermes BI refresh (wide full history): '+Math.round(performance.now()-started)+'ms, '+
    result.commercial_rows+' commercial and '+result.seller_rows+' seller aggregates, signature '+
    (result.commercial_signature===result.seller_rollup_signature?'commercial = sellers':'DIVERGENT'));
   assert.equal(result.commercial_signature,result.seller_rollup_signature,'sellers roll up exactly to the commercial aggregate');
  }
  await expectState(pool,true,'wide history refreshed');
  // B0: the guard alone (owner), on the wide data.
  {
   const started=performance.now();
   for(let i=0;i<20;i++)assert.equal(await freshness(pool),true);
   const each=(performance.now()-started)/20;
   assert.ok(each<50,'freshness guard '+each.toFixed(2)+'ms');
   console.log('Hermes BI benchmark: freshness guard '+each.toFixed(2)+'ms / 50ms');
  }

  const analyst=require('../services/api/src/runtime/hermes-analyst-templates');
  const sellerTemplates=require('../services/api/src/runtime/hermes-seller-templates');
  const sql=analyst.sqlFor(analyst.sourceConfigFromEnv({
   HERMES_HISTORY_COMMERCIAL_VIEW:'hermes_history.monthly_commercial_v2'
  }));
  // Hermes' own SQL on the refreshed contract views. Production runs about 2x
  // slower than this CI runner; 500 ms here keeps the 1 s goal in production.
  const storeMonths=(await pool.query('SELECT count(*)::int AS n FROM hermes_history.monthly_commercial_v2_live')).rows[0].n;
  const checks=[
   ['coverage-commercial','SELECT raw_store,month,MAX(last_day) AS last_day FROM hermes_history.monthly_commercial_v2 WHERE month IS NOT NULL GROUP BY raw_store,month',[],storeMonths],
   ['stores',sql.stores,['2025'],6],
   ['period',sql.period,['2025','CALCADOS'],1],
   ['compare',sql.compare,['2024','2025','CALCADOS',['01','02','03','04','05','06','07','08','09','10','11','12']],2],
   ['seller',sellerTemplates.sqlFor('ticket',sellerTemplates.SELLER_SOURCE),['2025','CALCADOS'],10],
   ['seller-month-all-stores',sellerTemplates.sqlFor('ticket',sellerTemplates.SELLER_SOURCE),['2026-05',null],10]
  ];
  const evidence={};
  for(const [name,text,values,rows] of checks){
   evidence[name]=await asRole(pool,'hermes_history_reader',async client=>{
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query("SET LOCAL work_mem='2184kB'");
    await client.query("SET LOCAL jit=off");
    const started=performance.now();
    const result=await client.query({text,values,query_timeout:5000});
    const elapsed=Math.round(performance.now()-started);
    if(name.startsWith('seller')){
     // Independent of the runtime SQL: pairs store×seller with ≥ 10 non-cancelled sales.
     // It also guards the plan: a filtered query straight on the view must stay
     // under the same 5 s limit (it once became a nested loop over the raw table).
     const independent=(await client.query({text:`SELECT least(10,count(*))::int AS n FROM (
       SELECT raw_store,seller_code FROM hermes_history.monthly_seller_activity_v1
       WHERE (month=$1::text OR (length($1::text)=4 AND LEFT(month,4)=$1::text))
         AND ($2::text IS NULL OR raw_store=$2::text)
       GROUP BY 1,2 HAVING sum(noncancelled)>=10) x`,values})).rows[0].n;
     assert.equal(independent,rows,name+' synthetic data must fill the ranking (not vacuous)');
    }
    assert.equal(result.rows.length,rows,name+' cardinality');
    assert.ok(elapsed<500,name+' '+elapsed+'ms on the snapshot');
    if(name==='coverage-commercial'){
     console.log('Hermes BI benchmark: '+name+' '+elapsed+'ms / 500ms');
     return result.rows;
    }
    for(const row of result.rows){
     assert.equal(BigInt(row.records),BigInt(row.cancelled)+BigInt(row.noncancelled));
     assert.equal(row.source_last_day,'2026-06-28');
    }
    console.log('Hermes BI benchmark: '+name+' '+elapsed+'ms / 500ms');
    return result.rows;
   });
  }
  const scoped=evidence.stores.find(r=>r.label==='CALCADOS');
  for(const column of ['records','cancelled','noncancelled','amount','last_day','source_last_day','scope_last_day']){
   assert.equal(evidence.period[0][column],scoped[column],column+' period/ranking reconciliation');
   assert.equal(evidence.compare.find(r=>r.label==='2025')[column],scoped[column],column+' compare/ranking reconciliation');
  }
  const totals=await pool.query(`WITH c AS MATERIALIZED (
    SELECT * FROM hermes_history.monthly_commercial_v2
   ),seller_rows AS MATERIALIZED (SELECT * FROM hermes_history.monthly_seller_activity_v1),s AS MATERIALIZED (
    SELECT month,raw_store,sum(registered) AS registered,sum(cancelled) AS cancelled,
     sum(noncancelled) AS noncancelled,sum(valor_pago_noncancelled_sum) AS amount
    FROM seller_rows GROUP BY month,raw_store
   )
   SELECT (SELECT sum(registered)::text FROM c) AS registered,
    (SELECT count(DISTINCT month)::int FROM c) AS months,
    (SELECT count(*)::int FROM c WHERE month BETWEEN '2012-01' AND '2018-12') AS gap_rows,
    (SELECT count(*)::int FROM c FULL JOIN s USING(month,raw_store)
      WHERE c.registered IS DISTINCT FROM s.registered OR c.cancelled IS DISTINCT FROM s.cancelled
       OR c.noncancelled IS DISTINCT FROM s.noncancelled
       OR c.valor_pago_noncancelled_sum IS DISTINCT FROM s.amount) AS discrepancies`);
  assert.deepEqual(totals.rows,[{registered:'439722',months:85,gap_rows:0,discrepancies:0}]);
  console.log('Hermes BI production-sized synthetic reconciliation: PASS');
 }finally{
  await pool.query('DROP VIEW IF EXISTS hermes_history.seller_dependency_probe');
  await pool.query('DROP VIEW IF EXISTS hermes_history.monthly_seller_activity_v1');
  await pool.query('DROP VIEW IF EXISTS hermes_history.monthly_commercial_v2');
  await pool.query('DROP SCHEMA IF EXISTS hermes_history CASCADE');
  await pool.query('DROP SCHEMA IF EXISTS softcom_import CASCADE');
  await dropTestRoles(pool);
  await pool.end();
 }
}
main().catch(error=>{console.error(error);process.exitCode=1});
