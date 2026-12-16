// Processo do worker da fila (ADR 0006; CIT-56): `npm run worker`. Roda os jobs, os
// consumidores de eventos e o publicador do outbox (CIT-166), que lê o banco, e, com
// `WEBHOOK_ASAAS_HABILITADO`, o enfileirador e o handler do webhook do Asaas (CIT-64), e
// o enfileirador e o handler do e-mail transacional (CIT-65) e o laço das tarefas de
// domínio (CIT-77), em todos os ambientes; com `PAINEL_HABILITADO`, o consumidor do primeiro
// acesso e o job do "esqueci a senha" (CIT-71), o consumidor do e-mail do link (CIT-72) e o
// do alerta de cancelamento (CIT-88); com o adaptador do Asaas, a varredura de reconciliação das
// alterações de assinatura pendentes (CIT-83); com `PAINEL_HABILITADO`, a varredura da data dos
// cancelamentos registrados sem data (CIT-289: cálculo só com o adaptador, alerta sempre) e a anonimização
// dos pedidos de exclusão aprovados (CIT-382); com
// `EXPIRACAO_HABILITADA` e o adaptador, a expiração do pedido não pago (CIT-291); com
// `CITMAIL_SERVICO_EMAIL_HABILITADO`, os consumidores e o job do provisionamento na Skymail (CIT-68) e, com
// `CITMAIL_DNS_HABILITADO` também, o consumidor e o job do DNS e DKIM do domínio (CIT-333) e, com
// `CITMAIL_DNS_VERIFICACAO_HABILITADO`, o job e o laço da verificação do DNS (CIT-74) e, com
// `CITMAIL_INADIMPLENCIA_HABILITADO`, os consumidores, o job e a varredura da suspensão por inadimplência (CIT-79);
// com os adaptadores da Skymail e do Asaas, o job e o laço das operações de caixa (CIT-84).
// Com `CUPOM_HABILITADO` e o adaptador do Asaas, a varredura dos pedidos com cupom presos em `criando` (CIT-100).
// Sem CORS; o token do Telegram só existe aqui (menor privilégio).
import { carregarConfigWorker } from './config.js'
import { criarLogger } from './log.js'
import { criarPool } from './banco.js'
import { criarConexaoProdutor, criarConexaoWorker } from './fila/conexao.js'
import { criarFilas } from './fila/filas.js'
import { criarWorkers, handlersPadrao } from './fila/worker.js'
import { criarEnvioTelegram } from './alertas/telegram.js'
import { consumidoresDoAmbiente, criarHandlersDeConsumidores } from './eventos/consumidores.js'
import { iniciarPublicador } from './eventos/publicador.js'
import { criarClienteAsaas } from './asaas/cliente.js'
import { criarHandlerWebhook, iniciarEnfileiradorWebhook, JOB_WEBHOOK } from './asaas/webhook-processamento.js'
import { criarHandlerEmail, JOB_EMAIL } from './email/servico.js'
import { iniciarEnfileiradorEmail } from './email/enfileirador.js'
import { modelosDoAmbiente } from './email/modelos/index.js'
import { criarTransporte } from './email/transporte.js'
import { iniciarVarreduraFaturas } from './email/varredura-faturas.js'
import { iniciarTarefasDominio } from './dominios/laco.js'
import { criarHandlersSenha } from './senhas/job-esqueci.js'
import { criarTrava } from './painel/trava.js'
import { iniciarReconciliacaoAssinaturas } from './assinaturas/reconciliacao.js'
import { iniciarCalculoDatasCancelamento } from './painel/data-cancelamento.js'
import { iniciarEfetivacaoCancelamentos } from './painel/efetivacao-cancelamento.js'
import { iniciarAnonimizacaoExclusoes } from './painel/anonimizacao-exclusao.js'
import { criarSessoes } from './painel/sessoes.js'
import { iniciarExpiracaoPedidos } from './pedidos/expiracao.js'
import { iniciarCriacaoAbandonada } from './pedidos/criacao-abandonada.js'
import { criarAdaptadorSkymail } from './skymail/index.js'
import { criarHandlerProvisionamento, JOB_PROVISIONAMENTO } from './provisionamento/job.js'
import { criarHandlerDns, JOB_DNS } from './dns/job.js'
import { montarVerificacaoDns } from './dns/laco-verificacao.js'
import { montarInadimplencia } from './inadimplencia/laco.js'
import { montarCaixas } from './caixas/laco.js'

