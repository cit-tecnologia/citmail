// Consumidor `alerta_exclusao` (CIT-101, D10; ADR 0011): para cada `exclusao_dados_solicitada`,
// confere a solicitação da conta e enfileira o alerta `exclusao` à equipe, com
// `jobId = alerta-exclusao-<solicitacaoId>`. Idempotência: a marca em `evento_processado` (mesma
// transação) e o `jobId` (deduplicado enquanto o job está no Redis). Fila fora → lança: a marca
// não fica e o job tenta de novo. O alerta leva só ids e protocolo; nunca e-mail, nome,
// documento nem telefone. `alerta_exclusao_aprovada` (CIT-382) faz o mesmo para cada
// `exclusao_dados_aprovada`, gravado pelo trigger de `solicitacao_exclusao`, com o alerta `exclusao_aprovada`.
import { UnrecoverableError } from 'bullmq'
import { comPrazo } from '../fila/prazo.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PROTOCOLO = /^EXC-[0-9]{8}-[0-9A-HJKMNP-TV-Z]{8}$/

/** `filas`: as do publicador (`alertas`), com falha rápida. */
export const criarAlertaExclusao = ({ filas }) => criarAlerta(filas, 'exclusao_dados_solicitada', 'exclusao')
export const criarAlertaExclusaoAprovada = ({ filas }) => criarAlerta(filas, 'exclusao_dados_aprovada', 'exclusao_aprovada')

function criarAlerta(filas, nomeEvento, tipo) {
  return {
    eventos: [nomeEvento],
    async tratar({ cliente, evento, log }) {
      const contaId = evento.agregado_id
      if (evento.agregado_tipo !== 'conta_titular') throw new UnrecoverableError('agregado do evento não é conta_titular')
      if (typeof contaId !== 'string' || !UUID.test(contaId)) throw new UnrecoverableError('contaId inválido')
      const payload = evento.payload ?? {}
      if (payload.contaId !== contaId) throw new UnrecoverableError('contaId diverge do agregado')
      const { solicitacaoId, protocolo } = payload
      if (typeof solicitacaoId !== 'string' || !UUID.test(solicitacaoId)) throw new UnrecoverableError('solicitacaoId inválido')
      if (typeof protocolo !== 'string' || !PROTOCOLO.test(protocolo)) throw new UnrecoverableError('protocolo inválido')
      const { rowCount } = await cliente.query(
        `SELECT 1 FROM solicitacao_exclusao
          WHERE id = $1 AND conta_titular_id = $2 AND protocolo = $3`,
        [solicitacaoId, contaId, protocolo]
      )
      if (rowCount !== 1) throw new UnrecoverableError('solicitação de exclusão inexistente')
      await comPrazo(filas.alertas.add(tipo,
        { tipo, solicitacaoId, contaId, protocolo },
        { jobId: `alerta-${tipo}-${solicitacaoId}` }))
      log.info({ eventoId: evento.id, solicitacaoId }, 'alerta de exclusão enfileirado')
    }
  }
}
