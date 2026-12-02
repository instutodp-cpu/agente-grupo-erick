# Hermes — agregados persistentes da V2 comercial e de vendedores (057)

Status: migration 057 para revisão. Nada é aplicado automaticamente. A aplicação
em produção segue `HERMES_BI_AGGREGATES_PRODUCTION_APPLICATION.md`, e as flags
V2 e de vendedores continuam desligadas até uma aprovação específica.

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
   mil linhas da tabela bruta (quatro ou cinco colunas de texto) para um
   tuplestore. Com 2 MB de `work_mem`, ele vai para o disco: cerca de 2.350
   blocos gravados.
2. **Processamento repetido.** O mesmo tuplestore é lido duas vezes: uma para os
   textos de data distintos e outra para a junção com as datas interpretadas.
   Além disso, **cada pergunta do Hermes recalcula a view inteira**: varre a
   tabela de 365 MB, interpreta as datas e agrega tudo, mesmo para devolver
   uma loja num mês.
3. **Spill para disco.** O agrupamento final por mês e loja é feito por
   ordenação de todas as 440 mil linhas (`external merge`, cerca de 20 MB):
   mais 5.000 blocos temporários.

Só a leitura da tabela bruta custa cerca de 0,15 s no ensaio (cerca de 0,5 s em
produção). O resto é trabalho repetido a cada pergunta.

## 3. Alternativas comparadas

Medidas no mesmo ensaio, com as consultas B1–B9 do procedimento. A coluna
"produção" estima ×3,3, a razão observada.

| Alternativa | B2–B6 | B7–B9 | Produção (estimada) | Exata | Observação |
| --- | --- | --- | --- | --- | --- |
| A. 055/056 como estão | 1,08–1,45 s | 1,34–1,87 s | 3,9–8,4 s (medido) | sim | é o problema |
| B. Views otimizadas no estilo da 057 da PR #589 (dicionário de datas) | 0,86–1,43 s | 1,21–1,70 s | 3–5 s | sim (provado) | ganho de 15–30%. O planejador leva o `HAVING` das lojas para o `WHERE` da tabela bruta, estima 13 mil linhas (são 440 mil) e escolhe junção por ordenação com spill. Nos vendedores, o spill cresce para 12.500 blocos |
| C. View com pré-agregação por dia, loja e cancelamento | 0,37–0,51 s | — | 1,2–1,7 s | sim (provado) | só serve à comercial. Nos vendedores os grupos passam de 200 mil e o ganho some. Não chega a 1 s |
| D. Tabela intermediária tipada (uma linha por venda, já interpretada) | 65–100 ms | 230–340 ms | 0,2–1,1 s | sim (provado) | 33 MB a mais. Precisa da mesma atualização e da mesma guarda de atualidade de E, e é 100× mais lenta que E |
| **E. Agregados finais persistidos com guarda de atualidade (escolhida)** | **0,4–0,7 ms** | **3–6 ms** | **< 25 ms** | **sim (provado)** | sem blocos temporários. Atualização de cerca de 3,7 s no ensaio, uma vez por importação |
| F. Atualização incremental | — | — | — | — | exigiria um gatilho na tabela bruta da importação Softcom, ou uma comparação por mês que custa uma varredura completa, o mesmo custo da atualização completa. A fonte está parada desde 08/06/2026, e a atualização completa leva segundos por importação. Rejeitada |
| G. `MATERIALIZED VIEW` no lugar das tabelas | igual a E | igual a E | — | — | `REFRESH` sem `CONCURRENTLY` bloqueia os leitores durante toda a atualização, o que faria o Hermes passar dos 5 s. Com `CONCURRENTLY`, faz uma diferença mais lenta. São duas instruções, portanto duas leituras da fonte, e não admite `CHECK`, `NOT NULL` nem RLS. As tabelas permitem uma instrução só, um retrato da fonte para os dois agregados e a assinatura gravada na mesma transação |

O B1 do ensaio (cobertura) caiu de 0,68–0,78 s para 23–40 ms. O que sobra é a
view de produtos da V1, que fica fora do escopo: no ensaio é uma fixture, e em
produção será medida à parte (B1p).

## 4. Desenho da 057

**055 e 056 não mudam.** As duas views aplicadas são renomeadas para
`monthly_commercial_v2_live` e `monthly_seller_activity_v1_live`. Mantêm OID,
definição, opções e dono, e passam a ser a **única** fonte dos retratos. Assim:

