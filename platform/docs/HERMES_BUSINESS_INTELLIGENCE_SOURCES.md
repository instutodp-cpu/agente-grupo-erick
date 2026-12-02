# Hermes — fontes da inteligência empresarial (semana 4)

Escopo: o bot privado (Hermes, plano de execução) lendo agregados do banco das
lojas (`hermes_history`, papel `hermes_history_reader`, somente leitura).
Maestro continua sendo o plano de controle. Nada aqui altera banco, cria
tabela ou faz deploy: este documento diz **o que o Hermes já sabe consultar**,
**o que o banco precisa expor** e **o que a auditoria do Supabase já mostrou**.

## 0. Evidências da auditoria do Supabase (25/11, somente leitura)

Auditoria feita pela frente do ChatGPT no Supabase de produção, em modo
leitura. Números reais, usados para corrigir os contratos abaixo.

**Vendas — `softcom_import.cadastro_de_vendas`** (439.724 registros):

| Ano | Registros | Observação |
| --- | --- | --- |
| 2011 | 8 | todos em 12/04 |
| 2012–2018 | 0 | **lacuna**: sem dados (não é venda zero) |
| 2019 | 29.719 | de 08/07 a 31/12 (julho parcial) |
| 2020 | 59.017 | |
| 2021 | 61.964 | |
| 2022 | 64.482 | |
| 2023 | 68.279 | |
| 2024 | 65.615 | |
| 2025 | 65.156 | |
| 2026 | 25.482 | até 08/06 (junho parcial) |
| — | 2 | sem data |

Colunas confirmadas para vendedores: `vendedor`, `codigo_da_venda`,
`lojaorigem`, `data_da_venda`, `valor_pago`, `cancelado`. A estabilidade da
identidade do vendedor entre lojas e períodos **ainda não foi validada**.

**Contas a receber — `softcom_import.contas_a_receber`** (709.290 registros).
Colunas: `registro`, `lojaorigem`, `data_da_venda`, `vencimento`,
`valor_da_parcela`, `datapag`, `valor_pago`, `pago`, `excluido`, `juros`,
`multa`, `desconto`, `valordesconto`, `registropendencia`, `tipobaixa`,
`movimentacaoid`.

- 229.227 candidatos a parcelas abertas;
- 459.695 não excluídos com `pago = False` **e** `datapag` preenchido
  (`pago` sozinho não decide nada);
- 145.046 baixas após o vencimento, não excluídas;
- 17 sem vencimento; 28 com vencimento depois de 2036 (até o ano 5022);
- último pagamento registrado: 08/06/2026.

**Auditoria complementar (26/11):**

- continuidade dez/2024 → jan/2025 confirmada para CALCADOS, MAGAZINE,
  SIRINHAEM, ERICK SPORTS e SPORTS-(DESATIVADO); **VARIEDADES sem registros**
  nesses meses (por isso, sem leitura por loja, a cobertura do grupo não vale
  para a loja: ver §1);
- `vendedor` é numérico em todos os 439.724 registros: 148 códigos, **100 em
  mais de uma loja**; identidade separada por loja até a conciliação com o
  cadastro oficial;
- entre os 229.227 candidatos a parcela aberta: 14 sem vencimento, 1 com
  valor original inválido, 10 com juros positivos, 10 com multa positiva, 13
  com `registropendencia` preenchido, nenhum vencimento depois de 2036;
- `tipobaixa = 0` nos 709.290 registros: não identifica renegociação sozinho;
- das 145.046 baixas não excluídas após o vencimento, 145.043 têm valor pago
  positivo;
- as seis lojas têm pagamentos até 08/06/2026: referência histórica
  candidata, **não** prova de carteira atual;
- `public.vw_inadimplencia_por_faixa` depende de `public.vw_contas_a_receber`.

**Segurança:** `GRANT SELECT` para `anon` e `authenticated` nas views antigas
`public.vw_contas_a_receber`, `public.vw_faturamento_mensal`,
`public.vw_inadimplencia_por_faixa` e `public.vw_itens_vendidos`. A frente do
ChatGPT investiga dependências e exposição pela API antes de qualquer
revogação. **O Hermes não as usa nem aceita como fonte** (teste
automatizado): só `hermes_history.<nome>`, pelo papel restrito.

## 1. Períodos: a cobertura vem da fonte, com lacunas e meses parciais

MIN/MAX não basta (de 2011 a 2019 há uma lacuna de oito anos). O Hermes lê,
no loop principal do bot, uma vez por dia (nova tentativa em 6 h se falhar),
fora da cota de perguntas, **cada loja e mês com dados**:

