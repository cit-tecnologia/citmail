// Acesso ao banco do job de DNS e DKIM (CIT-333). `executor` é o pool (fora de transação) ou o client da
// transação do chamador. Só o domínio principal do pedido (`papel = 'principal'`).

// Desfechos não-falha do job (o `dns_processado` sai no primeiro deles).
export const ESTADOS_DESFECHO = Object.freeze(['configurado', 'aguardando_dns_externo', 'divergente'])

/** Pedido com o domínio principal, o estado DNS e as marcas, ou null sem pedido. */
export async function lerPedidoParaDns(executor, pedidoId) {
  const { rows } = await executor.query(
    `SELECT p.id, p.estado, d.id AS dominio_id, d.nome AS dominio_nome, d.tipo AS dominio_tipo,
            d.dns_estado, d.dkim_estado, d.dns_incerto_em, d.dns_post_entradas_em, d.dns_post_dkim_em,
            d.dns_alerta_estado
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

// Verificação do DNS (CIT-74). Todo instante vem do chamador (`relogio()` do worker ou `agora` da API) como
// `$n::timestamptz` (texto ISO-8601): nenhum `now()` do SQL nestas consultas.

/** Elegível à verificação: domínio principal `existente` de pedido `ativo`, com desfecho gravado e sem `falha`. */
const ELEGIVEL = `d.papel = 'principal' AND d.tipo = 'existente' AND p.estado = 'ativo'
  AND d.dns_estado IN ('configurado', 'aguardando_dns_externo', 'divergente')`

/** Domínio pelo id, com o pedido e as colunas da verificação, ou null. `elegivel` diz se pode verificar. */
export async function lerDominioParaVerificacao(executor, dominioItemId) {
  const { rows } = await executor.query(
    `SELECT d.id AS dominio_id, d.pedido_id, d.nome AS dominio_nome, d.dns_estado, d.dkim_estado, d.dns_instrucoes,
            d.dns_verificado_em, d.dns_verificacao_iniciada_em, d.dns_verificacao_ultima_em,
            d.dns_verificacao_proxima_em, d.dns_alerta_estado, (${ELEGIVEL}) AS elegivel
       FROM pedido_dominio d JOIN pedido p ON p.id = d.pedido_id
      WHERE d.id = $1`,
    [dominioItemId]
  )
  return rows[0] ?? null
}

/** Vencidos do laço: elegíveis sem 1ª execução ou com `proxima_em <= agora`, `NULLS FIRST`, até `lote`. */
export async function buscarVencidosVerificacao(executor, agora, lote) {
  const { rows } = await executor.query(
    `SELECT d.id FROM pedido_dominio d JOIN pedido p ON p.id = d.pedido_id
      WHERE ${ELEGIVEL}
        AND (d.dns_verificacao_iniciada_em IS NULL OR d.dns_verificacao_proxima_em <= $1::timestamptz)
      ORDER BY d.dns_verificacao_proxima_em NULLS FIRST, d.id
      LIMIT $2`,
    [agora, lote]
  )
  return rows.map((linha) => linha.id)
}

/** Marca de início (dentro da trava, antes das consultas): `iniciada_em` só se nula, `ultima_em` e `proxima_em`. */
export async function marcarInicioVerificacao(executor, dominioId, { agora, proxima }) {
  await executor.query(
    `UPDATE pedido_dominio
        SET dns_verificacao_iniciada_em = COALESCE(dns_verificacao_iniciada_em, $2::timestamptz),
            dns_verificacao_ultima_em = $2::timestamptz, dns_verificacao_proxima_em = $3::timestamptz
      WHERE id = $1`,
    [dominioId, agora, proxima]
  )
}

/** DKIM relido como configurado: `dkim_estado` e as instruções com o registro DKIM. */
export async function gravarDkimRelido(executor, dominioId, instrucoes) {
  await executor.query(
    `UPDATE pedido_dominio SET dkim_estado = 'configurado', dns_instrucoes = $2::jsonb WHERE id = $1`,
    [dominioId, JSON.stringify(instrucoes)]
  )
}

/** Resultado da execução e os registros (valores das instruções, nunca os lidos do DNS). */
export async function gravarResultadoVerificacao(executor, dominioId, { resultado, registros }) {
  await executor.query(
    'UPDATE pedido_dominio SET dns_verificacao_resultado = $2, dns_verificacao_registros = $3::jsonb WHERE id = $1',
    [dominioId, resultado, JSON.stringify(registros)]
  )
}

/** CAS do primeiro "verificado": só com `dns_verificado_em` nulo. true se gravou. */
export async function marcarVerificado(executor, dominioId, agora) {
  const { rowCount } = await executor.query(
    'UPDATE pedido_dominio SET dns_verificado_em = $2::timestamptz WHERE id = $1 AND dns_verificado_em IS NULL',
    [dominioId, agora]
  )
  return rowCount === 1
}

/** Parada repetível na última tentativa: `indeterminado` só se `ultima_em` não mudou desde a leitura. */
export async function marcarIndeterminadoSeInalterado(executor, dominioId, ultimaLida) {
  const { rowCount } = await executor.query(
    `UPDATE pedido_dominio SET dns_verificacao_resultado = 'indeterminado'
      WHERE id = $1 AND dns_verificacao_ultima_em IS NOT DISTINCT FROM $2::timestamptz`,
    [dominioId, ultimaLida]
  )
  return rowCount === 1
}

/** CAS do alerta por estado: `dns_alerta_estado = novo` só se ainda é `lido`. true se gravou. */
export async function trocarAlertaDns(executor, dominioId, lido, novo) {
  const { rowCount } = await executor.query(
    'UPDATE pedido_dominio SET dns_alerta_estado = $3 WHERE id = $1 AND dns_alerta_estado IS NOT DISTINCT FROM $2',
    [dominioId, lido, novo]
  )
  return rowCount === 1
}

/** Reversão do alerta não enfileirado: volta a `lido` só se a coluna ainda é `novo` (não pisa escrita alheia). */
export async function reverterAlertaDns(executor, dominioId, lido, novo) {
  const { rowCount } = await executor.query(
    'UPDATE pedido_dominio SET dns_alerta_estado = $2 WHERE id = $1 AND dns_alerta_estado = $3',
    [dominioId, lido, novo]
  )
  return rowCount === 1
}
