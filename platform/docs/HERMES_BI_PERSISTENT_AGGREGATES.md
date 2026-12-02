# Hermes — agregados persistentes da V2 comercial e de vendedores (057–059)

Status: migrations 057, 058 e 059 para revisão. Nada é aplicado automaticamente.

- A aplicação em produção segue `HERMES_BI_AGGREGATES_PRODUCTION_APPLICATION.md`.
- **A 057 altera a tabela de origem** (um gatilho) e exige aprovação humana
  antes de ser aplicada (critério C0 do procedimento).
- As flags V2 e de vendedores continuam desligadas até uma aprovação específica.

## 1. Ponto de partida (produção, 02/12/2026)

Migrations 055 e 056 aplicadas, com sha256 conferido. Segurança, ACL,
isolamento, preservação da V1 e reconciliação aprovados:

- 439.722 registros elegíveis em 85 meses;
- 400 agregados comerciais e 3.742 de vendedores (148 códigos);
- zero divergência V1 × V2 e zero entre vendedores e comercial;
- checksum da V1 `fa990013048e6881a524f8c161bcc84b`;
- assinatura comercial e soma dos vendedores `7e199fc5fbf3c1ad18fd2ea3cb7b16a4`.

O benchmark com as consultas exatas do Hermes reprovou A11 e A12. Tempos em ms,
três execuções:

| Consulta | Tempos | Blocos temporários (read/written) |
| --- | --- | --- |
| B1 cobertura | 5.626 / 4.639 / 8.420 | 3.132 / 3.132 |
| B2–B6 comercial | 3.872 a 4.302 | 8.086 / 8.102 |
| B7–B9 vendedores | 4.749 a 7.255 | 9.802 / 9.820 |

Nenhuma consulta ficou abaixo de 2.500 ms. O Hermes corta em 5 s, então parte
das perguntas falharia.

## 2. Diagnóstico

Reprodução num PostgreSQL 16 descartável, com uma massa no formato da produção
e o plano das consultas lido com `EXPLAIN (ANALYZE, BUFFERS)`:

- 439.724 linhas, 85 meses e 400 agregados;
- heap de 360 MB, `work_mem` de 2184 kB, `jit` desligado e dois núcleos.

**A massa é fiel.** Os blocos temporários ficaram a cerca de 90% dos de
produção: 2.348, 7.338 e 9.023 contra 3.132, 8.086 e 9.802. Os tempos de
produção ficaram cerca de 3,3× os do ensaio.

As três causas, todas no corpo das views de 055/056:

1. **Materialização intermediária.** O CTE `raw AS MATERIALIZED` copia as 440
   mil linhas da tabela bruta para um tuplestore. Com 2 MB de `work_mem`, ele
   vai para o disco: cerca de 2.350 blocos gravados.
2. **Processamento repetido.** O tuplestore é lido duas vezes, e **cada
   pergunta do Hermes recalcula a view inteira** sobre a tabela de 365 MB.
3. **Spill para disco.** O agrupamento final ordena as 440 mil linhas em disco
   (`external merge`): mais 5.000 blocos temporários.

## 3. Alternativas comparadas

Medidas no mesmo ensaio, com as consultas B1–B9 do procedimento. A coluna
"produção" estima ×3,3, a razão observada.

| Alternativa | B2–B6 | B7–B9 | Produção (estimada) | Observação |
| --- | --- | --- | --- | --- |
| A. 055/056 como estão | 1,08–1,45 s | 1,34–1,87 s | 3,9–8,4 s (medido) | é o problema |
| B. Views otimizadas no estilo da 057 original da PR #589 | 0,86–1,43 s | 1,21–1,70 s | 3–5 s | ganho de 15–30%. O `HAVING` das lojas vira filtro da tabela bruta, a estimativa cai para 13 mil linhas e o plano usa ordenação com spill |
| C. View com pré-agregação por dia, loja e cancelamento | 0,37–0,51 s | — | 1,2–1,7 s | só serve à comercial |
| D. Tabela intermediária tipada | 65–100 ms | 230–340 ms | 0,2–1,1 s | 33 MB a mais. Precisa da mesma atualização e guarda de E, e é muito mais lenta |
| **E. Agregados finais persistidos com guarda de atualidade (escolhida)** | **0,9–1,7 ms** | **3,6–4,5 ms** | **< 25 ms** | sem blocos temporários. Atualização de cerca de 3 s no ensaio, uma vez por importação |
| F. Atualização incremental | — | — | — | Recalcular só os meses tocados exige saber quais foram, por gatilho por linha ou por comparação. A comparação custa uma varredura completa, o mesmo que a atualização completa, e a fonte está parada desde 08/06/2026. Rejeitada; o gatilho da 057 é por instrução e não recalcula nada |
| G. `MATERIALIZED VIEW` no lugar das tabelas | igual a E | igual a E | — | `REFRESH` bloqueia os leitores (ou faz uma diferença lenta com `CONCURRENTLY`). São duas instruções, portanto duas leituras da fonte. Não registra na mesma transação o snapshot de que partiu |

