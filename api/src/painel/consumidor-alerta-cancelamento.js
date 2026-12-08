// Consumidor `alerta_cancelamento` (CIT-88; ADR 0011): para cada `cancelamento_solicitado`,
// confere a solicitação da conta e enfileira o alerta `cancelamento` à equipe, com
// `jobId = alerta-cancelamento-<solicitacaoId>`. Idempotência: a marca em `evento_processado`
// (mesma transação) e o `jobId` (deduplicado enquanto o job está no Redis). Fila fora → lança:
// a marca não fica e o job tenta de novo. O alerta leva só ids, protocolo e data; nunca
// e-mail, nome, motivo nem comentário. Registro sem data (`dataPendente: true`, CIT-289): confere
// só id, conta e protocolo (a varredura do worker pode ter gravado a data antes da entrega) e
// enfileira com `encerraEm: 'pendente'`.
import { UnrecoverableError } from 'bullmq'
import { comPrazo } from '../fila/prazo.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PROTOCOLO = /^CAN-[0-9]{8}-[0-9A-HJKMNP-TV-Z]{8}$/
const DATA = /^\d{4}-\d{2}-\d{2}$/

/** `filas`: as do publicador (`alertas`), com falha rápida. */
export function criarAlertaCancelamento({ filas }) {
  return {
    eventos: ['cancelamento_solicitado'],
    async tratar({ cliente, evento, log }) {
      const contaId = evento.agregado_id
      if (evento.agregado_tipo !== 'conta_titular') throw new UnrecoverableError('agregado do evento não é conta_titular')
      if (typeof contaId !== 'string' || !UUID.test(contaId)) throw new UnrecoverableError('contaId inválido')
      const payload = evento.payload ?? {}
      if (payload.contaId !== contaId) throw new UnrecoverableError('contaId diverge do agregado')
      const { solicitacaoId, protocolo, encerraEm } = payload
      if (typeof solicitacaoId !== 'string' || !UUID.test(solicitacaoId)) throw new UnrecoverableError('solicitacaoId inválido')
      if (typeof protocolo !== 'string' || !PROTOCOLO.test(protocolo)) throw new UnrecoverableError('protocolo inválido')
      const pendente = payload.dataPendente === true && encerraEm === undefined
      if (!pendente && (typeof encerraEm !== 'string' || !DATA.test(encerraEm))) {
        throw new UnrecoverableError('encerraEm inválido')
      }
      const { rowCount } = pendente
        ? await cliente.query(
          `SELECT 1 FROM solicitacao_cancelamento
            WHERE id = $1 AND conta_titular_id = $2 AND protocolo = $3`,
          [solicitacaoId, contaId, protocolo]
        )
        : await cliente.query(
          `SELECT 1 FROM solicitacao_cancelamento
            WHERE id = $1 AND conta_titular_id = $2 AND protocolo = $3 AND encerra_em = $4::date`,
          [solicitacaoId, contaId, protocolo, encerraEm]
        )
      if (rowCount !== 1) throw new UnrecoverableError('solicitação de cancelamento inexistente')
      await comPrazo(filas.alertas.add('cancelamento',
        { tipo: 'cancelamento', solicitacaoId, contaId, protocolo, encerraEm: pendente ? 'pendente' : encerraEm },
        { jobId: `alerta-cancelamento-${solicitacaoId}` }))
      log.info({ eventoId: evento.id, solicitacaoId }, 'alerta de cancelamento enfileirado')
    }
  }
}