let config
try {
  config = carregarConfigWorker()
} catch (erro) {
  console.error(`Configuração inválida: ${erro.message}`)
  process.exit(1)
}

const log = criarLogger({ level: config.logLevel })
const pool = criarPool(config.databaseUrl, log)
const opcoesFilas = {
  prefixo: config.filaPrefixo,
  tentativas: config.filaTentativas,
  backoffMs: config.filaBackoffMs,
  log
}
const conexao = criarConexaoWorker(config.redisUrl)
const filas = criarFilas({ conexao, ...opcoesFilas })

// O publicador usa conexão de produtor (falha rápida com o Redis fora) e filas
// próprias: o `addBulk` não fica preso esperando a reconexão dos workers.
const conexaoProdutor = criarConexaoProdutor(config.redisUrl)
const filasPublicador = criarFilas({ conexao: conexaoProdutor, ...opcoesFilas })

// Add-ons (CIT-76): sem a flag, `conta_ativada` é marcado como publicado sem o consumidor `addons_conta` e o
// estado dos add-ons não é registrado; recuperável com `npm run addons -- sync`.
if (config.skymailHabilitado && !config.addonsHabilitado) {
  log.warn('CITMAIL_ADDONS_HABILITADO desligada com a Skymail ligada: add-ons de contas ativadas agora não serão registrados; ligue a flag e rode `npm run addons -- sync`')
}

// O publicador e os handlers usam o mesmo registro: consumidor sem handler iria a `failed`.
// O alerta do cancelamento (CIT-88) enfileira pelas filas do publicador (falha rápida).
// Provisionamento (CIT-68): consumidores só com `CITMAIL_SERVICO_EMAIL_HABILITADO`, enfileirando pelas
// filas do publicador.
const consumidores = consumidoresDoAmbiente({
  painelHabilitado: config.painelHabilitado,
  filas: filasPublicador,
  servicoEmailHabilitado: config.skymailHabilitado,
  dnsHabilitado: config.dnsHabilitado,
  addonsHabilitado: config.addonsHabilitado,
  inadimplenciaHabilitado: config.inadimplenciaHabilitado
})
const handlersConsumidores = criarHandlersDeConsumidores({ pool, consumidores })
// "Esqueci a senha" (CIT-71): alerta da última tentativa pelas filas do publicador (falha rápida).
const handlersSenha = criarHandlersSenha({ pool, filas: filasPublicador, painelHabilitado: config.painelHabilitado })
// Webhook do Asaas (ADR 0015): registrado também em produção; os alertas do handler vão
// pelas filas do publicador (falha rápida, prazo de 2 s). Sem chave (só fora de produção),
// o handler lança e o bruto fica para reenvio.
// O adaptador também serve a reconciliação das alterações de assinatura (CIT-83).
const asaas = config.asaasApiKey
  ? criarClienteAsaas({ baseUrl: config.asaasBaseUrl, apiKey: config.asaasApiKey, timeoutMs: config.asaasTimeoutMs })
  : undefined