O B1 do ensaio caiu de 0,68–0,78 s para 33–36 ms. O que sobra é a view de
produtos da V1, fora do escopo: o procedimento mede o B1p à parte e traz a
investigação dele.

## 4. O P0 da auditoria e a correção

**O P0.** A primeira versão desta PR (`f174dab`) decidia a atualidade pelos
contadores de estatística: `pg_stat_get_tuples_*`, `relfilenode` e
`track_counts`. Estatísticas são assíncronas: uma escrita confirmada fica
visível na tabela antes de os contadores dela serem publicados. A publicação
acontece quando a sessão que escreveu fica ociosa, e pode levar até 60 s.
Além disso, a atualização gravava contadores lidos de novo depois da
comparação.

**Reproduzido** em PostgreSQL 16 e 17.6. O escritor confirma uma venda e
continua ocupado. Meio segundo depois:

- a tabela bruta tem 2 linhas;
- a guarda dizia `fresh = true`;
- o contrato respondia **1** (retrato desatualizado), enquanto a view ao vivo dizia 2.

**A correção: atualidade por MVCC, não por estatística.**

| Avaliação pedida | Decisão |
| --- | --- |
| 1. Gatilho por instrução que registra a versão da fonte | **Adotado (057).** `AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ... FOR EACH STATEMENT`, `ENABLE ALWAYS`. Grava, **na mesma transação da escrita**, o id da transação em `hermes_history.source_change_log`: uma linha por transação, `ON CONFLICT DO NOTHING`. Não recalcula agregados nem lê linhas |
| 2. Controle de versão pelo processo de importação | **Rejeitado como única garantia.** Qualquer outro caminho contornaria o controle: SQL Editor, outro script, `COPY` manual ou o painel do Supabase. Só um gatilho na tabela vê todos. O registro de cada importação (arquivo, totais) pode complementar a auditoria no futuro |
| 3. Consistência MVCC entre versão, agregados e metadados | A atualização lê a fonte, os dois agregados, a data futura mais próxima, o catálogo e `pg_current_snapshot()` em **uma única instrução**, com o mesmo snapshot. Tudo o que ela grava vem dessa instrução, sem segunda leitura. Retratos, controle e auditoria são confirmados juntos |
| 4. Concorrência entre importação, atualização e consultas | Ver abaixo. Escritores não esperam uns pelos outros (chaves diferentes). Leitores nunca esperam a atualização. Atualizações são serializadas (`LOCK ... EXCLUSIVE`, ou `NOWAIT` na automática) |
| 5. Substituição ou recriação da tabela de origem | `DROP TABLE` é barrado pelas views que dependem da tabela. Com `CASCADE`, o contrato some e o Hermes falha fechado. Renomear ou reescrever a tabela, ou mexer no gatilho, desliga o retrato, e a atualização recusa se o nome não aponta para a tabela do gatilho e das views |
| 6. Privilégios mínimos, RLS e funções | O leitor não ganha nada. Registro, retratos, controle e auditoria só do dono, com RLS ligada e sem política. As funções `SECURITY DEFINER` (registro e atualização automática) têm `search_path` fixo, não recebem argumentos e não têm `EXECUTE` para ninguém, salvo o papel da 059 na automática |

**Como a guarda decide (`history_aggregate_freshness`).** Com o snapshot do
próprio leitor, o retrato vale só se tudo isto for verdade:

1. **Nenhum registro de escrita confirmado fora do snapshot da atualização:**
   `pg_visible_in_snapshot(xid, snapshot) = false` para nenhum registro
   visível. Uma escrita confirmada e o registro dela são visíveis juntos, sem
   espera. Uma escrita desfeita não deixa registro.
2. **Catálogo idêntico ao que a atualização viu.** Pelo `xmin` das linhas de
   catálogo:
   - o gatilho está `ALWAYS`;
   - a função dele e o registro de escritas são os mesmos;
   - a tabela de origem é a mesma, o que pega `TRUNCATE`, `VACUUM FULL`,
     `ALTER`, troca de nome e reescrita sem DML;
   - as duas views `*_live` são as mesmas.

   Desativar o gatilho, escrever e reativar também muda o `xmin`.
3. **Calendário.** `last_included_day <= hoje < next_change_key`, a única
   dependência de tempo de 055/056.

Qualquer linha ausente vira `false`, e a resposta passa a ser ao vivo. As
estatísticas ficam só como telemetria do procedimento, nunca como prova.

**Concorrência, caso a caso** (todos provados no CI, sem espera):

