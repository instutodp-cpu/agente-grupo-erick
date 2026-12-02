# Hermes — aplicação em produção dos agregados persistentes (057)

Procedimento para a **frente do ChatGPT** executar no Supabase de produção
(`softcom-grupo-erick`, `yxmdrrwqxwzsdgcgskrm`, PostgreSQL 17), conectada como
`postgres` (não superusuário), **depois** de 055 e 056 (aplicadas em 02/12).

Desenho, diagnóstico e comparação das alternativas:
`HERMES_BI_PERSISTENT_AGGREGATES.md`.

Este procedimento cobre:

- pré-validação (retrato "antes");
- aplicação da 057 e primeira atualização;
- permissões, isolamento e preservação da V1;
- reconciliação exata;
- benchmark real B1–B9 com critérios de aceite;
- operação e rollback.

**Fora deste procedimento:**

- ligar `HERMES_HISTORY_COMMERCIAL_VIEW`, `HERMES_HISTORY_SELLER_ENABLED` ou `HERMES_HISTORY_SELLER_VIEW`;
- reiniciar o Hermes ou fazer deploy;
- mudar permissões além do que a 057 faz;
- aumentar timeouts, `work_mem` ou limites da sessão;
- importar dados, mexer na tabela bruta, na V1, no crediário, no Linx ou na VPS.

Todo o SQL abaixo foi executado, na mesma ordem, num PostgreSQL descartável com
uma massa no formato da produção:

- 439.722 registros elegíveis, 85 meses, 400 agregados comerciais;
- heap de 360 MB, `work_mem` de 2184 kB e `jit` desligado;
- os blocos temporários do B1–B9 ficaram a cerca de 90% dos medidos em produção.

Os resultados de referência estão na seção 11.

## 0. Regras de execução

1. Executar **somente** o SQL deste documento, na ordem, e registrar a saída de cada passo no relatório (seção 10).
2. **Parar no primeiro critério bloqueador reprovado** (marcado 🛑). Depois da aplicação, uma reprovação de segurança, preservação ou reconciliação aciona o rollback (seção 9).
3. Só três passos escrevem:
   - G2, a aplicação da 057;
   - G3, a primeira atualização;
   - G9, o rollback, só se acionado.

   Todo o resto é somente leitura.
4. Se alguma consulta atingir o limite de tempo da sessão, **não aumentar o limite**: registrar e reportar. As consultas de G1 e G5 que leem as views ao vivo levam alguns segundos, como as da aplicação de 02/12.
5. **Fonte do SQL:** os arquivos do Git (`platform/migrations/hermes/`) no commit informado na entrega. O apêndice A é uma cópia gerada desses arquivos. Conferir o sha256:
   - `057_persist_history_aggregates.sql` → `82f64d53118b874b7d8fcb1cc647074535862cd52bcfd1822ae0fac0e96c1e14`
   - `rollback/057_restore_live_history_views.sql` → `cd372fd1d7797e26ec97ec40a90c0c9521d20a4cf51b15879a779df0cf33a0f6`
6. As flags V2 e de vendedores continuam **desligadas** do começo ao fim.

### O que a 057 faz

| Passo | Efeito |
| --- | --- |
| Renomeia as views de 055/056 para `*_live` | Mesmo OID, definição, opções e dono. **Nenhuma linha de SQL de 055/056 muda.** O leitor perde o `SELECT` nelas: só o dono as lê |
| Cria `monthly_commercial_v2_snapshot` e `monthly_seller_activity_v1_snapshot` | Tabelas com as linhas exatas das views ao vivo, mesmas colunas e tipos. RLS ligada sem política; só o dono |
| Cria `history_aggregate_refresh` e a view `history_aggregate_status` | Registram de que estado da fonte o retrato foi tirado; a view diz se ele ainda vale (`fresh`). Só o dono |
| Recria `monthly_commercial_v2` e `monthly_seller_activity_v1` | Mesmos nomes e colunas do contrato. Respondem com o retrato enquanto `fresh = true` e com a view ao vivo caso contrário. `security_barrier`, `SELECT` só para `hermes_history_reader` |
| Cria `refresh_history_aggregates()` | Refaz os dois retratos numa transação. Só o dono executa; sem `SECURITY DEFINER` |

Até a primeira atualização (G3), nada muda para o leitor: a guarda responde com as views ao vivo.

## 1. Fase G0 — Identificação (bloqueador)

```sql
SELECT current_database() AS banco, current_user AS papel,
       (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superusuario,
       current_setting('server_version') AS versao,
       current_setting('track_counts') AS track_counts,
       current_setting('transaction_isolation') AS isolamento,
       to_regclass('hermes_history.monthly_commercial_v2') AS v2,
       to_regclass('hermes_history.monthly_seller_activity_v1') AS vendedores,
       to_regclass('hermes_history.monthly_commercial_v2_live') AS v2_live,
       to_regclass('hermes_history.history_aggregate_refresh') AS controle_057,
       to_regclass('hermes_history.monthly_commercial_2025_2026_v1') AS v1,
       to_regclass('hermes_history.monthly_product_activity_v1') AS produtos;
```

🛑 Esperado:

- `papel = postgres`, `superusuario = false`, versão 17.x;
- `track_counts = on` e `isolamento = read committed`;
- `v2`, `vendedores`, `v1` e `produtos` preenchidos;
- `v2_live` e `controle_057` **vazios** (a 057 ainda não foi aplicada).

Se `v2_live` ou `controle_057` existirem, parar e reportar: não reaplicar por cima.

## 2. Fase G1 — Pré-validação (retrato "antes")

### G1a — Views do contrato hoje (055/056 aplicadas)

```sql
-- Identidade das views de 055/056. Comparar em G4c (elas viram *_live) e após um rollback (G9).
SELECT c.relname, c.oid::bigint AS oid, pg_get_userbyid(c.relowner) AS dono, c.reloptions::text AS opcoes,
       c.relacl::text AS acl, md5(pg_get_viewdef(c.oid, true)) AS definicao_md5
FROM pg_class c
WHERE c.oid IN ('hermes_history.monthly_commercial_v2'::regclass, 'hermes_history.monthly_seller_activity_v1'::regclass)
ORDER BY 1;
```

🛑 Esperado:

- duas linhas com `dono = postgres` e `opcoes = {security_barrier=true}`;
- `acl = {postgres=arwdDxt/postgres,hermes_history_reader=r/postgres}`.

No PostgreSQL 17 o dono aparece como `postgres=arwdDxtm/postgres`. O `m` é o privilégio MAINTAIN, que o dono sempre tem, e vale o mesmo em todo este procedimento.

Registrar `oid` e `definicao_md5`.

### G1b — V1 e produtos (comparar em G4f e G9)

```sql
SELECT c.oid::regclass AS view, pg_get_userbyid(c.relowner) AS dono, c.reloptions::text AS opcoes,
       c.relacl::text AS acl, md5(pg_get_viewdef(c.oid, true)) AS definicao_md5
FROM pg_class c
WHERE c.oid IN ('hermes_history.monthly_commercial_2025_2026_v1'::regclass,
                'hermes_history.monthly_product_activity_v1'::regclass)
ORDER BY 1;
```

```sql
-- Checksum dos dados da V1. Esperado (02/12): fa990013048e6881a524f8c161bcc84b.
SELECT count(*) AS linhas, sum(registered) AS registros, max(last_day) AS ultimo_dia,
       md5(string_agg(concat_ws('|', month, raw_store, registered, cancelled, noncancelled,
                                valor_pago_noncancelled_sum, last_day), ';' ORDER BY month, raw_store)) AS checksum
FROM hermes_history.monthly_commercial_2025_2026_v1;
```

Registrar as saídas.

### G1c — Assinaturas ao vivo (referência da reconciliação)

