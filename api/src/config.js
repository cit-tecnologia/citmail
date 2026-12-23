// Lê e valida a configuração de cada processo (API, worker e CLI da fila) a partir
// das variáveis de ambiente. Cada processo exige só o que usa (CIT-56).
// As mensagens de erro citam o nome da variável, nunca o valor.

import { randomBytes } from 'node:crypto'
import { PRIVACIDADE_PROVISORIA, TERMOS_MINUTA } from './pedidos/aceite.js'

const AMBIENTES = ['production', 'development', 'test']

function origemExata(origem) {
  try {
    return new URL(origem).origin === origem
  } catch {
    return false
  }
}

// Ausente vira production (falha fechada): nada de rota de desenvolvimento por esquecimento.
function lerNodeEnv(env) {
  const nodeEnv = env.NODE_ENV || 'production'
  if (!AMBIENTES.includes(nodeEnv)) {
    throw new Error('NODE_ENV inválida: use production, development ou test')
  }
  return nodeEnv
}

// Inteiro positivo dentro da faixa; ausente ou vazio vira o padrão. A regex vem antes
// da conversão: `Number()` aceitaria '1e1', '0x10' e ' 5'.
function lerInteiro(env, nome, padrao, minimo, maximo) {
  const valor = env[nome]
  if (valor === undefined || valor === '') return padrao
  if (!/^\d+$/.test(valor)) {
    throw new Error(`${nome} inválida: use um inteiro entre ${minimo} e ${maximo}`)
  }
  const numero = Number(valor)
  if (numero < minimo || numero > maximo) {
    throw new Error(`${nome} inválida: use um inteiro entre ${minimo} e ${maximo}`)
  }
  return numero
}

// Parâmetros da fila (ADR 0005). O prefixo separa ambientes no mesmo Redis (ADR 0006)
// e não aceita `:`, que o BullMQ usa como separador das chaves.
function lerFila(env) {
  const filaPrefixo = env.FILA_PREFIXO || 'citmail'
  if (!/^[a-z0-9-]+$/.test(filaPrefixo)) {
    throw new Error('FILA_PREFIXO inválida: use só letras minúsculas, dígitos e hífen')
  }
  return {
    redisUrl: (env.REDIS_URL ?? '').trim() || undefined,
    filaPrefixo,
    filaTentativas: lerInteiro(env, 'FILA_TENTATIVAS', 8, 1, 20),
    filaBackoffMs: lerInteiro(env, 'FILA_BACKOFF_MS', 60000, 1, 3600000)
  }
}

function lerBooleano(env, nome, padrao) {
  const valor = env[nome]
  if (valor === undefined || valor === '') return padrao
  if (valor === 'true') return true
  if (valor === 'false') return false
  throw new Error(`${nome} inválida: use true ou false`)
}

// Pedido no Asaas (ADR 0014; CIT-61). A rota nasce desligada em produção até o aceite
// (#62) e o limite de taxa (E6-H4). Ligada em produção, chave e URL são obrigatórias, e
// a URL só pode ser `https://` num dos hosts do Asaas; fora dela, chave sem URL é erro
// (sem URL padrão que aponte para produção).
// Termos em minuta ou Política com rótulo provisório (CIT-62): ligada em produção, a API
// não sobe, salvo com a liberação explícita `TERMOS_MINUTA_ACEITA=true`, só para a
// homologação e o teste fechado em staging (a partida loga `warn`, app.js). Com o site público em
// `CORS_ORIGENS`, a liberação impede a partida sempre, mesmo sem uso (CIT-488).
// `TERMOS_MINUTA_ACEITA` é validada sempre, mesmo sem uso.
const HOSTS_PUBLICOS = ['citmail.com.br', 'www.citmail.com.br']
// Só o host, sem o ponto final: esquema, porta ou `citmail.com.br.` não contornam a trava.
const ehSitePublico = (origem) => HOSTS_PUBLICOS.includes(new URL(origem).hostname.replace(/\.$/, ''))
const HOSTS_ASAAS = ['api.asaas.com', 'api-sandbox.asaas.com']

// Chave, URL e timeout do Asaas, com a mesma validação na API (pedidos) e no worker
// (webhook, CIT-64). `obrigatorio`: em produção, chave e URL não podem faltar.
function lerCredenciaisAsaas(env, producao, obrigatorio) {
  const asaasApiKey = (env.ASAAS_API_KEY ?? '').trim() || undefined
  const asaasBaseUrl = (env.ASAAS_BASE_URL ?? '').trim() || undefined
  const asaasTimeoutMs = lerInteiro(env, 'ASAAS_TIMEOUT_MS', 10000, 1000, 30000)

  if (obrigatorio && producao) {
    if (!asaasApiKey) throw new Error('ASAAS_API_KEY não definida')
    if (!asaasBaseUrl) throw new Error('ASAAS_BASE_URL não definida')
  }
  if (asaasApiKey && !asaasBaseUrl) {
    throw new Error('ASAAS_BASE_URL não definida: obrigatória com ASAAS_API_KEY')
  }
  if (asaasBaseUrl) {
    let url
    try {
      url = new URL(asaasBaseUrl)
    } catch {
      throw new Error('ASAAS_BASE_URL inválida: informe uma URL')
    }
    if (producao ? url.protocol !== 'https:' : !['https:', 'http:'].includes(url.protocol)) {
      throw new Error(producao ? 'ASAAS_BASE_URL inválida: use https://' : 'ASAAS_BASE_URL inválida: use http:// ou https://')
    }
    // `url.host` inclui a porta: porta explícita ou credencial na URL também são recusadas.
    if (producao && (!HOSTS_ASAAS.includes(url.host) || url.username || url.password)) {
      throw new Error(`ASAAS_BASE_URL inválida: em produção, use o host ${HOSTS_ASAAS.join(' ou ')}`)
    }
  }
  return { asaasApiKey, asaasBaseUrl, asaasTimeoutMs }
}