| Situação | Resultado |
| --- | --- |
| Escrita confirmada, consulta logo depois, com o escritor ainda ocupado | Ao vivo na hora: o registro foi confirmado com a escrita |
| Escrita em andamento durante a atualização | Excluída do retrato e invisível ao leitor. Ao ser confirmada, o retrato cai na hora |
| Escrita confirmada depois da leitura final e antes do `COMMIT` da atualização | O id não está no snapshot gravado: o retrato já nasce desatualizado e o leitor recebe ao vivo |
| Duas importações concorrentes | Não se bloqueiam. Cada confirmação derruba o retrato |
| Importação desfeita, inclusive `TRUNCATE` ou só um savepoint | Nenhum registro; o retrato continua valendo |
| Duas atualizações | Serializadas. A automática responde `busy` |
| Reinício, reset ou cache de estatísticas | Irrelevante |

**Limites conhecidos:**

- **Desativar o gatilho, escrever e reativar** (dono ou superusuário): é
  detectado, porque o `xmin` do gatilho muda.
- **`session_replication_role = replica`:** não desliga o gatilho, que é
  `ALWAYS`.
- **Apagar linhas do registro à mão** (dono de `hermes_history`): não é
  detectado. É adulteração administrativa, fora do modelo de ameaça, como
  editar diretamente as próprias tabelas de controle. Truncar o registro é
  detectado.

## 5. Desenho (057–059)

**057 — registro transacional (altera a tabela de origem).**

- `source_change_log(xid xid8 PRIMARY KEY, changed_at)`, com RLS.
- `record_source_change()`: `SECURITY DEFINER`, `search_path` fixo, sem
  `EXECUTE` para ninguém. O gatilho não precisa desse privilégio, e quem
  escreve não precisa de privilégio em `hermes_history`.
- O gatilho por instrução, `ALWAYS`.
- Se o registro falhar, a escrita falha junto: consistência acima da
  disponibilidade da importação.

**058 — agregados persistentes.** 055 e 056 não mudam: as views aplicadas são
renomeadas para `*_live`, com mesmo OID, definição e opções, e viram a **única**
fonte dos retratos.

| Objeto | Papel |
| --- | --- |
| `*_snapshot` | As linhas exatas das views ao vivo; `NOT NULL`, chave primária, RLS |
| `history_aggregate_refresh` | O snapshot MVCC da leitura, as versões de catálogo, os limites de calendário e as assinaturas |
| `history_aggregate_refresh_runs` | Auditoria de cada atualização bem-sucedida e de cada falha automática |
| `history_aggregate_freshness` | A guarda |
| `history_aggregate_status` | Para operação e monitoramento: `fresh`, `pending_writes`, `stale_since`, `last_source_write_at`, últimos `runs` e falhas seguidas |
| `monthly_commercial_v2`, `monthly_seller_activity_v1` | **O contrato do Hermes, mesmos nomes e colunas.** `UNION ALL` de dois ramos com o mesmo `fresh`, calculado uma vez por consulta. O ramo descartado nem é executado (`never executed` no plano) |
| `refresh_history_aggregates()` | Atualização manual, só do dono. Exige `READ COMMITTED`, serializa, faz uma instrução só, poda o registro e audita |
| `refresh_history_aggregates_if_stale()` | Atualização automática (seção 6) |

**059 — papel dedicado (opcional).** `hermes_history_refresher`: `NOLOGIN`,
`NOINHERIT`, só `USAGE` no schema e `EXECUTE` na atualização automática. Não
lê dado nenhum, não roda a atualização manual e não tem senha.

**O Hermes não muda:**

- mesmos nomes de fonte, colunas, tipos e SQL dos templates;
- mesmo `statement_timeout` de 5 s;
- mesmas flags.

O leitor continua só com `SELECT` nas duas views do contrato, e o Hermes não
ganha acesso administrativo nenhum. Nada muda no plano de controle (Maestro).

**Fica intacto:** V1 comercial, produtos, crediário e Linx.

## 6. Atualização automática (desenho)

`refresh_history_aggregates_if_stale()` devolve `status` e `detail`:

| Requisito | Como |
| --- | --- |
| Identidade dedicada, privilégio mínimo | 059 (`hermes_history_refresher`). A função é `SECURITY DEFINER`, então o papel precisa só de `EXECUTE` nela |
| Idempotência | `fresh` quando o retrato está atual, sem escrever nada |
| Concorrência | `LOCK ... NOWAIT`: `busy` se outra atualização roda |
| Auditoria | `history_aggregate_refresh_runs`: origem, papel de sessão, início e fim, linhas, assinaturas, erro (código e mensagem, sem dados) |
| Última importação e atualização | `history_aggregate_status`: `last_source_write_at`, `pending_writes`, `stale_since`, `refreshed_at`, `last_run_*` |
| Falha | A tentativa é desfeita e o retrato anterior fica. Como está desatualizado, o leitor recebe ao vivo, exato. Devolve `failed` com o código |
| Nova tentativa controlada | `backoff` de 5, 10, 20, 40 e 60 min. Depois de 5 falhas seguidas, `halted` até uma atualização manual bem-sucedida |
| Monitoramento | Alertar se `fresh = false` com `stale_since` há mais de 2 h, se `last_run_status = failed`, se `consecutive_failures >= 3` ou se vier `halted` |
| Segredos | Nenhum no código nem nas migrations |