```sql
-- Assinatura comercial e soma dos vendedores, das views ao vivo (055/056). Cada view é calculada uma vez.
-- Esperado (02/12): linhas 400 e 3.742; as duas assinaturas = 7e199fc5fbf3c1ad18fd2ea3cb7b16a4.
WITH c AS MATERIALIZED (SELECT * FROM hermes_history.monthly_commercial_v2),
     s AS MATERIALIZED (SELECT * FROM hermes_history.monthly_seller_activity_v1),
     r AS (SELECT month, raw_store, sum(registered) AS registered, sum(cancelled) AS cancelled,
                  sum(noncancelled) AS noncancelled, sum(valor_pago_noncancelled_sum)::numeric(18,2) AS valor_pago_noncancelled_sum,
                  max(last_day) AS last_day
           FROM s GROUP BY 1, 2)
SELECT (SELECT count(*) FROM c) AS linhas_comercial, (SELECT count(*) FROM s) AS linhas_vendedores,
       (SELECT md5(string_agg(concat_ws('|', month, raw_store, registered, cancelled, noncancelled,
                                        valor_pago_noncancelled_sum, last_day), ';' ORDER BY month, raw_store)) FROM c) AS assinatura_comercial,
       (SELECT md5(string_agg(concat_ws('|', month, raw_store, registered, cancelled, noncancelled,
                                        valor_pago_noncancelled_sum, last_day), ';' ORDER BY month, raw_store)) FROM r) AS assinatura_vendedores;
```

🛑 Esperado: `assinatura_comercial = assinatura_vendedores`.

Se forem diferentes de `7e199fc5fbf3c1ad18fd2ea3cb7b16a4`, os dados mudaram desde 02/12 (houve importação). Nesse caso, reportar e usar os valores registrados aqui como referência daqui em diante.

### G1d — Privilégios, papéis e inventário

```sql
-- Matriz efetiva (inclui herança e PUBLIC). Rodar de novo em G4d.
SELECT r.papel, o.objeto,
       CASE WHEN o.tipo = 'schema' THEN has_schema_privilege(r.papel, o.objeto, 'USAGE')
            WHEN o.tipo = 'funcao' THEN has_function_privilege(r.papel, o.objeto, 'EXECUTE')
            ELSE has_table_privilege(r.papel, o.objeto, 'SELECT') END AS leitura_ou_execucao,
       CASE WHEN o.tipo = 'schema' THEN has_schema_privilege(r.papel, o.objeto, 'CREATE')
            WHEN o.tipo = 'funcao' THEN false
            ELSE has_table_privilege(r.papel, o.objeto, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') END AS escrita
FROM (VALUES ('hermes_history_reader'), ('hermes_history_login'), ('anon'), ('authenticated'), ('service_role')) r(papel)
CROSS JOIN (VALUES ('schema', 'hermes_history'), ('schema', 'softcom_import'),
                   ('tabela', 'softcom_import.cadastro_de_vendas'),
                   ('tabela', 'hermes_history.monthly_commercial_2025_2026_v1'),
                   ('tabela', 'hermes_history.monthly_product_activity_v1'),
                   ('tabela', 'hermes_history.monthly_commercial_v2'),
                   ('tabela', 'hermes_history.monthly_seller_activity_v1'),
                   ('tabela', 'hermes_history.monthly_commercial_v2_live'),
                   ('tabela', 'hermes_history.monthly_seller_activity_v1_live'),
                   ('tabela', 'hermes_history.monthly_commercial_v2_snapshot'),
                   ('tabela', 'hermes_history.monthly_seller_activity_v1_snapshot'),
                   ('tabela', 'hermes_history.history_aggregate_refresh'),
                   ('tabela', 'hermes_history.history_aggregate_status'),
                   ('funcao', 'hermes_history.refresh_history_aggregates()')) o(tipo, objeto)
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.papel)
  AND (o.tipo = 'schema'
       OR (o.tipo = 'tabela' AND to_regclass(o.objeto) IS NOT NULL)
       OR (o.tipo = 'funcao' AND to_regprocedure(o.objeto) IS NOT NULL))
ORDER BY 1, 2;
```

🛑 Esperado antes da aplicação (o mesmo de 02/12):

- `hermes_history_reader` e `hermes_history_login`: `leitura_ou_execucao = true` só em `hermes_history`, V1, produtos e nas duas views do contrato;
- `false` em `softcom_import` e na tabela bruta;
- `escrita = false` em tudo;
- `anon`, `authenticated` e `service_role`: `false` em tudo.

```sql
-- Concessões a PUBLIC no schema do histórico, na tabela bruta e nas funções do schema. Esperado: nenhuma linha.
SELECT n.nspname AS objeto, a.privilege_type FROM pg_namespace n, aclexplode(n.nspacl) a
WHERE n.nspname IN ('hermes_history', 'softcom_import') AND a.grantee = 0
UNION ALL
SELECT c.oid::regclass::text, a.privilege_type FROM pg_class c, aclexplode(c.relacl) a
WHERE a.grantee = 0 AND (c.relnamespace = 'hermes_history'::regnamespace
                         OR c.oid = 'softcom_import.cadastro_de_vendas'::regclass)
UNION ALL
SELECT p.oid::regprocedure::text, coalesce(a.privilege_type, 'EXECUTE (padrão)')
FROM pg_proc p LEFT JOIN LATERAL aclexplode(p.proacl) a ON true
WHERE p.pronamespace = 'hermes_history'::regnamespace AND (p.proacl IS NULL OR a.grantee = 0);
```

🛑 Esperado: nenhuma linha.

```sql
-- Privilégios padrão de quem aplica (informativo: a 057 revoga o que eles concederem e o bloco final recusa sobras).
SELECT coalesce(n.nspname, '(todos os schemas)') AS schema, d.defaclobjtype::text AS tipo, d.defaclacl::text AS acl
FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  AND (d.defaclnamespace = 0 OR n.nspname = 'hermes_history')
ORDER BY 1, 2;
```

```sql
-- Papéis do histórico e membros do leitor (comparar em G4f).
SELECT r.rolname, r.rolcanlogin, r.rolinherit, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication,
       r.rolbypassrls, coalesce(r.rolconfig::text, '(nenhuma)') AS configuracao,
       (SELECT string_agg(m.rolname || ' set=' || a.set_option, ', ' ORDER BY m.rolname)
        FROM pg_auth_members a JOIN pg_roles m ON m.oid = a.member WHERE a.roleid = r.oid) AS membros
FROM pg_roles r WHERE r.rolname IN ('hermes_history_reader', 'hermes_history_login') ORDER BY 1;
```

Esperado: `hermes_history_reader` com todos os atributos `false`, membros `hermes_history_login` e `postgres`. Registrar o `set` do `postgres`: ele decide G4e.

```sql
-- Inventário do schema (comparar em G4f).
SELECT c.relname, c.relkind::text, pg_get_userbyid(c.relowner) AS dono
FROM pg_class c WHERE c.relnamespace = 'hermes_history'::regnamespace
UNION ALL
SELECT p.oid::regprocedure::text, 'função', pg_get_userbyid(p.proowner)
FROM pg_proc p WHERE p.pronamespace = 'hermes_history'::regnamespace
ORDER BY 1;
```

Registrar a lista.

```sql
-- Contadores que a guarda de atualidade compara (informativo; não exigem privilégio na tabela bruta).
SELECT pg_relation_filenode('softcom_import.cadastro_de_vendas'::regclass) AS filenode,
       pg_stat_get_tuples_inserted('softcom_import.cadastro_de_vendas'::regclass) AS inseridos,
       pg_stat_get_tuples_updated('softcom_import.cadastro_de_vendas'::regclass) AS atualizados,
       pg_stat_get_tuples_deleted('softcom_import.cadastro_de_vendas'::regclass) AS apagados,
       current_setting('stats_fetch_consistency') AS consistencia,
       has_function_privilege('hermes_history_reader', 'pg_catalog.pg_stat_get_tuples_inserted(oid)', 'EXECUTE') AS leitor_executa;
```

🛑 Esperado: `leitor_executa = true`. Os contadores só precisam existir. Não é preciso que sejam iguais ao total de linhas: eles contam desde o último reset das estatísticas.

## 3. Fase G2 — Aplicação da 057 (escrita)

Pré-condições:

