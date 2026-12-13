# Eventos de domínio

Anexo de referência do ADR [0005](../0005-fila-e-eventos-de-dominio.md) (fila e eventos). Parte da tabela de eventos de `.omc/plans/epicos-citmail.md` e foi conferido contra os critérios de aceite de E3 a E7. Entidades e estados no anexo [modelo-de-dados.md](modelo-de-dados.md).

Data: 2026-09-25

## Envelope comum

Todo evento leva, além do payload mínimo da tabela:

| Campo | Conteúdo |
|---|---|
| `eventoId` | id da linha na tabela `evento` (UUID) |
| `nome` | nome do evento, em `snake_case` |
| `versao` | versão do payload, começa em `1` |
| `ocorridoEm` | data e hora UTC da mudança de estado |
| `requestId` | id de correlação da requisição ou do job que originou o evento (ADR 0013) |

Payload só com ids e dados não pessoais. Sem nome, e-mail, documento, telefone, domínio do cliente, senha, token ou chave. O consumidor lê o que precisa no banco pelo id.

## Tabela de eventos

A chave de idempotência é o valor gravado em `evento.chave_idempotencia` (restrição única, ADR 0005). Formato: `<nome>-<id>[-<id>]`, com um segundo id só quando o fato de negócio exige chave composta (`conta_suspensa` e `conta_reativada`, abaixo, chaveados por conta e cobrança). Ela identifica o fato de negócio, não o evento externo: o Asaas manda `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED` com ids diferentes para o mesmo pagamento, e a chave pelo id do evento do Asaas deixaria passar os dois.

