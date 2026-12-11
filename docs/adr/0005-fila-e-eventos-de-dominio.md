# 0005. Fila de jobs e eventos de domínio

Status: aceito
Data: 2026-09-25

## Contexto

Decidido pelo responsável em 2026-09-25: a fila é Redis + BullMQ, não RabbitMQ. O Redis pode também servir a sessão do painel (ADR 0008) e o limite de taxa, se justificado. A fila precisa suportar reprocessamento com backoff e alerta de falha (E2-H10), e ser a base para os eventos de domínio que os épicos E3 a E5 emitem e o E7 consome para enviar e-mail (briefing, risco "webhooks do Asaas com falha ou atraso"). A lista completa de eventos, com emissor, consumidor, payload e chave de idempotência, fica no anexo `anexos/eventos-de-dominio.md`.

A principal entrada de eventos é o webhook do Asaas (E3-H4). Ele muda estado de pedido e de conta, então precisa de autenticação e de conferência antes de agir.

## Opções consideradas

### Opção 1: Publicar direto após o commit
Ao confirmar uma mudança de estado no banco (ex.: pedido pago), a API publica o evento na fila logo em seguida, na mesma requisição ou job.

### Opção 2: Outbox simples
A gravação do evento na tabela `evento` acontece na mesma transação da mudança de estado; um processo separado lê a tabela `evento` e publica na fila do BullMQ depois.

## Decisão

**Decidido pelo responsável em 2026-09-25:** Redis + BullMQ.

**Proposto:**

1. **Outbox simples (Opção 2).** O evento é gravado na tabela `evento` na mesma transação da mudança de estado. Um publicador lê a tabela e envia à fila depois do commit.
2. **Tabela `evento`** (anexo de modelo de dados): `id` UUID (é o `eventoId`), `nome`, `versao`, `agregado_tipo` e `agregado_id`, `chave_idempotencia` com restrição única, `payload`, `request_id`, `ocorrido_em`, `publicado_em`, `tentativas_publicacao`.
3. **Chave de idempotência por fato de negócio**, não pelo id do evento externo. Ex.: `pedido_pago-<pedidoId>`, `cobranca_paga-<cobrancaAsaasId>`. O Asaas manda `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED` com ids diferentes para o mesmo pagamento; a chave pelo id do evento do Asaas deixaria passar os dois. Lista completa no anexo de eventos.
4. **Um job por consumidor.** Cada consumidor recebe o evento num job próprio, com `jobId = <consumidor>-<eventoId>`. Separador hífen: o BullMQ pode rejeitar `:` em `jobId` customizado.
5. **Novas tentativas com backoff.** Tentativas esgotadas levam o job a "falhou" e geram alerta (ADR 0011).
6. **Webhook do Asaas (E3-H4):** rota, flag, token, tabela do bruto, lista branca, job, matriz de status e conferência detalhados no [ADR 0015](0015-webhook-do-asaas.md) (CIT-64).
   - Exige o cabeçalho `asaas-access-token`. Comparação em tempo constante: calcula o digest SHA-256 do token recebido e do token configurado (ambos 32 bytes) e compara os dois digests com `crypto.timingSafeEqual`, que exige buffers do mesmo tamanho — comparar os tokens brutos falharia (exceção, não 401) para um token recebido de tamanho diferente do configurado. Ausente ou com digest diferente: 401, nada gravado, sem expor o tamanho do token esperado.
   - Grava o evento bruto (tabela própria, única pelo id do evento do Asaas) e responde 200. O processamento segue em job.
   - Antes de mudar estado, o job consulta o pagamento na API do Asaas e confere pagamento, valor e pedido (assinatura ligada ao pedido). Divergência: não muda estado, gera alerta.
   - Evento bruto com dados pessoais minimizados (LGPD): guarda só os campos usados (ids, tipo, estado, valor, datas); descarta nome, e-mail, documento e endereço do payload antes de gravar.
   - Retenção do evento bruto: proposta de 90 dias, depois apagado (a confirmar; ver "Decisões em aberto" do README).

Exemplo ilustrativo do outbox:

```sql
BEGIN;
-- caso sem domínio novo (anexo de modelo de dados); com domínio novo, o estado calculado
-- é 'pago' ou 'aguardando_pagamento_do_dominio', conforme a tabela de estados do pedido
UPDATE pedido SET estado = 'pago' WHERE id = $1 AND estado = 'aguardando_pagamento';
INSERT INTO evento (id, nome, agregado_tipo, agregado_id, chave_idempotencia, payload)
VALUES ($2, 'pedido_pago', 'pedido', $1, 'pedido_pago-' || $1, $3)
ON CONFLICT (chave_idempotencia) DO NOTHING;
COMMIT;
-- o publicador lê "evento" e cria um job por consumidor: jobId = '<consumidor>-' || evento.id
```

