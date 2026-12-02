# Hermes — aplicação em produção dos agregados persistentes (057–059)

Procedimento para a **frente do ChatGPT** executar no Supabase de produção
(`softcom-grupo-erick`, `yxmdrrwqxwzsdgcgskrm`, PostgreSQL 17), conectada como
`postgres` (não superusuário), **depois** de 055 e 056 (aplicadas em 02/12).

Desenho, diagnóstico, alternativas e a correção do P0 da auditoria:
`HERMES_BI_PERSISTENT_AGGREGATES.md`.

Este procedimento cobre:

- pré-validação (retrato "antes");
- a aprovação humana da alteração estrutural na tabela de origem;
- aplicação de 057 e 058 e a primeira atualização;
- permissões, isolamento e preservação da V1;
- reconciliação exata;
- benchmark real (B0, B1, B1c, B1p e B2–B9) com critérios de aceite;
- operação, automação (059, opcional) e rollback.

> ⚠️ **ALTERAÇÃO ESTRUTURAL NA TABELA DE ORIGEM — exige aprovação humana
> registrada antes do passo G2a (critério C0).**
>
> A 057 acrescenta **um gatilho** a `softcom_import.cadastro_de_vendas`. É a
> única mudança na tabela de origem:
>
> ```sql
> CREATE TRIGGER hermes_history_source_change
>   AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON softcom_import.cadastro_de_vendas
>   FOR EACH STATEMENT EXECUTE FUNCTION hermes_history.record_source_change();
> ALTER TABLE softcom_import.cadastro_de_vendas ENABLE ALWAYS TRIGGER hermes_history_source_change;
> ```
>
> **Não muda:** colunas, linhas, índices, dono e permissões da tabela.
>
> **Efeito em cada importação:**
>
> - cada instrução que escreve na tabela grava, na mesma transação, uma linha em
>   `hermes_history.source_change_log`: uma por transação, só com o id dela;
> - importações concorrentes não esperam umas pelas outras;
> - uma importação desfeita não deixa registro.
>
> **Riscos a aprovar:**
>
> - se o registro falhar, a escrita falha junto: consistência acima da
>   disponibilidade da importação;
> - a criação do gatilho pega um lock curto na tabela. Se houver uma importação
>   em andamento, a 057 desiste em 2 s e nada muda.
>
> Rollback: `rollback/057_untrack_sales_source_versions.sql` devolve a tabela à
> estrutura de antes.

**Fora deste procedimento:**

- ligar `HERMES_HISTORY_COMMERCIAL_VIEW`, `HERMES_HISTORY_SELLER_ENABLED` ou `HERMES_HISTORY_SELLER_VIEW`;
- reiniciar o Hermes ou fazer deploy;
- mudar permissões além do que 057–059 fazem;
- aumentar timeouts, `work_mem` ou limites da sessão;
- importar dados ou escrever na tabela bruta;
- mexer na V1, no crediário, no Linx ou na VPS;
- agendar a atualização automática (G8 só descreve; agendar exige outra aprovação).

Todo o SQL abaixo foi ensaiado, na mesma ordem, num PostgreSQL descartável com
massa no formato da produção. A prova SQL do CI roda em PostgreSQL 16 e 17.6.
Referência na seção 12.

## 0. Regras de execução

1. Executar **somente** o SQL deste documento, na ordem, e registrar a saída de cada passo no relatório (seção 11).
2. **Parar no primeiro critério bloqueador reprovado** (marcado 🛑). Depois da aplicação, uma reprovação de segurança, preservação ou reconciliação aciona o rollback (G9).
3. Passos que escrevem:
   - G2a, aplicação da 057, só com C0 aprovado;
   - G2b, aplicação da 058;
   - G3, primeira atualização;
   - G8, só se a automação for aprovada: aplicação da 059;
   - G9, só se acionado: rollback.

   Todo o resto é somente leitura.
4. Se alguma consulta atingir o limite de tempo da sessão, **não aumentar o limite**: registrar e reportar.
5. **Fonte do SQL:** os arquivos do Git (`platform/migrations/hermes/`) no commit informado na entrega. O apêndice A é uma cópia gerada desses arquivos. Conferir o sha256:
   - `057_track_sales_source_versions.sql` → `d823f49971c647ac820bf2713926e8f2aabb9539ca0d91f353008435c7a67974`
   - `058_persist_history_aggregates.sql` → `2046b20a7ff758207f66fda02893e6d62be1dd05dfeb08df43e69503a849461e`
   - `059_create_history_refresher_role.sql` → `513beec96549a836b109067330dcac201764f1dd94bb62c0ab86a792e7c90f31`
   - `rollback/057_untrack_sales_source_versions.sql` → `7e985bd69b2868f00770e08ecaf91ea1f132fd1b909051231aa2c3c3469cb300`
   - `rollback/058_restore_live_history_views.sql` → `bc886dde840e3c49085964a8e0ebd3bbb05e0fca0a677f14c50cdc778cdfe47f`
   - `rollback/059_drop_history_refresher_role.sql` → `e3d9f02445a57ece8daa5f29dd15203bc84c59b2773b0cbbcd3131460528775d`
6. Nenhuma importação em `softcom_import.cadastro_de_vendas` durante G2 e G3.
7. As flags V2 e de vendedores continuam **desligadas** do começo ao fim.

### O que 057, 058 e 059 fazem

| Migration | Efeito |
| --- | --- |
| 057 | Cria `hermes_history.source_change_log` (dono, RLS) e `record_source_change()`. Esta é `SECURITY DEFINER`, com `search_path` fixo, sem argumentos e sem `EXECUTE` para ninguém. Acrescenta o gatilho por instrução à tabela de origem: **mudança estrutural** |
| 058 | Renomeia as views de 055/056 para `*_live`, com mesmo OID, definição e opções: **nenhuma linha de SQL de 055/056 muda**. Cria os retratos (`*_snapshot`), o controle (`history_aggregate_refresh`), a auditoria (`history_aggregate_refresh_runs`), a guarda (`history_aggregate_freshness`) e o status (`history_aggregate_status`). Recria `monthly_commercial_v2` e `monthly_seller_activity_v1` com os mesmos nomes e colunas: retrato enquanto atual, ao vivo caso contrário. Cria a atualização manual `refresh_history_aggregates()` e a automática `refresh_history_aggregates_if_stale()`, as duas só do dono |
| 059 (opcional) | Cria `hermes_history_refresher`: `NOLOGIN`, sem herança, só com `EXECUTE` na atualização automática |

**Como a guarda decide.** Atual só se:

- nenhum registro de escrita confirmado ficou fora do snapshot MVCC da instrução que leu a fonte;
- gatilho, função, registro, tabela de origem e views ao vivo são, no catálogo, os mesmos que a atualização viu;
- valem os limites de calendário.

Nada disso usa estatísticas. Até a primeira atualização (G3), nada muda para o leitor: a guarda responde ao vivo.

## 1. Fase G0 — Identificação (bloqueador)

```sql
SELECT current_database() AS banco, current_user AS papel,
       (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superusuario,
       current_setting('server_version') AS versao,
       current_setting('transaction_isolation') AS isolamento,
       (SELECT pg_get_userbyid(c.relowner) || '/' || c.relkind::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'softcom_import' AND c.relname = 'cadastro_de_vendas') AS tabela_origem_dono_tipo,
       to_regclass('hermes_history.monthly_commercial_v2') AS v2,
       to_regclass('hermes_history.monthly_seller_activity_v1') AS vendedores,
       to_regclass('hermes_history.source_change_log') AS registro_057,
       to_regclass('hermes_history.monthly_commercial_v2_live') AS v2_live_058,
       to_regclass('hermes_history.history_aggregate_refresh') AS controle_058,
       (SELECT count(*) FROM pg_roles WHERE rolname = 'hermes_history_refresher') AS papel_059,
       to_regclass('hermes_history.monthly_commercial_2025_2026_v1') AS v1,
       to_regclass('hermes_history.monthly_product_activity_v1') AS produtos;
```

🛑 Esperado:

- `papel = postgres`, `superusuario = false`, versão 17.x, `isolamento = read committed`;
- `tabela_origem_dono_tipo = postgres/r`;
- `v2`, `vendedores`, `v1` e `produtos` preenchidos;
- `registro_057`, `v2_live_058` e `controle_058` **vazios**, e `papel_059 = 0`.

Se algum objeto de 057–059 existir, parar e reportar: não reaplicar por cima.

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
FROM (VALUES ('hermes_history_reader'), ('hermes_history_login'), ('anon'), ('authenticated'), ('service_role'),
             ('hermes_history_refresher')) r(papel)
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
                   ('tabela', 'hermes_history.history_aggregate_refresh_runs'),
                   ('tabela', 'hermes_history.history_aggregate_freshness'),
                   ('tabela', 'hermes_history.history_aggregate_status'),
                   ('tabela', 'hermes_history.source_change_log'),
                   ('funcao', 'hermes_history.record_source_change()'),
                   ('funcao', 'hermes_history.refresh_history_aggregates(text)'),
                   ('funcao', 'hermes_history.refresh_history_aggregates_if_stale()')) o(tipo, objeto)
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
-- Privilégios padrão de quem aplica (informativo: 057/058 revogam o que eles concederem e o bloco final recusa sobras).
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

### G1e — Tabela de origem: estrutura, gatilhos e quem escreve (comparar em G4g e G9)

```sql
-- Estrutura e permissões da tabela de origem. Só catálogo; nenhum dado é lido.
SELECT c.oid::bigint AS oid, pg_get_userbyid(c.relowner) AS dono, c.relacl::text AS acl,
       (SELECT md5(string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod), ', ' ORDER BY a.attnum))
        FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS colunas_md5,
       (SELECT count(*) FROM pg_index i WHERE i.indrelid = c.oid) AS indices,
       (SELECT coalesce(string_agg(t.tgname || ' (' || t.tgenabled::text || ')', ', ' ORDER BY t.tgname), '(nenhum)')
        FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AS gatilhos,
       c.relrowsecurity AS rls
FROM pg_class c WHERE c.oid = 'softcom_import.cadastro_de_vendas'::regclass;
```

