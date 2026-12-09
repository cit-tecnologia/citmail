// Consumidor `email_cancelamento_data` (CIT-289): para cada `cancelamento_data_calculada`, pede
// na transação do outbox o e-mail ao titular com a data calculada pela varredura do worker,
// `refs = { solicitacaoId, contaId }` e chave por solicitação (evento repetido não gera 2º
// e-mail). Não relê a solicitação: o `carregar` do modelo lê no envio, conferindo a conta (e
// não envia se o e-mail do registro ainda está pendente: ele sai com a data). Registrado só com
// `PAINEL_HABILITADO` (`consumidoresDoAmbiente`). Loga só ids.
import { UnrecoverableError } from 'bullmq'
import { UUID } from '../senhas/servico.js'
import { solicitarEmail } from './servico.js'

export const emailCancelamentoData = {
  eventos: ['cancelamento_data_calculada'],
  async tratar({ cliente, evento, log }) {
    const contaId = evento.agregado_id
    const solicitacaoId = evento.payload?.solicitacaoId
    if (evento.agregado_tipo !== 'conta_titular') throw new UnrecoverableError('agregado do evento não é conta_titular')
    if (typeof contaId !== 'string' || !UUID.test(contaId)) throw new UnrecoverableError('contaId inválido')
    if (evento.payload?.contaId !== contaId) throw new UnrecoverableError('contaId diverge do agregado')
    if (typeof solicitacaoId !== 'string' || !UUID.test(solicitacaoId)) throw new UnrecoverableError('solicitacaoId inválido')
    const { id: envioId, criado } = await solicitarEmail(cliente, {
      eventoId: evento.id,
      chaveIdempotencia: `cancelamento_data_calculada-${solicitacaoId}`,
      modelo: 'cancelamento_data_calculada',
      refs: { solicitacaoId, contaId }
    })
    log.info({ contaId, solicitacaoId, envioId, criado }, 'e-mail da data do cancelamento pedido')
  }
}
