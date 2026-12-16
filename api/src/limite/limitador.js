// Limitador de tentativas (ADR 0013; CIT-78; genérico desde a CIT-90, usado pelo painel, pela
// consulta de domínios e, desde a CIT-233, pela criação de pedido): contadores de janela fixa no Redis, com a janela de cada regra
// (`LIMITES.<rota>.janelaMs`, padrão `JANELA_MS`), por IP, por e-mail, por conta (CIT-73, id
// da conta da sessão), por prefixo IPv6 /48 (CIT-233, só na criação de pedido) e global (CIT-90,
// um contador só para a rota), nas chaves
// `<prefixo>:limite:<rota>:<ip|ip48|email|conta|global>:<hmac hex>`, com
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
  cancelamento: { conta: 5 },
  // CIT-101: pedidos de exclusão de dados por conta da sessão. Sem Asaas: só banco (ADR 0008).
  exclusao: { conta: 5 },
  // CIT-90: consultas públicas de disponibilidade de domínio por IP e, somadas todas, um teto
  // global que protege a cota do RDAP de muitos IPs ao mesmo tempo; janela de 1 minuto
  // (ADR 0009 e ADR 0013, item 4).
  dominio: { ip: 10, global: 300, janelaMs: 60_000 },
  // CIT-233: criações de pedido (`POST /api/pedidos`) por IP, por prefixo IPv6 /48 (só IPv6 que
  // não seja IPv4 mapeado: um bloco /48 tem 65536 /64 e esgotaria o teto sozinho) e um teto
  // global, na janela padrão. Cada pedido faz até ~6 chamadas ao Asaas: o teto limita o pior caso
  // a ~1800 por janela e exige ≥ 30 IPv4 ou /48 para bloquear as vendas. As respostas 409/422 do
  // serviço e os reenvios com a mesma chave também consomem a cota (o limitador fica antes do
  // banco) (ADR 0013, item 4; ADR 0014).
  pedido: { ip: 10, ip48: 30, global: 300 },
  // CIT-100: orçamentos com `cupom` no corpo (`POST /api/orcamento`, só com `CUPOM_HABILITADO`); sem cupom
  // não consome. Freia a tentativa de códigos. Cada recálculo do resumo com cupom gasta uma vaga.
  cupom: { ip: 20, ip48: 60, global: 600 },
  // CIT-74: leituras do DNS do domínio (`GET /api/painel/dns`) por conta da sessão. Só banco: o teto (8 por
  // minuto) cobre a recarga da tela e um acompanhamento periódico do front sem deixar a rota ilimitada.
  dns: { conta: 120 },
  // CIT-81: leituras da lista de caixas (`GET /api/painel/caixas`) por conta da sessão. Só banco, como o DNS.
  caixas: { conta: 120 },
  // CIT-84: prévias do valor (só banco) e pedidos de criação de caixa por conta da sessão.
  caixaPrevia: { conta: 60 },
  caixaCriar: { conta: 10 },
  // CIT-85: pedidos de exclusão de caixa por conta da sessão.
  caixaExcluir: { conta: 10 },
  // CIT-82: trocas de senha de caixa por conta da sessão. Cada uma faz 1 PUT na Skymail (e o login, se preciso), na fila
  // serial do processo (ADR 0017, item 11).
  senhaCaixa: { conta: 10 },
  // Falhas da senha do painel pedida nessa troca e na criação (CIT-84) e na exclusão de caixa (CIT-85): a tentativa conta ao entrar e o acerto
  // zera, como no login.
  senhaCaixaReautenticacao: { conta: 5 },
  // #355: cargas das faturas da conta suspensa (`GET /api/painel/suspensao`) por conta da sessão. Cada carga faz
  // até 10 chamadas ao Asaas (um `GET /payments/{id}` por pendência, sem cache): no máximo 100 chamadas por
  // janela por conta (ADR 0013, item 4; ADR 0018).
  suspensao: { conta: 10 }
}

// Janela da regra: a dela (`janelaMs`), a da rota em `LIMITES` ou a padrão.
function janelaDe({ rota, janelaMs }) {
  return janelaMs ?? LIMITES[rota]?.janelaMs ?? JANELA_MS
}

