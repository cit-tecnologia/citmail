// Consumidores dos e-mails de DNS (CIT-75): `email_dns_instrucoes` pede o `dns_instrucoes` a cada
// `dns_processado` e `email_dominio_verificado` pede o `dominio_verificado` a cada `dominio_verificado`,
// na transação do outbox. Chaves por fato (pedido e item de domínio), não por evento: cobrem o
// reprocessamento e um segundo evento do mesmo fato. Estado DNS, pedido e destinatário são
// conferidos no envio (`carregar` dos modelos), não aqui; o payload só valida o evento.
import { UnrecoverableError } from 'bullmq'
import { solicitarEmail } from './servico.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function pedidoDoEvento(evento) {
  const pedidoId = evento.agregado_id
  if (evento.agregado_tipo !== 'pedido') throw new UnrecoverableError('agregado do evento não é pedido')
  if (typeof pedidoId !== 'string' || !UUID.test(pedidoId)) throw new UnrecoverableError('pedidoId inválido')
  if (evento.payload?.pedidoId !== pedidoId) throw new UnrecoverableError('pedidoId diverge do agregado')
  return pedidoId
}

export const emailDnsInstrucoes = {
  eventos: ['dns_processado'],
  async tratar({ cliente, evento, log }) {
    const pedidoId = pedidoDoEvento(evento)
    const { id: envioId, criado } = await solicitarEmail(cliente, {
      eventoId: evento.id,
      chaveIdempotencia: `dns_instrucoes-${pedidoId}`,
      modelo: 'dns_instrucoes',
      refs: { pedidoId }
    })
    log.info({ pedidoId, envioId, criado }, 'e-mail de instruções de DNS solicitado')
  }
}

export const emailDominioVerificado = {
  eventos: ['dominio_verificado'],
  async tratar({ cliente, evento, log }) {
    const pedidoId = pedidoDoEvento(evento)
    const dominioItemId = evento.payload.dominioItemId
    if (typeof dominioItemId !== 'string' || !UUID.test(dominioItemId)) throw new UnrecoverableError('dominioItemId inválido')
    const { id: envioId, criado } = await solicitarEmail(cliente, {
      eventoId: evento.id,
      chaveIdempotencia: `dominio_verificado-${dominioItemId}`,
      modelo: 'dominio_verificado',
      refs: { pedidoId, dominioItemId }
    })
    log.info({ pedidoId, dominioItemId, envioId, criado }, 'e-mail de domínio verificado solicitado')
  }
}