```sql
-- Quem pode escrever na tabela de origem (todos os papéis com algum privilégio de escrita). Informativo:
-- o gatilho registra a escrita de qualquer um deles; nenhum precisa de privilégio em hermes_history.
SELECT r.rolname, r.rolsuper, r.rolbypassrls,
       has_table_privilege(r.oid, 'softcom_import.cadastro_de_vendas', 'INSERT') AS insert,
       has_table_privilege(r.oid, 'softcom_import.cadastro_de_vendas', 'UPDATE') AS update,
       has_table_privilege(r.oid, 'softcom_import.cadastro_de_vendas', 'DELETE') AS delete,
       has_table_privilege(r.oid, 'softcom_import.cadastro_de_vendas', 'TRUNCATE') AS truncate
FROM pg_roles r
WHERE has_table_privilege(r.oid, 'softcom_import.cadastro_de_vendas', 'INSERT,UPDATE,DELETE,TRUNCATE')
ORDER BY 1;
```

Registrar as duas saídas. 🛑 Se `gatilhos` já mostrar `hermes_history_source_change`, parar: a 057 não pode estar aplicada.

## 3. Critério C0 — Aprovação humana da alteração estrutural (bloqueador)

Antes de G2a, registrar no relatório:

- quem aprovou;
- quando;
- a referência da aprovação (mensagem ou ticket);
- que a aprovação cobre exatamente o gatilho do quadro do início deste documento e os riscos listados ali.

🛑 Sem esse registro, parar em G1.

## 4. Fase G2 — Aplicação (escrita)

Pré-condições:

- G0, G1 e C0 aprovados;
- flags V2 e de vendedores **desligadas**;
- retratos G1a–G1e registrados;
- nenhuma importação em andamento.

Usar `apply_migration` do Supabase MCP ou o SQL Editor, como `postgres`, cada arquivo numa única transação. Se a ferramenta recusar `BEGIN;` / `COMMIT;` por já abrir a própria transação, remover **somente** essas duas linhas.

### G2a — 057 (registro transacional de escritas; altera a tabela de origem)

Aplicar o conteúdo **exato** de `057_track_sales_source_versions.sql` (apêndice A.1), com o nome `057_track_sales_source_versions`.

```sql
-- O gatilho, como aplicado. Esperado: uma linha, tipo 60 (AFTER, por instrução, INSERT+DELETE+UPDATE+TRUNCATE), estado A (ALWAYS).
SELECT t.tgname, t.tgtype, t.tgenabled, t.tgfoid::regprocedure AS funcao, p.prosecdef AS security_definer,
       p.proconfig::text AS configuracao, p.proacl::text AS acl
FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
WHERE t.tgrelid = 'softcom_import.cadastro_de_vendas'::regclass AND NOT t.tgisinternal
ORDER BY 1;
```

🛑 Esperado:

- os gatilhos de G1e, mais exatamente `hermes_history_source_change`, `tgtype = 60` e `tgenabled = A`;
- `funcao = hermes_history.record_source_change()`, `security_definer = true`;
- `configuracao = {"search_path=pg_catalog, pg_temp"}`;
- `acl = {postgres=X/postgres}`.

### G2b — 058 (agregados persistentes)

Aplicar o conteúdo **exato** de `058_persist_history_aggregates.sql` (apêndice A.2), com o nome `058_persist_history_aggregates`.

Depois, rodar G0 de novo: `registro_057`, `v2_live_058` e `controle_058` preenchidos, e `papel_059 = 0`.

🛑 Qualquer erro aborta a transação daquela migration, e nada dela fica gravado. Possíveis mensagens:

- `softcom_import.cadastro_de_vendas ausente, não é tabela comum ou tem outro dono`;
- `057 já aplicada ...` ou `058 já aplicada ...`;
- `057 ausente: o registro transacional de escritas é pré-requisito`;
- `views 055/056 ausentes, com outro dono ou sem security_barrier`;
- `hermes_history_reader com atributos inesperados`;
- `057: ...` ou `058: concessão inesperada na ACL ...`;
- `... security_barrier ausente`, `... RLS desligada ...` ou `... dono diferente ...`;
- `058: colunas de ... diferentes das da view aplicada`;
- `058: o leitor não executa as funções de snapshot ...`;
- `... acesso à tabela bruta`;
- `lock timeout`: havia uma escrita ou leitura com lock naquele instante. Repetir uma vez; se falhar de novo, reportar.

Se G2a passar e G2b falhar: registrar a mensagem e decidir entre corrigir e reaplicar a 058 ou fazer o rollback da 057 (G9).

## 5. Fase G3 — Primeira atualização (escrita)

```sql
-- Refaz os dois retratos numa transação (o padrão READ COMMITTED da sessão). Leitores nunca são bloqueados.
SELECT * FROM hermes_history.refresh_history_aggregates();
```

🛑 Esperado:

- `commercial_rows = 400` e `seller_rows = 3742` (ou os valores de G1c);
- `last_included_day = 2026-06-08`;
- `next_change_key` vazio (não há data futura na fonte);
- `commercial_signature` e `seller_rollup_signature` **iguais às de G1c** (`7e199fc5fbf3c1ad18fd2ea3cb7b16a4`, se a fonte não mudou);
- `source_snapshot` preenchido (o snapshot MVCC da leitura).

No ensaio, a atualização levou 2,8 a 3,7 s. Em produção, espere algo entre 10 e 30 s.

Se a sessão interromper por tempo, nada foi gravado e as views continuam respondendo ao vivo. Reportar, sem aumentar limites.

```sql
SELECT fresh, refreshed_at, refreshed_by, commercial_rows, seller_rows, last_included_day, next_change_key,
       pending_writes, stale_since, last_run_origin, last_run_status, consecutive_failures
FROM hermes_history.history_aggregate_status;
```

🛑 Esperado:

- `fresh = true` e `pending_writes = 0`;
- `last_run_origin = manual` e `last_run_status = refreshed`;
- `consecutive_failures = 0`.

## 6. Fase G4 — Pós-validação (permissões, isolamento, preservação)

### G4a — Objetos de 057/058: dono, opções, RLS, ACL, funções

```sql
SELECT c.relname, c.relkind::text AS tipo, pg_get_userbyid(c.relowner) AS dono, c.reloptions::text AS opcoes,
       c.relrowsecurity AS rls, c.relacl::text AS acl
FROM pg_class c
WHERE c.relnamespace = 'hermes_history'::regnamespace AND c.relkind IN ('r', 'v', 'S')
  AND c.relname NOT IN ('monthly_commercial_2025_2026_v1', 'monthly_product_activity_v1')
UNION ALL
SELECT p.oid::regprocedure::text, CASE WHEN p.prosecdef THEN 'função definer' ELSE 'função invoker' END,
       pg_get_userbyid(p.proowner), p.proconfig::text, NULL, p.proacl::text
FROM pg_proc p WHERE p.pronamespace = 'hermes_history'::regnamespace
ORDER BY 1;
```

🛑 Esperado. Todos com `dono = postgres`; no PostgreSQL 17 o dono aparece como `arwdDxtm`.

| Objeto | Tipo | Opções / configuração | RLS | ACL |
| --- | --- | --- | --- | --- |
| `hermes_history.record_source_change()` | função definer | `{"search_path=pg_catalog, pg_temp"}` | — | `{postgres=X/postgres}` |
| `hermes_history.refresh_history_aggregates(text)` | função invoker | `{"search_path=pg_catalog, pg_temp",lock_timeout=5s}` | — | `{postgres=X/postgres}` |
| `hermes_history.refresh_history_aggregates_if_stale()` | função definer | `{"search_path=pg_catalog, pg_temp",lock_timeout=5s}` | — | `{postgres=X/postgres}` |
| `history_aggregate_freshness` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres}` |
| `history_aggregate_refresh` | r | — | true | `{postgres=arwdDxt/postgres}` |
| `history_aggregate_refresh_runs` | r | — | true | `{postgres=arwdDxt/postgres}` |
| `history_aggregate_refresh_runs_id_seq` | S | — | false | `{postgres=rwU/postgres}` |
| `history_aggregate_status` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres}` |
| `monthly_commercial_v2` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres,hermes_history_reader=r/postgres}` |
| `monthly_commercial_v2_live` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres}` |
| `monthly_commercial_v2_snapshot` | r | — | true | `{postgres=arwdDxt/postgres}` |
| `monthly_seller_activity_v1` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres,hermes_history_reader=r/postgres}` |
| `monthly_seller_activity_v1_live` | v | `{security_barrier=true}` | false | `{postgres=arwdDxt/postgres}` |
| `monthly_seller_activity_v1_snapshot` | r | — | true | `{postgres=arwdDxt/postgres}` |
| `source_change_log` | r | — | true | `{postgres=arwdDxt/postgres}` |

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
- nas linhas novas, `false` / `false` para **todos** os papéis, inclusive `hermes_history_reader` e `hermes_history_login`:
  - `*_live` e `*_snapshot`;
  - `history_aggregate_*` e `source_change_log`;
  - as três funções;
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
    'hermes_history.history_aggregate_refresh', 'hermes_history.history_aggregate_refresh_runs',
    'hermes_history.history_aggregate_freshness', 'hermes_history.history_aggregate_status',
    'hermes_history.source_change_log', 'softcom_import.cadastro_de_vendas'] LOOP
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
  BEGIN
    PERFORM * FROM hermes_history.refresh_history_aggregates_if_stale();
    RAISE EXCEPTION 'FALHA: hermes_history_reader executou a atualização automática';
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
  - `history_aggregate_refresh`, `history_aggregate_refresh_runs` (e a sequência `history_aggregate_refresh_runs_id_seq`), `history_aggregate_freshness` e `history_aggregate_status`;
  - `source_change_log`;
  - os índices de chave primária (`*_pkey`, cinco);
  - as três funções.

### G4g — Tabela de origem: só o gatilho mudou

Rodar de novo as duas consultas de G1e.

🛑 Esperado:

- `oid`, `dono`, `acl`, `colunas_md5`, `indices` e `rls` **iguais** aos de G1e;
- `gatilhos` = os de antes mais `hermes_history_source_change (A)`;
- a lista de quem escreve, igual.

## 7. Fase G5 — Reconciliação exata e atualidade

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

🛑 Esperado: as mesmas linhas e assinaturas de G1c, e iguais às de G3.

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

### G5e — A guarda não depende de estatísticas

Leitura apenas. As provas com escrita ficam no ensaio e no CI (seção 12), porque este procedimento não escreve na tabela bruta.

```sql
-- O registro de escritas e o snapshot gravado. Esperado: pendentes = 0, fresh = true.
SELECT f.fresh,
       (SELECT count(*) FROM hermes_history.source_change_log) AS registros_mantidos,
       s.pending_writes AS pendentes,
       r.source_snapshot::text AS snapshot_da_leitura,
       (SELECT t.tgenabled FROM pg_trigger t WHERE t.oid = r.trigger_oid) AS gatilho
