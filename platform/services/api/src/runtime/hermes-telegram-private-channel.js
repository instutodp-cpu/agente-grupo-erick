'use strict';
// Hermes Telegram: private owner-only intent gateway. No generic AI/tool execution.
const {createHash,timingSafeEqual,randomBytes}=require('node:crypto');
// Read-only members invited by the owner from inside the bot, so a second
// person can use Hermes without anyone touching the VPS. Members never
// invite, remove, or write owner decisions.
const MAX_MEMBERS=3,INVITE_TTL_MS=10*60*1000;
const {parseSalesCommand,historicalLiveReply}=require('./hermes-softcom-live-channel');
const analyst=require('./hermes-analyst-templates');
const credit=require('./hermes-receivables-templates');
const sellers=require('./hermes-seller-templates');
const governed=require('./hermes-governed-agent');
const ownerDecisions=require('./hermes-owner-decision-memory');
const finops=require('./hermes-inference-finops');
const diagnostic=require('./hermes-owner-diagnostic');
const matrix=require('./hermes-store-month-matrix');
const alerts=require('./hermes-operational-alerts');
const fallback=require('./hermes-codex-fallback');
const brainReader=require('./hermes-brain-telegram-reader');
const ROUTES=Object.freeze({
 compras:'/internal/commercial-read-pilot/brief',
 prioridades:'/internal/commercial-read-pilot/brief',
 lotoia:'/internal/lotoia-read-pilot/health',status:'/health'
});
const HELP='Hermes Grupo Erick — piloto privado de leitura.\n\n'+
 'Comandos: /compras, /pendencias, /prioridades, /lotoia, /historico, /historico lojas, /historico meses, /status, /ajuda.\n'+ 
 'Pergunte naturalmente: vendeu quanto em janeiro 2026; compare janeiro 2025 e 2026; cancelamentos em junho; qual loja vendeu mais.\n'+
 'Consultas usam indicadores históricos auditáveis, não faturamento conciliado.\n'+
 'Comandos antigos: /vendas 2026-05, /produtos 2026-05.\n'+
 'Também aceito "resumo das compras" e "situação do LotoIA".\n'+
 'Memória de decisões: /decisao (propor, confirmar, cancelar) e /decisoes.\n'+
 'Segundo cérebro central: /cerebro TERMO (somente quando conexão RLS autorizada).\n'+
 'Métricas privadas de IA: /economia. Diagnóstico: /diagnostico, /diagnostico lojas, /diagnostico cruzamento. Alertas: /alertas historicos.\n'+
 'Somente o dono: inadimplência e carteira vencida ("qual a inadimplência?", "concentração por loja", "recuperação em maio de 2026") e ranking de vendedores ("melhores vendedores de maio de 2026"), quando as fontes forem liberadas.\n'+
 'Ticket médio: "qual o ticket médio em março de 2026?".\n'+
 'Acesso de outras pessoas (somente o dono): /convidar, /membros, /remover ID.\n'+
 'Não faço pagamentos, apostas, publicações ou envio a terceiros.';
