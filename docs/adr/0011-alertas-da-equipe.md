# 0011. Canal de alerta da equipe

Status: aceito
Data: 2026-09-25

## Contexto

Decidido pelo responsável em 2026-09-25: os alertas da equipe (falha de job esgotado, falha de backup, queda de disponibilidade, cobrança vencida, cancelamento) saem para um grupo do Telegram, por bot. Usado por E2-H7 (falha de backup), E2-H10 (job esgotado), E2-H11 (queda de disponibilidade), E4-H2 (falha de provisionamento), E4-H4 (renovação de domínio) e E5-H10 (cancelamento solicitado).

## Opções consideradas

### Opção 1: Bot do Telegram, com dois caminhos de envio
Um bot do Telegram envia a mensagem ao grupo da equipe. Alertas de negócio (job esgotado, provisionamento, domínio, cobrança vencida, cancelamento) saem por um job dedicado, consumido pela fila (ADR 0005); alertas de infraestrutura (Redis, banco, backup, disponibilidade) saem direto do processo que detecta a falha, sem passar pela fila. Token do bot como segredo e limite de mensagens por minuto, nos dois caminhos.

### Opção 2: E-mail (descartada)
Alertas por e-mail para a equipe, pelo mesmo canal do ADR 0010.

### Opção 3: Slack ou Discord (descartada)
Um canal de mensagens de equipe em Slack ou Discord, com webhook de entrada.

## Decisão

**Decidido pelo responsável em 2026-09-25:** grupo do Telegram com bot.

**Proposto:**

- **Dois caminhos de envio:**
  - Falha de infraestrutura (Redis, banco, backup, disponibilidade; E2-H7, E2-H11): envio direto ao Telegram, fora da fila, pelo processo que detecta a falha (monitor ou script do backup). A fila depende do Redis e do banco, então não pode ser o canal que avisa da queda deles.
  - Demais alertas (job esgotado, provisionamento, domínio, cobrança vencida, cancelamento): job da fila.
- Mensagem sem dado pessoal (só ids e tipo do alerta).
- Token do bot como segredo. O token vai na URL da API do Telegram: erro do `fetch` nunca é registrado com a URL; o log leva só o tipo do erro e o status.
- Limite de mensagens por minuto: 20 (o limite do Telegram por grupo), pelo limitador da fila `alertas` (CIT-56). O excedente **espera**, nada é descartado.

## Justificativa

- **Notificação imediata no celular:** Telegram entrega notificação push instantânea sem depender de a equipe estar com a caixa de e-mail aberta, ao contrário do e-mail (Opção 2), que é assíncrono por natureza e compete com outras mensagens.
- **Sem contratação nem provisionamento adicional:** um bot do Telegram é criado em minutos e não exige assinatura paga nem workspace novo, ao contrário de Slack ou Discord (Opção 3), que exigiriam criar e manter um espaço de equipe só para isso.
- **Reaproveita a fila:** o alerta de negócio sai por job da fila, como qualquer outro evento (ADR 0005), o que dá o mesmo reprocessamento e não bloqueia a requisição original em caso de lentidão do Telegram.
- **Caminho direto para infraestrutura:** se o Redis ou o banco caem, a fila para; o alerta dessa queda precisa sair por fora dela.

Exemplo ilustrativo:

```js
// A URL leva o token do bot. Em caso de erro, registrar só err.name e o status, nunca a URL.
await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    chat_id: process.env.TELEGRAM_CHAT_ID,
    text: `Job falhou: id=${job.id} pedido=${job.pedidoId}`
  })
})
```

## Consequências

