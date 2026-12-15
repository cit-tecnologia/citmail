// Varredura da inadimplência no worker (CIT-79), no molde de `dns/laco-verificacao.js`: a cada intervalo, o grupo
// prioritário (novas em atraso além da tolerância, contas com marca das caixas e suspensas com pendência resolvida
// depois da última conferência; até `LIMITE_VARREDURA`) e o rodízio das suspensas sem revisão nas últimas 24 h (até
// `LIMITE_REVISAO_SUSPENSAS`, sem tirar vaga das novas) → `addBulk` de `ajustar_inadimplencia` com `jobId`
// `inadimplencia-<contaId>`. A varredura não chama o Asaas nem alerta; nada é marcado (o job grava
// `conferida_em` e `tentada_em`). Fila fora → o próximo ciclo tenta. Também a montagem no worker (`montarInadimplencia`).
import { comPrazo } from '../fila/prazo.js'
import { criarHandlerInadimplencia, JOB_INADIMPLENCIA } from './job.js'
import { buscarPrioritarias, buscarSuspensasParaRevisao } from './repositorio.js'
import {
  INTERVALO_PADRAO_MS, LIMITE_REVISAO_SUSPENSAS, LIMITE_VARREDURA, TOLERANCIA_PADRAO_DIAS
} from './vocabulario.js'

/**
 * Um ciclo: enfileira o grupo prioritário e o rodízio. Nunca lança: falha do banco ou da fila vai ao log.
 * @param {{ pool: object, filas: { jobs: { addBulk: Function } }, log: object, relogio?: () => number,
 *   toleranciaDias?: number }} deps
 * @returns {Promise<{ enfileirados: number, prioritarias: number, suspensas: number, erro?: string }>}
 */
export async function executarCicloInadimplencia({
  pool, filas, log, relogio = Date.now, toleranciaDias = TOLERANCIA_PADRAO_DIAS
}) {
  try {
    const instante = new Date(relogio()).toISOString()
    const prioritarias = await buscarPrioritarias(pool, { instante, toleranciaDias, limite: LIMITE_VARREDURA })
    const suspensas = await buscarSuspensasParaRevisao(pool, {
      instante, excluir: prioritarias, limite: LIMITE_REVISAO_SUSPENSAS
    })
    const ids = [...prioritarias, ...suspensas]
    if (ids.length > 0) {
      await comPrazo(filas.jobs.addBulk(ids.map((contaId) => ({
        name: JOB_INADIMPLENCIA,
        data: { contaId },
        opts: { jobId: `inadimplencia-${contaId}`, removeOnComplete: true, removeOnFail: true }
      }))))
    }
    return { enfileirados: ids.length, prioritarias: prioritarias.length, suspensas: suspensas.length }
  } catch (err) {
    // Erro do ioredis traz host e porta, e o do `pg` pode repetir valores: só nome e código.
    log.warn({ erro: err?.name, codigo: err?.code }, 'ciclo da inadimplência falhou')
    return { enfileirados: 0, prioritarias: 0, suspensas: 0, erro: err?.name ?? 'Error' }
  }
}

/**
 * Inicia o laço: um ciclo logo ao iniciar e os seguintes a cada `intervaloMs` depois do fim do anterior.
 * `close()` cancela o próximo ciclo e espera o que estiver em curso.
 * @returns {{ close: () => Promise<void> }}
 */
export function iniciarVarreduraInadimplencia({
  pool, filas, log, intervaloMs = INTERVALO_PADRAO_MS, relogio = Date.now, toleranciaDias, aoCiclo
}) {
  let parado = false
  let timer
  let emCurso = null

  async function rodar() {
    // O ciclo roda antes: `aoCiclo?.(await ...)` não avaliaria o argumento sem `aoCiclo`.
    const resultado = await executarCicloInadimplencia({ pool, filas, log, relogio, toleranciaDias })
    aoCiclo?.(resultado)
  }

  function agendar(atrasoMs) {
    timer = setTimeout(() => {
      emCurso = rodar().catch(() => {}).finally(() => {
        emCurso = null
        if (!parado) agendar(intervaloMs)
      })
    }, atrasoMs)
  }

  agendar(0)
  log.info({ intervaloMs }, 'varredura da inadimplência iniciada')

  return {
    async close() {
      parado = true
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}

/**
 * Montagem no worker: com `config.inadimplenciaHabilitado`, o handler `ajustar_inadimplencia` e o laço; desligada,
 * `{ handlers: {}, iniciarLaco: null }`.
 * @param {{ config: object, pool: object, adaptador: object, asaas: object, trava: object, filas: object,
 *   log: object, relogio?: () => number, dormir?: (ms: number) => Promise<void> }} deps `filas`: as do publicador
 *   (alertas e o `addBulk` do laço); `relogio` (ms): o do handler e o do laço
 * @returns {{ handlers: Record<string, Function>, iniciarLaco: null | (() => { close: () => Promise<void> }) }}
 */
export function montarInadimplencia({ config, pool, adaptador, asaas, trava, filas, log, relogio = Date.now, dormir }) {
  if (!config.inadimplenciaHabilitado) return { handlers: {}, iniciarLaco: null }
  const handler = criarHandlerInadimplencia({
    pool, adaptador, asaas, trava, filas, log, config, relogio, ...(dormir ? { dormir } : {})
  })
  return {
    handlers: { [JOB_INADIMPLENCIA]: handler },
    iniciarLaco: () => iniciarVarreduraInadimplencia({
      pool, filas, log, intervaloMs: config.inadimplenciaIntervaloMs, relogio, toleranciaDias: config.inadimplenciaToleranciaDias
    })
  }
}
