# Hermes — aplicação em produção das views V2 (055/056)

Procedimento para a **frente do ChatGPT** executar no Supabase de produção
(`softcom-grupo-erick`, `yxmdrrwqxwzsdgcgskrm`, PostgreSQL 17), conectada como
`postgres` (não superusuário). Cobre:

- pré-validação;
- aplicação;
- verificação das permissões antes e depois;
- reconciliação V1 × V2;
- benchmark com dados reais (inclusive o ranking de vendedores);
- critérios de aceite;
- isolamento e preservação da V1;
- rollback.

**Fora deste procedimento:**

- ligar `HERMES_HISTORY_COMMERCIAL_VIEW`, `HERMES_HISTORY_SELLER_ENABLED` ou `HERMES_HISTORY_SELLER_VIEW`;
- reiniciar o Hermes ou fazer deploy;
- mudar permissões além do que 055/056 fazem;
- aumentar timeouts.

As views novas ficam inertes até uma aprovação específica de ativação: o Hermes continua lendo só a V1.

> **Situação (02/12/2026):** 055 e 056 **aplicadas em produção** por este
> procedimento, com sha256 conferido. A1–A10 aprovados; **A11 e A12 reprovados**
> (B1–B9 entre 3,9 e 8,4 s). A continuação são as migrations 057–059 (registro
> transacional de escritas e agregados persistentes), pelo procedimento
> `HERMES_BI_AGGREGATES_PRODUCTION_APPLICATION.md`. Com elas aplicadas, o rollback
> da seção 8 só pode rodar **depois** dos rollbacks de 059, 058 e 057.

Todo o SQL abaixo foi executado, na mesma ordem, num PostgreSQL descartável que
reproduz os papéis do Supabase:

- `postgres` sem superusuário, com `CREATEROLE` / `CREATEDB` / `REPLICATION` / `BYPASSRLS`;
- `hermes_history_reader` `NOLOGIN NOINHERIT` e `hermes_history_login` `LOGIN INHERIT`;
- privilégios padrão de pior caso, concedendo toda relação nova a `anon`, `authenticated` e `service_role`;
- V1 e produtos com `security_barrier=true`;
- tabela bruta só com colunas `text` e 437.354 linhas.

Resultados de referência na seção 10.

## 0. Regras de execução

1. Executar **somente** o SQL deste documento, na ordem, e registrar a saída de cada passo no relatório (seção 9).
2. **Parar no primeiro critério bloqueador reprovado** (marcado 🛑). Depois da aplicação, uma reprovação de segurança ou de preservação aciona o rollback (seção 8).
3. Todas as consultas, exceto a aplicação (Fase 2) e o rollback (Fase 8), são somente leitura. F3c usa `SET LOCAL ROLE` dentro de um bloco que não grava nada.
4. Se alguma consulta atingir o limite de tempo da sessão, **não aumentar o limite**: registrar e seguir. As consultas foram reescritas para calcular cada view uma única vez (todas ficaram abaixo de 1,7 s no ensaio).
5. **Fonte do SQL das migrations:** os arquivos do Git (`platform/migrations/hermes/`) no commit informado na entrega. O apêndice A é uma cópia gerada desses mesmos arquivos. Conferir o sha256:
   - `055_create_monthly_commercial_v2.sql` → `a19cfd46c33edb5fd556c80904c125b9335ae56804937f92e30c9d05dc3aa89e`
   - `056_create_monthly_seller_activity_v1.sql` → `1be2f3d5f689b33f3b3d26ee1aa21eeea321e2ec892cb73a1cf8c2be75e119d3`

### O que mudou nas migrations em relação ao commit mergeado (`95d9897`)

O corpo das views (regras de data, cancelamento, valor, lojas e vendedores) é o
mesmo. Mudaram três pontos, motivados pela pré-validação de 30/11:

| Mudança | Motivo |
| --- | --- |
| `WITH (security_barrier = true)` nas duas views | A V1 e a view de produtos em produção usam `security_barrier=true`: filtros de quem consulta nunca rodam antes dos filtros da própria view |
| `REVOKE ALL ... FROM service_role` | Os privilégios padrão do Supabase podem conceder toda relação nova ao `service_role`. No ensaio com o pior caso, a versão mergeada deixava `service_role=arwdDxt` nas views novas |
| Bloco `DO $verify$` antes do `COMMIT` | Confere, na mesma transação, o dono (= quem aplica), `security_barrier`, uma ACL só com o dono e `SELECT` para `hermes_history_reader`, o `SELECT` do leitor e a ausência de acesso dele à tabela bruta. Qualquer desvio aborta a transação e nada é gravado (provado no ensaio com um papel inesperado) |

## 1. Fase 0 — Identificação (bloqueador)

```sql
SELECT current_database() AS banco, current_user AS papel,
       (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superusuario,
       current_setting('server_version') AS versao,
       to_regclass('hermes_history.monthly_commercial_v2') AS v2,
       to_regclass('hermes_history.monthly_seller_activity_v1') AS vendedores,
       to_regclass('hermes_history.monthly_commercial_2025_2026_v1') AS v1,
       to_regclass('hermes_history.monthly_product_activity_v1') AS produtos;
```

🛑 Esperado:

- `papel = postgres`;
- `superusuario = false`;
- versão 17.x;
- `v2` e `vendedores` **vazios** (as views não existem);
- `v1` e `produtos` preenchidos.

Se `v2` ou `vendedores` já existirem, parar e reportar: não reaplicar por cima.

## 2. Fase 1 — Pré-validação (retrato "antes")

### F1a — Donos e privilégios padrão

```sql
SELECT 'schema' AS tipo, nspname AS objeto, pg_get_userbyid(nspowner) AS dono, coalesce(nspacl::text, '(padrão)') AS acl
FROM pg_namespace WHERE nspname IN ('hermes_history', 'softcom_import')
UNION ALL
SELECT 'tabela', 'softcom_import.cadastro_de_vendas', pg_get_userbyid(relowner), coalesce(relacl::text, '(padrão)')
FROM pg_class WHERE oid = 'softcom_import.cadastro_de_vendas'::regclass
UNION ALL
SELECT 'privilégio padrão', coalesce(n.nspname, '(todos os schemas)') || ' / ' || d.defaclobjtype::text,
       pg_get_userbyid(d.defaclrole), d.defaclacl::text
FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  AND (d.defaclnamespace = 0 OR n.nspname = 'hermes_history')
ORDER BY 1, 2;
```

🛑 Esperado: `hermes_history`, `softcom_import` e `softcom_import.cadastro_de_vendas` com dono `postgres`.

As linhas de "privilégio padrão" são informativas: mostram se o Supabase concederia relações novas a `anon` / `authenticated` / `service_role`. As migrations revogam essas concessões e o bloco de verificação as recusa.

### F1b — Matriz efetiva de privilégios (rodar de novo na Fase 3)

```sql
-- Matriz efetiva (inclui herança e PUBLIC). Rodar antes (F1) e depois (F3).
SELECT r.papel, o.objeto,
       CASE WHEN o.tipo = 'schema' THEN has_schema_privilege(r.papel, o.objeto, 'USAGE')
            ELSE has_table_privilege(r.papel, o.objeto, 'SELECT') END AS leitura,
       CASE WHEN o.tipo = 'schema' THEN has_schema_privilege(r.papel, o.objeto, 'CREATE')
            ELSE has_table_privilege(r.papel, o.objeto, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') END AS escrita
FROM (VALUES ('hermes_history_reader'), ('hermes_history_login'), ('anon'), ('authenticated'), ('service_role')) r(papel)
CROSS JOIN (VALUES ('schema', 'hermes_history'), ('schema', 'softcom_import'),
                   ('tabela', 'softcom_import.cadastro_de_vendas'),
                   ('tabela', 'hermes_history.monthly_commercial_2025_2026_v1'),
                   ('tabela', 'hermes_history.monthly_product_activity_v1'),
                   ('tabela', 'hermes_history.monthly_commercial_v2'),
                   ('tabela', 'hermes_history.monthly_seller_activity_v1')) o(tipo, objeto)
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.papel)
  AND (o.tipo = 'schema' OR to_regclass(o.objeto) IS NOT NULL)
ORDER BY 1, 2;
```