FROM hermes_history.history_aggregate_refresh r
CROSS JOIN hermes_history.history_aggregate_freshness f
CROSS JOIN hermes_history.history_aggregate_status s;
```

🛑 Esperado: `fresh = true`, `pendentes = 0` e `gatilho = A`.

## 8. Fase G6 — Benchmark real

As B1–B9 são as **mesmas** de `HERMES_BI_V2_PRODUCTION_APPLICATION.md` (seção 6), sem alteração. Foram geradas do código do Hermes, que não muda.

Protocolo:

1. Rodar cada consulta **3 vezes** seguidas: B1–B9 e as três abaixo.
2. Registrar a `Execution Time` de cada execução e as linhas `temp read/written`.
3. Calcular a mediana e o máximo.

```sql
-- B0: só a guarda de atualidade (o que toda consulta do Hermes paga a mais).
EXPLAIN (ANALYZE, BUFFERS)
SELECT fresh FROM hermes_history.history_aggregate_freshness;
```

```sql
-- B1c: a parte comercial do B1 (leitura diária da cobertura).
EXPLAIN (ANALYZE, BUFFERS)
SELECT 'commercial' AS scope, raw_store, month, MAX(last_day) AS last_day FROM hermes_history.monthly_commercial_v2
WHERE month IS NOT NULL GROUP BY raw_store, month ORDER BY 1, 3, 2 LIMIT 5000;
```

```sql
-- B1p: a parte de produtos do B1 (V1, fora do escopo de 057/058).
EXPLAIN (ANALYZE, BUFFERS)
SELECT 'products', NULL, month, NULL FROM hermes_history.monthly_product_activity_v1
WHERE month IS NOT NULL GROUP BY month ORDER BY 1, 3, 2 LIMIT 5000;
```

Critérios:

| Consulta | Aprova (obrigatório) | Meta | Não aprova |
| --- | --- | --- | --- |
| B0 | máximo ≤ 50 ms | ≤ 5 ms | reportar |
| B2–B9 | máximo ≤ 2.500 ms e `temp read/written` = 0 | máximo ≤ 1.000 ms | qualquer máximo > 2.500 ms ou com blocos temporários: reportar |
| B1c | máximo ≤ 2.500 ms | ≤ 1.000 ms | reportar |
| B1 | máximo ≤ 2.500 ms | ≤ 1.000 ms | B1 > 2.500 ms com B1c ≤ 1.000 ms: o custo é da view de produtos (V1). Rodar a investigação de B1p |

### Investigação de B1p (só se B1 reprovar por causa de produtos)

Somente leitura; a V1 não é alterada.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT month FROM hermes_history.monthly_product_activity_v1 GROUP BY month;
```

```sql
-- Tamanho da fonte de produtos e o que a view faz (sem ler dados).
SELECT pg_size_pretty(pg_relation_size('softcom_import.vendas_efetuadas')) AS heap,
       (SELECT reltuples::bigint FROM pg_class WHERE oid = 'softcom_import.vendas_efetuadas'::regclass) AS linhas_estimadas,
       (SELECT count(*) FROM pg_depend d JOIN pg_rewrite rw ON rw.oid = d.objid
        WHERE rw.ev_class = 'hermes_history.monthly_product_activity_v1'::regclass
          AND d.refobjid = 'softcom_import.vendas_efetuadas'::regclass) > 0 AS view_le_vendas_efetuadas;
```

Reportar:

- tempos, blocos temporários e o nó mais caro;
- tamanho da fonte.

A V1 de produtos não muda neste procedimento. Um caminho para a cobertura de produtos (retrato próprio, com uma fonte nova no Hermes) seria outra frente, com aprovação própria.

## 9. Fase G7 — Critérios objetivos de aceite

| ID | Critério | Fonte | Bloqueia? |
| --- | --- | --- | --- |
| C0 | Aprovação humana da alteração estrutural registrada | Seção 3 | 🛑 antes de G2a |
| C1 | Ambiente certo, `postgres` sem superusuário, origem do `postgres`, 057–059 ausentes | G0 | 🛑 |
| C2 | Retratos registrados; assinaturas ao vivo comercial = vendedores | G1a–G1e | 🛑 |
| C3 | 057 aplicada: um gatilho, tipo 60, `ALWAYS`, função definer com `search_path` fixo e ACL do dono | G2a | 🛑 |
| C4 | 058 aplicada sem erro (bloco de verificação aprovado) | G2b | 🛑 |
| C5 | Primeira atualização: linhas e assinaturas = G1c; `fresh = true`; `pending_writes = 0` | G3 | 🛑 |
| C6 | Objetos: dono, opções, RLS, ACL e funções exatamente como em G4a; contrato de colunas igual | G4a, G4b | 🛑 |
| C7 | Views de 055/056 intactas como `*_live` (OID, definição, opções) | G4c | 🛑 |
| C8 | Matriz: o leitor lê só as duas views do contrato; nenhum outro acesso para ninguém; nada a PUBLIC | G4d, (G4e) | 🛑 |
| C9 | V1, produtos e papéis preservados; inventário = antes + exatamente os objetos de 057/058 | G4f | 🛑 |
| C10 | Tabela de origem: só o gatilho novo (estrutura, ACL e escritores iguais) | G4g | 🛑 |
| C11 | Reconciliação: retrato = ao vivo (0/0); assinaturas; F4a/F4c/F4d1/F4e como em 02/12; guarda escolhe o retrato; pendentes 0 | G5a–G5e | 🛑 |
| C12 | B0 ≤ 50 ms; B1, B1c e B2–B9 com máximo ≤ 2.500 ms; B2–B9 sem blocos temporários | G6 | Para ativar a V2 e os vendedores |
| C13 | Meta: B2–B9 e B1c ≤ 1.000 ms; B1p reportado e, se preciso, investigado | G6 | Meta (reportar se não atingida) |

- **C0 a C11 aprovados:** 057 e 058 aplicadas e reconciliadas, com as flags ainda desligadas.
- **C12 aprovado:** a V2 comercial e os vendedores ficam aptos a uma aprovação específica de ativação, que não faz parte deste procedimento.

## 10. Fases G8 e G9 — Operação, automação e rollback

### Depois de cada importação da fonte (manual)

Qualquer escrita confirmada em `softcom_import.cadastro_de_vendas` desliga o retrato **na hora**, na mesma transação da escrita:

- `insert`, `update`, `delete`, `COPY` e `TRUNCATE`;
- inclusive sob `session_replication_role = replica`.

Também desligam o retrato:

- desativar, remover ou trocar o gatilho ou a função dele;
- reescrever ou renomear a tabela;
- truncar o registro;
- redefinir uma view `*_live`.

Uma importação desfeita não desliga o retrato.

A partir daí, as views do contrato respondem **ao vivo**: exatas, mas lentas como antes. Para voltar ao retrato:

```sql
SELECT * FROM hermes_history.refresh_history_aggregates();
SELECT fresh, refreshed_at, commercial_rows, seller_rows, last_included_day, next_change_key
FROM hermes_history.history_aggregate_status;
```

Esperado: `fresh = true`.

Uma data futura na fonte também desliga o retrato quando o dia dela chegar, pelo campo `next_change_key`. Basta atualizar de novo.

### G8 — Atualização automática (desenho; agendar exige aprovação própria)

`refresh_history_aggregates_if_stale()` é a entrada para um agendador:

| Requisito | Como |
| --- | --- |
| Identidade dedicada e privilégio mínimo | 059 cria `hermes_history_refresher`: `NOLOGIN`, sem herança, só `EXECUTE` nesta função. A função é `SECURITY DEFINER`, com `search_path` fixo e sem argumentos. O papel não lê dados, não roda a atualização manual e não recebe nada do leitor. **O Hermes não ganha acesso nenhum** |
| Idempotência | Com o retrato atual, devolve `fresh` e não escreve nada |
| Concorrência | `LOCK ... NOWAIT` no controle: com outra atualização em andamento, devolve `busy` |
| Auditoria | Cada atualização bem-sucedida (manual ou automática) e cada falha automática fica em `history_aggregate_refresh_runs`: origem, papel de sessão, início, fim, linhas, assinaturas e erro (código e mensagem, sem dados) |
| Última importação e atualização | Em `history_aggregate_status`: `last_source_write_at`, `pending_writes`, `stale_since`, `refreshed_at`, `last_run_*` |
| Falha | A tentativa é desfeita: o retrato anterior fica e, como está desatualizado, o leitor recebe a resposta ao vivo, exata. Devolve `failed` com o código |
| Nova tentativa controlada | Espera 5, 10, 20, 40 e 60 min depois de falhas seguidas (`backoff`). Depois de 5 falhas seguidas, devolve `halted` até uma atualização manual bem-sucedida |
| Monitoramento | Alertar se `fresh = false` com `stale_since` há mais de 2 h, se `last_run_status = failed`, se `consecutive_failures >= 3`, ou se a função devolver `halted` |
| Segredos | Nenhum no código nem nas migrations. A 059 não cria senha |