// Pedidos (ADR 0014). `pedidosHabilitado` também decide, em `carregarConfig`, a exigência de
// `REDIS_URL` e `PAINEL_LIMITE_SEGREDO` em produção (limitador da criação, CIT-233).
function lerAsaas(env, nodeEnv, corsOrigens, termosMinuta, privacidadeProvisoria) {
  const producao = nodeEnv === 'production'
  const pedidosHabilitado = lerBooleano(env, 'PEDIDOS_HABILITADO', !producao)
  const termosMinutaAceita = lerBooleano(env, 'TERMOS_MINUTA_ACEITA', false)
  if (termosMinutaAceita && corsOrigens.some(ehSitePublico)) {
    throw new Error(
      `TERMOS_MINUTA_ACEITA=true recusada com ${HOSTS_PUBLICOS.join(' ou ')} em CORS_ORIGENS: ` +
      'a liberação só vale em homologação e no teste fechado (CIT-488)'
    )
  }
  const { asaasApiKey, asaasBaseUrl, asaasTimeoutMs } = lerCredenciaisAsaas(env, producao, pedidosHabilitado)

  const aceiteProvisorio = pedidosHabilitado && producao && (termosMinuta === true || privacidadeProvisoria === true)
  if (aceiteProvisorio && !termosMinutaAceita) {
    throw new Error(
      'PEDIDOS_HABILITADO recusada em produção: termos de uso em minuta ou política de privacidade provisória; ' +
      'TERMOS_MINUTA_ACEITA=true só em homologação e no teste fechado (CIT-62, CIT-488)'
    )
  }
  // Liberação em uso: a partida loga `warn` (app.js).
  const aceiteLiberado = aceiteProvisorio && termosMinutaAceita
  return { pedidosHabilitado, asaasApiKey, asaasBaseUrl, asaasTimeoutMs, aceiteLiberado }
}

// Webhook do Asaas na API (ADR 0015; CIT-64). A rota nasce desligada em produção e
// ligada fora dela. Ligada em produção, `ASAAS_WEBHOOK_TOKEN` é obrigatório, com ao
// menos 32 caracteres; fora dela, sem token, a rota responde 503. Só a API recebe o token.
const TOKEN_WEBHOOK_MIN = 32

function lerWebhook(env, nodeEnv) {
  const producao = nodeEnv === 'production'
  const webhookAsaasHabilitado = lerBooleano(env, 'WEBHOOK_ASAAS_HABILITADO', !producao)
  const asaasWebhookToken = (env.ASAAS_WEBHOOK_TOKEN ?? '').trim() || undefined
  if (webhookAsaasHabilitado && producao) {
    if (!asaasWebhookToken) throw new Error('ASAAS_WEBHOOK_TOKEN não definida')
    if (asaasWebhookToken.length < TOKEN_WEBHOOK_MIN) {
      throw new Error(`ASAAS_WEBHOOK_TOKEN inválida: use ao menos ${TOKEN_WEBHOOK_MIN} caracteres`)
    }
  }
  return { webhookAsaasHabilitado, asaasWebhookToken }
}

// E-mail transacional no worker (ADR 0010; CIT-65). `EMAIL_TRANSPORTE` nasce `desligado`
// em todos os ambientes até haver credencial (#57): o job grava `nao_enviado` (em produção,
// a partida do worker loga `warn`). `smtp` exige host, usuário e senha; exige TLS
// (`requireTLS`) sempre que o host não for de loopback, e em produção recusa host de loopback. Remetente e Reply-To não aceitam
// caractere de controle (CR/LF quebrariam o cabeçalho).
const TRANSPORTES_EMAIL = ['desligado', 'smtp']
const REMETENTE_PADRAO = 'CITMail <naoresponda@citmail.com.br>'
// eslint-disable-next-line no-control-regex -- recusar caractere de controle é o objetivo
const CONTROLE = /[\u0000-\u001f\u007f]/

// Loopback ou endereço não especificado, nas formas que o resolvedor aceita: `localhost`
// (e `*.localhost`), IPv4 127/8 abreviado (`127.1`) ou não, `0`/`0.0.0.0`, IPv6 `::1` e
// `::` por extenso ou não e o IPv4 mapeado (`::ffff:127.0.0.1`). O `URL` normaliza as formas.
function hostLoopback(host) {
  let normalizado
  try {
    normalizado = new URL(`http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}`).hostname.toLowerCase()
  } catch {
    return false
  }
  if (normalizado === 'localhost' || normalizado.endsWith('.localhost')) return true
  if (/^127\.\d+\.\d+\.\d+$/.test(normalizado) || normalizado === '0.0.0.0') return true
  if (normalizado === '[::1]' || normalizado === '[::]') return true
  // IPv4 mapeado em IPv6: o `URL` o escreve em hexadecimal (`[::ffff:7f00:1]`).
  const mapeado = /^\[::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}\]$/.exec(normalizado)
  if (mapeado) return mapeado[1].padStart(4, '0').startsWith('7f') || /^0{1,4}$/.test(mapeado[1])
  return false
}

