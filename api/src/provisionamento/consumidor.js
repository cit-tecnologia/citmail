// Consumidores do provisionamento (CIT-68): `provisionamento_conta` (`pedido_pago`),
// `provisionamento_titular` (`conta_titular_criada`, a retomada do pedido que esperava o titular),
// `provisionamento_dominio` (`dominio_registrado`, todos os domínios novos do pedido registrados; CIT-472) e
// `provisionamento_liberado` (`pedido_liberado`, retenção por estorno ou contestação tirada pela equipe; CIT-481).
// Dentro da transação do `processarEvento` só leem o pedido, avaliam a elegibilidade e enfileiram o
// job `provisionar_pedido` (`jobId` `provisionar-<pedidoId>`, deduplicado pelo BullMQ): nenhuma chamada
// à Skymail aqui. Fatura retida ou titular ausente: só log (o webhook já alertou).
// Registrados só com `CITMAIL_SERVICO_EMAIL_HABILITADO` (`consumidoresDoAmbiente`).
import { UnrecoverableError } from 'bullmq'
import { comPrazo } from '../fila/prazo.js'
import { ESTADOS_DO_JOB, JOB_PROVISIONAMENTO } from './job.js'
import { lerPedidoParaProvisionar, motivoInelegivel } from './repositorio.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const EVENTOS_DO_PEDIDO = new Set(['pedido_pago', 'dominio_registrado', 'pedido_liberado'])

// Esses trazem o pedido no agregado; `conta_titular_criada`, no payload.
function pedidoDoEvento(evento) {
  if (EVENTOS_DO_PEDIDO.has(evento.nome)) {
    if (evento.agregado_tipo !== 'pedido') throw new UnrecoverableError('agregado do evento não é pedido')
    if (evento.payload?.pedidoId !== evento.agregado_id) throw new UnrecoverableError('pedidoId diverge do agregado')
    return evento.agregado_id
  }
  return evento.payload?.pedidoId
}

/**
 * Registro `{ provisionamento_conta, provisionamento_titular, provisionamento_dominio, provisionamento_liberado }` no formato de `consumidoresPadrao`.
 * @param {{ filas: { jobs: { add: Function } } }} deps as filas do publicador (falha rápida)
 */
export function criarConsumidoresProvisionamento({ filas }) {
  async function tratar({ cliente, evento, log }) {
    const pedidoId = pedidoDoEvento(evento)
    if (typeof pedidoId !== 'string' || !UUID.test(pedidoId)) {
      log.info({ eventoId: evento.id }, 'evento sem pedido: provisionamento não enfileirado')
      return
    }
    // Com domínio novo, quem enfileira é o `dominio_registrado`, emitido em toda ida a `pago`.
    if (evento.nome === 'pedido_pago' && evento.payload?.temDominioNovo === true) {
      log.info({ pedidoId, motivo: 'dominio_novo' }, 'provisionamento não enfileirado')
      return
    }
    // A liberação também retoma o pedido que falhou antes ou durante a retenção.
    const estados = evento.nome === 'pedido_liberado' ? ESTADOS_DO_JOB : ['pago']
    const motivo = motivoInelegivel(await lerPedidoParaProvisionar(cliente, pedidoId), estados)
    if (motivo) {
      log.info({ pedidoId, motivo }, 'provisionamento não enfileirado')
      return
    }
    // `removeOnComplete`: job concluído não segura o `jobId` (a retomada pelo titular enfileira de novo);
    // o falho fica retido (30 dias) para o `job.retry()`.
    const jobId = `provisionar-${pedidoId}`
    const anterior = await comPrazo(filas.jobs.getJob(jobId))
    if (anterior && (await comPrazo(anterior.getState())) === 'failed') {
      // Job falho com o pedido ainda em `pago`: o `add` com o mesmo `jobId` seria ignorado em silêncio. O retry é
      // seguro: o job relê o pedido sob a trava e consulta a Skymail antes de criar.
      await comPrazo(anterior.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true }))
      log.info({ pedidoId }, 'provisionamento falho reenfileirado')
      return
    }
    await comPrazo(filas.jobs.add(JOB_PROVISIONAMENTO, { pedidoId }, { jobId, removeOnComplete: true }))
    log.info({ pedidoId }, 'provisionamento enfileirado')
  }

  return Object.freeze({
    provisionamento_conta: { eventos: ['pedido_pago'], tratar },
    provisionamento_titular: { eventos: ['conta_titular_criada'], tratar },
    provisionamento_dominio: { eventos: ['dominio_registrado'], tratar },
    provisionamento_liberado: { eventos: ['pedido_liberado'], tratar }
  })
}