Opções de agendamento, a decidir na aprovação da automação:

1. **`pg_cron` no próprio banco**, a cada 15 min, chamando a função como `hermes_history_refresher`. Exige habilitar a extensão e definir como o job assume o papel (por exemplo, `cron.schedule_in_database` com esse usuário).
2. **Fim do script de importação na VPS.** Depois do `COMMIT` da importação, chama a mesma função por um login dedicado, membro só de `hermes_history_refresher`. A senha fica no cofre de segredos da VPS, nunca no código.

Em qualquer opção, o resultado de cada chamada (`status`, `detail`) vai para o log do agendador.

Para aplicar a 059 (só depois de aprovada a automação):

1. Aplicar `059_create_history_refresher_role.sql` (apêndice A.3) com o nome `059_create_history_refresher_role`.
2. Rodar G1d de novo: `hermes_history_refresher` com `leitura_ou_execucao = true` **só** em `hermes_history` (schema) e em `refresh_history_aggregates_if_stale()`, e `false` em todo o resto.

### G9 — Rollback

Acionar **imediatamente** se C3, C6, C7, C8, C9, C10 ou C11 reprovarem depois da aplicação.

A ordem é sempre **059 → 058 → 057**. Cada rollback recusa rodar fora de ordem. Antes do rollback da 059, parar o agendador.

1. **059, se aplicada:** `rollback/059_drop_history_refresher_role.sql` (apêndice A.6), com o nome `059_drop_history_refresher_role`.
2. **058:** `rollback/058_restore_live_history_views.sql` (apêndice A.5), com o nome `058_restore_live_history_views`. O que ele faz, numa transação só (um leitor nunca vê um estado intermediário):
   - apaga os objetos da 058;
   - renomeia as `*_live` de volta;
   - devolve o `SELECT` ao leitor;
   - confere tudo antes do `COMMIT`.
3. **057:** `rollback/057_untrack_sales_source_versions.sql` (apêndice A.4), com o nome `057_untrack_sales_source_versions`. Remove o gatilho, a função e o registro, e a tabela de origem volta à estrutura de G1e.

Depois:

- G0: `registro_057`, `v2_live_058` e `controle_058` vazios, e `papel_059 = 0`;
- G1a idêntico ao de antes (OID, ACL, opções, definição md5);
- G1b idêntico;
- G1c com as mesmas assinaturas;
- G1e idêntico (sem `hermes_history_source_change`);
- inventário de G1d igual ao de antes.

Com 057–059 aplicadas, o rollback de 055/056 (`HERMES_BI_V2_PRODUCTION_APPLICATION.md`, seção 8) só pode rodar **depois** dos três acima.

## 11. Relatório a devolver

```text
Execução 057–059 — data/hora (UTC), executor, commit e sha256 conferidos (seis arquivos)
G0: <saída>                                                     C1: OK/FALHA
G1: G1a (oid, md5), G1b, checksum V1, G1c (linhas, assinaturas), matriz, PUBLIC, papéis, inventário, G1e (estrutura, escritores)
                                                                C2: OK/FALHA
C0: aprovação da alteração estrutural (quem, quando, referência) C0: OK/AUSENTE
G2a: 057 <ok/erro> + gatilho                                    C3: OK/FALHA
G2b: 058 <ok/erro>                                              C4: OK/FALHA
G3: refresh <saída, duração>, status                            C5: OK/FALHA
G4: G4a, G4b, G4c, matriz/PUBLIC depois, G4e (ou n/a), G4f, G4g C6..C10: OK/FALHA
G5: G5a (comercial, vendedores), G5b, F4a, F4c, F4d1, F4e, G5d (plano), G5e
                                                                C11: OK/FALHA
G6: B0, B1..B9, B1c, B1p (3 tempos, mediana, máx, temp); investigação de B1p se aplicável
                                                                C12, C13: OK/FALHA
G8: 059 não aplicada / aplicada (com aprovação: referência)
Rollback: não acionado / acionado (motivo, saídas pós-rollback)
Flags V2/vendedores: DESLIGADAS (confirmar)
```

## 12. Referência do ensaio e das provas

**Massa sintética no formato da produção** (PostgreSQL 16 descartável, dois núcleos, sem dado real):

- 439.724 linhas (439.722 elegíveis), 85 meses, 400 agregados comerciais e 3.982 de vendedores;
- heap de 360 MB, `work_mem` de 2184 kB, `jit` desligado.

Blocos temporários com 055/056, ensaio × produção:

| Consultas | Ensaio | Produção |
| --- | --- | --- |
| B1 | 2.348 | 3.132 |
| B2–B6 | 7.338 | 8.086 |
| B7–B9 | 9.023 | 9.802 |

A forma da massa está próxima da real. A produção ficou cerca de 3,3× mais lenta que o ensaio.

**Ensaio deste procedimento** na massa acima, todo o SQL na ordem, de G0 a G9, sem nenhum erro:

| Consulta | 055/056 (ensaio) | 057/058 com retrato (ensaio) |
| --- | --- | --- |
| B0 (guarda) | — | 0,7–1,0 ms |
| B1 (com a fixture de produtos) | 0,68–0,78 s | 33–36 ms |
| B1c | — | 1,6–1,8 ms |
| B1p (fixture de produtos, 57 mil itens) | — | 20–39 ms |
| B2–B6 | 1,08–1,45 s | 0,9–1,7 ms (1,6–2,2 ms como leitor) |
| B7–B9 | 1,34–1,87 s | 3,6–4,5 ms (6,3–6,8 ms como leitor) |
| Blocos temporários | 2.348–9.043 | 0 |

- **Primeira atualização:** 2,8 a 3,6 s; 400 e 3.982 linhas; assinaturas comercial = vendedores; `fresh = true` e `pending_writes = 0`.
- **G2a:** gatilho tipo 60, `A`, função definer com `search_path` fixo e ACL `{postgres=X/postgres}`.
- **G4c:** as `*_live` com os mesmos OIDs e md5 de definição de G1a.
- **G4g:** a tabela de origem com o mesmo OID, dono, ACL, colunas e índices; só ganhou `hermes_history_source_change (A)`.
- **G5a:** 0 e 0 nas duas comparações.
- **F4a:** 107 = 107 linhas, zero divergências.
- **G5d:** o ramo ao vivo fica `never executed`.
- **G8:**
  - a atualização automática devolve `fresh` pelo dono e pelo papel da 059;
  - o papel dedicado aparece na matriz só no schema e na função automática.
- **G9 (059 → 058 → 057):**
  - G0 vazio;
  - G1a idêntico (OIDs, ACL, md5);
  - G1c com as mesmas assinaturas;
  - G1e sem gatilho;
  - inventário igual ao de antes.

**Prova do CI** (`platform/scripts/hermes-business-intelligence-postgres.integration.js`). Passou inteira em PostgreSQL 16 e 17.6, inclusive com reinício real do banco.

O ambiente:

- papel de migração sem superusuário;
- privilégios padrão de pior caso em tabelas, sequências e funções;
- um papel de importação sem nenhum privilégio em `hermes_history`.

Cada caso é verificado logo depois do evento, sem espera e sem estatísticas. Confere-se a atualidade, o ramo que respondeu (lido do plano do leitor) e a igualdade exata com as views ao vivo.

- **Escritas confirmadas:**
  - `insert`, `update`, `delete` e `COPY`;
  - **escrita confirmada com o escritor ainda ocupado**, que é o P0 da auditoria;
  - `TRUNCATE` com recarga;
  - escrita sob `session_replication_role = replica`.
- **Escritas desfeitas** (o retrato continua valendo): importação, savepoint e `TRUNCATE`.
- **Concorrência:**
  - escrita em andamento durante a atualização;
  - escrita confirmada entre a leitura final e o `COMMIT` da atualização;
  - duas importações concorrentes, que não se bloqueiam.
- **Estatísticas, que não contam:**
  - reset das estatísticas;
  - sessão com cache de estatísticas;
  - reinício do banco.
- **Mudanças sem DML:**
  - gatilho desativado, removido e recriado;
  - função trocada;
  - `VACUUM FULL`;
  - registro truncado;
  - view ao vivo redefinida;
  - tabela renomeada (a atualização recusa).
- **Calendário:** data futura e retrato à frente do dia de quem lê.
- **Atualização automática:**
  - sem efeito quando atual, e `busy`;
  - falha registrada com o retrato mantido, `backoff`, nova tentativa e `halted`;
  - papel dedicado só com isso.
- **Aplicação:**
  - recusas por papel inesperado, leitor com atributos inesperados e papel sem posse;
  - rollback exato, duas vezes, nas fixtures e no histórico largo;
  - consultas do Hermes com o retrato entre 1 e 7 ms, sob o limite de 500 ms do CI;
  - guarda (B0) entre 1 e 2 ms.

**Prova negativa do P0** (PostgreSQL 16 e 17.6). O escritor confirma uma venda e continua ocupado, por isso as estatísticas dele não são publicadas. Meio segundo depois:

| Versão | Linhas na tabela bruta | `fresh` | O contrato responde | Ao vivo |
| --- | --- | --- | --- | --- |
| `f174dab`, guarda por estatísticas | 2 | true | 1 (**retrato desatualizado**) | 2 |
| Esta versão, guarda por MVCC | 2 | false | 2 (exato) | 2 |

## Apêndice A — SQL de 057–059 (cópia gerada dos arquivos do Git)

### A.1 `platform/migrations/hermes/057_track_sales_source_versions.sql` (sha256 `d823f49971c647ac820bf2713926e8f2aabb9539ca0d91f353008435c7a67974`)

