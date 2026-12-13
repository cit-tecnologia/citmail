// Acesso ao banco do job de DNS e DKIM (CIT-333). `executor` é o pool (fora de transação) ou o client da
// transação do chamador. Só o domínio principal do pedido (`papel = 'principal'`).

// Desfechos não-falha do job (o `dns_processado` sai no primeiro deles).
export const ESTADOS_DESFECHO = Object.freeze(['configurado', 'aguardando_dns_externo', 'divergente'])

/** Pedido com o domínio principal, o estado DNS e as marcas, ou null sem pedido. */
export async function lerPedidoParaDns(executor, pedidoId) {
  const { rows } = await executor.query(
    `SELECT p.id, p.estado, d.id AS dominio_id, d.nome AS dominio_nome, d.tipo AS dominio_tipo,
            d.dns_estado, d.dkim_estado, d.dns_incerto_em, d.dns_post_entradas_em, d.dns_post_dkim_em
       FROM pedido p
       LEFT JOIN pedido_dominio d ON d.pedido_id = p.id AND d.papel = 'principal'
      WHERE p.id = $1`,
    [pedidoId]
  )
  return rows[0] ?? null
}

/** Reserva do domínio deste pedido com `post_enviado_em` (o domínio foi criado por ele na Skymail). */
export async function temReservaDoDominio(executor, { recursoHmac, pedidoId }) {
  const { rows } = await executor.query(
    `SELECT 1 FROM provisionamento_recurso
      WHERE recurso_hmac = $1 AND tipo = 'dominio' AND pedido_id = $2 AND post_enviado_em IS NOT NULL`,
    [recursoHmac, pedidoId]
  )
  return rows.length === 1
}

/** Início da execução: `dns_tentado_em` e, sem desfecho gravado, `dns_estado = 'pendente'` (limpa a falha). */
export async function marcarTentativaDns(executor, dominioId) {
  await executor.query(
    `UPDATE pedido_dominio
        SET dns_tentado_em = now(),
            dns_estado = CASE WHEN dns_estado IN ('configurado', 'aguardando_dns_externo', 'divergente') THEN dns_estado ELSE 'pendente' END,
            dns_falha_motivo = CASE WHEN dns_estado IN ('configurado', 'aguardando_dns_externo', 'divergente') THEN dns_falha_motivo ELSE NULL END
      WHERE id = $1`,
    [dominioId]
  )
}

/** Marca de "nunca repetir o POST", gravada antes dele. `coluna`: `dns_post_entradas_em` ou `dns_post_dkim_em`. */
export async function marcarPostDns(executor, dominioId, coluna) {
  if (coluna !== 'dns_post_entradas_em' && coluna !== 'dns_post_dkim_em') throw new TypeError('dns: marca inválida')
  await executor.query(`UPDATE pedido_dominio SET ${coluna} = now() WHERE id = $1 AND ${coluna} IS NULL`, [dominioId])
}

/** Desfaz a marca de um `POST` que certamente não saiu (erro sem efeito incerto): a próxima tentativa o envia. */
export async function limparMarcaPostDns(executor, dominioId, coluna) {
  if (coluna !== 'dns_post_entradas_em' && coluna !== 'dns_post_dkim_em') throw new TypeError('dns: marca inválida')
  await executor.query(`UPDATE pedido_dominio SET ${coluna} = NULL WHERE id = $1`, [dominioId])
}

/** Efeito incerto num POST: `instante` em ms (o relógio injetado do job). */
export async function gravarIncertoDns(executor, dominioId, recurso, instante) {
  await executor.query(
    `UPDATE pedido_dominio SET dns_incerto_em = to_timestamp($2::double precision / 1000), dns_incerto_recurso = $3
      WHERE id = $1`,
    [dominioId, instante, recurso]
  )
}

/** Desfecho da execução: estado, DKIM, instruções, `dns_configurado_em` e o incerto limpo. */
export async function gravarDesfechoDns(executor, dominioId, { estado, dkim, instrucoes }) {
  await executor.query(
    `UPDATE pedido_dominio
        SET dns_estado = $2, dns_falha_motivo = NULL, dkim_estado = $3, dns_instrucoes = $4::jsonb,
            dns_configurado_em = now(), dns_incerto_em = NULL, dns_incerto_recurso = NULL
      WHERE id = $1`,
    [dominioId, estado, dkim, JSON.stringify(instrucoes)]
  )
}

/**
 * CAS da parada: `falha` com o código só se o pedido segue `ativo` e o domínio principal ainda não tem
 * desfecho (`dns_estado` nulo, `pendente` ou `falha`). Nunca toca `pedido.estado`. true se gravou.
 */
export async function marcarFalhaDns(executor, pedidoId, motivo) {
  const { rowCount } = await executor.query(
    `UPDATE pedido_dominio d SET dns_estado = 'falha', dns_falha_motivo = $2
      WHERE d.pedido_id = $1 AND d.papel = 'principal'
        AND (d.dns_estado IS NULL OR d.dns_estado IN ('pendente', 'falha'))
        AND EXISTS (SELECT 1 FROM pedido p WHERE p.id = d.pedido_id AND p.estado = 'ativo')`,
    [pedidoId, motivo]
  )
  return rowCount === 1
}
