import { gerarToken } from './jwt.js'
import { registrarSegredo } from './redacao.js'
import { recusarConfirmPurchase } from './travas.js'

// Cliente HTTP da PoC Skymail (CIT-48): fetch nativo, corpo
// x-www-form-urlencoded, fila serial com no máximo 1 requisição por segundo,
// 429 com espera por X-RateLimit-Reset (ou 2/4/8 s) e no máximo 3 tentativas,
// relogin uma única vez quando o token é recusado (401), tempo-limite por
// chamada. Com `repetir: false` (a compra), nem 429 nem 401 repetem o envio.

export const BASE_PADRAO = 'https://api.skymail.net.br/v1'
export const INTERVALO_MINIMO_MS = 1000
export const MAX_TENTATIVAS = 3
export const TEMPO_LIMITE_MS = 30_000
const ESPERAS_429_MS = [2000, 4000, 8000]
const LIMITE_RESUMO = 160

export class ErroDeApi extends Error {
  constructor(mensagem, status) {
    super(mensagem)
    this.name = 'ErroDeApi'
    this.status = status
  }
}

function dormirReal(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// X-RateLimit-Reset sem formato documentado: acima de 1e9 é instante Unix em
// segundos; abaixo, segundos até liberar.
export function esperaDoReset(valor, agoraMs, tentativa) {
  const numero = Number(valor)
  if (valor === null || valor === undefined || valor === '' || !Number.isFinite(numero) || numero < 0) {
    return ESPERAS_429_MS[Math.min(tentativa, ESPERAS_429_MS.length - 1)]
  }
  return numero > 1e9 ? Math.max(0, numero * 1000 - agoraMs) : numero * 1000
}

function resumir(corpo) {
  if (corpo && typeof corpo === 'object') {
    const partes = []
    if ('success' in corpo) partes.push(`success=${corpo.success}`)
    if (Array.isArray(corpo.data)) partes.push(`itens=${corpo.data.length}`)
    if (typeof corpo.message === 'string') partes.push(`message=${corpo.message}`)
    return partes.join(' ').slice(0, LIMITE_RESUMO)
  }
  return typeof corpo === 'string' ? `texto(${corpo.length})` : ''
}

export function criarCliente({
  base = BASE_PADRAO,
  usuario,
  senha,
  chavePrivada,
  fetch = globalThis.fetch,
  agora = Date.now,
  dormir = dormirReal,
  autorizar = () => {},
  registrar = () => {},
  intervaloMs = INTERVALO_MINIMO_MS,
  tempoLimiteMs = TEMPO_LIMITE_MS
} = {}) {
  let fila = Promise.resolve()
  let ultimoEnvio = -Infinity
  let token = null
  const jtisEmitidos = []

  // Um envio por vez e, entre o início de dois envios, pelo menos `intervaloMs`.
  async function enviar(metodo, caminho, { corpo, autenticado }) {
    const espera = ultimoEnvio + intervaloMs - agora()
    if (espera > 0) await dormir(espera)
    ultimoEnvio = agora()

    const cabecalhos = { Accept: 'application/json' }
    // redirect: 'error': nenhuma credencial segue para outro host.
    const opcoes = { method: metodo, headers: cabecalhos, redirect: 'error', signal: AbortSignal.timeout(tempoLimiteMs) }
    if (autenticado) cabecalhos.Authorization = `bearer ${token}`
    if (corpo) {
      cabecalhos['Content-Type'] = 'application/x-www-form-urlencoded'
      opcoes.body = new URLSearchParams(corpo).toString()
    }

    const inicio = agora()
    const resposta = await fetch(`${base}${caminho}`, opcoes)
    const ms = agora() - inicio
    const texto = await resposta.text()
    let corpoResposta = texto
    try {
      corpoResposta = texto ? JSON.parse(texto) : null
    } catch {
      // corpo não JSON fica como texto (ex.: página de erro do servidor)
    }
    registrar({ metodo, caminho, status: resposta.status, ms, resumo: resumir(corpoResposta) })
    return { status: resposta.status, corpo: corpoResposta, ms, cabecalhos: resposta.headers }
  }

  async function enviarComRitmo(metodo, caminho, opcoes) {
    for (let tentativa = 0; ; tentativa++) {
      const resposta = await enviar(metodo, caminho, opcoes)
      if (resposta.status !== 429 || opcoes.repetir === false) return resposta
      if (tentativa + 1 >= MAX_TENTATIVAS) {
        throw new ErroDeApi(`429 em ${metodo} ${caminho.split('?')[0]} após ${MAX_TENTATIVAS} tentativas`, 429)
      }
      await dormir(esperaDoReset(resposta.cabecalhos.get('x-ratelimit-reset'), agora(), tentativa))
    }
  }

  async function login() {
    autorizar('POST', '/auth/login', null)
    const credenciais = new URLSearchParams()
    credenciais.set('username', usuario ?? '')
    credenciais.set('password', senha ?? '')
    const resposta = await enviarComRitmo('POST', '/auth/login', {
      corpo: Object.fromEntries(credenciais),
      autenticado: false
    })
    const jti = resposta.corpo?.data?.jti
    if (resposta.status !== 200 || typeof jti !== 'string' || jti === '') {
      const erro = new ErroDeApi(`login recusado (HTTP ${resposta.status})`, resposta.status)
      // 404 sem JSON = rota inexistente (base errada), não credencial recusada.
      erro.rotaInexistente = resposta.status === 404 && (resposta.corpo === null || typeof resposta.corpo !== 'object')
      throw erro
    }
    registrarSegredo(jti)
    jtisEmitidos.push(jti)
    token = gerarToken(jti, chavePrivada)
    registrarSegredo(token)
    return resposta
  }

  function executar(tarefa) {
    const resultado = fila.then(tarefa)
    fila = resultado.catch(() => {})
    return resultado
  }

  // `jti` expirado (401) → relogin uma vez e repete; segunda recusa → aborta.
  function requisitar(metodo, caminho, { corpo, repetir = true } = {}) {
    recusarConfirmPurchase(corpo)
    autorizar(metodo, caminho, corpo ?? null)
    return executar(async () => {
      if (!token) await login()
      let resposta = await enviarComRitmo(metodo, caminho, { corpo, autenticado: true, repetir })
      if (resposta.status === 401 && repetir) {
        await login()
        resposta = await enviarComRitmo(metodo, caminho, { corpo, autenticado: true })
        if (resposta.status === 401) {
          throw new ErroDeApi(`token recusado de novo após relogin em ${metodo} ${caminho.split('?')[0]}`, 401)
        }
      }
      return resposta
    })
  }

  return {
    login: () => executar(login),
    requisitar,
    jtisEmitidos
  }
}