## Justificativa

- **Sem perda se o Redis cair:** publicar direto após o commit (Opção 1) tem uma janela em que o banco já mudou de estado, mas a fila nunca recebeu o evento, se o Redis estiver indisponível nesse instante — justamente o cenário que motiva esta decisão (risco do briefing sobre falha de webhook). O outbox evita essa janela: o evento já está persistido no banco antes de qualquer tentativa de publicação.
- **Idempotência dupla:** a restrição única em `chave_idempotencia` impede gravar o mesmo fato duas vezes, mesmo com webhook repetido ou com dois eventos do Asaas para o mesmo pagamento (E3-H4). O `jobId` determinístico evita dois jobs do mesmo consumidor para o mesmo evento.
- **Um job por consumidor:** a falha de um consumidor (ex.: e-mail) não reprocessa os outros (ex.: provisionamento).
- **Webhook autenticado e conferido:** o token barra chamadas forjadas; a consulta ao Asaas barra um evento com token vazado ou dados adulterados, antes de provisionar serviço sem pagamento.
- **Reprocessamento visível:** o BullMQ oferece backoff configurável e um painel de jobs "falhados", o que atende E2-H10 (job esgotado vai para "falhou" e gera alerta) sem construir esse controle manualmente.

## Consequências

- Um processo precisa ler a tabela `evento` e publicar na fila (o worker, CIT-166); se esse processo parar, os eventos ficam represados no banco, não perdidos — comportamento aceito neste ADR.
- Todo consumidor de evento precisa ser preparado para receber o mesmo evento mais de uma vez (idempotência na ponta consumidora também, não só na emissora).
- Redis com persistência AOF (`appendonly yes`) e `maxmemory-policy noeviction` (exigência do BullMQ), configurado no ADR 0006.
- Cada webhook gera uma chamada de volta à API do Asaas, sujeita ao limite de requisições dele.
- Add-ons e provisionamento: os eventos ligados a add-ons dependem de quais a API da Skymail realmente suporta.

### Implementação da fila (CIT-56)