```sql
SELECT 'commercial' AS scope, raw_store, month, MAX(last_day) AS last_day
FROM hermes_history.monthly_commercial_2025_2026_v1 WHERE month IS NOT NULL GROUP BY raw_store, month
UNION ALL
SELECT 'products', NULL, month, NULL FROM hermes_history.monthly_product_activity_v1 WHERE month IS NOT NULL GROUP BY month
ORDER BY 1, 3, 2 LIMIT 5000
```

Isso vira **trechos contínuos** (ex.: `abril/2011` e `julho/2019 a
junho/2026`), para o grupo e para cada loja, guardados em
`history-coverage.json` com a hora da leitura e a identidade das fontes e de
seus cortes (`CUT_STARTS`). Trocar V1/V2 ou voltar à V1 invalida o cache de
outra configuração e força nova leitura; snapshots antigos sem identidade
também são descartados. Se a leitura falhar, só vale a cobertura da mesma configuração,
guardada por até 7 dias; depois, a cobertura **verificada antes da semana 4**
(vendas 2025-01 a 2026-06, até 08/06/2026; produtos 2026). Período fora dela é
recusado sem consulta.

Regras de completude (só com evidência):

| Mês | Completo? |
| --- | --- |
| dentro de um trecho (há dados antes e depois) | sim |
| primeiro mês de um trecho | **não** (ex.: 04/2011, 07/2019, loja que abriu no meio do mês), salvo se a view começa por corte de dados contínuos (`CUT_STARTS`: 2025-01 da view atual, pois 2024 existe na tabela) |
| último mês de um trecho | só se o último dia com venda for o fim do mês (06/2026 até 08/06 não é) |
| mês numa lacuna | sem dados: **recusado, nunca zero** |

- **Loja**: pergunta com loja usa a cobertura da própria loja (uma loja
  aberta em 2021 não responde por 2020, mesmo que o grupo tenha 2020). No
  ranking de lojas, loja com cobertura parcial no período é marcada: total
  menor não significa venda menor.
- **Ano contra ano**: só os meses **completos nos dois anos**, mesmo que pule
  meses (ex.: MAGAZINE 2022 × 2023 = janeiro a fevereiro e maio a dezembro),
  passados como lista (`RIGHT(month,2) = ANY($4::text[])`) e ditos na resposta.
  2019 × 2020 compara agosto a dezembro. Sem mês comum completo: recusado.
- **Mês contra mês**: os dois precisam estar completos.
- **Período parcial ou com lacunas** sempre avisa: "2019: dados só de julho a
  dezembro; meses sem dados não significam venda zero", "julho parcial".

**Sem leitura por loja** (cobertura verificada de base), os meses do grupo só
**localizam** o período de uma loja: nenhum mês dela conta como comparável, a
resposta diz que a cobertura própria da loja não foi verificada e não há
comparação por loja. "Comparável" quer dizer dados contínuos, não exportação
completa: só a reconciliação com totais oficiais prova completude.

**Para liberar o histórico desde 2011:** a view comercial precisa cobrir
esses anos com as mesmas colunas (`month`, `raw_store`, `registered`,
`cancelled`, `noncancelled`, `valor_pago_noncancelled_sum`, `last_day`) e
**não** inventar linhas para meses sem vendas. Se for uma view nova, troca-se
`SOURCE` (e `CUT_STARTS`, se ela começar por corte) em
`hermes-analyst-templates.js` num PR revisado.

## 2. Ticket médio (já disponível)

`ticket médio = valor_pago importado ÷ registros não cancelados` nos templates
existentes (período, comparação, ranking de lojas), com as limitações na
resposta (não é faturamento líquido; é por registro de venda, não por cliente
nem item). Sem registro não cancelado: "indefinido".

## 3. Inadimplência e vendedores (prontos, desligados)

Consultas determinísticas, só agregados, **somente para o dono**, respondidas
antes do agente com IA. Ficam desligadas até as views existirem e serem
configuradas; até lá o bot responde que a fonte aguarda a auditoria, sem
consulta e sem número.

| Pergunta | Template | View (contrato) | Variável |
| --- | --- | --- | --- |
| "qual a inadimplência?", "carteira vencida da loja X", "faixas de atraso" | `portfolio` | posição da carteira | `HERMES_HISTORY_RECEIVABLES_POSITION_VIEW` |
| "concentração da inadimplência por loja" | `stores` | posição da carteira | idem |
| "recuperação de crédito em maio de 2026" | `recovery` | recuperação | `HERMES_HISTORY_RECEIVABLES_RECOVERY_VIEW` |
| "melhores vendedores de maio de 2026", "por ticket médio" | `sellers` | vendas por vendedor | `HERMES_HISTORY_SELLER_ENABLED=true` + `HERMES_HISTORY_SELLER_VIEW` |

