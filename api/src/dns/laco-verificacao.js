// Laço da verificação de DNS no worker (CIT-74), no molde de `dominios/laco.js`: a cada intervalo, SELECT dos
// domínios vencidos → `addBulk` de `verificar_dns` com `jobId` determinístico (`verificar-dns-<id>`). Nada é
// marcado: o estado vive no banco e o job grava `proxima_em` no início (fila fora → o próximo ciclo tenta).
// Também a montagem no worker (`montarVerificacaoDns`): handler e laço só com `CITMAIL_DNS_VERIFICACAO_HABILITADO`.
import { comPrazo } from '../fila/prazo.js'
import { criarHandlerVerificacaoDns, JOB_VERIFICAR_DNS } from './job-verificacao.js'
import { buscarVencidosVerificacao } from './repositorio.js'
import { criarResolvedorDns } from './resolvedor.js'

export const INTERVALO_VERIFICACAO_PADRAO_MS = 300000
export const LOTE_VERIFICACAO_DNS = 50

const instanteIso = (valor) => (valor instanceof Date ? valor : new Date(valor)).toISOString()

/**
 * Um ciclo: enfileira até `lote` vencidos (`proxima_em NULLS FIRST`). `agora`: Date ou ms. Lança em falha do
 * banco ou da fila (quem chama decide).
 * @returns {Promise<{ enfileirados: number }>}
 */
export async function executarCicloVerificacaoDns({ pool, filas, agora = () => new Date(), lote = LOTE_VERIFICACAO_DNS }) {
  const ids = await buscarVencidosVerificacao(pool, instanteIso(agora()), lote)
  if (ids.length > 0) {
    await comPrazo(filas.jobs.addBulk(ids.map((dominioItemId) => ({
      name: JOB_VERIFICAR_DNS,
      data: { dominioItemId },
      opts: { jobId: `verificar-dns-${dominioItemId}`, removeOnComplete: true, removeOnFail: true }
    }))))
  }
  return { enfileirados: ids.length }
}

/**
 * Inicia o laço: um ciclo logo ao iniciar e os seguintes a cada `intervaloMs` depois do fim do anterior.
 * `close()` cancela o próximo ciclo e espera o que estiver em curso.
 * @returns {{ close: () => Promise<void> }}
 */
export function iniciarVerificacaoDns({
  pool, filas, log, intervaloMs = INTERVALO_VERIFICACAO_PADRAO_MS, agora, lote = LOTE_VERIFICACAO_DNS, aoCiclo
}) {
  let parado = false
  let timer
  let emCurso = null

  async function rodar() {
    try {
      // O ciclo fica fora da chamada opcional: `aoCiclo?.(await ...)` não avalia o argumento sem `aoCiclo` (o worker
      // não passa) e o laço nunca enfileiraria nada.
      const resultado = await executarCicloVerificacaoDns({ pool, filas, agora, lote })
      aoCiclo?.(resultado)
    } catch (err) {
      // Erro do ioredis traz host e porta, e o do `pg` pode repetir valores: só nome e código.
      log.warn({ erro: err?.name, codigo: err?.code }, 'ciclo da verificação de dns falhou')
    }
  }

  function agendar(atrasoMs) {
    timer = setTimeout(() => {
      emCurso = rodar().finally(() => {
        emCurso = null
        if (!parado) agendar(intervaloMs)
      })
    }, atrasoMs)
  }

  agendar(0)
  log.info({ intervaloMs }, 'verificação de dns iniciada')

  return {
    async close() {
      parado = true
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}

/**
 * Montagem no worker: com `config.dnsVerificacaoHabilitado`, o handler `verificar_dns` e o laço; desligada,
 * `{ handlers: {}, iniciarLaco: null }`.
 * @param {{ config: object, pool: object, adaptador: object, trava: object, filas: object, log: object,
 *   resolvedor?: object, relogio?: () => number }} deps `filas`: as do publicador (alertas e o `addBulk` do laço);
 *   `relogio` (ms, padrão `Date.now`): o do handler e o do laço
 * @returns {{ handlers: Record<string, Function>, iniciarLaco: null | (() => { close: () => Promise<void> }) }}
 */
export function montarVerificacaoDns({ config, pool, adaptador, trava, filas, log, resolvedor, relogio = Date.now }) {
  if (!config.dnsVerificacaoHabilitado) return { handlers: {}, iniciarLaco: null }
  const handler = criarHandlerVerificacaoDns({
    pool, adaptador, trava, filas, log, config, relogio, resolvedor: resolvedor ?? criarResolvedorDns()
  })
  return {
    handlers: { [JOB_VERIFICAR_DNS]: handler },
    // O laço lê o mesmo relógio do handler (ms): o "vencido" do SELECT e o `proxima_em` gravado batem.
    iniciarLaco: () => iniciarVerificacaoDns({ pool, filas, log, intervaloMs: config.dnsVerificacaoIntervaloMs, agora: () => relogio() })
  }
}