```sql
-- Hermes business intelligence: transactional record of every write to the
-- sales source, for the persistent aggregates of 058.
--
-- *** STRUCTURAL CHANGE ON THE SOURCE TABLE: HUMAN APPROVAL REQUIRED BEFORE
-- *** ANY PRODUCTION APPLICATION. It adds ONE statement-level trigger to
-- *** softcom_import.cadastro_de_vendas (AFTER INSERT/UPDATE/DELETE/TRUNCATE,
-- *** ENABLE ALWAYS). Columns, rows, indexes, grants and owner do not change.
--
-- Per writing statement the trigger inserts, in the SAME transaction as the
-- write, the id of the writing transaction into hermes_history.source_change_log
-- (one row per transaction; later statements of it are no-ops). A write is
-- therefore visible exactly when its record is (MVCC): no statistics, no lag.
-- A rolled-back write leaves no record. Concurrent writers never wait for each
-- other (different keys). ENABLE ALWAYS keeps it firing under
-- session_replication_role = replica. COPY and TRUNCATE are covered.
--
-- If the record cannot be written, the write fails (consistency over
-- availability of an import). The function runs as its owner (SECURITY
-- DEFINER, fixed search_path, no arguments), so writers need no privilege on
-- hermes_history; nobody but the owner can execute it directly.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
DECLARE
  -- Catalog lookup: answers even for a role without USAGE on softcom_import.
  src CONSTANT oid := (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                       WHERE n.nspname = 'softcom_import' AND c.relname = 'cadastro_de_vendas');
BEGIN
  IF to_regnamespace('hermes_history') IS NULL THEN
    RAISE EXCEPTION 'schema hermes_history ausente: aplicar 055/056 antes';
  END IF;
  IF src IS NULL
     OR (SELECT relkind FROM pg_class WHERE oid = src) <> 'r'
     OR (SELECT relowner FROM pg_class WHERE oid = src)
        <> (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'softcom_import.cadastro_de_vendas ausente, não é tabela comum ou tem outro dono';
  END IF;
  IF to_regclass('hermes_history.source_change_log') IS NOT NULL
     OR to_regprocedure('hermes_history.record_source_change()') IS NOT NULL THEN
    RAISE EXCEPTION '057 já aplicada (registro de escritas existe)';
  END IF;
END
$guard$;

CREATE TABLE hermes_history.source_change_log (
  xid xid8 PRIMARY KEY,
  changed_at timestamptz NOT NULL
);
ALTER TABLE hermes_history.source_change_log ENABLE ROW LEVEL SECURITY;
COMMENT ON TABLE hermes_history.source_change_log IS
  'Hermes: one row per transaction that wrote to softcom_import.cadastro_de_vendas (statement trigger, same transaction). Owner only.';

CREATE FUNCTION hermes_history.record_source_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $record$
BEGIN
  INSERT INTO hermes_history.source_change_log (xid, changed_at)
  VALUES (pg_current_xact_id(), statement_timestamp())
  ON CONFLICT (xid) DO NOTHING;
  RETURN NULL;
END
$record$;
COMMENT ON FUNCTION hermes_history.record_source_change() IS
  'Hermes: statement trigger of softcom_import.cadastro_de_vendas; records the writing transaction. Owner only.';

CREATE TRIGGER hermes_history_source_change
  AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON softcom_import.cadastro_de_vendas
  FOR EACH STATEMENT EXECUTE FUNCTION hermes_history.record_source_change();
ALTER TABLE softcom_import.cadastro_de_vendas ENABLE ALWAYS TRIGGER hermes_history_source_change;

REVOKE ALL ON FUNCTION hermes_history.record_source_change() FROM PUBLIC;
REVOKE ALL ON hermes_history.source_change_log FROM PUBLIC;
DO $grants$
DECLARE
  role_name text;
BEGIN
  -- Supabase default privileges may grant new relations and functions to the API roles.
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'hermes_history_reader'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON hermes_history.source_change_log FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION hermes_history.record_source_change() FROM %I', role_name);
    END IF;
  END LOOP;
END
$grants$;

-- Final check inside the same transaction: anything unexpected aborts it.
DO $verify$
DECLARE
  me CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  src CONSTANT regclass := 'softcom_import.cadastro_de_vendas'::regclass;
  log CONSTANT regclass := 'hermes_history.source_change_log'::regclass;
  fn CONSTANT regprocedure := 'hermes_history.record_source_change()'::regprocedure;
BEGIN
  -- Exactly one recording trigger, on the sales table: AFTER, per statement,
  -- INSERT + DELETE + UPDATE + TRUNCATE (tgtype 4 + 8 + 16 + 32), always enabled.
  IF (SELECT count(*) FROM pg_trigger WHERE tgfoid = fn) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgfoid = fn AND tgrelid = src
                    AND tgname = 'hermes_history_source_change' AND tgtype = 60 AND tgenabled = 'A'
                    AND NOT tgisinternal) THEN
    RAISE EXCEPTION '057: gatilho de registro ausente, duplicado ou com outra forma';
  END IF;
  IF (SELECT relowner FROM pg_class WHERE oid = log) <> me
     OR (SELECT proowner FROM pg_proc WHERE oid = fn) <> me THEN
    RAISE EXCEPTION '057: dono diferente do papel que aplica';
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = fn)
     OR NOT coalesce((SELECT 'search_path=pg_catalog, pg_temp' = ANY (proconfig) FROM pg_proc WHERE oid = fn), false) THEN
    RAISE EXCEPTION '057: função de registro sem SECURITY DEFINER ou sem search_path fixo';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = log) THEN
    RAISE EXCEPTION '057: RLS desligada no registro de escritas';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = log AND a.grantee <> c.relowner)
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = fn AND a.grantee <> p.proowner)
     OR (SELECT proacl IS NULL FROM pg_proc WHERE oid = fn) THEN
    RAISE EXCEPTION '057: concessão inesperada na ACL (registro e função só do dono)';
  END IF;
  IF has_table_privilege('hermes_history_reader', src, 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
END
$verify$;

COMMIT;

-- Rollback (manual, reviewed): rollback/057_untrack_sales_source_versions.sql,
-- only after the rollback of 058.
```

### A.2 `platform/migrations/hermes/058_persist_history_aggregates.sql` (sha256 `2046b20a7ff758207f66fda02893e6d62be1dd05dfeb08df43e69503a849461e`)

