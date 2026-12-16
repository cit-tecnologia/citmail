// Acesso a `asaas_webhook_evento` (evento bruto do webhook do Asaas) e às leituras de
// pedido e assinatura do processamento (ADR 0015; CIT-64). `executor` é um Pool ou o
// Client de uma transação. Datas `date` saem em texto (`::text`): o `pg` as converteria
// em Date no fuso local.

// Estorno e contestação (CIT-481). Pelo começo do nome: evento novo da mesma família também é tratado. Vale em JS e
// no `~` do PostgreSQL.
export const EVENTO_ESTORNO = /^PAYMENT_(REFUND|PARTIALLY_REFUND|CHARGEBACK|AWAITING_CHARGEBACK|RECEIVED_IN_CASH_UNDONE)/

// Condição SQL: há bruto de estorno ou contestação ainda `pendente` do pedido `p` (o job do webhook não rodou ou está
// tentando de novo), pela assinatura local ou pela referência externa.
export const ESTORNO_PENDENTE = `EXISTS (
  SELECT 1 FROM asaas_webhook_evento e
   WHERE e.situacao = 'pendente' AND e.evento ~ '${EVENTO_ESTORNO.source}'
     AND (EXISTS (SELECT 1 FROM assinatura s WHERE s.pedido_id = p.id AND s.asaas_assinatura_id = e.assinatura_id)
          OR e.referencia_externa IN ('pedido:' || p.id || ':contas', 'pedido:' || p.id || ':dominios')))`

// Lista branca (decisão 4 do plano): só estas colunas recebem dados do corpo.
// null se o `asaas_evento_id` já foi gravado (evento repetido).
export async function inserirBruto(executor, bruto) {
  const resultado = await executor.query(
    `INSERT INTO asaas_webhook_evento (asaas_evento_id, evento, request_id, pagamento_id, assinatura_id,
                                       referencia_externa, status, billing_type, valor_centavos, vencimento, pago_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11::date)
     ON CONFLICT (asaas_evento_id) DO NOTHING
     RETURNING id`,
    [
      bruto.asaasEventoId, bruto.evento, bruto.requestId, bruto.pagamentoId, bruto.assinaturaId,
      bruto.referenciaExterna, bruto.status, bruto.billingType, bruto.valorCentavos, bruto.vencimento, bruto.pagoEm
    ]
  )
  return resultado.rows[0]?.id ?? null
}

const COLUNAS_BRUTO = `id, asaas_evento_id, evento, request_id, pagamento_id, assinatura_id, referencia_externa,
  status, valor_centavos, vencimento::text AS vencimento, situacao`

export async function buscarBruto(executor, id) {
  const resultado = await executor.query(`SELECT ${COLUNAS_BRUTO} FROM asaas_webhook_evento WHERE id = $1`, [id])
  return resultado.rows[0] ?? null
}

// Trava do bruto na transação do efeito; a `situacao` é relida depois da trava.
export async function travarBruto(executor, id) {
  const resultado = await executor.query(
    'SELECT situacao FROM asaas_webhook_evento WHERE id = $1 FOR UPDATE',
    [id]
  )
  return resultado.rows[0] ?? null
}

// Resultado terminal. Só sai de `pendente`: false se outro processamento já gravou.
export async function marcarResultado(executor, id, situacao, codigo) {
  const resultado = await executor.query(
    `UPDATE asaas_webhook_evento SET situacao = $2, codigo = $3, processado_em = now()
      WHERE id = $1 AND situacao = 'pendente'`,
    [id, situacao, codigo]
  )
  return resultado.rowCount > 0
}

// Enfileirador: os ainda não enfileirados, na ordem de chegada (índice parcial).
export async function buscarNaoEnfileirados(executor, lote) {
  const resultado = await executor.query(
    `SELECT id, request_id FROM asaas_webhook_evento
      WHERE enfileirado_em IS NULL
      ORDER BY recebido_em, id
      LIMIT $1`,
    [lote]
  )
  return resultado.rows
}

export async function marcarEnfileirados(executor, ids) {
  await executor.query('UPDATE asaas_webhook_evento SET enfileirado_em = now() WHERE id = ANY($1)', [ids])
}

// Brutos `pendente` ainda sem alerta (`webhook_parado`): enfileirados há mais de 1 hora
// ou recebidos há mais de 1 hora e nunca enfileirados (Redis fora por muito tempo).
export async function buscarParados(executor, lote) {
  const resultado = await executor.query(
    `SELECT id FROM asaas_webhook_evento
      WHERE situacao = 'pendente' AND alertado_pendente_em IS NULL
        AND (enfileirado_em < now() - interval '1 hour'
             OR (enfileirado_em IS NULL AND recebido_em < now() - interval '1 hour'))
      ORDER BY recebido_em, id
      LIMIT $1`,
    [lote]
  )
  return resultado.rows
}

// true se outro bruto de evento pago do mesmo pagamento já foi processado com efeito.
export async function pagamentoJaAplicado(executor, pagamentoId, brutoId) {
  const resultado = await executor.query(
    `SELECT 1 FROM asaas_webhook_evento
      WHERE pagamento_id = $1 AND id <> $2 AND situacao = 'processado'
        AND evento IN ('PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED')
      LIMIT 1`,
    [pagamentoId, brutoId]
  )
  return resultado.rows.length > 0
}

