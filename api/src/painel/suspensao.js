// Faturas da conta suspensa por inadimplência (#355, ADR 0018): corpo de `GET /api/painel/suspensao`.
// Pendências abertas de `inadimplencia_cobranca` da conta da sessão, as `contas` primeiro (só elas reativam,
// regra do job), até `MAX_PENDENCIAS`; valor, situação e link vêm de um `buscarPagamento` por item, sem cache,
// em paralelo com falha parcial (`Promise.allSettled`) e prazo comum. Link só para `PENDING`/`OVERDUE` e só
// pela regra de `urlFaturaDoAmbiente`. A rota nunca reativa nem grava nada. Sem ids (internos ou do Asaas) na
// resposta; log só com códigos e contagens, nunca URL ou valor.
import { MAX_PENDENCIAS, STATUS_PAGO, STATUS_REMOVIDO } from '../inadimplencia/vocabulario.js'
import { urlFaturaDoAmbiente } from '../pedidos/fatura.js'

export const MAX_FATURAS_SUSPENSAO = MAX_PENDENCIAS
const PAGAVEIS = new Set(['PENDING', 'OVERDUE'])

async function lerPendencias(executor, contaId) {
  const { rows } = await executor.query(
    `SELECT cobranca_asaas_id, tipo, vencimento::text AS vencimento
       FROM inadimplencia_cobranca
      WHERE conta_titular_id = $1 AND situacao = 'aberta'
      ORDER BY (tipo = 'contas') DESC, vencimento, id
      LIMIT $2`,
    [contaId, MAX_FATURAS_SUSPENSAO]
  )
  return rows
}

// `{ fatura, indisponivel }` ou null (item omitido: removido no Asaas ou 404).
function faturaDoItem(pendencia, resultado, asaasBaseUrl) {
  const base = { tipo: pendencia.tipo, vencimento: pendencia.vencimento }
  if (resultado.status === 'rejected') {
    if (resultado.reason?.status === 404) return null
    return { fatura: { ...base, situacao: 'aberta' }, indisponivel: true, codigo: resultado.reason?.tipo ?? resultado.reason?.name ?? 'desconhecido' }
  }
  const { status, value, invoiceUrl } = resultado.value
  if (STATUS_PAGO.includes(status)) return { fatura: { ...base, situacao: 'paga' }, indisponivel: false }
  if (status === STATUS_REMOVIDO) return null
  const fatura = { ...base, situacao: 'aberta', valor_centavos: Math.round(value * 100) }
  if (!PAGAVEIS.has(status)) return { fatura, indisponivel: true, codigo: 'status_sem_link' }
  const url = urlFaturaDoAmbiente(invoiceUrl, asaasBaseUrl)
  if (url === null) return { fatura, indisponivel: true, codigo: 'url_recusada' }
  fatura.pagar_url = url
  return { fatura, indisponivel: false }
}

/**
 * `conta` é a da sessão. Fora de `suspensa` → `{ faturas: [] }` sem banco nem Asaas. Falha do banco propaga
 * (a rota responde 503 `suspensao_indisponivel`). Sem adaptador, falha, prazo ou resposta inválida de um item:
 * o item sai `aberta` sem link (e sem valor) e o corpo leva `indisponivel: true`; os demais seguem.
 */
export async function montarSuspensao({ banco, asaas, conta, log, faturaTimeoutMs, asaasBaseUrl }) {
  if (conta.estado !== 'suspensa') return { faturas: [] }
  const pendencias = await lerPendencias(banco, conta.id)
  if (pendencias.length === 0) return { faturas: [] }

  let resultados
  if (!asaas) {
    resultados = pendencias.map(() => ({ status: 'rejected', reason: { tipo: 'sem_adaptador' } }))
  } else {
    const controlador = new AbortController()
    const prazo = setTimeout(() => controlador.abort(), faturaTimeoutMs)
    try {
      resultados = await Promise.allSettled(pendencias.map((p) =>
        asaas.buscarPagamento(p.cobranca_asaas_id, { signal: controlador.signal })))
    } finally {
      clearTimeout(prazo)
    }
  }

  const itens = pendencias.map((p, i) => faturaDoItem(p, resultados[i], asaasBaseUrl)).filter(Boolean)
  const falhas = itens.filter((item) => item.indisponivel)
  if (falhas.length > 0) {
    log.warn({ codigos: [...new Set(falhas.map((f) => f.codigo))], falhas: falhas.length }, 'link de fatura da suspensão indisponível')
  }
  return { faturas: itens.map((item) => item.fatura), ...(falhas.length > 0 ? { indisponivel: true } : {}) }
}
