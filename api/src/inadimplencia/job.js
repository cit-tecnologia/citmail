// Job `ajustar_inadimplencia` (CIT-79): reconciliador único da suspensão e da reativação da caixa do titular
// (`contato@<domínio principal>` de cada pedido `ativo`, até `MAX_CAIXAS`). Sob a trava `inadimplencia` da
// conta, sem transação aberta durante o HTTP:
//   1. relê a conta e o estado operacional (`inadimplencia_conta`); menos de 30 s desde um efeito incerto →
//      adiado, sem HTTP;
//   2. baixa sem HTTP (conta ou assinatura cancelada, pedido fora de `ativo`) e releitura no Asaas de até
//      `MAX_PENDENCIAS` pendências `contas` abertas (`conferida_em NULLS FIRST`), gravadas numa transação curta;
//   3. ação pela tabela "situação → ação sobre a marca" (plano, P4): suspender (S), reafirmar `disabled`,
//      restaurar `active` (R) ou reativar (R com CAS da conta).
// Invariante da marca: `caixa_alvo IS NULL` ⇒ as caixas conhecidas batem com o estado da conta. A conta só fica
// `suspensa` depois de todas as caixas `disabled` e da 2ª releitura da cobrança (corrida → volta na mesma
// execução, com orçamento já reservado). No sentido `active`, a marca nunca é limpa em erro; no `disabled`, só a
// marca nascida nesta execução e com zero PUT aplicado ou incerto.
// Parada (molde da #68): irrecuperável, ou repetível na última tentativa (menos trava ocupada), grava
// `falha_codigo` por CAS e só então enfileira o alerta `inadimplencia`. Domínio, endereço e e-mail nunca vão a
// log, evento, auditoria, alerta, `job.data` ou banco.
import { randomUUID } from 'node:crypto'
import { UnrecoverableError } from 'bullmq'
import { ErroAsaas } from '../asaas/cliente.js'
import { registrarAuditoria } from '../auditoria/servico.js'
import { ATRASO_INCERTO_MS } from '../config.js'
import { registrarEvento } from '../eventos/servico.js'
import { comPrazo } from '../fila/prazo.js'
import {
  emTransacao, LOCAL_TITULAR, normalizarDominio, orcamentoChamadaMs, PIOR_CASO_BANCO_MS
} from '../provisionamento/job.js'
import { hmacRecurso } from '../provisionamento/repositorio.js'
import { classificarErro, InadimplenciaAdiada } from './erros.js'
import {
  assinaturasDaSuspensao, baixarSemReleitura, criarMarca, garantirEstadoConta, gravarCobrancaSuspensao, gravarIncerto,
  gravarReleitura, lerConta, lerDominiosAtivos, lerPendenciasAbertas, lerReservasCaixa, limparFalha, limparMarca,
  marcarContaConferida, marcarFalha, reativarConta, reescreverMarca, suspenderConta, tudoRelido
} from './repositorio.js'
import {
  FUSO, JOB_INADIMPLENCIA, MAX_CAIXAS, MAX_PENDENCIAS, STATUS_PAGO, STATUS_REMOVIDO, STATUS_VENCIDO
} from './vocabulario.js'

export { JOB_INADIMPLENCIA }

// Requisições no pior caso: Skymail = login + ida + volta da corrida; Asaas = 1ª releitura + 2ª da cobrança
// que suspende, mais uma espera de 429 do Asaas por execução (teto de 60 s).
export const CHAMADAS_SKYMAIL = 1 + 2 * MAX_CAIXAS
export const CHAMADAS_ASAAS = MAX_PENDENCIAS + 1
export const ESPERA_429_ASAAS_MAX_MS = 60000
export const ESPERA_429_ASAAS_PADRAO_MS = 2000
// Folga antes do TTL da trava: o `limite` das chamadas para aqui, longe do vencimento da trava.
export const FOLGA_MS = 60000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATA = /^\d{4}-\d{2}-\d{2}$/
const DIA_MS = 86400000

/** TTL da trava `inadimplencia`: Skymail (com as esperas de 429), Asaas, uma espera de 429 do Asaas, folga e banco. */
export function travaInadimplenciaMs(config) {
  return CHAMADAS_SKYMAIL * orcamentoChamadaMs(config) + CHAMADAS_ASAAS * config.asaasTimeoutMs +
    ESPERA_429_ASAAS_MAX_MS + FOLGA_MS + PIOR_CASO_BANCO_MS
}

/** Data local (`AAAA-MM-DD`) de São Paulo no instante (ms). */
export function dataLocal(instanteMs) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(instanteMs))
}