function lerEnderecoEmail(env, nome, padrao) {
  const valor = (env[nome] ?? '').trim()
  if (!valor) return padrao
  if (CONTROLE.test(valor)) throw new Error(`${nome} inválida: sem quebra de linha nem caractere de controle`)
  if (!valor.includes('@')) throw new Error(`${nome} inválida: informe um endereço de e-mail`)
  return valor
}

function lerEmail(env, nodeEnv) {
  const producao = nodeEnv === 'production'
  const emailTransporte = (env.EMAIL_TRANSPORTE ?? '').trim() || 'desligado'
  if (!TRANSPORTES_EMAIL.includes(emailTransporte)) {
    throw new Error(`EMAIL_TRANSPORTE inválida: use ${TRANSPORTES_EMAIL.join(' ou ')}`)
  }
  const email = {
    emailTransporte,
    emailRemetente: lerEnderecoEmail(env, 'EMAIL_REMETENTE', REMETENTE_PADRAO),
    emailResponderPara: lerEnderecoEmail(env, 'EMAIL_RESPONDER_PARA', undefined),
    emailParadoHoras: lerInteiro(env, 'EMAIL_PARADO_HORAS', 6, 1, 72)
  }
  if (emailTransporte !== 'smtp') return email

  const smtpHost = (env.SMTP_HOST ?? '').trim()
  if (!smtpHost) throw new Error('SMTP_HOST não definida')
  const smtpUsuario = (env.SMTP_USUARIO ?? '').trim()
  if (!smtpUsuario) throw new Error('SMTP_USUARIO não definida')
  const smtpSenha = env.SMTP_SENHA ?? ''
  if (!smtpSenha) throw new Error('SMTP_SENHA não definida')
  if (producao && hostLoopback(smtpHost)) {
    throw new Error('SMTP_HOST inválida: em produção, use um host fora do loopback')
  }
  return {
    ...email,
    smtpHost,
    smtpPorta: lerInteiro(env, 'SMTP_PORTA', 587, 1, 65535),
    smtpUsuario,
    smtpSenha,
    smtpTimeoutMs: lerInteiro(env, 'SMTP_TIMEOUT_MS', 10000, 1000, 60000),
    // TLS exigido em todo host fora do loopback (a senha nunca sai em claro pela rede).
    smtpRequireTls: !hostLoopback(smtpHost)
  }
}

// Lista de origens exatas separadas por vírgula (CORS_ORIGENS e PAINEL_ORIGENS); vazia é permitido aqui.
function lerOrigens(env, nome) {
  const origens = (env[nome] ?? '')
    .split(',')
    .map((origem) => origem.trim())
    .filter(Boolean)
  if (origens.some((origem) => origem.includes('*'))) {
    throw new Error(`${nome} não aceita curinga (*): informe as origens exatas`)
  }
  if (!origens.every(origemExata)) {
    throw new Error(`${nome} inválida: cada item deve ser uma origem exata (esquema://host[:porta], sem caminho nem barra final)`)
  }
  return origens
}

// Login do painel (ADR 0008; CIT-70). Desligado em produção e ligado fora dela. Ligado em
// produção (CIT-405), exige `REDIS_URL`, `EMAIL_TRANSPORTE=smtp` e `PAINEL_PRODUCAO_LIBERADO=true`
// (o portão humano: o responsável só a liga depois de conferir Redis, papel de banco e SMTP pelo
// roteiro de `docs/producao-painel.md`); faltando algo, lança uma mensagem com todos os itens
// que faltam, só com nomes de variáveis. O limitador de tentativas já existe (CIT-78, ADR 0013).
// Fora de produção, sem `REDIS_URL`, as rotas respondem 503. `PAINEL_ORIGENS` (origens com
// cookie e as únicas aceitas no `Origin` do login e do logout) é subconjunto de `CORS_ORIGENS`.
// A mesma regra vale para o worker (CIT-71), com a mesma mensagem: a API só confere o valor de
// `EMAIL_TRANSPORTE` (quem envia é o worker); o worker passa o transporte já validado por `lerEmail`.
function lerPainelHabilitado(env, nodeEnv, { redisUrl, emailTransporte }) {
  const producao = nodeEnv === 'production'
  const painelHabilitado = lerBooleano(env, 'PAINEL_HABILITADO', !producao)
  const producaoLiberada = lerBooleano(env, 'PAINEL_PRODUCAO_LIBERADO', false)
  if (painelHabilitado && producao) {
    const faltam = []
    if (!redisUrl) faltam.push('REDIS_URL')
    if (emailTransporte !== 'smtp') faltam.push('EMAIL_TRANSPORTE=smtp')
    if (!producaoLiberada) faltam.push('PAINEL_PRODUCAO_LIBERADO=true')
    if (faltam.length > 0) {
      throw new Error(`PAINEL_HABILITADO recusada em produção: falta ${faltam.join(', ')}`)
    }
  }
  return painelHabilitado
}

const PAINEL_URL_BASE_DEV = 'http://127.0.0.1:4200/citmail/'

/**
 * URL da pasta das páginas do painel, base do link de senha (CIT-72; só o worker lê).
 * Absoluta, com o caminho terminado em `/`, sem query, fragmento nem credenciais; `https:`
 * fora de `development` e `test` (lá também `http:`). Ausente: o padrão do Vite em
 * `development` e `test`; fora deles, obrigatória (só o worker com o painel ligado a lê;
 * em produção, o painel ligado exige as condições de `lerPainelHabilitado`, CIT-405).
 */
