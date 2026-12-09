// Faturas do painel (CIT-86, ADR 0008): histórico por assinatura do cliente da conta da
// sessão, uma chamada ao Asaas por assinatura (tudo ou nada). Estado por lista branca do
// status do Asaas; descrição montada pelo banco (nunca o texto do Asaas); links diretos do
// Asaas só pela regra de `urlFaturaSegura` e só nos estados que os pedem. Sem ids do Asaas
// na resposta. Sem dado pessoal no log: só códigos.
import { urlFaturaSegura } from '../pedidos/fatura.js'
import { consultarEmParalelo } from './asaas-paralelo.js'
import { listarAssinaturasDasFaturas } from './repositorio.js'

export const ESTADOS_FATURA = ['paga', 'pendente', 'vencida', 'estornada', 'em_processamento']
export const DESCRICOES_FATURA = ['Contas de e-mail, mensal', 'Contas de e-mail, anual', 'Domínios, anual']
// Uma chamada por assinatura, inclusive canceladas: até 8 por carga.
export const TETO_ASSINATURAS_FATURAS = 8

const PAGAS = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH', 'DUNNING_RECEIVED'])
// Recebida em negativação: paga, sem comprovante (P10).
const PAGA_SEM_COMPROVANTE = 'DUNNING_RECEIVED'
const PAGAVEIS = new Set(['pendente', 'vencida'])

// Lista branca: `estornada` só `REFUNDED`; qualquer outro status (DUNNING_REQUESTED,
// REFUND_*, CHARGEBACK_*, AWAITING_*, desconhecidos) é `em_processamento`, nunca `paga`.
function estadoDaFatura(status) {
  if (PAGAS.has(status)) return 'paga'
  if (status === 'PENDING') return 'pendente'
  if (status === 'OVERDUE') return 'vencida'
  if (status === 'REFUNDED') return 'estornada'
  return 'em_processamento'
}

function toleraRemocao(assinatura) {
  return assinatura.estado === 'cancelada' || assinatura.asaas_encerramento === 'removida'
}

function descricao({ tipo, ciclo }) {
  if (tipo === 'dominios') return 'Domínios, anual'
  return ciclo === 'anual' ? 'Contas de e-mail, anual' : 'Contas de e-mail, mensal'
}

// URL aprovada entra; a que não passa tem a chave omitida.
function comLink(fatura, chave, url) {
  const segura = urlFaturaSegura(url)
  if (segura) fatura[chave] = segura
}

function faturaDoItem(item, assinatura) {
  const estado = estadoDaFatura(item.status)
  const fatura = {
    emissao: item.emissao,
    descricao: descricao(assinatura),
    valor_centavos: item.valorCentavos,
    vencimento: item.vencimento,
    estado
  }
  if (estado === 'paga' && item.pagoEm) fatura.pago_em = item.pagoEm
  // Pedido cancelado ou assinatura cancelada: só histórico, sem link em estado nenhum.
  if (assinatura.pedido_estado !== 'cancelado' && assinatura.estado !== 'cancelada') {
    if (PAGAVEIS.has(estado)) {
      comLink(fatura, 'pagar_url', item.invoiceUrl)
      comLink(fatura, 'boleto_url', item.bankSlipUrl)
    } else if (estado === 'paga' && item.status !== PAGA_SEM_COMPROVANTE) {
      comLink(fatura, 'comprovante_url', item.transactionReceiptUrl)
    }
  }
  return fatura
}

// Vencimento decrescente; no empate, id do Asaas decrescente (ordem estável). O desempate é
// textual, não numérico (`pay_9` vem antes de `pay_10`): basta ser determinístico, porque o
// id do Asaas não é necessariamente a ordem de criação.
function maisRecentePrimeiro(a, b) {
  if (a.item.vencimento !== b.item.vencimento) return a.item.vencimento < b.item.vencimento ? 1 : -1
  return a.item.id < b.item.id ? 1 : a.item.id > b.item.id ? -1 : 0
}

/**
 * Monta o corpo de `GET /api/painel/faturas`. `conta` é a da sessão (`cliente_id` do banco).
 * Falha do banco propaga (a rota responde 503 com log `error`). Asaas indisponível (falha,
 * prazo, formato, `sem_adaptador`) → log `warn` e null (a rota responde 503). Mais de
 * `TETO_ASSINATURAS_FATURAS` assinaturas → `excesso: true`, sem chamada.
 */
export async function montarFaturas({ banco, asaas, conta, log, faturaTimeoutMs }) {
  const assinaturas = await listarAssinaturasDasFaturas(banco, conta.cliente_id)
  const vazia = { faturas: [], ha_mais_antigas: false }
  if (assinaturas.length === 0) return vazia

  // CIT-290: assinatura `cancelada` ou removida no Asaas pelo plano B → 404 é lista vazia (as demais seguem tudo ou nada).
  const removiveis = new Set(assinaturas.filter(toleraRemocao).map((a) => a.asaas_assinatura_id))
  const consulta = await consultarEmParalelo({
    ids: assinaturas.map((a) => a.asaas_assinatura_id),
    consultar: asaas && ((id, opcoes) => asaas.listarFaturas(id, opcoes).catch((err) => {
      if (removiveis.has(id) && err?.tipo === 'http_4xx' && err.status === 404) return { itens: [], temMais: false }
      throw err
    })),
    teto: TETO_ASSINATURAS_FATURAS,
    timeoutMs: faturaTimeoutMs
  })
  if (consulta.codigo) {
    log.warn({ codigo: consulta.codigo }, 'faturas indisponíveis')
    return consulta.codigo === 'excesso_assinaturas' ? { ...vazia, excesso: true } : null
  }

  // Item de outra assinatura (ou com `subscription` null ou ausente) é descartado.
  const itens = consulta.resultados.flatMap(({ itens: lista }, i) => lista
    .filter((item) => item.subscription === assinaturas[i].asaas_assinatura_id)
    .map((item) => ({ item, assinatura: assinaturas[i] })))
  return {
    faturas: itens.sort(maisRecentePrimeiro).map(({ item, assinatura }) => faturaDoItem(item, assinatura)),
    ha_mais_antigas: consulta.resultados.some((r) => r.temMais)
  }
}