- G0 e G1 aprovados;
- flags V2 e de vendedores **desligadas**;
- retratos G1a–G1d registrados;
- nenhuma importação em andamento em `softcom_import.cadastro_de_vendas`.

1. Aplicar o conteúdo **exato** de `platform/migrations/hermes/057_persist_history_aggregates.sql` (apêndice A.1), como `postgres`, numa única transação:
   - **Com `apply_migration` do Supabase MCP:** usar o nome `057_persist_history_aggregates`. Se a ferramenta recusar `BEGIN;` / `COMMIT;` por já abrir a própria transação, remover **somente** essas duas linhas.
   - **Com o SQL Editor:** colar o arquivo inteiro.
2. Rodar G0 de novo: `v2_live` e `controle_057` agora preenchidos.

🛑 Qualquer erro aborta a transação e nada fica gravado. As views de 055/056 continuam como estavam. Possíveis mensagens:

- `track_counts desligado ...`;
- `views 055/056 ausentes, com outro dono ou sem security_barrier`;
- `057 já aplicada ...`;
- `hermes_history_reader com atributos inesperados`;
- `057: concessão inesperada na ACL ...`;
- `057: security_barrier ausente`;
- `057: RLS desligada ...`;
- `057: dono diferente ...`;
- `057: colunas de ... diferentes das da view aplicada`;
- `057: o leitor não executa as funções de estatística ...`;
- `... acesso à tabela bruta`;
- `lock timeout`: alguém lia ou alterava as views naquele instante. Repetir uma vez; se falhar de novo, reportar.

Registrar a mensagem e parar.

## 4. Fase G3 — Primeira atualização (escrita)

```sql
-- Refaz os dois retratos numa transação (o padrão READ COMMITTED da sessão). Leitores nunca são bloqueados.
SELECT * FROM hermes_history.refresh_history_aggregates();
```

🛑 Esperado:

- `commercial_rows = 400` e `seller_rows = 3742` (ou os valores de G1c);
- `last_included_day = 2026-06-08`;
- `next_change_key` vazio (não há data futura na fonte);
- `commercial_signature` e `seller_rollup_signature` **iguais às de G1c** (`7e199fc5fbf3c1ad18fd2ea3cb7b16a4`, se a fonte não mudou).

No ensaio a atualização levou cerca de 3,7 s. Em produção, espere algo entre 10 e 30 s.

Se aparecer `a tabela de vendas mudou durante a atualização`: houve escrita na fonte durante a atualização. Nada foi gravado. Esperar a importação acabar e rodar de novo.

Se a sessão interromper por tempo: nada foi gravado e as views continuam respondendo ao vivo. Reportar, sem aumentar limites.

```sql
SELECT fresh, refreshed_at, refreshed_by, commercial_rows, seller_rows, last_included_day, next_change_key
FROM hermes_history.history_aggregate_status;
```

🛑 Esperado: `fresh = true`.

## 5. Fase G4 — Pós-validação (permissões, isolamento, preservação)

### G4a — Objetos da 057: dono, opções, RLS, ACL

```sql
SELECT c.relname, c.relkind::text AS tipo, pg_get_userbyid(c.relowner) AS dono, c.reloptions::text AS opcoes,
       c.relrowsecurity AS rls, c.relacl::text AS acl
FROM pg_class c
WHERE c.relnamespace = 'hermes_history'::regnamespace AND c.relkind IN ('r', 'v')
  AND c.relname IN ('monthly_commercial_v2', 'monthly_seller_activity_v1',
                    'monthly_commercial_v2_live', 'monthly_seller_activity_v1_live',
                    'monthly_commercial_v2_snapshot', 'monthly_seller_activity_v1_snapshot',
                    'history_aggregate_refresh', 'history_aggregate_status')
UNION ALL
SELECT p.oid::regprocedure::text, 'função', pg_get_userbyid(p.proowner), NULL, NULL, p.proacl::text
FROM pg_proc p WHERE p.oid = 'hermes_history.refresh_history_aggregates()'::regprocedure
ORDER BY 1;
```

🛑 Esperado (todos com `dono = postgres`; no PostgreSQL 17 o dono aparece como `arwdDxtm`):

| Objeto | Tipo | Opções | RLS | ACL |
| --- | --- | --- | --- | --- |
| `history_aggregate_refresh` | r | — | true | `{postgres=arwdDxt/postgres}` |
| `history_aggregate_status` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres}` |
| `monthly_commercial_v2` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres,hermes_history_reader=r/postgres}` |
| `monthly_commercial_v2_live` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres}` |
| `monthly_commercial_v2_snapshot` | r | — | true | `{postgres=arwdDxt/postgres}` |
| `monthly_seller_activity_v1` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres,hermes_history_reader=r/postgres}` |
| `monthly_seller_activity_v1_live` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres}` |
| `monthly_seller_activity_v1_snapshot` | r | — | true | `{postgres=arwdDxt/postgres}` |
| `hermes_history.refresh_history_aggregates()` | função | — | — | `{postgres=X/postgres}` |

### G4b — Contrato de colunas

```sql
SELECT table_name, string_agg(column_name || ':' || data_type, ', ' ORDER BY ordinal_position) AS colunas
FROM information_schema.columns
WHERE table_schema = 'hermes_history' AND table_name IN ('monthly_commercial_v2', 'monthly_seller_activity_v1')
GROUP BY 1 ORDER BY 1;
```

🛑 Esperado (o mesmo de 02/12):

- `monthly_commercial_v2`: `month:text, raw_store:text, registered:bigint, cancelled:bigint, noncancelled:bigint, valor_pago_noncancelled_sum:numeric, last_day:text`;
- `monthly_seller_activity_v1`: `month:text, raw_store:text, seller_code:text, seller_label:text, registered:bigint, cancelled:bigint, noncancelled:bigint, valor_pago_noncancelled_sum:numeric, last_day:text`.

### G4c — As views de 055/056 estão intactas sob o nome `*_live`

```sql
SELECT c.relname, c.oid::bigint AS oid, pg_get_userbyid(c.relowner) AS dono, c.reloptions::text AS opcoes,
       md5(pg_get_viewdef(c.oid, true)) AS definicao_md5
FROM pg_class c
WHERE c.oid IN ('hermes_history.monthly_commercial_v2_live'::regclass, 'hermes_history.monthly_seller_activity_v1_live'::regclass)
ORDER BY 1;
```

🛑 Esperado: `oid`, `dono`, `opcoes` e `definicao_md5` **iguais** aos de G1a (`monthly_commercial_v2` → `monthly_commercial_v2_live`; `monthly_seller_activity_v1` → `monthly_seller_activity_v1_live`).

### G4d — Matriz efetiva depois

Rodar de novo as duas primeiras consultas de G1d (matriz e PUBLIC).

🛑 Esperado:

- matriz igual à de antes nas linhas que já existiam;
- nas linhas novas (`*_live`, `*_snapshot`, `history_aggregate_refresh`, `history_aggregate_status` e a função): `false` / `false` para **todos** os papéis, inclusive `hermes_history_reader` e `hermes_history_login`;
- consulta de PUBLIC: nenhuma linha.

### G4e — Acesso efetivo como `hermes_history_reader` (só se G1d deu `set=true` para `postgres`)

```sql
-- SÓ SE o papel executor (postgres) tiver set=true no leitor (G1d). Caso contrário, pular:
-- a matriz G4d (has_table_privilege) já é a verificação efetiva.
-- Sucesso = nenhuma mensagem de erro. Qualquer desvio aborta com "FALHA: ...".
DO $acesso$
DECLARE
  objeto text;
BEGIN
  SET LOCAL ROLE hermes_history_reader;
  PERFORM 1 FROM hermes_history.monthly_commercial_v2 LIMIT 1;
  PERFORM 1 FROM hermes_history.monthly_seller_activity_v1 LIMIT 1;
  FOREACH objeto IN ARRAY ARRAY['hermes_history.monthly_commercial_v2_live', 'hermes_history.monthly_seller_activity_v1_live',
    'hermes_history.monthly_commercial_v2_snapshot', 'hermes_history.monthly_seller_activity_v1_snapshot',
    'hermes_history.history_aggregate_refresh', 'hermes_history.history_aggregate_status',
    'softcom_import.cadastro_de_vendas'] LOOP
    BEGIN
      EXECUTE 'SELECT 1 FROM ' || objeto || ' LIMIT 1';
      RAISE EXCEPTION 'FALHA: hermes_history_reader leu %', objeto;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  BEGIN
    PERFORM * FROM hermes_history.refresh_history_aggregates();
    RAISE EXCEPTION 'FALHA: hermes_history_reader executou a atualização';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$acesso$;