export function lerPainelUrlBase(env, nodeEnv) {
  const desenvolvimento = nodeEnv === 'development' || nodeEnv === 'test'
  const valor = (env.PAINEL_URL_BASE ?? '').trim()
  if (!valor) {
    if (desenvolvimento) return PAINEL_URL_BASE_DEV
    throw new Error('PAINEL_URL_BASE não definida')
  }
  const invalida = new Error(
    'PAINEL_URL_BASE inválida: use URL absoluta com / no fim, sem query, fragmento nem credenciais ' +
    '(https fora de development e test)'
  )
  let url
  try {
    url = new URL(valor)
  } catch {
    throw invalida
  }
  const protocolos = desenvolvimento ? ['https:', 'http:'] : ['https:']
  if (!protocolos.includes(url.protocol) || url.username || url.password || !url.pathname.endsWith('/') ||
      valor.includes('?') || valor.includes('#')) {
    throw invalida
  }
  return url.href
}

const WEBMAIL_URL_DEV = 'https://webmail.exemplo.invalid/'

/**
 * URL fixa do webmail da marca branca, do e-mail de conta ativada (CIT-227; só o worker lê, e só com
 * `CITMAIL_SERVICO_EMAIL_HABILITADO`). Mesmo formato de `lerPainelUrlBase`, mas só `https:`. Ausente: padrão
 * `.invalid` em `development` e `test`; fora deles, obrigatória.
 */
export function lerWebmailUrl(env, nodeEnv) {
  const valor = (env.CITMAIL_WEBMAIL_URL ?? '').trim()
  if (!valor) {
    if (nodeEnv === 'development' || nodeEnv === 'test') return WEBMAIL_URL_DEV
    throw new Error('CITMAIL_WEBMAIL_URL não definida')
  }
  const invalida = new Error(
    'CITMAIL_WEBMAIL_URL inválida: use URL https absoluta com / no fim, sem query, fragmento nem credenciais (fora de development e test, ' +
    'sem loopback nem .invalid)'
  )
  let url
  try {
    url = new URL(valor)
  } catch {
    throw invalida
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.pathname.endsWith('/') ||
      valor.includes('?') || valor.includes('#')) {
    throw invalida
  }
  // Fora de development e test o e-mail iria a clientes: sem loopback nem `.invalid` (o padrão de dev).
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!(nodeEnv === 'development' || nodeEnv === 'test') &&
      (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.invalid') || host === '::1' ||
       host === '0.0.0.0' || /^127\./.test(host))) {
    throw invalida
  }
  return url.href
}

// Adaptador da Skymail (CIT-67; worker e, desde a CIT-82, a API com o painel ligado). Só com `CITMAIL_SERVICO_EMAIL_HABILITADO` lê e valida as
// variáveis, todas obrigatórias. Em produção a base é sempre `https://api.skymail.net.br/v1`: a API só atende sob `/v1`
// (sem ele, 404 em toda rota; CIT-493), e a variável aceita a origem com ou sem o `/v1`.
const HOST_SKYMAIL = 'api.skymail.net.br'
const CAMINHO_SKYMAIL = '/v1'

function lerSkymail(env, producao) {
  const obrigatoria = (nome) => {
    const valor = (env[nome] ?? '').trim()
    if (!valor) throw new Error(`${nome} não definida`)
    return valor
  }
  let skymailBaseUrl = obrigatoria('CITMAIL_SERVICO_EMAIL_BASE_URL')
  let url
  try {
    url = new URL(skymailBaseUrl)
  } catch {
    throw new Error('CITMAIL_SERVICO_EMAIL_BASE_URL inválida: informe uma URL')
  }
  if (producao) {
    if (url.protocol !== 'https:' || url.host !== HOST_SKYMAIL || url.username || url.password
      || !['', '/', CAMINHO_SKYMAIL, `${CAMINHO_SKYMAIL}/`].includes(url.pathname) || url.search || url.hash) {
      throw new Error(`CITMAIL_SERVICO_EMAIL_BASE_URL inválida: em produção, use https://${HOST_SKYMAIL}${CAMINHO_SKYMAIL}`)
    }
    // `url.search`/`url.hash` ficam vazios com `?` ou `#` sozinho no fim: a origem descarta os dois.
    skymailBaseUrl = `${url.origin}${CAMINHO_SKYMAIL}`
  } else if (url.protocol !== 'https:' && !(url.protocol === 'http:' && hostLoopback(url.hostname))) {
    // A credencial da revenda nunca sai em claro pela rede, nem fora de produção (CIT-82).
    throw new Error('CITMAIL_SERVICO_EMAIL_BASE_URL inválida: use https:// (http:// só no loopback)')
  }
  const skymailUsuario = obrigatoria('CITMAIL_ADMIN_USERNAME')
  const skymailSenha = obrigatoria('CITMAIL_ADMIN_PASSWORD')
  const chave = obrigatoria('CITMAIL_PRIVATE_KEY')
  // `Buffer.from` não lança com base64 inválido: o regex e a checagem de vazio fazem isso.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(chave) || Buffer.from(chave, 'base64').length === 0) {
    throw new Error('CITMAIL_PRIVATE_KEY inválida: use base64')
  }
  const skymailTimeoutMs = lerInteiro(env, 'CITMAIL_SERVICO_EMAIL_TIMEOUT_MS', 10000, 1000, 30000)
  const skymailIntervaloMs = lerInteiro(env, 'CITMAIL_SERVICO_EMAIL_INTERVALO_MS', 1100, 1100, 10000)
  const segredoTexto = obrigatoria('CITMAIL_SERVICO_EMAIL_LOG_SEGREDO')
  const skymailLogSegredo = /^[A-Za-z0-9_-]+$/.test(segredoTexto) ? Buffer.from(segredoTexto, 'base64url') : null
  if (!skymailLogSegredo || skymailLogSegredo.length < 32) {
    throw new Error('CITMAIL_SERVICO_EMAIL_LOG_SEGREDO inválida: use ao menos 32 bytes em base64url')
  }
  // Provisionamento (CIT-68): `clientId` da revenda e o `accounttype` (id do produto) de cada cota,
  // inteiros positivos (a mesma faixa aceita por `exigirId` do adaptador).
  const idObrigatorio = (nome) => {
    obrigatoria(nome)
    return lerInteiro(env, nome, undefined, 1, Number.MAX_SAFE_INTEGER)
  }
  return {
    skymailBaseUrl, skymailUsuario, skymailSenha, skymailChavePrivada: chave, skymailTimeoutMs,
    skymailIntervaloMs, skymailLogSegredo,
    skymailClientId: idObrigatorio('CITMAIL_SERVICO_EMAIL_CLIENT_ID'),
    skymailAccounttypes: Object.freeze({
      '5gb': idObrigatorio('CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB'),
      '25gb': idObrigatorio('CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_25GB'),
      '50gb': idObrigatorio('CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_50GB')
    })
  }
}