🛑 Esperado antes da aplicação:

- `hermes_history_reader` e `hermes_history_login`: `leitura = true` só em `hermes_history`, V1 e produtos;
- `softcom_import` e a tabela bruta: `false`;
- `escrita = false` em tudo;
- `anon`, `authenticated` e `service_role`: `false` em tudo.

Uma linha diferente é exposição já existente: parar e reportar, sem corrigir neste procedimento.

### F1c — Concessões a PUBLIC

```sql
-- Concessões a PUBLIC nos objetos do histórico e na tabela bruta. Esperado: nenhuma linha.
SELECT n.nspname AS objeto, a.privilege_type FROM pg_namespace n, aclexplode(n.nspacl) a
WHERE n.nspname IN ('hermes_history', 'softcom_import') AND a.grantee = 0
UNION ALL
SELECT c.oid::regclass::text, a.privilege_type FROM pg_class c, aclexplode(c.relacl) a
WHERE a.grantee = 0 AND (c.relnamespace = 'hermes_history'::regnamespace
                         OR c.oid = 'softcom_import.cadastro_de_vendas'::regclass);
```

🛑 Esperado: nenhuma linha.

### F1d — Retrato da V1 e da view de produtos (comparar nas Fases 3 e 8)

```sql
-- Retrato da V1 e da view de produtos. Rodar antes (F1), depois (F3) e após rollback (F8): tudo deve ser idêntico.
SELECT c.oid::regclass AS view, pg_get_userbyid(c.relowner) AS dono, c.reloptions::text AS opcoes,
       c.relacl::text AS acl, md5(pg_get_viewdef(c.oid, true)) AS definicao_md5
FROM pg_class c
WHERE c.oid IN ('hermes_history.monthly_commercial_2025_2026_v1'::regclass,
                'hermes_history.monthly_product_activity_v1'::regclass)
ORDER BY 1;
```

Registrar as duas linhas como estão. Esperado: dono `postgres` e `opcoes = {security_barrier=true}`.

### F1e — Checksum dos dados da V1 (comparar nas Fases 3 e 8)

```sql
SELECT count(*) AS linhas, sum(registered) AS registros, sum(cancelled) AS cancelados,
       sum(valor_pago_noncancelled_sum) AS valor_nao_cancelado, max(last_day) AS ultimo_dia,
       md5(string_agg(concat_ws('|', month, raw_store, registered, cancelled, noncancelled,
                                valor_pago_noncancelled_sum, last_day), ';' ORDER BY month, raw_store)) AS checksum
FROM hermes_history.monthly_commercial_2025_2026_v1;
```

Registrar `linhas`, `registros`, `valor_nao_cancelado`, `ultimo_dia` (esperado `2026-06-08`) e `checksum`.

### F1f — Papéis do histórico (comparar na Fase 3)

```sql
SELECT rolname, rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls,
       rolconnlimit, coalesce(rolconfig::text, '(nenhuma)') AS configuracao
FROM pg_roles WHERE rolname IN ('hermes_history_reader', 'hermes_history_login') ORDER BY 1;
```

Esperado:

- `hermes_history_reader` com todos os atributos `false`;
- `hermes_history_login` com `rolcanlogin = true` e `rolinherit = true`;
- registrar `rolconnlimit` e `configuracao` (leitura apenas e timeout).

### F1g — Qualidade da tabela bruta pela regra da V2

```sql
-- Exclusões que a V2 fará, pela mesma regra das migrations (cada texto de data é interpretado uma vez). Somente leitura.
WITH raw AS MATERIALIZED (
  SELECT NULLIF(btrim(data_da_venda), '') AS d, NULLIF(btrim(lojaorigem), '') AS loja,
         NULLIF(btrim(vendedor), '') AS vend, lower(NULLIF(btrim(cancelado), '')) AS canc
  FROM softcom_import.cadastro_de_vendas
), dates AS MATERIALIZED (
  SELECT d, k, CASE
      WHEN k IS NULL THEN NULL::date
      WHEN substr(k, 1, 4)::int NOT BETWEEN 2000 AND extract(year FROM current_date)::int THEN NULL::date
      WHEN substr(k, 5, 2)::int NOT BETWEEN 1 AND 12 THEN NULL::date
      WHEN substr(k, 7, 2)::int NOT BETWEEN 1 AND extract(day FROM (make_date(substr(k, 1, 4)::int, substr(k, 5, 2)::int, 1)
                                                         + interval '1 month' - interval '1 day'))::int THEN NULL::date
      WHEN make_date(substr(k, 1, 4)::int, substr(k, 5, 2)::int, substr(k, 7, 2)::int) > current_date THEN NULL::date
      ELSE make_date(substr(k, 1, 4)::int, substr(k, 5, 2)::int, substr(k, 7, 2)::int) END AS dia
  FROM (SELECT d, CASE WHEN d ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([ T].*)?$' THEN replace(left(d, 10), '-', '')
                       WHEN d ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}([ T].*)?$' THEN substr(d, 7, 4) || substr(d, 4, 2) || substr(d, 1, 2)
                  END AS k
        FROM (SELECT DISTINCT d FROM raw WHERE d IS NOT NULL) x) y
), joined AS (
  SELECT r.*, dt.k, dt.dia,
         r.loja IN ('CALCADOS', 'SIRINHAEM', 'MAGAZINE', 'SPORTS-(DESATIVADO)', 'ERICK SPORTS', 'VARIEDADES') AS loja_ok
  FROM raw r LEFT JOIN dates dt USING (d)
)
SELECT count(*) AS total,
       count(*) FILTER (WHERE d IS NULL) AS sem_data,
       count(*) FILTER (WHERE d IS NOT NULL AND k IS NULL) AS data_formato_desconhecido,
       count(*) FILTER (WHERE k IS NOT NULL AND dia IS NULL) AS data_impossivel_ou_fora_2000_hoje,
       count(*) FILTER (WHERE dia IS NOT NULL AND loja_ok IS NOT TRUE) AS loja_fora_da_lista,
       count(*) FILTER (WHERE dia IS NOT NULL AND loja_ok) AS entram_na_v2,
       count(*) FILTER (WHERE vend IS NULL OR vend !~ '^[0-9]+$') AS vendedor_nao_numerico,
       count(*) FILTER (WHERE canc IN ('true', '1', 'sim', 's')) AS cancelados,
       count(*) FILTER (WHERE canc IS NULL) AS cancelado_vazio_conta_nao_cancelado,
       (SELECT count(*) FROM dates) AS textos_de_data_distintos
FROM joined;
```

Esperado (auditoria de 30/11):

| Campo | Valor esperado |
| --- | --- |
| `total` | 439.724 |
| `sem_data` | 2 |
| `data_formato_desconhecido` | 0 |
| `data_impossivel_ou_fora_2000_hoje` | 0 |
| `loja_fora_da_lista` | 0 |
| `entram_na_v2` | **439.722** |
| `vendedor_nao_numerico` | 0 |
| `textos_de_data_distintos` | ~2.121 (estimativa do catálogo) |

`cancelado_vazio_conta_nao_cancelado` é informativo.

### F1h — Valores de `cancelado`

```sql
SELECT coalesce(lower(NULLIF(btrim(cancelado), '')), '(vazio)') AS valor, count(*) AS registros,
       lower(NULLIF(btrim(cancelado), '')) IN ('true', '1', 'sim', 's') AS conta_como_cancelado
FROM softcom_import.cadastro_de_vendas GROUP BY 1, 3 ORDER BY 2 DESC LIMIT 20;
```

Informativo: só `true`, `1`, `sim` e `s` contam como cancelado; qualquer outro valor conta como não cancelado, como na V1.