O valor da variável precisa ser `hermes_history.<nome>`; outro formato
(inclusive `public.vw_*` e `softcom_import.*`) impede o bot de iniciar. As
leituras usam a mesma cota diária de histórico.

### Contrato das views (o que o Hermes lê)

**Posição da carteira** — grão `as_of_day × raw_store × aging_bucket`:

| Coluna | Tipo | Significado |
| --- | --- | --- |
| `as_of_day` | text `AAAA-MM-DD` | dia da posição, **definido pela view a partir dos dados** (nunca `CURRENT_DATE`: a base é histórica, último pagamento em 08/06/2026); o Hermes usa só a mais recente |
| `raw_store` | text | mesmos códigos de loja da view comercial |
| `aging_bucket` | text | `a_vencer`, `1_30`, `31_60`, `61_90`, `91_180`, `181_360`, `360_mais` |
| `installments` | bigint | parcelas em aberto na data da posição |
| `open_amount` | numeric(18,2) | saldo em aberto na data da posição (R$) |

A resposta diz "saldo na data da posição (histórico da fonte, não saldo
atual)" e "atraso não é perda contábil".

**Recuperação** — grão `month × raw_store`, **uma linha para todo mês e loja
com qualquer recebimento registrado**, mesmo com recuperação 0:

| Coluna | Tipo | Significado |
| --- | --- | --- |
| `month` | text `AAAA-MM` | mês do recebimento |
| `raw_store` | text | loja |
| `recovered_installments` | bigint | parcelas **já vencidas** recebidas no mês (pode ser 0) |
| `recovered_amount` | numeric(18,2) | valor recebido dessas parcelas (pode ser 0) |
| `last_day` | text ou NULL | último dia com recuperação no mês |
| `receipts_last_day` | text `AAAA-MM-DD` | último dia com **qualquer** recebimento no mês: a cobertura de recebimentos |

A cobertura de recebimentos é **independente** da de vendas. Sem linha no
período = "sem cobertura de recebimentos: isso não significa recuperação
zero" (nenhum valor mostrado). Linha com 0 = recuperação zero de verdade. Ano
com recebimentos só em alguns meses: a resposta lista os meses. Mês parcial
só quando os próprios recebimentos terminam no meio dele.

**Vendas por vendedor** — grão `month × raw_store × seller_code`: `month`,
`raw_store`, `seller_code` (identificador estável **dentro da loja**,
derivado de `cadastro_de_vendas.vendedor`), `seller_label` (nome de exibição),
`registered`, `cancelled`, `noncancelled` (bigint),
`valor_pago_noncancelled_sum` (numeric(18,2)), `last_day`. Enquanto a
identidade entre lojas não for validada, o ranking é **por loja**: a mesma
pessoa em duas lojas aparece duas vezes, nunca somada. Até 10 nomes, só ao
dono; por ticket, só quem tem ao menos 10 vendas não canceladas.

Nenhuma coluna de cliente, documento, contato ou parcela individual.

## 4. O que a auditoria ainda precisa entregar

1. **Histórico desde 2011:** view comercial cobrindo 2011-04 e 2019-07 em
   diante, sem linhas para meses vazios; dizer se 2011-04 deve aparecer (8
   registros num dia) e o que fazer com os 2 registros sem data.
2. **Inadimplência:** a regra validada de "parcela aberta" (não usar `pago`
   sozinho: há 459.695 com `pago = False` e `datapag` preenchido),
   `excluido`, renegociação (`registropendencia`, `tipobaixa`), juros, multa e
   desconto no saldo; o tratamento dos 17 sem vencimento e dos 28 com
   vencimento depois de 2036; a regra do dia da posição.
3. **Recuperação:** como reconhecer pagamento de parcela já vencida
   (`datapag` > `vencimento`?), e a cobertura mensal de recebimentos por loja.
4. **Vendedores:** código numérico confirmado (148 códigos, 100 em mais de uma
   loja); falta a conciliação com o cadastro oficial antes de juntar lojas.
5. **Permissões:** `GRANT SELECT` das views novas só para
   `hermes_history_reader`; decisão sobre as `public.vw_*` expostas.
6. **Evidência:** `pg_get_viewdef` de cada view criada, versionada em
   `platform/migrations/` no mesmo PR que liga a variável.