```

🛑 Esperado: termina sem erro. Se G1d deu `set=false`, registrar "G4e não aplicável" e seguir.

### G4f — Preservação

Rodar de novo G1b (as duas consultas), a consulta de papéis e o inventário de G1d.

🛑 Esperado:

- G1b **idêntico** ao de antes: definição md5, ACL, opções e dono da V1 e de produtos; checksum da V1 `fa990013048e6881a524f8c161bcc84b`;
- papéis e membros idênticos;
- inventário: a lista de antes mais **exatamente** estes objetos:
  - `monthly_commercial_v2_live` e `monthly_seller_activity_v1_live` (os OIDs antigos, renomeados);
  - `monthly_commercial_v2` e `monthly_seller_activity_v1` (OIDs novos);
  - `monthly_commercial_v2_snapshot` e `monthly_seller_activity_v1_snapshot`;
  - `history_aggregate_refresh` e `history_aggregate_status`;
  - os três índices de chave primária (`*_pkey`);
  - `refresh_history_aggregates()`.

## 6. Fase G5 — Reconciliação exata

### G5a — Retrato = views ao vivo, linha a linha

```sql
-- Comercial: cada lado calculado uma vez. Esperado: so_no_retrato = 0 e so_ao_vivo = 0.
WITH vivo AS MATERIALIZED (SELECT * FROM hermes_history.monthly_commercial_v2_live),
     retrato AS MATERIALIZED (SELECT * FROM hermes_history.monthly_commercial_v2_snapshot)
SELECT (SELECT count(*) FROM vivo) AS linhas_ao_vivo, (SELECT count(*) FROM retrato) AS linhas_retrato,
       (SELECT count(*) FROM (SELECT * FROM retrato EXCEPT ALL SELECT * FROM vivo) a) AS so_no_retrato,
       (SELECT count(*) FROM (SELECT * FROM vivo EXCEPT ALL SELECT * FROM retrato) b) AS so_ao_vivo;
```

```sql
-- Vendedores. Esperado: so_no_retrato = 0 e so_ao_vivo = 0.
WITH vivo AS MATERIALIZED (SELECT * FROM hermes_history.monthly_seller_activity_v1_live),
     retrato AS MATERIALIZED (SELECT * FROM hermes_history.monthly_seller_activity_v1_snapshot)
SELECT (SELECT count(*) FROM vivo) AS linhas_ao_vivo, (SELECT count(*) FROM retrato) AS linhas_retrato,
       (SELECT count(*) FROM (SELECT * FROM retrato EXCEPT ALL SELECT * FROM vivo) a) AS so_no_retrato,
       (SELECT count(*) FROM (SELECT * FROM vivo EXCEPT ALL SELECT * FROM retrato) b) AS so_ao_vivo;
```

🛑 Esperado nas duas: `so_no_retrato = 0`, `so_ao_vivo = 0` e `linhas_ao_vivo = linhas_retrato` (400 e 3.742).

### G5b — O que o Hermes lê agora

Rodar de novo a consulta de G1c. Ela agora lê as views do contrato, que respondem com o retrato.

🛑 Esperado: as mesmas linhas e assinaturas de G1c, e iguais às do status de G3.

### G5c — V1 × V2, forma, vendedores e cobertura

Rodar F4a, F4c, F4d1 e F4e de `HERMES_BI_V2_PRODUCTION_APPLICATION.md`, sem alteração. Elas leem as views do contrato.

🛑 Esperado (o mesmo de 02/12):

- **F4a:** zero divergências, período comum 2025-01..2026-06;
- **F4c:** 439.722 registros, 85 meses, 400 agregados, primeiro mês `2011-04`, último dia `2026-06-08`, lacuna 0, `2011-04` com 8, invariantes 0;
- **F4d1:** 3.742 agregados, 148 códigos, 100 em mais de uma loja, rótulo, código e invariante 0;
- **F4e:**
  - ERICK SPORTS e MAGAZINE começam em `2011-04`;
  - CALCADOS começa em `2019-07`;
  - `SPORTS-(DESATIVADO)` com último dia `2026-06-02`;
  - VARIEDADES sem 12/2024 e 01/2025.

### G5d — A guarda escolhe o retrato

```sql
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF)
SELECT * FROM hermes_history.monthly_seller_activity_v1;
```

🛑 Esperado no plano:

- `Seq Scan on monthly_seller_activity_v1_snapshot (actual rows=3742 ...)`;
- no ramo ao vivo, `One-Time Filter: (NOT ...)` e `(never executed)` em todos os nós abaixo dele, inclusive `Seq Scan on cadastro_de_vendas (never executed)`.

O PostgreSQL 17 escreve o filtro como `(NOT (InitPlan ...).col1)`, e o 16 como `(NOT $3)`. Vale o mesmo.

## 7. Fase G6 — Benchmark real

As consultas são as **mesmas** B1–B9 de `HERMES_BI_V2_PRODUCTION_APPLICATION.md` (seção 6), sem alteração. Foram geradas do código do Hermes, que não muda.

Protocolo:

1. Rodar cada uma **3 vezes** seguidas.
2. Registrar a `Execution Time` de cada execução e as linhas `temp read/written`.
3. Calcular a mediana e o máximo.
4. Rodar também as três consultas abaixo, que separam a origem do B1 e medem a guarda.

```sql
-- B1c: a parte comercial do B1 (leitura diária da cobertura).
EXPLAIN (ANALYZE, BUFFERS)
SELECT 'commercial' AS scope, raw_store, month, MAX(last_day) AS last_day FROM hermes_history.monthly_commercial_v2
WHERE month IS NOT NULL GROUP BY raw_store, month ORDER BY 1, 3, 2 LIMIT 5000;
```

```sql
-- B1p: a parte de produtos do B1 (V1, fora do escopo da 057).
EXPLAIN (ANALYZE, BUFFERS)
SELECT 'products', NULL, month, NULL FROM hermes_history.monthly_product_activity_v1
WHERE month IS NOT NULL GROUP BY month ORDER BY 1, 3, 2 LIMIT 5000;
```

```sql
-- B0: só a guarda de atualidade.
EXPLAIN (ANALYZE, BUFFERS)
SELECT fresh FROM hermes_history.history_aggregate_status;
```

Critérios:

| Consulta | Aprova (obrigatório) | Meta | Não aprova |
| --- | --- | --- | --- |
| B2–B9 | máximo ≤ 2.500 ms em todas e `temp read/written` = 0 | máximo ≤ 1.000 ms | qualquer máximo > 2.500 ms ou com blocos temporários: reportar |
| B1 | máximo ≤ 2.500 ms | B1c ≤ 1.000 ms | B1 > 2.500 ms com B1c ≤ 1.000 ms: o custo é da view de produtos (V1, fora do escopo). Reportar B1p |

No ensaio:

- B2–B6 ficaram entre 0,4 e 0,7 ms, e B7–B9 entre 3 e 6 ms;
- B1c ficou em cerca de 2 ms;
- nenhum bloco temporário.

## 8. Critérios objetivos de aceite

| ID | Critério | Fonte | Bloqueia? |
| --- | --- | --- | --- |
| C1 | Ambiente certo, `postgres` sem superusuário, `track_counts = on`, 057 ausente antes | G0 | 🛑 |
| C2 | Retratos registrados; assinaturas ao vivo comercial = vendedores | G1a–G1d | 🛑 |
| C3 | 057 aplicada sem erro (bloco de verificação aprovado) | G2 | 🛑 |
| C4 | Primeira atualização: linhas e assinaturas = G1c; `fresh = true` | G3 | 🛑 |
| C5 | Objetos: dono, opções, RLS e ACL exatamente como na tabela de G4a; contrato de colunas igual | G4a, G4b | 🛑 |
| C6 | Views de 055/056 intactas como `*_live` (OID, definição, opções) | G4c | 🛑 |
| C7 | Matriz: o leitor lê só as duas views do contrato; ninguém lê retratos, controle, status ou `*_live`; ninguém executa a atualização; nada a PUBLIC | G4d, (G4e) | 🛑 |
| C8 | V1, produtos e papéis preservados; inventário = antes + exatamente os objetos da 057 | G4f | 🛑 |
| C9 | Reconciliação: retrato = ao vivo (0/0); assinaturas; F4a/F4c/F4d1/F4e como em 02/12 | G5a–G5c | 🛑 |
| C10 | A guarda responde com o retrato (ramo ao vivo `never executed`) | G5d | 🛑 |
| C11 | B1–B9: máximo ≤ 2.500 ms; B2–B9 sem blocos temporários | G6 | Para ativar a V2 e os vendedores |
| C12 | Meta: B2–B9 e B1c ≤ 1.000 ms | G6 | Meta (reportar se não atingida) |

- **C1 a C10 aprovados:** 057 aplicada e reconciliada. As flags continuam desligadas.
- **C11 aprovado:** a V2 comercial e os vendedores ficam aptos a uma aprovação específica de ativação. Essa aprovação é separada e não faz parte deste procedimento.

## 9. Operação e rollback

### Depois de cada importação da fonte

Qualquer escrita em `softcom_import.cadastro_de_vendas` faz o retrato deixar de valer:

- `insert`, `update` e `delete`, inclusive os desfeitos;
- `TRUNCATE` e reescritas;
- um reset das estatísticas.

A partir daí, as views do contrato respondem **ao vivo**: exatas, mas lentas como antes da 057. Para voltar a responder com o retrato, ao fim de cada importação:

```sql
SELECT * FROM hermes_history.refresh_history_aggregates();
SELECT fresh, refreshed_at, commercial_rows, seller_rows, last_included_day, next_change_key
FROM hermes_history.history_aggregate_status;
```

Esperado: `fresh = true`.

Uma data futura na fonte também desliga o retrato quando o dia dela chegar, pelo campo `next_change_key`. Basta atualizar de novo.

### Rollback (G9)

Acionar **imediatamente** se C5, C6, C7, C8, C9 ou C10 reprovarem depois da aplicação.

1. Aplicar o conteúdo **exato** de `platform/migrations/hermes/rollback/057_restore_live_history_views.sql` (apêndice A.2), como `postgres` (nome `057_restore_live_history_views` no `apply_migration`, com a mesma regra de `BEGIN;` / `COMMIT;`).
2. O rollback:
   - apaga só os objetos da 057;
   - renomeia as views `*_live` de volta;
   - devolve o `SELECT` ao leitor;
   - confere tudo antes do `COMMIT`.

   É uma transação só, e um leitor nunca vê um estado intermediário.
3. Depois:
   - G0: `v2_live` e `controle_057` vazios;
   - G1a idêntico ao de antes (OID, ACL, opções, definição md5);
   - G1b idêntico;
   - G1c com as mesmas assinaturas;
   - inventário de G1d igual ao de antes.

Ordem com o rollback de 055/056 (`HERMES_BI_V2_PRODUCTION_APPLICATION.md`, seção 8): primeiro o da 057, depois o de 055/056. Nunca o contrário.

## 10. Relatório a devolver

```text
Execução 057 — data/hora (UTC), executor, commit e sha256 conferidos (057 e rollback)
G0: <saída>                                                    C1: OK/FALHA
G1: G1a (oid, md5), G1b, checksum V1, G1c (linhas, assinaturas), matriz, PUBLIC, papéis, inventário, contadores
                                                               C2: OK/FALHA