### F1i — Membros do papel de leitura

```sql
-- Quem é membro do papel de leitura e com quais opções (PostgreSQL 16+).
SELECT m.rolname AS membro, a.admin_option, a.inherit_option, a.set_option
FROM pg_auth_members a
JOIN pg_roles r ON r.oid = a.roleid
JOIN pg_roles m ON m.oid = a.member
WHERE r.rolname = 'hermes_history_reader'
ORDER BY 1;
```

Esperado: `postgres` e `hermes_history_login`. **Decide F3c:** só rodar F3c se a linha `postgres` tiver `set_option = true`. Se for `false` (o comum: quem cria um papel recebe só ADMIN), pular F3c. Não conceder SET a ninguém, porque a matriz F1b já é a verificação efetiva.

### F1j — Inventário do schema (comparar na Fase 3)

```sql
-- Inventário do schema. Depois da aplicação, as únicas diferenças devem ser as duas views novas.
SELECT c.relname, c.relkind, pg_get_userbyid(c.relowner) AS dono
FROM pg_class c WHERE c.relnamespace = 'hermes_history'::regnamespace ORDER BY 1;
```

Registrar a lista.

## 3. Fase 2 — Aplicação (escrita; única janela de mudança)

Pré-condições:

- Fases 0 e 1 aprovadas;
- flags V2 e vendedores **desligadas** no Hermes (estão);
- retratos F1b, F1d, F1e, F1f e F1j registrados.

1. Aplicar o conteúdo **exato** de `platform/migrations/hermes/055_create_monthly_commercial_v2.sql` (apêndice A.1), como `postgres`, numa única transação:
   - **Com `apply_migration` do Supabase MCP:** usar o nome `055_create_monthly_commercial_v2`. Se a ferramenta recusar `BEGIN;` / `COMMIT;` por já abrir a própria transação, remover **somente** essas duas linhas.
   - **Com o SQL Editor:** colar o arquivo inteiro.
2. Conferir com F0: `v2` preenchido.
3. Aplicar `056_create_monthly_seller_activity_v1.sql` (apêndice A.2) da mesma forma (nome `056_create_monthly_seller_activity_v1`).
4. Conferir com F0: `vendedores` preenchido.

🛑 Qualquer erro aborta a transação daquela migration e nada dela fica gravado. Possíveis erros:

- `hermes_history_reader com atributos inesperados`;
- `... concessão inesperada na ACL ...`;
- `... security_barrier ausente`;
- `... dono diferente ...`;
- `... sem SELECT`;
- `... acesso à tabela bruta`.

Se 055 falhar, não aplicar 056; registrar a mensagem e parar. Se 055 passar e 056 falhar, registrar e decidir entre corrigir e reaplicar 056 ou fazer o rollback (seção 8).

## 4. Fase 3 — Pós-validação (permissões, isolamento, preservação)

### F3a — Views novas: dono, opções, ACL

```sql
SELECT c.oid::regclass AS view, pg_get_userbyid(c.relowner) AS dono, c.reloptions::text AS opcoes,
       c.relacl::text AS acl, obj_description(c.oid, 'pg_class') IS NOT NULL AS tem_comentario
FROM pg_class c
WHERE c.oid IN ('hermes_history.monthly_commercial_v2'::regclass, 'hermes_history.monthly_seller_activity_v1'::regclass)
ORDER BY 1;
```

🛑 Esperado nas duas linhas:

- `dono = postgres`;
- `opcoes = {security_barrier=true}`;
- `acl = {postgres=arwdDxt/postgres,hermes_history_reader=r/postgres}`;
- `tem_comentario = true`.

### F3b — Contrato de colunas (sem dado pessoal)

```sql
SELECT table_name, string_agg(column_name || ':' || data_type, ', ' ORDER BY ordinal_position) AS colunas
FROM information_schema.columns
WHERE table_schema = 'hermes_history' AND table_name IN ('monthly_commercial_v2', 'monthly_seller_activity_v1')
GROUP BY 1 ORDER BY 1;
```

🛑 Esperado:

- `monthly_commercial_v2`: `month:text, raw_store:text, registered:bigint, cancelled:bigint, noncancelled:bigint, valor_pago_noncancelled_sum:numeric, last_day:text`;
- `monthly_seller_activity_v1`: `month:text, raw_store:text, seller_code:text, seller_label:text, registered:bigint, cancelled:bigint, noncancelled:bigint, valor_pago_noncancelled_sum:numeric, last_day:text`.

### Matriz efetiva depois — rodar F1b de novo

🛑 Esperado: idêntica à de antes, mais as linhas das views novas:

- `hermes_history_reader` e `hermes_history_login`: `leitura = true`, `escrita = false` em `monthly_commercial_v2` e `monthly_seller_activity_v1`;
- `anon`, `authenticated` e `service_role`: `false` / `false` nas duas.

### Rodar F1c de novo

🛑 Esperado: nenhuma linha.

### F3c — Acesso efetivo como `hermes_history_reader` (só se F1i deu `set_option = true` para `postgres`)

```sql
-- SÓ SE F1i mostrar set_option = true para o papel executor (postgres). Caso contrário, pular:
-- a matriz F1b (has_table_privilege) já é a verificação efetiva e não exige assumir o papel.
-- Executa como hermes_history_reader dentro da própria instrução (SET LOCAL desfaz ao terminar).
-- Sucesso = nenhuma mensagem de erro. Qualquer desvio aborta com "FALHA: ...".
DO $acesso$
BEGIN
  SET LOCAL ROLE hermes_history_reader;
  PERFORM 1 FROM hermes_history.monthly_commercial_v2 LIMIT 1;
  PERFORM 1 FROM hermes_history.monthly_seller_activity_v1 LIMIT 1;
  PERFORM 1 FROM hermes_history.monthly_commercial_2025_2026_v1 LIMIT 1;
  PERFORM 1 FROM hermes_history.monthly_product_activity_v1 LIMIT 1;
  BEGIN
    PERFORM 1 FROM softcom_import.cadastro_de_vendas LIMIT 1;
    RAISE EXCEPTION 'FALHA: hermes_history_reader leu softcom_import.cadastro_de_vendas';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    CREATE TABLE hermes_history.hermes_reader_write_probe (x int);
    RAISE EXCEPTION 'FALHA: hermes_history_reader criou objeto em hermes_history';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$acesso$;
```

🛑 Esperado: termina sem erro. Uma mensagem `FALHA: ...` é reprovação. Se F1i deu `set_option = false`, registrar "F3c não aplicável" e seguir.

### Preservação — rodar F1d, F1e, F1f e F1j de novo

🛑 Esperado:

- F1d, F1e e F1f **idênticos** aos de antes (definição md5, ACL, opções e dono da V1 e de produtos; checksum e totais da V1; atributos e configuração dos papéis);
- F1j: a lista de antes mais **exatamente** `monthly_commercial_v2` e `monthly_seller_activity_v1`.

## 5. Fase 4 — Reconciliação

### F4a — V1 × V2 no período comum

