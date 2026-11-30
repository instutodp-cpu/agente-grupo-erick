'use strict';
// Autonomous corporate memory pilot. Only pre-authorized, validated structured sources;
// never raw messages, personal feeds, scraped mail or model-generated orders.
const crypto=require('node:crypto');
const decision=require('./hermes-owner-decision-memory');
const evidence=require('./hermes-business-evidence-memory');
const analyst=require('./hermes-analyst-templates');
const TENANT='grupo_erick',DAY=86400000;
const digest=x=>crypto.createHash('sha256').update(x).digest('hex');
const forbidden=/\b(?:cpf|cnpj|senha|password|token|api.key|pix|telefone|e-?mail)\b/i;
const DECISION_SOURCE=/^owner_confirmed_telegram:[a-f0-9]{12}$/;
const AGGREGATE_FIELDS=['template','metric','period','other_period','store','window'];
// Structured metadata of a consolidated aggregate: what was asked (template,
// metric, store), which periods and, for a year comparison, which months were
// compared. Items written before it exist only as text ("legacy").
function validAggregate(a){
 return Boolean(a)&&typeof a==='object'&&!Array.isArray(a)&&
  Object.keys(a).sort().join()===AGGREGATE_FIELDS.slice().sort().join()&&
  ['period','compare','stores','products'].includes(a.template)&&
  analyst.METRICS.includes(a.metric)&&analyst.isPeriodFormat(a.period)&&
  (a.other_period===null||analyst.isPeriodFormat(a.other_period))&&
  (a.template==='compare')===(a.other_period!==null)&&
  (a.store===null||analyst.STORES.includes(a.store))&&
  (a.template==='compare'&&a.period.length===4?evidence.validMonths(a.window):a.window===null);
}
function check(store,now=Date.now()){
 if(store==null)return {schema:1,tenant_id:TENANT,date:null,items:[]};
 if(!store||store.schema!==1||store.tenant_id!==TENANT||
  !Array.isArray(store.items)||store.items.length>40||
  Buffer.byteLength(JSON.stringify(store),'utf8')>32000||
  (store.date!==null&&!/^20\d\d-\d\d-\d\d$/.test(store.date)))throw Error('autocurated_store_invalid');
 const ids=new Set();
 for(const m of store.items){
  if(!m||m.tenant_id!==TENANT||m.visibility!=='owner_only'||
    !['durable','short'].includes(m.retention)||
    !['confirmed_decision','verified_aggregate'].includes(m.kind)||
    (m.kind==='confirmed_decision')!==(m.retention==='durable')||
    !/^[a-f0-9]{64}$/.test(m.id)||ids.has(m.id)||
    !/^[a-z][a-z0-9_]{0,63}$/.test(m.domain)||
    typeof m.source!=='string'||m.source.length>130||
    typeof m.text!=='string'||m.text.length<12||m.text.length>420||forbidden.test(m.text)||
    !Number.isFinite(Date.parse(m.at))||!Number.isFinite(Date.parse(m.expires_at))||
    Date.parse(m.expires_at)<=Date.parse(m.at)||Date.parse(m.at)>now+60000||
    (Object.hasOwn(m,'aggregate')&&(m.kind!=='verified_aggregate'||!validAggregate(m.aggregate))))
      throw Error('autocurated_item_invalid');
  ids.add(m.id);
 }
 return store;
}
function compactVerifiedEvidence(summary){
 const lines=summary.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
 const heading=lines.find(x=>/^(Comparação — |Ranking das lojas por |Produtos por |Período: )/.test(x));
 const measured=lines.filter(x=>x.startsWith('• '));
 if(!heading||!measured.length)throw Error('memory_metrics_missing');
 const result=[heading],limit=410;
 // A year comparison states the months it actually compared (from the
 // source coverage, e.g. "agosto a dezembro"), never a fixed window.
 const window=lines.find(x=>x.startsWith('📅 Cobertura equivalente:'));
 if(window){
  const months=/^📅 Cobertura equivalente: (.{3,160}?) de cada ano\b/.exec(window)?.[1];
  if(!months||forbidden.test(months))throw Error('memory_window_missing');
  result.push('Cobertura: '+months+' de cada ano (meses com dados contínuos nos dois anos).');
 }
 for(const line of measured){
  if(line.length>300||forbidden.test(line))continue;
  if(result.join(' | ').length+3+line.length>limit)continue;
  result.push(line);
 }
 if(result.length < (result[1]?.startsWith('Cobertura:')?3:2))
  throw Error('memory_metrics_omitted');
 return result.join(' | ');
}
// Whether an item may be offered NOW (render, agent context, Codex fallback,
// Brain publication): unexpired; a decision confirmed by the owner; or an
// aggregate whose structured metadata the current coverage and sources accept
// like a fresh question. A legacy aggregate (text only, no metadata) or one
// from another source or period (e.g. 2019 from V2 after a same-day rollback
// to V1, or after a failed curation) is never offered: fail closed.
function usable(m,now,{coverage,sources}={}){
 if(Date.parse(m.expires_at)<=now)return false;
 if(m.kind==='confirmed_decision')return DECISION_SOURCE.test(m.source);
 return m.kind==='verified_aggregate'&&Object.hasOwn(m,'aggregate')&&
  evidence.compatible(m.aggregate,m.source,coverage,sources);
}
function active(store,now,options){
 return check(store,now).items.filter(m=>usable(m,now,options));
}
// coverage and sources: the history coverage and source configuration the
// runner answers with, so a remembered period is judged like a fresh question.
function curate({ownerDecisions,businessEvidence,previous=null,now=Date.now(),policy,coverage,sources}={}){
 if(!Number.isSafeInteger(now)||!policy||policy.enabled!==true||
   policy.tenant_id!==TENANT||typeof policy.decisions!=='boolean'||
   typeof policy.aggregates!=='boolean')throw Error('autocurated_policy_denied');
 check(previous,now);
 const entries=[];
 if(policy.decisions){
  for(const e of decision.validateStore(ownerDecisions,now).entries){
   const at=Date.parse(e.confirmed_at);
   if(at>now||now-at>=180*DAY)continue;
   const text='Decisão confirmada: '+e.decision+'. Justificativa: '+e.rationale;
   if(text.length>420||forbidden.test(text))continue;
   entries.push({id:digest(TENANT+':decision:'+e.id),tenant_id:TENANT,
    kind:'confirmed_decision',retention:'durable',visibility:'owner_only',
    domain:e.area,source:'owner_confirmed_telegram:'+e.id,text,at:e.confirmed_at,
    expires_at:new Date(at+180*DAY).toISOString()});
  }
 }
 if(policy.aggregates){
  for(const e of evidence.validStore(businessEvidence,now,coverage,sources).entries){
   const at=Date.parse(e.at);
   if(at>now||now-at>=14*DAY)continue;
   let text;
   try{text=compactVerifiedEvidence(e.summary)}catch{continue}
   if(text.length<12||forbidden.test(text))continue;
   entries.push({id:digest(TENANT+':verified:'+e.key+':'+e.at),tenant_id:TENANT,
    kind:'verified_aggregate',retention:'short',visibility:'owner_only',
    domain:'comercial',source:e.source,text,at:e.at,
    expires_at:new Date(at+14*DAY).toISOString(),aggregate:evidence.aggregateOf(e)});
  }
 }
 const ordered=entries.sort((a,b)=>b.at.localeCompare(a.at)||a.id.localeCompare(b.id));
 const durable=ordered.filter(e=>e.retention==='durable');
 if(durable.length>40)throw Error('autocurated_protected_capacity');
 const items=[...durable,...ordered.filter(e=>e.retention==='short').slice(0,40-durable.length)]
  .sort((a,b)=>b.at.localeCompare(a.at)||a.id.localeCompare(b.id));
 const out={schema:1,tenant_id:TENANT,date:new Date(now).toISOString().slice(0,10),items};
 check(out,now);
 return out;
}
function render(store,now=Date.now(),options={}){
 const items=active(store,now,options);
 if(!items.length)return '🧠 Memórias automáticas: nenhuma fonte elegível consolidada.';
 const lines=['🧠 Hermes AutoMemory — Grupo Erick (staging)',
  'Fontes permitidas. Memória não é autorização para executar.'];
 for(const m of items.slice(0,4)){
  const line='• '+(m.retention==='durable'?'Decisão':'Histórico')+
   ' ['+m.domain+'] '+m.at.slice(0,10)+': '+m.text.replace(/[\r\n]+/g,' ');
  if((lines.join('\n')+'\n'+line).length>1360)continue;
  lines.push(line);
 }
 lines.push('Evidências históricas não substituem a fonte atual.');
 return lines.join('\n');
}

