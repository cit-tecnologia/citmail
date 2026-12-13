// Consumidor `dns_dominio` (CIT-333): a cada `conta_ativada`, enfileira o job `configurar_dns` (`jobId`
// `dns-<pedidoId>`, deduplicado pelo BullMQ) dentro da transação do `processarEvento`. Nenhuma chamada à
// Skymail aqui: a elegibilidade é do job, que relê o banco. Registrado só com `CITMAIL_DNS_HABILITADO`
// (`consumidoresDoAmbiente`).
import { UnrecoverableError } from 'bullmq'
import { comPrazo } from '../fila/prazo.js'
import { JOB_DNS } from './job.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Registro `{ dns_dominio }` no formato de `consumidoresPadrao`.
 * @param {{ filas: { jobs: { add: Function } } }} deps as filas do publicador (falha rápida)
 */
export function criarConsumidoresDns({ filas }) {
  async function tratar({ evento, log }) {
    if (evento.agregado_tipo !== 'pedido') throw new UnrecoverableError('agregado do evento não é pedido')
    const pedidoId = evento.agregado_id
    if (typeof pedidoId !== 'string' || !UUID.test(pedidoId) || evento.payload?.pedidoId !== pedidoId) {
      throw new UnrecoverableError('pedidoId diverge do agregado')
    }
    // `removeOnComplete`: job concluído não segura o `jobId`; o falho fica retido para o `job.retry()`.
    await comPrazo(filas.jobs.add(JOB_DNS, { pedidoId }, { jobId: `dns-${pedidoId}`, removeOnComplete: true }))
    log.info({ pedidoId }, 'dns enfileirado')
  }

  return Object.freeze({ dns_dominio: { eventos: ['conta_ativada'], tratar } })
}