```sql
-- Hermes business intelligence: persistent monthly aggregates (follow-up to
-- 055/056), guarded by the transactional write record of 057.
--
-- 055 and 056 stay exactly as applied: their views are RENAMED to *_live
-- (same OID, definition, options and owner) and become the only source of the
-- snapshots. The Hermes contract names keep their columns and become guarded
-- views: the snapshot while it provably matches the source, the live view
-- otherwise (as slow as before, never stale). Until the first refresh, nothing
-- changes for the reader: the guard answers from the live views.
--
-- "Provably" is MVCC, not statistics: the refresh records the snapshot
-- (pg_current_snapshot) of the very statement that reads the source, and the
-- guard looks for any write record (057) committed outside it. It also checks
-- that the recording trigger, its function, the record table, the source table
-- and both live views are catalog-identical to what the refresh saw, and the
-- two calendar bounds of 055/056 (dates up to current_date).
--
-- No source flag, raw data, index, V1 object or runtime is changed.
-- Refresh, by the owner, after each import of softcom_import.cadastro_de_vendas:
--   SELECT * FROM hermes_history.refresh_history_aggregates();
-- Unattended (scheduler; idempotent, serialized, audited, with backoff):
--   SELECT * FROM hermes_history.refresh_history_aggregates_if_stale();
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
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
    RAISE EXCEPTION '058 já aplicada (objetos *_live ou de atualização existem)';
  END IF;
  IF to_regclass('hermes_history.source_change_log') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                    WHERE tgfoid = to_regprocedure('hermes_history.record_source_change()')
                      AND tgrelid = to_regclass('softcom_import.cadastro_de_vendas')
                      AND tgenabled = 'A') THEN
    RAISE EXCEPTION '057 ausente: o registro transacional de escritas é pré-requisito';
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
  'Hermes: live computation from migration 055 (renamed by 058). Source of the snapshot; read through hermes_history.monthly_commercial_v2.';
COMMENT ON VIEW hermes_history.monthly_seller_activity_v1_live IS
  'Hermes: live computation from migration 056 (renamed by 058). Source of the snapshot; read through hermes_history.monthly_seller_activity_v1.';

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

-- 3. What the snapshot was built from, all read by the single statement that
--    read the source (same MVCC snapshot): that snapshot itself, and the
--    catalog row versions (xmin) of everything that could change the source
--    data without a write record: the source table (TRUNCATE, rewrite, ALTER,
--    rename), the trigger (disabled, dropped, replaced), its function, the
--    record table, and the two live views (redefined).
CREATE TABLE hermes_history.history_aggregate_refresh (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  source_snapshot pg_snapshot NOT NULL,
  source_oid oid NOT NULL,
  source_xmin xid NOT NULL,
  trigger_oid oid NOT NULL,
  trigger_xmin xid NOT NULL,
  trigger_function oid NOT NULL,
  trigger_function_xmin xid NOT NULL,
  change_log_xmin xid NOT NULL,
  commercial_live_xmin xid NOT NULL,
  seller_live_xmin xid NOT NULL,
  last_change_included_at timestamptz,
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
-- Audit of refreshes (successes of both kinds; failures of the unattended one).
CREATE TABLE hermes_history.history_aggregate_refresh_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  origin text NOT NULL CHECK (origin IN ('manual', 'automatic')),
  status text NOT NULL CHECK (status IN ('refreshed', 'failed')),
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  run_by name NOT NULL,
  detail text CHECK (length(detail) <= 500),
  commercial_rows integer,
  seller_rows integer,
  commercial_signature text,
  seller_rollup_signature text,
  source_snapshot_xmin xid8
);
-- Defense in depth: no policy, so only the owner (who bypasses RLS) reads them.
ALTER TABLE hermes_history.monthly_commercial_v2_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE hermes_history.monthly_seller_activity_v1_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE hermes_history.history_aggregate_refresh ENABLE ROW LEVEL SECURITY;
ALTER TABLE hermes_history.history_aggregate_refresh_runs ENABLE ROW LEVEL SECURITY;

-- 4. Freshness, computed at read time from the reader's own MVCC snapshot.
--    Stale as soon as a write is committed (its record commits with it), with
--    no wait and no statistics. Any missing catalog row makes it false.
CREATE VIEW hermes_history.history_aggregate_freshness WITH (security_barrier = true) AS
SELECT (
    tg.tgenabled = 'A'
    AND tg.tgrelid = r.source_oid
    AND tg.tgfoid = r.trigger_function
    AND tg.xmin = r.trigger_xmin
    AND fn.xmin = r.trigger_function_xmin
    AND src.xmin = r.source_xmin
    AND lg.xmin = r.change_log_xmin
    AND lc.xmin = r.commercial_live_xmin
    AND ls.xmin = r.seller_live_xmin
    AND NOT EXISTS (
      SELECT 1 FROM hermes_history.source_change_log l
      WHERE l.xid >= pg_snapshot_xmin(r.source_snapshot)
        AND NOT pg_visible_in_snapshot(l.xid, r.source_snapshot))
    AND (r.last_included_day IS NULL OR r.last_included_day <= to_char(current_date, 'YYYY-MM-DD'))
    AND (r.next_change_key IS NULL OR to_char(current_date, 'YYYYMMDD') < r.next_change_key)
  ) IS TRUE AS fresh
FROM hermes_history.history_aggregate_refresh r
LEFT JOIN pg_catalog.pg_trigger tg ON tg.oid = r.trigger_oid
LEFT JOIN pg_catalog.pg_proc fn ON fn.oid = r.trigger_function
LEFT JOIN pg_catalog.pg_class src ON src.oid = r.source_oid
LEFT JOIN pg_catalog.pg_class lg ON lg.oid = 'hermes_history.source_change_log'::regclass
LEFT JOIN pg_catalog.pg_rewrite lc
  ON lc.ev_class = 'hermes_history.monthly_commercial_v2_live'::regclass AND lc.rulename = '_RETURN'
LEFT JOIN pg_catalog.pg_rewrite ls
  ON ls.ev_class = 'hermes_history.monthly_seller_activity_v1_live'::regclass AND ls.rulename = '_RETURN';

-- Operators and monitoring: freshness plus pending writes and the last runs.
CREATE VIEW hermes_history.history_aggregate_status WITH (security_barrier = true) AS
SELECT
  coalesce((SELECT f.fresh FROM hermes_history.history_aggregate_freshness f), false) AS fresh,
  r.refreshed_at,
  r.refreshed_on,
  r.refreshed_by,
  r.commercial_rows,
  r.seller_rows,
  r.last_included_day,
  r.next_change_key,
  r.commercial_signature,
  r.seller_rollup_signature,
  r.last_change_included_at,
  pending.pending_writes,
  pending.stale_since,
  greatest(r.last_change_included_at, pending.last_write_at) AS last_source_write_at,
  runs.last_run_at,
  runs.last_run_origin,
  runs.last_run_status,
  runs.last_run_detail,
  runs.consecutive_failures
FROM (SELECT 1) one
LEFT JOIN hermes_history.history_aggregate_refresh r ON true
LEFT JOIN LATERAL (
  SELECT count(*) AS pending_writes, min(l.changed_at) AS stale_since, max(l.changed_at) AS last_write_at
  FROM hermes_history.source_change_log l
  WHERE r.source_snapshot IS NULL
     OR (l.xid >= pg_snapshot_xmin(r.source_snapshot) AND NOT pg_visible_in_snapshot(l.xid, r.source_snapshot))
) pending ON true
LEFT JOIN LATERAL (
  SELECT last_run.finished_at AS last_run_at, last_run.origin AS last_run_origin,
    last_run.status AS last_run_status, last_run.detail AS last_run_detail,
    (SELECT count(*) FROM hermes_history.history_aggregate_refresh_runs f
     WHERE f.status = 'failed'
       AND f.id > coalesce((SELECT max(s.id) FROM hermes_history.history_aggregate_refresh_runs s
                            WHERE s.status = 'refreshed'), 0)) AS consecutive_failures
  FROM (SELECT 1) x
  LEFT JOIN LATERAL (SELECT * FROM hermes_history.history_aggregate_refresh_runs ORDER BY id DESC LIMIT 1) last_run ON true
) runs ON true;

-- 5. The Hermes contract, same names and columns as 055/056. The freshness is
--    evaluated once per query; each branch is gated by it, so the live branch
--    never runs while the snapshot is fresh, and the snapshot is never read
--    when it is not (no refresh yet, a committed write, a catalog change,
--    another day).
CREATE VIEW hermes_history.monthly_commercial_v2 WITH (security_barrier = true) AS
WITH freshness AS MATERIALIZED (
  SELECT coalesce((SELECT f.fresh FROM hermes_history.history_aggregate_freshness f), false) AS fresh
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
  SELECT coalesce((SELECT f.fresh FROM hermes_history.history_aggregate_freshness f), false) AS fresh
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
  'Hermes contract: month x raw_store; valid real dates only; valor_pago from noncancelled records; six raw store codes; no invented months. Snapshot while fresh (058), live otherwise.';
COMMENT ON VIEW hermes_history.monthly_seller_activity_v1 IS
  'Hermes contract: month x raw_store x seller_code; seller_label is exactly Código + code; no names or cross-store identity inferred. Snapshot while fresh (058), live otherwise.';

-- 6. Refresh: the whole snapshot or nothing, in one transaction. Readers keep
--    the previous snapshot until COMMIT and are never blocked. Every value it
--    records comes from the one statement that read the source.
CREATE FUNCTION hermes_history.refresh_history_aggregates(origin text DEFAULT 'manual')
RETURNS TABLE (
  refreshed_at timestamptz,
  commercial_rows integer,
  seller_rows integer,
  last_included_day text,
  next_change_key text,
  commercial_signature text,
  seller_rollup_signature text,
  source_snapshot text
)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $refresh$
DECLARE
  live_c CONSTANT regclass := 'hermes_history.monthly_commercial_v2_live'::regclass;
  live_s CONSTANT regclass := 'hermes_history.monthly_seller_activity_v1_live'::regclass;
  recorder CONSTANT regprocedure := 'hermes_history.record_source_change()'::regprocedure;
  started CONSTANT timestamptz := clock_timestamp();
  trig_oid oid;
  src_oid oid;
  m record;
  sig_commercial text;
  sig_rollup text;
BEGIN
  IF origin IS NULL OR origin NOT IN ('manual', 'automatic') THEN
    RAISE EXCEPTION 'origem inválida: use manual ou automatic';
  END IF;
  -- The statement that reads the source must take its own, current snapshot.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'rode a atualização em READ COMMITTED (padrão), não em %',
      current_setting('transaction_isolation');
  END IF;
  -- One refresh at a time; readers (ACCESS SHARE) are not blocked.
  LOCK TABLE hermes_history.history_aggregate_refresh IN EXCLUSIVE MODE;

  -- 057 in place: exactly one recording trigger, always enabled, on the table
  -- the name points to, and both live views read that same table.
  IF (SELECT count(*) FROM pg_trigger WHERE tgfoid = recorder) <> 1 THEN
    RAISE EXCEPTION 'gatilho de registro ausente ou duplicado: reaplicar 057';
  END IF;
  SELECT t.oid, t.tgrelid INTO trig_oid, src_oid FROM pg_trigger t WHERE t.tgfoid = recorder;
  IF src_oid IS DISTINCT FROM to_regclass('softcom_import.cadastro_de_vendas')::oid THEN
    RAISE EXCEPTION 'a tabela de vendas foi substituída ou renomeada: o gatilho e as views leem outra tabela';
  END IF;
  IF (SELECT count(DISTINCT rw.ev_class) FROM pg_depend d JOIN pg_rewrite rw ON rw.oid = d.objid
      WHERE d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_class'::regclass
        AND d.refobjid = src_oid AND rw.ev_class IN (live_c, live_s)) <> 2 THEN
    RAISE EXCEPTION 'as views ao vivo não leem a tabela de vendas atual';
  END IF;

  DELETE FROM hermes_history.monthly_commercial_v2_snapshot;
  DELETE FROM hermes_history.monthly_seller_activity_v1_snapshot;

  -- ONE statement, ONE snapshot: both aggregates, the earliest future date of
  -- the source, the snapshot itself and the catalog row versions.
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
  SELECT
    (SELECT count(*) FROM c)::integer AS n_commercial,
    (SELECT max(c.last_day) FROM c) AS last_day_in,
    (SELECT count(*) FROM s)::integer AS n_seller,
    (SELECT k.key FROM k) AS next_key,
    pg_current_snapshot() AS snap,
    (SELECT x.xmin FROM pg_class x WHERE x.oid = src_oid) AS source_xmin,
    (SELECT x.xmin FROM pg_trigger x WHERE x.oid = trig_oid) AS trigger_xmin,
    (SELECT x.tgenabled FROM pg_trigger x WHERE x.oid = trig_oid) AS trigger_enabled,
    (SELECT x.xmin FROM pg_proc x WHERE x.oid = recorder) AS function_xmin,
    (SELECT x.xmin FROM pg_class x WHERE x.oid = 'hermes_history.source_change_log'::regclass) AS log_xmin,
    (SELECT x.xmin FROM pg_rewrite x WHERE x.ev_class = live_c AND x.rulename = '_RETURN') AS live_c_xmin,
    (SELECT x.xmin FROM pg_rewrite x WHERE x.ev_class = live_s AND x.rulename = '_RETURN') AS live_s_xmin,
    (SELECT max(l.changed_at) FROM hermes_history.source_change_log l) AS last_change
  INTO m;

  IF m.trigger_enabled IS DISTINCT FROM 'A' OR m.trigger_xmin IS NULL THEN
    RAISE EXCEPTION 'gatilho de registro desativado ou removido durante a atualização: nada foi gravado';
  END IF;

  -- Records of transactions that ended before that snapshot are included in
  -- it: they can never make it stale, so they are pruned.
  DELETE FROM hermes_history.source_change_log WHERE xid < pg_snapshot_xmin(m.snap);

  -- Same formulas as the reconciliation of the production procedure.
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
    singleton, source_snapshot, source_oid, source_xmin, trigger_oid, trigger_xmin,
    trigger_function, trigger_function_xmin, change_log_xmin, commercial_live_xmin, seller_live_xmin,
    last_change_included_at, last_included_day, next_change_key, refreshed_on, refreshed_at, refreshed_by,
    commercial_rows, seller_rows, commercial_signature, seller_rollup_signature)
  VALUES (true, m.snap, src_oid, m.source_xmin, trig_oid, m.trigger_xmin,
    recorder, m.function_xmin, m.log_xmin, m.live_c_xmin, m.live_s_xmin,
    m.last_change, m.last_day_in, m.next_key, current_date, now(), session_user,
    m.n_commercial, m.n_seller, coalesce(sig_commercial, ''), coalesce(sig_rollup, ''))
  ON CONFLICT (singleton) DO UPDATE SET
    source_snapshot = EXCLUDED.source_snapshot,
    source_oid = EXCLUDED.source_oid,
    source_xmin = EXCLUDED.source_xmin,
    trigger_oid = EXCLUDED.trigger_oid,
    trigger_xmin = EXCLUDED.trigger_xmin,
    trigger_function = EXCLUDED.trigger_function,
    trigger_function_xmin = EXCLUDED.trigger_function_xmin,
    change_log_xmin = EXCLUDED.change_log_xmin,
    commercial_live_xmin = EXCLUDED.commercial_live_xmin,
    seller_live_xmin = EXCLUDED.seller_live_xmin,
    last_change_included_at = EXCLUDED.last_change_included_at,
    last_included_day = EXCLUDED.last_included_day,
    next_change_key = EXCLUDED.next_change_key,
    refreshed_on = EXCLUDED.refreshed_on,
    refreshed_at = EXCLUDED.refreshed_at,
    refreshed_by = EXCLUDED.refreshed_by,
    commercial_rows = EXCLUDED.commercial_rows,
    seller_rows = EXCLUDED.seller_rows,
    commercial_signature = EXCLUDED.commercial_signature,
    seller_rollup_signature = EXCLUDED.seller_rollup_signature;

  INSERT INTO hermes_history.history_aggregate_refresh_runs (
    origin, status, started_at, finished_at, run_by, detail, commercial_rows, seller_rows,
    commercial_signature, seller_rollup_signature, source_snapshot_xmin)
  VALUES (origin, 'refreshed', started, clock_timestamp(), session_user, NULL, m.n_commercial, m.n_seller,
    coalesce(sig_commercial, ''), coalesce(sig_rollup, ''), pg_snapshot_xmin(m.snap));

  RETURN QUERY SELECT now(), m.n_commercial, m.n_seller, m.last_day_in, m.next_key,
    coalesce(sig_commercial, ''), coalesce(sig_rollup, ''), m.snap::text;
END
$refresh$;
COMMENT ON FUNCTION hermes_history.refresh_history_aggregates(text) IS
  'Hermes: rebuild both snapshots from the *_live views in one transaction; owner only; run after each import of softcom_import.cadastro_de_vendas.';

-- 7. Unattended refresh, for a scheduler: idempotent (no-op while fresh),
--    serialized (busy if a refresh runs), audited (a failure is recorded and
--    the previous snapshot kept), with backoff (5, 10, 20, 40, 60 min after
--    consecutive failures) and a halt after 5 failures in a row (a successful
--    manual refresh resumes it). SECURITY DEFINER so a dedicated role (059)
--    needs EXECUTE on this function only; no arguments, fixed search_path.
CREATE FUNCTION hermes_history.refresh_history_aggregates_if_stale()
RETURNS TABLE (status text, detail text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $auto$
DECLARE
  streak bigint;
  last_failure timestamptz;
  started CONSTANT timestamptz := clock_timestamp();
  done record;
BEGIN
  IF coalesce((SELECT f.fresh FROM hermes_history.history_aggregate_freshness f), false) THEN
    RETURN QUERY SELECT 'fresh'::text, NULL::text;
    RETURN;
  END IF;
  SELECT count(*), max(f.finished_at) INTO streak, last_failure
  FROM hermes_history.history_aggregate_refresh_runs f
  WHERE f.status = 'failed'
    AND f.id > coalesce((SELECT max(s.id) FROM hermes_history.history_aggregate_refresh_runs s
                         WHERE s.status = 'refreshed'), 0);
  IF streak >= 5 THEN
    RETURN QUERY SELECT 'halted'::text, 'cinco falhas seguidas: verificar e rodar a atualização manual'::text;
    RETURN;
  END IF;
  IF streak > 0 AND clock_timestamp() < last_failure
       + make_interval(mins => least(60, 5 * power(2, streak - 1)::integer)) THEN
    RETURN QUERY SELECT 'backoff'::text, format('%s falha(s) seguida(s); próxima tentativa depois de %s',
      streak, last_failure + make_interval(mins => least(60, 5 * power(2, streak - 1)::integer)));
    RETURN;
  END IF;
  BEGIN
    LOCK TABLE hermes_history.history_aggregate_refresh IN EXCLUSIVE MODE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RETURN QUERY SELECT 'busy'::text, 'outra atualização em andamento'::text;
    RETURN;
  END;
  BEGIN
    SELECT * INTO done FROM hermes_history.refresh_history_aggregates('automatic');
  EXCEPTION WHEN OTHERS THEN
    -- The failed attempt is rolled back (previous snapshot kept, still stale,
    -- so readers get the live answer); only its record remains.
    INSERT INTO hermes_history.history_aggregate_refresh_runs (origin, status, started_at, finished_at, run_by, detail)
    VALUES ('automatic', 'failed', started, clock_timestamp(), session_user, left(SQLSTATE || ': ' || SQLERRM, 500));
    RETURN QUERY SELECT 'failed'::text, left(SQLSTATE || ': ' || SQLERRM, 500);
    RETURN;
  END;
  RETURN QUERY SELECT 'refreshed'::text,
    format('%s agregados comerciais, %s de vendedores', done.commercial_rows, done.seller_rows);
END
$auto$;
COMMENT ON FUNCTION hermes_history.refresh_history_aggregates_if_stale() IS
  'Hermes: unattended refresh (fresh/refreshed/busy/backoff/halted/failed), audited; EXECUTE only for the dedicated role of 059.';

-- 8. Grants: the reader keeps SELECT on the two contract views only.
REVOKE ALL ON FUNCTION hermes_history.refresh_history_aggregates(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION hermes_history.refresh_history_aggregates_if_stale() FROM PUBLIC;
REVOKE ALL ON hermes_history.monthly_commercial_v2_snapshot, hermes_history.monthly_seller_activity_v1_snapshot,
  hermes_history.history_aggregate_refresh, hermes_history.history_aggregate_refresh_runs,
  hermes_history.history_aggregate_freshness, hermes_history.history_aggregate_status,
  hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1 FROM PUBLIC;
REVOKE ALL ON SEQUENCE hermes_history.history_aggregate_refresh_runs_id_seq FROM PUBLIC;
DO $grants$
DECLARE
  role_name text;
BEGIN
  -- Supabase default privileges may grant new relations, sequences and functions to the API roles.
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'hermes_history_reader'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON hermes_history.monthly_commercial_v2_snapshot, '
        'hermes_history.monthly_seller_activity_v1_snapshot, hermes_history.history_aggregate_refresh, '
        'hermes_history.history_aggregate_refresh_runs, hermes_history.history_aggregate_freshness, '
        'hermes_history.history_aggregate_status, hermes_history.monthly_commercial_v2, '
        'hermes_history.monthly_seller_activity_v1 FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON SEQUENCE hermes_history.history_aggregate_refresh_runs_id_seq FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION hermes_history.refresh_history_aggregates(text), '
        'hermes_history.refresh_history_aggregates_if_stale() FROM %I', role_name);
    END IF;
  END LOOP;
  EXECUTE 'GRANT SELECT ON hermes_history.monthly_commercial_v2, hermes_history.monthly_seller_activity_v1 TO hermes_history_reader';
END
$grants$;

-- 9. Final check inside the same transaction: anything unexpected aborts it,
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
    'hermes_history.history_aggregate_refresh_runs'::regclass,
    'hermes_history.history_aggregate_refresh_runs_id_seq'::regclass,
    'hermes_history.history_aggregate_freshness'::regclass,
    'hermes_history.history_aggregate_status'::regclass];
  tables CONSTANT regclass[] := ARRAY['hermes_history.monthly_commercial_v2_snapshot'::regclass,
    'hermes_history.monthly_seller_activity_v1_snapshot'::regclass,
    'hermes_history.history_aggregate_refresh'::regclass,
    'hermes_history.history_aggregate_refresh_runs'::regclass];
  functions CONSTANT regprocedure[] := ARRAY['hermes_history.refresh_history_aggregates(text)'::regprocedure,
    'hermes_history.refresh_history_aggregates_if_stale()'::regprocedure];
  i integer;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ANY (contract || private) AND relowner <> me)
     OR EXISTS (SELECT 1 FROM pg_proc WHERE oid = ANY (functions) AND proowner <> me) THEN
    RAISE EXCEPTION '058: dono diferente do papel que aplica';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ANY (contract || live || ARRAY[
               'hermes_history.history_aggregate_freshness'::regclass, 'hermes_history.history_aggregate_status'::regclass])
             AND NOT coalesce('security_barrier=true' = ANY (reloptions), false)) THEN
    RAISE EXCEPTION '058: security_barrier ausente';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = ANY (tables) AND NOT relrowsecurity) THEN
    RAISE EXCEPTION '058: RLS desligada numa tabela de agregados';
  END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = functions[1])
     OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = functions[2])
     OR EXISTS (SELECT 1 FROM pg_proc WHERE oid = ANY (functions)
                AND NOT coalesce('search_path=pg_catalog, pg_temp' = ANY (proconfig), false)) THEN
    RAISE EXCEPTION '058: funções de atualização sem o modo de segurança ou o search_path esperados';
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
    WHERE p.oid = ANY (functions) AND a.grantee <> p.proowner
  ) OR EXISTS (SELECT 1 FROM pg_proc WHERE oid = ANY (functions) AND proacl IS NULL) THEN
    RAISE EXCEPTION '058: concessão inesperada na ACL (só o dono; SELECT do leitor só nas duas views do contrato)';
  END IF;
  FOR i IN 1..2 LOOP
    IF NOT has_table_privilege('hermes_history_reader', contract[i], 'SELECT') THEN
      RAISE EXCEPTION '058: hermes_history_reader sem SELECT em %', contract[i];
    END IF;
    -- Same column names, types and order as the applied 055/056 views.
    IF (SELECT array_agg(attname || ' ' || format_type(atttypid, atttypmod) ORDER BY attnum)
        FROM pg_attribute WHERE attrelid = contract[i] AND attnum > 0 AND NOT attisdropped)
       IS DISTINCT FROM
       (SELECT array_agg(attname || ' ' || format_type(atttypid, atttypmod) ORDER BY attnum)
        FROM pg_attribute WHERE attrelid = live[i] AND attnum > 0 AND NOT attisdropped) THEN
      RAISE EXCEPTION '058: colunas de % diferentes das da view aplicada', contract[i];
    END IF;
  END LOOP;
  IF has_table_privilege('hermes_history_reader', 'softcom_import.cadastro_de_vendas', 'SELECT') THEN
    RAISE EXCEPTION 'hermes_history_reader com acesso à tabela bruta';
  END IF;
  IF NOT has_function_privilege('hermes_history_reader', 'pg_catalog.pg_visible_in_snapshot(xid8, pg_snapshot)', 'EXECUTE')
     OR NOT has_function_privilege('hermes_history_reader', 'pg_catalog.pg_snapshot_xmin(pg_snapshot)', 'EXECUTE') THEN
    RAISE EXCEPTION '058: o leitor não executa as funções de snapshot usadas na verificação de atualidade';
  END IF;
END
$verify$;

COMMIT;

-- Rollback (manual, reviewed): rollback/058_restore_live_history_views.sql
-- drops the snapshot objects and renames the *_live views back (same OIDs,
-- definitions and options as applied by 055/056; SELECT for the reader).
```