// Atraso mínimo antes de recriar um recurso após erro com efeito incerto num POST (ADR 0017, requisitos
// da #68): com a Skymail ligada, o backoff da fila não pode ser menor, para a próxima tentativa já cair
// depois dele.
export const ATRASO_INCERTO_MS = 30000

/**
 * Segredo do HMAC das chaves do limitador de tentativas (CIT-78, ADR 0008; só a API lê, e
 * só com `PAINEL_HABILITADO` ou, desde a CIT-90 e a CIT-233, `DOMINIOS_HABILITADO` ou
 * `PEDIDOS_HABILITADO`). base64url que decodifica para ao menos 32 bytes. Obrigatória
 * em produção (com o painel, só sobe após a liberação explícita, CIT-405). Fora dela, ausente: 32 bytes
 * aleatórios por partida, com `painelLimiteSegredoAleatorio` (o app loga `warn` fora de `test`).
 */
export function lerPainelLimiteSegredo(env, nodeEnv) {
  const valor = (env.PAINEL_LIMITE_SEGREDO ?? '').trim()
  if (!valor) {
    if (nodeEnv === 'production') throw new Error('PAINEL_LIMITE_SEGREDO não definida')
    return { painelLimiteSegredo: randomBytes(32), painelLimiteSegredoAleatorio: true }
  }
  const segredo = /^[A-Za-z0-9_-]+$/.test(valor) ? Buffer.from(valor, 'base64url') : null
  if (!segredo || segredo.length < 32) {
    throw new Error('PAINEL_LIMITE_SEGREDO inválida: use ao menos 32 bytes em base64url')
  }
  return { painelLimiteSegredo: segredo, painelLimiteSegredoAleatorio: false }
}

// Consulta de disponibilidade de domínio (CIT-90, ADR 0009): ligada por padrão fora de
// produção, sem recusa lá. Ligada em produção, exige `REDIS_URL` (limitador e cache).
function lerDominios(env, nodeEnv, redisUrl) {
  const dominiosHabilitado = lerBooleano(env, 'DOMINIOS_HABILITADO', nodeEnv !== 'production')
  if (dominiosHabilitado && nodeEnv === 'production' && !redisUrl) {
    throw new Error('REDIS_URL não definida')
  }
  return { dominiosHabilitado }
}

// `precisaSegredo`: domínios (CIT-90), pedidos (CIT-233) ou cupom (CIT-100) ligados também usam o limitador.
function lerPainel(env, nodeEnv, corsOrigens, precisaSegredo, redisUrl) {
  const painelHabilitado = lerPainelHabilitado(env, nodeEnv, {
    redisUrl,
    emailTransporte: (env.EMAIL_TRANSPORTE ?? '').trim()
  })
  const painelOrigens = lerOrigens(env, 'PAINEL_ORIGENS')
  // CIT-405: em produção, o painel ligado precisa de origem própria e só https (cookie `__Host-`).
  if (painelHabilitado && nodeEnv === 'production' &&
      (painelOrigens.length === 0 || !painelOrigens.every((origem) => origem.startsWith('https://')))) {
    throw new Error('PAINEL_ORIGENS inválida: em produção com o painel ligado, informe ao menos uma origem e só https://')
  }
  if (!painelOrigens.every((origem) => corsOrigens.includes(origem))) {
    throw new Error('PAINEL_ORIGENS inválida: cada origem deve estar também em CORS_ORIGENS')
  }
  return {
    painelHabilitado,
    painelOrigens,
    ...(painelHabilitado || precisaSegredo ? lerPainelLimiteSegredo(env, nodeEnv) : {})
  }
}