- o retrato é, por construção, o que 055/056 calculam;
- a reconciliação compara o retrato com elas linha a linha;
- o rollback apenas renomeia de volta.

Objetos novos, todos do dono (`postgres`):

| Objeto | Papel |
| --- | --- |
| `monthly_commercial_v2_snapshot` e `monthly_seller_activity_v1_snapshot` | As linhas exatas das views ao vivo. Mesmas colunas e tipos, `NOT NULL`, chave primária e RLS ligada sem política |
| `history_aggregate_refresh` | Uma linha com o estado da fonte no momento do retrato e as assinaturas |
| `history_aggregate_status` | Calcula na hora se o retrato ainda vale (`fresh`) |
| `monthly_commercial_v2` e `monthly_seller_activity_v1` | **O contrato do Hermes, mesmos nomes e colunas.** `UNION ALL` de dois ramos com o mesmo valor de `fresh`, calculado uma vez por consulta: o retrato quando `fresh`, a view ao vivo quando não. Cada ramo tem um filtro único (`One-Time Filter`), e o ramo descartado nem é executado (`never executed` no plano) |
| `refresh_history_aggregates()` | Refaz os dois retratos. Só o dono executa; sem `SECURITY DEFINER` e com `search_path` fixo |

**O leitor não ganha nada.** `hermes_history_reader` continua só com `SELECT`
nas duas views do contrato. Não lê retratos, controle, status nem as views
`*_live`, e não executa a atualização. A guarda usa funções de estatística
públicas, que não dão acesso à tabela bruta.

**O Hermes não muda:**

- mesmos nomes de fonte, colunas, tipos e SQL dos templates;
- mesmo `statement_timeout` de 5 s;
- mesmas flags, que continuam desligadas.

Nada muda no plano de controle (Maestro). A atualização é um passo de
operação, feito pelo dono depois de cada importação.

**Fica intacto:**

- V1 comercial e produtos;
- tabela bruta: sem gatilho, índice ou alteração;
- crediário e Linx.

## 5. Por que o retrato nunca responde desatualizado

O retrato só é usado enquanto quatro condições valem ao mesmo tempo:

1. **Nenhuma escrita na fonte.** A linha de controle guarda o `relfilenode` da
   tabela bruta e os contadores acumulados de inserções, atualizações e
   remoções (`pg_stat_get_tuples_*`). Qualquer escrita muda um deles:
   - `INSERT`, `UPDATE` e `DELETE`, inclusive desfeitos;
   - `COPY`;
   - `TRUNCATE` e reescritas, que mudam o `relfilenode`.

   Um reset das estatísticas também muda os contadores. Na dúvida, a resposta
   é ao vivo.
2. **`track_counts` ligado.** Sem contadores não há como saber. A guarda,
   a migration e a atualização recusam.
3. **Calendário.** 055/056 aceitam datas até `current_date`, a única
   dependência de tempo delas. Uma venda com data futura entra na view no dia
   dela, sem nenhuma escrita na fonte. A atualização guarda dois limites:
   - `last_included_day`: o último dia no retrato;
   - `next_change_key`: a primeira data posterior a hoje escrita na fonte, em
     qualquer formato aceito e em qualquer loja (conservador).

   O retrato vale enquanto `last_included_day <= hoje < next_change_key`,
   com o `current_date` da sessão de quem lê. Isso também cobre um fuso
   diferente entre quem atualiza e quem lê.
4. **Retrato coerente.** A atualização:
   - lê a assinatura da fonte;
   - numa única instrução, portanto um único retrato da fonte, preenche os dois
     agregados e calcula `next_change_key`;
   - lê a assinatura de novo.

   Se mudou, aborta e nada é gravado. Ela exige `READ COMMITTED`, para que a
   primeira leitura venha antes do retrato dos dados. Uma escrita que caia
   entre as duas leituras é pega pela segunda ou deixa o retrato
   desatualizado logo em seguida.

Limites conhecidos, todos no sentido seguro ou de alcance mínimo:

- **Atraso das estatísticas.** Os contadores de uma escrita chegam às
  estatísticas quando a sessão que escreveu fica ociosa ou termina:
  normalmente em até 1 s, e no máximo 60 s sob contenção. Nesse intervalo, logo
  depois de uma importação, o retrato anterior ainda pode responder. A
  atualização roda depois da importação, não durante.
- **Escrita desfeita.** Um insert desfeito conta como escrita: o retrato deixa
  de valer sem necessidade, e a resposta passa a ser ao vivo.
