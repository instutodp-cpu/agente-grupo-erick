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

const SELLER_OPTIMIZATION='057_optimize_monthly_seller_activity_v1.sql';
const SELLER_ROLLBACK='rollback/057_restore_monthly_seller_activity_v1.sql';
async function verifySellerOptimization(pool,label){
 const apply=name=>setRole(pool,'hermes_migration_runner',c=>c.query(migration(name)));
 // Always compare to the committed 056 definition, not to a previous optimized run.
 await apply(SELLER_ROLLBACK);
 const rows=async()=> (await pool.query(
  'SELECT * FROM hermes_history.monthly_seller_activity_v1 ORDER BY month,raw_store,seller_code')).rows;
 const definition=async()=> (await pool.query(
  "SELECT pg_get_viewdef('hermes_history.monthly_seller_activity_v1'::regclass,true) AS sql")).rows[0].sql;
 const metadata=async()=> (await pool.query(`SELECT c.oid,c.relowner,c.relacl::text,c.reloptions
  FROM pg_class c WHERE c.oid='hermes_history.monthly_seller_activity_v1'::regclass`)).rows;
 const before=await rows(),oldDefinition=await definition(),identity=await metadata();
 // Not vacuous: the 056 definition carries security_barrier, which 057 and its
 // rollback must re-declare (CREATE OR REPLACE replaces the view options).
 assert.deepEqual(identity[0].reloptions,['security_barrier=true'],label+' 056 options');
 const v1=await pool.query("SELECT pg_get_viewdef('hermes_history.monthly_commercial_2025_2026_v1'::regclass,true) AS sql");
 await setRole(pool,'hermes_migration_runner',c=>c.query(
  'CREATE VIEW hermes_history.seller_dependency_probe AS SELECT * FROM hermes_history.monthly_seller_activity_v1'));
 for(const name of [SELLER_OPTIMIZATION,SELLER_OPTIMIZATION,SELLER_ROLLBACK,SELLER_OPTIMIZATION]){
  await apply(name);
  assert.deepEqual(await rows(),before,label+' full old/new/rollback equivalence');
  assert.deepEqual(await metadata(),identity,label+' view OID/owner/grants/options preserved');
  assert.deepEqual((await pool.query("SELECT pg_get_viewdef('hermes_history.monthly_commercial_2025_2026_v1'::regclass,true) AS sql")).rows,v1.rows);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hermes_history.seller_dependency_probe')).rows[0].n,before.length);
  if(name===SELLER_ROLLBACK)assert.equal(await definition(),oldDefinition);
 }
 await pool.query('DROP VIEW hermes_history.seller_dependency_probe');
 const acl=await pool.query(`SELECT x.grantee,x.privilege_type FROM pg_class c
  CROSS JOIN LATERAL aclexplode(c.relacl) x
  WHERE c.oid='hermes_history.monthly_seller_activity_v1'::regclass AND x.grantee=0`);
 assert.equal(acl.rows.length,0,'PUBLIC has no explicit grant');
 await asRole(pool,'hermes_history_reader',c=>c.query('SELECT * FROM hermes_history.monthly_seller_activity_v1 LIMIT 1'));
 for(const role of ['anon','authenticated']){
  await assert.rejects(asRole(pool,role,c=>c.query(
   'SELECT * FROM hermes_history.monthly_seller_activity_v1 LIMIT 1')),e=>e.code==='42501');
 }
 for(const role of ['hermes_history_reader','anon','authenticated']){
  await assert.rejects(asRole(pool,role,c=>c.query(
   'SELECT * FROM softcom_import.cadastro_de_vendas LIMIT 1')),e=>e.code==='42501');
 }
 console.log('Hermes seller optimization '+label+': exact equivalence, rollback, dependency, owner and ACL PASS ('+before.length+' aggregates)');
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
  await verifySellerOptimization(pool,'edge fixtures');
  await pool.query('ALTER ROLE hermes_history_reader INHERIT');
  try{
   await assert.rejects(setRole(pool,'hermes_migration_runner',c=>c.query(migration(SELLER_OPTIMIZATION))),
    /hermes_history_reader com atributos inesperados/);
  }finally{await pool.query('ALTER ROLE hermes_history_reader NOINHERIT')}
  await assert.rejects(setRole(pool,'anon',c=>c.query(migration(SELLER_OPTIMIZATION))),
   /seller_view_missing_or_owner_mismatch/);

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
INSERT INTO softcom_import.cadastro_de_vendas SELECT '2011-04-12','CALCADOS','1','false','10.00' FROM generate_series(1,8);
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
  await verifySellerOptimization(pool,'wide full history');

  const analyst=require('../services/api/src/runtime/hermes-analyst-templates');
  const sellerTemplates=require('../services/api/src/runtime/hermes-seller-templates');
  const sql=analyst.sqlFor(analyst.sourceConfigFromEnv({
   HERMES_HISTORY_COMMERCIAL_VIEW:'hermes_history.monthly_commercial_v2'
  }));
  const checks=[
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
    for(const row of result.rows){
     assert.equal(BigInt(row.records),BigInt(row.cancelled)+BigInt(row.noncancelled));
     assert.equal(row.source_last_day,'2026-06-28');
    }
    console.log('Hermes BI benchmark: '+name+' '+elapsed+'ms / 5000ms');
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