### A.3 `platform/migrations/hermes/059_create_history_refresher_role.sql` (sha256 `513beec96549a836b109067330dcac201764f1dd94bb62c0ab86a792e7c90f31`)

```sql
-- Hermes business intelligence: dedicated, least-privilege identity for the
-- unattended refresh of the persistent aggregates (058).
--
-- OPTIONAL: apply only when the automation is approved. The role cannot log
-- in, inherits nothing and can do exactly one thing: execute
-- hermes_history.refresh_history_aggregates_if_stale() (SECURITY DEFINER,
-- idempotent, serialized, audited, with backoff). It reads no data (not the
-- contract views, not the raw table, not the snapshots or the audit) and
-- cannot run the manual refresh. Hermes (hermes_history_reader) gains nothing.
-- No password or secret is created here; how a scheduler assumes this role is
-- decided when the automation is approved (see the production procedure).
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF to_regprocedure('hermes_history.refresh_history_aggregates_if_stale()') IS NULL THEN
    RAISE EXCEPTION '058 ausente: a atualização automática é pré-requisito';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hermes_history_refresher') THEN
    RAISE EXCEPTION 'hermes_history_refresher já existe: 059 já aplicada ou papel de outra origem';
  END IF;
END
$guard$;

CREATE ROLE hermes_history_refresher NOLOGIN NOINHERIT;
COMMENT ON ROLE hermes_history_refresher IS
  'Hermes: executes hermes_history.refresh_history_aggregates_if_stale() only (unattended refresh). No login, no data access.';
GRANT USAGE ON SCHEMA hermes_history TO hermes_history_refresher;
GRANT EXECUTE ON FUNCTION hermes_history.refresh_history_aggregates_if_stale() TO hermes_history_refresher;

DO $verify$
DECLARE
  refresher CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = 'hermes_history_refresher');
  relation regclass;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE oid = refresher
             AND (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole
                  OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION '059: hermes_history_refresher com atributos inesperados';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = refresher) THEN
    RAISE EXCEPTION '059: hermes_history_refresher é membro de outro papel';
  END IF;
  IF NOT has_function_privilege(refresher, 'hermes_history.refresh_history_aggregates_if_stale()', 'EXECUTE')
     OR has_function_privilege(refresher, 'hermes_history.refresh_history_aggregates(text)', 'EXECUTE')
     OR has_function_privilege(refresher, 'hermes_history.record_source_change()', 'EXECUTE') THEN
    RAISE EXCEPTION '059: execução diferente da esperada (só a atualização automática)';
  END IF;
  FOR relation IN
    SELECT c.oid FROM pg_class c
    WHERE c.relnamespace IN ('hermes_history'::regnamespace, 'softcom_import'::regnamespace)
      AND c.relkind IN ('r', 'v', 'm', 'p', 'f', 'S')
  LOOP
    IF has_table_privilege(refresher, relation, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION '059: hermes_history_refresher com acesso a %', relation;
    END IF;
  END LOOP;
  IF has_schema_privilege(refresher, 'hermes_history', 'CREATE')
     OR has_schema_privilege(refresher, 'softcom_import', 'USAGE') THEN
    RAISE EXCEPTION '059: hermes_history_refresher com privilégio de schema inesperado';
  END IF;
END
$verify$;

COMMIT;

-- Rollback (manual, reviewed): rollback/059_drop_history_refresher_role.sql
```

