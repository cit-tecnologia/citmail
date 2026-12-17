// Acesso ao banco do provisionamento (CIT-68). `executor` é o pool (fora de transação) ou o client da
// transação do chamador. Nenhuma função grava domínio ou endereço em claro: a reserva usa o HMAC.
import { ESTORNO_PENDENTE } from '../asaas/webhook-repositorio.js'
import { hmacCaixa } from '../skymail/registro.js'

// Nome normalizado do recurso (minúsculas, sem ponto final) → HMAC-SHA256 hex com o segredo do log.
export function hmacRecurso(nome, segredo) {
  return hmacCaixa(String(nome).toLowerCase().replace(/\.+$/, ''), segredo)
}

/**
 * Pedido com o que a elegibilidade e o job usam, ou null. `quantidades`: `{ tipo: quantidade }` de
 * `assinatura_quantidade` da assinatura `contas` (precedência) ou null; `itens`: o retrato do pedido.
 * `titular`: existe `conta_titular` do cliente do pedido (mesmo critério do webhook).
 * `contas_vigente`: a assinatura `contas` está `ativa` ou com o cancelamento pedido e ainda sem data ou até o
 * dia do encerramento (America/Sao_Paulo, inclusive, como na efetivação).
 * `dominio_sem_registro`: há domínio novo do pedido (principal ou extra) sem a baixa da equipe.
 */
export async function lerPedidoParaProvisionar(executor, pedidoId) {
  const { rows } = await executor.query(
    `SELECT p.id, p.estado, p.cliente_id, p.fatura_retida, p.retido_em, p.itens,
            p.provisionamento_incerto_em, p.provisionamento_incerto_recurso,
            d.nome AS dominio_nome,
            EXISTS (SELECT 1 FROM pedido_dominio n
                     WHERE n.pedido_id = p.id AND n.tipo = 'novo' AND n.registrado_em IS NULL) AS dominio_sem_registro,
            EXISTS (SELECT 1 FROM assinatura v
                     WHERE v.pedido_id = p.id AND v.tipo = 'contas'
                       AND (v.estado = 'ativa'
                            OR (v.estado = 'cancelamento_solicitado'
                                AND (v.encerra_em IS NULL OR v.encerra_em >= (now() AT TIME ZONE 'America/Sao_Paulo')::date)))
                   ) AS contas_vigente,
            EXISTS (SELECT 1 FROM conta_titular c WHERE c.cliente_id = p.cliente_id) AS titular,
            (SELECT json_object_agg(q.tipo, q.quantidade)
               FROM assinatura_quantidade q
               JOIN assinatura a ON a.id = q.assinatura_id
              WHERE a.pedido_id = p.id AND a.tipo = 'contas') AS quantidades
       FROM pedido p
       LEFT JOIN pedido_dominio d ON d.pedido_id = p.id AND d.papel = 'principal'
      WHERE p.id = $1`,
    [pedidoId]
  )
  return rows[0] ?? null
}

/**
 * Motivo de inelegibilidade (texto de log) ou null se o pedido pode ser provisionado. `estados`: os
 * aceitos (o consumidor só `pago`; o job também `falha_no_provisionamento`, para o `job.retry()`).
 * O registro vem antes do estado para o log dizer o que falta, e não só `estado`.
 */
export function motivoInelegivel(pedido, estados) {
  if (!pedido) return 'pedido_inexistente'
  if (pedido.dominio_sem_registro) return 'dominio_novo_sem_registro'
  if (!estados.includes(pedido.estado)) return 'estado'
  if (pedido.retido_em) return 'pedido_retido'
  if (pedido.fatura_retida) return 'fatura_retida'
  if (!pedido.contas_vigente) return 'assinatura_encerrada'
  if (!pedido.dominio_nome) return 'sem_dominio_principal'
  if (!pedido.titular) return 'sem_titular'
  return null
}

/**
 * Reserva o recurso para o pedido (`INSERT ... ON CONFLICT DO NOTHING`) e devolve o dono atual:
 * `{ pedidoId, postEnviadoEm }` (o desta reserva ou o da já existente).
 */
export async function reservarRecurso(cliente, { recursoHmac, tipo, pedidoId }) {
  const inserido = await cliente.query(
    `INSERT INTO provisionamento_recurso (recurso_hmac, tipo, pedido_id) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING
     RETURNING pedido_id, post_enviado_em`,
    [recursoHmac, tipo, pedidoId]
  )
  const linha = inserido.rows[0] ?? (await cliente.query(
    'SELECT pedido_id, post_enviado_em FROM provisionamento_recurso WHERE recurso_hmac = $1',
    [recursoHmac]
  )).rows[0]
  return { pedidoId: linha.pedido_id, postEnviadoEm: linha.post_enviado_em }
}

export async function marcarTentativa(cliente, pedidoId) {
  await cliente.query('UPDATE pedido SET provisionamento_tentado_em = now() WHERE id = $1', [pedidoId])
}

// Gravado antes do POST de criação: daí em diante, o recurso existente na Skymail é deste pedido.
export async function marcarPostEnviado(executor, recursoHmac, pedidoId) {
  await executor.query(
    'UPDATE provisionamento_recurso SET post_enviado_em = now() WHERE recurso_hmac = $1 AND pedido_id = $2 AND post_enviado_em IS NULL',
    [recursoHmac, pedidoId]
  )
}

/** Efeito incerto num POST de criação: `instante` em ms (o relógio injetado do job). */
export async function gravarIncerto(executor, pedidoId, recurso, instante) {
  await executor.query(
    `UPDATE pedido SET provisionamento_incerto_em = to_timestamp($2::double precision / 1000),
                       provisionamento_incerto_recurso = $3
      WHERE id = $1`,
    [pedidoId, instante, recurso]
  )
}

/**
 * Retenção por estorno ou contestação (CIT-481), relida antes de cada criação na Skymail: `{ estado, retido,
 * estorno_pendente }`. `estorno_pendente`: o webhook já chegou e ainda não foi processado. Um comando só: o webhook
 * grava a retenção e o resultado do bruto na mesma transação, e não há instante sem nenhum dos dois.
 */
export async function lerRetencao(executor, pedidoId) {
  const { rows } = await executor.query(
    `SELECT p.estado, p.retido_em IS NOT NULL AS retido, ${ESTORNO_PENDENTE} AS estorno_pendente FROM pedido p WHERE p.id = $1`,
    [pedidoId]
  )
  return rows[0]
}

/** CAS para `ativo` (de `pago` ou `falha_no_provisionamento`, sem retenção nem estorno pendente), limpando o motivo e o incerto. */
export async function ativarPedido(cliente, pedidoId) {
  const { rowCount } = await cliente.query(
    `UPDATE pedido p SET estado = 'ativo', falha_motivo = NULL,
                       provisionamento_incerto_em = NULL, provisionamento_incerto_recurso = NULL
      WHERE id = $1 AND estado IN ('pago', 'falha_no_provisionamento') AND retido_em IS NULL
        AND NOT ${ESTORNO_PENDENTE}`,
    [pedidoId]
  )
  return rowCount === 1
}

/** CAS para `falha_no_provisionamento` com o código (de `pago` ou já em falha, no reprocessamento). */
export async function marcarFalha(executor, pedidoId, motivo) {
  const { rowCount } = await executor.query(
    `UPDATE pedido SET estado = 'falha_no_provisionamento', falha_motivo = $2
      WHERE id = $1 AND estado IN ('pago', 'falha_no_provisionamento')`,
    [pedidoId, motivo]
  )
  return rowCount === 1
}
