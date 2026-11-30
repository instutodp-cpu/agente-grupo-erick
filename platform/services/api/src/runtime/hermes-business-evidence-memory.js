'use strict';
// First operational ENTERPRISE-only Context Assembly input.
// This is a bounded, owner-only, source-grounded evidence index, NOT the
// simulation Agent Memory Registry and NOT a personal/conversation memory.
const crypto=require('node:crypto');
const analyst=require('./hermes-analyst-templates');
const coverageModel=require('./hermes-history-coverage');
const TENANT='grupo_erick',KIND='historical_aggregate_v1';
const MAX_ENTRIES=12,MAX_AGE_MS=14*86400000,MAX_CONTEXT=1500;
const SCHEMA=1;
const isAggregateSource=(template,source)=>
 (template==='products'?[analyst.PRODUCT_SOURCE]:analyst.COMMERCIAL_SOURCES).includes(source);
const MONTHS=Object.freeze(['01','02','03','04','05','06','07','08','09','10','11','12']);
// Entries written before the structured metadata (store and compared window)
// stay readable, so the store never fails for them, but they are never
// offered: their period/comparison cannot be re-checked (fail closed).
const LEGACY_FIELDS=Object.freeze(['kind','tenant_id','scope','key','at','period','other_period',
 'template','metric','source','summary']);
const FIELDS=Object.freeze([...LEGACY_FIELDS,'store','window']);
function validTimestamp(at){
 if(typeof at!=='string'||!/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(at))return false;
 const time=Date.parse(at);
 return Number.isFinite(time)&&new Date(time).toISOString()===
  (at.includes('.')?at:at.replace('Z','.000Z'));
}
function shape(o,fields){
 return o&&typeof o==='object'&&!Array.isArray(o)&&
  Object.keys(o).sort().join('|')===fields.slice().sort().join('|');
}
const validMonths=w=>Array.isArray(w)&&w.length>=1&&w.length<=12&&
 w.every((m,i)=>MONTHS.includes(m)&&(i===0||m>w[i-1]));