// Cupom de desconto na 1ª fatura (CIT-100): desligado por padrão em todo ambiente. Em produção,
// ligado exige `CUPOM_P13_CONFIRMADA=true` (premissa P13 do Asaas, `updatePendingPayments: false`
// no PUT da assinatura, confirmada no sandbox pelo roteiro do responsável). Lido pela API
// (orçamento e pedido) e pelo worker (varredura `criacao-abandonada`). Ligado fora de produção, a
// partida da API loga `warn` (app.js). `CUPOM_P13_CONFIRMADA` é validada sempre, mesmo sem uso.
function lerCupom(env, nodeEnv) {
  const cupomHabilitado = lerBooleano(env, 'CUPOM_HABILITADO', false)
  const p13Confirmada = lerBooleano(env, 'CUPOM_P13_CONFIRMADA', false)
  if (cupomHabilitado && nodeEnv === 'production' && !p13Confirmada) {
    throw new Error('CUPOM_HABILITADO recusada em produção: premissa P13 não confirmada no sandbox (CIT-100)')
  }
  return { cupomHabilitado }
}

// Configuração da API. `REDIS_URL` é opcional: sem ela não há fila, rota de exemplo de job
// nem sessão do painel (503). Em produção, a API só usa o Redis com `DOMINIOS_HABILITADO`
// (CIT-90) ou `PEDIDOS_HABILITADO` (CIT-233, limitador da criação de pedido); com qualquer
// das duas, ela e `PAINEL_LIMITE_SEGREDO` são obrigatórias: o painel (CIT-70) em
// produção exige também smtp e liberação (CIT-405); o webhook do Asaas (CIT-64) só grava no banco, e quem enfileira é o worker. Não lê Telegram. `termosMinuta` e
// `privacidadeProvisoria` são injetáveis para os testes (padrão: as constantes de
// pedidos/aceite.js).
export function carregarConfig(
  env = process.env,
  { termosMinuta = TERMOS_MINUTA, privacidadeProvisoria = PRIVACIDADE_PROVISORIA } = {}
) {
  const databaseUrl = (env.DATABASE_URL ?? '').trim()
  if (!databaseUrl) {
    throw new Error('DATABASE_URL não definida')
  }

  const corsOrigens = lerOrigens(env, 'CORS_ORIGENS')
  if (corsOrigens.length === 0) {
    throw new Error('CORS_ORIGENS vazia: informe a lista exata de origens permitidas')
  }

  const nodeEnv = lerNodeEnv(env)

  const porta = Number(env.PORT || 3000)
  if (!Number.isInteger(porta) || porta < 0 || porta > 65535) {
    throw new Error('PORT inválida')
  }

  const fila = lerFila(env)
  const dominios = lerDominios(env, nodeEnv, fila.redisUrl)
  const asaas = lerAsaas(env, nodeEnv, corsOrigens, termosMinuta, privacidadeProvisoria)
  const cupom = lerCupom(env, nodeEnv)
  const painel = lerPainel(env, nodeEnv, corsOrigens, dominios.dominiosHabilitado || asaas.pedidosHabilitado || cupom.cupomHabilitado, fila.redisUrl)
  // CIT-82 (ADR 0017, item 11): troca da senha da caixa. Mesma flag e variáveis do worker, lidas só com o painel ligado
  // (menor privilégio: sem ele, a API não guarda a credencial da revenda).
  const skymailHabilitado = painel.painelHabilitado && lerBooleano(env, 'CITMAIL_SERVICO_EMAIL_HABILITADO', false)
  // Criação (CIT-84) e exclusão de caixa (CIT-85) pelo painel, uma flag para cada. A API só grava a operação; quem mexe na
  // cobrança e na caixa é o worker.
  const lerFlagDeCaixa = (nome) => {
    if (!lerBooleano(env, nome, false)) return false
    if (!painel.painelHabilitado) throw new Error(`${nome} inválida: exige PAINEL_HABILITADO=true`)
    if (!skymailHabilitado) throw new Error(`${nome} inválida: exige CITMAIL_SERVICO_EMAIL_HABILITADO=true`)
    if (!asaas.asaasApiKey) throw new Error(`${nome} inválida: exige ASAAS_API_KEY`)
    return true
  }
  const caixaCriarHabilitado = lerFlagDeCaixa('CITMAIL_CAIXA_CRIAR_HABILITADO')
  const caixaExcluirHabilitado = lerFlagDeCaixa('CITMAIL_CAIXA_EXCLUIR_HABILITADO')
  // CIT-85: criar e excluir em sequência usa caixa sem pagar (ADR 0014); em produção, as duas juntas exigem a regra de
  // cobrança decidida pelo responsável. Validada sempre, mesmo sem uso.
  const caixaCobrancaConfirmada = lerBooleano(env, 'CITMAIL_CAIXA_COBRANCA_CONFIRMADA', false)
  if (caixaCriarHabilitado && caixaExcluirHabilitado && nodeEnv === 'production' && !caixaCobrancaConfirmada) {
    throw new Error('CITMAIL_CAIXA_CRIAR_HABILITADO e CITMAIL_CAIXA_EXCLUIR_HABILITADO juntas recusadas em produção: regra de cobrança não confirmada, falta CITMAIL_CAIXA_COBRANCA_CONFIRMADA=true (CIT-85)')
  }
  // CIT-233: a criação de pedido usa o limitador (Redis e segredo), como os domínios.
  if (asaas.pedidosHabilitado && nodeEnv === 'production' && !fila.redisUrl) {
    throw new Error('REDIS_URL não definida')
  }

  return {
    databaseUrl,
    host: env.HOST || '127.0.0.1',
    port: porta,
    corsOrigens,
    logLevel: env.LOG_LEVEL || 'info',
    nodeEnv,
    ...fila,
    ...asaas,
    ...lerWebhook(env, nodeEnv),
    ...cupom,
    ...dominios,
    ...painel,
    skymailHabilitado,
    caixaCriarHabilitado,
    caixaExcluirHabilitado,
    ...(skymailHabilitado ? lerSkymail(env, nodeEnv === 'production') : {}),
    // Rotas de DNS do painel (CIT-74): só com `PAINEL_HABILITADO` também; desligada por padrão.
    dnsVerificacaoHabilitado: lerBooleano(env, 'CITMAIL_DNS_VERIFICACAO_HABILITADO', false)
  }
}