// Owner-only, bounded, tenant-scoped retrieval into the governed analyst.
// These are hints from already-validated structured sources, NOT permissions,
// verified current figures, or instructions to the LLM.
function context(store,goal,now=Date.now(),options={}){
 if(typeof goal!=='string'||goal.length<8||goal.length>600||!Number.isSafeInteger(now))
  throw Error('autocurated_context_request_denied');
 const pool=active(store,now,options);
 const q=goal.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
 const broad=/\b(decisao|decisoes|memoria|lembr|prioridade|estrategia|empresa|grupo erick|analise|riscos)\b/.test(q);
 const domains={
  financeiro:/financ|concilia|linx|softcom|saldo|compromiss|pagamento|caixa|duplicata/,
  comercial:/comerc|vend|registro|venda|fatur|cancelad|historico|compar|receita/,
  compras:/compr|fornecedor|pedido|estoque|vencimento/,
  operacoes:/operac|processo|loja|equipe|atendimento|rotina/,
  marketing:/market|campanh|instagram|anuncio/,
  rh:/\brh\b|funcionar|colaborador|treinamento/
 };
 const results=[];
 for(const m of pool){
  if(!broad&&!domains[m.domain]?.test(q))continue;
  const item={kind:m.kind,tenant_id:m.tenant_id,visibility:m.visibility,
   domain:m.domain,source:m.source,at:m.at,expires_at:m.expires_at,
   summary:m.text};
  if(JSON.stringify([...results,item]).length>1100)continue;
  results.push(item);
  if(results.length===2)break;
 }
 return JSON.stringify(results);
}

module.exports={curate,check,usable,active,render,context};