/** `vencimento + toleranciaDias <= hoje` (datas `AAAA-MM-DD`, dias corridos). */
export function alemDaTolerancia(vencimento, toleranciaDias, hoje) {
  const limite = new Date(Date.parse(`${vencimento}T00:00:00Z`) + toleranciaDias * DIA_MS).toISOString().slice(0, 10)
  return limite <= hoje
}

/** Assinatura vigente: `ativa`, ou `cancelamento_solicitado` com `encerra_em >= hoje`. */
export function assinaturaVigente({ estado, encerra_em: encerraEm }, hoje) {
  return estado === 'ativa' || (estado === 'cancelamento_solicitado' && typeof encerraEm === 'string' && encerraEm >= hoje)
}

/**
 * Handler da fila `jobs` para `ajustar_inadimplencia`.
 * @param {{ pool: import('pg').Pool, adaptador: object, asaas: object, trava: object, filas: { alertas: object },
 *   log: object, config: object, relogio?: () => number, dormir?: (ms: number) => Promise<void> }} deps
 *   `adaptador`: `criarAdaptadorSkymail`; `asaas`: `criarClienteAsaas` (`buscarPagamento`); `trava`: `criarTrava`;
 *   `config`: `carregarConfigWorker` com a flag ligada (`inadimplenciaToleranciaDias`, `asaasTimeoutMs`,
 *   `skymailLogSegredo`, `skymailTimeoutMs`, `skymailIntervaloMs`); `relogio`: ms (instante de cada execução,
 *   base dos 30 s e do orçamento); `dormir`: espera do 429 do Asaas.
 * @returns {(contexto: { log?: object, tentativa?: { feita: number, maxima: number } }, dados: { contaId: string })
 *   => Promise<void>}
 */
