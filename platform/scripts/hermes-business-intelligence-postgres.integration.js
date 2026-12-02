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

const PERSIST='057_persist_history_aggregates.sql';
const PERSIST_ROLLBACK='rollback/057_restore_live_history_views.sql';
const AGGREGATES=[
 ['hermes_history.monthly_commercial_v2','month,raw_store'],
 ['hermes_history.monthly_seller_activity_v1','month,raw_store,seller_code']
];
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const applyAsRunner=(pool,name)=>setRole(pool,'hermes_migration_runner',c=>c.query(migration(name)));
const rowsOf=async(pool,relation,order)=>(await pool.query('SELECT * FROM '+relation+' ORDER BY '+order)).rows;
// The two contract views plus the renamed 055/056 views, by name.
const identity=async pool=>(await pool.query(`SELECT c.relname,c.oid::int AS oid,c.relowner::int AS owner,
  c.reloptions::text AS options,c.relacl::text AS acl,pg_get_viewdef(c.oid,true) AS definition
  FROM pg_class c WHERE c.relnamespace='hermes_history'::regnamespace AND c.relkind='v'
   AND c.relname IN ('monthly_commercial_v2','monthly_seller_activity_v1',
    'monthly_commercial_v2_live','monthly_seller_activity_v1_live') ORDER BY 1`)).rows;
const freshness=async pool=>(await pool.query(
 'SELECT fresh FROM hermes_history.history_aggregate_status')).rows[0]?.fresh??null;
const refresh=async pool=>(await setRole(pool,'hermes_migration_runner',
 c=>c.query('SELECT * FROM hermes_history.refresh_history_aggregates()'))).rows[0];