export async function marcarAlertadoPendente(executor, ids) {
  await executor.query('UPDATE asaas_webhook_evento SET alertado_pendente_em = now() WHERE id = ANY($1)', [ids])
}

// Assinatura local pelo id do Asaas, com o estado do pedido (leitura sem trava) e, com cupom (CIT-100), o valor da
// 1ª fatura e o id da única cobrança em que ele vale.
export async function buscarAssinaturaPorAsaasId(executor, asaasAssinaturaId) {
  const resultado = await executor.query(
    `SELECT a.id, a.pedido_id, a.cliente_id, a.tipo, a.ciclo, a.valor_centavos, a.asaas_assinatura_id,
            a.cobranca_com_cupom_id, p.primeira_fatura_contas_centavos, p.estado AS pedido_estado
       FROM assinatura a JOIN pedido p ON p.id = a.pedido_id
      WHERE a.asaas_assinatura_id = $1`,
    [asaasAssinaturaId]
  )
  return resultado.rows[0] ?? null
}

// Valores aceitos no pagamento além do atual (CIT-83, D20): o novo da alteração `pendente`, os
// anteriores das `aplicada` concluídas na janela de um ciclo (35 dias no mensal, 370 no anual) e
// o retrato do pedido (`ciclo`, `itens`, `total_centavos`, para `planosDeAssinatura`), com
// `tem_aplicada` (com alguma `aplicada`, o retrato deixa de valer: o anterior dela já o cobre).
export async function buscarValoresDaAssinatura(executor, assinaturaId) {
  const resultado = await executor.query(
    `SELECT p.ciclo, p.itens, p.total_centavos,
            ARRAY(SELECT x.valor_novo_centavos FROM assinatura_alteracao x
                   WHERE x.assinatura_id = a.id AND x.estado = 'pendente') AS pendentes,
            ARRAY(SELECT x.valor_anterior_centavos FROM assinatura_alteracao x
                   WHERE x.assinatura_id = a.id AND x.estado = 'aplicada'
                     AND x.concluida_em > now() - make_interval(days => CASE WHEN a.ciclo = 'anual' THEN 370 ELSE 35 END))
              AS anteriores,
            EXISTS (SELECT 1 FROM assinatura_alteracao x WHERE x.assinatura_id = a.id AND x.estado = 'aplicada')
              AS tem_aplicada
       FROM assinatura a JOIN pedido p ON p.id = a.pedido_id
      WHERE a.id = $1`,
    [assinaturaId]
  )
  return resultado.rows[0] ?? null
}

export async function buscarEstadoDoPedido(executor, pedidoId) {
  const resultado = await executor.query('SELECT estado FROM pedido WHERE id = $1', [pedidoId])
  return resultado.rows[0]?.estado ?? null
}

// Trava do pedido na transação do efeito, relendo o estado. Também a CLI de tarefas de
// domínio (CIT-77) trava o pedido por aqui, antes da tarefa: mesma ordem de trava.
export async function travarPedido(executor, pedidoId) {
  const resultado = await executor.query(
    `SELECT id, cliente_id, estado, ciclo, fatura_retida, dominio_pago_em, dominio_registrado_em, contato_email, retido_em,
            retido_motivo, retencao_id,
            EXISTS (SELECT 1 FROM pedido_dominio WHERE pedido_id = pedido.id AND tipo = 'novo') AS tem_dominio_novo
       FROM pedido WHERE id = $1 FOR UPDATE`,
    [pedidoId]
  )
  return resultado.rows[0] ?? null
}

// Titular já anonimizado (CIT-382). Chamar depois de `travarPedido`, em comando próprio: a anonimização trava
// os pedidos do cliente, e só um comando novo enxerga o que ela confirmou durante a espera.
export async function clienteAnonimizado(executor, clienteId) {
  const resultado = await executor.query('SELECT anonimizado_em IS NOT NULL AS anonimizado FROM cliente WHERE id = $1', [clienteId])
  return resultado.rows[0].anonimizado
}

export async function mudarEstadoDoPedido(executor, pedidoId, estado) {
  await executor.query('UPDATE pedido SET estado = $2 WHERE id = $1', [pedidoId, estado])
}

// Retenção por estorno ou contestação (CIT-481), com o pedido já travado: a data da 1ª retenção em vigor fica, e o
// `retencao_id` muda a cada chamada. Devolve o `retencao_id`.
export async function reterPedido(executor, pedidoId, motivo) {
  const { rows } = await executor.query(
    `UPDATE pedido SET retido_em = COALESCE(retido_em, now()), retido_motivo = $2, retencao_id = gen_random_uuid()
      WHERE id = $1
      RETURNING retencao_id`,
    [pedidoId, motivo]
  )
  return rows[0].retencao_id
}

// 1º pagamento dos domínios; com o pedido em `aguardando_pagamento_do_dominio`, passa
// a `aguardando_registro_de_dominio` no mesmo comando.
export async function marcarDominioPago(executor, pedidoId) {
  await executor.query(
    `UPDATE pedido SET dominio_pago_em = now(),
            estado = CASE WHEN estado = 'aguardando_pagamento_do_dominio' THEN 'aguardando_registro_de_dominio' ELSE estado END
      WHERE id = $1`,
    [pedidoId]
  )
}
