// Consumidor do e-mail de conta ativada (CIT-227): `email_conta_ativada` pede o `conta_ativada` a cada
// `conta_ativada`, na transação do outbox. Chave por fato (pedido), não por evento: cobre o reprocessamento e um
// segundo evento do mesmo pedido. Estado do pedido, caixas e destinatário são conferidos no envio (`carregar`).
import { UnrecoverableError } from 'bullmq'
import { solicitarEmail } from './servico.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const emailContaAtivada = {
  eventos: ['conta_ativada'],
  async tratar({ cliente, evento, log }) {
    const pedidoId = evento.agregado_id
    if (evento.agregado_tipo !== 'pedido') throw new UnrecoverableError('agregado do evento não é pedido')
    if (typeof pedidoId !== 'string' || !UUID.test(pedidoId)) throw new UnrecoverableError('pedidoId inválido')
    if (evento.payload?.pedidoId !== pedidoId) throw new UnrecoverableError('pedidoId diverge do agregado')
    const { id: envioId, criado } = await solicitarEmail(cliente, {
      eventoId: evento.id,
      chaveIdempotencia: `conta_ativada-${pedidoId}`,
      modelo: 'conta_ativada',
      refs: { pedidoId }
    })
    log.info({ pedidoId, envioId, criado }, 'e-mail de conta ativada solicitado')
  }
}