```sql
-- Período comum (a V1 cobre 2025-01 a 2026-06). Cada view é calculada uma vez.
-- Esperado: divergencias = 0 e linhas/registros/valor iguais nas duas.
WITH v1 AS MATERIALIZED (
  SELECT month, raw_store, registered, cancelled, noncancelled, valor_pago_noncancelled_sum, last_day
  FROM hermes_history.monthly_commercial_2025_2026_v1
), v2all AS MATERIALIZED (
  SELECT month, raw_store, registered, cancelled, noncancelled, valor_pago_noncancelled_sum, last_day
  FROM hermes_history.monthly_commercial_v2
), bounds AS (SELECT min(month) AS lo, max(month) AS hi FROM v1),
v2 AS MATERIALIZED (SELECT v2all.* FROM v2all, bounds WHERE month BETWEEN lo AND hi),
j AS MATERIALIZED (
  SELECT v1.registered AS r1, v2.registered AS r2, v1.cancelled AS c1, v2.cancelled AS c2,
         v1.noncancelled AS n1, v2.noncancelled AS n2, v1.valor_pago_noncancelled_sum AS s1,
         v2.valor_pago_noncancelled_sum AS s2, v1.last_day AS l1, v2.last_day AS l2
  FROM v1 FULL JOIN v2 ON v1.month = v2.month AND v1.raw_store = v2.raw_store
)
SELECT (SELECT count(*) FROM v1) AS linhas_v1, (SELECT count(*) FROM v2) AS linhas_v2,
       (SELECT sum(registered) FROM v1) AS registros_v1, (SELECT sum(registered) FROM v2) AS registros_v2,
       (SELECT sum(valor_pago_noncancelled_sum) FROM v1) AS valor_v1, (SELECT sum(valor_pago_noncancelled_sum) FROM v2) AS valor_v2,
       (SELECT lo || '..' || hi FROM bounds) AS periodo_comum,
       (SELECT count(*) FROM j WHERE r1 IS DISTINCT FROM r2 OR c1 IS DISTINCT FROM c2 OR n1 IS DISTINCT FROM n2
                                  OR s1 IS DISTINCT FROM s2 OR l1 IS DISTINCT FROM l2) AS divergencias;
```

🛑 Esperado:

- `divergencias = 0`;
- `linhas_v1 = linhas_v2`, `registros_v1 = registros_v2`, `valor_v1 = valor_v2`;
- `periodo_comum = 2025-01..2026-06`.

Se houver divergência, rodar F4b e reportar. Não ativar.

### F4b — Detalhe das divergências (só se F4a > 0)

```sql
-- Só se F4a mostrar divergencias > 0: lista as primeiras linhas divergentes.
WITH v1 AS MATERIALIZED (SELECT * FROM hermes_history.monthly_commercial_2025_2026_v1),
     v2 AS MATERIALIZED (SELECT * FROM hermes_history.monthly_commercial_v2)
SELECT coalesce(v1.month, v2.month) AS month, coalesce(v1.raw_store, v2.raw_store) AS raw_store,
       v1.registered AS v1_reg, v2.registered AS v2_reg, v1.cancelled AS v1_canc, v2.cancelled AS v2_canc,
       v1.valor_pago_noncancelled_sum AS v1_valor, v2.valor_pago_noncancelled_sum AS v2_valor,
       v1.last_day AS v1_ultimo, v2.last_day AS v2_ultimo
FROM v1 FULL JOIN (SELECT * FROM v2 WHERE month BETWEEN (SELECT min(month) FROM v1) AND (SELECT max(month) FROM v1)) v2
  ON v1.month = v2.month AND v1.raw_store = v2.raw_store
WHERE v1.registered IS DISTINCT FROM v2.registered OR v1.cancelled IS DISTINCT FROM v2.cancelled
   OR v1.noncancelled IS DISTINCT FROM v2.noncancelled
   OR v1.valor_pago_noncancelled_sum IS DISTINCT FROM v2.valor_pago_noncancelled_sum
   OR v1.last_day IS DISTINCT FROM v2.last_day
ORDER BY 1, 2 LIMIT 50;
```

### F4c — Forma e invariantes da V2

```sql
-- Forma da V2 e invariantes. Esperado (auditoria): registros = 439.722; 85 meses; nada em 2012-01..2019-06;
-- 2011-04 com 8; último dia 2026-06-08; invariantes = 0; só as seis lojas.
SELECT sum(registered) AS registros, count(DISTINCT month) AS meses, count(*) AS agregados_loja_mes,
       min(month) AS primeiro_mes, max(last_day) AS ultimo_dia,
       count(*) FILTER (WHERE month BETWEEN '2012-01' AND '2019-06') AS linhas_na_lacuna,
       coalesce(sum(registered) FILTER (WHERE month = '2011-04'), 0) AS registros_2011_04,
       count(*) FILTER (WHERE registered <> cancelled + noncancelled) AS viola_registered_igual_soma,
       count(*) FILTER (WHERE valor_pago_noncancelled_sum < 0 OR cancelled < 0 OR noncancelled < 0) AS negativos,
       string_agg(DISTINCT raw_store, ', ' ORDER BY raw_store) AS lojas
FROM hermes_history.monthly_commercial_v2;
```

🛑 Esperado:

| Campo | Valor esperado |
| --- | --- |
| `registros` | 439.722 (= `entram_na_v2` de F1g) |
| `meses` | 85 |
| `agregados_loja_mes` | 400 |
| `primeiro_mes` | `2011-04` |
| `ultimo_dia` | `2026-06-08` |
| `linhas_na_lacuna` | 0 |
| `registros_2011_04` | 8 |
| `viola_registered_igual_soma` | 0 |
| `negativos` | 0 |
| `lojas` | as seis da lista |

### F4d — Vendedores × comercial

```sql
-- Esperado: rotulo_fora_do_padrao = 0, codigo_nao_numerico = 0, viola_invariante = 0;
-- agregados ≈ 3.742, códigos = 148, em mais de uma loja = 100 (auditoria).
WITH sel AS MATERIALIZED (SELECT * FROM hermes_history.monthly_seller_activity_v1)
SELECT count(*) AS agregados_loja_mes_vendedor,
       count(*) FILTER (WHERE seller_label <> 'Código ' || seller_code) AS rotulo_fora_do_padrao,
       count(*) FILTER (WHERE seller_code !~ '^[0-9]+$') AS codigo_nao_numerico,
       count(*) FILTER (WHERE registered <> cancelled + noncancelled) AS viola_invariante,
       count(DISTINCT seller_code) AS codigos,
       (SELECT count(*) FROM (SELECT seller_code FROM sel GROUP BY 1 HAVING count(DISTINCT raw_store) > 1) x) AS codigos_em_mais_de_uma_loja,
       string_agg(DISTINCT raw_store, ', ' ORDER BY raw_store) AS lojas
FROM sel;
```

🛑 Esperado:

- `rotulo_fora_do_padrao = 0`;
- `codigo_nao_numerico = 0`;
- `viola_invariante = 0`;
- `agregados_loja_mes_vendedor = 3.742`;
- `codigos = 148`;
- `codigos_em_mais_de_uma_loja = 100` (o ranking continua por loja: a mesma pessoa em duas lojas aparece duas vezes, nunca somada).

```sql
-- Assinatura dos totais por mês × loja da V2 comercial. Comparar com F4d3: devem ser idênticas.
SELECT count(*) AS linhas, sum(registered) AS registros,
       md5(string_agg(concat_ws('|', month, raw_store, registered, cancelled, noncancelled,
                                valor_pago_noncancelled_sum, last_day), ';' ORDER BY month, raw_store)) AS assinatura
FROM hermes_history.monthly_commercial_v2;
```

```sql
-- Mesma assinatura, a partir da soma dos vendedores por mês × loja. Deve ser idêntica à de F4d2.
SELECT count(*) AS linhas, sum(registered) AS registros,
       md5(string_agg(concat_ws('|', month, raw_store, registered, cancelled, noncancelled,
                                valor_pago_noncancelled_sum, last_day), ';' ORDER BY month, raw_store)) AS assinatura
FROM (SELECT month, raw_store, sum(registered) AS registered, sum(cancelled) AS cancelled,
             sum(noncancelled) AS noncancelled, sum(valor_pago_noncancelled_sum)::numeric(18,2) AS valor_pago_noncancelled_sum,
             max(last_day) AS last_day
      FROM hermes_history.monthly_seller_activity_v1 GROUP BY 1, 2) s;
```

🛑 Esperado: `linhas`, `registros` e `assinatura` **idênticos** entre as duas consultas (zero divergência entre a V2 comercial e a soma dos vendedores).

### F4e — Cobertura por loja