// KEYS: chaves em ordem; ARGV: o limite e a janela em ms de cada chave, em pares
// (`ARGV[2i - 1]`, `ARGV[2i]`). Para cada chave: INCR; PEXPIRE só na criação (o 429 não prolonga a janela) ou se a chave
// estiver sem TTL (reparo). Estourou: `{ indice, contagem, pttl }` e para (as chaves
// seguintes não sobem). Senão: `{ 0, contagens... }`.
const SCRIPT_CONSUMIR = `
local contagens = {}
for i, chave in ipairs(KEYS) do
  local contagem = redis.call('INCR', chave)
  if contagem == 1 or redis.call('PTTL', chave) == -1 then
    redis.call('PEXPIRE', chave, tonumber(ARGV[2 * i]))
  end
  if contagem > tonumber(ARGV[2 * i - 1]) then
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

/**
 * Prefixo /48 do IP (3 primeiros hextetos do `normalizarIp`) ou null para IPv4 (inclusive o
 * mapeado em IPv6). Entrada que `isIP` recusa lança, como em `normalizarIp`.
 */
export function prefixoIpv6De48(ip) {
  const normalizado = normalizarIp(ip)
  return normalizado.includes(':') ? normalizado.split(':').slice(0, 3).join(':') : null
}

// `Retry-After` e `esperaSegundos`: `max(1, ceil(pttl / 1000))`, no máximo a janela da regra.
export function segundosDeEspera(pttl, janelaMs = JANELA_MS) {
  return Math.min(janelaMs / 1000, Math.max(1, Math.ceil(pttl / 1000)))
}

// Schema da resposta 429 das rotas limitadas (login, senha, resumo, faturas, dados,
// domínios e pedidos). O máximo é o da maior janela (`JANELA_MS`).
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
export function responderLimite(reply, pttl, janelaMs = JANELA_MS) {
  const espera = segundosDeEspera(pttl, janelaMs)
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
    responderLimite(reply, resultado.excedida.pttl, resultado.excedida.janelaMs)
    return null
  }
  return resultado
}

/**
 * Consome a vaga por IP da `rota` (CIT-90: consulta pública de domínios; CIT-233: criação de
 * pedido) e, no mesmo EVAL e nesta ordem, a do prefixo /48 (se a rota tem `ip48` em `LIMITES` e
 * o IP é IPv6 não mapeado) e a do teto global (se tem `global`): IP ou /48 já limitado não gasta
 * as regras seguintes. Limitador ausente, fora ou com erro → 503 `{ erro: erro503 }` (fail
 * closed; o erro com log só do código); estouro de qualquer regra → 429 igual e log `warn` com o
 * tipo. Devolve null quando já respondeu; senão o resultado de `consumir`.
 */
export async function consumirPorIp({ limitador, request, reply, rota, erro503 }) {
  if (!limitador?.pronto()) {
    reply.code(503).send({ erro: erro503 })
    return null
  }
  let resultado
  try {
    const regras = [{ rota, tipo: 'ip', valor: request.ip }]
    if (LIMITES[rota]?.ip48 !== undefined && prefixoIpv6De48(request.ip) !== null) {
      regras.push({ rota, tipo: 'ip48', valor: request.ip })
    }
    if (LIMITES[rota]?.global !== undefined) regras.push({ rota, tipo: 'global', valor: rota })
    resultado = await limitador.consumir(regras)
  } catch (erro) {
    request.log.error({ codigo: erro.code ?? erro.name }, 'falha no limitador de tentativas')
    reply.code(503).send({ erro: erro503 })
    return null
  }
  if (resultado.excedida) {
    request.log.warn({ rota, tipo: resultado.excedida.regra.tipo }, 'limite de tentativas excedido')
    responderLimite(reply, resultado.excedida.pttl, resultado.excedida.janelaMs)
    return null
  }
  return resultado
}

/**
 * Consome a vaga da conta da sessão na `rota` (resumo, faturas, dados, cancelamento e exclusão do painel). Limitador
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
    responderLimite(reply, resultado.excedida.pttl, resultado.excedida.janelaMs)
    return null
  }
  return resultado
}

const inteiro = (valor) => Number.isSafeInteger(valor)

/**
 * `consumir(regras)`: `regras` = `[{ rota, tipo: 'ip' | 'ip48' | 'email' | 'conta' | 'global', valor, limite?, janelaMs? }]`
 * (`ip48`: o `valor` é o IP, reduzido ao /48; IPv4 lança)
 * (padrões: `LIMITES[rota][tipo]` e a janela da rota, `janelaDe`), em ordem. Devolve
 * `{ excedida: null, contagens }` ou `{ excedida: { indice, regra, contagem, pttl, janelaMs } }`
 * (índice a partir de 0). Resposta do
 * script fora do formato lança. `limpar(rota, tipo, valor)` apaga a chave.
 */
export function criarLimitador({ redis, prefixo, segredo }) {
  function chave(rota, tipo, valor) {
    let normalizado
    if (tipo === 'email') normalizado = normalizarEmail(valor)
    else if (tipo === 'conta' || tipo === 'global') normalizado = String(valor)
    else if (tipo === 'ip48') {
      normalizado = prefixoIpv6De48(valor)
      if (normalizado === null) throw new Error('IPv4 sem prefixo /48 no limitador')
    } else normalizado = normalizarIp(valor)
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
      const janelas = regras.map(janelaDe)
      const argumentos = limites.flatMap((limite, i) => [limite, janelas[i]])
      const resposta = await redis.eval(SCRIPT_CONSUMIR, chaves.length, ...chaves, ...argumentos)
      if (!Array.isArray(resposta) || !resposta.every(inteiro)) throw new Error('resposta inválida do limitador')
      const [indice, ...resto] = resposta
      if (indice === 0 && resto.length === regras.length) return { excedida: null, contagens: resto }
      if (indice >= 1 && indice <= regras.length && resto.length === 2 && resto[0] > limites[indice - 1]) {
        const regra = regras[indice - 1]
        return { excedida: { indice: indice - 1, regra, contagem: resto[0], pttl: resto[1], janelaMs: janelas[indice - 1] } }
      }
      throw new Error('resposta inválida do limitador')
    },

    async limpar(rota, tipo, valor) {
      await redis.del(chave(rota, tipo, valor))
    }
  }
}