const brl=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
const num=new Intl.NumberFormat('pt-BR');
function intentFor(text,historyCoverage){
 if(typeof text!=='string'||text.length>600)return 'unknown';
 const t=text.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
 if(/^\/(?:start|ajuda|help)(?:@\w+)?$/.test(t)||t==='ajuda')return 'help';
 if(/^\/status(?:@\w+)?$/.test(t)||t==='status')return 'status';
 if(/^\/historico(?:@\w+)?\s+lojas$/.test(t)||t==='vendas por loja'||
    t==='qual loja teve mais vendas?')return 'historico_lojas';
 if(/^\/historico(?:@\w+)?\s+meses$/.test(t)||t==='vendas por mes')
  return 'historico_meses';
 if(/^\/historico(?:@\w+)?$/.test(t)||t==='historico de vendas'||
    t==='resumo historico de vendas')return 'historico';
 if(parseSalesCommand(text))return 'historico_live';
 if(analyst.planQuestion(text,null,historyCoverage||undefined))return 'business_analyst';
 if(/^\/prioridades(?:@\w+)?$/.test(t))return 'prioridades';
 if(/^\/(?:compras|pendencias)(?:@\w+)?$/.test(t)||
  (/\b(compras|duplicatas)\b/.test(t)&&
   /\b(resumo|saldo|venciment\w*|pendenc\w*|total|quanto|qual|quais|mostre|mostra|situacao|relatorio)\b/.test(t)))
  return 'compras';
 if(/^\/lotoia(?:@\w+)?$/.test(t)||
   (/\b(lotoia|loterica|lotericas)\b/.test(t)&&
   /\b(resumo|saldo|caixa|pendenc\w*|situacao|lancamento\w*|cobertura|relatorio|qual|quais|mostra)\b/.test(t)))
  return 'lotoia';
 return 'unknown';
}
// Interpretation/advice must not be demoted to a numeric template merely
// because the question mentions years, stores or commercial indicators.
// Explicit slash commands stay deterministic, and this is NOT an approval.
function advisoryRequest(text){
 if(typeof text!=='string'||text.length<3||text.length>600)return false;
 const q=text.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
 if(q.startsWith('/'))return false;
 return /\b(?:analise|analisar|avaliar|avaliacao|diagnostico|identifique|identificar|investigue|investigar|prioridade|prioridades|priorize|priorizar|problema|problemas|risco|riscos|insight|insights|melhoria|melhorias|recomende|recomendar|sugira|sugerir|sugestao|sugestoes|evidencia|evidencias|explique|explicar|considerando|proximos passos)\b/.test(q);
}
// Fixed, source-verified historic comparison, not a governed LLM turn.
// Strict grammar prevents unrelated advisory questions being silently demoted.
// Two years held by the source and the month range named in the text must
// be exactly the months complete in both years (from the source coverage).
const MONTH_TOKEN=/\b(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)\b/g;
const MONTH_NUMBER=['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'];
function cancellationRatePlan(text,historyCoverage){
 if(typeof text!=='string'||text.length>600)return null;
 const q=analyst.normalize(text);
 if(q.startsWith('/')||!/\b(?:taxas?|percentuais?)\b/.test(q)||
  !/\bcancelament(?:o|os)\b|\bcancelad(?:os|as)\b/.test(q))return null;
 // Hard-denied subjects never fall into an automatic historical lookup.
 if(/\b(?:cpf|cnpj|senha|token|pix|transferencia|pagar|apagar|sql|clientes)\b/.test(q))return null;
 const years=[...q.matchAll(/\b20\d{2}\b/g)].map(m=>m[0]);
 if(years.length!==2||years[0]===years[1])return null;
 const [period,other]=[...years].sort();
 const plan=Object.freeze({tenant_id:'grupo_erick',template:'compare',
  period,other_period:other,metric:'cancelled',store:null});
 try{analyst.validate(plan,historyCoverage||undefined);}catch{return null}
 const window=analyst.compareWindow(plan,historyCoverage||undefined);
 // The asked month range must be named and equal the comparable months.
 const named=[...q.matchAll(MONTH_TOKEN)].map(m=>MONTH_NUMBER.indexOf(m[1].slice(0,3))+1);
 const months=window.months.map(Number);
 const contiguous=months.every((m,i)=>i===0||m===months[i-1]+1);
 if(named.length!==2||!contiguous||named[0]!==months[0]||named[1]!==months.at(-1))return null;
 return plan;
}
const cancellationRateRequest=(text,historyCoverage)=>cancellationRatePlan(text,historyCoverage)!==null;
function privateMessage(update){
 const m=update?.message;
 if(!Number.isSafeInteger(update?.update_id)||update.update_id<0||
  !m||m.chat?.type!=='private'||!Number.isSafeInteger(m.chat.id)||
  m.chat.id<=0||!Number.isSafeInteger(m.from?.id)||
  m.from.id!==m.chat.id||m.from.is_bot===true||
  m.forward_origin||m.forward_from||m.is_automatic_forward||
  typeof m.text!=='string'||m.text.length>600)return null;
 return {updateId:update.update_id,userId:m.from.id,text:m.text.trim()};
}
function pairValid(code,record,now){
 if(typeof code!=='string'||!/^[a-zA-Z0-9_-]{12}$/.test(code)||
 !record||!/^[a-f0-9]{64}$/.test(record.sha256||'')||
 !Number.isSafeInteger(record.expires_at)||now>record.expires_at||
 !Number.isInteger(record.attempts)||record.attempts<0||record.attempts>=5)return false;
 return timingSafeEqual(createHash('sha256').update(code).digest(),
  Buffer.from(record.sha256,'hex'));
}
const safeCount=n=>Number.isSafeInteger(n)&&n>=0&&n<=1000000;
const safeMoney=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<1e10;
const CACHE_REUSE_MS=6*3600000,CACHE_MAX_MS=24*3600000;
function verifiedCache(x,ownerId,intent,now){
 if(!x||!['compras','lotoia'].includes(intent)||x.owner_id!==ownerId||
    x.tenant_id!=='grupo_erick'||x.intent!==intent||
    !Number.isSafeInteger(x.at)||!Number.isSafeInteger(now))return null;
 const age=now-x.at;
 const prefix=intent==='compras'?'📦 Compras — Grupo Erick (homologação)':
    '🎟️ LotoIA — duas lotéricas Erick';
 if(age<0||age>CACHE_MAX_MS||typeof x.reply!=='string'||
    Buffer.byteLength(x.reply,'utf8')>1500||!x.reply.startsWith(prefix)||
    !/Somente leitura\. Rastreio: [a-f0-9]{8}$/.test(x.reply))return null;
 return {reply:x.reply,at:x.at,age};
}
function cachedReply(x){
 const date=new Date(x.at).toLocaleString('pt-BR',{timeZone:'America/Recife',hour12:false});
 return x.reply+'\n\n⏱️ DADOS EM CACHE — consulta real de '+date+
  '. Não foi feita nova consulta; os valores podem ter mudado.';
}
const HISTORY_PROJECT='yxmdrrwqxwzsdgcgskrm';
const HISTORY_SOURCE='softcom_import.cadastro_de_vendas';
const HISTORY_STORES=['CALCADOS','SIRINHAEM','MAGAZINE',
 'SPORTS-(DESATIVADO)','ERICK SPORTS','VARIEDADES'];