- O token do bot e o id do grupo (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`) ficam como segredo, nunca no repositório (regra da CIT-46).
- A mensagem de alerta nunca leva dado pessoal (nome, e-mail, CPF/CNPJ) — só ids internos e o tipo do alerta, para que o grupo do Telegram não vire um repositório de dado sensível.
- Um limite de mensagens por minuto evita que uma falha em cascata (ex.: Redis fora do ar) inunde o grupo; alertas além do limite esperam na fila (decisão do responsável na CIT-56, no lugar de agregar ou descartar). O atraso é explícito: 500 alertas levam cerca de 25 min para sair.
- Resposta 429 do Telegram é tratada como falha comum (nova tentativa com backoff da fila); usar o `parameters.retry_after` da resposta fica como melhoria, se o 429 aparecer.
- Menor privilégio: o token e o chat id só existem no ambiente do worker da fila (`TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID`, obrigatórios nele em produção); a API e a CLI não os leem. Única exceção: o 2º bot do monitor de disponibilidade (CIT-96), só para alerta de disponibilidade e só no environment `monitoramento` do GitHub.
- Trocar de canal no futuro (ex.: se a equipe crescer e precisar de escalonamento por plantão) exige revisar este ADR.

## Revisões

- 2026-09-25: criação (CIT-47).
- 2026-09-25: ajustes da revisão (CIT-47).
- 2026-09-26: aceito pelo responsável (CIT-47). Itens em "Decisões em aberto" do README e revisões previstas pela #48 continuam valendo.
- 2026-10-01: alerta de job esgotado implementado (CIT-56): limite de 20 por minuto com espera em vez de agregar ou descartar (decisão do responsável), atraso explícito, `retry_after` do 429 como melhoria, token só no worker.
- 2026-12-01: alerta de cancelamento solicitado (CIT-88): tipo `cancelamento` na fila `alertas`, com o texto `Cancelamento solicitado: protocolo=<CAN-AAAAMMDD-XXXXXXXX> solicitacao=<uuid> conta=<uuid> encerra=<AAAA-MM-DD>` (protocolo, ids e data validados; fora do formato viram `-`), sem e-mail, nome, motivo nem comentário. Enfileirado pelo consumidor `alerta_cancelamento` do evento `cancelamento_solicitado` (ADR 0005), registrado no worker só com `PAINEL_HABILITADO`, pelas filas do publicador (falha rápida), com `jobId` `alerta-cancelamento-<solicitacaoId>`. Idempotência pela marca em `evento_processado` e pelo `jobId` (deduplicado enquanto o job está no Redis); fila fora → o consumidor lança, a marca não fica e o job tenta de novo; depois que o job sai do Redis, um alerta repetido é aceito (só aviso). Sem coluna `alertado_em` nem varredura periódica: o outbox já dá entrega, nova tentativa e alerta de tentativas esgotadas.
- 2026-12-05: alerta de alteração de assinatura (CIT-83): tipo `assinatura` na fila `alertas`, texto `Assinatura: codigo=<codigo> alteracao=<uuid> assinatura=<uuid>`, com o código de uma lista fechada (`asaas_indisponivel`, `resposta_invalida`, `banco_apos_asaas`, `cas_apos_asaas`, `marca_falhou`, `valor_desconhecido`, `assinatura_inativa`, `pendente_antiga`; outro vira `-`) e ids validados; nunca ids do Asaas. Alerta imediato pelo serviço, com `jobId` `alerta-assinatura-<alteracaoId>-<geracao>` e `alertado_em`; falha ao enfileirar só vai ao log (a linha `pendente` é o registro). Varredura no worker (`iniciarReconciliacaoAssinaturas`, a cada 60 s, só com o adaptador do Asaas): reconcilia as pendentes com mais de 2 min sob a trava do cliente (ocupada → pula) e, para as que seguem pendentes há mais de 15 min sem alerta nas últimas 24 h, enfileira `pendente_antiga` na geração seguinte e só então grava `geracao` e `alertado_em` (Redis fora → só log, nada gravado). O log de alerta falho leva o `alteracaoId`.
- 2026-12-05: revisão da CIT-83: todo alerta `assinatura` (serviço, reconciliação e varredura, por `enfileirarAlertaAssinatura`) sai no máximo um a cada 24 h por alteração, na geração seguinte, com o código no `jobId` (`alerta-assinatura-<codigo>-<alteracaoId>-<geracao>`), e só então grava `geracao` e `alertado_em` por compare-and-set (a reconciliação deixou de regravar `alertado_em` a cada ciclo, o que calava o `pendente_antiga`). A varredura tira do lote a pendente tentada há menos de 10 min (`tentado_em`; as nunca tentadas primeiro) e trata o erro de cada item sem derrubar os outros.
- 2026-12-08: cancelamento registrado sem data de encerramento (CIT-289). Revê a frase "sem varredura periódica" da revisão de 2026-12-01: ela vale para o alerta do registro (`alerta_cancelamento`), não para a data, que agora tem varredura própria no worker (precedente da CIT-83).
  - Alerta do registro sem data: o evento `cancelamento_solicitado` com `dataPendente: true` (anexo de eventos) é conferido só por id, conta e protocolo, sem condição sobre `encerra_em` (a varredura pode gravar a data antes de o outbox entregar o evento), e enfileira o tipo `cancelamento` com `encerraEm: 'pendente'`; o texto sai `encerra=pendente` (`telegram.js` aceita o literal `pendente` além de `AAAA-MM-DD`). Evento sem `encerraEm` e sem `dataPendente: true` → `UnrecoverableError`.
  - Tipo novo `cancelamento_sem_data` na fila `alertas`, texto `Cancelamento sem data de encerramento: protocolo=<p> solicitacao=<uuid> conta=<uuid> codigo=<codigo>` (protocolo, ids e código validados; fora do formato viram `-`), sem motivo, comentário, e-mail nem ids do Asaas. Enfileirado pela varredura `iniciarCalculoDatasCancelamento` (`api/src/painel/data-cancelamento.js`, a cada 60 s, com `PAINEL_HABILITADO`), que roda o alerta **sempre**, com ou sem adaptador do Asaas (sem adaptador, só o alerta).
  - Condição: solicitação `aberta` com `encerra_em` nula e `solicitado_em` há mais de 24 h (sem depender de `data_falha`), ou com falha permanente (`assinatura_inativa`, `nao_encontrado`, `sem_assinatura`, `base_apos_pedido`), que alerta já no 1º ciclo. Falhas transitórias (`http_5xx`, `http_429`, demais `http_4xx`, `timeout`, `rede`, `resposta_invalida`, `cas_sem_linha`, `desconhecido`) só alertam depois de 24 h.
  - Código do alerta: `data_falha` quando houver; senão `sem_adaptador` (worker sem adaptador), `nunca_tentada` (`data_tentada_em` nula, ex.: trava ocupada ou falha ao gravar a tentativa) ou `sem_resultado` (tentada sem falha gravada, caso raro).
  - No máximo um a cada 24 h por solicitação: enfileira na geração seguinte com `jobId` `alerta-cancelamento_sem_data-<codigo>-<solicitacaoId>-<geracao>` (convenção da revisão da CIT-83) e só então grava `data_geracao` e `data_alertada_em` por compare-and-set; Redis fora → só log (com o nome do erro, sem host), nada gravado. O log de alerta falho leva o `solicitacaoId`.
- 2026-12-08: efetivação do cancelamento (CIT-290; ADR 0014, emenda da decisão 5). Dois tipos novos na fila `alertas`, enfileirados pela varredura `iniciarEfetivacaoCancelamentos` (`api/src/painel/efetivacao-cancelamento.js`, a cada 60 s, com `PAINEL_HABILITADO`), sempre, com ou sem adaptador do Asaas; textos só com protocolo, ids locais, tipo da assinatura e código (fora do formato viram `-`), sem motivo, comentário, e-mail nem ids do Asaas:
  - `cancelamento_efetivacao`, texto `Cancelamento não efetivado: protocolo=<p> solicitacao=<uuid> conta=<uuid> codigo=<codigo> falhas=<n>`. Condição: solicitação `aberta` com `efetivacao_falha` e (`efetivacao_falhas` ≥ 3, ciclos seguidos com falha, cerca de 30 min, ou falha permanente: `faturas_demais`, `remocao_recusada`, `encerramento_recusado_com_divida`, `data_fim_divergente`, que alerta já no 1º ciclo). Sem adaptador: código `sem_adaptador` no 1º ciclo em que há assinatura vencida para a fase A ou B. Falhas transitórias: `http_5xx`, `http_429`, `timeout`, `rede`, `resposta_invalida`, `futura_restante`, `cas_sem_linha`, `banco` (erro de banco, evento ou auditoria numa assinatura: conta no contador e as demais seguem). No máximo um a cada 24 h por solicitação: `jobId` `alerta-cancelamento_efetivacao-<codigo>-<solicitacaoId>-<geracao>` e só então `efetivacao_geracao` e `efetivacao_alertada_em` por compare-and-set (Redis fora → só log, com o nome do erro; reenvia no ciclo seguinte). O procedimento do código `encerramento_recusado_com_divida` está no ADR 0014.
  - `cancelamento_pendencia_financeira`, texto `Cancelamento com pendência financeira: protocolo=<p> solicitacao=<uuid> assinatura=<uuid> tipo=<contas|dominios> codigo=<codigo>`, com `codigo` em `divida_em_aberto`, `paga_apos_encerramento` ou `a_conferir`. Um job por código para a assinatura `cancelada` com `pendencia_codigos` e sem `pendencia_alertada_em`, independente do estado da solicitação; `jobId` `alerta-cancelamento_pendencia_financeira-<codigo>-<assinaturaId>-1` (o `jobId` deduplica o reenvio) e `pendencia_alertada_em` por compare-and-set só depois de todos os jobs aceitos. A cobrança manual da dívida e o estorno ficam com a equipe (CIT-103).
  - O log de alerta falho leva o `solicitacaoId` (`cancelamento_efetivacao`) ou o `assinaturaId` (`cancelamento_pendencia_financeira`).
- 2026-12-08: expiração do pedido não pago (CIT-291; ADR 0014, emenda da decisão 5). Três tipos novos na fila `alertas`, enfileirados pela varredura `iniciarExpiracaoPedidos` (`api/src/pedidos/expiracao.js`, a cada 60 s, só com `EXPIRACAO_HABILITADA` e o adaptador do Asaas); textos só com ids locais, código e contagens (código fora do vocabulário vira `-`), sem e-mail, token nem ids do Asaas:
  - `expiracao_pedido`, texto `Expiração do pedido não concluída: pedido=<uuid> codigo=<codigo> falhas=<n> cobrancasRemovidas=<n>`; em `conflito` acrescenta que o pagamento veio depois de iniciada a remoção e que cobranças do pedido podem já ter sido removidas (conferir no Asaas). Condição: falha transitória na 3ª seguida (com o pedido ainda `aguardando_pagamento`) ou falha permanente (`sem_cobranca`, `faturas_demais`, `remocao_recusada`, `assinatura_removida_fora`, `conflito`), esta já no 1º ciclo e mesmo com o pedido pago. No máximo um por pedido e por dia de São Paulo: `jobId` `alerta-exp-<pedidoId>-<AAAA-MM-DD>`; fila fora → não grava `expiracao_alertada_em` e reenvia no ciclo seguinte.
  - `expiracao_fatura_paga`, texto `Expiração do pedido abortada (fatura paga ou em análise): pedido=<uuid> codigo=<fatura_paga|em_analise_de_risco>`. Condição: a varredura achou cobrança paga ou em análise **antes** de gravar o corte (nada foi removido). `jobId` `alerta-exp-paga-<pedidoId>-<AAAA-MM-DD>`; o recuo de 24 h do pedido limita a repetição.
  - `expiracao_pagamento_parcial`, texto `Pedido pago em parte não expira: pedido=<uuid>` (domínio pago, contas não, com mais de 13 dias). Um por pedido: `jobId` `alerta-exp-parcial-<pedidoId>`, marca `expiracao_parcial_alertada_em`, sem chamar o Asaas.
  - O webhook de pagamento de pedido `expirado` usa o alerta `webhook` já existente, com `codigo` `pedido_expirado` (ADR 0015). O log do alerta falho leva o código e o nome do erro, nunca o erro inteiro do Redis.

- 2026-12-08: alertas `expiracao_pedido`, `expiracao_fatura_paga` e `expiracao_pagamento_parcial` (CIT-291), com `jobId` por pedido e dia.
- 2026-12-14: alerta de pedido de exclusão de dados (CIT-101): tipo `exclusao` na fila `alertas`, texto `Exclusão de dados solicitada: protocolo=<EXC-AAAAMMDD-XXXXXXXX> solicitacao=<uuid> conta=<uuid>` (protocolo e ids validados; fora do formato viram `-`), sem e-mail, nome, documento nem telefone. Enfileirado pelo consumidor `alerta_exclusao` do evento `exclusao_dados_solicitada`, registrado no worker com `PAINEL_HABILITADO` e as filas do publicador, com `jobId` `alerta-exclusao-<solicitacaoId>`; mesma idempotência do `alerta_cancelamento` (marca em `evento_processado` e `jobId`; fila fora → lança, sem marca). O log de alerta esgotado leva o `solicitacaoId`. Pedido parado: sem varredura nesta história; a CLI `npm run exclusao -- listar` mostra a idade.
- 2026-12-15: alerta de add-on a ativar (CIT-76): tipo `addon` na fila `alertas`, texto `Add-on para ativar: pedido=<uuid> chave=<chave> quantidade=<n>` (ids, chave e quantidade validados; fora do formato viram `-`), sem domínio, e-mail nem nome. Enfileirado pelo consumidor `addons_conta` do evento `conta_ativada`, registrado no worker só com `CITMAIL_ADDONS_HABILITADO` (exige `CITMAIL_SERVICO_EMAIL_HABILITADO`) e as filas do publicador, com `jobId` `alerta-addon-<pedido>-<chave>` (`alerta-addon-<pedido>-item<n>` para item inválido); gerado para o `pendente_manual`, a chave desconhecida e o item inválido, nunca para os legados. Mesma idempotência (marca em `evento_processado` e `jobId`). O log de alerta esgotado leva `pedidoId` e `chave`. Conta ativada com a flag desligada não gera alerta nem linha: `npm run addons -- sync` recupera.
- 2026-12-15: alerta de falha do backup do banco (CIT-95): tipo `backup`, texto exato `Backup do banco falhou: unidade=citmail-homolog-backup.service` (sem host, caminho, nome de banco nem dado pessoal). Segue a regra de infraestrutura (direto ao Telegram, fora da fila): a unidade `citmail-homolog-backup.service` tem `OnFailure=citmail-homolog-backup-alerta.service`, que roda `src/cli/alerta-backup.js` como `citmail-homolog`, sem Redis nem banco, com `criarEnvioTelegram`. **Exceção à consequência "a API e a CLI não leem o token":** essa CLI lê `TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID` do `app.env`; a alternativa (`curl` no script do backup) poria o token na linha de comando, e o usuário do dump (`postgres`) nunca o lê. Em produção, sem token ou chat id, ou com erro do Telegram, a CLI sai com 1 e nunca imprime o token.
- 2026-12-15: monitor de disponibilidade (CIT-96; E2-H11). Tipo novo `disponibilidade`, texto `Disponibilidade: alvo=<api|landing> ambiente=<producao|homologacao> estado=<fora|normalizado> codigo=<rede|timeout|corpo_invalido|http_<status>> minutos=<n>` (` (simulado)` no fim em queda simulada; valor fora da lista vira `-`; sem URL, IP nem corpo da resposta).
  - Caminho direto: o monitor (`api/src/cli/monitor.js`, workflow `monitorar-disponibilidade.yml` a cada 5 min) envia ao Telegram sem passar pela fila, pelo mesmo `criarEnvioTelegram`. Exceção à regra de token só no worker, restrita a um **2º bot** no mesmo grupo: só alerta de disponibilidade, token e chat id só no environment `monitoramento` (deployment branches só `develop`).
  - Limiar decidido pelo responsável: alvo fora = 2 checagens seguidas com falha na mesma execução (30 s entre elas). Fora → fora não alerta de novo; a normalização alerta uma vez, com os minutos.
  - O percentual oficial do SLA é o do painel externo (UptimeRobot). O percentual do resumo da execução é conferência interna.
  - Limitação: o `cron` do Actions atrasa ou pula execuções; o percentual do resumo não detecta lacuna de medição.
  - Histórico de incidentes (nome do alvo, horário, código, minutos, `simulado`) no branch órfão `monitoramento`. Detalhes e roteiro em `docs/monitoramento.md`.
  - Decisão: o histórico no branch `monitoramento` é público (repositório público) e essa exposição é aceita. Ele tem só horários, duração, código e percentual; nunca URL, IP, token nem chat id.
- 2026-12-15: alerta de anonimização não executada (CIT-382): tipo `exclusao_execucao` na fila `alertas`, texto `Exclusão de dados aprovada e não executada: protocolo=<EXC-AAAAMMDD-XXXXXXXX> codigo=<bloqueada|falha|pedido_parado>`. `bloqueada`: serviço ativo ou pedido em aberto, a equipe decide `recusar`; `falha`: erro de banco, o ciclo seguinte tenta de novo. No máximo um a cada 24 h por solicitação (`execucao_alertada_em`). `pedido_parado`: pedido `criando` há mais de 1 h; a equipe confere no Asaas se sobrou cobrança, e a anonimização segue 24 h depois do aviso (`pedido_parado_alertado_em`).
- 2026-12-15: alerta de aprovação da exclusão (CIT-382): tipo `exclusao_aprovada`, texto `Exclusão de dados aprovada (recusar desfaz, antes do prazo): protocolo=<EXC-AAAAMMDD-XXXXXXXX> solicitacao=<uuid> conta=<uuid>`. Enfileirado pelo consumidor `alerta_exclusao_aprovada` do evento `exclusao_dados_aprovada`, gravado pelo trigger em toda aprovação; registrado no worker sem depender de `PAINEL_HABILITADO`, com `jobId` `alerta-exclusao_aprovada-<solicitacaoId>`; mesma idempotência do `alerta_exclusao`.
- 2026-12-18: alerta de falha do backup da produção (CIT-411). O mesmo tipo `backup` e a mesma CLI `alerta-backup.js`, agora acionada também por `OnFailure=` da unidade `citmail-backup.service` (backup a cada 6 h, ADR 0006, revisão de 2026-12-18), pela unidade `citmail-backup-alerta.service`, que roda como `citmail` com o `app.env` de produção e `Environment=CITMAIL_BACKUP_UNIDADE=citmail-backup.service`. Texto: `Backup do banco falhou: unidade=citmail-backup.service`. A unidade vem de uma lista fechada (`citmail-homolog-backup.service`, `citmail-backup.service`): ausente, vale a da homologação, como antes; fora da lista, a CLI sai com 2 sem enviar, e `montarTextoAlerta` troca o valor por `-`. Continua sem host, caminho, nome de banco nem dado pessoal.