// A write from another session reaches the statistics when that session goes
// idle; force it, then wait (bounded) for the guard to see it.
async function writeSource(pool,sql){
 const client=await pool.connect();
 try{await client.query(sql);await client.query('SELECT pg_stat_force_next_flush()')}
 finally{client.release()}
}
async function expectFresh(pool,expected,label){
 for(let i=0;i<100&&await freshness(pool)!==expected;i++)await sleep(100);
 assert.equal(await freshness(pool),expected,label+' freshness');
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
async function verifyPrivileges(pool){
 const relations=await pool.query(`SELECT c.relname,c.relkind::text AS kind,c.reloptions::text AS options,c.relrowsecurity AS rls,
   (SELECT array_agg(DISTINCT coalesce(r.rolname::text,'PUBLIC') ORDER BY coalesce(r.rolname::text,'PUBLIC'))
    FROM aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid=a.grantee) AS grantees
   FROM pg_class c WHERE c.relnamespace='hermes_history'::regnamespace AND c.relkind IN ('r','v')
    AND c.relname<>'monthly_commercial_2025_2026_v1' ORDER BY 1`);
 const owner=['hermes_migration_runner'],shared=['hermes_history_reader','hermes_migration_runner'];
 assert.deepEqual(relations.rows,[
  {relname:'history_aggregate_refresh',kind:'r',options:null,rls:true,grantees:owner},
  {relname:'history_aggregate_status',kind:'v',options:'{security_barrier=true}',rls:false,grantees:owner},
  {relname:'monthly_commercial_v2',kind:'v',options:'{security_barrier=true}',rls:false,grantees:shared},
  {relname:'monthly_commercial_v2_live',kind:'v',options:'{security_barrier=true}',rls:false,grantees:owner},
  {relname:'monthly_commercial_v2_snapshot',kind:'r',options:null,rls:true,grantees:owner},
  {relname:'monthly_seller_activity_v1',kind:'v',options:'{security_barrier=true}',rls:false,grantees:shared},
  {relname:'monthly_seller_activity_v1_live',kind:'v',options:'{security_barrier=true}',rls:false,grantees:owner},
  {relname:'monthly_seller_activity_v1_snapshot',kind:'r',options:null,rls:true,grantees:owner}
 ]);
 const fn=(await pool.query(`SELECT p.proacl::text AS acl FROM pg_proc p
  WHERE p.oid='hermes_history.refresh_history_aggregates()'::regprocedure`)).rows[0];
 assert.equal(fn.acl,'{hermes_migration_runner=X/hermes_migration_runner}','refresh executable by the owner only');
 const contract=AGGREGATES.map(([view])=>view);
 const privateObjects=['hermes_history.monthly_commercial_v2_live','hermes_history.monthly_seller_activity_v1_live',
  'hermes_history.monthly_commercial_v2_snapshot','hermes_history.monthly_seller_activity_v1_snapshot',
  'hermes_history.history_aggregate_refresh','hermes_history.history_aggregate_status','softcom_import.cadastro_de_vendas'];
 for(const role of ['hermes_history_reader','anon','authenticated','service_role']){
  for(const relation of [...contract,...privateObjects]){
   const can=(await pool.query(`SELECT has_table_privilege($1,$2,'SELECT') AS s,has_table_privilege($1,$2,'INSERT') AS i,
     has_table_privilege($1,$2,'UPDATE') AS u,has_table_privilege($1,$2,'DELETE') AS d`,[role,relation])).rows[0];
   assert.deepEqual(can,{s:role==='hermes_history_reader'&&contract.includes(relation),i:false,u:false,d:false},role+' '+relation);
  }
  assert.equal((await pool.query(`SELECT has_function_privilege($1,'hermes_history.refresh_history_aggregates()','EXECUTE') AS x`,
   [role])).rows[0].x,false,role+' cannot refresh');
 }
 // Effective, not only catalog: the reader reads the contract and nothing else.
 for(const view of contract)await asRole(pool,'hermes_history_reader',c=>c.query('SELECT * FROM '+view+' LIMIT 1'));
 for(const relation of privateObjects){
  await assert.rejects(asRole(pool,'hermes_history_reader',c=>c.query('SELECT 1 FROM '+relation+' LIMIT 1')),
   e=>e.code==='42501',relation);
 }
 await assert.rejects(asRole(pool,'hermes_history_reader',
  c=>c.query('SELECT * FROM hermes_history.refresh_history_aggregates()')),e=>e.code==='42501');
 for(const role of ['anon','authenticated','service_role']){
  for(const view of contract){
   await assert.rejects(asRole(pool,role,c=>c.query('SELECT 1 FROM '+view+' LIMIT 1')),e=>e.code==='42501');
  }
 }
}

// 057 on top of the applied 055/056: rename (same OID, definition, options),
// fallback before the first refresh, exact snapshot, staleness on every kind of
// write and on the calendar, owner-only refresh, exact rollback.
async function verifyPersistentAggregates(pool,label){
 const before=await identity(pool);
 assert.equal(before.length,2,label+' only the 055/056 views');
 for(const view of before)assert.equal(view.options,'{security_barrier=true}');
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
  await applyAsRunner(pool,PERSIST);
  await renamed();
  assert.equal(await freshness(pool),null,label+' no refresh yet');
  await answeredBy(pool,'live',label+' before the first refresh');
  for(const [view,order] of AGGREGATES)assert.deepEqual(await rowsOf(pool,view,order),rows[view],label+' fallback rows');
  const result=await refresh(pool);
  assert.equal(result.commercial_rows,rows[AGGREGATES[0][0]].length);
  assert.equal(result.seller_rows,rows[AGGREGATES[1][0]].length);
  await expectFresh(pool,true,label+' after refresh');
  await answeredBy(pool,'snapshot',label+' fresh');
  for(const [view,order] of AGGREGATES)assert.deepEqual(await rowsOf(pool,view,order),rows[view],label+' snapshot rows');
  await verifyPrivileges(pool);
  await assert.rejects(applyAsRunner(pool,PERSIST),/057 já aplicada/);
  await applyAsRunner(pool,PERSIST_ROLLBACK);
  assert.deepEqual(await identity(pool),before,label+' rollback restores the 055/056 views exactly');
  for(const [view,order] of AGGREGATES)assert.deepEqual(await rowsOf(pool,view,order),rows[view],label+' rows after rollback');
  assert.equal((await pool.query("SELECT to_regclass('hermes_history.history_aggregate_refresh') AS r")).rows[0].r,null);
  assert.deepEqual((await pool.query("SELECT pg_get_viewdef('hermes_history.monthly_commercial_2025_2026_v1'::regclass,true) AS sql")).rows,v1);
 }
 await assert.rejects(applyAsRunner(pool,PERSIST_ROLLBACK),/057 não está aplicada/);
 await applyAsRunner(pool,PERSIST);
 await refresh(pool);
 await expectFresh(pool,true,label+' reapplied');
 console.log('Hermes BI persistent aggregates '+label+': rename, fallback, exact snapshot, privileges and exact rollback PASS ('+
  rows[AGGREGATES[0][0]].length+' commercial, '+rows[AGGREGATES[1][0]].length+' seller aggregates)');
}
// Any write to the source, a statistics reset or another day turns the
// snapshot off until the next refresh; the answer is then the live one.
async function verifyStaleness(pool){
 const stale=async(label,write)=>{
  await write();
  await expectFresh(pool,false,label);
  await answeredBy(pool,'live',label);
  await sameAsLive(pool,label);
  await refresh(pool);
  await expectFresh(pool,true,label+' refreshed');
  await answeredBy(pool,'snapshot',label+' refreshed');
  await sameAsLive(pool,label+' refreshed');
 };
 await stale('insert',()=>writeSource(pool,"INSERT INTO softcom_import.cadastro_de_vendas VALUES ('2026-01-22','CALCADOS','7','false','3.00')"));
 await stale('update',()=>writeSource(pool,"UPDATE softcom_import.cadastro_de_vendas SET valor_pago='4.00' WHERE data_da_venda='2026-01-22'"));
 await stale('delete',()=>writeSource(pool,"DELETE FROM softcom_import.cadastro_de_vendas WHERE data_da_venda='2026-01-22'"));
 await stale('aborted insert',()=>writeSource(pool,
  "DO $w$ BEGIN INSERT INTO softcom_import.cadastro_de_vendas VALUES ('2026-01-23','CALCADOS','7','false','1.00'); RAISE EXCEPTION 'abort'; EXCEPTION WHEN raise_exception THEN NULL; END $w$"));
 await stale('statistics reset',()=>writeSource(pool,"SELECT pg_stat_reset_single_table_counters('softcom_import.cadastro_de_vendas'::regclass)"));
 await stale('truncate and reload',()=>writeSource(pool,`BEGIN;
  CREATE TEMP TABLE keep ON COMMIT DROP AS SELECT * FROM softcom_import.cadastro_de_vendas;
  TRUNCATE softcom_import.cadastro_de_vendas;
  INSERT INTO softcom_import.cadastro_de_vendas SELECT * FROM keep;
  COMMIT;`));
 // Calendar: a row dated tomorrow is outside today's views and inside
 // tomorrow's. The refresh records the first such day; reaching it (simulated
 // by moving the recorded bound) turns the snapshot off.
 await writeSource(pool,"INSERT INTO softcom_import.cadastro_de_vendas VALUES (to_char(current_date+1,'DD/MM/YYYY'),'MAGAZINE','7','false','5.00')");
 await expectFresh(pool,false,'future row');
 const result=await refresh(pool);
 assert.equal(result.next_change_key,(await pool.query("SELECT to_char(current_date+1,'YYYYMMDD') AS k")).rows[0].k);
 await expectFresh(pool,true,'future row refreshed');
 await sameAsLive(pool,'future row refreshed');
 await pool.query("UPDATE hermes_history.history_aggregate_refresh SET next_change_key=to_char(current_date,'YYYYMMDD')");
 await expectFresh(pool,false,'the recorded next day arrived');
 await answeredBy(pool,'live','the recorded next day arrived');
 await refresh(pool);
 await pool.query("UPDATE hermes_history.history_aggregate_refresh SET last_included_day=to_char(current_date+1,'YYYY-MM-DD')");
 await expectFresh(pool,false,'snapshot ahead of the reader day');
 await answeredBy(pool,'live','snapshot ahead of the reader day');
 await writeSource(pool,"DELETE FROM softcom_import.cadastro_de_vendas WHERE data_da_venda=to_char(current_date+1,'DD/MM/YYYY')");
 await refresh(pool);
 await expectFresh(pool,true,'clean');
 // The refresh needs READ COMMITTED (its source reading precedes the data
 // snapshot) and leaves the previous snapshot untouched when it fails.
 await assert.rejects(setRole(pool,'hermes_migration_runner',async c=>{
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try{await c.query('SELECT * FROM hermes_history.refresh_history_aggregates()')}
  finally{await c.query('ROLLBACK')}
 }),/READ COMMITTED/);
 await expectFresh(pool,true,'failed refresh keeps the snapshot');
 console.log('Hermes BI persistent aggregates staleness: insert, update, delete, aborted insert, statistics reset, truncate, calendar PASS');
}