G2: 057 <ok/erro>                                              C3: OK/FALHA
G3: refresh <saída, duração>, status fresh                     C4: OK/FALHA
G4: G4a, G4b, G4c, matriz/PUBLIC depois, G4e (ou n/a), G4f     C5..C8: OK/FALHA
G5: G5a (comercial, vendedores), G5b, F4a, F4c, F4d1, F4e, G5d (plano)
                                                               C9, C10: OK/FALHA
G6: B1..B9, B1c, B1p, B0 (3 tempos, mediana, máx, temp)        C11, C12: OK/FALHA
Rollback: não acionado / acionado (motivo, saídas pós-rollback)
Flags V2/vendedores: DESLIGADAS (confirmar)
```

## 11. Referência do ensaio (PostgreSQL 16 descartável, massa no formato da produção)

Massa sintética, sem dado real:

- 439.724 linhas (439.722 elegíveis), 85 meses, 400 agregados comerciais e 3.982 de vendedores;
- heap de 360 MB, `work_mem` de 2184 kB, `jit` desligado e dois núcleos.

Blocos temporários com 055/056, ensaio × produção:

| Consultas | Ensaio | Produção |
| --- | --- | --- |
| B1 | 2.348 | 3.132 |
| B2–B6 | 7.338 | 8.086 |
| B7–B9 | 9.023 | 9.802 |

A forma da massa está próxima da real. A produção ficou cerca de 3,3× mais lenta que o ensaio.

| Consulta | 055/056 (ensaio) | 057 com retrato (ensaio) |
| --- | --- | --- |
| B1 (com a fixture de produtos) | 0,68–0,78 s | 23–40 ms |
| B2–B6 | 1,08–1,45 s | 0,4–0,7 ms |
| B7–B9 | 1,34–1,87 s | 3,0–4,1 ms (5,1–5,5 ms como leitor) |
| Blocos temporários | 2.348–9.043 | 0 |

- **Atualização:** cerca de 3,7 s, assinaturas comercial = vendedores.
- **Guarda:** o ramo ao vivo fica `never executed` com o retrato válido, e o retrato fica `never executed` sem ele.
- **Retrato que deixa de valer:** com insert, update, delete, insert desfeito, reset das estatísticas, `TRUNCATE` com recarga, data futura e retrato à frente do dia de quem lê. Em todos os casos, as views do contrato deram exatamente as linhas ao vivo.
- **Atualização com escrita concorrente:** abortou com `a tabela de vendas mudou durante a atualização`; o retrato anterior foi mantido e a guarda passou a responder ao vivo.
- **Rollback:**
  - OIDs, definições, opções, ACL e comentários idênticos aos de antes da 057;
  - reaplicação aceita;
  - segunda aplicação recusada (`057 já aplicada`);
  - rollback repetido recusado.
- **Prova do CI** (`platform/scripts/hermes-business-intelligence-postgres.integration.js`, papel de migração sem superusuário, privilégios padrão de pior caso em tabelas e funções):
  - tudo acima, mais a recusa com um papel inesperado;
  - consultas do Hermes com o retrato entre 1 e 4 ms, sob o limite de 500 ms do CI.
- **A mesma prova no PostgreSQL 17.6**, a versão de produção:
  - passou inteira;
  - o plano marca o ramo descartado como `never executed`;
  - as funções de estatística respondem ao leitor;
  - o dono aparece como `arwdDxtm`;
  - consultas entre 2 e 6 ms.

## Apêndice A — SQL da 057 (cópia gerada dos arquivos do Git)

### A.1 `platform/migrations/hermes/057_persist_history_aggregates.sql` (sha256 `82f64d53118b874b7d8fcb1cc647074535862cd52bcfd1822ae0fac0e96c1e14`)

```sql
-- Hermes business intelligence: persistent monthly aggregates (follow-up to 055/056).
--
-- 055 and 056 stay exactly as applied: their views are RENAMED to *_live
-- (same OID, definition, options and owner) and become the only source of
-- the snapshots. The Hermes contract names keep their columns and become
-- guarded views: the snapshot while it provably matches the source, the live
-- view otherwise (as slow as before, never stale). Until the first refresh,
-- nothing changes for the reader: the guard answers from the live views.
--
-- No source flag, raw table, index, trigger, V1 object or runtime is changed.
-- Refresh, by the owner, after each import of softcom_import.cadastro_de_vendas:
--   SELECT * FROM hermes_history.refresh_history_aggregates();
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF current_setting('track_counts') <> 'on' THEN
    RAISE EXCEPTION 'track_counts desligado: a atualidade dos agregados não pode ser verificada';
  END IF;
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'hermes_history'
        AND c.relname IN ('monthly_commercial_v2', 'monthly_seller_activity_v1')
        AND c.relkind = 'v'
        AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND 'security_barrier=true' = ANY (c.reloptions)) <> 2 THEN
    RAISE EXCEPTION 'views 055/056 ausentes, com outro dono ou sem security_barrier';
  END IF;
  IF to_regclass('hermes_history.monthly_commercial_v2_live') IS NOT NULL
     OR to_regclass('hermes_history.monthly_seller_activity_v1_live') IS NOT NULL
     OR to_regclass('hermes_history.history_aggregate_refresh') IS NOT NULL THEN
    RAISE EXCEPTION '057 já aplicada (objetos *_live ou de atualização existem)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'hermes_history_reader'
      AND NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb
        OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'hermes_history_reader com atributos inesperados';
  END IF;