## 5. Linx pelo adaptador Seta

Arquivo e API futura usam o mesmo plano incremental e o mesmo manifesto
(`docs/HERMES_ACCOUNTING_SETA_READ.md`, C3.1 e C3.2). A API está pronta e
desligada até a descoberta oficial (endpoint, autenticação, recibo) e o
mapeamento revisado do layout.

## 6. Implantação (frente de infraestrutura)

1. Imagem do bot a partir do commit mergeado; no gate de importação do deploy,
   incluir `require("/app/src/runtime/hermes-history-coverage")`,
   `require("/app/src/runtime/hermes-receivables-templates")` e
   `require("/app/src/runtime/hermes-seller-templates")`.
2. Nenhuma variável nova é obrigatória: sem elas, a cobertura é lida da view
   atual (igual à verificada) e inadimplência/vendedores ficam desligados.
3. Depois das views criadas e versionadas: acrescentar ao `docker run` as
   variáveis da seção 3 com os nomes confirmados, reiniciar e validar com uma
   pergunta de cada tipo. Rollback: remover `HERMES_HISTORY_COMMERCIAL_VIEW`,
   `HERMES_HISTORY_COMMERCIAL_CUT_START`, `HERMES_HISTORY_SELLER_ENABLED` e
   `HERMES_HISTORY_SELLER_VIEW`, reiniciar o Hermes e só depois remover as views novas.
4. O `audit.jsonl` registra `history_coverage` (primeiro e último mês e número
   de trechos, nunca valores) uma vez por dia.

## 7. Critérios de aceite

- [ ] Com a view cobrindo 2011+, "quanto vendemos em março de 2015?" é
      recusado sem consulta (lacuna), e "quanto vendemos em 2019?" responde
      avisando "dados só de julho a dezembro" e "julho parcial".
- [ ] "compare as vendas de 2019 e 2020" compara agosto a dezembro e diz isso.
- [ ] "qual o ticket médio em março de 2026?" mostra o ticket e suas limitações.
- [ ] Sem as variáveis, "qual a inadimplência?" responde que a fonte aguarda a
      auditoria; um membro recebe "visíveis somente ao dono".
- [ ] Com as views, recuperação num mês sem recebimentos diz "sem cobertura",
      nunca R$ 0,00; a carteira mostra a data da posição e "não saldo atual".


## 8. PR de views agregadas V2 (revisável, sem aplicação automática)

Esta frente adiciona migrations versionadas, sem substituir a fonte antiga:

- `hermes_history.monthly_commercial_v2`: agregação mensal por código original de loja, com as seis lojas allowlisted, datas reais válidas, `registered`, `cancelled`, `noncancelled`, soma de `valor_pago` somente nos registros não cancelados e `last_day`.
- `hermes_history.monthly_seller_activity_v1`: agregação mensal por loja e código numérico de vendedor. O label é literalmente `Código <código>`; nenhuma identidade ou nome é inventado e códigos não são unidos entre lojas.
- A view comercial V1 permanece intacta para rollback. A troca para V2 é allowlisted por `HERMES_HISTORY_COMMERCIAL_VIEW`; o cut start de V2 é nulo (o primeiro trecho histórico é tratado como parcial), e qualquer override incompatível falha fechado.
- O ranking de vendedores exige simultaneamente `HERMES_HISTORY_SELLER_ENABLED=true` e `HERMES_HISTORY_SELLER_VIEW=hermes_history.monthly_seller_activity_v1`. Sem ambos, a feature permanece desligada.
- As migrations concedem somente `SELECT` ao papel `hermes_history_reader`, revogam acesso das roles `anon`/ `authenticated` e não concedem acesso às tabelas brutas. O papel existente não tem seus atributos alterados; a migration falha fechado se ele tiver atributos inesperados.
- `cancelado` só é cancelado para `true`, `1`, `sim` ou `s`; valores nulos, vazios e desconhecidos contam como não cancelados. Datas impossíveis, anteriores a 2000 ou futuras não entram na view. Registros com `valor_pago` inválido permanecem nas contagens e não entram na soma.
- O rollback é manual, versionado e limitado às views novas.
- **Aplicação em produção:** só pelo procedimento
  `HERMES_BI_V2_PRODUCTION_APPLICATION.md`, com as flags V2 e de vendedores
  desligadas até uma aprovação específica. As views novas usam
  `security_barrier`, como a V1, revogam também o `service_role` e conferem a
  própria ACL antes do `COMMIT`.

