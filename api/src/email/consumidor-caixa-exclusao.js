// Consumidor `email_caixa_exclusao_solicitada` (CIT-85): para cada `caixa_exclusao_solicitada`, pede na transação do outbox o
// aviso ao titular, com `refs = { operacaoId, contaId }` e chave por operação. O endereço é lido no envio. Registrado só com
// `PAINEL_HABILITADO` (`consumidoresDoAmbiente`). Loga só ids.
import { UnrecoverableError } from 'bullmq'
import { UUID } from '../senhas/servico.js'
import { solicitarEmail } from './servico.js'

export const emailCaixaExclusaoSolicitada = {
  eventos: ['caixa_exclusao_solicitada'],
  async tratar({ cliente, evento, log }) {
    const contaId = evento.agregado_id
    const operacaoId = evento.payload?.operacaoId
    if (evento.agregado_tipo !== 'conta_titular') throw new UnrecoverableError('agregado do evento não é conta_titular')
    if (typeof contaId !== 'string' || !UUID.test(contaId)) throw new UnrecoverableError('contaId inválido')
    if (evento.payload?.contaId !== contaId) throw new UnrecoverableError('contaId diverge do agregado')
    if (typeof operacaoId !== 'string' || !UUID.test(operacaoId)) throw new UnrecoverableError('operacaoId inválido')
    const { id: envioId, criado } = await solicitarEmail(cliente, {
      eventoId: evento.id,
      chaveIdempotencia: `caixa_exclusao_solicitada-${operacaoId}`,
      modelo: 'caixa_exclusao_solicitada',
      refs: { operacaoId, contaId }
    })
    log.info({ contaId, operacaoId, envioId, criado }, 'e-mail da exclusão de caixa pedido')
  }
}