- **Réplicas de leitura.** As estatísticas são do primário. O Hermes lê o
  primário.

## 6. Operação

| Situação | O Hermes recebe |
| --- | --- |
| 057 aplicada, sem atualização ainda | Ao vivo (como antes da 057) |
| Retrato válido | O retrato, em milissegundos |
| Importação ou qualquer escrita na fonte | Ao vivo até a próxima atualização: exato e lento. Pode passar dos 5 s, e aí o Hermes falha fechado |
| Atualização falhou (fonte mudou, tempo da sessão) | Nada gravado. O retrato anterior continua, mas desatualizado, então a resposta é ao vivo |
| Chegou o dia de uma data futura da fonte | Ao vivo até a próxima atualização |
| Rollback da 057 | Exatamente as views de 055/056 |

Depois de cada importação de `softcom_import.cadastro_de_vendas`:

```sql
SELECT * FROM hermes_history.refresh_history_aggregates();
SELECT fresh, refreshed_at, commercial_rows, seller_rows FROM hermes_history.history_aggregate_status;
```

Automatizar a atualização, por exemplo com `pg_cron` ou ao fim do script de
importação, é uma decisão separada e não faz parte da 057.

## 7. Provas

- **CI** (`platform/scripts/hermes-business-intelligence-postgres.integration.js`).
  Roda com papel de migração sem superusuário e privilégios padrão de pior
  caso em tabelas e funções. Prova:
  - a recusa da 057 com um papel inesperado, com um leitor de atributos
    inesperados e com um papel que não é dono;
  - renomeação com OID, definição e opções preservados;
  - respostas ao vivo antes da primeira atualização;
  - retrato idêntico às views ao vivo;
  - o ramo usado, lido do plano do próprio leitor;
  - o retrato deixando de valer com insert, update, delete, insert desfeito,
    reset das estatísticas, `TRUNCATE` com recarga, data futura e retrato à
    frente do dia de quem lê;
  - a recusa da atualização fora de `READ COMMITTED`;
  - a matriz de privilégios completa;
  - rollback idêntico às views de 055/056, duas vezes, nas fixtures de borda e
    no histórico largo;
  - as consultas do Hermes abaixo de 500 ms (de 1 a 4 ms no ensaio).

  A mesma prova passou inteira no PostgreSQL 16 (o do CI) e no 17.6 (a versão
  de produção). No 17 as consultas ficaram entre 2 e 6 ms.
- **Teste estático** (`test/hermes-business-intelligence-sources.test.js`):
  - 055 e 056 com o sha256 aplicado em produção, que não pode mudar;
  - a 057 só renomeia as views de 055/056, sem gatilho, índice, `SECURITY DEFINER`, timeout nem `work_mem`;
  - cada view do contrato com os dois ramos e a mesma guarda;
  - os grants: só o leitor nas duas views do contrato;
  - verificação antes do `COMMIT`;
  - rollback restrito aos objetos da 057.
- **Ensaio do procedimento:** todo o SQL de
  `HERMES_BI_AGGREGATES_PRODUCTION_APPLICATION.md`, na ordem, inclusive o
  rollback e a reaplicação. Também uma atualização interrompida por uma
  escrita concorrente, que abortou e manteve o retrato anterior.

## 8. Histórico: a 057 anterior da PR #589

A primeira versão da PR #589 trocava só o corpo da view de vendedores, com um
dicionário de datas e `INNER JOIN`. Em produção, uma amostra mediu 4,94 s
contra mais de 5 s da 056, sem margem. A auditoria de 02/12 corrigiu três
pontos dela:

- `security_barrier` apagado pelo `CREATE OR REPLACE`;
- laço aninhado acima de 60 s em consultas filtradas;
- massa sintética irreal.

A equivalência com a 056 foi provada. Ela foi substituída por esta 057 por três
motivos:

- reescrever o corpo da view não alcança 2,5 s (alternativa B);
- com os retratos, a view ao vivo só responde quando o retrato está
  desatualizado;
- manter as views de 055/056 como aplicadas e reconciliadas em produção é mais
  seguro que introduzir uma segunda formulação.

O histórico da PR guarda a versão anterior (commits `8bb60a1` e `85887d3`).

## 9. Pendências fora da 057

- Medir em produção, pelo procedimento, o custo real da atualização e o B1p
  (a view de produtos da V1).
- Decidir quem roda a atualização depois de cada importação, e se ela será
  automatizada.
- A ativação da V2 e dos vendedores, sempre com aprovação específica.
