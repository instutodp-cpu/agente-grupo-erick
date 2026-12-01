# Hermes — desempenho de vendedores após a PR #588

Status: candidata para revisão e testes; **não liberar vendedores em produção**.
Base: `95d98975143863caeb771934dcdf4706bd01d3ac`. As migrations 055/056
já mescladas ficam intactas. Nenhum deploy, merge ou DDL produtivo é parte desta frente.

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
- Um dicionário limitado entre 2000-01-01 e CURRENT_DATE contém os prefixos
  ISO e DD/MM/YYYY. Datas impossíveis, futuras e anteriores ao limite não
  encontram chave. Aritmética inteira de datas evita dependência de DST.
- Sufixos só são aceitos após espaço ou T, como na 056.
- O INNER JOIN parte de registros reais: **não cria meses vazios, vendas
  zero ou identidades**. Não há tabela persistente, índice novo ou refresh.
- Valor pago, cancelamentos, seis lojas, código por loja, label Código,
  colunas e tipos permanecem no contrato original. A conversão de valor
  continua depois da validação da data e fora dos registros cancelados.
- O runtime e suas flags ficam intactos: vendedores continuam opt-in.

CREATE OR REPLACE preserva proprietário, privilégios e identidade da view;
a equivalência é também testada, não apenas presumida.
Referência: [PostgreSQL 17 — CREATE VIEW](https://www.postgresql.org/docs/17/sql-createview.html).

## Testes isolados

O teste PostgreSQL existente recebe casos de datas bissextas/impossíveis,
limites hoje/amanhã, formatos e sufixos, código 007 vs 7 e entre lojas,
valores negativos, vazios, inválidos e extremamente longos em registros
excluídos. Compara **todas as linhas/colunas** antes e depois de 057,
reaplicação e rollback. Confere OID, owner, ACL, opções, dependência e V1
sentinela intactos; reader continua sem raw e anon/authenticated sem view.

A massa de 439.724 registros permanece sintética e ganha preenchimento
sem dados pessoais para aproximar a largura física do heap. As consultas
reais de runtime continuam com limite de 5 s, inclusive ticket mensal sem
filtro de loja. Isso não substitui medidas repetidas na infraestrutura real.
Resultados do CI devem constar na PR; não declarar sucesso antes da conclusão.

## Sequência futura, somente com autorização específica

1. Revisar a SQL e os resultados do CI, inclusive equivalência e rollback.
2. Antes de liberar vendedores, obter margem de latência com medições
   repetidas pelo login real, variando ano/mês/loja e concorrência controlada.
   A amostra de 4,94 s **não satisfaz** esse critério.
3. Em aplicação autorizada: 055, 056 e depois 057; conferir ACL e conciliação.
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
