// Monitor de disponibilidade (CIT-96, ADR 0011): checa os alvos, abre e fecha incidentes e calcula o
// percentual do mês. Só imports `node:` (roda no Actions com `node` puro, sem `npm ci`); `fetch`, `agora`,
// o envio do alerta e a espera entre as checagens entram por injeção.

const LIMITE_MS = 10000
const MINUTO_MS = 60000

// Código da falha, em lista fechada: `http_<status>`, `timeout`, `rede` ou `corpo_invalido`.
const falha = (codigo) => ({ ok: false, codigo })

/**
 * Checa um alvo `{ tipo: 'api' | 'landing', url }`. API: 200 e corpo com `status` e `banco` `ok`.
 * Landing: 200 e `content-type` HTML. Devolve `{ ok: true }` ou `{ ok: false, codigo }`; nunca lança.
 */
export async function checarAlvo(alvo, { fetch = globalThis.fetch, timeoutMs = LIMITE_MS } = {}) {
  let resposta
  try {
    resposta = await fetch(alvo.url, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    return falha(err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'rede')
  }
  try {
    if (resposta.status !== 200) {
      resposta.body?.cancel?.().catch(() => {})
      return falha(`http_${resposta.status}`)
    }
    if (alvo.tipo === 'landing') {
      resposta.body?.cancel?.().catch(() => {})
      return /^text\/html\b/i.test(resposta.headers.get('content-type') ?? '') ? { ok: true } : falha('corpo_invalido')
    }
    const corpo = JSON.parse(await resposta.text())
    return corpo?.status === 'ok' && corpo?.banco === 'ok' ? { ok: true } : falha('corpo_invalido')
  } catch (err) {
    // Corpo cortado no meio por timeout ou rede; JSON inválido.
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return falha('timeout')
    return falha(err instanceof SyntaxError ? 'corpo_invalido' : 'rede')
  }
}

const esperarMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Checa cada alvo `{ nome, tipo, ambiente, url, urlSimulada? }` e aplica as transições sobre
 * `estado = { incidentes: { [nome]: { inicio, codigo, simulado } } }`:
 * - normal → fora: 2 checagens seguidas com falha (a 2ª após `intervaloMs`) abrem o incidente e alertam uma vez;
 * - fora → fora: sem alerta (uma checagem só);
 * - fora → normal: 1 checagem boa fecha o incidente e alerta a normalização.
 * `simular` é o nome do alvo cujo caminho é trocado por `urlSimulada`; o incidente dele leva `simulado: true`.
 * Se o alerta falha, o alvo mantém o estado anterior (a próxima execução tenta de novo) e a transição leva
 * `alertaFalhou: true`.
 * Devolve `{ estado, transicoes, resultados }`.
 */
export async function executarMonitor({
  alvos, fetch = globalThis.fetch, enviarAlerta, estado = { incidentes: {} }, agora = () => new Date(),
  intervaloMs = 30000, simular = null, timeoutMs = LIMITE_MS, esperar = esperarMs
}) {
  const hora = () => new Date(typeof agora === 'function' ? agora() : agora)
  const incidentes = { ...(estado.incidentes ?? {}) }
  const transicoes = []
  const resultados = []

  for (const alvo of alvos) {
    const simulado = simular === alvo.nome
    const url = simulado && alvo.urlSimulada ? alvo.urlSimulada : alvo.url
    const checar = () => checarAlvo({ tipo: alvo.tipo, url }, { fetch, timeoutMs })
    const aberto = incidentes[alvo.nome]

    let resultado = await checar()
    if (!resultado.ok && !aberto) {
      if (intervaloMs > 0) await esperar(intervaloMs)
      resultado = await checar()
    }
    const agoraAlvo = hora()
    const dados = { tipo: 'disponibilidade', alvo: alvo.tipo, ambiente: alvo.ambiente }
    let transicao = null

    if (!resultado.ok && !aberto) {
      transicao = { alvo: alvo.nome, evento: 'fora', em: agoraAlvo.toISOString(), codigo: resultado.codigo, minutos: 0, simulado }
      dados.estado = 'fora'
    } else if (resultado.ok && aberto) {
      const minutos = Math.max(0, Math.floor((agoraAlvo - new Date(aberto.inicio)) / MINUTO_MS))
      transicao = { alvo: alvo.nome, evento: 'normalizado', em: agoraAlvo.toISOString(), codigo: aberto.codigo, minutos, simulado: aberto.simulado === true }
      dados.estado = 'normalizado'
    }

    if (transicao) {
      Object.assign(dados, { codigo: transicao.codigo, minutos: transicao.minutos, simulado: transicao.simulado })
      try {
        await enviarAlerta(dados)
        if (transicao.evento === 'fora') incidentes[alvo.nome] = { inicio: transicao.em, codigo: transicao.codigo, simulado }
        else delete incidentes[alvo.nome]
      } catch {
        transicao.alertaFalhou = true
      }
      transicoes.push(transicao)
    }
    resultados.push({ alvo: alvo.nome, ok: resultado.ok, codigo: resultado.ok ? null : resultado.codigo, fora: Boolean(incidentes[alvo.nome]) })
  }
  return { estado: { incidentes }, transicoes, resultados }
}

// Incidentes `{ alvo, inicio, fim, simulado }` a partir do histórico. Aceita registros de transição
// (`evento` `fora` abre, `normalizado` fecha) e registros já no formato de incidente (`inicio`, `fim`).
function incidentesDoHistorico(historico) {
  const incidentes = []
  const abertos = new Map()
  const ordenado = [...historico].sort((a, b) => String(a.em ?? a.inicio).localeCompare(String(b.em ?? b.inicio)))
  for (const reg of ordenado) {
    if (reg.inicio) {
      incidentes.push({ alvo: reg.alvo, inicio: new Date(reg.inicio), fim: reg.fim ? new Date(reg.fim) : null, simulado: reg.simulado === true })
    } else if (reg.evento === 'fora') {
      abertos.set(reg.alvo, { alvo: reg.alvo, inicio: new Date(reg.em), fim: null, simulado: reg.simulado === true })
      incidentes.push(abertos.get(reg.alvo))
    } else if (reg.evento === 'normalizado') {
      const aberto = abertos.get(reg.alvo)
      if (aberto) {
        aberto.fim = new Date(reg.em)
        if (reg.simulado === true) aberto.simulado = true
      }
      abertos.delete(reg.alvo)
    }
  }
  return incidentes
}

/**
 * Percentual do mês (UTC, `mes` `AAAA-MM`) do `alvo` (todos, se omitido): 1 − queda / tempo decorrido do mês,
 * formatado como `99,50%`. Incidente aberto conta até `agora`; o que cruza a virada conta só a parte do mês;
 * `simulado: true` (no `fora` ou no `normalizado` do incidente) fica de fora. Lacuna de medição não é detectada (ADR 0011).
 */
export function calcularDisponibilidade(historico, { mes, agora = new Date(), alvo } = {}) {
  const [ano, m] = mes.split('-').map(Number)
  const inicioMes = Date.UTC(ano, m - 1, 1)
  const fimMes = Date.UTC(ano, m, 1)
  const limite = Math.min(new Date(agora).getTime(), fimMes)
  const decorrido = limite - inicioMes
  if (decorrido <= 0) return '100,00%'
  let queda = 0
  for (const inc of incidentesDoHistorico(historico)) {
    if (inc.simulado || (alvo && inc.alvo !== alvo)) continue
    const de = Math.max(inc.inicio.getTime(), inicioMes)
    const ate = Math.min(inc.fim ? inc.fim.getTime() : limite, limite)
    if (ate > de) queda += ate - de
  }
  const pct = Math.max(0, (1 - queda / decorrido) * 100)
  return `${pct.toFixed(2).replace('.', ',')}%`
}
