import { gerarToken } from './jwt.js'
import { ErroSkymail } from './erros.js'
import { SELETOR_DKIM } from './vocabulario.js'

// Transporte HTTP da Skymail (CIT-67; fila, espera do reset e relogin copiados da PoC da CIT-48).
// - Fila serial por processo: cada vez da fila é um envio HTTP (o login roda dentro da vez de
//   quem precisou dele), com pelo menos `intervaloMs` entre o início de dois envios.
// - Token com contador de geração: 401 com o token da geração atual invalida o token (o próximo
//   na fila faz 1 login) e o pedido repete 1 vez, inclusive POST de criação (401 = pedido não
//   processado); 401 com token de geração já substituída só repete; 2º 401 → `nao_autorizado`.
// - 429: espera `X-RateLimit-Reset` (segundos ou instante Unix) bloqueando a fila inteira, teto de
//   60 s (acima → `limite` sem esperar), até 3 tentativas. A espera é gravada dentro da vez que
//   recebeu o 429, então o próximo da fila já a respeita. Com `repetir: false` (POST de criação)
//   o 429 não repete, mas a fila espera do mesmo jeito.
// - `redirect: 'manual'`: qualquer 3xx vira `resposta_invalida`, sem seguir o destino.
// - Corpo de 2xx lido com teto de 1 MiB (`content-length` ou bytes lidos): acima → `resposta_invalida`.
// - Compra recusada no código: `POST /client/{id}/product` e `confirm_purchase`, sem envio.
// - DNS e DKIM (CIT-333) por lista branca: em `/dns` e `/smtp-out`, só as 4 rotas do job de DNS (com o
//   método certo; `default-entries` só com `force=false`); o resto é recusado sem envio.
// - `timeoutMs` por requisição (padrão: o do construtor; teto `TETO_TIMEOUT_MS`).
// - `sinal` (CIT-82, só a API): prazo total da chamada, da espera na fila à leitura da resposta. Vencido antes do envio,
//   nada sai (`timeout` sem efeito incerto e sem linha no log); durante o envio, ele é cancelado. Com `sinal`, o 429 do
//   login também não se repete. Com `prazoMs` (a duração do `sinal`), fila segurada por um 429 além dele falha na hora
//   com `limite`, sem envio. O erro 429 leva `esperaMs`, e o da fase de login, `fase: 'login'`.
// - `registrar` roda por requisição HTTP depois de liberar a vez da fila; falha ao gravar não
//   derruba a chamada.

export const TIMEOUT_PADRAO_MS = 10_000
// O limite da Skymail é de 120 por minuto somando API e worker: cada processo fica abaixo de 60 (CIT-82).
export const INTERVALO_PADRAO_MS = 1100
export const MAX_TENTATIVAS_429 = 3
export const TETO_ESPERA_429_MS = 60_000
export const LIMITE_CORPO_BYTES = 1024 * 1024
export const TETO_TIMEOUT_MS = 30_000
const ESPERAS_429_MS = [2000, 4000, 8000]
// Falhas de conexão em que o pedido não chegou a sair (sem efeito possível).
const ANTES_DO_ENVIO = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_REDE_BLOQUEADA', 'ERR_INVALID_URL'])
const MARCADORES_ROTA = {
  domain: '{d}', mailbox: '{m}', deleted: '{m}', client: '{id}', product: '{p}', dns: '{d}', dkim: '{d}'
}
const ROTAS_DNS_PERMITIDAS = [
  { metodo: 'GET', rota: /^\/dns\/[a-z0-9.-]+\/entry$/ },
  { metodo: 'POST', rota: /^\/dns\/[a-z0-9.-]+\/entry\/default-entries$/, corpo: (c) => corpoSoForceFalse(c) },
  { metodo: 'GET', rota: new RegExp(`^/smtp-out/dkim/[a-z0-9.-]+/${SELETOR_DKIM}$`) },
  { metodo: 'POST', rota: new RegExp(`^/smtp-out/dkim/[a-z0-9.-]+/${SELETOR_DKIM}/configuration$`), corpo: (c) => c === undefined || c === null }
]