// Configuração da CLI de reprocessamento: só Redis e fila (sem banco nem CORS).
export function carregarConfigFila(env = process.env) {
  const nodeEnv = lerNodeEnv(env)
  const fila = lerFila(env)
  if (!fila.redisUrl) {
    throw new Error('REDIS_URL não definida')
  }
  return { nodeEnv, logLevel: env.LOG_LEVEL || 'info', ...fila }
}

// Configuração da CLI de tarefas de domínio (CIT-77, `npm run dominio`): só o banco (sem
// CORS, Redis nem Telegram). Mesmo `DATABASE_URL` da aplicação.
export function carregarConfigBanco(env = process.env) {
  const nodeEnv = lerNodeEnv(env)
  const databaseUrl = (env.DATABASE_URL ?? '').trim()
  if (!databaseUrl) {
    throw new Error('DATABASE_URL não definida')
  }
  return { nodeEnv, logLevel: env.LOG_LEVEL || 'info', databaseUrl }
}

// Suspensão e reativação por inadimplência (CIT-79): flag própria, desligada por padrão. Desligada, nenhuma
// outra variável da 79 é lida. Ligada, exige a Skymail (CIT-68: `FILA_BACKOFF_MS` ≥ 30 s vem com ela), o
// webhook do Asaas (que produz `cobranca_vencida` e `cobranca_paga`) e `ASAAS_API_KEY` (releitura da cobrança).
function lerInadimplencia(env, { skymailHabilitado, webhookAsaasHabilitado, asaasApiKey }) {
  const inadimplenciaHabilitado = lerBooleano(env, 'CITMAIL_INADIMPLENCIA_HABILITADO', false)
  if (!inadimplenciaHabilitado) return { inadimplenciaHabilitado }
  if (!skymailHabilitado) {
    throw new Error('CITMAIL_INADIMPLENCIA_HABILITADO inválida: exige CITMAIL_SERVICO_EMAIL_HABILITADO=true')
  }
  if (!webhookAsaasHabilitado) {
    throw new Error('CITMAIL_INADIMPLENCIA_HABILITADO inválida: exige WEBHOOK_ASAAS_HABILITADO=true')
  }
  if (!asaasApiKey) throw new Error('CITMAIL_INADIMPLENCIA_HABILITADO inválida: exige ASAAS_API_KEY')
  return {
    inadimplenciaHabilitado,
    inadimplenciaToleranciaDias: lerInteiro(env, 'CITMAIL_INADIMPLENCIA_TOLERANCIA_DIAS', 10, 1, 60),
    inadimplenciaIntervaloMs: lerInteiro(env, 'INADIMPLENCIA_INTERVALO_MS', 3600000, 60000, 86400000)
  }
}

// Aviso de fatura nova por e-mail (CIT-102): flag própria, desligada por padrão em todos os ambientes. Ligada, exige
// `ASAAS_API_KEY` (a varredura lê `listarFaturas`) e, fora de development e test, `EMAIL_TRANSPORTE=smtp` (com o
// transporte desligado o aviso viraria `nao_enviado` sem sinal). Não exige o webhook nem a Skymail: o enfileirador e
// o handler do e-mail transacional rodam sempre no worker e a varredura só usa `listarFaturas` e `buscarPagamento`.
function lerAvisoFatura(env, { asaasApiKey, nodeEnv }) {
  const avisoFaturaHabilitado = lerBooleano(env, 'CITMAIL_AVISO_FATURA_HABILITADO', false)
  if (!avisoFaturaHabilitado) return { avisoFaturaHabilitado }
  if (!asaasApiKey) throw new Error('CITMAIL_AVISO_FATURA_HABILITADO inválida: exige ASAAS_API_KEY')
  if (nodeEnv !== 'development' && nodeEnv !== 'test' && (env.EMAIL_TRANSPORTE ?? '').trim() !== 'smtp') {
    throw new Error('CITMAIL_AVISO_FATURA_HABILITADO inválida: fora de development e test, exige EMAIL_TRANSPORTE=smtp')
  }
  return { avisoFaturaHabilitado }
}