const handlersWebhook = {}
if (config.webhookAsaasHabilitado) {
  if (!asaas) log.warn('webhook do asaas sem ASAAS_API_KEY: os jobs vão falhar até a configuração')
  handlersWebhook[JOB_WEBHOOK] = criarHandlerWebhook({ pool, asaas, filas: filasPublicador, log })
}
// E-mail transacional (ADR 0010): `teste_exemplo` só fora de produção. Desligado (padrão
// até haver credencial, #57), o job grava `nao_enviado`; em produção, a partida avisa.
const transporteEmail = criarTransporte(config)
if (config.nodeEnv === 'production' && !transporteEmail.ligado) log.warn('e-mail desligado em produção')
if (config.nodeEnv === 'production' && config.painelHabilitado) log.warn('painel liberado em produção pelo responsável')
const handlersEmail = {
  [JOB_EMAIL]: criarHandlerEmail({
    pool,
    modelos: modelosDoAmbiente(config.nodeEnv),
    transporte: transporteEmail,
    remetente: config.emailRemetente,
    responderPara: config.emailResponderPara,
    // Base do link de senha (CIT-72): só com `PAINEL_HABILITADO`; sem ela, `SEM_URL_PAINEL`.
    painelUrlBase: config.painelUrlBase,
    // Webmail do e-mail de conta ativada (CIT-227): só com `CITMAIL_SERVICO_EMAIL_HABILITADO`.
    webmailUrl: config.webmailUrl,
    // E-mails de inadimplência (CIT-80): valor e link da fatura lidos no Asaas no envio.
    asaas,
    asaasBaseUrl: config.asaasBaseUrl,
    log
  })
}
// Provisionamento na Skymail (CIT-68): só com a flag. Adaptador com o log de chamadas pelo pool, trava
// `provisionamento`/`provisionamento_licenca` na conexão de produtor, alertas pelas filas do publicador.
// DNS e DKIM (CIT-333): só com `CITMAIL_DNS_HABILITADO` (que exige a da 68), com o mesmo adaptador (a fila
// serial do transporte é uma por processo) e a trava `dns`.
const adaptadorSkymail = config.skymailHabilitado ? criarAdaptadorSkymail(config, { pool }) : undefined
const travaSkymail = config.skymailHabilitado ? criarTrava({ redis: conexaoProdutor, prefixo: config.filaPrefixo }) : undefined
const handlersProvisionamento = config.skymailHabilitado
  ? {
    [JOB_PROVISIONAMENTO]: criarHandlerProvisionamento({
      pool,
      adaptador: adaptadorSkymail,
      trava: travaSkymail,
      filas: filasPublicador,
      config,
      log
    }),
    ...(config.dnsHabilitado
      ? {
        [JOB_DNS]: criarHandlerDns({ pool, adaptador: adaptadorSkymail, trava: travaSkymail, filas: filasPublicador, config, log })
      }
      : {})
  }
  : {}
// Verificação do DNS (CIT-74): handler `verificar_dns` e laço só com `CITMAIL_DNS_VERIFICACAO_HABILITADO` (que
// exige a da 333), com o mesmo adaptador e a mesma trava `dns`; resolvedor do DNS público com servidores fixos.
const verificacaoDns = montarVerificacaoDns({
  config, pool, adaptador: adaptadorSkymail, trava: travaSkymail, filas: filasPublicador, log
})
Object.assign(handlersProvisionamento, verificacaoDns.handlers)
// Inadimplência (CIT-79): handler `ajustar_inadimplencia` e varredura só com `CITMAIL_INADIMPLENCIA_HABILITADO` (que
// exige a da 68, o webhook e `ASAAS_API_KEY`), com o mesmo adaptador e a trava na conexão de produtor.
const inadimplencia = montarInadimplencia({
  config, pool, adaptador: adaptadorSkymail, asaas, trava: travaSkymail, filas: filasPublicador, log
})
Object.assign(handlersProvisionamento, inadimplencia.handlers)
// Caixas adicionais (CIT-84 e CIT-85): handler `caixa_operacao` e laço sempre que houver os dois adaptadores. As flags
// `CITMAIL_CAIXA_CRIAR_HABILITADO` e `CITMAIL_CAIXA_EXCLUIR_HABILITADO` são só da API: desligadas, o worker continua fechando as operações abertas.
const caixas = montarCaixas({
  config, pool, adaptador: adaptadorSkymail, asaas, trava: travaSkymail, filas: filasPublicador, log
})
if (!caixas.iniciarLaco) log.warn('operações de caixa sem os adaptadores da skymail e do asaas: desligadas')
Object.assign(handlersProvisionamento, caixas.handlers)
const workers = criarWorkers({
  conexao,
  filas,
  prefixo: config.filaPrefixo,
  log,
  nodeEnv: config.nodeEnv,
  handlers: config.nodeEnv === 'production'
    ? { ...handlersConsumidores, ...handlersWebhook, ...handlersEmail, ...handlersSenha, ...handlersProvisionamento }
    : {
      ...handlersPadrao, ...handlersConsumidores, ...handlersWebhook, ...handlersEmail, ...handlersSenha,
      ...handlersProvisionamento
    },
  enviarAlerta: criarEnvioTelegram({ token: config.telegramBotToken, chatId: config.telegramChatId, log })
})
log.info({ prefixo: config.filaPrefixo }, 'worker iniciado')