A validação desta PR aplicou as migrations no PostgreSQL descartável do CI e em uma branch Supabase isolada, somente com dados sintéticos e papel de migração não superusuário. A branch de validação foi removida após os testes. As verificações no projeto produtivo foram somente leitura; nenhuma migration, alteração de dados, VPS, Linx, crediário ou view pública foi aplicada nesta frente. Evidências e limitações estão na descrição da PR #588.

O cache de cobertura usa um envelope versionado com a configuração allowlisted das fontes e seus cortes. Os testes cobrem ativação V1 → V2, rollback V2 → V1, reinício com a mesma fonte, falha de atualização, leitura desligada e descarte de caches antigos/incompatíveis. Na ausência de uma leitura compatível, permanece somente a cobertura conservadora de base; o histórico ampliado não é liberado pelo cache de outra fonte.

### Agregados persistentes (migrations 057–059)

Com 055/056 aplicadas em produção (02/12/2026), o benchmark real reprovou o
desempenho: B1–B9 entre 3,9 e 8,4 s, com spill para disco.

- **057 (altera a tabela de origem; exige aprovação humana):** um gatilho por
  instrução registra, na mesma transação, cada transação que escreve em
  `softcom_import.cadastro_de_vendas`.
- **058:** mantém 055/056 exatamente como aplicadas, renomeadas para `*_live`.
  O contrato do Hermes (mesmos nomes, colunas e grants do leitor) responde com
  um retrato persistido enquanto o MVCC prova que nenhuma escrita confirmada
  ficou de fora, e com as views ao vivo caso contrário. Sem estatísticas e sem
  espera.
- **059 (opcional):** um papel dedicado só para a atualização automática.
- Nenhuma mudança no runtime.

Documentos:

- desenho, diagnóstico, alternativas e a correção do P0:
  `HERMES_BI_PERSISTENT_AGGREGATES.md`;
- aplicação em produção, benchmark real, automação e rollback:
  `HERMES_BI_AGGREGATES_PRODUCTION_APPLICATION.md`.

Depois de cada importação da fonte, o dono roda
`SELECT * FROM hermes_history.refresh_history_aggregates();`, ou a automação
aprovada roda `refresh_history_aggregates_if_stale()`.

### Memória e automemória presas à configuração vigente

O runner lê as flags de fonte **uma vez**, no ponto de entrada
(`historySourcesFromEnv`), e entrega a mesma configuração validada
(`checkSources`) a respostas, caches, cobertura e memórias. Nenhum módulo do
runtime lê `process.env`; sem configuração explícita vale a V1.

- **Metadados estruturados.** Cada evidência guarda modelo, métrica, período,
  período comparado, loja, fonte e, numa comparação entre anos, os meses
  comparados. A automemória consolida esses mesmos metadados (`aggregate`) ao
  lado do texto.
- **Validação em todo consumidor.** Uma memória só é oferecida se a cobertura
  e as fontes vigentes a aceitam exatamente como aceitariam a mesma pergunta
  agora. Isso inclui a fonte (V1 ou V2), os períodos (os da loja, quando a
  pergunta é por loja) e os mesmos meses comparados. Vale para:
  - o contexto do agente;
  - o comando `/memorias` (render);
  - o fallback do Codex;
  - a preparação da publicação no Brain.

  O agente também recusa memória de outra fonte.
- **Rollback V2 → V1 no mesmo dia, falha de curadoria ou reinício:** a
  automemória já consolidada continua no disco, mas os itens da V2 deixam de
  ser oferecidos na hora; voltam se a V2 for religada e somem na próxima
  curadoria.
- **Legado:** memória sem metadados (gravada antes desta mudança) continua
  legível, sem derrubar a leitura, mas nunca é oferecida (falha fechada).
  Decisões confirmadas pelo dono continuam valendo. Item malformado ou de fonte
  não autorizada continua derrubando a leitura; na publicação, uma
  proveniência adulterada bloqueia a publicação inteira.
- **Curadoria diária e cursor do dia (`auto-memory-day.json`):** a leitura do
  cursor fica dentro do mesmo tratamento de falha da curadoria. Cursor ilegível
  ou curadoria com falha:
  - mantém a memória anterior (revalidada a cada leitura);
  - grava `status: failed` no cursor;
  - registra `auto_memory_daily` com o código uma vez;
  - tenta de novo no dia seguinte;
  - **não interrompe o loop do Telegram**.
- Comparações entre anos guardam os meses realmente comparados (ex.: "agosto
  a dezembro de cada ano"), nunca uma janela fixa.