END
$guard$;

-- 1. The applied 055/056 views, untouched, under new names. Only the owner
--    reads them (directly, or through the guarded views and the refresh).
ALTER VIEW hermes_history.monthly_commercial_v2 RENAME TO monthly_commercial_v2_live;
ALTER VIEW hermes_history.monthly_seller_activity_v1 RENAME TO monthly_seller_activity_v1_live;
REVOKE ALL ON hermes_history.monthly_commercial_v2_live FROM hermes_history_reader;
REVOKE ALL ON hermes_history.monthly_seller_activity_v1_live FROM hermes_history_reader;
COMMENT ON VIEW hermes_history.monthly_commercial_v2_live IS
  'Hermes: live computation from migration 055 (renamed by 057). Source of the snapshot; read through hermes_history.monthly_commercial_v2.';
COMMENT ON VIEW hermes_history.monthly_seller_activity_v1_live IS
  'Hermes: live computation from migration 056 (renamed by 057). Source of the snapshot; read through hermes_history.monthly_seller_activity_v1.';

-- 2. Snapshots: the exact rows of the live views, same columns and types.
CREATE TABLE hermes_history.monthly_commercial_v2_snapshot (
  month text NOT NULL,
  raw_store text NOT NULL,
  registered bigint NOT NULL,
  cancelled bigint NOT NULL,
  noncancelled bigint NOT NULL,
  valor_pago_noncancelled_sum numeric(18,2) NOT NULL,
  last_day text NOT NULL,
  PRIMARY KEY (month, raw_store)
);
CREATE TABLE hermes_history.monthly_seller_activity_v1_snapshot (
  month text NOT NULL,
  raw_store text NOT NULL,
  seller_code text NOT NULL,
  seller_label text NOT NULL,
  registered bigint NOT NULL,
  cancelled bigint NOT NULL,
  noncancelled bigint NOT NULL,
  valor_pago_noncancelled_sum numeric(18,2) NOT NULL,
  last_day text NOT NULL,
  PRIMARY KEY (month, raw_store, seller_code)
);