```sql
SELECT raw_store, min(month) AS primeiro_mes, max(month) AS ultimo_mes, count(*) AS meses_com_dados,
       max(last_day) AS ultimo_dia, sum(registered) AS registros
FROM hermes_history.monthly_commercial_v2 GROUP BY 1 ORDER BY 1;
```

Esperado, conforme a auditoria:

- seis lojas; ERICK SPORTS e MAGAZINE começam em `2011-04` (os oito registros de 12/04/2011) e a CALCADOS em `2019-07` (confirmado na aplicação de 02/12);
- `SPORTS-(DESATIVADO)` com `ultimo_dia = 2026-06-02`;
- VARIEDADES sem dados em 12/2024 e 01/2025, então `meses_com_dados` dela é menor.

Divergência relevante: reportar.

## 6. Fase 5 — Benchmark com dados reais

São as consultas **exatas** do Hermes (geradas do código do commit), com parâmetros literais. Protocolo:

1. Rodar cada uma **3 vezes** seguidas.
2. Registrar a `Execution Time` de cada execução e as linhas `temp read/written`.
3. Calcular a mediana e o máximo.

Rodar como `postgres` dá o mesmo plano do papel de leitura, porque as views executam com os privilégios do dono. Em produção, o Hermes aplica `statement_timeout` de 5 s.

