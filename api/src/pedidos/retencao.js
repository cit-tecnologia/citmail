// Pedidos retidos por estorno ou contestação (CIT-481), usados pela CLI `npm run retidos`. Quem retém é o
// webhook do Asaas (`asaas/webhook-processamento.js`); só a equipe libera.
import { randomUUID } from 'node:crypto'
import { travarPedido } from '../asaas/webhook-repositorio.js'
import { autorEquipe, IP_CLI } from '../auditoria/equipe.js'
import { registrarAuditoria } from '../auditoria/servico.js'
import { registrarEvento } from '../eventos/servico.js'
import { ESTADOS_DO_JOB } from '../provisionamento/job.js'

/** Retidos que ainda podem virar conta, do mais antigo ao mais novo; sem dado do titular. */
export async function listarRetidos(executor) {
  const { rows } = await executor.query(
    `SELECT id, estado, retido_em, retido_motivo FROM pedido
      WHERE retido_em IS NOT NULL AND estado NOT IN ('cancelado', 'expirado')
      ORDER BY retido_em, id`
  )
  return rows
}

/**
 * Tira a retenção, com a auditoria `pedido_liberado` na mesma transação. Pedido que já esperava só a conta
 * (`pago` ou `falha_no_provisionamento`) emite `pedido_liberado`, que retoma o provisionamento; os demais seguem o
 * caminho normal. Devolve `{ saida: 0, retomado, estado }` ou `{ saida: 1|2, motivo }`; erro lança depois do ROLLBACK.
 */
export async function liberarPedido({ pool, pedidoId, operador, usuarioSistema, auditoria = registrarAuditoria }) {
  const cliente = await pool.connect()
  let erroDoCliente
  try {
    await cliente.query('BEGIN')
    const pedido = await travarPedido(cliente, pedidoId)
    if (!pedido || pedido.retido_em === null) {
      await cliente.query('ROLLBACK')
      return pedido ? { saida: 2, motivo: 'nao_retido' } : { saida: 1, motivo: 'pedido_inexistente' }
    }
    const { rows: [{ retido_motivo: motivo }] } = await cliente.query(
      'SELECT retido_motivo FROM pedido WHERE id = $1', [pedidoId]
    )
    await cliente.query('UPDATE pedido SET retido_em = NULL, retido_motivo = NULL WHERE id = $1', [pedidoId])
    await auditoria(cliente, {
      autor: autorEquipe(operador),
      acao: 'pedido_liberado',
      alvo: { tipo: 'pedido', id: pedidoId },
      resultado: 'sucesso',
      ip: IP_CLI,
      detalhes: { motivo, estado: pedido.estado, usuarioSistema }
    })
    const retomado = ESTADOS_DO_JOB.includes(pedido.estado)
    if (retomado) {
      await registrarEvento(cliente, {
        nome: 'pedido_liberado',
        agregado: { tipo: 'pedido', id: pedidoId },
        // Uma por retenção: o pedido pode ser retido e liberado de novo.
        chaveIdempotencia: `pedido_liberado-${pedidoId}-${pedido.retido_em.getTime()}`,
        payload: { pedidoId, clienteId: pedido.cliente_id },
        requestId: `cli-retidos-${randomUUID()}`
      })
    }
    const fim = await cliente.query('COMMIT')
    if (fim.command === 'ROLLBACK') throw new Error('transação da liberação abortada')
    return { saida: 0, retomado, estado: pedido.estado }
  } catch (err) {
    try {
      await cliente.query('ROLLBACK')
    } catch (erroRollback) {
      // Cliente em estado incerto: descartado do pool no release.
      erroDoCliente = erroRollback
    }
    throw err
  } finally {
    cliente.release(erroDoCliente)
  }
}