-- 3. What the snapshot was built from. The source signature changes with ANY
--    write to the raw table (insert, update, delete, also aborted ones),
--    TRUNCATE or rewrite; a statistics reset also changes it (fail closed).
--    The two day bounds cover the only time dependence of 055/056 (dates up
--    to current_date): the snapshot equals the live views only while
--    last_included_day <= today < next_change_key.
CREATE TABLE hermes_history.history_aggregate_refresh (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  source_relfilenode oid NOT NULL,
  source_inserted bigint NOT NULL,
  source_updated bigint NOT NULL,
  source_deleted bigint NOT NULL,
  last_included_day text CHECK (last_included_day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  next_change_key text CHECK (next_change_key ~ '^[0-9]{8}$'),
  refreshed_on date NOT NULL,
  refreshed_at timestamptz NOT NULL,
  refreshed_by name NOT NULL,
  commercial_rows integer NOT NULL CHECK (commercial_rows >= 0),
  seller_rows integer NOT NULL CHECK (seller_rows >= 0),
  commercial_signature text NOT NULL,
  seller_rollup_signature text NOT NULL
);
-- Defense in depth: no policy, so only the owner (who bypasses RLS) reads them.
ALTER TABLE hermes_history.monthly_commercial_v2_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE hermes_history.monthly_seller_activity_v1_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE hermes_history.history_aggregate_refresh ENABLE ROW LEVEL SECURITY;

-- 4. Freshness, computed at read time. Statistics functions are cheap and need
--    no privilege on the raw table. Owner only (operators read it to decide
--    whether a refresh is due).
CREATE VIEW hermes_history.history_aggregate_status WITH (security_barrier = true) AS
SELECT
  r.refreshed_at,
  r.refreshed_on,
  r.refreshed_by,
  r.commercial_rows,
  r.seller_rows,
  r.last_included_day,
  r.next_change_key,
  r.commercial_signature,
  r.seller_rollup_signature,
  (current_setting('track_counts') = 'on'
    AND r.source_relfilenode = pg_relation_filenode('softcom_import.cadastro_de_vendas'::regclass)
    AND r.source_inserted = pg_stat_get_tuples_inserted('softcom_import.cadastro_de_vendas'::regclass)
    AND r.source_updated = pg_stat_get_tuples_updated('softcom_import.cadastro_de_vendas'::regclass)
    AND r.source_deleted = pg_stat_get_tuples_deleted('softcom_import.cadastro_de_vendas'::regclass)
    AND (r.last_included_day IS NULL OR r.last_included_day <= to_char(current_date, 'YYYY-MM-DD'))
    AND (r.next_change_key IS NULL OR to_char(current_date, 'YYYYMMDD') < r.next_change_key)
  ) AS fresh
FROM hermes_history.history_aggregate_refresh r;

-- 5. The Hermes contract, same names and columns as 055/056. The freshness is
--    evaluated once per query; each branch is gated by it, so the live branch
--    never runs while the snapshot is fresh, and the snapshot is never read
--    when it is not (no refresh yet, a write to the source, another day).
CREATE VIEW hermes_history.monthly_commercial_v2 WITH (security_barrier = true) AS
WITH freshness AS MATERIALIZED (
  SELECT coalesce((SELECT s.fresh FROM hermes_history.history_aggregate_status s), false) AS fresh
)
SELECT month, raw_store, registered, cancelled, noncancelled, valor_pago_noncancelled_sum, last_day
FROM hermes_history.monthly_commercial_v2_snapshot
WHERE (SELECT fresh FROM freshness)
UNION ALL
SELECT month, raw_store, registered, cancelled, noncancelled, valor_pago_noncancelled_sum, last_day
FROM hermes_history.monthly_commercial_v2_live
WHERE NOT (SELECT fresh FROM freshness);

CREATE VIEW hermes_history.monthly_seller_activity_v1 WITH (security_barrier = true) AS
WITH freshness AS MATERIALIZED (
  SELECT coalesce((SELECT s.fresh FROM hermes_history.history_aggregate_status s), false) AS fresh
)
SELECT month, raw_store, seller_code, seller_label, registered, cancelled, noncancelled,
  valor_pago_noncancelled_sum, last_day
FROM hermes_history.monthly_seller_activity_v1_snapshot
WHERE (SELECT fresh FROM freshness)
UNION ALL
SELECT month, raw_store, seller_code, seller_label, registered, cancelled, noncancelled,
  valor_pago_noncancelled_sum, last_day
FROM hermes_history.monthly_seller_activity_v1_live
WHERE NOT (SELECT fresh FROM freshness);

COMMENT ON VIEW hermes_history.monthly_commercial_v2 IS
  'Hermes contract: month x raw_store; valid real dates only; valor_pago from noncancelled records; six raw store codes; no invented months. Snapshot while fresh (057), live otherwise.';
COMMENT ON VIEW hermes_history.monthly_seller_activity_v1 IS
  'Hermes contract: month x raw_store x seller_code; seller_label is exactly Código + code; no names or cross-store identity inferred. Snapshot while fresh (057), live otherwise.';

-- 6. Refresh: the whole snapshot or nothing, in one transaction. Readers keep
--    the previous snapshot until COMMIT and are never blocked.
CREATE FUNCTION hermes_history.refresh_history_aggregates()
RETURNS TABLE (
  refreshed_at timestamptz,
  commercial_rows integer,
  seller_rows integer,
  last_included_day text,
  next_change_key text,
  commercial_signature text,
  seller_rollup_signature text
)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $refresh$
DECLARE
  src CONSTANT regclass := 'softcom_import.cadastro_de_vendas'::regclass;
  before_sig text;
  after_sig text;
  n_commercial integer;
  n_seller integer;
  last_day_in text;
  next_key text;
  sig_commercial text;
  sig_rollup text;
BEGIN
  IF current_setting('track_counts') <> 'on' THEN
    RAISE EXCEPTION 'track_counts desligado: a atualidade dos agregados não pode ser verificada';
  END IF;
  -- Each statement below must see the source as committed when it starts.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'rode a atualização em READ COMMITTED (padrão), não em %',
      current_setting('transaction_isolation');
  END IF;
  -- One refresh at a time; readers (ACCESS SHARE) are not blocked.
  LOCK TABLE hermes_history.history_aggregate_refresh IN EXCLUSIVE MODE;

  DELETE FROM hermes_history.monthly_commercial_v2_snapshot;
  DELETE FROM hermes_history.monthly_seller_activity_v1_snapshot;

  -- Signature BEFORE the data is read: every write it counts is visible to
  -- the statement below, which starts later. A write that lands after it is
  -- either caught by the second reading or makes the snapshot stale.
  PERFORM pg_stat_clear_snapshot();
  SELECT concat_ws(':', pg_relation_filenode(src), pg_stat_get_tuples_inserted(src),
    pg_stat_get_tuples_updated(src), pg_stat_get_tuples_deleted(src))
  INTO before_sig;

  -- One statement, one snapshot of the source for both aggregates.
  WITH c AS (
    INSERT INTO hermes_history.monthly_commercial_v2_snapshot
    SELECT month, raw_store, registered, cancelled, noncancelled, valor_pago_noncancelled_sum, last_day
    FROM hermes_history.monthly_commercial_v2_live
    RETURNING last_day
  ), s AS (
    INSERT INTO hermes_history.monthly_seller_activity_v1_snapshot
    SELECT month, raw_store, seller_code, seller_label, registered, cancelled, noncancelled,
      valor_pago_noncancelled_sum, last_day
    FROM hermes_history.monthly_seller_activity_v1_live
    RETURNING 1
  ), k AS (
    -- Earliest date after today written in either accepted format, of ANY
    -- row (store, calendar validity and year not checked): conservative.
    SELECT min(key) AS key FROM (
      SELECT CASE
          WHEN dk ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN replace(dk, '-', '')
          WHEN dk ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$' THEN substr(dk, 7, 4) || substr(dk, 4, 2) || substr(dk, 1, 2)
        END AS key
      FROM (
        SELECT CASE WHEN length(t) = 10 OR substr(t, 11, 1) IN (' ', 'T') THEN left(t, 10) END AS dk
        FROM (SELECT NULLIF(btrim(data_da_venda::text), '') AS t FROM softcom_import.cadastro_de_vendas) raw
      ) keyed
    ) keys
    WHERE key > to_char(current_date, 'YYYYMMDD')
  )
  SELECT (SELECT count(*) FROM c)::integer, (SELECT max(c.last_day) FROM c),
    (SELECT count(*) FROM s)::integer, (SELECT k.key FROM k)
  INTO n_commercial, last_day_in, n_seller, next_key;

  PERFORM pg_stat_clear_snapshot();
  SELECT concat_ws(':', pg_relation_filenode(src), pg_stat_get_tuples_inserted(src),
    pg_stat_get_tuples_updated(src), pg_stat_get_tuples_deleted(src))
  INTO after_sig;
  IF before_sig IS DISTINCT FROM after_sig THEN
    RAISE EXCEPTION 'a tabela de vendas mudou durante a atualização; nada foi gravado, rode de novo';
  END IF;

  -- Same formulas as the reconciliation of the production procedure (F4d2/F4d3).
  SELECT md5(string_agg(concat_ws('|', x.month, x.raw_store, x.registered, x.cancelled, x.noncancelled,
      x.valor_pago_noncancelled_sum, x.last_day), ';' ORDER BY x.month, x.raw_store))
  INTO sig_commercial
  FROM hermes_history.monthly_commercial_v2_snapshot x;
  SELECT md5(string_agg(concat_ws('|', y.month, y.raw_store, y.registered, y.cancelled, y.noncancelled,
      y.valor_pago_noncancelled_sum, y.last_day), ';' ORDER BY y.month, y.raw_store))
  INTO sig_rollup
  FROM (SELECT z.month, z.raw_store, sum(z.registered) AS registered, sum(z.cancelled) AS cancelled,
          sum(z.noncancelled) AS noncancelled,
          sum(z.valor_pago_noncancelled_sum)::numeric(18,2) AS valor_pago_noncancelled_sum,
          max(z.last_day) AS last_day
        FROM hermes_history.monthly_seller_activity_v1_snapshot z GROUP BY 1, 2) y;

  INSERT INTO hermes_history.history_aggregate_refresh AS r (
    singleton, source_relfilenode, source_inserted, source_updated, source_deleted,
    last_included_day, next_change_key, refreshed_on, refreshed_at, refreshed_by,
    commercial_rows, seller_rows, commercial_signature, seller_rollup_signature)
  VALUES (true, pg_relation_filenode(src), pg_stat_get_tuples_inserted(src),
    pg_stat_get_tuples_updated(src), pg_stat_get_tuples_deleted(src),
    last_day_in, next_key, current_date, now(), current_user,
    n_commercial, n_seller, coalesce(sig_commercial, ''), coalesce(sig_rollup, ''))
  ON CONFLICT (singleton) DO UPDATE SET
    source_relfilenode = EXCLUDED.source_relfilenode,
    source_inserted = EXCLUDED.source_inserted,
    source_updated = EXCLUDED.source_updated,
    source_deleted = EXCLUDED.source_deleted,
    last_included_day = EXCLUDED.last_included_day,
    next_change_key = EXCLUDED.next_change_key,
    refreshed_on = EXCLUDED.refreshed_on,
    refreshed_at = EXCLUDED.refreshed_at,
    refreshed_by = EXCLUDED.refreshed_by,
    commercial_rows = EXCLUDED.commercial_rows,
    seller_rows = EXCLUDED.seller_rows,
    commercial_signature = EXCLUDED.commercial_signature,
    seller_rollup_signature = EXCLUDED.seller_rollup_signature;

  RETURN QUERY SELECT now(), n_commercial, n_seller, last_day_in, next_key,
    coalesce(sig_commercial, ''), coalesce(sig_rollup, '');
END
$refresh$;

COMMENT ON FUNCTION hermes_history.refresh_history_aggregates() IS
  'Hermes: rebuild both snapshots from the *_live views in one transaction; owner only; run after each import of softcom_import.cadastro_de_vendas.';

-- 7. Grants: the reader keeps SELECT on the two contract views only.
REVOKE ALL ON FUNCTION hermes_history.refresh_history_aggregates() FROM PUBLIC;
REVOKE ALL ON hermes_history.monthly_commercial_v2_snapshot, hermes_history.monthly_seller_activity_v1_snapshot,
  hermes_history.history_aggregate_refresh, hermes_history.history_aggregate_status,
  hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1 FROM PUBLIC;
DO $grants$
DECLARE
  role_name text;
BEGIN
  -- Supabase default privileges may grant new relations and functions to the API roles.
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'hermes_history_reader'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON hermes_history.monthly_commercial_v2_snapshot, '
        'hermes_history.monthly_seller_activity_v1_snapshot, hermes_history.history_aggregate_refresh, '
        'hermes_history.history_aggregate_status, hermes_history.monthly_commercial_v2, '
        'hermes_history.monthly_seller_activity_v1 FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION hermes_history.refresh_history_aggregates() FROM %I', role_name);
    END IF;
  END LOOP;
  EXECUTE 'GRANT SELECT ON hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1 TO hermes_history_reader';