**B1 — cobertura (leitura diária do keeper)**

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT 'commercial' AS scope,raw_store,month,MAX(last_day) AS last_day FROM hermes_history.monthly_commercial_v2 WHERE month IS NOT NULL GROUP BY raw_store,month UNION ALL SELECT 'products',NULL,month,NULL FROM hermes_history.monthly_product_activity_v1 WHERE month IS NOT NULL GROUP BY month ORDER BY 1,3,2 LIMIT 5000;
```

**B2 — período 2025, grupo**

```sql
EXPLAIN (ANALYZE, BUFFERS)
WITH source_rows AS MATERIALIZED (SELECT month,raw_store,registered,cancelled,noncancelled,valor_pago_noncancelled_sum,last_day FROM hermes_history.monthly_commercial_v2) SELECT SUM(registered)::bigint AS records,SUM(cancelled)::bigint AS cancelled,SUM(noncancelled)::bigint AS noncancelled,SUM(valor_pago_noncancelled_sum)::numeric(18,2) AS amount,MAX(last_day) AS last_day,(SELECT MAX(last_day) FROM source_rows) AS source_last_day,(SELECT MAX(s.last_day) FROM source_rows s WHERE s.raw_store=NULL::text) AS scope_last_day FROM source_rows WHERE (month='2025'::text OR (length('2025'::text)=4 AND LEFT(month,4)='2025'::text)) AND (NULL::text IS NULL OR raw_store=NULL::text);
```

**B3 — período 2025, CALCADOS**

```sql
EXPLAIN (ANALYZE, BUFFERS)
WITH source_rows AS MATERIALIZED (SELECT month,raw_store,registered,cancelled,noncancelled,valor_pago_noncancelled_sum,last_day FROM hermes_history.monthly_commercial_v2) SELECT SUM(registered)::bigint AS records,SUM(cancelled)::bigint AS cancelled,SUM(noncancelled)::bigint AS noncancelled,SUM(valor_pago_noncancelled_sum)::numeric(18,2) AS amount,MAX(last_day) AS last_day,(SELECT MAX(last_day) FROM source_rows) AS source_last_day,(SELECT MAX(s.last_day) FROM source_rows s WHERE s.raw_store='CALCADOS'::text) AS scope_last_day FROM source_rows WHERE (month='2025'::text OR (length('2025'::text)=4 AND LEFT(month,4)='2025'::text)) AND ('CALCADOS'::text IS NULL OR raw_store='CALCADOS'::text);
```

**B4 — período 2026-05, grupo**

```sql
EXPLAIN (ANALYZE, BUFFERS)
WITH source_rows AS MATERIALIZED (SELECT month,raw_store,registered,cancelled,noncancelled,valor_pago_noncancelled_sum,last_day FROM hermes_history.monthly_commercial_v2) SELECT SUM(registered)::bigint AS records,SUM(cancelled)::bigint AS cancelled,SUM(noncancelled)::bigint AS noncancelled,SUM(valor_pago_noncancelled_sum)::numeric(18,2) AS amount,MAX(last_day) AS last_day,(SELECT MAX(last_day) FROM source_rows) AS source_last_day,(SELECT MAX(s.last_day) FROM source_rows s WHERE s.raw_store=NULL::text) AS scope_last_day FROM source_rows WHERE (month='2026-05'::text OR (length('2026-05'::text)=4 AND LEFT(month,4)='2026-05'::text)) AND (NULL::text IS NULL OR raw_store=NULL::text);
```

**B5 — comparação 2024 × 2025, CALCADOS (12 meses)**

```sql
EXPLAIN (ANALYZE, BUFFERS)
WITH source_rows AS MATERIALIZED (SELECT month,raw_store,registered,cancelled,noncancelled,valor_pago_noncancelled_sum,last_day FROM hermes_history.monthly_commercial_v2) SELECT CASE WHEN length('2024'::text)=4 THEN LEFT(month,4) ELSE month END AS label,SUM(registered)::bigint AS records,SUM(cancelled)::bigint AS cancelled,SUM(noncancelled)::bigint AS noncancelled,SUM(valor_pago_noncancelled_sum)::numeric(18,2) AS amount,MAX(last_day) AS last_day,(SELECT MAX(last_day) FROM source_rows) AS source_last_day,(SELECT MAX(s.last_day) FROM source_rows s WHERE s.raw_store='CALCADOS'::text) AS scope_last_day FROM source_rows WHERE (month IN ('2024'::text,'2025'::text) OR (length('2024'::text)=4 AND LEFT(month,4) IN ('2024'::text,'2025'::text))) AND ('CALCADOS'::text IS NULL OR raw_store='CALCADOS'::text) AND (length('2024'::text)<>4 OR RIGHT(month,2)=ANY(ARRAY['01','02','03','04','05','06','07','08','09','10','11','12']::text[])) GROUP BY 1 ORDER BY 1 LIMIT 2;
```

**B6 — ranking de lojas 2025**

```sql
EXPLAIN (ANALYZE, BUFFERS)
WITH source_rows AS MATERIALIZED (SELECT month,raw_store,registered,cancelled,noncancelled,valor_pago_noncancelled_sum,last_day FROM hermes_history.monthly_commercial_v2),filtered AS (SELECT * FROM source_rows WHERE (month='2025'::text OR (length('2025'::text)=4 AND LEFT(month,4)='2025'::text))),source_meta AS (SELECT MAX(last_day) AS source_last_day FROM source_rows),scope_meta AS (SELECT raw_store,MAX(last_day) AS scope_last_day FROM source_rows GROUP BY raw_store) SELECT f.raw_store AS label,SUM(f.registered)::bigint AS records,SUM(f.cancelled)::bigint AS cancelled,SUM(f.noncancelled)::bigint AS noncancelled,SUM(f.valor_pago_noncancelled_sum)::numeric(18,2) AS amount,MAX(f.last_day) AS last_day,source_meta.source_last_day,scope_meta.scope_last_day FROM filtered f JOIN scope_meta USING (raw_store) CROSS JOIN source_meta GROUP BY f.raw_store,source_meta.source_last_day,scope_meta.scope_last_day ORDER BY f.raw_store LIMIT 6;
```

**B7 — vendedores por ticket 2025, grupo**

```sql
EXPLAIN (ANALYZE, BUFFERS)
WITH source_rows AS MATERIALIZED (SELECT * FROM hermes_history.monthly_seller_activity_v1) SELECT raw_store,seller_code,MIN(seller_label) AS seller_label,SUM(registered)::bigint AS records,SUM(cancelled)::bigint AS cancelled,SUM(noncancelled)::bigint AS noncancelled,SUM(valor_pago_noncancelled_sum)::numeric(18,2) AS amount,MAX(last_day) AS last_day,(SELECT MAX(last_day) FROM source_rows) AS source_last_day FROM source_rows WHERE (month='2025'::text OR (length('2025'::text)=4 AND LEFT(month,4)='2025'::text)) AND (NULL::text IS NULL OR raw_store=NULL::text) GROUP BY raw_store,seller_code HAVING SUM(noncancelled)>=10 ORDER BY SUM(valor_pago_noncancelled_sum)/NULLIF(SUM(noncancelled),0) DESC NULLS LAST,raw_store ASC,seller_code ASC LIMIT 10;
```

**B8 — vendedores por registros 2026-05, CALCADOS**

```sql
EXPLAIN (ANALYZE, BUFFERS)
WITH source_rows AS MATERIALIZED (SELECT * FROM hermes_history.monthly_seller_activity_v1) SELECT raw_store,seller_code,MIN(seller_label) AS seller_label,SUM(registered)::bigint AS records,SUM(cancelled)::bigint AS cancelled,SUM(noncancelled)::bigint AS noncancelled,SUM(valor_pago_noncancelled_sum)::numeric(18,2) AS amount,MAX(last_day) AS last_day,(SELECT MAX(last_day) FROM source_rows) AS source_last_day FROM source_rows WHERE (month='2026-05'::text OR (length('2026-05'::text)=4 AND LEFT(month,4)='2026-05'::text)) AND ('CALCADOS'::text IS NULL OR raw_store='CALCADOS'::text) GROUP BY raw_store,seller_code ORDER BY SUM(noncancelled) DESC,raw_store ASC,seller_code ASC LIMIT 10;
```

**B9 — vendedores por valor 2025, grupo**

```sql
EXPLAIN (ANALYZE, BUFFERS)
WITH source_rows AS MATERIALIZED (SELECT * FROM hermes_history.monthly_seller_activity_v1) SELECT raw_store,seller_code,MIN(seller_label) AS seller_label,SUM(registered)::bigint AS records,SUM(cancelled)::bigint AS cancelled,SUM(noncancelled)::bigint AS noncancelled,SUM(valor_pago_noncancelled_sum)::numeric(18,2) AS amount,MAX(last_day) AS last_day,(SELECT MAX(last_day) FROM source_rows) AS source_last_day FROM source_rows WHERE (month='2025'::text OR (length('2025'::text)=4 AND LEFT(month,4)='2025'::text)) AND (NULL::text IS NULL OR raw_store=NULL::text) GROUP BY raw_store,seller_code ORDER BY SUM(valor_pago_noncancelled_sum) DESC,raw_store ASC,seller_code ASC LIMIT 10;
```

Critérios:

| Grupo | Aprova | Não aprova |
| --- | --- | --- |
| Comercial (B1–B6) | máximo ≤ 2.500 ms em todas | qualquer máximo > 2.500 ms: a V2 comercial não é ativada; reportar |
| Vendedores (B7–B9) | máximo ≤ 2.500 ms em todas | 2.500–4.000 ms: vendedores continuam desligados mesmo com a V2 aprovada; > 4.000 ms: reportar como risco de timeout |

O benchmark não aciona rollback: as views ficam inertes enquanto as flags estiverem desligadas.

## 7. Critérios objetivos de aceite

| ID | Critério | Fonte | Bloqueia? |
| --- | --- | --- | --- |
| A1 | Ambiente certo, `postgres` sem superusuário, V2 ausente antes | F0 | 🛑 |
| A2 | Donos `postgres`; sem PUBLIC; matriz "antes" sem exposição | F1a, F1b, F1c | 🛑 |
| A3 | 055 e 056 aplicadas sem erro (bloco de verificação aprovado) | Fase 2 | 🛑 |
| A4 | Views novas: dono `postgres`, `security_barrier`, ACL só dono + `hermes_history_reader=r` | F3a | 🛑 |
| A5 | Contrato de colunas exato, sem coluna pessoal | F3b | 🛑 |
| A6 | Matriz "depois" = "antes" + SELECT do leitor e do login nas views novas; `anon` / `authenticated` / `service_role` / PUBLIC sem nada | F1b, F1c, (F3c) | 🛑 |
| A7 | V1 e produtos preservados (definição, ACL, opções, dono, checksum); papéis inalterados; só duas views novas no schema | F1d, F1e, F1f, F1j | 🛑 |
| A8 | V1 × V2: zero divergências no período comum | F4a | 🛑 |
| A9 | V2 = tabela bruta pela regra (439.722); 85 meses; nada na lacuna; invariantes 0 | F1g, F4c | 🛑 |
| A10 | Vendedores: rótulo `Código <código>`, códigos numéricos, invariante 0, assinatura = comercial | F4d1–F4d3 | 🛑 para vendedores |
| A11 | Comercial: máximo ≤ 2.500 ms (B1–B6) | Fase 5 | Para ativar a V2 |
| A12 | Vendedores: máximo ≤ 2.500 ms (B7–B9) | Fase 5 | Para ativar vendedores |

- **A1 a A9 aprovados:** views aplicadas e prontas para uma aprovação específica de ativação da V2 (staging).
- **A10 e A12:** condições adicionais para ativar os vendedores.

## 8. Rollback

Se 057–059 estiverem aplicadas (existe `hermes_history.source_change_log` ou `hermes_history.monthly_commercial_v2_live`), rodar **antes** os rollbacks de 059, 058 e 057, nessa ordem (procedimento `HERMES_BI_AGGREGATES_PRODUCTION_APPLICATION.md`, G9). O SQL abaixo, sozinho, apagaria só as views do contrato.

Acionar **imediatamente** se A4, A5, A6, A7 ou A8 reprovarem depois da aplicação. Se A9 ou A10 reprovarem, reportar antes; a decisão é humana. As flags estão desligadas, então o Hermes não depende das views novas.

```sql
-- Rollback das views novas. Pré-condição: flags V2/vendedores DESLIGADAS no Hermes (são, nesta etapa).
-- RESTRICT (padrão): se algo depender das views, o DROP falha e nada é removido.
BEGIN;
DROP VIEW IF EXISTS hermes_history.monthly_seller_activity_v1;
DROP VIEW IF EXISTS hermes_history.monthly_commercial_v2;
COMMIT;
```

Depois do rollback:

- rodar F0 (`v2` e `vendedores` vazios);
- F1j (lista igual à de antes);
- F1d e F1e (idênticos aos de antes);
- F1b (idêntica à de antes).

No ensaio, retrato, checksum, matriz e papéis voltaram idênticos, e a reaplicação depois do rollback funcionou.

Se um dia as flags forem ligadas, a ordem do rollback passa a ser:

1. remover as flags V2 e de vendedores;
2. reiniciar o Hermes;
3. conferir que a V1 responde;
4. só então rodar o SQL acima.

## 9. Relatório a devolver

```text
Execução 055/056 — data/hora (UTC), executor, commit e sha256 conferidos
Fase 0: <saída>                                  A1: OK/FALHA
Fase 1: F1a..F1j <saídas, retratos registrados>   A2: OK/FALHA
Fase 2: 055 <ok/erro>, 056 <ok/erro>              A3: OK/FALHA
Fase 3: F3a, F3b, F1b(depois), F1c, F3c(ou n/a), F1d/F1e/F1f/F1j(depois)
                                                  A4..A7: OK/FALHA (diferenças, se houver)
