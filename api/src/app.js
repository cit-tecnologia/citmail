import { randomBytes, randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import cors from '@fastify/cors'
import cookie from '@fastify/cookie'
import AjvCompiler from '@fastify/ajv-compiler'
import { criarPool } from './banco.js'
import { registrarErros } from './erros.js'
import rotasSaude from './saude/rotas.js'
import rotasExemplo from './exemplo/rotas.js'
import rotasPrecos from './precos/rotas.js'
import rotasPedidos from './pedidos/rotas.js'
import { criarClienteAsaas } from './asaas/cliente.js'
import rotasWebhookAsaas from './asaas/webhook-rotas.js'
import { caminhosMascarados, LogCitmail, serializadores } from './log.js'
import { criarConexaoProdutor } from './fila/conexao.js'
import { criarFilas } from './fila/filas.js'
import rotasPainel from './painel/rotas.js'
import rotasSenha from './painel/rotas-senha.js'
import { criarSessoes } from './painel/sessoes.js'
import { criarLimitador } from './limite/limitador.js'
import { criarTrava } from './painel/trava.js'
import rotasDisponibilidade from './dominios/rotas-disponibilidade.js'
import { criarFachadaTrocaSenha } from './skymail/index.js'
import { hmacCaixa } from './skymail/registro.js'
import { criarConsultaRdap } from './dominios/rdap.js'
import { criarCacheDisponibilidade } from './dominios/cache-disponibilidade.js'

// ADR 0003: toda rota que recebe corpo declara `schema.body`. Exceções, se
// houver, entram aqui como 'MÉTODO /caminho' com o motivo ao lado.
const metodosComCorpo = ['POST', 'PUT', 'PATCH']
const rotasSemSchemaDeCorpo = new Set([])

// Corpo JSON sem coerção de tipo ("2" não vira 2); querystring e params mantêm
// a coerção padrão do Fastify, porque chegam sempre como texto.
const fabricaAjv = AjvCompiler()
function construirValidador(externos, opcoesAjv) {
  const comCoercao = fabricaAjv(externos, opcoesAjv)
  const semCoercao = fabricaAjv(externos, {
    ...opcoesAjv,
    customOptions: { ...opcoesAjv.customOptions, coerceTypes: false }
  })
  return (rota) => (rota.httpPart === 'body' ? semCoercao : comCoercao)(rota)
}

// `asaas`: adaptador injetado (testes), com prioridade sobre o criado pela chave; usado
// pelos pedidos, pelo resumo (CIT-73) e pelas faturas (CIT-86) do painel.
// `pedidos`: opções do serviço de pedidos para os testes (`agora`, `versaoTabela`,
// `versaoTermos`, `versaoPrivacidade`, `prazoPedidoMs`, `prazoCriandoMs`, `esperasCobrancaMs`).
// `painel` (CIT-70, testes): `sessoes` (de `criarSessoes`, de quem a criou), `limitador`
// (CIT-78, de `criarLimitador`, de quem o criou), `agora`, `faturaTimeoutMs` (CIT-73,
// prazo comum das consultas ao Asaas do resumo e das faturas, CIT-86; padrão 5000),
// `hash` (`{ verificar, gerar }`) e `auditoria` (função no lugar de `registrarAuditoria`);
// da senha por link (CIT-71): `filas` (de quem as criou), `antesDeConsumir` e
// `auditoriaSenha` (`(cliente, dados)`, no lugar de `registrarAuditoria` na transação);
// dos dados cadastrais (CIT-87): `trava` (de `criarTrava`, de quem a criou), `dadosTimeoutMs`
// (prazo único das chamadas ao Asaas; padrão 8000) e `auditoriaTransacional` (`(executor,
// dados)`, no lugar de `registrarAuditoria` na transação); do cancelamento (CIT-88):
// `cancelamentoTimeoutMs` (prazo total das consultas ao Asaas; padrão 8000) e
// `gerarSufixoProtocolo` (no lugar do sufixo aleatório do protocolo); do DNS (CIT-74): `agora` (ms) e
// `resolvedor` (aceito e nunca usado: as rotas só enfileiram); da senha da caixa (CIT-82): `trocaSenhaPrazoMs` (prazo
// total da troca; padrão e teto 15000).
// `dominios` (CIT-90, testes): `limitador` (de `criarLimitador`, de quem o criou; com ele o
// app não cria conexão para os domínios), `rdap` (`{ consultar }`, no lugar de
// `criarConsultaRdap`) e `cache` (`{ ler, gravar }`, no lugar de `criarCacheDisponibilidade`).
export function construirApp(config, { pool, logStream, filas, asaas, pedidos, painel = {}, dominios = {} } = {}) {
  const origens = config?.corsOrigens
  if (!Array.isArray(origens) || origens.length === 0 || origens.some((o) => !o || o.includes('*'))) {
    throw new Error('CORS_ORIGENS inválida: informe a lista exata de origens permitidas')
  }

  const app = Fastify({
    logger: {
      level: config.logLevel ?? 'info',
      redact: { paths: caminhosMascarados, censor: '[mascarado]' },
      serializers: serializadores,
      ...(logStream ? { stream: logStream } : {})
    },
    logController: new LogCitmail(),
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    trustProxy: ['127.0.0.1', '::1'],
    bodyLimit: 65536,
    ajv: { customOptions: { allErrors: true, removeAdditional: false } },
    schemaController: { compilersFactory: { buildValidator: construirValidador } }
  })

  app.addHook('onRoute', (rota) => {
    for (const metodo of [rota.method].flat()) {
      if (metodosComCorpo.includes(metodo) && !rota.schema?.body && !rotasSemSchemaDeCorpo.has(`${metodo} ${rota.url}`)) {
        throw new Error(`Rota ${metodo} ${rota.url} sem schema.body (ADR 0003)`)
      }
    }
  })

  // O app só fecha o pool que ele mesmo criou; pool injetado é de quem o criou.
  const poolProprio = !pool
  const poolBanco = pool ?? criarPool(config.databaseUrl, app.log)
  app.decorate('banco', poolBanco)
  if (poolProprio) {
    app.addHook('onClose', async () => {
      await poolBanco.end()
    })
  }

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id)
  })

  // Cliente que desiste antes da resposta não passa por `request completed`.
  app.addHook('onRequestAbort', async (request) => {
    request.log.info({ req: request }, 'request aborted')
  })

  // O POST com JSON faz preflight; sem cache, o polling da página de status (CIT-69) o repetiria a cada consulta.
  const corsBase = { methods: ['GET', 'POST'], allowedHeaders: ['Content-Type'], maxAge: 600 }
  // ADR 0007/0008 (CIT-70): com credenciais só em `/api/painel/*` e só para `PAINEL_ORIGENS`.
  const corsPainel = { ...corsBase, origin: config.painelOrigens ?? [], credentials: true }
  const corsPublico = { ...corsBase, origin: origens, credentials: false }
  // Origem fora de `PAINEL_ORIGENS` no painel: sem CORS (nem `allow-credentials`).
  const semCors = { origin: false }
  app.register(cors, {
    delegator: (request, callback) => {
      if (!String(request.url).startsWith('/api/painel/')) return callback(null, corsPublico)
      callback(null, corsPainel.origin.includes(request.headers.origin) ? corsPainel : semCors)
    }
  })

  // Um adaptador só, para pedidos e painel. Sem adaptador nem chave (fora de produção), a
  // criação do pedido responde 503 e o resumo do painel sai com a fatura indisponível.
  const asaasTimeoutMs = config.asaasTimeoutMs ?? 10000
  const adaptador = asaas ?? (config.asaasApiKey
    ? criarClienteAsaas({ baseUrl: config.asaasBaseUrl, apiKey: config.asaasApiKey, timeoutMs: asaasTimeoutMs })
    : undefined)

  registrarErros(app)
  app.register(rotasSaude, { prefix: '/api' })
  // CIT-100: com `CUPOM_HABILITADO`, o orçamento usa o banco e o limitador e é registrado depois dele.
  const cupomHabilitado = config.cupomHabilitado === true
  if (!cupomHabilitado) app.register(rotasPrecos, { prefix: '/api' })
  // Conexão Redis da API e limitador de tentativas (CIT-78, ADR 0013; antes do painel desde a
  // CIT-90, por ser comum ao painel e à consulta de domínios, e antes dos pedidos desde a
  // CIT-233). A conexão só nasce com `REDIS_URL` e se alguém precisa dela sem injeção: o painel
  // sem `painel.sessoes`, os domínios sem limitador injetado (`dominios.limitador` ou
  // `painel.limitador`) ou os pedidos sem limitador (nem o compartilhado nem
  // `pedidos.limitador`, que fica fora da cadeia e só vale para os pedidos). O limitador
  // é um só para as três rotas. Sem `painelLimiteSegredo` (config montada à mão): aleatório
  // fora de produção e erro nela. Objetos injetados são de quem os criou (o app não os fecha);
  // quem cria a conexão registra o único `onClose` que a fecha, depois das filas próprias do
  // painel.
  const prefixo = config.filaPrefixo ?? 'citmail'
  const painelHabilitado = config.painelHabilitado ?? config.nodeEnv !== 'production'
  const dominiosHabilitado = config.dominiosHabilitado ?? config.nodeEnv !== 'production'
  const pedidosHabilitado = config.pedidosHabilitado ?? config.nodeEnv !== 'production'
  if (config.nodeEnv === 'production' && painelHabilitado) app.log.warn('painel liberado em produção pelo responsável')
  let limitador = painel.limitador ?? dominios.limitador
  const precisaConexao = (painelHabilitado && !painel.sessoes) || (dominiosHabilitado && !limitador) ||
    (pedidosHabilitado && !limitador && !pedidos?.limitador) || (cupomHabilitado && !limitador)
  if ((painelHabilitado || dominiosHabilitado || (pedidosHabilitado && !pedidos?.limitador) || cupomHabilitado) && !limitador &&
      !config.painelLimiteSegredo && config.nodeEnv === 'production') {
    throw new Error('PAINEL_LIMITE_SEGREDO não definida')
  }
  let redis
  let filasProprias = null
  if (precisaConexao && config.redisUrl) {
    redis = criarConexaoProdutor(config.redisUrl)
    // Só o código: a mensagem pode trazer host e porta.
    redis.on('error', (erro) => app.log.warn({ codigo: erro.code ?? 'desconhecido' }, 'erro na conexão Redis da API'))
    if (!limitador) {
      let segredo = config.painelLimiteSegredo
      if (!segredo || config.painelLimiteSegredoAleatorio) {
        segredo ??= randomBytes(32)
        if (config.nodeEnv !== 'test') app.log.warn('segredo do limitador aleatório')
      }
      limitador = criarLimitador({ redis, prefixo, segredo })
    }
    app.addHook('onClose', async () => {
      try {
        await filasProprias?.close()
      } finally {
        redis.disconnect()
      }
    })
  }

  if (cupomHabilitado) {
    if (config.nodeEnv !== 'production') app.log.warn('cupom de desconto ligado fora de produção (CUPOM_HABILITADO)')
    app.register(rotasPrecos, { prefix: '/api', cupomHabilitado, banco: poolBanco, limitador })
  }

  // ADR 0014: desligada, a rota nem é registrada (404). Sem `pedidosHabilitado` na
  // config (montada à mão), vale o padrão de `carregarConfig`: desligada só em produção.
  // Sem adaptador nem chave (fora de produção), a rota responde 503; a de status (ADR 0016),
  // registrada no mesmo plugin, só usa o banco e responde mesmo assim.
  // CIT-233: o limitador da criação é `pedidos.limitador` (injetado) ou o compartilhado.
  if (pedidosHabilitado) {
    // CIT-62: `TERMOS_MINUTA_ACEITA=true` liberou a produção com aceite provisório (só homologação).
    if (config.aceiteLiberado) app.log.warn('aceite liberado com termos em minuta ou política provisória')
    app.register(rotasPedidos, {
      prefix: '/api', asaas: adaptador, asaasTimeoutMs, cupomHabilitado, ...pedidos, limitador: pedidos?.limitador ?? limitador
    })
  }
  // ADR 0015 (CIT-64): mesmo padrão da rota de pedidos; desligada, não é registrada (404).
  // Sem token (só fora de produção; `carregarConfig` o exige lá), responde 503.
  if (config.webhookAsaasHabilitado ?? config.nodeEnv !== 'production') {
    app.register(rotasWebhookAsaas, { prefix: '/api', token: config.asaasWebhookToken })
  }
  // ADR 0008 (CIT-70): mesmo padrão; desligada, as rotas não são registradas (404). Sem
  // `REDIS_URL`, login e sessão respondem 503 e o logout, 204. Em produção, `carregarConfig`
  // só aceita a flag ligada com Redis, smtp e `PAINEL_PRODUCAO_LIBERADO=true` (CIT-405).
  // Senha por link (CIT-71): mesma flag; o "esqueci" enfileira na fila `jobs` pela mesma
  // conexão de produtor das sessões (falha rápida). Sem limitador, as rotas de login e de
  // senha respondem 503. `painel.sessoes` injetado exige `painel.limitador` e, desde a
  // CIT-87, `painel.trava` (o app só cria os dois junto das sessões).
  if (painelHabilitado) {
    if (painel.sessoes && !painel.limitador) {
      throw new Error('painel.limitador obrigatório com painel.sessoes injetado (CIT-78)')
    }
    if (painel.sessoes && !painel.trava) {
      throw new Error('painel.trava obrigatória com painel.sessoes injetado (CIT-87)')
    }
    app.register(cookie)
    let sessoes = painel.sessoes
    let filasPainel = painel.filas
    let trava = painel.trava
    if (!sessoes && redis) {
      sessoes = criarSessoes({ redis, prefixo, agora: painel.agora })
      // Trava dos dados cadastrais (CIT-87) e do cancelamento (CIT-88): mesma conexão, chaves
      // `<prefixo>:trava:<escopo>:*`.
      trava ??= criarTrava({ redis, prefixo })
      filasProprias = filasPainel ? null : criarFilas({
        conexao: redis,
        prefixo,
        tentativas: config.filaTentativas,
        backoffMs: config.filaBackoffMs,
        log: app.log
      })
      filasPainel ??= filasProprias
    }
    const origensPainel = config.painelOrigens ?? []
    // CIT-82 (ADR 0017, item 11): a rota recebe só a fachada com `trocarSenha` e a função do HMAC, nunca o adaptador nem
    // o segredo. Flag desligada: `undefined` e a rota responde 503.
    const skymail = criarFachadaTrocaSenha(config, { pool: poolBanco, prazoMs: painel.trocaSenhaPrazoMs })
    app.register(rotasPainel, {
      prefix: '/api',
      origens: origensPainel,
      sessoes,
      limitador,
      trava,
      hash: painel.hash,
      auditoria: painel.auditoria,
      asaas: adaptador,
      faturaTimeoutMs: painel.faturaTimeoutMs,
      auditoriaTransacional: painel.auditoriaTransacional,
      dadosTimeoutMs: painel.dadosTimeoutMs,
      cancelamentoTimeoutMs: painel.cancelamentoTimeoutMs,
      gerarSufixo: painel.gerarSufixoProtocolo,
      // CIT-74: rotas de DNS só com a flag; `painel.resolvedor` (testes) não é repassado: o HTTP nunca resolve DNS.
      dnsHabilitado: config.dnsVerificacaoHabilitado === true,
      // CIT-84: criação de caixa; a API só grava e enfileira (o worker cobra e cria).
      caixaCriarHabilitado: config.caixaCriarHabilitado === true,
      // CIT-85: exclusão de caixa, do mesmo modo.
      caixaExcluirHabilitado: config.caixaExcluirHabilitado === true,
      filas: filasPainel,
      agora: painel.agora,
      // #355: host da fatura por ambiente (`urlFaturaDoAmbiente`) nas faturas da conta suspensa.
      asaasBaseUrl: config.asaasBaseUrl,
      skymail,
      hmacDaCaixa: skymail && ((endereco) => hmacCaixa(endereco, config.skymailLogSegredo))
    })
    app.register(rotasSenha, {
      prefix: '/api',
      origens: origensPainel,
      sessoes,
      limitador,
      filas: filasPainel,
      hash: painel.hash,
      antesDeConsumir: painel.antesDeConsumir,
      auditoria: painel.auditoriaSenha
    })
  }
  // ADR 0009 (CIT-90): consulta de disponibilidade de domínio. Desligada, a rota não é
  // registrada (404). Sem limitador (sem `REDIS_URL`, só fora de produção; `carregarConfig`
  // a exige lá), responde 503 `consulta_indisponivel`. O cache usa a conexão do app.
  if (dominiosHabilitado) {
    app.register(rotasDisponibilidade, {
      prefix: '/api',
      limitador,
      rdap: dominios.rdap ?? criarConsultaRdap(),
      cache: dominios.cache ?? (redis ? criarCacheDisponibilidade({ redis, prefixo, log: app.log }) : undefined)
    })
  }
  // A guarda de produção vem antes de qualquer fila: lá a rota de exemplo não existe,
  // nem com `filas` injetado. Fora de produção, `filas` injetado é de quem o criou
  // (o app não fecha); sem ele e com `REDIS_URL`, o app cria e fecha as suas.
  if (config.nodeEnv !== 'production') {
    let filasExemplo = filas
    if (!filasExemplo && config.redisUrl) {
      const conexao = criarConexaoProdutor(config.redisUrl)
      filasExemplo = criarFilas({
        conexao,
        prefixo: config.filaPrefixo,
        tentativas: config.filaTentativas,
        backoffMs: config.filaBackoffMs,
        log: app.log
      })
      app.addHook('onClose', async () => {
        try {
          await filasExemplo.close()
        } finally {
          conexao.disconnect()
        }
      })
    }
    app.register(rotasExemplo, { prefix: '/api', filas: filasExemplo })
  }

  return app
}
