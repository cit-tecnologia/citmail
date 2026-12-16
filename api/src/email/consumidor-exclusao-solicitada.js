// Consumidor `email_exclusao_solicitada` (CIT-101, D14): para cada `exclusao_dados_solicitada`,
// pede na transação do outbox o e-mail de recebimento ao titular com `refs = { solicitacaoId,
// contaId }` e chave por solicitação (evento repetido ou reemitido não gera 2º e-mail). Não relê a
// solicitação: o `carregar` do modelo lê no envio, conferindo a conta. Registrado só com
// `PAINEL_HABILITADO` (`consumidoresDoAmbiente`). Loga só ids.
import { UnrecoverableError } from 'bullmq'
import { UUID } from '../senhas/servico.js'
import { solicitarEmail } from './servico.js'

export const emailExclusaoSolicitada = {
  eventos: ['exclusao_dados_solicitada'],
  async tratar({ cliente, evento, log }) {
    const contaId = evento.agregado_id
    const solicitacaoId = evento.payload?.solicitacaoId
    if (evento.agregado_tipo !== 'conta_titular') throw new UnrecoverableError('agregado do evento não é conta_titular')
    if (typeof contaId !== 'string' || !UUID.test(contaId)) throw new UnrecoverableError('contaId inválido')
    if (evento.payload?.contaId !== contaId) throw new UnrecoverableError('contaId diverge do agregado')
    if (typeof solicitacaoId !== 'string' || !UUID.test(solicitacaoId)) throw new UnrecoverableError('solicitacaoId inválido')
    const { id: envioId, criado } = await solicitarEmail(cliente, {
      eventoId: evento.id,
      chaveIdempotencia: `exclusao_solicitada-${solicitacaoId}`,
      modelo: 'exclusao_solicitada',
      refs: { solicitacaoId, contaId }
    })
    log.info({ contaId, solicitacaoId, envioId, criado }, 'e-mail de exclusão solicitada pedido')
  }
}