Fase 4: F4a, F4c, F4d1, F4d2=F4d3?, F4e          A8..A10: OK/FALHA
Fase 5: B1..B9 (3 tempos, mediana, máx, temp)     A11, A12: OK/FALHA
Rollback: não acionado / acionado (motivo, saídas pós-rollback)
Flags V2/vendedores: DESLIGADAS (confirmar)
```

## 10. Referência do ensaio (PostgreSQL descartável no molde do Supabase)

- Fase 1: F1a–F1j conforme o esperado. F1g: 437.354 linhas, 2 sem data, 437.352 entram na V2.
- **A versão mergeada (`95d9897`), sob o pior caso de privilégios padrão:** `service_role=arwdDxt` nas views novas e nenhum `security_barrier`. A versão revisada sai com ACL `{dono=arwdDxt, hermes_history_reader=r}` e `{security_barrier=true}`.
- Papel inesperado nos privilégios padrão: a 055 aborta com `concessão inesperada na ACL` e nada é criado.
- Fase 3:
  - F3a, F3b, F1b e F1c conforme o esperado;
  - F3c passou e falhou quando devia (leitor com acesso indevido à tabela bruta ou com CREATE no schema);
  - F1d, F1e e F1f idênticos aos de antes.
- Fase 4: F4a com zero divergências (108 = 108 linhas); F4c e F4d conforme o esperado; assinaturas F4d2 = F4d3.
- Fase 5 (437 mil linhas):
  - B1–B6: 0,76–1,61 s;
  - B7–B9: 1,48–2,04 s.

  O Supabase isolado da PR #588 mediu cerca de 1,1× o CI, e o CI cerca de 1,6× este ensaio.
- Fase 8: rollback e reaplicação funcionaram; retrato, checksum, matriz e papéis voltaram idênticos.

## Apêndice A — SQL das migrations (cópia gerada dos arquivos do Git)

### A.1 `platform/migrations/hermes/055_create_monthly_commercial_v2.sql` (sha256 `a19cfd46c33edb5fd556c80904c125b9335ae56804937f92e30c9d05dc3aa89e`)

```sql
-- Hermes business intelligence: auditable monthly commercial aggregate V2.
-- Structural/read-only migration. It does not replace the existing V1 view.
-- Apply only in an isolated, reviewed database environment.
BEGIN;

CREATE SCHEMA IF NOT EXISTS hermes_history;
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hermes_history_reader') THEN
    CREATE ROLE hermes_history_reader NOLOGIN NOINHERIT;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'hermes_history_reader'
      AND (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole
        OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'hermes_history_reader com atributos inesperados';
  END IF;
END
$role$;
REVOKE ALL ON SCHEMA hermes_history FROM PUBLIC;

-- security_barrier, like the existing V1 and product views: predicates of a
-- caller never run before the view's own filters (store allowlist, dates).
CREATE VIEW hermes_history.monthly_commercial_v2 WITH (security_barrier = true) AS
WITH raw AS MATERIALIZED (
  SELECT
    NULLIF(btrim(data_da_venda::text), '') AS date_text,
    NULLIF(btrim(lojaorigem::text), '') AS raw_store,
    lower(NULLIF(btrim(cancelado::text), '')) AS cancelled_text,
    NULLIF(btrim(valor_pago::text), '') AS paid_text
  FROM softcom_import.cadastro_de_vendas
),
-- Parse each distinct imported date once, not once per sale/aggregate.
-- MATERIALIZED is query-local evaluation, not a persisted materialized view.
normalized AS MATERIALIZED (
  SELECT date_text,
    CASE
      WHEN date_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([ T].*)?$'
        THEN replace(left(date_text, 10), '-', '')
      WHEN date_text ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}([ T].*)?$'
        THEN substr(date_text, 7, 4) || substr(date_text, 4, 2) || substr(date_text, 1, 2)
      ELSE NULL
    END AS ymd
  FROM (SELECT DISTINCT date_text FROM raw WHERE date_text IS NOT NULL) dates
),
parts AS (
  SELECT date_text, ymd,
    NULLIF(substr(ymd, 1, 4), '')::int AS year_number,
    NULLIF(substr(ymd, 5, 2), '')::int AS month_number,
    NULLIF(substr(ymd, 7, 2), '')::int AS day_number
  FROM normalized
),
parsed AS MATERIALIZED (
  SELECT date_text,
    CASE
      WHEN ymd IS NULL THEN NULL::date
      WHEN year_number NOT BETWEEN 2000 AND extract(year FROM current_date)::int THEN NULL::date
      WHEN month_number NOT BETWEEN 1 AND 12 THEN NULL::date
      WHEN day_number NOT BETWEEN 1 AND extract(day FROM (
        make_date(year_number, month_number, 1) + interval '1 month' - interval '1 day'
      ))::int THEN NULL::date
      WHEN make_date(year_number, month_number, day_number) > current_date THEN NULL::date
      ELSE make_date(year_number, month_number, day_number)
    END AS sale_day
  FROM parts
),
valid AS (
  SELECT
    sale_day,
    raw_store,
    coalesce(cancelled_text IN ('true', '1', 'sim', 's'), false) AS cancelled,
    CASE
      WHEN paid_text IS NULL THEN 0::numeric
      WHEN paid_text ~ '^-?[0-9]+([.,][0-9]{1,2})?$'
        THEN replace(paid_text, ',', '.')::numeric
      ELSE NULL
    END AS paid_amount
  FROM raw JOIN parsed USING (date_text)
  WHERE sale_day IS NOT NULL
    AND raw_store IN (
      'CALCADOS',
      'SIRINHAEM',
      'MAGAZINE',
      'SPORTS-(DESATIVADO)',
      'ERICK SPORTS',
      'VARIEDADES'
    )
)
SELECT
  to_char(date_trunc('month', sale_day), 'YYYY-MM')::text AS month,
  raw_store::text AS raw_store,
  count(*)::bigint AS registered,
  count(*) FILTER (WHERE cancelled)::bigint AS cancelled,
  count(*) FILTER (WHERE NOT cancelled)::bigint AS noncancelled,
  coalesce(sum(paid_amount) FILTER (WHERE NOT cancelled), 0)::numeric(18,2)
    AS valor_pago_noncancelled_sum,
  max(to_char(sale_day, 'YYYY-MM-DD'))::text AS last_day
FROM valid
GROUP BY 1, 2;

COMMENT ON VIEW hermes_history.monthly_commercial_v2 IS
  'Hermes contract: month x raw_store; valid real dates only; valor_pago from noncancelled records; six raw store codes; no invented months.';

REVOKE ALL ON hermes_history.monthly_commercial_v2 FROM PUBLIC;
REVOKE ALL ON SCHEMA softcom_import FROM hermes_history_reader;
REVOKE ALL ON TABLE softcom_import.cadastro_de_vendas FROM hermes_history_reader;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON hermes_history.monthly_commercial_v2 FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON hermes_history.monthly_commercial_v2 FROM authenticated';
  END IF;
  -- Supabase default privileges may grant new relations to service_role too.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'REVOKE ALL ON hermes_history.monthly_commercial_v2 FROM service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hermes_history_reader') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA hermes_history TO hermes_history_reader';
    EXECUTE 'GRANT SELECT ON hermes_history.monthly_commercial_v2 TO hermes_history_reader';
  END IF;
END
$grants$;

-- Final check inside the same transaction: anything unexpected aborts it,
-- so a wrong ACL, owner or option is never committed.
DO $verify$
DECLARE
  v CONSTANT regclass := 'hermes_history.monthly_commercial_v2'::regclass;
  reader CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = 'hermes_history_reader');