- **Valores fixados:** 8 tentativas por job, backoff exponencial a partir de 60 s (cerca de 2 h até esgotar), configuráveis por `FILA_TENTATIVAS` e `FILA_BACKOFF_MS`; prefixo das chaves por `FILA_PREFIXO` (um por ambiente, ADR 0006). BullMQ 6, com o `ioredis` como dependência direta (o BullMQ 6 não o traz e, em ESM, recebe a conexão pronta).
- **Retenção obrigatória** (Redis em `noeviction`: cheio, recusa escrita e derruba também a sessão do ADR 0008): concluídos por até 24 h (no máximo 1000), falhados por até 30 dias (no máximo 10000 jobs e 1000 alertas).
- **Fila `alertas` separada** da fila `jobs`: o limitador do BullMQ vale por fila, e o limite de alertas por minuto (ADR 0011) não pode frear jobs de negócio. Job que chega a "falhou" (tentativas esgotadas, erro irrecuperável ou limite de travamentos) gera um alerta, decidido pelo estado do job; o `jobId` do alerta (`alerta-<jobId>-<finishedOn>`) evita alerta repetido do mesmo esgotamento. Alerta que esgota não gera outro alerta. Job de nome sem handler vai a "falhou" na hora (`UnrecoverableError`).
- **Reprocessamento por CLI** (`npm run reprocessar -- <jobId>`): devolve o job de "falhou" para a fila com o mesmo id e as tentativas zeradas. Sem painel de jobs nesta fase.
- **Processo e conexão por papel:** worker em processo próprio (`npm run worker`), com conexão que espera o Redis voltar; API e CLI com conexão de produtor, que falha em vez de guardar o comando em memória. Cada processo exige só a configuração que usa; o token do Telegram só existe no worker.
- **API sem Redis em produção até a #64:** a única rota que enfileira nesta história é a de exemplo, que não existe em produção; a #64 (primeiro produtor real) torna `REDIS_URL` obrigatória na API em produção.
- **`job.data` só com ids** (`requestId`, `pedidoId` e afins), nunca dado pessoal: os falhados ficam até 30 dias no Redis (LGPD). Pelo mesmo motivo, o Redis não guarda a mensagem nem a pilha do erro: `stackTraceLimit: 0` nas duas filas e `executarJob` relança um erro saneado, com mensagem `<name>` ou `<name> (<code>)` (o erro original vai só ao log mascarado); o `pedidoId` do alerta passa por `pedidoSeguro` (UUID estrito ou `-`); o stream de eventos fica limitado a cerca de 1000 entradas por fila. O valor de retorno de um handler também fica no Redis (`returnvalue` no hash do job e no evento `completed`): handler não devolve dado pessoal, só ids ou nada.
- **Perda de alerta (risco aceito no MVP):** o alerta é enfileirado por um listener em memória no worker; se o worker cair entre marcar o job como "falhou" e enfileirar o alerta, o alerta se perde (no encerramento normal, por SIGTERM, o worker espera os alertas em curso antes de fechar). Também se perde quando o `failed` do limite de travamentos chega sem o `Job` (o BullMQ pode emitir só o id): o listener não tem como conferir o estado e não enfileira. O job continua em "falhou" e pode ser reprocessado. Se acontecer, revisar com `QueueEvents` ou varredura periódica de "falhou".
- **Job fantasma após 503 (risco aceito):** a rota que enfileira espera o Redis por até 2 s e responde 503; com o Redis fora, o BullMQ 6.3 espera a conexão indefinidamente e o comando pode ser entregue depois do 503, quando o Redis volta. O job existe mesmo com a resposta de erro. Por isso o produtor real (#64) usa `jobId` determinístico, para que o reenvio do cliente não duplique o job.

### Implementação do outbox (CIT-166)

- **Tabelas** (migração `eventos`): `evento` (colunas do item 2, `nome` com `CHECK` só de formato, `agregado_tipo` em `pedido`, `conta_titular` ou `assinatura`, `payload` objeto até 4096 bytes, índice parcial dos pendentes) e `evento_processado` (`consumidor` + `evento_id`, chave primária composta, `ON DELETE CASCADE`). O papel `<banco>_aplicacao` só lê, insere nas colunas do serviço e altera `publicado_em` e `tentativas_publicacao`; sem `DELETE`. O `down` é recusado com eventos gravados.
- **`registrarEvento(cliente, { nome, agregado, chaveIdempotencia, payload, requestId, versao })`** (`api/src/eventos/servico.js`): grava na transação da mudança de estado, pelo `pg.Client` do chamador (o `Pool` é recusado; a função não tem como conferir se há `BEGIN` aberto). Valida antes de consultar: `nome` dos 12 do anexo de eventos, chave com prefixo `<nome>-`, `requestId` obrigatório, `payload` até 2048 bytes sem chave de `camposSensiveis` (em qualquer nível, sem diferenciar maiúsculas). `ON CONFLICT (chave_idempotencia) DO NOTHING`: a chave repetida devolve o id existente com `criado: false`.
- **Publicador = laço no processo do worker** (`api/src/eventos/publicador.js`), com `setTimeout` encadeado a cada `OUTBOX_INTERVALO_MS` (padrão 2 s), sem sobreposição. **Job repetível do BullMQ descartado:** um job a cada poucos segundos enche `completed` no Redis (`noeviction`), gera alerta a cada ciclo se falhar e, com o Redis fora, nem roda. Cada ciclo lê até 50 pendentes (consulta curta, sem transação explícita), cria um job por consumidor inscrito num só `addBulk` (`name = <consumidor>`, `data = { eventoId, requestId }`, `jobId = <consumidor>-<eventoId>`) com prazo de 2 s e marca `publicado_em` no lote. Falha ou prazo estourado: `tentativas_publicacao + 1` e o lote fica para o ciclo seguinte. O publicador usa conexão de produtor e filas próprias, separadas das dos workers.
- **Uma instância de publicador** (ADR 0006: um único worker), sem `FOR UPDATE`/`SKIP LOCKED`. Duas instâncias publicariam o mesmo evento em duplicidade; o efeito duplo é absorvido pelo `jobId` determinístico e pelo `evento_processado`.
- **Dedupe por `jobId` limitado pela retenção:** enquanto o job existe no Redis (concluídos por até 24 h ou 1000), o mesmo `jobId` não cria outro job; depois disso, uma republicação cria job novo e o `evento_processado` absorve.
- **Job fantasma no publicador:** com o Redis voltando depois do prazo de 2 s, o `addBulk` pode ser entregue com o ciclo já marcado como falho; o ciclo seguinte publica de novo (mesmo `jobId`, sem duplicar) e `tentativas_publicacao` fica com uma falha que não impediu a entrega.
- **Consumidor idempotente** (`api/src/eventos/consumidores.js`): registro `{ <consumidor>: { eventos, tratar } }` (vazio nesta história; nome `^[a-z][a-z0-9_]{0,47}$`, sem hífen, separador do `jobId`). `processarEvento` abre transação, lê o evento, grava `evento_processado` com `ON CONFLICT DO NOTHING` e roda `tratar` no mesmo cliente; marca já gravada = evento já processado, sem efeito. `eventoId` inválido ou evento inexistente: `UnrecoverableError` (falhou na hora, com alerta). Outro erro: `ROLLBACK` (a marca não fica) e nova tentativa. Efeito externo (e-mail, Skymail) não é transacional: o consumidor consulta antes de criar. O consumidor que pede e-mail chama `solicitarEmail` no `tratar` (grava a linha na mesma transação; o envio sai por job próprio, [ADR 0010, adendo](0010-email-transacional.md#adendo-cit-65-implementação-do-envio-por-fila)).
- **Evento sem consumidor inscrito** é marcado publicado sem job (log `evento sem consumidor`). **Backfill** de um consumidor novo: zerar `publicado_em` dos eventos desejados; isso republica para **todos** os consumidores inscritos, e os que já processaram descartam pelo `evento_processado`. O backfill não reentrega a consumidor cujo job `<consumidor>-<eventoId>` ainda está retido em `failed` (o `addBulk` com o mesmo `jobId` vira no-op); nesse caso, reprocessar pelo retry do job (CLI `npm run reprocessar -- <jobId>`) ou remover o job.
- **Filtro de payload só por nome de chave:** um valor pessoal sob chave neutra (ex.: `{ ref: '<e-mail>' }`) passa. O esquema de payload de cada emissor (#64 em diante) fecha isso.
- **Retenção pendente:** `evento` e `evento_processado` crescem sem limpeza; história própria quando houver volume (o `ON DELETE CASCADE` já prepara a limpeza conjunta).
- **Worker passa a ler o banco:** `DATABASE_URL` obrigatória no worker (ADR 0006).

## Revisões

- 2026-09-25: criação (CIT-47).
- 2026-09-25: ajustes da revisão (CIT-47).
- Revisão prevista pela #48 (PoC Skymail): eventos e payloads ligados a add-ons e provisionamento.
- 2026-09-26: aceito pelo responsável (CIT-47). Itens em "Decisões em aberto" do README e revisões previstas pela #48 continuam valendo.
- 2026-10-01: implementação da fila (CIT-56): valores de tentativas, backoff e retenção, fila `alertas` separada, CLI de reprocessamento, conexões de worker e de produtor, API sem Redis em produção até a #64, `job.data` só com ids, riscos de perda de alerta e de job fantasma. Os eventos de domínio (outbox) ficam para história própria. **pg-boss descartado:** uma fila no PostgreSQL daria transação única com o dado e dispensaria o Redis, mas este ADR já estava aceito com Redis + BullMQ e o Redis também serve a sessão do ADR 0008.
- 2026-11-23: implementação do outbox (CIT-166): tabelas `evento` e `evento_processado`, `registrarEvento` na transação, publicador como laço no worker (job repetível descartado; uma instância), consumidor idempotente por `evento_processado`, evento sem consumidor marcado publicado, backfill, limites (dedupe por `jobId` pela retenção, job fantasma, filtro só por nome de chave) e retenção pendente.
- 2026-12-09: PoC da Skymail (CIT-48, `docs/spikes/CIT-48-skymail.md`). Confirma o provisionamento em job da fila, com um job por consumidor: as chamadas levam de 0,3 s a 2,5 s (criação de caixa ~2 s) e até 8,9 s (entradas DNS padrão), e o resultado vem na hora. Acrescenta: a API da Skymail não tem idempotência e a compra é o próprio `POST /client/{id}/product`, então o job de provisionamento nunca repete um POST de compra ou de criação depois de tempo-limite ou 5xx; a nova tentativa começa por `GET` e só cria o que não existe. A resposta HTTP não basta (exclusão de produto devolveu 404 e cancelou; leitura de DKIM devolve 200 com `success:false`): o job decide pelo estado lido depois. Eventos e payloads de add-ons continuam pendentes: nenhum add-on foi exercitado.
- 2026-12-10: adaptador da Skymail (CIT-67, [ADR 0017](0017-log-de-chamadas-da-skymail.md)). A fila de requisições à Skymail é serial **por processo** e só o worker chama (intervalo mínimo de 1000 ms entre envios, `CITMAIL_SERVICO_EMAIL_INTERVALO_MS`). Se a API passar a chamar a Skymail, é preciso um limitador global no Redis. A exclusão mútua por recurso, o atraso mínimo de 30 s antes de recriar e a tradução de `repetivel` em `UnrecoverableError` ficam com a #68.
