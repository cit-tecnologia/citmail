# Modelo de dados inicial

Anexo de referência dos ADRs [0004](../0004-banco-e-migracoes.md) (PostgreSQL) e [0005](../0005-fila-e-eventos-de-dominio.md) (fila e eventos). Não é uma decisão: descreve as entidades que as histórias #53 em diante vão criar.

Data: 2026-09-25

## Convenções

- Sem DDL. Tipos, índices e restrições finais ficam para a #53 (E2-H3), em migrações SQL.
- Chave primária: `id` UUID gerado pelo servidor, salvo onde indicado. Nunca exposto como único segredo de acesso (a página de status usa token próprio).
- Toda tabela tem `criado_em` e, se muda, `atualizado_em` (UTC).
- Valores em centavos inteiros, como em `assets/precos.js`.
- Nenhuma senha, token ou chave em texto. Senha do titular só como hash Argon2id (ADR 0008). Senha de caixa nunca é gravada (E4-H2).
- Sessão do painel e contador de tentativas de login ficam no Redis (ADRs 0008 e 0013), não no PostgreSQL.
- "provisório (#48)": campo que depende do contrato real da API da Skymail, confirmado pela PoC (E2-H2).

## Visão geral

```mermaid
erDiagram
  CLIENTE ||--o{ PEDIDO : faz
  CLIENTE ||--o| CONTA_DO_TITULAR : "tem"
  PEDIDO ||--|{ ASSINATURA : "gera (1 ou 2)"
  CONTA_DO_TITULAR ||--o{ CAIXA : administra
  PEDIDO ||--o{ CAIXA : provisiona
  PEDIDO ||--o{ EVENTO : "origina"
  CONTA_DO_TITULAR ||--o{ EVENTO : "origina"
  CONTA_DO_TITULAR ||--o{ AUDITORIA : "é autor ou alvo"
  CONTA_DO_TITULAR ||--o{ SOLICITACAO_SENHA : "pede (tabela auxiliar)"
  CONTA_DO_TITULAR ||--o{ SOLICITACAO_CANCELAMENTO : "pede (tabela auxiliar)"
  SOLICITACAO_CANCELAMENTO ||--o{ ASSINATURA : "encerra"
  CONTA_DO_TITULAR ||--o{ SOLICITACAO_EXCLUSAO : "pede (tabela auxiliar)"
```

| Relação | Cardinalidade | Origem |
|---|---|---|
| cliente → pedido | 1 : N | E3-H2 (CPF/CNPJ reaproveitado) |
| cliente → conta do titular | 1 : 0..1 | E3-H4 (criada no pagamento) |
| pedido → assinatura | 1 : 1..2 | E3-H2 (contas; domínios em assinatura anual separada) |
| conta do titular → caixa | 1 : N | E5-H4 a E5-H7 |
| pedido → caixa | 1 : N | E4-H2 (caixas contratadas no pedido) |
| agregado → evento | 1 : N | ADR 0005 |
| evento → evento processado | 1 : N (um por consumidor) | ADR 0005, CIT-166 |
| ator ou alvo → auditoria | 1 : N | E6-H7 |
| conta do titular → solicitação de senha | 1 : N | E5-H2, E7-H3 (tabela auxiliar) |
| conta do titular → solicitação de cancelamento | 1 : N (no máximo 1 aberta) | E5-H10 (tabela auxiliar, CIT-88) |
| solicitação de cancelamento → assinatura | 1 : N (do mesmo cliente) | E5-H10 (CIT-88) |
| conta do titular → solicitação de exclusão de dados | 1 : N (no máximo 1 viva) | E6-H3 (tabela auxiliar, CIT-101) |

## Entidade: cliente

Quem compra. Espelha o cliente do Asaas.

- **Chave:** `id`. Únicos: `documento` e `asaas_cliente_id`.
- **Atributos:** `tipo_pessoa` (física ou jurídica), `documento` (CPF ou CNPJ, validado), `nome`, `email`, `telefone`, `asaas_cliente_id`, `anonimizado_em` (E6-H3, nulo até a exclusão de dados).
- **Relações:** tem N pedidos; tem 0 ou 1 conta do titular.
- **Regras:** novo pedido com o mesmo documento reaproveita o cliente (E3-H2). Nome e telefone mudam pelo painel (E5-H9); e-mail e documento não. Dado pessoal: nunca vai para payload de evento nem para log.
- **Implementado (CIT-61, [ADR 0014](../0014-criacao-do-pedido-no-asaas.md)):** `documento` normalizado (sem máscara, maiúsculas; CNPJ alfanumérico aceito) e `tipo_pessoa` derivado dele. O cliente reaproveitado (pelo banco ou pelo Asaas) **não é atualizado** pelo pedido: o contato de cada compra fica no pedido (`contato_*`). `asaas_cliente_id` só é gravado se ainda for nulo.
- **Implementado (CIT-87, E5-H9, [ADR 0014](../0014-criacao-do-pedido-no-asaas.md) emenda da decisão 4):** `nome` e `telefone` mudam pelo painel (`POST /api/painel/dados`), no banco (o papel da aplicação ganhou `UPDATE (nome, telefone)`, migração `cliente-dados-cadastrais`) e no cliente do Asaas, só com o cadastro do Asaas criado por este sistema e `asaas_contato_confere` verdadeiro; `email`, `documento` e `tipo_pessoa` seguem sem UPDATE. A alteração vai para a auditoria (`cadastro_alterado`, alvo `cliente`, só a lista dos campos). O pedido continua sem atualizar o cliente.

## Entidade: pedido

Uma compra feita no checkout. Guarda o total calculado pelo servidor (ADR 0012).