BEGIN
  IF (SELECT relowner FROM pg_class WHERE oid = v) <>
     (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'monthly_commercial_v2: dono diferente do papel que aplica';
  END IF;
  IF NOT coalesce((SELECT 'security_barrier=true' = ANY (reloptions) FROM pg_class WHERE oid = v), false) THEN
    RAISE EXCEPTION 'monthly_commercial_v2: security_barrier ausente';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = v AND a.grantee <> c.relowner
      AND (a.grantee <> reader OR a.privilege_type <> 'SELECT' OR a.is_grantable)
  ) THEN
    RAISE EXCEPTION 'monthly_commercial_v2: concessão inesperada na ACL (só o dono e SELECT para hermes_history_reader)';
  END IF;
  IF NOT has_table_privilege('hermes_history_reader', v, 'SELECT') THEN
    RAISE EXCEPTION 'monthly_commercial_v2: hermes_history_reader sem SELECT';
  END IF;
  IF has_table_privilege('hermes_history_reader', 'softcom_import.cadastro_de_vendas', 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
END
$verify$;

-- Rollback (manual, reviewed, never part of the forward migration):
-- 1. Remove the V2 source variables and restart Hermes.
-- 2. Drop only this new view:
--    DROP VIEW IF EXISTS hermes_history.monthly_commercial_v2;

COMMIT;
```

### A.2 `platform/migrations/hermes/056_create_monthly_seller_activity_v1.sql` (sha256 `1be2f3d5f689b33f3b3d26ee1aa21eeea321e2ec892cb73a1cf8c2be75e119d3`)

```sql
-- Hermes business intelligence: monthly seller activity V1.
-- Structural/read-only migration. Seller ranking remains opt-in in runtime.
-- Apply only in an isolated, reviewed database environment.
BEGIN;

CREATE SCHEMA IF NOT EXISTS hermes_history;
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hermes_history_reader') THEN
    CREATE ROLE hermes_history_reader NOLOGIN NOINHERIT;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'hermes_history_reader'
      AND (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole
        OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'hermes_history_reader com atributos inesperados';
  END IF;
END
$role$;
REVOKE ALL ON SCHEMA hermes_history FROM PUBLIC;

-- security_barrier, like the existing V1 and product views: predicates of a
-- caller never run before the view's own filters (store allowlist, dates).
CREATE VIEW hermes_history.monthly_seller_activity_v1 WITH (security_barrier = true) AS
WITH raw AS MATERIALIZED (
  SELECT
    NULLIF(btrim(data_da_venda::text), '') AS date_text,
    NULLIF(btrim(lojaorigem::text), '') AS raw_store,
    NULLIF(btrim(vendedor::text), '') AS seller_code,
    lower(NULLIF(btrim(cancelado::text), '')) AS cancelled_text,
    NULLIF(btrim(valor_pago::text), '') AS paid_text
  FROM softcom_import.cadastro_de_vendas
),
-- Parse each distinct imported date once, not once per sale/aggregate.
-- MATERIALIZED is query-local evaluation, not a persisted materialized view.
normalized AS MATERIALIZED (
  SELECT date_text,
    CASE
      WHEN date_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([ T].*)?$'
        THEN replace(left(date_text, 10), '-', '')
      WHEN date_text ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}([ T].*)?$'
        THEN substr(date_text, 7, 4) || substr(date_text, 4, 2) || substr(date_text, 1, 2)
      ELSE NULL
    END AS ymd
  FROM (SELECT DISTINCT date_text FROM raw WHERE date_text IS NOT NULL) dates
),
parts AS (
  SELECT date_text, ymd,
    NULLIF(substr(ymd, 1, 4), '')::int AS year_number,
    NULLIF(substr(ymd, 5, 2), '')::int AS month_number,
    NULLIF(substr(ymd, 7, 2), '')::int AS day_number
  FROM normalized
),
parsed AS MATERIALIZED (
  SELECT date_text,
    CASE
      WHEN ymd IS NULL THEN NULL::date
      WHEN year_number NOT BETWEEN 2000 AND extract(year FROM current_date)::int THEN NULL::date
      WHEN month_number NOT BETWEEN 1 AND 12 THEN NULL::date
      WHEN day_number NOT BETWEEN 1 AND extract(day FROM (
        make_date(year_number, month_number, 1) + interval '1 month' - interval '1 day'
      ))::int THEN NULL::date
      WHEN make_date(year_number, month_number, day_number) > current_date THEN NULL::date
      ELSE make_date(year_number, month_number, day_number)
    END AS sale_day
  FROM parts
),
valid AS (
  SELECT
    sale_day,
    raw_store,
    seller_code,
    coalesce(cancelled_text IN ('true', '1', 'sim', 's'), false) AS cancelled,
    CASE
      WHEN paid_text IS NULL THEN 0::numeric
      WHEN paid_text ~ '^-?[0-9]+([.,][0-9]{1,2})?$'
        THEN replace(paid_text, ',', '.')::numeric
      ELSE NULL
    END AS paid_amount
  FROM raw JOIN parsed USING (date_text)
  WHERE sale_day IS NOT NULL
    AND raw_store IN (
      'CALCADOS',
      'SIRINHAEM',
      'MAGAZINE',
      'SPORTS-(DESATIVADO)',
      'ERICK SPORTS',
      'VARIEDADES'
    )
    AND seller_code ~ '^[0-9]+$'
)
SELECT
  to_char(date_trunc('month', sale_day), 'YYYY-MM')::text AS month,
  raw_store::text AS raw_store,
  seller_code::text AS seller_code,
  ('Código ' || seller_code)::text AS seller_label,
  count(*)::bigint AS registered,
  count(*) FILTER (WHERE cancelled)::bigint AS cancelled,
  count(*) FILTER (WHERE NOT cancelled)::bigint AS noncancelled,
  coalesce(sum(paid_amount) FILTER (WHERE NOT cancelled), 0)::numeric(18,2)
    AS valor_pago_noncancelled_sum,
  max(to_char(sale_day, 'YYYY-MM-DD'))::text AS last_day
FROM valid
GROUP BY 1, 2, 3, 4;

COMMENT ON VIEW hermes_history.monthly_seller_activity_v1 IS
  'Hermes contract: month x raw_store x seller_code; seller_label is exactly Código + code; no names or cross-store identity inferred.';

REVOKE ALL ON hermes_history.monthly_seller_activity_v1 FROM PUBLIC;
REVOKE ALL ON SCHEMA softcom_import FROM hermes_history_reader;
REVOKE ALL ON TABLE softcom_import.cadastro_de_vendas FROM hermes_history_reader;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON hermes_history.monthly_seller_activity_v1 FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON hermes_history.monthly_seller_activity_v1 FROM authenticated';
  END IF;
  -- Supabase default privileges may grant new relations to service_role too.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'REVOKE ALL ON hermes_history.monthly_seller_activity_v1 FROM service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hermes_history_reader') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA hermes_history TO hermes_history_reader';
    EXECUTE 'GRANT SELECT ON hermes_history.monthly_seller_activity_v1 TO hermes_history_reader';
  END IF;
END
$grants$;

-- Final check inside the same transaction: anything unexpected aborts it,
-- so a wrong ACL, owner or option is never committed.
DO $verify$
DECLARE
  v CONSTANT regclass := 'hermes_history.monthly_seller_activity_v1'::regclass;
  reader CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = 'hermes_history_reader');
BEGIN
  IF (SELECT relowner FROM pg_class WHERE oid = v) <>
     (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'monthly_seller_activity_v1: dono diferente do papel que aplica';
  END IF;
  IF NOT coalesce((SELECT 'security_barrier=true' = ANY (reloptions) FROM pg_class WHERE oid = v), false) THEN
    RAISE EXCEPTION 'monthly_seller_activity_v1: security_barrier ausente';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = v AND a.grantee <> c.relowner
      AND (a.grantee <> reader OR a.privilege_type <> 'SELECT' OR a.is_grantable)
  ) THEN
    RAISE EXCEPTION 'monthly_seller_activity_v1: concessão inesperada na ACL (só o dono e SELECT para hermes_history_reader)';
  END IF;
  IF NOT has_table_privilege('hermes_history_reader', v, 'SELECT') THEN
    RAISE EXCEPTION 'monthly_seller_activity_v1: hermes_history_reader sem SELECT';
  END IF;
  IF has_table_privilege('hermes_history_reader', 'softcom_import.cadastro_de_vendas', 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
END
$verify$;

-- Rollback (manual, reviewed, never part of the forward migration):
-- 1. Remove HERMES_HISTORY_SELLER_ENABLED and HERMES_HISTORY_SELLER_VIEW, then restart Hermes.
-- 2. Drop only this new view:
--    DROP VIEW IF EXISTS hermes_history.monthly_seller_activity_v1;

COMMIT;
```