const HISTORY_MONTHS=['2026-01','2026-02','2026-03','2026-04','2026-05','2026-06'];
function safeHistorySnapshot(x,now=Date.now()){
 if(!x||x.version!==1||x.tenant_id!=='grupo_erick'||
  x.project_id!==HISTORY_PROJECT||x.source_table!==HISTORY_SOURCE||
  !Number.isSafeInteger(now)||typeof x.extracted_at!=='string'||
  !/^20\d{2}-\d{2}-\d{2}T/.test(x.extracted_at)||
  !Number.isFinite(Date.parse(x.extracted_at))||
  Date.parse(x.extracted_at)>now+60000||
  x.latest_sale_date!=='2026-06-08'||
  !Array.isArray(x.months)||x.months.length!==6||
  !Array.isArray(x.stores)||x.stores.length!==6)return false;
 let total=0,excluded=0,storeTotal=0,storeExcluded=0;
 for(let i=0;i<HISTORY_MONTHS.length;i++){
  const m=x.months[i];
  if(m?.month!==HISTORY_MONTHS[i]||!safeCount(m.registered)||
   !safeCount(m.marked_cancelled)||m.marked_cancelled>m.registered)return false;
  total+=m.registered;excluded+=m.marked_cancelled;
 }
 for(let i=0;i<HISTORY_STORES.length;i++){
  const v=x.stores[i];
  if(v?.raw_label!==HISTORY_STORES[i]||!safeCount(v.registered)||
   !safeCount(v.marked_cancelled)||v.marked_cancelled>v.registered)return false;
  storeTotal+=v.registered;storeExcluded+=v.marked_cancelled;
 }
 return total===storeTotal&&excluded===storeExcluded&&
  x.registered===total&&x.marked_cancelled===excluded&&
  x.registered<=1000000;
}
function historicalReply(intent,x,now=Date.now()){
 if(!safeHistorySnapshot(x,now))throw Error('historical_snapshot_unverified');
 const stamp=new Date(x.extracted_at).toLocaleString('pt-BR',{
  timeZone:'America/Recife',hour12:false});
 const root=['📚 Histórico de vendas — Grupo Erick',
  'Fonte: Supabase softcom-grupo-erick / softcom_import.cadastro_de_vendas',
  'Extração verificada: '+stamp,
  'Cobertura analisada: jan–8 jun/2026 (junho parcial; julho ausente)',
  'Registros no período: '+num.format(x.registered),
  'Marcados como cancelados: '+num.format(x.marked_cancelled),
  'Não marcados como cancelados: '+num.format(x.registered-x.marked_cancelled)];
 if(intent==='historico_lojas')
  root.push('Por código original de loja:',
   ...x.stores.map(v=>'• '+v.raw_label+': '+num.format(v.registered)+
    ' registros ('+num.format(v.marked_cancelled)+' marcados cancelados)'));
 if(intent==='historico_meses')
  root.push('Por mês:',
   ...x.months.map(v=>'• '+v.month+': '+num.format(v.registered)+
    ' registros ('+num.format(v.marked_cancelled)+' marcados cancelados)'));
 root.push('⚠️ Contagem de registros, NÃO faturamento nem vendas líquidas; códigos de lojas não conciliados.',
  'Snapshot privado e datado; nenhuma consulta online ao Supabase nesta resposta.',
  'Somente leitura; não consome quota de Compras/LotoIA.');
 return root.join('\n');
}
function hermesReply(intent,x){
 if(intent==='status')return x===true?
  '✅ Hermes online em staging. Consultas somente leitura.':
  'Hermes indisponível; nenhuma consulta comercial foi realizada.';
 if(x?.status!=='succeeded'||x.executed!==true||
  x.network_call_performed!==true||x.simulated!==false||
  x.write_performed!==false||x.production_used!==false||
  !/^[a-f0-9-]{36}$/.test(x.trace_id||''))throw Error('unverified_hermes_read');
 const trace=x.trace_id.slice(0,8);
 if(intent==='compras'||intent==='prioridades'){
  const b=x.brief;
  if(b?.source!=='Compras homologacao'||b.company!=='Grupo Erick'||
   b.source_state!=='homologacao'||b.erp_linx_conciliated!==false||
   b.alerts_dispatched!==false||b.payment_authorized!==false)
   throw Error('wrong_commercial_scope');
  const opened=b.open_titles,over=b.overdue_titles,upcoming=b.next_30_days_titles;
  const purchases=b.purchases_last_30_days;
  if(![opened,over,upcoming].every(v=>safeCount(v?.count)&&safeMoney(v.balance_brl))||
   !safeCount(purchases?.count)||!safeMoney(purchases?.net_brl)||
   over.balance_brl>opened.balance_brl)throw Error('invalid_balances');
  const work=b.reconciliation_work;
  if(work!==undefined&&(!work||work.source!=='ReconciliationWorkEvent'||
   work.as_of!==b.as_of||work.payment_recorded!==false||
   work.erp_linx_conciliated!==false||
   ['tracked_titles','waiting_documents','in_review','discrepancy_found','review_submitted']
    .some(k=>!safeCount(work[k]))||
   work.waiting_documents+work.in_review+work.discrepancy_found+
    work.review_submitted>work.tracked_titles))throw Error('invalid_work_context');
  const metrics=['missing_named_responsible','work_deadlines_overdue',
   'work_due_next_7','work_without_deadline','with_evidence_reference'];
  const hasMetrics=!!work&&metrics.some(k=>Object.hasOwn(work,k));
  if(hasMetrics&&(metrics.some(k=>!safeCount(work[k])||work[k]>work.tracked_titles)||
    work.work_deadlines_overdue+work.work_due_next_7+
     work.work_without_deadline>work.tracked_titles))
   throw Error('invalid_work_metrics');
  const detail=hasMetrics?[
   'Sem responsável nominal: '+num.format(work.missing_named_responsible),
   'Tarefas com prazo vencido: '+num.format(work.work_deadlines_overdue),
   'Tarefas vencendo nos próximos 7 dias: '+num.format(work.work_due_next_7),
   'Tarefas sem prazo: '+num.format(work.work_without_deadline),
   'Com referência documental registrada: '+num.format(work.with_evidence_reference)
  ]:['Prazos e responsáveis: métricas indisponíveis nesta versão.'];
  const lines=work?[
   'Acompanhamento documental (não são títulos conciliados):',
   'Com tarefa registrada: '+num.format(work.tracked_titles),
   'Aguardando documentos: '+num.format(work.waiting_documents),
   'Em conferência: '+num.format(work.in_review),
   'Divergência registrada: '+num.format(work.discrepancy_found),
   'Enviados à revisão: '+num.format(work.review_submitted),
   ...detail,
   '⚠️ Essas etapas NÃO comprovam conciliação no Linx nem pagamento.'
  ]:['Acompanhamento documental: fonte indisponível nesta versão.'];
  if(intent==='prioridades'){
   const p=b.reconciliation_priority;
   if(!p||p.source!=='Duplicate'||p.as_of!==b.as_of||
     p.method!=='days_overdue_and_value_v1'||
     p.erp_linx_conciliated!==false||
     p.includes_only_open_balance!==true||
     !safeCount(p.overdue_without_work)||p.overdue_without_work>over.count||
     ['overdue_30plus','overdue_1to29','due_next7'].some(k=>
      !p[k]||!safeCount(p[k].count)||!safeMoney(p[k].balance_brl))||
     p.overdue_30plus.count+p.overdue_1to29.count!==over.count||
     Math.abs(p.overdue_30plus.balance_brl+p.overdue_1to29.balance_brl-
       over.balance_brl)>0.001||
     p.due_next7.count>upcoming.count||
     p.due_next7.balance_brl>upcoming.balance_brl+0.001)
    throw Error('wrong_priority_source_or_totals');
   return [
    '📋 Hermes — fila financeira por vencimento (Grupo Erick)',
    'Fonte: Compras Homologação · '+b.as_of,
    '1. Atraso ≥30 dias: '+num.format(p.overdue_30plus.count)+
      ' títulos · '+brl.format(p.overdue_30plus.balance_brl),
    '2. Atraso 1–29 dias: '+num.format(p.overdue_1to29.count)+
      ' títulos · '+brl.format(p.overdue_1to29.balance_brl),
    '3. Vencem nos próximos 7 dias: '+num.format(p.due_next7.count)+
      ' títulos · '+brl.format(p.due_next7.balance_brl),
    'Vencidos SEM acompanhamento documental: '+
      num.format(p.overdue_without_work),
    'Ordem sugerida: atraso e depois maior saldo. Conferir fornecedor e título no app.',
    '⚠️ Marcação contábil não prova dívida exigível, pagamento ou conciliação com Linx.',
    'Somente leitura. Rastreio: '+trace
   ].join('\n');
  }
  return ['📦 Compras — Grupo Erick (homologação)',
   'Referência: '+b.as_of,
   'Compras dos últimos 30 dias: '+brl.format(purchases.net_brl)+
    ' ('+num.format(purchases.count)+' registros)',
   'Registrado em aberto: '+brl.format(opened.balance_brl),
   'Marcado como vencido: '+brl.format(over.balance_brl)+
    ' ('+num.format(over.count)+' títulos)',
   'Próximos 30 dias: '+brl.format(upcoming.balance_brl)+
    ' ('+num.format(upcoming.count)+' títulos)',
   ...lines,
   '⚠️ Dados não conciliados com o ERP Linx.',
   'Somente leitura. Rastreio: '+trace].join('\n');
 }
 if(intent==='lotoia'){
  const c=x.data_coverage;
  if(x.source!=='LotoIA'||x.company!=='Grupo Erick'||
   x.store_count!==2||x.qa_included!==false||
   x.real_world_operations_verified!==false||
   x.financial_authority!==false||
   c?.window_days!==7||c.real_world_completeness_verified!==false||
   !['no_recent_records','partial_records','sources_present_unverified']
   .includes(c.status)||!safeCount(x.open_pending_count)||
   !safeCount(x.unresolved_alert_count))
   throw Error('wrong_lotoia_scope');
  const state={
   no_recent_records:'sem lançamentos recentes no aplicativo',
   partial_records:'registros parciais por loja/fonte',
   sources_present_unverified:'fontes com registros, mas sem conciliação'
  }[c.status];
  if(!Array.isArray(x.stores)||x.stores.length!==2||
   !safeMoney(x.open_pending_known_balance_brl))throw Error('invalid_lotoia_stores');
  const names=['Erick Lotérica Barreiros','Erick Lotérica Sirinhaém'];
  const storeLines=names.map(name=>{
   const s=x.stores.find(item=>item?.name===name);
   if(!s||!safeCount(s.open_pending_count)||
    !safeCount(s.unresolved_alert_count)||
    !safeMoney(s.open_pending_known_balance_brl)||
    !s.recent_source_counts||
    !['operator_cash','physical_counts','caixa_reports','financial_movements','closures']
      .every(k=>safeCount(s.recent_source_counts[k])))
    throw Error('invalid_lotoia_store_coverage');
   const hasRecords=Object.values(s.recent_source_counts).some(n=>n>0);
   return name+': '+num.format(s.open_pending_count)+
    ' pendência(s) registrada(s), '+brl.format(s.open_pending_known_balance_brl)+
    ' de valor conhecido; '+(hasRecords?'há lançamentos, sem conciliação':
     'sem registros recentes nas fontes consultadas');
  });
  return ['🎟️ LotoIA — duas lotéricas Erick',
   'Referência: '+x.as_of,'Cobertura de 7 dias: '+state,
   ...storeLines,
   'Pendências registradas no aplicativo: '+num.format(x.open_pending_count),
   'Alertas registrados: '+num.format(x.unresolved_alert_count),
   '⚠️ Ausência de registro NÃO comprova ausência de pendências ou conciliação de caixa.',
   'Somente leitura. Rastreio: '+trace].join('\n');
 }
 throw Error('intent_not_allowed');
}
async function processUpdate({update,ownerId=null,memberIds=[],pairing=null,clock=()=>Date.now(),
 agentDailyTurns=4,randomCode=()=>randomBytes(9).toString('base64url'),
 saveMember=async()=>{throw Error('member_store_unavailable')},
 removeMember=async()=>{throw Error('member_store_unavailable')},
 send,saveOwner,savePairing,query,
 readCache=async()=>null,writeCache=async()=>{},readHistory=async()=>null,
 readLive=async()=>null,
 readAnalystContext=async()=>null,writeAnalystContext=async()=>{},
 readAnalyst=async()=>null,readAgent=async()=>null,agentEnabled=false,
 readDecisions=async()=>null,writeDecisions=async()=>{},
 readFinops=async()=>null,readAutocurated=async()=>null,readGovernedFallback=async()=>null,
 readBrain=async()=>{throw Error('brain_machine_reader_not_activated')},
 historyCoverage=null,
 // The history source configuration the runner started with (V1 when unset).
 historySources=null,
 // Credit and seller views stay off until a reviewed view is configured.
 creditSources=null,sellerSource=null,
 readCredit=async()=>{throw Error('credit_source_awaiting_audit')},
 readSellers=async()=>{throw Error('seller_source_awaiting_audit')}}){
 const msg=privateMessage(update);
 if(!msg)return {kind:'ignored'};
 if(typeof send!=='function'||typeof query!=='function')
  throw Error('telegram_dependencies_missing');
 if(ownerId===null){
  if(msg.text==='/start'){
   await send(msg.userId,'Hermes privado. Vincule sua conta com /vincular CODIGO obtido no console seguro da VPS.');
   return {kind:'onboarding'};
  }
  const pair=msg.text.match(/^\/vincular\s+([a-zA-Z0-9_-]{12})$/);
  if(!pair)return {kind:'unpaired'};
  // A member invite can never bind the owner.
  if(pairing?.purpose==='member'||!pairValid(pair[1],pairing,clock())){
   if(pairing&&pairing.attempts<5&&pairing.expires_at>=clock())
    await savePairing({...pairing,attempts:pairing.attempts+1});
   return {kind:'pair_denied'};
  }
  await saveOwner(msg.userId);
  await send(msg.userId,'✅ Conta privada vinculada. Envie /ajuda, /compras ou /lotoia.');
  return {kind:'paired'};
 }
 const members=Array.isArray(memberIds)?memberIds.filter(id=>
  Number.isSafeInteger(id)&&id>0&&id!==ownerId).slice(0,MAX_MEMBERS):[];
 const isOwner=msg.userId===ownerId;
 if(!isOwner&&!members.includes(msg.userId)){
  // Strangers get no reply, except a well-formed claim of a member invite.
  const join=msg.text.match(/^\/vincular\s+([a-zA-Z0-9_-]{12})$/);
  if(!join||pairing?.purpose!=='member')return {kind:'unauthorized'};
  if(members.length>=MAX_MEMBERS||!pairValid(join[1],pairing,clock())){
   if(pairing.attempts<5&&pairing.expires_at>=clock())
    await savePairing({...pairing,attempts:pairing.attempts+1});
   return {kind:'pair_denied'};
  }
  // Single use: burn the invite before granting access.
  await savePairing({...pairing,attempts:5});
  await saveMember(msg.userId);
  await send(msg.userId,'✅ Acesso liberado ao Hermes Grupo Erick, somente leitura. Envie /ajuda para ver o que posso responder.');
  return {kind:'member_added'};
 }
 if(msg.text==='/convidar'||msg.text==='/membros'||/^\/remover(?:\s|$)/.test(msg.text)){
  if(!isOwner){
   await send(msg.userId,'Somente o dono gerencia quem acessa o Hermes.');
   return {kind:'answered',intent:'access_owner_only'};
  }
  let reply;
  try{
   if(msg.text==='/convidar'){
    if(members.length>=MAX_MEMBERS){
     reply='Limite de '+MAX_MEMBERS+' pessoas além de você atingido. Use /membros e /remover ID antes de convidar outra.';
    }else{
     const code=randomCode();
     if(typeof code!=='string'||!/^[a-zA-Z0-9_-]{12}$/.test(code))throw Error('invite_code_invalid');
     await savePairing({sha256:createHash('sha256').update(code).digest('hex'),
      expires_at:clock()+INVITE_TTL_MS,attempts:0,purpose:'member'});
     reply='🔑 Convite de uso único, válido por 10 minutos:\n/vincular '+code+
      '\n\nA pessoa abre uma conversa privada com o bot e envia essa linha. Quem enviar primeiro ganha acesso de leitura. Convites, remoções e decisões continuam só com você.';
    }
   }else if(msg.text==='/membros'){
    reply='👥 Acesso ao Hermes\n• Dono: '+ownerId+'\n• Membros: '+
     (members.length?members.join(', '):'nenhum')+'\nPara remover: /remover ID';
   }else{
    const target=msg.text.match(/^\/remover\s+([0-9]{1,16})$/);
    const id=target?Number(target[1]):null;
    if(!Number.isSafeInteger(id)||!members.includes(id)){
     reply='Membro não encontrado. Use /membros para ver os IDs.';
    }else{
     await removeMember(id);
     reply='Acesso removido para '+id+'.';
    }
   }
  }catch{
   reply='Não consegui alterar o acesso agora. Nada foi mudado.';
  }
  await send(msg.userId,reply);
  return {kind:'answered',intent:'access_management'};
 }
 if(!isOwner&&ownerDecisions.isCommand(msg.text)){
  await send(msg.userId,'Somente o dono registra ou consulta decisões.');
  return {kind:'answered',intent:'access_owner_only'};
 }
 // Personal memory stays with the owner: the brain reader returns only
 // visibility='owner_only' items, and AutoMemory is curated from owner
 // decisions. Sharing with others belongs to Hermes Brain memberships
 // (tenant_shared/scoped), not to this bot.
 if(!isOwner&&(/^\/cerebro(?:\s|$)/i.test(msg.text)||msg.text==='/memorias')){
  await send(msg.userId,'Memórias do dono não são compartilhadas com membros. Pergunte sobre vendas, compras ou LotoIA.');
  return {kind:'answered',intent:'access_owner_only'};
 }
 if(msg.text==='/cerebro'){
  await send(msg.userId,'🧠 Consulte o segundo cérebro central com /cerebro TERMO. Exemplo: /cerebro conciliação. Somente fontes aprovadas e ainda válidas.');
  return {kind:'answered',intent:'brain_help',source:'local_instruction'};
 }
 const brainMatch=msg.text.match(/^\/cerebro\s+(.+)$/i);
 if(brainMatch){
  let reply;
  try{
   const rows=await readBrain(brainMatch[1]);
   reply=brainReader.render(rows);
  }catch{
   reply='Segundo cérebro central indisponível ou não autorizado. Nenhuma memória foi inferida ou substituída por cache local.';
  }
  await send(msg.userId,reply);
  return {kind:'answered',intent:'brain_live',source:'supabase_brain_rls'};
 }
 if(msg.text==='/memorias'){
  let reply;
  try{
   reply=await readAutocurated();
   if(typeof reply!=='string'||reply.length>1700||
      !/^(🧠 Memórias automáticas|🧠 Hermes AutoMemory|Memória automática indisponível)/.test(reply))
    throw Error('autocurated_response_invalid');
  }catch{reply='Memórias automáticas indisponíveis; nenhuma informação foi liberada.';}
  await send(msg.userId,reply);
  return {kind:'answered',intent:'auto_memory',source:'trusted_structured'};
 }
 if(msg.text==='/economia'){
  let answer;
  try{answer=finops.response(await readFinops(),clock());}
  catch{answer='Métricas de IA indisponíveis ou inconsistentes; não serão estimadas.';}
  await send(msg.userId,answer);
  return {kind:'answered',intent:'inference_finops',source:'local_aggregate'};
 }
 // A bounded, static financial diagnostic from approved saved sources only.
 // No LLM, no database read, no implicit execution authority.
 if(msg.text==='/alertas historicos'){
  let answer;
  try{
   const raw=await readLive({tenant_id:'grupo_erick',shape:'matrix'});
   if(raw?.denied_status==='history_budget_exhausted'){
    answer='Limite privado de consultas históricas atingido; alertas não gerados nem estimados.';
   }else{
    answer=alerts.render({
     snapshot:await readHistory(),aggregate:raw,
     decisions:isOwner?await readDecisions():null,showDecisions:isOwner,
     now:clock(),validSnapshot:safeHistorySnapshot
    });
   }
  }catch{
   answer='Alertas indisponíveis: evidências ou decisões não passaram na validação. Nenhum indicador foi presumido.';
  }
  await send(msg.userId,answer);
  return {kind:'answered',intent:'business_history_alerts',source:'approved_history_aggregate'};
 }
 if(msg.text==='/diagnostico cruzamento'){
  let answer;
  try{
   const raw=await readLive({tenant_id:'grupo_erick',shape:'matrix'});
   if(raw?.denied_status==='history_budget_exhausted')
    answer='Limite privado de consultas históricas atingido; o cruzamento não foi consultado nem estimado.';
   else answer=matrix.render({
    snapshot:await readHistory(),aggregate:raw,now:clock(),
    validSnapshot:safeHistorySnapshot
   });
  }catch{
   answer='Cruzamento mês × código indisponível: a consulta ou conciliação não passou nos controles. Nenhum indicador foi presumido.';
  }
  await send(msg.userId,answer);
  return {kind:'answered',intent:'business_diagnostic_matrix',source:'approved_history_aggregate'};
 }
 if(msg.text==='/diagnostico lojas'){
  let answer;
  try{answer=diagnostic.byStore({
   snapshot:await readHistory(),now:clock(),validSnapshot:safeHistorySnapshot
  });}
  catch{answer='Indicadores por loja indisponíveis: o snapshot original não passou na validação. Nenhuma taxa foi presumida.';}
  await send(msg.userId,answer);
  return {kind:'answered',intent:'business_diagnostic_store',source:'verified_snapshot_raw_labels'};
 }
 if(msg.text==='/diagnostico'){
  let answer;
  try{answer=diagnostic.build({
   snapshot:await readHistory(),
   decisions:isOwner?await readDecisions():null,showDecisions:isOwner,
   now:clock(),validSnapshot:safeHistorySnapshot
  });}
  catch{answer='Diagnóstico indisponível: não consegui validar o histórico e a memória financeira. Nenhum indicador foi presumido.';}
  await send(msg.userId,answer);
  return {kind:'answered',intent:'business_diagnostic',source:'verified_snapshot_and_confirmed_decisions'};
 }
 // The owner explicitly proposes then confirms a structured human decision.
 // Never promote model advice automatically, and never grant execution rights.
 if(ownerDecisions.isCommand(msg.text)){
  let reply;
  try{
   const data=ownerDecisions.handle(msg.text,await readDecisions(),clock());
   if(data.changed)await writeDecisions(data.store);
   reply=data.reply;
  }catch{
   reply='Não consegui validar ou registrar a memória de decisão. Nada foi confirmado.';
  }
  await send(msg.userId,reply);
  return {kind:'answered',intent:'owner_decision',source:'human_confirmation_only'};
 }
 // Credit (inadimplência) and seller rankings: deterministic, aggregate
 // only, owner only (credit position and employees' sales are not shared
 // with members), and refused while their audited views are not configured.
 // They run before the AI agent so "analise a inadimplência" never reaches
 // a model without credit evidence.
 const creditPlan=credit.planQuestion(msg.text,clock());
 const sellerPlan=creditPlan?null:sellers.planQuestion(msg.text,historyCoverage||undefined);
 if(creditPlan||sellerPlan){
  const intent=creditPlan?'business_credit':'business_sellers';
  if(!isOwner){
   await send(msg.userId,'Indicadores de crédito e de vendedores são visíveis somente ao dono.');
   return {kind:'answered',intent:'access_owner_only'};
  }
  const source=creditPlan?(creditPlan.template==='recovery'?creditSources?.recovery:creditSources?.position):sellerSource;
  let response;
  if(!source){
   response=(creditPlan?'Inadimplência e recuperação de crédito':'Ranking de vendedores')+
    ' ainda não liberado: a fonte aguarda a auditoria do banco das lojas e uma view revisada. Nenhum número foi estimado.';
   await send(msg.userId,response);
   return {kind:'answered',intent:intent+'_awaiting_source',source:'none'};
  }
  try{
   const data=await (creditPlan?readCredit(creditPlan):readSellers(sellerPlan));
   response=data?.denied_status==='history_budget_exhausted'?
    'Limite diário de consultas históricas atingido. Não consultei dados novos nem estimei valores.':
    creditPlan?credit.reply(data,creditPlan,{sources:creditSources}):
     sellers.reply(data,sellerPlan,{relation:sellerSource,coverage:historyCoverage||undefined});
  }catch{
   response='Não consegui validar essa consulta no banco. Não vou apresentar números presumidos.';
  }
  await send(msg.userId,response);
  return {kind:'answered',intent,source:'approved_history_aggregate'};
 }
 // Explicit matched-year cancellation rates are a deterministic read path.
 // This is not a backdoor to LLM quota: no model call, no write, one bounded
 // historical template governed by the existing history budget and owner gate.
 const cancelPlan=cancellationRatePlan(msg.text,historyCoverage);
 if(cancelPlan){
  let response,cache='miss';
  try{
   const data=await readAnalyst(cancelPlan);
   if(data?.denied_status==='history_budget_exhausted'){
    response='Limite diário de consultas históricas atingido. Não consultei dados novos nem estimei taxas.';
   }else{
    response=analyst.reply(data,cancelPlan,historyCoverage||undefined,historySources||undefined);
    if(data.cached===true){
     cache='hit';
     response+='\n\n⏱️ Consulta validada reutilizada do cache, com data da fonte acima.';
    }
    if(advisoryRequest(msg.text)){
     response+='\n\nOrientações padronizadas (hipóteses, não causas comprovadas):'+
      '\n1. Auditar uma amostra de cancelamentos por mês, loja e motivo.'+
      '\n2. Conferir lançamentos, estornos e duplicidades com os registros oficiais.'+
      '\n3. Conciliar valores com ERP e recebimentos antes de avaliar perdas e tomar decisões.'+
      '\n⚠️ A taxa de cancelamento não mede prejuízo, receita perdida ou liquidez.';
    }
   }
  }catch{
   response='A comparação histórica não pôde ser validada. Não apresentarei taxas presumidas.';
  }
  await send(msg.userId,response);
  return {kind:'answered',intent:'business_cancel_rate',cache,source:'softcom_analyst'};
 }
 // Owner-only advisory requests go to the governed LLM so it can retrieve
 // business evidence and produce recommendations with fresh verified tools.
 // Direct numeric questions and slash commands retain fixed, cheaper routes.
 const useAgent=agentEnabled&&advisoryRequest(msg.text);
 // Follow-up context ("e em fevereiro?") is per person, never shared.
 const previous=useAgent?null:await readAnalystContext(msg.userId);
 const plan=useAgent?null:analyst.planQuestion(msg.text,previous,historyCoverage||undefined);
 const intent=useAgent?'unknown':plan?'business_analyst':intentFor(msg.text,historyCoverage);
 if(intent==='help'){await send(msg.userId,HELP);return {kind:'answered',intent};}
 if(intent==='unknown'){
  if(!agentEnabled){
   await send(msg.userId,'Ainda não tenho essa operação liberada.\n\n'+HELP);
   return {kind:'unsupported',intent};
  }
  let response,modelAccounting=null,cache='miss',failureCode=null;
  try{
   // The runner only adds owner memory (decisions, AutoMemory, brain) for the owner.
   const result=await readAgent(msg.text,{audience:isOwner?'owner':'member'});
   if(typeof result?.answer!=='string'||result.answer.length>3150||
      !result.answer.startsWith('🧠 Hermes — análise orientada por evidências'))
    throw Error('agent_output_invalid');
   response=result.answer;
   if((result.llm_calls===0||result.llm_calls===1||result.llm_calls===2)&&
    ['verified_answer_cache_v1','static_verified_history_v1','governed_model_planner'].includes(result.planning_policy))
    modelAccounting={llm_calls:result.llm_calls,planning_policy:result.planning_policy};
   if(result.cache==='hit'&&result.llm_calls===0)cache='hit';
  }catch(error){
   const code=typeof error?.message==='string'?error.message:'unknown';
   if(fallback.permitted(code)){
    try{
     // The fallback is composed from AutoMemory (owner decisions): owner only.
     if(!isOwner)throw Error('fallback_owner_only');
     response=await readGovernedFallback(msg.text,code);
     if(typeof response!=='string'||response.length>1800||
      !response.startsWith('🧠 Hermes — leitura histórica disponível'))
      throw Error('fallback_response_denied');
     failureCode=code;
    }catch{
     response=code==='agent_daily_quota'?
      'O limite privado de '+agentDailyTurns+' análises com Codex por dia (UTC) foi atingido. Nenhuma nova chamada foi feita. As consultas históricas numéricas continuam sujeitas à quota própria.':
      'A análise com IA não pôde ser concluída e não foi possível validar memórias para uma leitura alternativa. Nenhuma ação foi executada.';
     failureCode=code;
    }
   }else{
    response='Esta análise não pôde ser concluída com fontes verificáveis e ferramentas autorizadas. Não executei nenhuma ação.';
    failureCode='validation_denied';
   }
  }
  await send(msg.userId,response);
  return {kind:'answered',intent:'governed_agent',source:'governed_read_only',cache,
   ...(failureCode?{failure_code:failureCode}:{}),
   ...(modelAccounting||{})};
 }
 if(intent==='business_analyst'){
  let response,cache='miss';
  try{
   const data=await readAnalyst(plan);
   if(data?.denied_status==='history_budget_exhausted'){
    response='Limite diário de análises históricas alcançado; nenhum dado novo consultado.';
   }else{
    response=analyst.reply(data,plan,historyCoverage||undefined,historySources||undefined);
    if(data.cached===true){cache='hit';response+='\n\n⏱️ Resposta reutilizada de cache validado ('+new Date(data.at).toLocaleString('pt-BR',{timeZone:'America/Recife'})+').';}
    await writeAnalystContext({tenant_id:'grupo_erick',template:plan.template,metric:plan.metric,period:plan.period,other_period:plan.other_period,store:plan.store},msg.userId);
   }
  }catch{
   response='Não consegui validar essa análise no banco. Não vou apresentar números presumidos.';
  }
  await send(msg.userId,response);
  return {kind:'answered',intent,cache,source:'softcom_analyst'};
 }
 if(intent==='historico_live'){
  const req=parseSalesCommand(msg.text);
  let response;
  try{
   const data=await readLive(req);
   response=data?.denied_status==='history_budget_exhausted'?
    'Limite privado de consultas históricas alcançado. Não executei nova leitura.':
    historicalLiveReply(data,req);
  }catch{
   response='Consulta dinâmica indisponível ou não autorizada. O histórico anterior permanece acessível em /historico.';
  }
  await send(msg.userId,response);
  return {kind:'answered',intent,source:'softcom_live'};
 }
 if(['historico','historico_lojas','historico_meses'].includes(intent)){
  let response;
  try{response=historicalReply(intent,await readHistory(),clock());}
  catch{response='Histórico ainda indisponível ou não validado. Não exibirei números não verificados.';}
  await send(msg.userId,response);
  return {kind:'answered',intent,source:'softcom_snapshot'};
 }
 let response,cacheStatus=null;
 try{
  const isDomain=intent==='compras'||intent==='lotoia';
  // The validated domain cache is tenant data bound to the owner's account;
  // authorized members reuse it instead of spending the shared quota again.
  const cached=isDomain?verifiedCache(await readCache(intent),ownerId,intent,clock()):null;
  // Work tracking must query current recorded events; old financial cache is
  // safe only as a visibly dated fallback when the shared quota runs out.
  const freshWork=/^\/pendencias(?:@\w+)?$/i.test(msg.text.trim());
  if(cached&&!freshWork&&cached.age<=CACHE_REUSE_MS){
   await send(msg.userId,cachedReply(cached));
   return {kind:'answered',intent,cache:'hit'};
  }
  const data=await query(intent,ROUTES[intent]);
  if(data?.denied_status==='request_budget_exhausted'){
   response=cached?cachedReply(cached)+
    '\n⚠️ Quota compartilhada esgotada; exibindo apenas a leitura anterior.':
    'Limite compartilhado de 12 consultas em 24h atingido. Não repetirei a consulta.';
   cacheStatus=cached?'quota_fallback':'miss';
  }else if(data?.denied_status){
   response='Consulta indisponível. Nenhum dado foi considerado confirmado.';
  }else{
   response=hermesReply(intent,data);
   if(isDomain){
    const record={owner_id:ownerId,tenant_id:'grupo_erick',intent,at:clock(),reply:response};
    if(Buffer.byteLength(JSON.stringify(record),'utf8')<=2048){
     try{await writeCache(intent,record);cacheStatus='stored';}
     catch{cacheStatus='store_failed';}
    }else cacheStatus='oversize';
   }
  }
 }catch{
  response='Não consegui validar a resposta na origem. Nenhum dado foi tratado como confirmado.';
 }
 await send(msg.userId,response);
 return {kind:'answered',intent,cache:cacheStatus};
}
module.exports={ROUTES,HELP,intentFor,advisoryRequest,privateMessage,pairValid,hermesReply,verifiedCache,cachedReply,safeHistorySnapshot,historicalReply,cancellationRateRequest,cancellationRatePlan,processUpdate};