const publicador = iniciarPublicador({
  pool,
  filas: filasPublicador,
  consumidores,
  log,
  intervaloMs: config.outboxIntervaloMs
})
const enfileiradorWebhook = config.webhookAsaasHabilitado
  ? iniciarEnfileiradorWebhook({ pool, filas: filasPublicador, log, intervaloMs: config.outboxIntervaloMs })
  : null
const enfileiradorEmail = iniciarEnfileiradorEmail({
  pool,
  filas: filasPublicador,
  log,
  intervaloMs: config.outboxIntervaloMs,
  paradoHoras: config.emailParadoHoras
})
const lacoVerificacaoDns = verificacaoDns.iniciarLaco?.() ?? null
const varreduraInadimplencia = inadimplencia.iniciarLaco?.() ?? null
const lacoCaixas = caixas.iniciarLaco?.() ?? null
// Aviso de fatura nova (CIT-102): varredura de `listarFaturas` só com `CITMAIL_AVISO_FATURA_HABILITADO` (que
// exige o e-mail e `ASAAS_API_KEY`).
const varreduraFaturas = config.avisoFaturaHabilitado ? iniciarVarreduraFaturas({ pool, asaas, log }) : null
const tarefasDominio = iniciarTarefasDominio({
  pool,
  filas: filasPublicador,
  log,
  intervaloMs: config.dominioTarefasIntervaloMs
})
// Reconciliação das alterações de assinatura (CIT-83): trava `cancelamento` do cliente na conexão
// de produtor (mesmo prefixo da API), alertas pelas filas do publicador.
const reconciliacaoAssinaturas = asaas
  ? iniciarReconciliacaoAssinaturas({
    pool,
    asaas,
    trava: criarTrava({ redis: conexaoProdutor, prefixo: config.filaPrefixo }),
    filas: filasPublicador,
    log
  })
  : null
if (!reconciliacaoAssinaturas) log.warn('reconciliação de assinaturas sem adaptador do asaas: desligada')
// Data dos cancelamentos registrados sem data (CIT-289): mesma trava `cancelamento` do POST; sem
// adaptador, só o alerta da equipe (código `sem_adaptador`).
const datasCancelamento = config.painelHabilitado
  ? iniciarCalculoDatasCancelamento({
    pool,
    asaas: asaas ?? null,
    trava: criarTrava({ redis: conexaoProdutor, prefixo: config.filaPrefixo }),
    filas: filasPublicador,
    log
  })
  : null
if (datasCancelamento && !asaas) log.warn('data do cancelamento sem adaptador do asaas: só o alerta')
// Efetivação dos cancelamentos na data de encerramento (CIT-290): mesma trava `cancelamento`; sem
// adaptador, só o alerta da equipe (código `sem_adaptador`).
const efetivacaoCancelamentos = config.painelHabilitado
  ? iniciarEfetivacaoCancelamentos({
    pool,
    asaas: asaas ?? null,
    trava: criarTrava({ redis: conexaoProdutor, prefixo: config.filaPrefixo }),
    filas: filasPublicador,
    log
  })
  : null