function normalizeEntry(data,plan,now=Date.now(),coverage=coverageModel.BASELINE,sources=analyst.DEFAULT_SOURCES){
 const p=analyst.validateShape(plan);
 if(!(shape(data,['tenant_id','mode','source','at','plan','rows'])||
  shape(data,['tenant_id','mode','source','at','plan','rows','window']))||
 data.tenant_id!==TENANT||data.mode!=='online_aggregate'||!Array.isArray(data.rows))throw Error('memory_data_denied');
 // Same coverage and sources as the answer: notes and source are the real ones.
 const summary=analyst.reply(data,p,coverage,sources);
 if(summary.length>1800||!summary.startsWith('📊 Hermes'))throw Error('memory_summary_denied');
 const timestamp=Date.parse(data.at);
 if(!validTimestamp(data.at)||timestamp>now+60000||timestamp<now-MAX_AGE_MS)throw Error('memory_time_denied');
 const key=crypto.createHash('sha256').update(JSON.stringify(p)).digest('hex').slice(0,24);
 return {kind:KIND,tenant_id:TENANT,scope:'enterprise',
   key,at:data.at,period:p.period,other_period:p.other_period,
   template:p.template,metric:p.metric,source:data.source,
   store:p.store,window:data.window?[...data.window.months]:null,
   summary};
}
// The shape, provenance and source of an entry never depend on coverage: a
// malformed or foreign entry fails closed for the whole store.
function wellFormed(e,now){
 const legacy=shape(e,LEGACY_FIELDS);
 if(!(legacy||shape(e,FIELDS))||
 e.kind!==KIND||e.tenant_id!==TENANT||e.scope!=='enterprise'||
 typeof e.key!=='string'||!/^[a-f0-9]{24}$/.test(e.key)||
 !validTimestamp(e.at)||
 Date.parse(e.at)>now+60000||
 typeof e.summary!=='string'||e.summary.length<50||e.summary.length>1800||
 !e.summary.startsWith('📊 Hermes')||
 !['period','compare','stores','products'].includes(e.template)||
 !analyst.METRICS.includes(e.metric)||
 !analyst.isPeriodFormat(e.period)||
 e.other_period!==null&&!analyst.isPeriodFormat(e.other_period)||
 (e.template==='compare'&&(e.other_period===null||
  e.other_period===e.period||e.other_period.length!==e.period.length))||
 (e.template!=='compare'&&e.other_period!==null)||
 (e.template==='products'&&e.metric==='ticket')||
 !legacy&&(e.store!==null&&!analyst.STORES.includes(e.store)||
  (e.template==='compare'&&e.period.length===4?!validMonths(e.window):e.window!==null))||
 !isAggregateSource(e.template,e.source))throw Error('memory_entry_denied');
 return e;
}
// Structured metadata of an entry (or null for a legacy one): what was asked,
// for which store, and which months a year comparison compared.
function aggregateOf(e){
 if(!Object.hasOwn(e,'window'))return null;
 return {template:e.template,metric:e.metric,period:e.period,other_period:e.other_period,
  store:e.store,window:e.window===null?null:[...e.window]};
}
// A remembered aggregate is usable only under the coverage and sources the
// runner answers with right now, exactly like a fresh question: same source
// (V1 or V2, products), periods the coverage accepts (the store's own when a
// store was asked) and, for a year comparison, the same compared months.
// Legacy or incompatible memories are never offered (fail closed).
function compatible(meta,source,coverage=coverageModel.BASELINE,sources=analyst.DEFAULT_SOURCES){
 const cfg=analyst.checkSources(sources);
 if(!meta)return false;
 if(source!==(meta.template==='products'?cfg.products:cfg.commercial))return false;
 const plan={tenant_id:TENANT,template:meta.template,period:meta.period,
  other_period:meta.other_period,metric:meta.metric,store:meta.store};
 try{analyst.validate(plan,coverage);}catch{return false;}
 const window=analyst.compareWindow(plan,coverage);
 return JSON.stringify(window?[...window.months]:null)===JSON.stringify(meta.window);
}
function validEntry(e,now=Date.now(),coverage=coverageModel.BASELINE,sources=analyst.DEFAULT_SOURCES){
 wellFormed(e,now);
 if(!compatible(aggregateOf(e),e.source,coverage,sources))throw Error('memory_entry_denied');
 return e;
}
function validStore(store,now=Date.now(),coverage=coverageModel.BASELINE,sources=analyst.DEFAULT_SOURCES){
 analyst.checkSources(sources);
 if(store==null)return {schema:SCHEMA,tenant_id:TENANT,scope:'enterprise',entries:[]};
 if(!shape(store,['schema','tenant_id','scope','entries'])||
  store.schema!==SCHEMA||store.tenant_id!==TENANT||store.scope!=='enterprise'||
  !Array.isArray(store.entries)||store.entries.length>MAX_ENTRIES)throw Error('memory_store_denied');
 const keys=new Set();
 for(const e of store.entries){wellFormed(e,now);if(keys.has(e.key))throw Error('memory_duplicate');keys.add(e.key);}
 // Expired but otherwise valid entries must be evicted, never poison future
 // reads. So must an entry the current coverage or sources do not accept
 // (e.g. 2019 remembered from the V2 source, read after a rollback to V1 or
 // while only the baseline coverage holds) and a legacy entry without
 // structured metadata: it is never offered as context.
 return {...store,entries:store.entries.filter(e=>now-Date.parse(e.at)<=MAX_AGE_MS&&
  compatible(aggregateOf(e),e.source,coverage,sources))
  .sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)||a.key.localeCompare(b.key))};
}
function observe(store,data,plan,now=Date.now(),coverage=coverageModel.BASELINE,sources=analyst.DEFAULT_SOURCES){
 const current=validStore(store,now,coverage,sources);
 const next=normalizeEntry(data,plan,now,coverage,sources);
 // A delayed provider response must not replace a newer observation of the same query.
 const previous=current.entries.find(e=>e.key===next.key);
 // Equal timestamps are replay-equivalent: preserve the first verified observation.
 // This makes duplicate deliveries idempotent even if a later payload differs.
 if(previous&&Date.parse(previous.at)>=Date.parse(next.at))return current;
 const entries=current.entries.filter(e=>e.key!==next.key).concat(next)
  .sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)).slice(0,MAX_ENTRIES);
 return validStore({schema:SCHEMA,tenant_id:TENANT,scope:'enterprise',entries},now,coverage,sources);
}
function context(store,goal,now=Date.now(),coverage=coverageModel.BASELINE,sources=analyst.DEFAULT_SOURCES){
 const current=validStore(store,now,coverage,sources);
 if(typeof goal!=='string'||goal.length>600)throw Error('memory_goal_denied');
 const normalized=analyst.normalize(goal);
 const years=[...normalized.matchAll(/\b20[0-9]{2}\b/g)].map(x=>x[0]);
 const pool=current.entries.filter(e=>!years.length||
  years.some(y=>e.period.startsWith(y)||e.other_period?.startsWith(y)));
 // The store can legitimately contain several long verified observations.
 // Assemble a bounded read-context instead of rejecting a valid memory.
 // Preserve provenance and keep the newest relevant facts first.
 const facts=[];
 for(const e of pool.slice(0,3)){
  const base={scope:e.scope,source:e.source,queried_at:e.at,period:e.period,
   other_period:e.other_period};
  let summary=e.summary.slice(0,340);
  let proposed={...base,summary};
  while(summary.length>0&&JSON.stringify([...facts,proposed]).length>MAX_CONTEXT){
   summary=summary.slice(0,Math.max(0,summary.length-24));
   proposed={...base,summary};
  }
  if(summary.length<48||JSON.stringify([...facts,proposed]).length>MAX_CONTEXT)break;
  facts.push(proposed);
 }
 return JSON.stringify(facts);
}
module.exports={KIND,TENANT,MAX_ENTRIES,SCHEMA,normalizeEntry,validEntry,validStore,observe,context,
 aggregateOf,compatible,validMonths};
