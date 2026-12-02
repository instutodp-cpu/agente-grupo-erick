# Hermes — desempenho de vendedores após a PR #588

Status: candidata para revisão e testes; **não liberar vendedores em produção**.
Base: `95d98975143863caeb771934dcdf4706bd01d3ac` + a revisão das migrations 055/056
da PR #590 (`security_barrier`, revogação do `service_role`, verificação antes do
`COMMIT` e procedimento de aplicação). Nenhum deploy, merge ou DDL produtivo é
parte desta frente.

## Evidência e limites

A consulta original de ranking por ticket de maio/2026, sem filtro de loja,
atingiu o `statement_timeout=5s` em uma leitura limitada de produção.
O corpo da view foi expandido como subconsulta; não foi criada view nem usada
a credencial da aplicação. Uma tentativa intermediária que somava antes de
validar datas terminou em 4,648 s, mas foi descartada: valores numéricos
extremos em datas excluídas não podem passar a provocar erros de conversão.

A candidata desta PR, com dicionário de prefixos de datas reais e INNER JOIN,
terminou em **4,944510 s** (planejamento 2,276 ms), retornando 10 linhas no plano.
Isso é **uma medição preliminar**, não p95, prova de ganho estável, equivalência
dos números ou autorização para habilitar a feature. Outras candidatas
também atingiram o limite de 5 s; o limite nunca foi aumentado.

O catálogo produtivo mostrou 439.724 registros estimados e
365.494.272 bytes de heap (44.616 páginas), `work_mem=2184kB`, `jit=off`.
Largura da tabela e memória de trabalho diferem da massa estreita original.
Isso é um fator relevante a reproduzir, não uma causa exclusiva demonstrada.

## Alteração proposta

- 057 substitui somente o SELECT da view de vendedores, exigindo a view
  preexistente, mesmo proprietário executor e atributos seguros do reader.
- **`CREATE OR REPLACE VIEW` substitui as opções da view** pelas do `WITH`
  informado. Sem `WITH`, o `security_barrier` da 056 seria apagado (reproduzido
  na auditoria). Por isso, a 057 e o rollback declaram
  `WITH (security_barrier = true)` e terminam com o mesmo bloco de verificação
  da 055/056 (dono, opção, ACL só dono + `SELECT` do leitor, sem acesso à
  tabela bruta). Qualquer desvio aborta a transação.
- A junção com o dicionário de datas usa uma chave nula para texto inválido,
  e a lista de lojas e o código numérico valem sobre os grupos (`HAVING`), não
  como filtro de linha antes da junção. Com os filtros seletivos antes da
  junção, o planejador estimava ~8 linhas na tabela bruta e escolhia um laço
  aninhado: uma consulta direta à view filtrada por mês passava de 60 s. Agora
  fica em ~0,14 s, com resultado idêntico ao da 056.
- Valor pago de venda cancelada nunca chega à conversão numérica: o próprio
  `CASE` o exclui, sem depender de como o planejador avalia o agregado.
- Um dicionário limitado entre 2000-01-01 e CURRENT_DATE contém os prefixos
  ISO e DD/MM/YYYY. Datas impossíveis, futuras e anteriores ao limite não
  encontram chave. Aritmética inteira de datas evita dependência de DST.
- Sufixos só são aceitos após espaço ou T, como na 056.
- O INNER JOIN parte de registros reais: **não cria meses vazios, vendas
  zero ou identidades**. Não há tabela persistente, índice novo ou refresh.
- Valor pago, cancelamentos, seis lojas, código por loja, label Código,
  colunas e tipos permanecem no contrato original.
- O runtime e suas flags ficam intactos: vendedores continuam opt-in.

