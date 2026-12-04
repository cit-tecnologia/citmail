// Limitador de tentativas do painel (ADR 0013; CIT-78): contadores de janela fixa no Redis,
// por IP, por e-mail e por conta (CIT-73, id da conta da sessão), nas chaves
// `<prefixo>:limite:<rota>:<ip|email|conta>:<hmac hex>`, com
// `hmac = HMAC-SHA256(segredo, '<tipo>:' + valor normalizado)`. Nunca e-mail ou IP em
// claro no Redis nem no log. A vaga é reservada ao entrar (antes do banco e do Argon2):
// o limite é exato também com tentativas concorrentes.
import { createHmac } from 'node:crypto'
import { isIP } from 'node:net'

export const JANELA_MS = 15 * 60 * 1000

export const LIMITES = {
  login: { ip: 20, email: 5 },
  esqueci: { ip: 10, email: 5 },
  validar: { ip: 30 },
  definir: { ip: 10 },
  // CIT-73: cargas do resumo por conta da sessão. Cada carga faz até 8 chamadas ao Asaas
  // (4 assinaturas × 2 status): 60 por janela dão no máximo ~32 chamadas por minuto por conta,
  // na cota da mesma chave do checkout e do webhook (ADR 0013, item 4).
  resumo: { conta: 60 },
  // CIT-86: cargas da lista de faturas por conta da sessão. Cada carga faz até 8 chamadas ao
  // Asaas (uma por assinatura, inclusive canceladas): 15 por janela dão no máximo 120
  // chamadas por conta (8 por minuto) (ADR 0013, item 4).
  faturas: { conta: 15 },
  // CIT-87: alterações dos dados cadastrais por conta da sessão. Cada uma faz até 2 chamadas
  // ao Asaas (GET e PUT do cliente) (ADR 0013, item 4).
  dados: { conta: 10 },
  // CIT-88: solicitações de cancelamento por conta da sessão. Cada uma faz até 24 chamadas ao
  // Asaas: 8 × 2 na 1ª rodada (OVERDUE e PENDING por assinatura) + 8 × 1 na 2ª (`GET
  // /subscriptions/{id}`), com até 8 assinaturas (ADR 0013, item 4).
  cancelamento: { conta: 5 }
}

// KEYS: chaves em ordem; ARGV: o limite de cada chave e, por último, a janela em ms. Para
// cada chave: INCR; PEXPIRE só na criação (o 429 não prolonga a janela) ou se a chave
// estiver sem TTL (reparo). Estourou: `{ indice, contagem, pttl }` e para (as chaves
// seguintes não sobem). Senão: `{ 0, contagens... }`.
const SCRIPT_CONSUMIR = `
local janela = tonumber(ARGV[#ARGV])
local contagens = {}
for i, chave in ipairs(KEYS) do
  local contagem = redis.call('INCR', chave)
  if contagem == 1 or redis.call('PTTL', chave) == -1 then
    redis.call('PEXPIRE', chave, janela)
  end
  if contagem > tonumber(ARGV[i]) then
    return { i, contagem, redis.call('PTTL', chave) }
  end
  contagens[i] = contagem
end
return { 0, unpack(contagens) }
`

/**
 * E-mail normalizado igual ao banco (`lower(btrim())`): só espaços U+0020 saem das
 * pontas (o `btrim` do PostgreSQL, não o `trim()` do JS). O schema das rotas só aceita
 * ASCII imprimível, onde o `lower` do PostgreSQL e o do JS coincidem.
 */
export function normalizarEmail(email) {
  return email.replace(/^ +| +$/g, '').toLowerCase()
}

