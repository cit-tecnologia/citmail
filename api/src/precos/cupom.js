// Cupom de desconto na 1ª fatura (CIT-100; ADR 0012). Só vale na 1ª fatura de contas e não
// acumula com contratação, anual e volume: vale o maior desconto (regra do responsável, 2026-12-07).
// O valor com cupom parte da tabela do 1º ciclo (sem avulsos) e respeita o piso de R$ 5,00 do Asaas.

export const PISO_CENTAVOS = 500
// Formato aceito no corpo (`pattern` dos schemas) e gravado (`codigo` em caixa alta).
export const PADRAO_CUPOM = '^[A-Za-z0-9_-]{3,32}$'

export function normalizarCupom(codigo) {
  return codigo.trim().toUpperCase()
}

/**
 * Função pura (D1). `cupom`: `{ codigo, tipo: 'percentual' | 'fixo', valor }`; `orcamento`: o de
 * `calcularOrcamento`. Devolve `{ codigo, situacao: 'aplicado', desconto_centavos,
 * primeira_fatura_centavos }` ou `{ codigo, situacao: 'nao_vantajoso' }`.
 */
export function calcularCupom(cupom, { ciclo, totais }) {
  const tabelaCiclo = totais.tabela_mensal_centavos * (ciclo === 'anual' ? 12 : 1)
  const normal = totais.recorrente_ciclo_centavos
  const bruto = cupom.tipo === 'percentual' ? Math.round(tabelaCiclo * cupom.valor / 100) : cupom.valor
  const comCupom = Math.max(PISO_CENTAVOS, tabelaCiclo - bruto)
  if (comCupom >= normal) return { codigo: cupom.codigo, situacao: 'nao_vantajoso' }
  return {
    codigo: cupom.codigo,
    situacao: 'aplicado',
    desconto_centavos: normal - comCupom,
    primeira_fatura_centavos: comCupom
  }
}

// Pedido não pago há mais tempo que isto deixa de segurar um uso, mesmo antes de a expiração o encerrar.
export const DIAS_USO_SEM_PAGAMENTO = 7

/**
 * Situação do cupom no banco (código já normalizado). `{ cupom: { id, codigo, tipo, valor } }` ou
 * `{ motivo: 'inexistente' | 'expirado' | 'esgotado' | 'nao_permitido' }`. Inativo conta como inexistente.
 * Usos = pedidos com o cupom fora de `falhou_na_criacao` e `expirado`, sem os que estão em
 * `aguardando_pagamento` há mais de `DIAS_USO_SEM_PAGAMENTO`. Com `travar` (só dentro de uma transação),
 * toma `pg_advisory_xact_lock` pelo id antes das contagens: a trava vale até o COMMIT ou ROLLBACK e não
 * exige privilégio na tabela (D3). Com `documento` (só o pedido), recusa o 2º uso pelo mesmo cliente com
 * `nao_permitido`, sem dizer o porquê: a resposta não pode confirmar que o documento é de um cliente.
 */
export async function buscarSituacaoCupom(executor, codigo, { travar = false, documento } = {}) {
  const resultado = await executor.query(
    `SELECT id, codigo, tipo, valor, limite_usos, (valido_ate IS NOT NULL AND valido_ate < now()) AS vencido
       FROM cupom WHERE codigo = $1 AND ativo`,
    [codigo]
  )
  const linha = resultado.rows[0]
  if (!linha) return { motivo: 'inexistente' }
  if (linha.vencido) return { motivo: 'expirado' }
  if (travar) {
    await executor.query("SELECT pg_advisory_xact_lock(hashtextextended('cupom:' || $1::text, 0))", [linha.id])
  }
  if (linha.limite_usos !== null) {
    const usos = await executor.query(
      `SELECT count(*)::int AS usos FROM pedido
        WHERE cupom_id = $1 AND estado NOT IN ('falhou_na_criacao', 'expirado')
          AND NOT (estado = 'aguardando_pagamento' AND criado_em < now() - make_interval(days => $2))`,
      [linha.id, DIAS_USO_SEM_PAGAMENTO]
    )
    if (usos.rows[0].usos >= linha.limite_usos) return { motivo: 'esgotado' }
  }
  if (documento !== undefined) {
    const doCliente = await executor.query(
      `SELECT 1 FROM pedido p JOIN cliente c ON c.id = p.cliente_id
        WHERE p.cupom_id = $1 AND c.documento = $2 AND p.estado NOT IN ('falhou_na_criacao', 'expirado')
        LIMIT 1`,
      [linha.id, documento]
    )
    if (doCliente.rows.length > 0) return { motivo: 'nao_permitido' }
  }
  return { cupom: { id: linha.id, codigo: linha.codigo, tipo: linha.tipo, valor: linha.valor } }
}
