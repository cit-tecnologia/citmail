// Constantes e funções puras do provisionamento, sem dependências: o modelo de e-mail `conta_ativada` (CIT-227)
// as importa daqui, não de `job.js`, para não criar ciclo de importação. `job.js` as reexporta.
export const LOCAL_TITULAR = 'contato'
// Cotas da maior para a menor: o titular fica com a maior contratada.
export const TIPOS_CONTA = Object.freeze(['50gb', '25gb', '5gb'])

/**
 * Plano da caixa do titular: `{ plano, licencasANomear }` ou null sem conta contratada. Quantidades de
 * `assinatura_quantidade` têm precedência; sem elas, `itens.itens[]` (`tipo: 'conta'`).
 */
export function planoDoPedido({ quantidades, itens }) {
  const contas = Object.fromEntries(TIPOS_CONTA.map((tipo) => [tipo, 0]))
  if (quantidades !== null && typeof quantidades === 'object') {
    for (const tipo of TIPOS_CONTA) {
      if (Number.isSafeInteger(quantidades[tipo]) && quantidades[tipo] > 0) contas[tipo] = quantidades[tipo]
    }
  } else {
    for (const item of Array.isArray(itens?.itens) ? itens.itens : []) {
      if (item?.tipo === 'conta' && Object.hasOwn(contas, item.chave) && Number.isSafeInteger(item.quantidade) && item.quantidade > 0) {
        contas[item.chave] += item.quantidade
      }
    }
  }
  const plano = TIPOS_CONTA.find((tipo) => contas[tipo] > 0)
  if (!plano) return null
  return {
    plano,
    licencasANomear: { '5gb': contas['5gb'], '25gb': contas['25gb'], '50gb': contas['50gb'], [plano]: contas[plano] - 1 }
  }
}

/** Nome do domínio normalizado como na reserva (minúsculas, sem ponto final); também usado pelo DNS (CIT-333). */
export function normalizarDominio(nome) {
  return String(nome).toLowerCase().replace(/\.+$/, '')
}