CREATE OR REPLACE preserva proprietário, privilégios e identidade da view, mas
não as opções (elas são redeclaradas). A equivalência e a opção são testadas,
não presumidas: a prova SQL exige `security_barrier=true` antes e depois da
057 e do rollback.
Referência: [PostgreSQL 17 — CREATE VIEW](https://www.postgresql.org/docs/17/sql-createview.html).

## Testes isolados

O teste PostgreSQL existente recebe casos de datas bissextas/impossíveis,
limites hoje/amanhã, formatos e sufixos, código 007 vs 7 e entre lojas,
valores negativos, vazios, inválidos e extremamente longos em registros
excluídos. Compara **todas as linhas/colunas** antes e depois de 057,
reaplicação e rollback. Confere OID, owner, ACL, opções, dependência e V1
sentinela intactos; reader continua sem raw e anon/authenticated sem view.

A massa de 439.724 registros permanece sintética e ganha preenchimento
sem dados pessoais para aproximar a largura física do heap. Os vendedores
seguem uma distribuição próxima da auditada:
- cerca de dez por loja, com códigos compartilhados por lojas vizinhas;
- ~5.041 agregados, contra 3.742 reais (antes eram 74.592);
- o ranking mensal por ticket tem linhas de verdade.

A cardinalidade esperada é calculada de forma independente da SQL do runtime.
As consultas reais de runtime continuam com limite de 5 s, inclusive ticket
mensal sem filtro de loja. O CI roda cerca de 3× mais rápido que a produção, e
isso não substitui medidas repetidas na infraestrutura real.

## Sequência futura, somente com autorização específica

1. Revisar a SQL e os resultados do CI, inclusive equivalência e rollback.
   A PR #590 (055/056 revisadas e procedimento) entra antes desta.
2. Antes de liberar vendedores, obter margem de latência com medições
   repetidas pelo login real, variando ano/mês/loja e concorrência controlada.
   A amostra de 4,94 s **não satisfaz** esse critério.
3. Em aplicação autorizada: 055 e 056 pelo procedimento
   `HERMES_BI_V2_PRODUCTION_APPLICATION.md`; a 057 só depois de margem medida,
   conferindo ACL, opções e conciliação.
   Não executar automaticamente o diretório rollback.
4. Rollback de 057: manter vendedores desligados e executar exclusivamente
   `rollback/057_restore_monthly_seller_activity_v1.sql`; conferir definição,
   permissões e resultados. Não remover a V1 comercial ou tabelas brutas.
5. Validar o canal com owner/member e a data histórica da fonte antes de
   qualquer opt-in. Atualização da fonte, VPS, Linx e crediário ficam fora.

Se a redução de trabalho não produzir margem suficiente, discutir uma
estrutura de agregação com atualização verificável ou índice dedicado em
outra frente explicitamente autorizada; não aumentar silenciosamente o
timeout, o work_mem produtivo ou os privilégios.

## Auditoria de 02/12 — desempenho e próximos portões

Ensaio local com heap de 382 MB, `work_mem` de 2184 kB e `jit` desligado
(consultas exatas do Hermes):

| Consulta | 056 | 057 | Agregado materializado |
| --- | --- | --- | --- |
| Vendedores, ticket 2025, CALCADOS | 1,88–2,05 s | 1,28–1,41 s | 30–32 ms |
| Vendedores, ticket 2026-05, grupo | 1,92–1,95 s | 1,32–1,37 s | 18 ms |
| Comercial V2, ranking de lojas 2025 | 1,36–1,41 s (055) | — | 0,5 ms |

- A 057 reduz cerca de 32%. Em produção a candidata mediu 4,94 s (≈ 3,7× o
  ensaio): **sem margem** para a meta de 2,5 s do procedimento.
- **A V2 comercial (055) tem custo equivalente** e ainda não foi medida em
  produção. Pela mesma razão, deve ficar perto de 5 s. Próximo portão: medir
  em produção, só leitura, as consultas comerciais (ranking de lojas, período,
  comparação, cobertura) com a SQL das views expandida, como já feito para os
  vendedores.
- A fonte está parada desde 08/06/2026. Uma **agregação persistente** (views
  materializadas das duas V2, atualizadas após cada importação, com grants só
  para o leitor) é o único caminho medido que dá margem real. Precisa de frente
  separada e autorização explícita.