export function criarHandlerInadimplencia({
  pool, adaptador, asaas, trava, filas, log: logRaiz, config, relogio = Date.now,
  dormir = (ms) => new Promise((resolver) => setTimeout(resolver, ms))
}) {
  const ttl = travaInadimplenciaMs(config)
  const orcamento = orcamentoChamadaMs(config)
  const asaasMs = config.asaasTimeoutMs

  return async function ajustarInadimplencia({ log = logRaiz, tentativa } = {}, { contaId } = {}) {
    if (typeof contaId !== 'string' || !UUID.test(contaId)) throw new UnrecoverableError('contaId inválido')
    const contexto = { correlacaoId: log.bindings?.()?.reqId ?? randomUUID(), log }
    let token = null
    try {
      token = await trava.adquirir(contaId, ttl, 'inadimplencia')
      if (!token) throw new InadimplenciaAdiada('trava_ocupada')
      const limite = relogio() + ttl - FOLGA_MS - PIOR_CASO_BANCO_MS
      await ajustar({ contaId, contexto, limite, log, execucao: { usou429: false } })
      await limparFalha(pool, contaId)
    } catch (erro) {
      await parar({ erro, contaId, tentativa, log })
    } finally {
      if (token) {
        try {
          await trava.liberar(contaId, token, 'inadimplencia')
        } catch (err) {
          log.warn({ erro: err?.name, contaId }, 'falha ao liberar a trava da inadimplência')
        }
      }
    }
  }

  // Orçamento antes de cada PUT: `n` requisições da Skymail (com as esperas de 429) e `asaasExtra` ms do Asaas.
  function chamar(limite, n, fn, asaasExtra = 0) {
    if (relogio() + n * orcamento + asaasExtra > limite) throw new InadimplenciaAdiada('prazo')
    return fn()
  }

  // Releitura de uma cobrança: `{ resultado: 'paga'|'removida'|'vencida'|'outro', status, vencimento }`. 429: uma
  // espera (`Retry-After` ou 2 s, teto 60 s, dentro do `limite`) e uma repetição por execução, só se
  // `esperar429`; senão `limite` (repetível).
  async function lerCobranca(cobrancaAsaasId, { limite, execucao, esperar429 }) {
    for (;;) {
      if (relogio() + asaasMs > limite) throw new InadimplenciaAdiada('prazo')
      let pagamento
      try {
        pagamento = await asaas.buscarPagamento(cobrancaAsaasId)
      } catch (erro) {
        if (erro instanceof ErroAsaas && erro.tipo === 'nao_encontrado') return { resultado: 'removida', status: null }
        if (erro instanceof ErroAsaas && erro.status === 429) {
          const espera = erro.retryAfterMs ?? ESPERA_429_ASAAS_PADRAO_MS
          if (!esperar429 || execucao.usou429 || espera > ESPERA_429_ASAAS_MAX_MS || relogio() + espera + asaasMs > limite) {
            throw new InadimplenciaAdiada('limite')
          }
          execucao.usou429 = true
          await dormir(espera)
          continue
        }
        throw erro
      }
      const { status, dueDate } = pagamento
      const vencimento = typeof dueDate === 'string' && DATA.test(dueDate) ? dueDate : null
      if (STATUS_PAGO.includes(status)) return { resultado: 'paga', status, vencimento }
      if (status === STATUS_REMOVIDO) return { resultado: 'removida', status, vencimento }
      if (status === STATUS_VENCIDO) return { resultado: 'vencida', status, vencimento }
      return { resultado: 'outro', status, vencimento }
    }
  }

  // Caixas conhecidas: pedido `ativo` do cliente com domínio principal cuja reserva `caixa` (HMAC de
  // `contato@<domínio>`) é do próprio pedido e tem `post_enviado_em`. Endereços só em memória.
  async function caixasConhecidas(clienteId) {
    const candidatas = (await lerDominiosAtivos(pool, clienteId)).map(({ pedido_id: pedidoId, dominio }) => {
      const endereco = `${LOCAL_TITULAR}@${normalizarDominio(dominio)}`
      return { pedidoId, endereco, hmac: hmacRecurso(endereco, config.skymailLogSegredo) }
    })
    const reservas = await lerReservasCaixa(pool, candidatas.map((c) => c.hmac))
    const donos = new Map(reservas.map((r) => [r.recurso_hmac, r.pedido_id]))
    return candidatas.filter((c) => donos.get(c.hmac) === c.pedidoId).slice(0, MAX_CAIXAS).map((c) => c.endereco)
  }

  async function ajustar({ contaId, contexto, limite, log, execucao }) {
    const agora = relogio()
    const instante = new Date(agora).toISOString()
    const conta = await lerConta(pool, contaId)
    if (!conta) {
      log.info({ contaId, motivo: 'conta_inexistente' }, 'inadimplencia: nada a fazer')
      return
    }
    const marca = await garantirEstadoConta(pool, contaId)
    if (marca.incerto_em && agora - marca.incerto_em.getTime() < ATRASO_INCERTO_MS) {
      throw new InadimplenciaAdiada('aguardando_incerto')
    }
    const hoje = dataLocal(agora)
    const baixas = await baixarSemReleitura(pool, contaId, instante)
    if (baixas.length > 0) log.info({ contaId, baixas: baixas.map((b) => b.motivo) }, 'inadimplencia: pendências baixadas')
    if (conta.estado === 'cancelada') {
      // Linha 1: as caixas da conta cancelada são da #85.
      log.info({ contaId, motivo: 'conta_cancelada' }, 'inadimplencia: nada a fazer')
      return
    }

    const pendencias = await lerPendenciasAbertas(pool, contaId, MAX_PENDENCIAS)
    const relidas = []
    for (const pendencia of pendencias) {
      const leitura = await lerCobranca(pendencia.cobranca_asaas_id, { limite, execucao, esperar429: true })
      if (leitura.resultado === 'outro') log.info({ contaId, status: leitura.status }, 'inadimplencia: status não conta')
      relidas.push({ ...pendencia, ...leitura, vencimento: leitura.vencimento ?? pendencia.vencimento })
    }
    const relido = await emTransacao(pool, async (cliente) => {
      for (const p of relidas) await gravarReleitura(cliente, p, instante)
      await marcarContaConferida(cliente, contaId, instante)
      return tudoRelido(cliente, contaId, instante)
    })

    const vencidas = relidas.filter((p) => p.resultado === 'vencida')
    const devendo = vencidas
      .filter((p) => p.pedido_estado === 'ativo' && assinaturaVigente({ estado: p.assinatura_estado, encerra_em: p.encerra_em }, hoje) &&
        alemDaTolerancia(p.vencimento, config.inadimplenciaToleranciaDias, hoje))
      .sort((a, b) => (a.vencimento < b.vencimento ? -1 : a.vencimento > b.vencimento ? 1 : 0))
    const emAberto = vencidas.length > 0
    const caixas = await caixasConhecidas(conta.cliente_id)
    const comMarca = marca.caixa_alvo !== null
    const passo = { contaId, contexto, limite, log, execucao, caixas, agora, instante }

    if (conta.estado === 'ativa' || conta.estado === 'sem_senha') {
      if (devendo.length > 0 && caixas.length > 0) return suspender({ ...passo, marca, cobranca: devendo[0], modo: 'suspender' })
      if (devendo.length > 0) log.info({ contaId, motivo: 'sem_caixa' }, 'inadimplencia: suspensão sem caixa conhecida')
      if (comMarca) return restaurar({ ...passo, reativar: false })
      return
    }
    if (conta.estado !== 'suspensa') return
    const vigente = (await assinaturasDaSuspensao(pool, { clienteId: conta.cliente_id, cobrancaSuspensao: marca.cobranca_suspensao }))
      .some((a) => assinaturaVigente(a, hoje))
    if ((emAberto || !vigente) && comMarca) return suspender({ ...passo, marca, cobranca: null, modo: 'reafirmar' })
    if (emAberto) return
    if (!vigente) {
      log.info({ contaId, motivo: 'assinatura_encerrada' }, 'inadimplencia: conta continua suspensa')
      return
    }
    if (!relido) {
      // Sem job de continuação: o que faltou reler entra no próximo ciclo da varredura.
      log.info({ contaId, motivo: 'releitura_incompleta' }, 'inadimplencia: reativação adiada')
      return
    }
    return restaurar({ ...passo, reativar: true, cobrancaSuspensao: marca.cobranca_suspensao })
  }

  // S: sentido `disabled` (`suspender`: linha 2, com a 2ª releitura e o CAS da conta; `reafirmar`: linha 5).
  async function suspender({ contaId, contexto, limite, log, execucao, caixas, agora, instante, marca, cobranca, modo }) {
    const nascida = marca.caixa_alvo === null && (await criarMarca(pool, contaId, 'disabled', instante))
    if (!nascida) await reescreverMarca(pool, contaId, 'disabled', instante)
    let aplicados = 0
    try {
      for (let i = 0; i < caixas.length; i += 1) {
        // Reserva da volta: a ida restante, a 2ª releitura e todo o PUT `active` de uma corrida.
        const reserva = modo === 'suspender' ? caixas.length - i + caixas.length : caixas.length - i
        await chamar(limite, reserva, () => adaptador.suspenderCaixa({ endereco: caixas[i] }, contexto),
          modo === 'suspender' ? asaasMs : 0)
        aplicados += 1
      }
    } catch (erro) {
      if (classificarErro(erro).incerto) {
        await gravarIncerto(pool, contaId, instante)
      } else if (nascida && aplicados === 0) {
        // Com certeza não saiu (adiamento ou erro sem efeito incerto) e nenhum PUT foi aplicado: a marca desta
        // execução sai por CAS no instante. Marca herdada fica.
        await limparMarca(pool, contaId, 'disabled', instante)
      }
      throw erro
    }

    if (modo === 'reafirmar') {
      await limparMarca(pool, contaId, 'disabled', instante, { completo: true })
      log.info({ contaId, caixas: caixas.length }, 'inadimplencia: caixas reafirmadas disabled')
      return
    }
    // 2ª releitura sem a espera de 429 (repetível `limite`): a marca `disabled` fica e a próxima execução decide.
    const leitura = await lerCobranca(cobranca.cobranca_asaas_id, { limite, execucao, esperar429: false })
    if (leitura.resultado !== 'vencida') {
      await emTransacao(pool, (cliente) => gravarReleitura(cliente, { id: cobranca.id, ...leitura }, instante))
      log.info({ contaId, correlacaoId: contexto.correlacaoId, status: leitura.status }, 'inadimplencia: corrida revertida')
      return restaurar({ contaId, contexto, limite, log, execucao, caixas, agora, instante, reativar: false })
    }
    const suspensa = await emTransacao(pool, async (cliente) => {
      if (!(await suspenderConta(cliente, contaId, instante))) return false
      await gravarCobrancaSuspensao(cliente, contaId, cobranca.cobranca_asaas_id)
      await registrarEvento(cliente, {
        nome: 'conta_suspensa',
        agregado: { tipo: 'conta_titular', id: contaId },
        chaveIdempotencia: `conta_suspensa-${contaId}-${cobranca.cobranca_asaas_id}`,
        payload: { contaId, cobrancaAsaasId: cobranca.cobranca_asaas_id, motivo: 'inadimplencia' },
        requestId: contexto.correlacaoId
      })
      await registrarAuditoria(cliente, {
        autor: { tipo: 'sistema', id: null },
        acao: 'conta_suspensa',
        alvo: { tipo: 'conta', id: contaId },
        resultado: 'sucesso',
        ip: null,
        requestId: contexto.correlacaoId,
        detalhes: { motivo: 'inadimplencia', cobrancaAsaasId: cobranca.cobranca_asaas_id }
      })
      await limparMarca(cliente, contaId, 'disabled', instante, { completo: true })
      return true
    })
    log.info({ contaId, suspensa, caixas: caixas.length }, suspensa ? 'inadimplencia: conta suspensa' : 'inadimplencia: conta mudou antes da suspensão')
  }

  // R: sentido `active` (`reativar`: linha 9, com o CAS da conta; senão linha 3 ou volta da corrida). A marca
  // nunca é limpa em erro.
  async function restaurar({ contaId, contexto, limite, log, caixas, reativar, cobrancaSuspensao }) {
    const instante = new Date(relogio()).toISOString()
    await reescreverMarca(pool, contaId, 'active', instante)
    try {
      for (let i = 0; i < caixas.length; i += 1) {
        await chamar(limite, caixas.length - i, () => adaptador.reativarCaixa({ endereco: caixas[i] }, contexto))
      }
    } catch (erro) {
      if (classificarErro(erro).incerto) await gravarIncerto(pool, contaId, instante)
      throw erro
    }
    const resultado = await emTransacao(pool, async (cliente) => {
      if (reativar) {
        if (!(await reativarConta(cliente, contaId))) return 'conta_mudou'
        const cobranca = cobrancaSuspensao ?? 'sem_cobranca'
        await registrarEvento(cliente, {
          nome: 'conta_reativada',
          agregado: { tipo: 'conta_titular', id: contaId },
          chaveIdempotencia: `conta_reativada-${contaId}-${cobranca}`,
          payload: { contaId, cobrancaAsaasId: cobrancaSuspensao ?? null },
          requestId: contexto.correlacaoId
        })
        await registrarAuditoria(cliente, {
          autor: { tipo: 'sistema', id: null },
          acao: 'conta_reativada',
          alvo: { tipo: 'conta', id: contaId },
          resultado: 'sucesso',
          ip: null,
          requestId: contexto.correlacaoId,
          detalhes: { motivo: 'inadimplencia', cobrancaAsaasId: cobrancaSuspensao ?? null }
        })
      }
      await limparMarca(cliente, contaId, 'active', instante, { completo: true })
      return reativar ? 'reativada' : 'restaurada'
    })
    log.info({ contaId, resultado, caixas: caixas.length }, 'inadimplencia: caixas active')
  }

  // `jobId` com a tentativa e o instante: um `job.retry()` que pare de novo com outro código volta a alertar.
  async function enfileirarAlerta(contaId, codigo, sufixo, log) {
    try {
      await comPrazo(filas.alertas.add('inadimplencia', { tipo: 'inadimplencia', contaId, codigo },
        { jobId: `alerta-inadimplencia-${contaId}-${codigo}-${sufixo}` }))
    } catch (err) {
      log.error({ erro: err?.name, contaId, codigo }, 'alerta de inadimplência não enfileirado')
    }
  }

  // Irrecuperável, ou repetível na última tentativa (menos a trava ocupada, que só repete): CAS de `falha_codigo`
  // e, só se gravou, o alerta. A conta fica no estado de origem; a marca segue as regras de limpeza.
  async function parar({ erro, contaId, tentativa, log }) {
    const { repetivel, codigo } = classificarErro(erro)
    const ultima = tentativa !== undefined && tentativa.feita + 1 >= tentativa.maxima
    const travaOcupada = erro instanceof InadimplenciaAdiada && erro.code === 'trava_ocupada'
    if (repetivel && (!ultima || travaOcupada)) {
      if (erro instanceof InadimplenciaAdiada) log.info({ contaId, codigo: erro.code }, 'inadimplencia adiada')
      throw erro
    }
    log.warn({ contaId, codigo, erro: erro?.name, tipo: erro?.code ?? erro?.tipo }, 'inadimplencia parada')
    const instanteMs = relogio()
    let gravou = false
    try {
      gravou = await marcarFalha(pool, contaId, codigo, new Date(instanteMs).toISOString())
    } catch (err) {
      log.error({ erro: err?.name, codigo: err?.code, contaId }, 'falha da inadimplência não gravada')
    }
    if (gravou) await enfileirarAlerta(contaId, codigo, `${tentativa?.feita ?? 0}-${instanteMs}`, log)
    if (!repetivel) {
      const fim = new UnrecoverableError('inadimplencia')
      fim.code = codigo
      throw fim
    }
    throw erro
  }
}