// Termina antes da hora se o `sinal` abortar.
function dormirReal(ms, sinal) {
  if (sinal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    sinal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

// Prazo vencido antes do envio: nada saiu, então não há efeito nem linha no log.
function prazoSemEnvio() {
  return { erro: new ErroSkymail('timeout'), semEnvio: true }
}

// X-RateLimit-Reset sem formato documentado: acima de 1e9 é instante Unix em segundos; abaixo,
// segundos até liberar. Ausente ou inválido: 2/4/8 s.
export function esperaDoReset(valor, agoraMs, tentativa) {
  const numero = Number(valor)
  if (valor === null || valor === undefined || valor === '' || !Number.isFinite(numero) || numero < 0) {
    return ESPERAS_429_MS[Math.min(tentativa, ESPERAS_429_MS.length - 1)]
  }
  return numero > 1e9 ? Math.max(0, numero * 1000 - agoraMs) : numero * 1000
}

// Rota sem os valores (domínio, endereço, id): `GET /mailbox/{m}`, `POST /domain/{d}/property`.
export function modelarRota(metodo, caminho) {
  const partes = caminho.split('?')[0].split('/')
  for (let i = 1; i < partes.length; i++) {
    const marcador = MARCADORES_ROTA[partes[i - 1]]
    if (marcador && partes[i] !== 'deleted' && partes[i] !== '') partes[i] = marcador
  }
  return `${metodo} ${partes.join('/')}`
}

function recusarCompra(metodo, caminho, corpo) {
  const rota = caminho.split('?')[0]
  const compra = metodo === 'POST' && /^\/client\/[^/]+\/product(?:\/|$)/.test(rota)
  const confirmacao = caminho.includes('confirm_purchase') ||
    (corpo !== null && typeof corpo === 'object' && Object.hasOwn(corpo, 'confirm_purchase'))
  if (compra || confirmacao) throw new ErroSkymail('recusado')
}

function corpoSoForceFalse(corpo) {
  return corpo !== null && typeof corpo === 'object' && Object.keys(corpo).length === 1 && corpo.force === 'false'
}

// Lista branca de `/dns` e `/smtp-out` (CIT-333): criar ou apagar zona, entrada avulsa, SPF no backend
// (irreversível) e qualquer outra rota desses prefixos são recusados sem envio. Também: query string fora
// do GET e caminho não normalizado (`..`, `.`, `//`, `%`), que o servidor poderia resolver para outra rota.
function recusarDnsForaDaLista(metodo, caminho, corpo) {
  const rota = caminho.split('?')[0]
  if (!/^\/(?:dns|smtp-out)(?:\/|$)/i.test(rota)) return
  const normalizado = new URL(rota, 'http://x').pathname
  if ((metodo !== 'GET' && caminho.includes('?')) || normalizado !== rota || /%|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(rota)) {
    throw new ErroSkymail('recusado')
  }
  const permitida = ROTAS_DNS_PERMITIDAS.some((p) => p.metodo === metodo && p.rota.test(rota) && (!p.corpo || p.corpo(corpo)))
  if (!permitida) throw new ErroSkymail('recusado')
}

function erroDoStatus(status, metodo) {
  const escrita = metodo !== 'GET'
  if (status === 401) return new ErroSkymail('nao_autorizado', { status })
  if (status === 404) return new ErroSkymail('nao_encontrado', { status })
  if (status === 409) return new ErroSkymail('conflito', { status })
  if (status === 429) return new ErroSkymail('limite', { status })
  if (status >= 400 && status <= 499) return new ErroSkymail('http_4xx', { status })
  if (status >= 500) return new ErroSkymail('http_5xx', { status, efeitoIncerto: escrita })
  return new ErroSkymail('resposta_invalida', { status, efeitoIncerto: escrita })
}

// Texto do corpo, ou null acima de `LIMITE_CORPO_BYTES` (corpo cancelado). Erro de leitura segue.
async function lerComTeto(resposta) {
  const declarado = Number(resposta.headers?.get('content-length'))
  if (declarado > LIMITE_CORPO_BYTES) {
    resposta.body?.cancel().catch(() => {})
    return null
  }
  if (!resposta.body) return ''
  const leitor = resposta.body.getReader()
  const partes = []
  let total = 0
  for (;;) {
    const { done, value } = await leitor.read()
    if (done) break
    total += value.byteLength
    if (total > LIMITE_CORPO_BYTES) {
      leitor.cancel().catch(() => {})
      return null
    }
    partes.push(value)
  }
  return Buffer.concat(partes).toString('utf8')
}

function erroDeConexao(erro, sinal, metodo) {
  if (sinal.aborted) return new ErroSkymail('timeout', { efeitoIncerto: metodo !== 'GET' })
  const antes = ANTES_DO_ENVIO.has(erro?.cause?.code) || ANTES_DO_ENVIO.has(erro?.code)
  return new ErroSkymail('rede', { efeitoIncerto: !antes && metodo !== 'GET' })
}

/**
 * @param {{ baseUrl: string, usuario: string, senha: string, chavePrivada: string, timeoutMs?: number,
 *   intervaloMs?: number, fetch?: typeof fetch, relogio?: () => number, dormir?: (ms: number) => Promise<void>,
 *   registrar?: (linha: object, contexto?: { log?: object }) => Promise<void> }} opcoes
 */
export function criarClienteSkymail({
  baseUrl,
  usuario,
  senha,
  chavePrivada,
  timeoutMs = TIMEOUT_PADRAO_MS,
  intervaloMs = INTERVALO_PADRAO_MS,
  fetch = globalThis.fetch,
  relogio = Date.now,
  dormir = dormirReal,
  registrar = async () => {}
}) {
  const base = String(baseUrl).replace(/\/+$/, '')
  let fila = Promise.resolve()
  let ultimoEnvio = -Infinity
  let liberadoEm = -Infinity
  let token = null
  let geracao = 0

  function naVez(tarefa) {
    const resultado = fila.then(tarefa)
    fila = resultado.catch(() => {})
    return resultado
  }

  // Fila segurada por um 429 além do prazo da chamada: nada sai e o erro leva quanto falta. Senão, null.
  function filaSegurada(venceEm = Infinity) {
    if (liberadoEm <= venceEm) return null
    const erro = new ErroSkymail('limite')
    erro.esperaMs = liberadoEm - relogio()
    return { erro, semEnvio: true }
  }

  // Um envio HTTP. Nunca rejeita: devolve `{ status, corpo, cabecalhos }` ou `{ erro }`, com a
  // duração e o status para o log. Corpo de erro nunca é lido.
  async function enviar(metodo, caminho, { corpo, autenticado, limiteMs = timeoutMs, sinal: prazo, venceEm }) {
    const segurada = filaSegurada(venceEm)
    if (segurada) return segurada
    const espera = Math.max(ultimoEnvio + intervaloMs, liberadoEm) - relogio()
    if (espera > 0) await dormir(espera, prazo)
    if (prazo?.aborted) return prazoSemEnvio()
    ultimoEnvio = relogio()

    const cabecalhos = { Accept: 'application/json' }
    if (autenticado) cabecalhos.Authorization = `bearer ${token}`
    const limite = AbortSignal.timeout(limiteMs)
    const sinal = prazo ? AbortSignal.any([limite, prazo]) : limite
    const opcoes = { method: metodo, headers: cabecalhos, redirect: 'manual', signal: sinal }
    if (corpo !== undefined && corpo !== null) {
      cabecalhos['Content-Type'] = 'application/x-www-form-urlencoded'
      opcoes.body = new URLSearchParams(corpo).toString()
    }

    const inicio = relogio()
    const duracao = () => relogio() - inicio
    let resposta
    try {
      resposta = await fetch(`${base}${caminho}`, opcoes)
    } catch (erro) {
      return { erro: erroDeConexao(erro, sinal, metodo), httpStatus: null, duracaoMs: duracao() }
    }
    const { status } = resposta
    if (status < 200 || status > 299) {
      resposta.body?.cancel().catch(() => {})
      return { erro: erroDoStatus(status, metodo), httpStatus: status, cabecalhos: resposta.headers, duracaoMs: duracao() }
    }
    let texto
    try {
      texto = await lerComTeto(resposta)
    } catch (erro) {
      return { erro: erroDeConexao(erro, sinal, metodo), httpStatus: status, duracaoMs: duracao() }
    }
    if (texto === null) {
      const erro = new ErroSkymail('resposta_invalida', { status, efeitoIncerto: metodo !== 'GET' })
      return { erro, httpStatus: status, duracaoMs: duracao() }
    }
    if (texto === '') return { status, corpo: null, httpStatus: status, duracaoMs: duracao() }
    try {
      return { status, corpo: JSON.parse(texto), httpStatus: status, duracaoMs: duracao() }
    } catch {
      const erro = new ErroSkymail('resposta_invalida', { status, efeitoIncerto: metodo !== 'GET' })
      return { erro, httpStatus: status, duracaoMs: duracao() }
    }
  }

  function linhaDe(envio, dados) {
    return {
      ...dados,
      httpStatus: envio.httpStatus ?? null,
      resultado: envio.erro ? 'falha' : 'sucesso',
      erroTipo: envio.erro?.tipo ?? null,
      duracaoMs: envio.duracaoMs
    }
  }

  // Login dentro da vez de quem precisou dele. Devolve o envio (com `erro` se falhou).
  async function login(linhas, correlacaoId, sinal, venceEm) {
    const envio = await enviar('POST', '/auth/login', { corpo: { username: usuario ?? '', password: senha ?? '' }, autenticado: false, sinal, venceEm })
    if (envio.semEnvio) return envio
    const jti = envio.erro ? null : envio.corpo?.data?.jti
    if (!envio.erro && (typeof jti !== 'string' || jti === '')) {
      envio.erro = new ErroSkymail('resposta_invalida', { status: envio.httpStatus })
    }
    if (envio.erro?.status === 403) envio.erro = new ErroSkymail('nao_autorizado', { status: 403 })
    if (!envio.erro) {
      try {
        token = gerarToken(jti, chavePrivada)
        geracao += 1
      } catch {
        // Chave inválida: falha de credencial, sem a mensagem (que não leva segredo, mas não interessa).
        envio.erro = new ErroSkymail('nao_autorizado', { status: envio.httpStatus })
      }
    }
    linhas.push(linhaDe(envio, {
      operacao: 'login', metodo: 'POST', rotaModelo: 'POST /auth/login', recursoTipo: 'sessao', recursoRef: null,
      tentativa: 1, correlacaoId
    }))
    return envio
  }

  async function registrarLinhas(linhas, log) {
    for (const linha of linhas) {
      try {
        await registrar(linha, { log })
      } catch (erro) {
        log?.error({ operacao: linha.operacao, codigo: erro?.code }, 'falha ao gravar skymail_chamada')
      }
    }
  }

  /**
   * Envia um pedido autenticado. Resolve `{ status, corpo }` (2xx) ou rejeita `ErroSkymail`.
   * @param {string} metodo
   * @param {string} caminho rota com query, já validada pelo chamador
   * @param {{ corpo?: object, repetir?: boolean, operacao?: string, recursoTipo?: string,
   *   recursoRef?: string | null, endereco?: string, correlacaoId?: string, log?: object,
   *   timeoutMs?: number, sinal?: AbortSignal, prazoMs?: number }} [opcoes] `timeoutMs`: só desta requisição (inteiro positivo, até
   *   `TETO_TIMEOUT_MS`); `sinal`: prazo total da chamada, com a espera na fila; `prazoMs`: a
   *   duração dele
   */
  async function requisitar(metodo, caminho, opcoes = {}) {
    const { corpo, repetir = true, operacao, recursoTipo, recursoRef = null, endereco, correlacaoId, log, sinal } = opcoes
    const limiteMs = Number.isSafeInteger(opcoes.timeoutMs) && opcoes.timeoutMs > 0
      ? Math.min(opcoes.timeoutMs, TETO_TIMEOUT_MS)
      : timeoutMs
    recusarCompra(metodo, caminho, corpo)
    recusarDnsForaDaLista(metodo, caminho, corpo)
    const dados = { operacao, metodo, rotaModelo: modelarRota(metodo, caminho), recursoTipo, recursoRef, endereco, correlacaoId }
    let tentativa = 0
    let recusas401 = 0
    let respostas429 = 0
    const venceEm = opcoes.prazoMs === undefined ? undefined : relogio() + opcoes.prazoMs

    for (;;) {
      if (sinal?.aborted) throw prazoSemEnvio().erro
      const segurada = filaSegurada(venceEm)
      if (segurada) throw segurada.erro
      tentativa += 1
      let comecou = false
      const linhas = []
      // 429: calcula a espera e a grava em `liberadoEm` ainda dentro da vez, para segurar a fila.
      const segurarFila = (envio) => {
        if (envio.erro?.status !== 429) return envio
        envio.espera = esperaDoReset(envio.cabecalhos?.get('x-ratelimit-reset'), relogio(), respostas429)
        envio.erro.esperaMs = envio.espera
        if (envio.espera <= TETO_ESPERA_429_MS) liberadoEm = Math.max(liberadoEm, relogio() + envio.espera)
        return envio
      }
      const vez = naVez(async () => {
        if (sinal?.aborted) return prazoSemEnvio()
        comecou = true
        if (!token) {
          const entrada = await login(linhas, correlacaoId, sinal, venceEm)
          // Login falhou: o pedido nem saiu, então não há efeito incerto.
          if (entrada.erro) {
            entrada.erro.efeitoIncerto = false
            entrada.erro.fase = 'login'
            return segurarFila({ ...entrada, fase: 'login' })
          }
        }
        const geracaoUsada = geracao
        const saida = await enviar(metodo, caminho, { corpo, autenticado: true, limiteMs, sinal, venceEm })
        if (saida.semEnvio) return saida
        linhas.push(linhaDe(saida, { ...dados, tentativa }))
        // Só o 401 com o token vigente o invalida; o próximo da fila faz o login. Hoje a fila serial
        // torna a geração sempre igual aqui (nada troca o token entre o envio e esta linha); a
        // checagem fica como defesa caso o envio deixe de ser serial.
        if (saida.erro?.status === 401 && geracaoUsada === geracao) token = null
        return segurarFila(saida)
      })
      // Prazo vencido ainda na fila: responde já, sem esperar a vez (que não envia nada).
      const envio = await (sinal
        ? Promise.race([vez, new Promise((resolve) => {
          sinal.addEventListener('abort', () => { if (!comecou) resolve(prazoSemEnvio()) }, { once: true })
        })])
        : vez)
      await registrarLinhas(linhas, log)

      const { erro } = envio
      if (!erro) return { status: envio.status, corpo: envio.corpo }
      if (erro.status === 401 && envio.fase !== 'login') {
        recusas401 += 1
        if (recusas401 >= 2) throw erro
        continue
      }
      if (erro.status === 429 && (repetir || (envio.fase === 'login' && !sinal))) {
        respostas429 += 1
        if (envio.espera > TETO_ESPERA_429_MS || respostas429 >= MAX_TENTATIVAS_429) throw erro
        continue
      }
      throw erro
    }
  }

  return { requisitar }
}
