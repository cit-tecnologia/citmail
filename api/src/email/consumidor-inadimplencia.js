// Consumidores dos e-mails da inadimplência (CIT-80): `email_conta_suspensa` pede o `conta_suspensa` a cada
// `conta_suspensa` e `email_conta_reativada` pede o `conta_reativada` a cada `conta_reativada`, na transação
// do outbox. Chaves por fato (conta e `suspensaEm`), não por evento: cobrem o reprocessamento e um segundo
// evento do mesmo fato, e cada ciclo suspende → reativa → suspende gera chaves novas. `suspensaEm` só em ISO
// canônico (o `toISOString()` do emissor) e gravado nos `refs` em ms inteiro (`refs` não aceita `:` nem `.`).
// Estado da conta, cobrança e destinatário são conferidos no envio (`carregar` dos modelos), não aqui.
import { UnrecoverableError } from 'bullmq'
import { solicitarEmail } from './servico.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COBRANCA = /^[A-Za-z0-9_]{1,64}$/

function contaDoEvento(evento) {
  const contaId = evento.agregado_id
  if (evento.agregado_tipo !== 'conta_titular') throw new UnrecoverableError('agregado do evento não é conta_titular')
  if (typeof contaId !== 'string' || !UUID.test(contaId)) throw new UnrecoverableError('contaId inválido')
  if (evento.payload?.contaId !== contaId) throw new UnrecoverableError('contaId diverge do agregado')
  return contaId
}

// ISO canônico → ms inteiro; outro formato (sem milissegundos, com fuso) → `UnrecoverableError`.
function suspensaEmDoEvento(evento) {
  const valor = evento.payload.suspensaEm
  const ms = typeof valor === 'string' ? Date.parse(valor) : NaN
  if (!Number.isSafeInteger(ms) || new Date(ms).toISOString() !== valor) throw new UnrecoverableError('suspensaEm inválido')
  return ms
}

export const emailContaSuspensa = {
  eventos: ['conta_suspensa'],
  async tratar({ cliente, evento, log }) {
    const contaId = contaDoEvento(evento)
    const suspensaEm = suspensaEmDoEvento(evento)
    const cobrancaAsaasId = evento.payload.cobrancaAsaasId
    if (typeof cobrancaAsaasId !== 'string' || !COBRANCA.test(cobrancaAsaasId)) {
      throw new UnrecoverableError('cobrancaAsaasId inválido')
    }
    const { id: envioId, criado } = await solicitarEmail(cliente, {
      eventoId: evento.id,
      chaveIdempotencia: `conta_suspensa-${contaId}-${suspensaEm}`,
      modelo: 'conta_suspensa',
      refs: { contaId, cobrancaAsaasId, suspensaEm }
    })
    log.info({ contaId, envioId, criado }, 'e-mail de conta suspensa solicitado')
  }
}

export const emailContaReativada = {
  eventos: ['conta_reativada'],
  async tratar({ cliente, evento, log }) {
    const contaId = contaDoEvento(evento)
    const suspensaEm = suspensaEmDoEvento(evento)
    // `cobrancaAsaasId` fica fora dos `refs`: pode vir null (reativação sem a cobrança da suspensão), e o
    // modelo não o usa.
    const { id: envioId, criado } = await solicitarEmail(cliente, {
      eventoId: evento.id,
      chaveIdempotencia: `conta_reativada-${contaId}-${suspensaEm}`,
      modelo: 'conta_reativada',
      refs: { contaId, suspensaEm }
    })
    log.info({ contaId, envioId, criado }, 'e-mail de conta reativada solicitado')
  }
}
