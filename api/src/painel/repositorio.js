// Leituras do painel (ADR 0008): resumo (CIT-73) e faturas (CIT-86). Só `SELECT` (grants atuais do papel da
// aplicação). Pedidos somados: do cliente, em estado pago e com assinatura `contas` ativa
// (ou em `cancelamento_solicitado`, CIT-88: o serviço segue até o fim do ciclo pago) do
// mesmo cliente (a assinatura nasce `ativa` antes do pagamento: o filtro de estado é
// necessário). Assinaturas e domínios vêm em subselects `json_agg` por pedido, sem `JOIN`
// (os itens não se duplicam); toda assinatura lida tem `cliente_id = $1`. CIT-83: `quantidades`
// (`{ tipo: quantidade }` de `assinatura_quantidade` da assinatura `contas`, ou null sem linha). CIT-290:
// `estado` e `asaas_encerramento` de cada assinatura (404 tolerado na removida pelo plano B).
import { ESTADOS_PAGOS } from '../pedidos/estados.js'

const ESTADOS = [...ESTADOS_PAGOS]

export async function listarPedidosDoResumo(executor, clienteId) {
  const resultado = await executor.query(
    `SELECT p.estado, p.itens, p.fatura_retida,
            COALESCE((SELECT json_agg(json_build_object('tipo', a.tipo, 'asaas_assinatura_id', a.asaas_assinatura_id,
                                                        'url_primeira_fatura', a.url_primeira_fatura, 'estado', a.estado,
                                                        'asaas_encerramento', a.asaas_encerramento) ORDER BY a.tipo)
                        FROM assinatura a
                       WHERE a.pedido_id = p.id AND a.cliente_id = $1
                         AND a.estado IN ('ativa', 'cancelamento_solicitado')), '[]') AS assinaturas,
            COALESCE((SELECT json_agg(json_build_object('nome', d.nome, 'papel', d.papel,
                                                        'registro_expira_em', to_char(d.registro_expira_em, 'YYYY-MM-DD'))
                                      ORDER BY d.criado_em, d.id)
                        FROM pedido_dominio d
                       WHERE d.pedido_id = p.id), '[]') AS dominios,
            (SELECT json_object_agg(q.tipo, q.quantidade)
               FROM assinatura_quantidade q
               JOIN assinatura a ON a.id = q.assinatura_id
              WHERE a.pedido_id = p.id AND a.cliente_id = $1 AND a.tipo = 'contas') AS quantidades
       FROM pedido p
      WHERE p.cliente_id = $1
        AND p.estado = ANY($2::text[])
        AND EXISTS (SELECT 1 FROM assinatura a
                     WHERE a.pedido_id = p.id AND a.cliente_id = $1 AND a.tipo = 'contas'
                       AND a.estado IN ('ativa', 'cancelamento_solicitado'))
      ORDER BY p.criado_em, p.id`,
    [clienteId, ESTADOS]
  )
  return resultado.rows
}

// Faturas do painel (CIT-86): histórico por assinatura (`ativa`, `cancelamento_solicitado` e
// `cancelada`, tipos `contas` e `dominios`) de pedidos do cliente em estado pago ou
// `cancelado` (este só como histórico, sem link) e sem fatura retida. Assinatura
// `cancelada` também é só histórico, sem link. `asaas_encerramento` (CIT-290): com `removida` (ou
// assinatura `cancelada`), o 404 do Asaas é tolerado por quem chama. Fora:
// `aguardando_pagamento` (paga-se por `pedido.html`, ADR 0016), `criando` e
// `falhou_na_criacao`. Assinatura e pedido com `cliente_id = $1`.
const ESTADOS_FATURAS = [...ESTADOS_PAGOS, 'cancelado']

export async function listarAssinaturasDasFaturas(executor, clienteId) {
  const resultado = await executor.query(
    `SELECT a.asaas_assinatura_id, a.tipo, a.ciclo, a.estado, a.asaas_encerramento, p.estado AS pedido_estado
       FROM assinatura a
       JOIN pedido p ON p.id = a.pedido_id
      WHERE a.cliente_id = $1
        AND p.cliente_id = $1
        AND p.estado = ANY($2::text[])
        AND p.fatura_retida = false
        AND a.estado IN ('ativa', 'cancelamento_solicitado', 'cancelada')
        AND a.tipo IN ('contas', 'dominios')
      ORDER BY a.criado_em, a.id`,
    [clienteId, ESTADOS_FATURAS]
  )
  return resultado.rows
}
