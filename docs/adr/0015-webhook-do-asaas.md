# 0015. Webhook do Asaas

Status: proposto
Data: 2026-11-23

## Contexto

A E3-H4 (CIT-64) confirma o pagamento pelo webhook do Asaas e cria a conta do titular. O [ADR 0005](0005-fila-e-eventos-de-dominio.md) já decide a fila, o outbox e as regras gerais do webhook (token em tempo constante, evento bruto minimizado, conferência no Asaas antes de mudar estado). Faltava decidir a rota, a trava de produção, a tabela do bruto, a lista branca, como o bruto chega ao processamento, a matriz de status e a regra da conta do titular.

- O Asaas reenvia o mesmo evento e manda `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED`, com ids diferentes, para o mesmo pagamento.
- O webhook pode chegar com o pedido ainda em `criando`, antes de a assinatura local existir ([ADR 0014](0014-criacao-do-pedido-no-asaas.md)).
- O sandbox do Asaas ainda não está disponível (#57): o formato do `id` do evento, o `value` do 1º pagamento e os nomes dos status são premissas a confirmar.

## Opções consideradas

### Opção 1: Processar na requisição

A rota consulta o Asaas e muda o pedido antes de responder. Simples, mas a resposta depende do Asaas e do banco no mesmo instante, passa do prazo do webhook com o Asaas lento e, numa falha, depende do reenvio do Asaas.

### Opção 2: Gravar o bruto e processar por job, com retry no próprio laço

A rota só grava o bruto; um laço no worker lê e processa. O retry, o alerta de esgotado e o reprocessamento manual teriam de ser refeitos com colunas, alerta e CLI novos.

### Opção 3: Gravar o bruto e processar por job da fila `jobs`

A rota só grava o bruto; um laço no worker (mesma forma do publicador do outbox) cria um job `asaas_webhook` por bruto. Tentativas, backoff, alerta de esgotado e `npm run reprocessar` já existem e são testados (CIT-56, CIT-166).

## Decisão

Opção 3. Proposto (CIT-64), a validar no sandbox (#57):

1. **Rota `POST /api/asaas/webhook`**, registrada só com `WEBHOOK_ASAAS_HABILITADO` (padrão: desligada em produção, ligada fora dela). `bodyLimit` de 16 KiB. Schema mínimo, aberto a campos novos: `id` em `^evt_[A-Za-z0-9_&.-]{1,120}$` (premissa), `event` de 1 a 64 caracteres, `payment.id` em `^[A-Za-z0-9_]{1,64}$` quando há `payment`. Sem filtro de IP na aplicação (o Caddy pode restringir, #57).
2. **Token.** Hook `onRequest`, antes do parse do corpo e de qualquer acesso ao banco: cabeçalho `asaas-access-token` ausente, vazio ou com SHA-256 diferente do configurado (`crypto.timingSafeEqual` sobre os digests) responde 401 `{ erro: 'nao_autorizado' }`, sempre igual. `ASAAS_WEBHOOK_TOKEN` só no environment da API; com a rota ligada em produção, obrigatório e com ao menos 32 caracteres, senão a API não sobe. Fora de produção, sem token, 503 `webhook_indisponivel`.
3. **Recepção.** Só `INSERT ... ON CONFLICT (asaas_evento_id) DO NOTHING` em `asaas_webhook_evento` e 200 `{ recebido: true }`, também para o evento repetido. Nenhuma chamada ao Asaas na requisição. Log só com `resumoEventoAsaas` e o id do bruto.
4. **Lista branca do bruto:** `asaas_evento_id`, `evento`, `request_id`, `pagamento_id`, `assinatura_id`, `referencia_externa` (até 100 caracteres), `status`, `billing_type`, `valor_centavos`, `vencimento` e `pago_em`. Valor fora do formato vira nulo. Nunca o corpo inteiro, `customer`, `description`, `observations`, URLs de fatura nem `creditCard*`.
5. **Enfileirador** (`iniciarEnfileiradorWebhook`, no worker): a cada ciclo, lê até 50 brutos com `enfileirado_em` nulo, cria um job `asaas_webhook` (`jobId = asaas_webhook-<brutoId>`) num `addBulk` com prazo de 2 s e marca `enfileirado_em`. Usa as filas do publicador (conexão de produtor). Bruto com erro fica `pendente`, guardado para reenvio.
6. **Alerta `webhook_parado`:** bruto `pendente` enfileirado há mais de 1 hora, ou recebido há mais de 1 hora e nunca enfileirado, gera um alerta (`alerta-whp-<brutoId>`) uma vez só (`alertado_pendente_em`). Cobre o job que saiu do Redis (retenção de 30 dias do `failed`).
7. **Handler** (`criarHandlerWebhook`): acha o pedido pela assinatura local ou, sem ela, pelo `externalReference` `pedido:<id>:<tipo>` (pedido em `criando` lança e a fila tenta de novo); confere o pagamento no Asaas (`buscarPagamento`) fora da transação; decide pelo **status atual** no Asaas, não pelo do bruto:

   | Evento | Status atual | Resultado |
   |---|---|---|
   | `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED` | `CONFIRMED`, `RECEIVED`, `RECEIVED_IN_CASH` | efeito de pago |
   | `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED` | `PENDING`, `AWAITING_RISK_ANALYSIS` | `ignorado` `pagamento_nao_confirmado` + alerta |
   | qualquer um dos três | estorno ou chargeback | retém o pedido: `ignorado` `pedido_retido_<motivo>` + alerta (CIT-481) |
   | estorno ou contestação (CIT-481) | pago, salvo `PAYMENT_PARTIALLY_REFUNDED` | `ignorado` `estorno_nao_confirmado` + alerta |
   | estorno ou contestação (CIT-481) | qualquer outro | retém o pedido: `processado` `pedido_retido_<motivo>` + alerta; conta ativa: só `<motivo>_conta_ativa` + alerta |
   | `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED` | `OVERDUE` | `ignorado` `status_divergente` + alerta |
   | `PAYMENT_OVERDUE` | `OVERDUE` | `cobranca_vencida` |
   | `PAYMENT_OVERDUE` | pago | `ignorado` `ja_pago` |
   | `PAYMENT_OVERDUE` | `PENDING`, `AWAITING_RISK_ANALYSIS` | `ignorado` `status_divergente` |
   | qualquer um dos três | outro | `ignorado` `status_desconhecido` + alerta |

   Divergência na conferência (`pagamento_inexistente`, `assinatura_divergente`, `referencia_divergente`, `valor_divergente`): bruto `divergente`, alerta e nenhum efeito. O efeito vai numa transação com `FOR UPDATE` do bruto (relendo a `situacao`) e do pedido; os alertas são enfileirados depois do `COMMIT`.

   **Cobrança alheia (CIT-488):** a conta do Asaas é dividida com outras empresas do grupo, e o webhook recebe os eventos delas. Só sem assinatura local com o id do evento, nesta ordem:

   | Evento | Resultado |
   |---|---|
   | Referência começa por `pedido:` | fluxo acima, sem leitura: `criando` lança, pedido inexistente fica `assinatura_desconhecida` + alerta |
   | Referência com outro valor | `ignorado` `cobranca_alheia`, só log |
   | Sem referência e sem assinatura | `ignorado` `cobranca_alheia`, só log |
   | Sem referência e com assinatura | uma leitura da assinatura no Asaas (`lerAssinatura`), abaixo |

   Na leitura: referência `pedido:` segue o fluxo acima; outro valor, ou assinatura viva sem referência, `cobranca_alheia`; 404, ou removida sem referência, `assinatura_desconhecida` + alerta; rede, 5xx, timeout ou Asaas não configurado lança, e o bruto segue `pendente`. Calar a assinatura viva sem referência é seguro porque o CITMail sempre grava a referência ao criar a assinatura; resta o caso de alguém apagá-la à mão numa assinatura que também não está no banco.

   **Pedido `expirado` (CIT-291, ADR 0014):** tem ramo próprio, fora do conjunto de estados sem efeito, nas duas checagens (antes da conferência no Asaas, pelo estado da assinatura, e depois da trava da linha do pedido). `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED` → `ignorado` `pedido_expirado` **com** alerta (`{ tipo: 'webhook', codigo: 'pedido_expirado' }`, `jobId` `alerta-wh-<brutoId>`), sem `pedido_pago` nem `dominio_pago` e sem tocar `dominio_pago_em`; `PAYMENT_OVERDUE` → `ignorado` `pedido_expirado` **sem** alerta e sem `cobranca_vencida`. Como o pedido só chega a `expirado` com tudo removido no Asaas, pagamento ali é anomalia (cobrança restaurada fora do sistema, estorno): só alerta, a equipe decide. Eventos fora da lista (`evento_fora_da_lista`) com `payment.subscription` de assinatura de pedido `expirado` também ficam `ignorado` `pedido_expirado`, e todo evento do pedido expirado alerta **exceto** a lista explícita `EVENTOS_EXPIRADO_SEM_ALERTA`: `PAYMENT_OVERDUE`, `PAYMENT_DELETED` (gerado pela própria remoção), `PAYMENT_BANK_SLIP_VIEWED` e `PAYMENT_CHECKOUT_VIEWED` (sem dinheiro). Falha fechado: `PAYMENT_CREATED`, `PAYMENT_DUNNING_*`, `PAYMENT_CHARGEBACK_*`, `PAYMENT_REFUND*`, `PAYMENT_RECEIVED_IN_CASH_UNDONE` e evento novo alertam. **Sem mudança** no pedido ainda `aguardando_pagamento` durante as retentativas da expiração: `PAYMENT_OVERDUE` de cobrança já removida continua `divergente` `pagamento_inexistente` **com** alerta (ruído preferível a silêncio; rever depois da 1ª ativação se o volume incomodar).
8. **Idempotência por fato:** o 2º evento do mesmo pagamento encontra o pedido fora de `aguardando_pagamento` (ou `dominio_pago_em` preenchido) e vira `ignorado` `pagamento_repetido`; um pagamento seguinte ao 1º emite `cobranca_paga` e fica `processado` `cobranca_paga` (CIT-79; antes, `ignorado` `pagamento_seguinte`). Pedido relido como `cancelado` ou `falhou_na_criacao` depois da trava não recebe efeito (`pedido_<estado>`, com alerta); a chave do evento de domínio é a do fato (anexo de eventos).
9. **Conta do titular** criada com `pedido_pago`, na mesma transação: e-mail do pedido em minúsculas, `sem_senha`. Com `fatura_retida`, não é criada (alerta `contato_divergente`). E-mail já em conta de outro cliente: alerta `conta_email_em_uso`, sem retry.
10. **Alertas** na fila `alertas`, com o payload `{ tipo: 'webhook', codigo, brutoId, pedidoId }` (só ids e código, `jobId` `alerta-wh-<brutoId>`).

## Justificativa

- A resposta ao Asaas sai em milissegundos e não depende do Asaas nem do Redis: o bruto já está no banco antes de qualquer processamento.
- O processamento reaproveita inteiro o que a fila já garante (tentativas, backoff, alerta de esgotado, reprocessamento), sem código novo de retry.
- A conferência no Asaas antes de qualquer efeito torna inútil um token vazado: o forjador só consegue gravar brutos (16 KiB por corpo, id único).
- A matriz conservadora nunca provisiona sem pagamento confirmado no Asaas e não entra em retry infinito.

## Consequências

- **A ordem entre `pedido_pago` e `conta_titular_criada` não é garantida** para os consumidores: nascem na mesma transação, mas cada consumidor recebe o seu job. Consumidor que precisar da conta lê do banco.
- **Com o Redis fora, o alerta `webhook_parado` não sai**: ele usa a fila de alertas, no mesmo Redis da fila de jobs. O sinal nesse caso é o `log.warn` `enfileiramento do webhook falhou`, repetido a cada ciclo; quando o Redis volta, o bruto é enfileirado no mesmo ciclo. O alerta de bruto nunca enfileirado cobre o worker parado ou a flag desligada no worker com o Redis no ar.
- Os brutos `ignorado` `pagamento_seguinte` anteriores à CIT-79 não são reprocessados (fora do escopo da 79a); os novos emitem `cobranca_paga`.
- Um bruto parado há mais de 1 hora gera o alerta `webhook_parado`; o reenvio manual é zerar `enfileirado_em` do bruto (api/README.md).
- **Pendência: limpeza do bruto após 90 dias.** O índice por `recebido_em` está pronto; a limpeza é história própria, com papel próprio (o papel da aplicação não tem `DELETE`).
- Uma chamada ao Asaas por webhook (limite de requisições do Asaas, ADR 0005). Evento alheio só a faz quando vem sem referência e com assinatura (CIT-488).
- **Risco aceito:** o alerta do resultado é enfileirado depois do `COMMIT` e se perde se o Redis falhar nesse instante; o bruto fica com situação e código consultáveis (mesmo risco aceito no ADR 0005).
- **A conta `sem_senha` não é prova de posse** do e-mail nem do documento: a E5 deve exigir verificação (link de primeiro acesso ao e-mail) antes de dar acesso aos dados do `cliente_id`. E-mail já ocupado por conta de terceiro precisa de liberação pela equipe (alerta `conta_email_em_uso`).
- O papel `<banco>_aplicacao` é compartilhado entre a API e o worker: a API tem, por exemplo, `INSERT` em `conta_titular`, que só o worker usa. Separar os papéis por processo fica para uma história de infraestrutura.
- O schema da rota exige `id` com prefixo `evt_` e `payment.id` quando há `payment`: premissas até a confirmação no sandbox (#57); fora delas, 400 e o Asaas acumula falhas.
- E-mail como login único: o mesmo e-mail em dois documentos bloqueia a 2ª conta, com alerta e resolução manual.

## Riscos abertos

- Premissas sem sandbox (#57): formato do `id` do evento (fora do padrão, a rota responde 400 e o Asaas acumula falhas), `value` do 1º pagamento (juros, multa ou desconto viram `valor_divergente`, falha segura) e nomes dos status da matriz.

## Revisões

- 2026-11-23: criação (CIT-64).
- 2026-12-05: o schema do webhook segue aberto a campos novos (sem `additionalProperties: false`, a exceção à DoD da API), mas `event` ganha o `pattern` `^\P{C}*$` (sem caractere de controle) e `externalReference` com caractere de controle é descartado (vira nulo no bruto, como o que passa do limite de 100 caracteres), em vez de gravado (CIT-92).

- 2026-12-08: item 7 (CIT-291): ramo `expirado` do handler (ignorado `pedido_expirado`, com alerta salvo `EVENTOS_EXPIRADO_SEM_ALERTA`, inclusive para evento fora da lista); `pagamento_inexistente` mantido com alerta durante as retentativas da expiração.- 2026-12-15: item 7 (CIT-382): cliente anonimizado, conferido depois da trava do pedido: pagamento ignorado com o código `pagamento_apos_anonimizacao` e alerta à equipe para estornar; vencimento ignorado como `cliente_anonimizado`, sem alerta. Nenhum evento é emitido.
- 2026-12-16: item 7 (CIT-481): estorno e contestação deixam de ser `evento_fora_da_lista`; retêm o pedido sem conta (`pedido.retido_em`, `retido_motivo`; `<motivo>` é `estorno` ou `contestacao`) e alertam. Nada solta o pedido sozinho, nem a reversão: pagamento de pedido retido alerta (`pagamento_de_pedido_retido`) e a equipe decide por `npm run retidos`. O bruto de estorno ainda `pendente` já segura a criação da conta (adia o job do provisionamento), porque a fila roda um job por vez e o do webhook espera o que está em curso. Os alertas saem pelo outbox (`estorno_sinalizado`), e não depois do COMMIT. Suspender conta ativa por estorno fica fora, como decisão de produto.
- 2026-12-17: item 7 (CIT-488): cobrança de outra empresa na mesma conta do Asaas fica `ignorado` `cobranca_alheia`, sem alerta; sem referência no evento, decide a referência da assinatura lida no Asaas.