- **Chave:** `id`. Únicos: `token_hash` (SHA-256 em hex do token do link da página de status; o token em claro nunca é gravado; nulável nos pedidos anteriores; E3-H5, [ADR 0016](../0016-status-do-pedido-por-token.md)) e `chave_idempotencia` (enviada pelo checkout, E3-H2).
- **Atributos:**
  - `cliente_id`, `estado` (ver "Estados do pedido"), `ciclo` (`mensal` ou `anual`).
  - Itens: contas por tipo (`5gb`, `25gb`, `50gb`) com quantidade, add-ons com quantidade (hoje `talk`, `backup90`, `backup365`, `grupoEmail`, `skybox` 50 GB, 100 GB ou 1 TB, conforme `assets/precos.js`; lista final provisória (#48), E3-H8; à venda: `grupoEmail`; legados só em pedidos antigos: `talk`, `backup90`, `backup365`, `skybox`), domínio principal (`existente` ou `novo`) e domínios extras. Tabela filha ou coluna JSON: decisão da #53.
  - `total_centavos`, `segmentos_desconto` (contratação, anual ou volume) e `versao_tabela_precos` (ADR 0012).
  - Aceite: `aceite_em`, `versao_termos`, `versao_privacidade`, `ip_aceite` (E6-H2).
  - Domínios: cada domínio do pedido (principal e extras) é um item com `id` UUID próprio (o `dominioItemId` dos eventos), `nome`, `tipo` (`existente` ou `novo`) e `verificado_em` (E4-H3). Domínio não é entidade própria nem agregado de evento: eventos de domínio usam o pedido como agregado. Pode virar entidade depois da #48.
  - Domínio novo: `dominio_pago_em` (1º pagamento da assinatura de domínios) e `dominio_registrado_em` (equipe marca o registro, E4-H4).
  - `falha_motivo` (código, sem dado pessoal) quando o estado for de falha.
  - **Expiração (CIT-291, migração `expiracao-pedido`):** `expiracao_tentada_em` (`timestamptz`, última tentativa da varredura, gravada antes do Asaas), `expiracao_falha` (`text`, código da última falha; `CHECK` de vocabulário fechado com 17 códigos: `fatura_paga`, `em_analise_de_risco`, `status_desconhecido`, `http_5xx`, `http_429`, `timeout`, `rede`, `resposta_invalida`, `banco`, `cobranca_restante`, `assinatura_nao_removida`, `orcamento_esgotado`, `sem_cobranca`, `faturas_demais`, `remocao_recusada`, `assinatura_removida_fora`, `conflito`), `expiracao_falhas` (`integer NOT NULL DEFAULT 0`, `>= 0`, ciclos seguidos com falha transitória), `expiracao_alertada_em` e `expiracao_parcial_alertada_em` (`timestamptz`, alertas `expiracao_pedido` por dia e `expiracao_pagamento_parcial` por pedido), `expiracao_vencimento` (`date`, o `V` do corte, gravado antes de qualquer remoção; nulo = expiração não iniciada), `expiracao_cobrancas_removidas` (`integer NOT NULL DEFAULT 0`, `>= 0`, limite inferior das cobranças removidas). Índice parcial `pedido_expiracao_varredura_idx` `(expiracao_tentada_em NULLS FIRST, criado_em, id) WHERE estado = 'aguardando_pagamento'`. Grants: `UPDATE` do papel da aplicação só nessas colunas (o `estado` já o tinha); sem `DELETE`. Down recusado (`P0001`) com pedido `expirado`, `expiracao_vencimento` preenchido, `assinatura.expiracao_cobrancas` não vazio ou auditoria `pedido_expirado`.
- **Implementado (CIT-61, [ADR 0014](../0014-criacao-do-pedido-no-asaas.md)):**
  - Domínios na tabela `pedido_dominio` (`id` UUID, `nome` normalizado, `tipo`, `papel` `principal` ou `extra`; único `(pedido_id, nome)`).
  - Itens em `itens` (JSON: snapshot de `itens` e `avulsos` do orçamento); `total_centavos` = `recorrente_ciclo_centavos + avulso_centavos`.
  - `contato_nome`, `contato_email`, `contato_telefone`: o contato informado nesta compra (a #64 tira dele o e-mail da conta do titular). Dado pessoal: entram na anonimização da E6-H3.
  - `corpo_hash`: SHA-256 do corpo canônico sem a chave e sem o bloco `cliente` (sem dado pessoal), para recusar a chave repetida com outro corpo (422).
  - `criando_desde`: preenchido só no estado `criando`; é a posse do fluxo de criação e o início do prazo de retomada.
  - `falha_motivo` no formato `^[a-z][a-z0-9_]{0,47}$`, aceito em `falhou_na_criacao` (obrigatório) e `falha_no_provisionamento`. Códigos da E3-H2: `asaas_timeout`, `asaas_rede`, `asaas_http_4xx`, `asaas_http_5xx`, `asaas_resposta_invalida` e `banco`.
  - `request_id` da requisição que criou o pedido.
- **Implementado (CIT-62, [ADR 0014](../0014-criacao-do-pedido-no-asaas.md), decisão 11):**
  - `aceite_em` (`timestamptz`, relógio do banco no `INSERT` do pedido, igual a `criado_em`), `versao_termos` (`^[0-9A-Za-z._-]{1,32}$`), `versao_privacidade` (`^[0-9A-Za-z._-]{1,64}$`) e `ip_aceite` (`inet`), todas `NOT NULL`, gravadas só no `INSERT` do estado `criando`. O papel `<banco>_aplicacao` tem `INSERT` nelas e nenhum `UPDATE`; a retomada e a conclusão não as tocam.
  - Retenção do IP: a regra da auditoria (ADR 0013 item 9): 6 meses em claro, depois `/24` no IPv4 e `/48` no IPv6, com dono na E6-H3. Essa pseudonimização exigirá `UPDATE (ip_aceite)` em `pedido` por um papel de retenção (`<banco>_retencao`, a criar), como já previsto para a auditoria. Até a rotina existir, o IP fica em claro além dos 6 meses (mesmo risco aceito da auditoria). O mesmo IP também sai no log de acesso (`req.remoteAddress` do `request completed`, ADR 0013 item 3), com a retenção de 30 dias dos logs técnicos.
  - A anonimização do contato (E6-H3) **não** apaga `aceite_em` nem as versões: são a prova do consentimento enquanto durar o contrato e o prazo prescricional.
- **Implementado (CIT-64, [ADR 0015](../0015-webhook-do-asaas.md)):** `dominio_pago_em` (`timestamptz`, nulável), gravado no 1º pagamento da assinatura de domínios; o papel `<banco>_aplicacao` tem `UPDATE` nela.
- **Implementado (CIT-77, E4-H4):** `pedido.dominio_registrado_em` (`timestamptz`, nulável), gravado quando o último domínio novo do pedido é registrado pela equipe; em `pedido_dominio`, `registrado_em` (`timestamptz`) e `registro_expira_em` (`date`, vencimento no Registro.br, informado pela equipe; índice parcial para a renovação D-30). O papel `<banco>_aplicacao` tem `UPDATE` só nessas três colunas (nunca em `pedido_dominio.nome`). A renovação muda só `registro_expira_em`.
- **Verificação do DNS (CIT-74, CIT-345):** `pedido_dominio.dns_verificacao_registros` (jsonb, array) guarda `[{ tipo, nome, valor, status, obrigatorio }]` com o valor das instruções, nunca o lido do DNS. Desde a CIT-345, quando as instruções trazem `ns`, o array termina com o item da delegação `{ tipo: 'NS', nome: <domínio>, valor: <servidores esperados ordenados, separados por espaço>, status, obrigatorio: true }`, lido pelo `nsStatus` do `GET /api/painel/dns` (sem migração; linhas gravadas antes não têm o item).
- **Relações:** pertence a 1 cliente; gera 1 ou 2 assinaturas; provisiona N caixas; origina N eventos.

### Tabela auxiliar: tarefa de domínio

Tarefa manual da equipe para registrar ou renovar um domínio novo no Registro.br (E4-H4; CIT-77), na tabela `tarefa_dominio`.

- **Chave:** `id` (UUID). Único: `(pedido_dominio_id, tipo, referencia_expira_em)` com `NULLS NOT DISTINCT` (uma tarefa `registro` por domínio; uma `renovacao` por vencimento).
- **Atributos:** `pedido_dominio_id`, `tipo` (`registro` ou `renovacao`), `referencia_expira_em` (vencimento que a renovação cobre; nulo no registro), `situacao_fatura` (`paga` ou `pendente`, só na renovação), `aberta_em`, `concluida_em`, `alertada_em` (aviso de abertura enfileirado), `ultimo_lembrete_em`. `CHECK`: `registro` sem referência nem situação; `renovacao` com as duas.
- **Abertura:** `registro` pelo consumidor `tarefa_registro_dominio` do `dominio_pago` (pedido cancelado não abre; fatura retida abre); `renovacao` pelo laço do worker quando `registro_expira_em - 30` chega à data local de hoje (pedido não cancelado).
- **Situação da fatura:** `paga` se o bruto do webhook (`asaas_webhook_evento`) tem pagamento `RECEIVED`, `CONFIRMED` ou `RECEIVED_IN_CASH` da assinatura `dominios` do pedido vencendo entre `referencia - 60` e `referencia + 30` dias; senão `pendente`. Limites: em D-30 a fatura anual quase sempre ainda não venceu (`pendente` é o caso comum e não é inadimplência); estorno posterior não é descontado; a retenção do bruto pode apagar a linha. A equipe confere no Asaas; a fonte certa será `cobranca_paga` (E4-H5).
- **Conclusão:** pela CLI `npm run dominio -- registrado|renovado` (auditoria `dominio_registrado_manualmente`).
- **Grants:** o papel `<banco>_aplicacao` tem `SELECT`, `INSERT` em `pedido_dominio_id`, `tipo`, `referencia_expira_em` e `situacao_fatura`, e `UPDATE` só em `concluida_em`, `alertada_em` e `ultimo_lembrete_em`; sem `DELETE`.

## Entidade: assinatura

Recorrência no Asaas. Um pedido tem a assinatura das contas e, se houver domínio novo ou extra, uma assinatura anual só dos domínios (E3-H2).

- **Chave:** `id`. Único: `asaas_assinatura_id`.
- **Atributos:** `pedido_id`, `cliente_id`, `tipo` (`contas` ou `dominios`), `ciclo`, `valor_centavos` (atualizado por E3-H6, CIT-83: `UPDATE (valor_centavos)` do papel da aplicação, com compare-and-set no serviço), `estado` (`ativa`, `cancelamento_solicitado`, `cancelada`), `url_primeira_fatura`.
- **Cancelamento (E5-H10; implementado na CIT-88):** `solicitacao_cancelamento_id` (a solicitação, tabela auxiliar abaixo) e `encerra_em` (fim do ciclo pago desta assinatura), com FK composta `(solicitacao_cancelamento_id, cliente_id)` → `solicitacao_cancelamento (id, cliente_id)` (a assinatura só aponta para solicitação do mesmo cliente) e `CHECK`: em `cancelamento_solicitado`, as duas preenchidas; em `ativa`, as duas nulas; `cancelada` livre (efetivação). Desde a CIT-289, em `cancelamento_solicitado` só a solicitação é obrigatória (`encerra_em` nula no registro sem data, preenchida depois pela varredura do worker) e um segundo `CHECK` (`assinatura_encerra_em_check`) proíbe `encerra_em` sem solicitação. O papel `<banco>_aplicacao` ganhou `UPDATE` em `estado`, `solicitacao_cancelamento_id` e `encerra_em` (o grant não restringe as transições: ADR 0013, item 7). Efetivação (CIT-290, ADR 0014): `asaas_encerrada_em` (fase A concluída no Asaas) e `asaas_encerramento` (`data_fim`: `endDate` gravado; `removida`: assinatura removida no Asaas), com `CHECK` de que as duas andam juntas; `pendencia_codigos` (`text[]`, padrão vazio, `CHECK` dentro de `divida_em_aberto`, `paga_apos_encerramento` e `a_conferir`, gravado na fase B) `pendencia_alertada_em` (alerta financeiro já aceito pela fila) e `asaas_put_recusado_em` (último `PUT` do `endDate` recusado com dívida nesta assinatura; o plano B com dívida o repete no máximo uma vez por dia). `UPDATE` do papel da aplicação nessas cinco colunas. `cancelada` só vem de `cancelamento_solicitado` com `asaas_encerrada_em` preenchida. Seguem previstos `cancelada_em` e `reembolso_centavos` (E3-H7, pos-mvp; o reembolso é da CIT-103).
- **Expiração (CIT-291):** `expiracao_cobrancas` (`text[] NOT NULL DEFAULT '{}'`), as ids Asaas das cobranças `PENDING` e `OVERDUE` vistas pela expiração (união entre ciclos, nunca encolhe), para remover de novo sem depender da listagem do Asaas; `expiracao_cobrancas_confirmadas` (`text[] NOT NULL DEFAULT '{}'`), as ids já confirmadas removidas (ou 404) na retomada, que o ciclo seguinte não consulta de novo (progresso garantido). A expiração usa também `asaas_encerrada_em` e `asaas_encerramento = 'removida'` da CIT-290 (marca de progresso da retomada) e, na transação final, move `ativa` para `cancelada`. `UPDATE (expiracao_cobrancas)` ao papel da aplicação.
- **Relações:** pertence a 1 pedido e a 1 cliente.
- **Regras:** faturas não são gravadas aqui; o painel as lê do Asaas: a próxima fatura do dashboard, por assinatura ativa dos pedidos pagos do cliente, sem cache (CIT-73; premissa P9 do ADR 0014); a lista das faturas e os links (pagar, boleto, comprovante), por assinatura `ativa`, `cancelamento_solicitado` ou `cancelada` de pedidos pagos ou `cancelado` (este sem link) e sem `fatura_retida`, com `aguardando_pagamento` fora (paga-se por `pedido.html`), também sem cache (E5-H8, CIT-86; premissa P10 do ADR 0014). A assinatura nasce `ativa` na criação do pedido, antes do pagamento: quem soma o serviço do cliente filtra também pelo estado pago do pedido (CIT-73). Só uma solicitação de cancelamento aberta por conta (E5-H10, índice da tabela auxiliar). Assinatura em `cancelamento_solicitado` conta como serviço ativo no resumo do dashboard até a efetivação (CIT-88).

### Tabelas auxiliares: quantidade e alteração da assinatura

Quantidade de contas por tipo e cada mudança dela com a escrita do valor no Asaas (E3-H6; CIT-83, [ADR 0014](../0014-criacao-do-pedido-no-asaas.md), emenda da decisão 5). Os nomes evitam `conta` (teste de nomes do pedido).

- **`assinatura_quantidade`:** chave `(assinatura_id, tipo)`; `tipo` (`5gb`, `25gb`, `50gb`), `quantidade` (0 a 500). Sem backfill: assinatura sem linha vale o retrato do pedido (`pedido.itens`); com alguma linha, tipo ausente = 0. A 1ª alteração materializa os tipos do retrato e o tipo alterado. `pedido.itens` não muda (o retrato da compra fica). Grants: `SELECT`, `INSERT (assinatura_id, tipo, quantidade)`, `UPDATE (quantidade)`; sem `DELETE`.
- **`assinatura_alteracao`:** chave `id` UUID; `assinatura_id` (FK), `tipo`, `de` e `para` (0 a 500, diferentes), `valor_anterior_centavos` e `valor_novo_centavos` (> 0), `versao_tabela` (a `VERSAO` do recálculo), `autor_tipo` e `autor_id`, `estado` (`pendente`, `aplicada`, `falhou`; padrão `pendente`), `falha_motivo` (código), `criado_em`, `concluida_em` (nula só em `pendente`), `alertado_em` e `geracao` (alerta da alteração, no máximo um a cada 24 h, uma geração por alerta), `tentado_em` (última reconciliação pela varredura do worker). Índices: único parcial `assinatura_alteracao_pendente_idx` em `assinatura_id` `WHERE estado = 'pendente'` (uma pendente por assinatura) e `(assinatura_id, concluida_em) WHERE estado = 'aplicada'` (valores anteriores aceitos pelo webhook na janela de um ciclo). Grants: `SELECT`, `INSERT` nas colunas de entrada, `UPDATE (estado, falha_motivo, concluida_em, alertado_em, geracao, tentado_em)`; sem `DELETE`.
- **Down:** recusado (P0001) se houver alteração ou auditoria `assinatura_alterada`; `assinatura_quantidade` sai sem guarda (sem alteração, é igual ao retrato).

### Tabela auxiliar: solicitação de cancelamento

Pedido de cancelamento do serviço feito pelo titular no painel (E5-H10; CIT-88, [ADR 0008](../0008-sessao-do-painel-e-senhas.md)), na tabela `solicitacao_cancelamento`. Substitui as colunas `cancelamento_*` previstas em `assinatura`: uma solicitação cobre todas as assinaturas elegíveis da conta e dá o `solicitacaoId` do evento `cancelamento_solicitado`.

- **Chave:** `id` UUID (é o `solicitacaoId`). Únicos: `protocolo` e `(id, cliente_id)` (alvo da FK composta de `assinatura`).
- **Atributos:** `conta_titular_id` (FK), `cliente_id` (FK), `protocolo` (`CAN-AAAAMMDD-XXXXXXXX`, CHECK com o alfabeto Crockford), `motivo` (`preco`, `outro_provedor`, `encerrou_atividade`, `insatisfacao`, `problema_tecnico`, `outro`), `comentario` (texto livre do titular, 1 a 500 caracteres, obrigatório com `outro`), `solicitado_em` (`now()`), `encerra_em` (fim do ciclo pago das contas; anulável desde a CIT-289: nula no registro sem data, até a varredura do worker calcular), `estado` (`aberta` ou `efetivada`, padrão `aberta`).
- **Controle da varredura da data (CIT-289):** `data_tentada_em` (última tentativa, gravada antes do Asaas; as tentadas há menos de 10 min saem do lote), `data_falha` (código da última falha, `^[a-z][a-z0-9_]{0,47}$`; limpo no sucesso), `data_alertada_em` e `data_geracao` (inteiro ≥ 0, padrão 0: alerta `cancelamento_sem_data` no máximo um a cada 24 h, uma geração por alerta), no molde de `assinatura_alteracao`.
- **Controle da efetivação (CIT-290):** `efetivada_em` (instante da efetivação; `CHECK`: preenchida só com `estado = 'efetivada'`, e `efetivada` exige `encerra_em`), `efetivacao_tentada_em` (última tentativa da varredura, gravada sob a trava e antes do Asaas; as tentadas há menos de 10 min saem do lote), `efetivacao_falha` (código da última falha, `^[a-z][a-z0-9_]{0,47}$`, nunca texto livre; limpo no ciclo sem falha), `efetivacao_falhas` (ciclos seguidos com falha, inteiro ≥ 0, padrão 0), `efetivacao_alertada_em` e `efetivacao_geracao` (alerta `cancelamento_efetivacao` no máximo um a cada 24 h, uma geração por alerta, no molde de `data_geracao`). O `estado` só aceita `aberta → efetivada`: o trigger `solicitacao_cancelamento_transicao` (`BEFORE UPDATE OF estado`) lança `P0001` em qualquer outra transição.
- **Índice:** único parcial `solicitacao_cancelamento_aberta_idx` em `conta_titular_id` `WHERE estado = 'aberta'` (uma aberta por conta).
- **Regras:** a solicitação não muda o pedido, a conta nem o Asaas; as assinaturas elegíveis vão a `cancelamento_solicitado` com a própria `encerra_em`, na mesma transação do evento e da auditoria. A efetivação (CIT-290) grava `efetivada` quando nenhuma assinatura da solicitação segue `cancelamento_solicitado` e leva cada assinatura a `cancelada` na `encerra_em` dela. Desistência só pelo suporte (o sistema não desfaz a fase A da efetivação).
- **Dado pessoal:** `comentario` é texto livre do titular e fica só aqui (nunca em log, evento, alerta, auditoria nem resposta). **Entra na anonimização da E6-H3**: apagado (trocado por `null`, com `anonimizada_em` preenchida, que libera o `CHECK` de `outro`) junto dos dados do cliente; motivo, datas e protocolo ficam (CIT-382).
- **Grants:** o papel `<banco>_aplicacao` tem `SELECT` e `INSERT` só em `conta_titular_id`, `cliente_id`, `protocolo`, `motivo`, `comentario` e `encerra_em`; sem `DELETE`. `UPDATE` só em `encerra_em`, `data_tentada_em`, `data_falha`, `data_alertada_em` e `data_geracao` (CIT-289; o compare-and-set fica no `WHERE` do serviço); `UPDATE` também em `estado`, `efetivada_em`, `efetivacao_tentada_em`, `efetivacao_falha`, `efetivacao_falhas`, `efetivacao_alertada_em` e `efetivacao_geracao` (CIT-290; `estado` limitado pelo trigger); `motivo`, `comentario` e `protocolo` continuam sem `UPDATE`. O down da migração da CIT-88 é recusado se houver solicitação, assinatura em `cancelamento_solicitado` ou auditoria `cancelamento_solicitado`; o da CIT-289 (`1796000000000_cancelamento-data-pendente`), se houver solicitação sem data, assinatura em `cancelamento_solicitado` sem data ou auditoria `cancelamento_data_calculada` (P0001). O da CIT-290 (`1796100000000_efetivacao-cancelamento`) é recusado com solicitação `efetivada` ou assinatura com `asaas_encerrada_em` (P0001).

### Tabela auxiliar: solicitação de exclusão de dados

Pedido de exclusão dos dados pessoais feito pelo titular no painel (E6-H3, só o pedido; CIT-101, [ADR 0013](../0013-seguranca-transversal-e-observabilidade.md)), na tabela `solicitacao_exclusao` (migração `1796800000000_solicitacao-exclusao`). Dá o `solicitacaoId` do evento `exclusao_dados_solicitada`. Aprovação e anonimização: CIT-382, migração `1797100000000_exclusao-aprovacao`.

- **Chave:** `id` UUID (é o `solicitacaoId`). Único: `protocolo`.
- **Atributos:** `conta_titular_id` (FK), `cliente_id` (FK; gravado por `INSERT ... SELECT id, cliente_id FROM conta_titular`, nunca da sessão), `protocolo` (`EXC-AAAAMMDD-XXXXXXXX`, CHECK com o alfabeto Crockford), `solicitado_em` (`now()`), `estado` (`aberta`, `recusada`, `aprovada` ou `executada`, padrão `aberta`), `execucao_falha_em` (última falha da anonimização), `execucao_alertada_em` (último alerta, no máximo um a cada 24 h), `execucao_tentada_em` (última tentativa da varredura; ordena o lote), `pedido_parado_alertado_em` (aviso de pedido `criando` há mais de 1 h), `decidido_em` e `decidido_por` (apelido do operador da CLI, `^[a-z][a-z0-9_.-]{1,31}$`). `CHECK`: em `aberta`, decisão nula; fora dela, `decidido_em` e `decidido_por` preenchidos juntos.
- **Transição:** `aberta → aprovada`, `aberta → recusada`, `aprovada → recusada` (CLI da equipe) e `aprovada → executada` (só dentro da função `anonimizar_cliente`; regras, dados trocados e retidos no ADR 0013, item 7): o trigger `solicitacao_exclusao_transicao` (`BEFORE UPDATE OF estado, decidido_em, decidido_por`) lança `P0001` em qualquer outra mudança dessas colunas, inclusive na decisão de uma solicitação já recusada. Em `aberta → aprovada`, o trigger grava a auditoria `exclusao_aprovada` e o evento `exclusao_dados_aprovada`.
- **Índice:** único parcial `solicitacao_exclusao_viva_idx` em `conta_titular_id` `WHERE estado <> 'recusada'` (uma viva por conta; `aprovada` e `executada` também bloqueiam). Depois de recusada, novo pedido é aceito.
- **Dado pessoal:** nenhum na tabela além das chaves; o e-mail da conta e o nome do cliente só aparecem no `mostrar` da CLI, auditado como `dados_titular_consultados`.
- **Grants:** o papel `<banco>_aplicacao` tem `SELECT`, `INSERT` só em `conta_titular_id`, `cliente_id` e `protocolo` e `UPDATE` só em `estado`, `decidido_em`, `decidido_por`, `execucao_falha_em`, `execucao_alertada_em`, `execucao_tentada_em` e `pedido_parado_alertado_em` (a CLI usa o mesmo papel; `estado` limitado pelo trigger) e `EXECUTE` em `anonimizar_cliente(uuid)`; sem `DELETE`. O down da CIT-382 é recusado (P0001) com solicitação `aprovada` ou `executada`, cancelamento anonimizado ou auditoria `exclusao_aprovada`. O down é recusado (P0001) com qualquer solicitação ou auditoria `exclusao_solicitada`/`exclusao_recusada`.

## Entidade: conta do titular

Login do painel. Nasce sem senha no pagamento (E3-H4).

- **Chave:** `id`. Únicos: `cliente_id` e `email` (login).
- **Atributos:** `cliente_id`, `email` (do pedido), `senha_hash` (Argon2id; nulo em `sem_senha`), `senha_definida_em`, `estado` (ver "Estados da conta do titular"), `suspensa_em`, `motivo_suspensao` (`inadimplencia`).
- **Solicitações de senha:** tabela auxiliar própria, abaixo.
- **Implementado (CIT-79):** `UPDATE (suspensa_em, motivo_suspensao)` ao papel da aplicação; CHECK de um sentido `conta_titular_suspensao_coerente` (`estado = 'suspensa' OR (suspensa_em IS NULL AND motivo_suspensao IS NULL)`): `suspensa` sem data é aceita, data ou motivo fora de `suspensa` não (a transição `suspensa → cancelada` da #85 zera as duas colunas no mesmo UPDATE). Tabelas auxiliares `inadimplencia_cobranca` (uma pendência por cobrança vencida de pedido `ativo`: `cobranca_asaas_id` único, `assinatura_id`, `conta_titular_id`, `tipo`, `vencimento`, `situacao` `aberta`/`quitada`/`descartada`, `motivo_resolucao` `paga`/`removida`/`assinatura_cancelada`/`conta_cancelada`/`pedido_inativo`, `resolvida_em`, `conferida_em`; INSERT de 5 colunas, UPDATE da situação, do motivo, dos instantes e do vencimento relido) e `inadimplencia_conta` (estado operacional da Skymail por conta: `cobranca_suspensao`, marca `caixa_alvo` `disabled`/`active` com `put_enviado_em`, `incerto_em`, `tentada_em`, `conferida_em`, `falha_codigo`/`falha_em`; INSERT só da PK). Sem DELETE; down recusado com linha nas tabelas ou `suspensa_em` preenchido.
- **Relações:** pertence a 1 cliente; administra N caixas; tem N solicitações de senha; aparece na auditoria como autor ou alvo.
- **Implementado (CIT-64, [ADR 0015](../0015-webhook-do-asaas.md)):** tabela `conta_titular`, criada pelo webhook com o 1º pagamento das contas (`pedido_pago`), na mesma transação: `email = lower(trim(pedido.contato_email))` (CHECK `email = lower(email)`, 3 a 254 caracteres), `estado` `sem_senha` (CHECK `sem_senha|ativa|suspensa|cancelada`), `senha_hash` nulo, `motivo_suspensao` só `inadimplencia`, `criado_em`/`atualizado_em` com trigger. Pedido com `fatura_retida` não cria a conta (alerta `contato_divergente`); e-mail já em conta de outro cliente também não (alerta `conta_email_em_uso`). O papel `<banco>_aplicacao` tem `SELECT` e `INSERT` em `cliente_id`, `email` e `estado`, sem `UPDATE` nesta história. A CIT-71 deu ao papel `UPDATE` só em `senha_hash`, `senha_definida_em` e `estado` (habilita também o `SELECT ... FOR UPDATE`); o e-mail continua sem `UPDATE`.

### Tabela auxiliar: solicitação de definição de senha

Decidido: tabela própria, não colunas na conta. Guarda cada pedido de link de senha (E5-H2) e dá o `solicitacaoId` do evento `definicao_senha_solicitada`.

- **Chave:** `id` UUID (é o `solicitacaoId`).
- **Atributos:** `conta_titular_id`, `tipo` (`primeiro_acesso` ou `redefinicao`), `token_hash` (nulo até o envio), `expira_em`, `enviada_em`, `usada_em`.
- **Regras:** E5-H2 cria a linha e publica o evento só com o `solicitacaoId`. O job de e-mail (E7-H3) gera o token no envio e grava só o hash; um reenvio gera token novo e troca o hash. Usar o link grava `usada_em` e invalida as demais solicitações abertas da conta. Token nunca em texto, nem no evento, nem na fila.
- **Implementado (CIT-71, [ADR 0008](../0008-sessao-do-painel-e-senhas.md)):** tabela `solicitacao_senha` com `id` UUID, `conta_titular_id` (FK, não nulo), `tipo` (CHECK `primeiro_acesso|redefinicao`), `token_hash` (único, nulo até o envio, CHECK `^[0-9a-f]{64}$`), `criada_em` (`now()`), `expira_em` (CHECK `expira_em > criada_em`), `enviada_em` e `usada_em`; índice `(conta_titular_id, criada_em DESC)`. Prazos: 72 h (`primeiro_acesso`) e 1 h (`redefinicao`). Limites por conta: uma a cada 5 min e no máximo 5 abertas. O papel `<banco>_aplicacao` tem `SELECT`, `INSERT` só em `conta_titular_id`, `tipo` e `expira_em` e `UPDATE` só em `token_hash`, `enviada_em` e `usada_em`, sem `DELETE` (limpeza das antigas em história própria). O token é gerado por `emitirToken`, chamado pelo envio (#72), que também grava `enviada_em`. O down da migração é recusado se houver linha.

## Entidade: caixa

Caixa de e-mail criada na Skymail.

- **Chave:** `id`. Único: `endereco`.
- **Atributos:**
  - `conta_titular_id`, `pedido_id` (nulo se criada pelo painel, E5-H5), `endereco`, `tamanho` (`5gb`, `25gb`, `50gb`), `estado` (`provisionando`, `ativa`, `suspensa`, `excluida`), `excluida_em`.
  - `skymail_caixa_id`: provisório (#48).
  - `skymail_dominio_id`: provisório (#48).
  - `cota_mb` como a Skymail a representa: provisório (#48).
  - `sincronizada_em` (última lista conhecida, E5-H4): provisório (#48).
- **Relações:** pertence a 1 conta do titular; vem de 0 ou 1 pedido.
- **Regras:** senha nunca gravada (E4-H2, E5-H7). Mínimo de 2 caixas de 5 GB se o tipo existir; última caixa não é excluída (E5-H6).
- **Implementado em parte (CIT-81):** ainda sem tabela. `GET /api/painel/caixas` deriva a lista do banco local: uma caixa (`contato@<domínio principal>`) por pedido `ativo` do cliente; `tamanho` da auditoria `caixa_criada` (`detalhes.plano`, a cota gravada na Skymail), com o plano do pedido como fallback sem auditoria; `estado` da conta do titular (`ativa` ou `suspensa`); data de criação = `ocorrido_em` da auditoria. A resposta traz `fonte: 'local'` e `atualizadoEm` (instante da leitura, não `sincronizada_em`). A tabela e a sincronização com a Skymail ficam para história futura, com a criação de caixa (#84); o estado por caixa (por exemplo, `inadimplencia_conta.caixa_alvo`) também fica para a #84.
- **Implementado (CIT-84):** `caixa_adicional` (as caixas criadas pelo painel; `endereco` é dado pessoal, trocado por `anonimizar_cliente`, único entre `criando`, `ativa` e `excluindo`) e `caixa_operacao` (criação ou exclusão com a intenção `de`/`para`/valor; uma aberta por cliente; `ip` apagado ao fechar; `baixa_em`: a equipe resolveu uma cobrança sem caixa). CIT-85: a ação `excluir` usa os estados `excluindo` e `cobranca_pendente`, sem migração nova. O titular continua derivado do pedido. Sem `DELETE` para o papel da aplicação; down recusado com registros.

## Entidade: evento

Evento de domínio gravado na mesma transação da mudança de estado e publicado depois na fila (outbox, ADR 0005). Lista de eventos no anexo [eventos-de-dominio.md](eventos-de-dominio.md).

- **Chave:** `id` (é o `eventoId` do payload). Único: `chave_idempotencia`.
- **Atributos:** `nome`, `versao`, `agregado_tipo` (`pedido`, `conta_titular` ou `assinatura`), `agregado_id`, `payload` (JSON só com ids e dados não pessoais), `request_id` (correlação, ADR 0013), `ocorrido_em`, `publicado_em` (nulo até ir para a fila), `tentativas_publicacao`.
- **Relações:** pertence a 1 agregado (pedido, conta do titular ou assinatura).
- **Regras:** a restrição única em `chave_idempotencia` impede o mesmo fato duas vezes; formato da chave no anexo de eventos. O webhook bruto do Asaas (E3-H4) e o log de chamadas à Skymail (E4-H1) ficam em tabelas próprias. O webhook bruto é único pelo id do evento do Asaas, guarda só campos sem dado pessoal e tem retenção proposta de 90 dias (ADR 0005, a confirmar).

### Tabela auxiliar: evento bruto do webhook do Asaas

Implementada na CIT-64 ([ADR 0015](../0015-webhook-do-asaas.md)): `asaas_webhook_evento`, gravada pela rota do webhook e processada por job no worker.

- **Chave:** `id`. Único: `asaas_evento_id`.
- **Atributos (lista branca):** `asaas_evento_id`, `evento`, `request_id`, `pagamento_id`, `assinatura_id` (`payment.subscription`), `referencia_externa` (até 100 caracteres), `status`, `billing_type`, `valor_centavos`, `vencimento` e `pago_em` (`date`). Processamento: `recebido_em`, `enfileirado_em`, `processado_em`, `alertado_pendente_em`; resultado: `situacao` (`pendente`, `processado`, `ignorado`, `divergente`) e `codigo` (`^[a-z][a-z0-9_]{0,47}$`).
- **Regras:** nunca guarda `customer`, `description`, `observations`, URLs de fatura, `creditCard*`, nome, e-mail, documento, endereço nem o corpo inteiro. Índices parciais para o enfileirador e o alerta de parado e índice por `recebido_em` para a limpeza de 90 dias (história própria). O papel `<banco>_aplicacao` tem `SELECT`, `INSERT` nas colunas da lista branca e `UPDATE` só nas de processamento e resultado; nada de `DELETE`.

### Tabela auxiliar: evento processado

Marca, por consumidor, o evento já tratado (consumidor idempotente, ADR 0005; CIT-166). Gravada na mesma transação do efeito do consumidor no banco.

- **Chave:** `consumidor` + `evento_id`.
- **Atributos:** `consumidor` (nome do consumidor, `^[a-z][a-z0-9_]{0,47}$`, sem hífen: é o separador do `jobId`), `evento_id` (referencia `evento.id`, `ON DELETE CASCADE`), `processado_em`.
- **Regras:** a marca repetida não entra (`ON CONFLICT DO NOTHING`): a 2ª entrega do mesmo evento ao mesmo consumidor não repete o efeito. Sem limpeza por enquanto (retenção em história própria).

## Entidade: auditoria

Trilha das ações críticas (E6-H7, ADR 0013). Tabela só de inclusão: o papel da aplicação (`<banco>_aplicacao`) tem só `INSERT` (sem `id` e `ocorrido_em`) e `SELECT`, e um trigger bloqueia `UPDATE`, `DELETE` e `TRUNCATE` (exceção: o papel `<banco>_retencao` altera só `ip`).

- **Chave:** `id` sequencial (ordem de gravação).
- **Atributos:** `ocorrido_em` (`clock_timestamp()`, instante do registro), `autor_tipo` (`cliente`, `sistema`, `equipe`), `autor_id` (chave interna, nunca e-mail), `acao` (`login`, `login_falhou`, `conta_bloqueada`, `caixa_criada`, `caixa_excluida`, `senha_trocada`, `cadastro_alterado`, `assinatura_cancelada`, `dados_excluidos`, `conta_suspensa`, `conta_reativada`, `dominio_registrado_manualmente`, `dados_titular_consultados`, `cancelamento_solicitado`, `assinatura_alterada`, `cancelamento_data_calculada`, `pedido_expirado`, `exclusao_solicitada`, `exclusao_recusada`), `alvo_tipo` (`conta`, `caixa`, `cliente`, `pedido`, `assinatura`, `dominio`), `alvo_id`, `ip` (`inet`), `resultado` (`sucesso` ou `falha`), `request_id`, `detalhes` (JSON objeto, até 2048 bytes, sem senha nem token; chave proibida é recusada).
- **Relações:** referencia conta do titular, caixa, cliente, pedido, assinatura ou domínio por `alvo_tipo` + `alvo_id`, sem chave estrangeira (o registro sobrevive à anonimização).
- **Retenção (proposta, a confirmar):** `ip` em claro por 6 meses, depois pseudonimizado por truncamento (ex.: `/24`), não apagado; registro por 5 anos (ADR 0013). A exclusão de dados (E6-H3) não apaga a auditoria.
- **Ações a mais:** registro e renovação manual de domínio pela equipe (E4-H4), `dominio_registrado_manualmente` (alvo `dominio`, o `pedido_dominio.id`); leitura dos dados do titular pela CLI (`npm run dominio -- mostrar`, CIT-77), `dados_titular_consultados` (alvo `cliente`). Pela CLI, autor `equipe` com o apelido do operador, IP fixo `127.0.0.1` e `usuarioSistema` (conta Unix) em `detalhes`. Solicitação de cancelamento pelo painel (CIT-88), `cancelamento_solicitado` (autor `cliente` e alvo `conta`, com o id da conta; `detalhes: { protocolo, motivo }`, nunca o comentário). Data de encerramento calculada pela varredura do worker (CIT-289), `cancelamento_data_calculada` (autor `sistema` sem id, alvo `conta`; `detalhes: { protocolo, encerra_em }`). Expiração do pedido não pago (CIT-291), `pedido_expirado` (autor `sistema`, alvo `pedido`, `detalhes: { vencimento, assinaturas, cobrancasRemovidas }`). Pedido de exclusão de dados (CIT-101): `exclusao_solicitada` (autor `cliente`, alvo `conta`, `detalhes: { protocolo }`) e `exclusao_recusada` (autor `equipe` pela CLI, alvo `conta`, `detalhes: { protocolo, motivo, usuarioSistema }`).
- **Nulos:** `autor_id` nulo só com autor `sistema` ou ação `login_falhou`; `alvo_id` nulo só em `login_falhou` (e-mail inexistente, sem identificar a conta); `ip` nulo só com autor `sistema`. Conferido por `CHECK` no banco.

## Estados do pedido

| Estado | Entra quando | História |
|---|---|---|
| `criando` | pedido gravado, antes de qualquer chamada ao Asaas (estado técnico) | E3-H2 |
| `aguardando_pagamento` | pedido e assinaturas criados no Asaas | E3-H2 |
| `falhou_na_criacao` | erro do Asaas ao criar cliente ou assinatura | E3-H2 |
| `aguardando_pagamento_do_dominio` | contas pagas, domínio novo ainda sem pagamento; nada é provisionado | E3-H4, E3-H5 |
| `aguardando_registro_de_dominio` | contas e domínio novo pagos, domínio ainda não registrado; tarefa manual aberta | E4-H4 |
| `pago` | tudo pago (e domínio novo registrado, se houver); provisionamento na fila (a página mostra "ativando") | E3-H4, E3-H5, E4-H4 |
| `ativo` | provisionamento concluído (`conta_ativada`) | E4-H2 |
| `falha_no_provisionamento` | tentativas do job esgotadas; alerta à equipe | E4-H2 |
| `cancelado` | cancelamento efetivado: todas as assinaturas do pedido `cancelada`, na `encerra_em` de cada uma (varredura do worker, CIT-290) | E5-H10, E3-H7 |
| `expirado` | pedido nunca pago: varredura do worker (CIT-291) removeu no Asaas todas as cobranças em aberto e as assinaturas e marcou as assinaturas locais `cancelada`; final | CIT-291 |

```mermaid
stateDiagram-v2
  [*] --> criando
  criando --> aguardando_pagamento: cliente e assinaturas criados
  criando --> falhou_na_criacao: erro do Asaas ou do banco (com compensação)
  aguardando_pagamento --> pago: pedido_pago (sem domínio novo)
  aguardando_pagamento --> aguardando_pagamento_do_dominio: pedido_pago (domínio novo não pago)
  aguardando_pagamento --> aguardando_registro_de_dominio: pedido_pago (domínio novo pago, não registrado)
  aguardando_pagamento --> pago: pedido_pago (domínio novo pago e registrado)
  aguardando_pagamento_do_dominio --> aguardando_registro_de_dominio: dominio_pago
  aguardando_registro_de_dominio --> pago: equipe marca registrado
  pago --> ativo: provisionamento ok (conta_ativada)
  pago --> falha_no_provisionamento: tentativas esgotadas
  falha_no_provisionamento --> pago: reprocessamento
  ativo --> cancelado: cancelamento efetivado
  aguardando_pagamento --> expirado: V + 7 corridos + 3 úteis sem pagamento (CIT-291)
```

Transições:

- `aguardando_pagamento` → próximo estado: só uma vez por pedido, mesmo com webhook repetido (E3-H4). Chave `pedido_pago-<pedidoId>`.
- **Domínio novo:** nada é provisionado antes do pagamento das contas, e o provisionamento espera o domínio pago e registrado.
  - `dominio_pago` com o pedido ainda `aguardando_pagamento`: grava `dominio_pago_em` e abre a tarefa de registro (E4-H4), sem mudar o estado. Se a equipe marcar o registro nesse intervalo, grava `dominio_registrado_em` (quando todos os domínios novos do pedido estão registrados), sem mudar o estado nem emitir evento.
  - `pedido_pago` depois: vai direto ao estado que os dois campos indicam (tabela do diagrama). Com `dominio_pago_em` e `dominio_registrado_em` preenchidos, vai a `pago` e emite `pedido_pago` e `dominio_registrado` na mesma transação (CIT-77).
  - `dominio_pago` com o pedido `aguardando_pagamento_do_dominio`: vai a `aguardando_registro_de_dominio` e abre a tarefa.
  - Equipe marca o registro com o pedido `aguardando_registro_de_dominio`: cada domínio novo tem a sua tarefa; quando o último é registrado, vai a `pago` e emite `dominio_registrado` (E4-H4; CIT-77), consumido pelo provisionamento de E4-H2 (CIT-472).
- `pago` → `ativo`: pelo job de E4-H2; emite `conta_ativada`.
- `pago` → `falha_no_provisionamento` → `pago`: o reprocessamento (E2-H10) retoma de onde parou.
- `ativo` → `cancelado`: a solicitação (E5-H10) não muda o estado; só a efetivação. Feita pela varredura do worker (CIT-290), na transação da fase B da última assinatura do pedido a sair, e só com todas as assinaturas do pedido `cancelada`.
- `criando` → `aguardando_pagamento` ou `falhou_na_criacao` (CIT-61, ADR 0014): toda escrita do fluxo leva a posse (`criando_desde`). Pedido em `criando` além do prazo (95 s com o padrão) é retomado pela mesma chave de idempotência, com posse atômica.
- `falhou_na_criacao` é final: a mesma chave devolve a mesma falha; a nova tentativa usa chave nova (novo pedido). As assinaturas criadas antes da falha são removidas no Asaas (compensação); a que não sai fica no log `assinatura órfã` (ADR 0014).
- `aguardando_pagamento` → `expirado` (CIT-291, [ADR 0014](../0014-criacao-do-pedido-no-asaas.md)): só pela varredura do worker, na transação final (compare-and-set do estado, com `dominio_pago_em` nulo e nenhuma assinatura sem `asaas_encerrada_em`), depois de remover no Asaas as cobranças e as assinaturas; grava uma única auditoria `pedido_expirado`. Final: webhook de pagamento é `ignorado` com alerta (ADR 0015) e o status mostra a etapa `expirado` (ADR 0016). Pedido pago em parte (`dominio_pago_em`) ou com `fatura_retida` não expira.

## Estados da conta do titular

| Estado | Significado | História |
|---|---|---|
| `sem_senha` | criada no pagamento, aguarda o link de primeiro acesso | E3-H4, E5-H2 |
| `ativa` | senha definida; painel liberado | E5-H2, E4-H5 |
| `suspensa` | caixas suspensas por inadimplência; painel mostra aviso e fatura | E4-H5 |
| `cancelada` | previsto; a efetivação do cancelamento (CIT-290) não muda a conta do titular | E5-H10, E3-H7 |

```mermaid
stateDiagram-v2
  [*] --> sem_senha: conta_titular_criada
  sem_senha --> ativa: senha definida
  sem_senha --> suspensa: cobranca_vencida além da tolerância
  ativa --> suspensa: cobranca_vencida além da tolerância
  suspensa --> ativa: cobrança paga (senha já definida)
  suspensa --> sem_senha: cobrança paga (sem senha)
  ativa --> cancelada: cancelamento efetivado
  suspensa --> cancelada: cancelamento efetivado
```

Transições:

- Suspensão e reativação publicam `conta_suspensa` e `conta_reativada` e vão para a auditoria (E4-H5, E6-H7). Implementadas na CIT-79 pelo job `ajustar_inadimplencia`, por CAS (`ativa|sem_senha → suspensa` com `suspensa_em` e `motivo_suspensao`; `suspensa → ativa|sem_senha` pela `senha_hash`, zerando as duas), só depois do `PUT accountstatus` de todas as caixas do titular.
- A reativação volta ao estado anterior à suspensão: `ativa` se a senha já foi definida, senão `sem_senha`.
- Redefinição de senha não muda o estado; revoga as sessões (ADR 0008).
- Bloqueio por tentativas (E6-H4) não é estado da conta: é temporário e fica no Redis (ADR 0013).

## Revisões

| Data | Revisão | Origem |
|---|---|---|
| 2026-09-25 | Criação do anexo. | CIT-47 |
| 2026-09-25 | Ajustes da revisão: estados do pedido com domínio novo, tabela de solicitação de senha, itens de domínio com id, `agregado_tipo` sem `dominio`, retenções. | CIT-47 |
| 2026-11-23 | Tabela auxiliar `evento_processado` e relação evento → evento processado. | CIT-166 |
| 2026-11-23 | `conta_titular` e `pedido.dominio_pago_em` implementados; tabela auxiliar do evento bruto do webhook do Asaas. | CIT-64 |
| 2026-11-24 | Tabela auxiliar `tarefa_dominio`; `pedido.dominio_registrado_em`, `pedido_dominio.registrado_em` e `registro_expira_em` implementados; ação de auditoria `dados_titular_consultados`; transição `aguardando_pagamento` com registro → `pago` no `pedido_pago`. | CIT-77 |
| 2026-11-24 | Tabela auxiliar `solicitacao_senha` implementada; `UPDATE` de `senha_hash`, `senha_definida_em` e `estado` em `conta_titular` para o papel da aplicação. | CIT-71 |
| 2026-12-01 | Tabela auxiliar `solicitacao_cancelamento` (no lugar das colunas `cancelamento_*` de `assinatura`), com o `comentario` na anonimização da E6-H3; `assinatura.solicitacao_cancelamento_id` e `encerra_em` com FK composta e CHECK; `UPDATE` de `estado`, `solicitacao_cancelamento_id` e `encerra_em` em `assinatura`; ação de auditoria `cancelamento_solicitado`. | CIT-88 |
| 2026-12-05 | Tabelas auxiliares `assinatura_quantidade` e `assinatura_alteracao`; `UPDATE (valor_centavos)` em `assinatura` para o papel da aplicação (E3-H6); ação de auditoria `assinatura_alterada`. | CIT-83 |
| 2026-12-08 | `solicitacao_cancelamento.encerra_em` anulável e colunas de controle da varredura da data (`data_tentada_em`, `data_falha`, `data_alertada_em`, `data_geracao`); `assinatura_cancelamento_check` sem exigir a data e `assinatura_encerra_em_check`; `UPDATE` dessas colunas para o papel da aplicação; ação de auditoria `cancelamento_data_calculada`. | CIT-289 |
| 2026-12-08 | Efetivação do cancelamento: colunas de controle em `solicitacao_cancelamento` (`efetivada_em`, `efetivacao_*`) com `CHECK`s e trigger de transição do `estado`; `asaas_encerrada_em`, `asaas_encerramento`, `pendencia_codigos`, `pendencia_alertada_em` e `asaas_put_recusado_em` em `assinatura`; `UPDATE` por coluna para o papel da aplicação, inclusive `estado` da solicitação. | CIT-290 |
| 2026-12-08 | Expiração do pedido (CIT-291): estado `expirado`; colunas `expiracao_*` em `pedido` e `expiracao_cobrancas`/`expiracao_cobrancas_confirmadas` em `assinatura` (`CHECK`s, índice parcial e `UPDATE` por coluna para o papel da aplicação); ação de auditoria `pedido_expirado`; down recusado com pedido expirado, corte gravado ou ids guardadas. | CIT-291 |
| 2026-12-13 | Suspensão por inadimplência (CIT-79): GRANT em `suspensa_em`/`motivo_suspensao`, CHECK `conta_titular_suspensao_coerente`, tabelas `inadimplencia_cobranca` e `inadimplencia_conta`; transições `→ suspensa` e `suspensa →` implementadas. | CIT-79 |
| 2026-12-14 | Tabela auxiliar `solicitacao_exclusao` (pedido de exclusão de dados: CHECKs, trigger `aberta → recusada`, índice parcial `solicitacao_exclusao_viva_idx`, `INSERT`/`UPDATE` por coluna para o papel da aplicação); ações de auditoria `exclusao_solicitada` e `exclusao_recusada`; lista de ações da auditoria completada. | CIT-101 |
| 2026-12-15 | `solicitacao_exclusao` com `aprovada`, `executada`, `execucao_falha_em`, `execucao_alertada_em`, `execucao_tentada_em` e `pedido_parado_alertado_em`; `solicitacao_cancelamento.anonimizada_em`; função `anonimizar_cliente`; ação de auditoria `exclusao_aprovada`. | CIT-382 |
| 2026-12-13 | Item `NS` no array jsonb `pedido_dominio.dns_verificacao_registros` (sem migração), lido pelo `nsStatus` do painel. | CIT-345 |
| 2026-12-15 | Tabelas `caixa_adicional` e `caixa_operacao`; ação de auditoria `caixa_criada` com alvo `caixa` (HMAC do endereço). | CIT-84 |
| 2026-12-16 | `pedido.retido_em`, `pedido.retido_motivo` (`estorno` ou `contestacao`) e `pedido.retencao_id` (novo a cada evento), os três ou nenhum, gravados pelo webhook ou pela equipe e limpos só pela equipe; ações de auditoria `pedido_retido` e `pedido_liberado`. | CIT-481 |
| a definir | Revisão prevista pela #48 (PoC Skymail): campos da caixa marcados "provisório (#48)", lista de add-ons do pedido. | #48 |
