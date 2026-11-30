// Leitura do resumo do painel (CIT-73, ADR 0008). Só `SELECT` (grants atuais do papel da
// aplicação). Pedidos somados: do cliente, em estado pago e com assinatura `contas` ativa
// do mesmo cliente (a assinatura nasce `ativa` antes do pagamento: o filtro de estado é
// necessário). Assinaturas e domínios vêm em subselects `json_agg` por pedido, sem `JOIN`
// (os itens não se duplicam); toda assinatura lida tem `cliente_id = $1`.
import { ESTADOS_PAGOS } from '../pedidos/estados.js'

const ESTADOS = [...ESTADOS_PAGOS]

export async function listarPedidosDoResumo(executor, clienteId) {
  const resultado = await executor.query(
    `SELECT p.estado, p.itens, p.fatura_retida,
            COALESCE((SELECT json_agg(json_build_object('tipo', a.tipo, 'asaas_assinatura_id', a.asaas_assinatura_id,
                                                        'url_primeira_fatura', a.url_primeira_fatura) ORDER BY a.tipo)
                        FROM assinatura a
                       WHERE a.pedido_id = p.id AND a.cliente_id = $1 AND a.estado = 'ativa'), '[]') AS assinaturas,
            COALESCE((SELECT json_agg(json_build_object('nome', d.nome, 'papel', d.papel,
                                                        'registro_expira_em', to_char(d.registro_expira_em, 'YYYY-MM-DD'))
                                      ORDER BY d.criado_em, d.id)
                        FROM pedido_dominio d
                       WHERE d.pedido_id = p.id), '[]') AS dominios
       FROM pedido p
      WHERE p.cliente_id = $1
        AND p.estado = ANY($2::text[])
        AND EXISTS (SELECT 1 FROM assinatura a
                     WHERE a.pedido_id = p.id AND a.cliente_id = $1 AND a.tipo = 'contas' AND a.estado = 'ativa')
      ORDER BY p.criado_em, p.id`,
    [clienteId, ESTADOS]
  )
  return resultado.rows
}