// Configuração do worker: a da fila, o banco (outbox de eventos, CIT-166) e o Telegram
// (ADR 0011), obrigatório em produção. Só este processo recebe o token (menor privilégio).
// Com `WEBHOOK_ASAAS_HABILITADO` (mesmo padrão da API), lê também chave, URL e timeout do
// Asaas (conferência do pagamento, CIT-64), obrigatórios em produção; nunca o token do webhook.
// Lê também o transporte e o remetente do e-mail transacional (CIT-65, `lerEmail`) e o
// intervalo do laço das tarefas de domínio (CIT-77, `DOMINIO_TAREFAS_INTERVALO_MS`) e
// `PAINEL_HABILITADO` (CIT-71: consumidor do primeiro acesso e job do "esqueci a senha"),
// com as mesmas exigências da API (`lerPainelHabilitado`: desligado por padrão em produção, que exige Redis, smtp e liberação),
// e, só com ela, `PAINEL_URL_BASE` (CIT-72, `lerPainelUrlBase`: base do link de senha).
export function carregarConfigWorker(env = process.env) {
  const config = carregarConfigFila(env)
  const databaseUrl = (env.DATABASE_URL ?? '').trim()
  if (!databaseUrl) {
    throw new Error('DATABASE_URL não definida')
  }
  const outboxIntervaloMs = lerInteiro(env, 'OUTBOX_INTERVALO_MS', 2000, 100, 60000)
  const dominioTarefasIntervaloMs = lerInteiro(env, 'DOMINIO_TAREFAS_INTERVALO_MS', 300000, 60000, 3600000)
  const telegramBotToken = (env.TELEGRAM_BOT_TOKEN ?? '').trim() || undefined
  const telegramChatId = (env.TELEGRAM_CHAT_ID ?? '').trim() || undefined
  if (config.nodeEnv === 'production') {
    if (!telegramBotToken) throw new Error('TELEGRAM_BOT_TOKEN não definida')
    if (!telegramChatId) throw new Error('TELEGRAM_CHAT_ID não definida')
  }
  const webhookAsaasHabilitado = lerBooleano(env, 'WEBHOOK_ASAAS_HABILITADO', config.nodeEnv !== 'production')
  const avisoFaturaLigado = lerBooleano(env, 'CITMAIL_AVISO_FATURA_HABILITADO', false)
  const asaas = webhookAsaasHabilitado || avisoFaturaLigado
    ? lerCredenciaisAsaas(env, config.nodeEnv === 'production', true)
    : {}
  const email = lerEmail(env, config.nodeEnv)
  const painelHabilitado = lerPainelHabilitado(env, config.nodeEnv, {
    redisUrl: config.redisUrl,
    emailTransporte: email.emailTransporte
  })
  // Expiração do pedido não pago (CIT-291): desligada por padrão em todos os ambientes; só roda com
  // o adaptador do Asaas (independe de `PAINEL_HABILITADO`).
  const expiracaoHabilitada = lerBooleano(env, 'EXPIRACAO_HABILITADA', false)
  // Adaptador da Skymail (CIT-67) e provisionamento (CIT-68): desligado por padrão em todos os ambientes.
  const skymailHabilitado = lerBooleano(env, 'CITMAIL_SERVICO_EMAIL_HABILITADO', false)
  if (skymailHabilitado && config.filaBackoffMs < ATRASO_INCERTO_MS) {
    throw new Error(`FILA_BACKOFF_MS inválida: com CITMAIL_SERVICO_EMAIL_HABILITADO, use ao menos ${ATRASO_INCERTO_MS}`)
  }
  // DNS e DKIM do domínio provisionado (CIT-333): flag própria, desligada por padrão, que exige a da 68 (o
  // `default-entries` troca os NS da zona sem volta pela API). Só liga depois do CA12 em homologação.
  const dnsHabilitado = lerBooleano(env, 'CITMAIL_DNS_HABILITADO', false)
  if (dnsHabilitado && !skymailHabilitado) {
    throw new Error('CITMAIL_DNS_HABILITADO inválida: exige CITMAIL_SERVICO_EMAIL_HABILITADO=true')
  }
  // Verificação do DNS (CIT-74): flag própria, desligada por padrão, que exige a da 333; o laço roda a cada
  // `DNS_VERIFICACAO_INTERVALO_MS`.
  const dnsVerificacaoHabilitado = lerBooleano(env, 'CITMAIL_DNS_VERIFICACAO_HABILITADO', false)
  if (dnsVerificacaoHabilitado && !dnsHabilitado) {
    throw new Error('CITMAIL_DNS_VERIFICACAO_HABILITADO inválida: exige CITMAIL_DNS_HABILITADO=true')
  }
  // Estado dos add-ons contratados (CIT-76): flag própria, desligada por padrão; o `conta_ativada` só existe com a da 68.
  const addonsHabilitado = lerBooleano(env, 'CITMAIL_ADDONS_HABILITADO', false)
  if (addonsHabilitado && !skymailHabilitado) {
    throw new Error('CITMAIL_ADDONS_HABILITADO inválida: exige CITMAIL_SERVICO_EMAIL_HABILITADO=true')
  }
  const dnsVerificacaoIntervaloMs = lerInteiro(env, 'DNS_VERIFICACAO_INTERVALO_MS', 300000, 60000, 3600000)
  return {
    ...lerInadimplencia(env, { skymailHabilitado, webhookAsaasHabilitado, asaasApiKey: asaas.asaasApiKey }),
    ...lerAvisoFatura(env, { asaasApiKey: asaas.asaasApiKey, nodeEnv: config.nodeEnv }),
    ...config, databaseUrl, outboxIntervaloMs, dominioTarefasIntervaloMs, telegramBotToken, telegramChatId,
    webhookAsaasHabilitado, ...asaas,
    painelHabilitado,
    expiracaoHabilitada,
    ...lerCupom(env, config.nodeEnv),
    skymailHabilitado,
    dnsHabilitado,
    addonsHabilitado,
    dnsVerificacaoHabilitado,
    dnsVerificacaoIntervaloMs,
    ...(skymailHabilitado ? lerSkymail(env, config.nodeEnv === 'production') : {}),
    ...(painelHabilitado ? { painelUrlBase: lerPainelUrlBase(env, config.nodeEnv) } : {}),
    ...(skymailHabilitado ? { webmailUrl: lerWebmailUrl(env, config.nodeEnv) } : {}),
    ...email
  }
}