O agendamento exige aprovação própria. As duas opções estão no procedimento
(G8): `pg_cron` com o papel dedicado, ou o fim do script de importação na VPS,
com um login dedicado cuja senha fica no cofre de segredos.

## 7. Provas

- **CI** (`platform/scripts/hermes-business-intelligence-postgres.integration.js`).
  Passou inteira em PostgreSQL 16 (o do CI) e 17.6 (a versão de produção),
  inclusive com reinício real do banco quando
  `HERMES_POSTGRES_RESTART_COMMAND` está definido.

  O ambiente:

  - papel de migração sem superusuário;
  - privilégios padrão de pior caso em tabelas, sequências e funções;
  - um papel de importação sem privilégio em `hermes_history`.

  Cada caso é conferido logo depois do evento, **sem espera e sem
  estatísticas**: atualidade, ramo usado (lido do plano do leitor) e igualdade
  exata com as views ao vivo. Os casos:

  - **Escritas:**
    - insert, update, delete e `COPY`;
    - escrita confirmada com o escritor ainda ocupado (o P0);
    - `TRUNCATE` com recarga;
    - modo `replica`.
  - **Escritas desfeitas:** importação, savepoint e `TRUNCATE`.
  - **Concorrência:**
    - escrita em andamento durante a atualização;
    - escrita entre a leitura final e o `COMMIT` da atualização;
    - importações concorrentes, que não se bloqueiam.
  - **Estatísticas:** reset, cache e reinício.
  - **Mudanças sem DML:**
    - gatilho desativado, removido e recriado;
    - função trocada;
    - `VACUUM FULL`;
    - registro truncado;
    - view ao vivo redefinida;
    - tabela renomeada.
  - **Calendário:** data futura e retrato à frente do dia de quem lê.
  - **Atualização automática:**
    - sem efeito quando atual;
    - `busy`;
    - falha registrada com o retrato mantido;
    - `backoff`, nova tentativa e `halted`;
    - papel dedicado limitado a isso.
  - **Aplicação:**
    - recusas por papel inesperado, leitor inseguro ou papel sem posse;
    - rollback exato 058 → 057, duas vezes, nas fixtures e no histórico largo.
  - **Desempenho:** consultas do Hermes com o retrato entre 1 e 7 ms, e a guarda entre 1 e 2 ms.
- **Teste estático** (`test/hermes-business-intelligence-sources.test.js`):
  - 055 e 056 com o sha256 aplicado em produção;
  - 057 só com o gatilho na tabela de origem e sem estatísticas;
  - 058 sem estatísticas, com um único `pg_current_snapshot()` e metadados que nunca são relidos;
  - 059 só com `EXECUTE` na atualização automática;
  - grants, verificação antes do `COMMIT`, rollbacks restritos e na ordem;
  - apêndice do procedimento sem divergência.
- **Ensaio do procedimento**, na massa no formato da produção: G0–G9 na ordem,
  sem nenhum erro (números no procedimento, seção 12).
- **Prova negativa do P0** em PostgreSQL 16 e 17.6: `f174dab` respondia com o
  retrato desatualizado, e esta versão responde ao vivo, exato.

## 8. Histórico

1. **057 original da PR #589.** Otimizava só a view de vendedores. Uma amostra
   em produção mediu 4,94 s contra mais de 5 s, e o ganho foi de 15–30%
   (alternativa B).
2. **`f174dab`.** Agregados persistentes com guarda por estatísticas. O
   desenho foi aprovado, mas tinha o P0 da seção 4.
3. **Esta versão.** Os mesmos agregados, com a guarda transacional (057), os
   agregados (058) e a automação com papel dedicado (059).

O histórico da PR guarda as versões anteriores (commits `8bb60a1`, `85887d3` e
`f174dab`).

## 9. Pendências fora destas migrations

- Aprovação humana da alteração estrutural na tabela de origem (057).
- Medir em produção, pelo procedimento, o custo real da atualização e o B1p
  (view de produtos da V1). Se o B1p impedir a aprovação da cobertura
  completa, tratar a cobertura de produtos numa frente própria.
- Aprovar e escolher o agendamento da atualização automática (059 e G8).
- A ativação da V2 e dos vendedores, sempre com aprovação específica.