if (efetivacaoCancelamentos && !asaas) log.warn('efetivação do cancelamento sem adaptador do asaas: só o alerta')
// Anonimização dos pedidos de exclusão aprovados com o prazo vencido (CIT-382): só banco, sessões do painel
// (mesmo prefixo da API) e alertas pelas filas do publicador.
const anonimizacaoExclusoes = config.painelHabilitado
  ? iniciarAnonimizacaoExclusoes({
    pool,
    sessoes: criarSessoes({ redis: conexaoProdutor, prefixo: config.filaPrefixo }),
    filas: filasPublicador,
    log
  })
  : null
// Expiração do pedido não pago (CIT-291): com `EXPIRACAO_HABILITADA` e o adaptador do Asaas (sem ele, não
// inicia e avisa), independente de `PAINEL_HABILITADO`; trava `expiracao` por pedido.
const expiracaoPedidos = iniciarExpiracaoPedidos({
  pool,
  asaas: asaas ?? null,
  habilitada: config.expiracaoHabilitada,
  trava: criarTrava({ redis: conexaoProdutor, prefixo: config.filaPrefixo }),
  filas: filasPublicador,
  log,
  timeoutMs: config.asaasTimeoutMs
})
// Pedido com cupom preso em `criando` (CIT-100): remove no Asaas a assinatura com o valor da 1ª fatura e
// encerra o pedido; a posse (`criando_desde`) no banco dispensa trava no Redis.
const criacaoAbandonada = iniciarCriacaoAbandonada({
  pool,
  asaas: asaas ?? null,
  habilitada: config.cupomHabilitado,
  log,
  asaasTimeoutMs: config.asaasTimeoutMs
})

// Ordem: o publicador, os enfileiradores (webhook e e-mail), o laço das tarefas de domínio, a
// reconciliação de assinaturas, as varreduras da data e da efetivação do cancelamento, a da anonimização
// e as da expiração do pedido e da criação abandonada param de criar jobs; `workers.close()` espera o job ativo terminar
// e os alertas em curso serem enfileirados; depois filas, pool e conexões. Um segundo
// sinal durante o encerramento é ignorado (a unidade systemd mata o processo após
// `TimeoutStopSec`).
let encerrando = false
for (const sinal of ['SIGTERM', 'SIGINT']) {
  process.on(sinal, async () => {
    if (encerrando) return
    encerrando = true
    log.info({ sinal }, 'encerrando')
    let codigo = 0
    try {
      await publicador.close()
      await enfileiradorWebhook?.close()
      await enfileiradorEmail.close()
      await tarefasDominio.close()
      await lacoVerificacaoDns?.close()
      await varreduraInadimplencia?.close()
      await lacoCaixas?.close()
      await varreduraFaturas?.close()
      await reconciliacaoAssinaturas?.close()
      await datasCancelamento?.close()
      await efetivacaoCancelamentos?.close()
      await anonimizacaoExclusoes?.close()
      await expiracaoPedidos?.close()
      await criacaoAbandonada?.close()
      await workers.close()
      await filas.close()
      // Com o Redis fora, o `close()` das filas do produtor pode falhar: a conexão
      // é derrubada de qualquer jeito.
      await filasPublicador.close().catch((erro) => log.warn({ erro: erro?.name }, 'falha ao fechar filas do publicador'))
      transporteEmail.close()
      conexaoProdutor.disconnect()
      await pool.end()
      await conexao.quit()
    } catch (erro) {
      codigo = 1
      log.error({ erro: erro?.name }, 'falha ao encerrar')
    } finally {
      process.exit(codigo)
    }
  })
}