| nome | emite (história) | consome (histórias) | payload mínimo | chave de idempotência |
|---|---|---|---|---|
| `pedido_pago` | E3-H4 | E4-H2, E7-H2 | `pedidoId`, `clienteId`, `assinaturaId` (contas), `ciclo`, `temDominioNovo` | `pedido_pago-<pedidoId>` (só o 1º pagamento das contas) |
| `dominio_pago` | E3-H4 | E4-H4 | `pedidoId`, `assinaturaId` (domínios), `temDominioNovo` | `dominio_pago-<pedidoId>` (só o 1º pagamento da assinatura de domínios, que cobre todos os domínios do pedido numa fatura) |
| `dominio_registrado` | E4-H4 | E4-H2 (#68, ainda sem consumidor) | `pedidoId`, `clienteId` | `dominio_registrado-<pedidoId>` (uma vez: todos os domínios novos do pedido registrados e o pedido indo a `pago`) |
| `conta_titular_criada` | E3-H4 | E5-H2 | `contaId`, `clienteId`, `pedidoId` | `conta_titular_criada-<contaId>` (a conta nasce uma vez) |
| `cobranca_vencida` | E3-H4 | E4-H5 | `clienteId`, `assinaturaId`, `cobrancaAsaasId`, `vencimento` | `cobranca_vencida-<cobrancaAsaasId>` |
| `cobranca_paga` (nome proposto, a confirmar) | E3-H4 | E4-H5 | `clienteId`, `assinaturaId`, `cobrancaAsaasId` | `cobranca_paga-<cobrancaAsaasId>` (pagamentos seguintes ao 1º, de contas ou de domínios) |
| `definicao_senha_solicitada` | E5-H2 | E7-H3 | `contaId`, `tipo` (`primeiro_acesso` ou `redefinicao`), `solicitacaoId`, `expiraEm` | `definicao_senha_solicitada-<solicitacaoId>` |
| `conta_ativada` | E4-H2 (CIT-68: job `provisionar_pedido`) | `dns_dominio` (CIT-333, com `CITMAIL_DNS_HABILITADO`: enfileira `configurar_dns`); E7-H3, E7-H5, E4-H7 | `pedidoId`, `clienteId`, `dominio`, `caixaTitular`, `plano` (`5gb`, `25gb` ou `50gb`), `licencasANomear` (`{ '5gb', '25gb', '50gb' }`), `dns` (`{ ns: [3 NS], dkim: 'pendente' }`; os registros reais e o estado do DKIM vão a `pedido_dominio.dns_instrucoes` e saem em `dns_processado`) | `conta_ativada-<pedidoId>` |
| `dns_processado` | CIT-333 (job `configurar_dns`) | #227 (e-mail com as instruções, lê `pedido_dominio.dns_instrucoes`); nenhum consumidor ainda | `pedidoId`, `dominioItemId`, `estado` (`configurado`, `aguardando_dns_externo` ou `divergente`), `dkim` (`configurado` ou `pendente`); só ids e estados, nunca domínio nem registro | `dns_processado-<pedidoId>` (uma vez: o primeiro desfecho não-falha do DNS do domínio principal; mudanças posteriores são da #74) |
| `dominio_verificado` | CIT-74 (job `verificar_dns`, primeiro "verificado" do domínio principal: MX, SPF e DKIM corretos no DNS público) | #71/#72 (bloqueio por prova de posse) | `pedidoId`, `dominioItemId`, `verificadoEm` (ISO-8601), sem domínio nem registro DNS | `dominio_verificado-<dominioItemId>` (uma vez por domínio do pedido) |
| `conta_suspensa` | E4-H5 | E7-H6 | `contaId`, `cobrancaAsaasId`, `motivo` (`inadimplencia`); ids das caixas na Skymail: provisório (#48) | `conta_suspensa-<contaId>-<cobrancaAsaasId>` |
| `conta_reativada` | E4-H5 | E7-H6 | `contaId`, `cobrancaAsaasId`; ids das caixas na Skymail: provisório (#48) | `conta_reativada-<contaId>-<cobrancaAsaasId>` |
| `cancelamento_solicitado` | E5-H10 | E7-H8 (`email_cancelamento_solicitado`); E3-H7 (pos-mvp); alerta à equipe (`alerta_cancelamento`) | `contaId`, `solicitacaoId`, `assinaturaIds`, `protocolo`, `encerraEm` (ausente no registro sem data, CIT-289), `dominiosEncerraEm` (só com assinatura de domínios e data), `dataPendente` (só `true`, no registro sem data, CIT-289) | `cancelamento_solicitado-<protocolo>` |
| `cancelamento_data_calculada` | CIT-289 (varredura do worker) | `email_cancelamento_data` (e-mail com a data) | `contaId`, `solicitacaoId`, `protocolo`, `encerraEm`, `dominiosEncerraEm` (só com assinatura de domínios) | `cancelamento_data_calculada-<protocolo>` |
| `assinatura_alterada` (previsto, sem emissor) | E3-H6 (CIT-83: só auditoria por ora) | a definir (#84/#85, e-mail ao titular) | `assinaturaId`, `alteracaoId`, `tipo`, `de`, `para`, `valorNovoCentavos` | `assinatura_alterada-<alteracaoId>` |
| `assinatura_cancelada` | CIT-290 (efetivação do cancelamento, varredura do worker) | E4 e E7 (histórias a criar; #42, #45) | `assinaturaId`, `pedidoId`, `contaId`, `solicitacaoId`, `tipo`, `encerraEm`, `canceladaEm`, `houveReembolso` (sempre `false`) | `assinatura_cancelada-<assinaturaId>` |

`agregado_tipo` de cada evento (anexo de modelo de dados): `pedido` para `pedido_pago`, `dominio_pago`, `dominio_registrado`, `conta_ativada`, `dns_processado` e `dominio_verificado`; `conta_titular` para `conta_titular_criada`, `definicao_senha_solicitada`, `conta_suspensa`, `conta_reativada`, `cancelamento_solicitado` e `cancelamento_data_calculada`; `assinatura` para `cobranca_vencida`, `cobranca_paga` e `assinatura_cancelada`.

## Regras

- **Entrega pelo outbox (ADR 0005).** O evento é gravado na tabela `evento` na mesma transação da mudança de estado. O publicador envia à fila depois do commit e marca `publicado_em`. Se o Redis cair, o evento continua no banco e sai na próxima varredura.
- **Um job por consumidor.** Cada consumidor recebe o evento num job próprio, com `jobId = <consumidor>-<eventoId>` (hífen: o BullMQ pode rejeitar `:` em `jobId` customizado). Falha de um consumidor não reprocessa os outros.
- **Emissor idempotente.** A restrição única em `chave_idempotencia` impede gravar o mesmo fato duas vezes.
- **Consumidor idempotente.** Antes do efeito (e-mail, chamada à Skymail, tarefa), o consumidor confere se já processou o `eventoId`: grava `(consumidor, evento_id)` em `evento_processado` na mesma transação do efeito no banco; a marca já existente significa evento já processado, e o efeito não se repete (CIT-166). Efeito externo não é transacional: consulta antes de criar (E4-H1).
- **Webhook do Asaas autenticado.** Sem o cabeçalho `asaas-access-token` ou com valor diferente (comparação em tempo constante): 401, nada gravado (E3-H4, ADR 0005).
- **Webhook duplicado.** O Asaas pode reenviar o mesmo evento. O webhook grava o evento bruto (único pelo id do evento do Asaas) e responde 200; a segunda entrega vira nada. Dois eventos diferentes do Asaas para o mesmo pagamento caem na mesma chave de idempotência da tabela acima.
- **Conferência no Asaas.** Antes de mudar estado e emitir `pedido_pago`, `dominio_pago`, `cobranca_paga` ou `cobranca_vencida`, o job consulta o pagamento na API do Asaas e confere pagamento, valor e pedido. Divergência: não emite, gera alerta.
- **Valores aceitos depois de alterar a quantidade de contas (CIT-83).** O pagamento confere se o valor for o atual da assinatura, o novo da alteração `pendente`, o anterior de qualquer alteração `aplicada` concluída na janela de um ciclo (35 dias no mensal, 370 no anual) ou o do retrato do pedido (`planosDeAssinatura`, só enquanto a assinatura não tem alteração `aplicada`: depois, o retrato é o anterior da 1ª aplicada e vale só na janela dela); outro valor é `valor_divergente`. O `cobranca_paga` futuro aplica a mesma regra.
- **Evento bruto minimizado.** Guarda só ids, tipo, estado, valor e datas; nome, e-mail, documento e endereço do payload do Asaas são descartados antes de gravar. Retenção proposta: 90 dias (a confirmar).
- **Reprocessamento.** Job com erro volta com backoff. O comando de reprocessamento (E2-H10) reenfileira o mesmo `jobId`; a idempotência evita efeito duplo.
- **Tentativas esgotadas.** O job vai para "falhou" e a equipe recebe alerta no canal do ADR 0011, só com ids (`eventoId`, `pedidoId`, nome do job).
- **Quem emite não envia e-mail.** E-mail é sempre efeito de um consumidor do E7 (E7-H1, ADR 0010).
- **Mudança de payload.** Campo novo é compatível; remover ou renomear campo sobe `versao` e exige consumidor que aceite as duas versões durante a transição.

## Emissor implementado (CIT-64)

O webhook do Asaas ([ADR 0015](../0015-webhook-do-asaas.md)) emite `pedido_pago`, `dominio_pago`, `conta_titular_criada` e `cobranca_vencida`, com os payloads e as chaves da tabela acima, depois de conferir o pagamento no Asaas. `assinaturaId` é o id local da assinatura (`assinatura.id`); `cobrancaAsaasId` é o id do pagamento no Asaas. `cobranca_paga` **continua pendente** (E4-H5): os pagamentos seguintes ao 1º ficam no bruto como `ignorado` `pagamento_seguinte`, reprocessáveis quando o evento existir. A ordem entre `pedido_pago` e `conta_titular_criada` não é garantida para os consumidores.

O consumidor `tarefa_registro_dominio` (E4-H4; CIT-77) consome `dominio_pago`: abre na transação do outbox uma tarefa `registro` por domínio novo do pedido (`tarefa_dominio`, anexo de modelo de dados); pedido cancelado não abre, fatura retida abre. O aviso à equipe sai do laço do worker, não do consumidor. `dominio_registrado` é emitido pela CLI `npm run dominio -- registrado` (último domínio novo registrado com o pedido em `aguardando_registro_de_dominio`) ou pelo webhook (`pedido_pago` com todos os domínios novos já registrados), sempre junto da ida a `pago`.

O consumidor `senha_primeiro_acesso` (E5-H2; CIT-71) consome `conta_titular_criada`: para conta `sem_senha`, cria na transação do outbox a solicitação de primeiro acesso (sem token, 72 h) e emite `definicao_senha_solicitada` com `{ contaId, tipo, solicitacaoId, expiraEm }` (`expiraEm` em ISO 8601) e a chave `definicao_senha_solicitada-<solicitacaoId>`. O "esqueci a senha" emite o mesmo evento pelo job `senha_esqueci`. Consumidor e job só são registrados com `PAINEL_HABILITADO` (recusada em produção até a CIT-78). O consumidor `email_definicao_senha` (E7-H3; CIT-72), também só com `PAINEL_HABILITADO`, consome `definicao_senha_solicitada`: confere `agregado_tipo = 'conta_titular'`, `payload.contaId` igual ao agregado, `solicitacaoId` UUID e `tipo` conhecido (senão `UnrecoverableError`) e pede na transação do outbox o e-mail `senha_primeiro_acesso` ou `senha_redefinicao` (`refs = { solicitacaoId }`, chave `definicao_senha-<solicitacaoId>`). O token só nasce no envio, com `emitirToken` (ADR 0008).

O emissor de `cancelamento_solicitado` é a solicitação de cancelamento pelo painel (E5-H10; CIT-88, `POST /api/painel/cancelamento`, ADR 0008), na transação que grava a solicitação e as assinaturas: `agregado_tipo` `conta_titular` (id da conta), payload `{ contaId, solicitacaoId, assinaturaIds, protocolo, encerraEm, dominiosEncerraEm? }`, versão 1. `assinaturaIds` são os `assinatura.id` locais, ordenados; `encerraEm` é a data (`AAAA-MM-DD`) das contas e `dominiosEncerraEm`, a dos domínios, omitida sem assinatura de domínios (`solicitacaoId` e `dominiosEncerraEm` são campos novos, compatíveis). Nunca o motivo nem o comentário. O consumidor `alerta_cancelamento` (CIT-88; só com `PAINEL_HABILITADO`) confere o agregado, o payload e a solicitação da conta e enfileira o alerta `cancelamento` à equipe (ADR 0011). O consumidor `email_cancelamento_solicitado` (E7-H8; CIT-89; só com `PAINEL_HABILITADO`, independente das filas do publicador) confere o agregado, o `contaId` do payload e o `solicitacaoId` e pede o e-mail ao titular (ADR 0010) com chave por solicitação, `cancelamento_solicitado-<solicitacaoId>`: evento repetido ou reemitido gera um só e-mail. Solicitações anteriores ao deploy do consumidor não recebem o e-mail (eventos já publicados).

Registro sem data (CIT-289): com o Asaas fora, o adaptador ausente ou mais de 8 assinaturas, o mesmo emissor grava a solicitação sem data e o payload sai **sem `encerraEm` nem `dominiosEncerraEm` e com `dataPendente: true`**, ainda na versão 1 (os dois consumidores são internos e mudaram no mesmo PR; os eventos já publicados têm `encerraEm`). **Todo consumidor novo de `cancelamento_solicitado` deve tratar `encerraEm` ausente com `dataPendente: true`.** O `alerta_cancelamento` confere, nesse caso, só id, conta e protocolo (sem condição sobre a data, que a varredura pode já ter gravado) e alerta com `encerra=pendente`; sem `encerraEm` e sem `dataPendente` → `UnrecoverableError`. O `email_cancelamento_solicitado` não muda: o modelo lê a data no envio (ADR 0010).

O emissor de `cancelamento_data_calculada` (CIT-289) é a varredura do worker que calcula a data das solicitações sem data (`api/src/painel/data-cancelamento.js`), na transação que grava a data na solicitação e nas assinaturas (compare-and-set) e a auditoria `cancelamento_data_calculada`: `agregado_tipo` `conta_titular`, payload `{ contaId, solicitacaoId, protocolo, encerraEm, dominiosEncerraEm? }`, versão 1, `requestId` próprio do worker (`worker-data-cancelamento-<uuid>`). Consumidor `email_cancelamento_data` (com `PAINEL_HABILITADO`, independente de `filas`): pede o e-mail `cancelamento_data_calculada` com chave `cancelamento_data_calculada-<solicitacaoId>`.

O emissor de `assinatura_cancelada` (CIT-290) é a varredura do worker que efetiva o cancelamento (`api/src/painel/efetivacao-cancelamento.js`), na transação da fase B que marca a assinatura `cancelada`, o pedido `cancelado` (quando todas as assinaturas dele saíram) e a solicitação `efetivada`, com a auditoria `assinatura_cancelada` (ADRs 0008 e 0014): `agregado_tipo` `assinatura`, versão 1, payload `{ assinaturaId, pedidoId, contaId, solicitacaoId, tipo, encerraEm, canceladaEm, houveReembolso: false }` (`encerraEm` é o da **assinatura**, que pode diferir do da solicitação; o domínio anual sai na data própria), `requestId` próprio do worker (`worker-efetivacao-cancelamento-<uuid>`). O evento sai depois do fim do dia coberto (`encerra_em + 1`). `houveReembolso` é fixo `false`: o reembolso é da CIT-103. Sem consumidor nesta história.

O consumidor `email_compra_confirmada` (E7-H2; CIT-66) consome `pedido_pago`: pede o e-mail de compra confirmada ao contato do pedido (chave `compra_confirmada-<pedidoId>`, uma por pedido). Com a fatura retida (ADR 0014), o pedido cancelado ou ainda não pago, o e-mail não sai (`nao_enviado`), e a equipe pode reenviar depois de resolvido o contato.

## Divergências encontradas na conferência

1. **Evento de desativação sem nome (E3-H7) (fechada na CIT-290).** A história publica "o evento de desativação", consumido por E4 e E7. Nome confirmado: `assinatura_cancelada`, emitido pela efetivação do cancelamento solicitado pelo titular no painel (varredura do worker, sem ação manual da equipe no mvp), um por assinatura, na transação que a marca `cancelada`. Nenhuma história do E4 ou do E7 o consome ainda (E7-H8 remete o e-mail de cancelamento efetivado a ele). **Agregação para #42:** o evento é por assinatura, e a conta pode ter mais de uma (`contas` e `dominios`); o consumidor da #42 desativa as caixas da assinatura `contas` do evento (`tipo: 'contas'`) e confere se a conta tem outra assinatura `contas` ativa antes de desativar a conta. Não há evento complementar "conta sem serviço".
2. **`conta_suspensa` e `conta_reativada` numa linha só.** Separados em duas linhas, com chave própria.
3. **Reativação sem evento de entrada.** E4-H5 reativa quando "chega o pagamento confirmado da cobrança em atraso", mas a tabela base não tem esse evento e E3-H4 só publica `pedido_pago` para a fatura das contas. Reusar `pedido_pago` dispararia de novo o provisionamento (E4-H2) e o e-mail de compra (E7-H2). Proposta: `pedido_pago` só no primeiro pagamento do pedido e `cobranca_paga` (nome proposto) para os pagamentos seguintes. Exige critério novo em E3-H4 (ver "Ajustes de critérios em outras histórias" no README).
4. **Token de senha no payload.** E5-H2 gera o token e publica `definicao_senha_solicitada`; E7-H3 precisa do link. O token não pode ir para a tabela `evento` nem para a fila. Proposta: o payload leva só `solicitacaoId`, e o job de e-mail gera o token no envio e grava só o hash. A tabela de solicitação de senha (anexo de modelo de dados) guarda o hash. Ajustar o critério 1 de E5-H2 e os critérios 1 e 2 de E7-H3. **Aplicada na CIT-71**: o payload não leva token, e o token é gerado por `emitirToken` no envio.
5. **`dominio_pago` e domínio extra (corrigida na CIT-64).** A versão inicial supunha domínio extra existente na assinatura de domínios, com `dominio_pago` e `temDominioNovo` falso. No código (CIT-61), todo domínio extra é gravado como `novo` (`pedido_dominio`: `CHECK (papel = 'principal' OR tipo = 'novo')`), e a assinatura de domínios só existe com algum domínio novo. Por isso `dominio_pago` sai sempre com `temDominioNovo: true`; o domínio principal existente entra na ativação de E4-H7, via `conta_ativada`.
6. **Ordem entre `pedido_pago` e `dominio_pago`.** São faturas separadas e podem chegar em qualquer ordem. O consumidor de E4-H4 aceita `dominio_pago` com o pedido ainda `aguardando_pagamento`: abre a tarefa de registro, mas só enfileira o provisionamento quando as contas estiverem pagas. Transições no anexo de modelo de dados.
7. **Nome `conta_ativada`.** Fechado: mantém o nome da base, com esta definição: o evento marca o fim do provisionamento do pedido (E4-H2, pedido `ativo`), não a passagem da conta do titular para `ativa` (que acontece quando a senha é definida).
8. **Domínio novo registrado pela equipe (corrigida na CIT-77).** A versão inicial previa job direto, sem evento. Na CIT-77, a equipe marca cada domínio pela CLI no servidor (`npm run dominio -- registrado`, sem endpoint: não há autenticação de equipe), com auditoria `dominio_registrado_manualmente` (ADR 0013); quando o último domínio novo do pedido é registrado e o pedido vai a `pago`, sai `dominio_registrado`, que o provisionamento (E4-H2, #68) vai consumir. Até lá o evento não tem consumidor.
9. **Fatura nova (E7-H4).** A história consome "o evento" de fatura nova, que não existe na base. Proposta: `fatura_criada`, emitido pela E3-H4. Fica fora da tabela até a E7-H4 sair da pendência (notificações nativas do Asaas ou nossas).
10. **Chave pelo id do evento do Asaas.** A versão inicial deste anexo usava o id do evento do Asaas como chave de `pedido_pago`, `dominio_pago`, `cobranca_vencida` e `cobranca_paga`. Trocada pela chave do fato de negócio (tabela acima).
11. **Consumidores fora das histórias (resolvida na CIT-88).** O alerta à equipe da solicitação de cancelamento (E5-H10) é o consumidor `alerta_cancelamento` do evento, pelo canal do ADR 0011 (registrado na tabela, não conta como consumidor de negócio); o de tentativas esgotadas continua no worker da fila.

## Revisões

| Data | Revisão | Origem |
|---|---|---|
| 2026-09-25 | Criação do anexo. | CIT-47 |
| 2026-09-25 | Ajustes da revisão: chaves de idempotência por fato de negócio, `jobId` com hífen, autenticação e conferência do webhook, `conta_ativada` fechado. | CIT-47 |
| 2026-11-23 | Consumidor idempotente pela tabela `evento_processado`. | CIT-166 |
| 2026-11-23 | Emissor do webhook do Asaas implementado; `cobranca_paga` pendente; divergência 5 corrigida (domínio extra é sempre novo). | CIT-64 |
| 2026-11-24 | Consumidor `senha_primeiro_acesso` de `conta_titular_criada` (com `PAINEL_HABILITADO`); `definicao_senha_solicitada` emitido, sem token, consumidor previsto na #72; divergência 4 aplicada. | CIT-71 |
| 2026-11-25 | Consumidor `email_definicao_senha` de `definicao_senha_solicitada` (com `PAINEL_HABILITADO`). | CIT-72 |
| 2026-12-01 | Emissor de `cancelamento_solicitado` (solicitação pelo painel) com `solicitacaoId` e `dominiosEncerraEm`; consumidor `alerta_cancelamento` (com `PAINEL_HABILITADO`); divergência 11 resolvida. | CIT-88 |
| 2026-12-04 | Consumidor `email_cancelamento_solicitado` de `cancelamento_solicitado` (com `PAINEL_HABILITADO`), e-mail ao titular com chave por solicitação. | CIT-89 |
| 2026-12-05 | `assinatura_alterada` previsto (sem emissor; a CIT-83 só audita) e regra dos valores aceitos no pagamento depois da alteração da quantidade de contas, também para o `cobranca_paga` futuro. | CIT-83 |
| 2026-12-08 | `cancelamento_solicitado` com `encerraEm` opcional e `dataPendente` (registro sem data, versão 1; consumidores novos tratam a ausência); evento `cancelamento_data_calculada` e consumidor `email_cancelamento_data` (com `PAINEL_HABILITADO`). | CIT-289 |
| 2026-12-08 | `assinatura_cancelada` confirmado (versão 1, agregado `assinatura`, com `solicitacaoId` e `tipo` no payload, `houveReembolso` sempre `false`); divergência 1 fechada; agregação para a #42 documentada. | CIT-290 |
| 2026-12-12 | Emissor de `conta_ativada` (provisionamento do domínio existente e da caixa do titular), payload fechado; consumidores `provisionamento_conta` (`pedido_pago`) e `provisionamento_titular` (`conta_titular_criada`), com `CITMAIL_SERVICO_EMAIL_HABILITADO`. | CIT-68 |
| a definir | Revisão prevista pela #48 (PoC Skymail): payloads marcados "provisório (#48)" (`conta_ativada`, `conta_suspensa`, `conta_reativada`). | #48 |