async function main(){
 const pool=new Pool({connectionString:DATABASE_URL,max:2,connectionTimeoutMillis:5000});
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
  // 057 fails closed before anything changes: an unexpected grantee from the
  // default privileges (tables or functions), a reader with unexpected
  // attributes, or a role that does not own the 055/056 views.
  const untouched=await identity(pool);
  await pool.query('CREATE ROLE hermes_unexpected_grantee NOLOGIN');
  for(const objects of ['TABLES','FUNCTIONS']){
   const privilege=objects==='TABLES'?'SELECT':'EXECUTE';
   await pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner GRANT ${privilege} ON ${objects} TO hermes_unexpected_grantee`);
   try{
    await assert.rejects(applyAsRunner(pool,PERSIST),/concessão inesperada na ACL/);
   }finally{
    await pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE hermes_migration_runner REVOKE ${privilege} ON ${objects} FROM hermes_unexpected_grantee`);
   }
   assert.deepEqual(await identity(pool),untouched,objects+': nothing renamed or created');
  }
  await pool.query('DROP ROLE hermes_unexpected_grantee');
  await pool.query('ALTER ROLE hermes_history_reader INHERIT');
  try{
   await assert.rejects(applyAsRunner(pool,PERSIST),/hermes_history_reader com atributos inesperados/);
  }finally{await pool.query('ALTER ROLE hermes_history_reader NOINHERIT')}
  await assert.rejects(setRole(pool,'anon',c=>c.query(migration(PERSIST))),/views 055\/056 ausentes/);
  assert.deepEqual(await identity(pool),untouched);
  await verifyPersistentAggregates(pool,'edge fixtures');
  await verifyStaleness(pool);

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
  // The reload made the snapshot stale: the contract answers from the live
  // views until the refresh. Then the whole 057 cycle again on the wide data.
  await expectFresh(pool,false,'wide history loaded');
  await applyAsRunner(pool,PERSIST_ROLLBACK);
  await verifyPersistentAggregates(pool,'wide full history');
  {
   const started=performance.now();
   const result=await refresh(pool);
   console.log('Hermes BI refresh (wide full history): '+Math.round(performance.now()-started)+'ms, '+
    result.commercial_rows+' commercial and '+result.seller_rows+' seller aggregates, signature '+
    (result.commercial_signature===result.seller_rollup_signature?'commercial = sellers':'DIVERGENT'));
   assert.equal(result.commercial_signature,result.seller_rollup_signature,'sellers roll up exactly to the commercial aggregate');
  }
  await expectFresh(pool,true,'wide history refreshed');
  await answeredBy(pool,'snapshot','wide history refreshed');
  await sameAsLive(pool,'wide history refreshed');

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