### A.4 `platform/migrations/hermes/rollback/057_untrack_sales_source_versions.sql` (sha256 `7e985bd69b2868f00770e08ecaf91ea1f132fd1b909051231aa2c3c3469cb300`)

```sql
-- Rollback of 057_track_sales_source_versions.sql (manual, reviewed).
-- Removes the statement trigger from softcom_import.cadastro_de_vendas (the
-- table returns to its previous structure), its function and the write record.
-- Only after the rollback of 058: the persistent aggregates depend on it.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF to_regclass('hermes_history.source_change_log') IS NULL
     OR to_regprocedure('hermes_history.record_source_change()') IS NULL THEN
    RAISE EXCEPTION '057 não está aplicada';
  END IF;
  IF to_regclass('hermes_history.history_aggregate_refresh') IS NOT NULL
     OR to_regclass('hermes_history.monthly_commercial_v2_live') IS NOT NULL THEN
    RAISE EXCEPTION '058 ainda aplicada: rodar antes o rollback da 058';
  END IF;
END
$guard$;

DROP TRIGGER hermes_history_source_change ON softcom_import.cadastro_de_vendas;
DROP FUNCTION hermes_history.record_source_change();
DROP TABLE hermes_history.source_change_log;

DO $verify$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger
             WHERE tgrelid = 'softcom_import.cadastro_de_vendas'::regclass
               AND tgname = 'hermes_history_source_change') THEN
    RAISE EXCEPTION 'gatilho de registro ainda presente na tabela de vendas';
  END IF;
END
$verify$;

COMMIT;
```

### A.5 `platform/migrations/hermes/rollback/058_restore_live_history_views.sql` (sha256 `bc886dde840e3c49085964a8e0ebd3bbb05e0fca0a677f14c50cdc778cdfe47f`)

```sql
-- Rollback of 058_persist_history_aggregates.sql (manual, reviewed).
-- Drops the snapshot objects and renames the *_live views back: the Hermes
-- contract views are again exactly the ones applied by 055/056 (same OIDs,
-- definitions, options and owner), with SELECT for hermes_history_reader.
-- Run the rollback of 059 first, if it was applied. 057 (the write record)
-- stays; its own rollback comes after this one. Nothing in the raw table,
-- V1 objects, flags or runtime is touched.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'hermes_history'
        AND c.relname IN ('monthly_commercial_v2_live', 'monthly_seller_activity_v1_live')
        AND c.relkind = 'v'
        AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) <> 2 THEN
    RAISE EXCEPTION 'views *_live ausentes ou com outro dono: 058 não está aplicada';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
             WHERE p.oid = to_regprocedure('hermes_history.refresh_history_aggregates_if_stale()')
               AND a.grantee <> p.proowner) THEN
    RAISE EXCEPTION 'a atualização automática tem concessões (059): rodar antes o rollback da 059';
  END IF;
END
$guard$;

DROP VIEW hermes_history.monthly_seller_activity_v1;
DROP VIEW hermes_history.monthly_commercial_v2;
DROP VIEW hermes_history.history_aggregate_status;
DROP VIEW hermes_history.history_aggregate_freshness;
DROP FUNCTION hermes_history.refresh_history_aggregates_if_stale();
DROP FUNCTION hermes_history.refresh_history_aggregates(text);
DROP TABLE hermes_history.history_aggregate_refresh_runs;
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

### A.6 `platform/migrations/hermes/rollback/059_drop_history_refresher_role.sql` (sha256 `e3d9f02445a57ece8daa5f29dd15203bc84c59b2773b0cbbcd3131460528775d`)

```sql
-- Rollback of 059_create_history_refresher_role.sql (manual, reviewed).
-- Stop any scheduled job that uses the role BEFORE running this.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hermes_history_refresher') THEN
    RAISE EXCEPTION '059 não está aplicada';
  END IF;
END
$guard$;

REVOKE EXECUTE ON FUNCTION hermes_history.refresh_history_aggregates_if_stale() FROM hermes_history_refresher;
REVOKE USAGE ON SCHEMA hermes_history FROM hermes_history_refresher;
-- Fails (and nothing is changed) if the role still owns or is granted anything else.
DROP ROLE hermes_history_refresher;

COMMIT;
```
