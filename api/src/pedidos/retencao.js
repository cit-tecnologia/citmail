// Pedidos retidos por estorno ou contestação (CIT-481), usados pela CLI `npm run retidos`. Quem retém é o webhook do
// Asaas (`asaas/webhook-processamento.js`) ou, à mão, a equipe; só a equipe libera.
import { randomUUID } from 'node:crypto'
import { reterPedido, travarPedido } from '../asaas/webhook-repositorio.js'
import { autorEquipe, IP_CLI } from '../auditoria/equipe.js'
import { registrarAuditoria } from '../auditoria/servico.js'
import { registrarEvento } from '../eventos/servico.js'
import { emTransacao, ESTADOS_DO_JOB } from '../provisionamento/job.js'
import { lerPedidoParaProvisionar, motivoInelegivel } from '../provisionamento/repositorio.js'

/** Mesma lista do CHECK de `pedido.retido_motivo`. */
export const MOTIVOS_RETENCAO = Object.freeze(['estorno', 'contestacao'])

// Pedido sem conta e ainda em andamento: os que o webhook também retém.
const ESTADOS_RETIVEIS = new Set([
  'aguardando_pagamento', 'aguardando_pagamento_do_dominio', 'aguardando_registro_de_dominio', ...ESTADOS_DO_JOB
])

/** Retidos que ainda podem virar conta, do mais antigo ao mais novo; sem dado do titular. */
export async function listarRetidos(executor) {
  const { rows } = await executor.query(
    `SELECT id, estado, retido_em, retido_motivo, retencao_id FROM pedido
      WHERE retido_em IS NOT NULL AND estado NOT IN ('cancelado', 'expirado')
      ORDER BY retido_em, id`
  )
  return rows
}

/**
 * Retém à mão o pedido ainda sem conta (estorno visto no Asaas e não avisado pelo webhook), com a auditoria
 * `pedido_retido` na mesma transação. Devolve `{ saida: 0, retencaoId }` ou `{ saida: 1|2, motivo }`; erro lança depois
 * do ROLLBACK.
 */
export function reterManualmente({ pool, pedidoId, motivo, operador, usuarioSistema, auditoria = registrarAuditoria }) {
  return emTransacao(pool, async (cliente) => {
    const pedido = await travarPedido(cliente, pedidoId)
    if (!pedido) return { saida: 1, motivo: 'pedido_inexistente' }
    if (pedido.estado === 'ativo') return { saida: 2, motivo: 'conta_ativa' }
    if (!ESTADOS_RETIVEIS.has(pedido.estado)) return { saida: 2, motivo: 'pedido_encerrado' }
    if (pedido.retido_em !== null) return { saida: 2, motivo: 'ja_retido' }
    const retencaoId = await reterPedido(cliente, pedidoId, motivo)
    await auditoria(cliente, {
      autor: autorEquipe(operador),
      acao: 'pedido_retido',
      alvo: { tipo: 'pedido', id: pedidoId },
      resultado: 'sucesso',
      ip: IP_CLI,
      detalhes: { motivo, estado: pedido.estado, usuarioSistema }
    })
    return { saida: 0, retencaoId }
  })
}

/**
 * Tira a retenção, com a auditoria `pedido_liberado` na mesma transação. `retencaoId`: o exibido em `listar`; se um novo
 * evento reteve o pedido depois disso (inclusive do mesmo motivo), recusa (`retencao_mudou`). Pedido pronto para a conta
 * emite `pedido_liberado`, que pede a retomada do provisionamento; `inelegivel` diz o que falta ao que só esperava a
 * conta, e os demais seguem o caminho normal. Devolve `{ saida: 0, retomado, inelegivel, estado, motivoLiberado }` ou
 * `{ saida: 1|2, motivo }`; erro lança depois do ROLLBACK.
 */
export function liberarPedido({ pool, pedidoId, retencaoId, operador, usuarioSistema, auditoria = registrarAuditoria }) {
  return emTransacao(pool, async (cliente) => {
    const pedido = await travarPedido(cliente, pedidoId)
    if (!pedido) return { saida: 1, motivo: 'pedido_inexistente' }
    if (pedido.retido_em === null) return { saida: 2, motivo: 'nao_retido' }
    if (pedido.retencao_id !== retencaoId) return { saida: 2, motivo: 'retencao_mudou' }
    await cliente.query('UPDATE pedido SET retido_em = NULL, retido_motivo = NULL, retencao_id = NULL WHERE id = $1', [pedidoId])
    await auditoria(cliente, {
      autor: autorEquipe(operador),
      acao: 'pedido_liberado',
      alvo: { tipo: 'pedido', id: pedidoId },
      resultado: 'sucesso',
      ip: IP_CLI,
      detalhes: { motivo: pedido.retido_motivo, estado: pedido.estado, usuarioSistema }
    })
    const liberado = { saida: 0, retomado: false, inelegivel: null, estado: pedido.estado, motivoLiberado: pedido.retido_motivo }
    if (!ESTADOS_DO_JOB.includes(pedido.estado)) return liberado
    const inelegivel = motivoInelegivel(await lerPedidoParaProvisionar(cliente, pedidoId), ESTADOS_DO_JOB)
    if (inelegivel) return { ...liberado, inelegivel }
    await registrarEvento(cliente, {
      nome: 'pedido_liberado',
      agregado: { tipo: 'pedido', id: pedidoId },
      // Uma por retenção: o pedido pode ser retido e liberado de novo.
      chaveIdempotencia: `pedido_liberado-${pedidoId}-${retencaoId}`,
      payload: { pedidoId, clienteId: pedido.cliente_id },
      requestId: `cli-retidos-${randomUUID()}`
    })
    return { ...liberado, retomado: true }
  })
}