// Expande um IPv6 já aceito por `isIP` em 8 hextetos de 4 dígitos minúsculos.
function expandirIpv6(ip) {
  let texto = ip.toLowerCase()
  const ultimo = texto.lastIndexOf(':')
  const cauda = texto.slice(ultimo + 1)
  if (cauda.includes('.')) {
    const [a, b, c, d] = cauda.split('.').map(Number)
    texto = `${texto.slice(0, ultimo + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const partes = (trecho) => (trecho ? trecho.split(':') : [])
  let hextetos
  if (texto.includes('::')) {
    const [esquerda, direita] = texto.split('::')
    const antes = partes(esquerda)
    const depois = partes(direita)
    hextetos = [...antes, ...Array(8 - antes.length - depois.length).fill('0'), ...depois]
  } else {
    hextetos = texto.split(':')
  }
  return hextetos.map((hexteto) => hexteto.padStart(4, '0'))
}

/**
 * IP do bucket: sem zone id (`%eth0`); IPv4 mapeado em IPv6 vira IPv4; IPv4 inteiro;
 * IPv6 reduzido ao /64 (4 primeiros hextetos, minúsculos, com 4 dígitos). Entrada que
 * `isIP` recusa lança (a rota responde 503).
 */
export function normalizarIp(ip) {
  const semZona = String(ip).split('%')[0]
  const versao = isIP(semZona)
  if (versao === 4) return semZona
  if (versao !== 6) throw new Error('IP inválido no limitador')
  const hextetos = expandirIpv6(semZona)
  if (hextetos.slice(0, 5).every((hexteto) => hexteto === '0000') && hextetos[5] === 'ffff') {
    const valor = (parseInt(hextetos[6], 16) << 16) | parseInt(hextetos[7], 16)
    return [24, 16, 8, 0].map((deslocamento) => (valor >>> deslocamento) & 255).join('.')
  }
  return hextetos.slice(0, 4).join(':')
}

// `Retry-After` e `esperaSegundos`: `max(1, ceil(pttl / 1000))`, no máximo a janela.
export function segundosDeEspera(pttl) {
  return Math.min(JANELA_MS / 1000, Math.max(1, Math.ceil(pttl / 1000)))
}

// Schema da resposta 429 das rotas limitadas (login, senha, resumo, faturas e dados).
export const resposta429 = {
  type: 'object',
  additionalProperties: false,
  required: ['erro', 'esperaSegundos'],
  properties: {
    erro: { type: 'string' },
    esperaSegundos: { type: 'integer', minimum: 1, maximum: JANELA_MS / 1000 }
  }
}

// E-mail do login e do "esqueci": ASCII imprimível, com espaços só nas pontas (o `btrim` os tira).
export const EMAIL_ASCII = { type: 'string', minLength: 3, maxLength: 254, pattern: '^ *[\\x21-\\x7E]+ *$' }

// O front lê o corpo: `Retry-After` não é safelisted no CORS.
export function responderLimite(reply, pttl) {
  const espera = segundosDeEspera(pttl)
  reply.header('retry-after', String(espera))
  return reply.code(429).send({ erro: 'muitas_tentativas', esperaSegundos: espera })
}

/**
 * Consome a vaga por IP (e, com `email`, por e-mail) da `rota` num só EVAL. Erro do Redis
 * (ou IP inválido) → 503 `sessao_indisponivel` (fail closed; o log leva só o código).
 * Estouro do IP → 429 e log `warn`. Devolve null quando já respondeu; senão o resultado de
 * `consumir` (o estouro do e-mail fica para a rota).
 */
export async function consumirNaRota({ limitador, request, reply, rota, email }) {
  const regras = [{ rota, tipo: 'ip', valor: request.ip }]
  if (email !== undefined) regras.push({ rota, tipo: 'email', valor: email })
  let resultado
  try {
    resultado = await limitador.consumir(regras)
  } catch (erro) {
    request.log.error({ codigo: erro.code ?? erro.name }, 'falha no limitador de tentativas')
    reply.code(503).send({ erro: 'sessao_indisponivel' })
    return null
  }
  if (resultado.excedida?.regra.tipo === 'ip') {
    request.log.warn({ rota, tipo: 'ip' }, 'limite de tentativas excedido')
    responderLimite(reply, resultado.excedida.pttl)
    return null
  }
  return resultado
}

/**
 * Consome a vaga da conta da sessão na `rota` (resumo, faturas, dados e cancelamento do painel). Limitador
 * ausente ou fora → 503 `sessao_indisponivel` (fail closed; erro com log só do código);
 * estouro → 429 e log `warn`. Devolve null quando já respondeu; senão o resultado de
 * `consumir`.
 */
export async function consumirPorConta({ limitador, request, reply, rota, contaId }) {
  if (!limitador?.pronto()) {
    reply.code(503).send({ erro: 'sessao_indisponivel' })
    return null
  }
  let resultado
  try {
    resultado = await limitador.consumir([{ rota, tipo: 'conta', valor: contaId }])
  } catch (erro) {
    request.log.error({ codigo: erro.code ?? erro.name }, 'falha no limitador de tentativas')
    reply.code(503).send({ erro: 'sessao_indisponivel' })
    return null
  }
  if (resultado.excedida) {
    request.log.warn({ rota, tipo: 'conta' }, 'limite de tentativas excedido')
    responderLimite(reply, resultado.excedida.pttl)
    return null
  }
  return resultado
}

const inteiro = (valor) => Number.isSafeInteger(valor)

/**
 * `consumir(regras)`: `regras` = `[{ rota, tipo: 'ip' | 'email' | 'conta', valor, limite? }]` (limite
 * padrão: `LIMITES[rota][tipo]`), em ordem. Devolve `{ excedida: null, contagens }` ou
 * `{ excedida: { indice, regra, contagem, pttl } }` (índice a partir de 0). Resposta do
 * script fora do formato lança. `limpar(rota, tipo, valor)` apaga a chave.
 */
export function criarLimitador({ redis, prefixo, segredo }) {
  function chave(rota, tipo, valor) {
    const normalizado = tipo === 'email' ? normalizarEmail(valor) : tipo === 'conta' ? String(valor) : normalizarIp(valor)
    const hmac = createHmac('sha256', segredo).update(`${tipo}:${normalizado}`, 'utf8').digest('hex')
    return `${prefixo}:limite:${rota}:${tipo}:${hmac}`
  }

  return {
    pronto() {
      return redis.status === 'ready'
    },

    async consumir(regras) {
      const chaves = regras.map(({ rota, tipo, valor }) => chave(rota, tipo, valor))
      const limites = regras.map(({ rota, tipo, limite }) => limite ?? LIMITES[rota][tipo])
      const resposta = await redis.eval(SCRIPT_CONSUMIR, chaves.length, ...chaves, ...limites, JANELA_MS)
      if (!Array.isArray(resposta) || !resposta.every(inteiro)) throw new Error('resposta inválida do limitador')
      const [indice, ...resto] = resposta
      if (indice === 0 && resto.length === regras.length) return { excedida: null, contagens: resto }
      if (indice >= 1 && indice <= regras.length && resto.length === 2 && resto[0] > limites[indice - 1]) {
        return { excedida: { indice: indice - 1, regra: regras[indice - 1], contagem: resto[0], pttl: resto[1] } }
      }
      throw new Error('resposta inválida do limitador')
    },

    async limpar(rota, tipo, valor) {
      await redis.del(chave(rota, tipo, valor))
    }
  }
}