END
$grants$;

-- 8. Final check inside the same transaction: anything unexpected aborts it,
--    so a wrong ACL, owner, option or column contract is never committed.
DO $verify$
DECLARE
  me CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  reader CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = 'hermes_history_reader');
  contract CONSTANT regclass[] := ARRAY['hermes_history.monthly_commercial_v2'::regclass,
    'hermes_history.monthly_seller_activity_v1'::regclass];
  live CONSTANT regclass[] := ARRAY['hermes_history.monthly_commercial_v2_live'::regclass,
    'hermes_history.monthly_seller_activity_v1_live'::regclass];
  private CONSTANT regclass[] := ARRAY['hermes_history.monthly_commercial_v2_live'::regclass,
    'hermes_history.monthly_seller_activity_v1_live'::regclass,
    'hermes_history.monthly_commercial_v2_snapshot'::regclass,
    'hermes_history.monthly_seller_activity_v1_snapshot'::regclass,
    'hermes_history.history_aggregate_refresh'::regclass,
    'hermes_history.history_aggregate_status'::regclass];
  refresh CONSTANT regprocedure := 'hermes_history.refresh_history_aggregates()'::regprocedure;
  i integer;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ANY (contract || private) AND relowner <> me)
     OR (SELECT proowner FROM pg_proc WHERE oid = refresh) <> me THEN
    RAISE EXCEPTION '057: dono diferente do papel que aplica';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ANY (contract || live || ARRAY['hermes_history.history_aggregate_status'::regclass])
             AND NOT coalesce('security_barrier=true' = ANY (reloptions), false)) THEN
    RAISE EXCEPTION '057: security_barrier ausente';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid IN ('hermes_history.monthly_commercial_v2_snapshot'::regclass,
               'hermes_history.monthly_seller_activity_v1_snapshot'::regclass,
               'hermes_history.history_aggregate_refresh'::regclass) AND NOT relrowsecurity) THEN
    RAISE EXCEPTION '057: RLS desligada numa tabela de agregados';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = ANY (contract) AND a.grantee <> c.relowner
      AND (a.grantee <> reader OR a.privilege_type <> 'SELECT' OR a.is_grantable)
  ) OR EXISTS (
    SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = ANY (private) AND a.grantee <> c.relowner
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
    WHERE p.oid = refresh AND a.grantee <> p.proowner
  ) OR (SELECT proacl IS NULL FROM pg_proc WHERE oid = refresh) THEN
    RAISE EXCEPTION '057: concessão inesperada na ACL (só o dono; SELECT do leitor só nas duas views do contrato)';
  END IF;
  FOR i IN 1..2 LOOP
    IF NOT has_table_privilege('hermes_history_reader', contract[i], 'SELECT') THEN
      RAISE EXCEPTION '057: hermes_history_reader sem SELECT em %', contract[i];
    END IF;
    -- Same column names, types and order as the applied 055/056 views.
    IF (SELECT array_agg(attname || ' ' || format_type(atttypid, atttypmod) ORDER BY attnum)
        FROM pg_attribute WHERE attrelid = contract[i] AND attnum > 0 AND NOT attisdropped)
       IS DISTINCT FROM
       (SELECT array_agg(attname || ' ' || format_type(atttypid, atttypmod) ORDER BY attnum)
        FROM pg_attribute WHERE attrelid = live[i] AND attnum > 0 AND NOT attisdropped) THEN
      RAISE EXCEPTION '057: colunas de % diferentes das da view aplicada', contract[i];
    END IF;
  END LOOP;
  IF has_table_privilege('hermes_history_reader', 'softcom_import.cadastro_de_vendas', 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
  IF NOT has_function_privilege('hermes_history_reader', 'pg_catalog.pg_stat_get_tuples_inserted(oid)', 'EXECUTE')
     OR NOT has_function_privilege('hermes_history_reader', 'pg_catalog.pg_relation_filenode(regclass)', 'EXECUTE') THEN
    RAISE EXCEPTION '057: o leitor não executa as funções de estatística usadas na verificação de atualidade';
  END IF;
END
$verify$;

COMMIT;

-- Rollback (manual, reviewed): rollback/057_restore_live_history_views.sql
-- drops the snapshot objects and renames the *_live views back (same OIDs,
-- definitions and options as applied by 055/056; SELECT for the reader).
```

### A.2 `platform/migrations/hermes/rollback/057_restore_live_history_views.sql` (sha256 `cd372fd1d7797e26ec97ec40a90c0c9521d20a4cf51b15879a779df0cf33a0f6`)

```sql
-- Rollback of 057_persist_history_aggregates.sql (manual, reviewed).
-- Drops the snapshot objects and renames the *_live views back: the Hermes
-- contract views are again exactly the ones applied by 055/056 (same OIDs,
-- definitions, options and owner), with SELECT for hermes_history_reader.
-- Nothing in the raw table, V1 objects, flags or runtime is touched.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'hermes_history'
        AND c.relname IN ('monthly_commercial_v2_live', 'monthly_seller_activity_v1_live')
        AND c.relkind = 'v'
        AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) <> 2 THEN
    RAISE EXCEPTION 'views *_live ausentes ou com outro dono: 057 não está aplicada';
  END IF;
END
$guard$;

DROP VIEW hermes_history.monthly_seller_activity_v1;
DROP VIEW hermes_history.monthly_commercial_v2;
DROP VIEW hermes_history.history_aggregate_status;
DROP FUNCTION hermes_history.refresh_history_aggregates();
DROP TABLE hermes_history.monthly_seller_activity_v1_snapshot;
DROP TABLE hermes_history.monthly_commercial_v2_snapshot;
DROP TABLE hermes_history.history_aggregate_refresh;

ALTER VIEW hermes_history.monthly_commercial_v2_live RENAME TO monthly_commercial_v2;
ALTER VIEW hermes_history.monthly_seller_activity_v1_live RENAME TO monthly_seller_activity_v1;
COMMENT ON VIEW hermes_history.monthly_commercial_v2 IS
  'Hermes contract: month x raw_store; valid real dates only; valor_pago from noncancelled records; six raw store codes; no invented months.';
COMMENT ON VIEW hermes_history.monthly_seller_activity_v1 IS
  'Hermes contract: month x raw_store x seller_code; seller_label is exactly Código + code; no names or cross-store identity inferred.';
GRANT SELECT ON hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1
  TO hermes_history_reader;

-- Same final check as 055/056, for both views.
DO $verify$
DECLARE
  reader CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = 'hermes_history_reader');
  v regclass;
BEGIN
  FOREACH v IN ARRAY ARRAY['hermes_history.monthly_commercial_v2'::regclass,
    'hermes_history.monthly_seller_activity_v1'::regclass] LOOP
    IF (SELECT relowner FROM pg_class WHERE oid = v) <>
       (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
      RAISE EXCEPTION '%: dono diferente do papel que aplica', v;
    END IF;
    IF NOT coalesce((SELECT 'security_barrier=true' = ANY (reloptions) FROM pg_class WHERE oid = v), false) THEN
      RAISE EXCEPTION '%: security_barrier ausente', v;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = v AND a.grantee <> c.relowner
        AND (a.grantee <> reader OR a.privilege_type <> 'SELECT' OR a.is_grantable)
    ) THEN
      RAISE EXCEPTION '%: concessão inesperada na ACL (só o dono e SELECT para hermes_history_reader)', v;
    END IF;
    IF NOT has_table_privilege('hermes_history_reader', v, 'SELECT') THEN
      RAISE EXCEPTION '%: hermes_history_reader sem SELECT', v;
    END IF;
  END LOOP;
  IF has_table_privilege('hermes_history_reader', 'softcom_import.cadastro_de_vendas', 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
END
$verify$;

COMMIT;
```
