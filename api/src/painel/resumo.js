// Resumo do dashboard do painel (CIT-73, ADR 0008): estado do serviço, domínio, contas por
// tipo, add-ons e próxima fatura, só do cliente da conta da sessão. Contratado e add-ons
// vêm do `pedido.itens` (retrato da compra), somados entre os pedidos; as contas, das
// quantidades atuais da assinatura (`assinatura_quantidade`, CIT-83) quando houver. O que vem do banco
// fora do formato é ignorado (ou vira null nos campos anuláveis), nunca um 500 pelo schema.
// A fatura é tudo ou nada: qualquer falha do Asaas vira `{ disponivel: false }`.
// Sem dado pessoal no log: só códigos.
import { ROTULOS_ADDONS, ROTULOS_CONTAS, ROTULOS_SKYBOX } from '../pedidos/estados.js'
import { urlFaturaSegura } from '../pedidos/fatura.js'
import { consultarEmParalelo } from './asaas-paralelo.js'
import { listarPedidosDoResumo } from './repositorio.js'

export const ESTADOS_RESUMO = ['ativa', 'em_ativacao', 'dominio_pendente', 'suspensa', 'sem_servico']
export const CHAVES_ADDON = [...Object.keys(ROTULOS_ADDONS), 'skybox']
export const PLANOS_SKYBOX = Object.keys(ROTULOS_SKYBOX)
// Duas chamadas por assinatura (OVERDUE e PENDING): até 8 por carga do dashboard.
export const TETO_ASSINATURAS = 4
export const FATURA_TIMEOUT_MS = 5000

const EM_ATIVACAO = new Set(['pago', 'falha_no_provisionamento', 'aguardando_registro_de_dominio'])
const DATA = /^\d{4}-\d{2}-\d{2}$/
const STATUS_FATURA = { PENDING: 'pendente', OVERDUE: 'vencida' }

function quantidadeValida(item) {
  return Number.isSafeInteger(item?.quantidade) && item.quantidade > 0
}

function nomeValido(dominio) {
  return typeof dominio?.nome === 'string' && dominio.nome.length > 0
}

// Prioridade da Decisão 1 do plano: suspensa > sem_servico > dominio_pendente > em_ativacao > ativa.
function estadoDoServico(conta, pedidos) {
  if (conta.estado === 'suspensa') return 'suspensa'
  if (pedidos.length === 0) return 'sem_servico'
  if (pedidos.some((p) => p.estado === 'aguardando_pagamento_do_dominio')) return 'dominio_pendente'
  if (pedidos.some((p) => EM_ATIVACAO.has(p.estado))) return 'em_ativacao'
  return 'ativa'
}

function somarItens(pedidos) {
  const contas = Object.fromEntries(Object.keys(ROTULOS_CONTAS).map((tipo) => [tipo, 0]))
  const addons = new Map()
  for (const pedido of pedidos) {
    const itens = Array.isArray(pedido.itens?.itens) ? pedido.itens.itens : []
    const quantidades = pedido.quantidades !== null && typeof pedido.quantidades === 'object' ? pedido.quantidades : null
    if (quantidades) {
      for (const tipo of Object.keys(contas)) {
        if (Number.isSafeInteger(quantidades[tipo]) && quantidades[tipo] > 0) contas[tipo] += quantidades[tipo]
      }
    }
    for (const item of itens) {
      if (!quantidadeValida(item)) continue
      if (item.tipo === 'conta' && Object.hasOwn(ROTULOS_CONTAS, item.chave)) {
        if (!quantidades) contas[item.chave] += item.quantidade
      } else if (item.tipo === 'addon') {
        let chave = null
        if (item.chave === 'skybox') {
          if (Object.hasOwn(ROTULOS_SKYBOX, item.plano)) chave = `skybox:${item.plano}`
        } else if (Object.hasOwn(ROTULOS_ADDONS, item.chave)) {
          chave = item.chave
        }
        if (chave) addons.set(chave, (addons.get(chave) ?? 0) + item.quantidade)
      }
    }
  }
  const ordem = [...Object.keys(ROTULOS_ADDONS), ...PLANOS_SKYBOX.map((plano) => `skybox:${plano}`)]
  return {
    contas: Object.fromEntries(Object.entries(contas).map(([tipo, contratadas]) => [tipo, { contratadas, em_uso: null }])),
    addons: ordem.filter((chave) => addons.has(chave)).map((chave) => {
      const [base, plano] = chave.split(':')
      return plano ? { chave: base, plano, quantidade: addons.get(chave) } : { chave: base, quantidade: addons.get(chave) }
    })
  }
}

// Premissa: todo pedido somado tem um `pedido_dominio` principal (o índice único garante no
// máximo um, e o serviço de pedidos sempre grava um). Sem principal válido em nenhum pedido
// somado, `dominio` é null, e `fatura_dominio_url` vai junto: em `dominio_pendente` a tela
// mostra então o aviso do e-mail, sem link. Não vale a pena um objeto `dominio` só com a URL.
function dominioDoResumo(pedidos, estado) {
  const dominios = pedidos.flatMap((p) => (Array.isArray(p.dominios) ? p.dominios : [])).filter(nomeValido)
  const principal = pedidos
    .map((p) => (Array.isArray(p.dominios) ? p.dominios : []).find((d) => d?.papel === 'principal' && nomeValido(d)))
    .find(Boolean)
  if (!principal) return null
  const dominio = {
    principal: principal.nome,
    extras: Math.max(dominios.length - 1, 0),
    vencimento: typeof principal.registro_expira_em === 'string' && DATA.test(principal.registro_expira_em)
      ? principal.registro_expira_em
      : null
  }
  // Mesma regra do ADR 0016 (status do pedido): nunca com fatura retida, só URL do Asaas.
  if (estado === 'dominio_pendente') {
    const pedido = pedidos.find((p) => p.estado === 'aguardando_pagamento_do_dominio')
    const assinatura = (Array.isArray(pedido.assinaturas) ? pedido.assinaturas : []).find((a) => a?.tipo === 'dominios')
    const url = pedido.fatura_retida === false ? urlFaturaSegura(assinatura?.url_primeira_fatura) : null
    if (url) dominio.fatura_dominio_url = url
  }
  return dominio
}

// As cobranças em aberto formam um conjunto só: o grupo das vencidas de menor vencimento,
// senão o das pendentes de menor vencimento, com os valores somados (mesma data e status).
function proximaFatura(cobrancas) {
  const vencidas = cobrancas.filter((c) => c.status === 'OVERDUE')
  const grupo = vencidas.length > 0 ? vencidas : cobrancas.filter((c) => c.status === 'PENDING')
  if (grupo.length === 0) return { disponivel: true }
  const vencimento = grupo.reduce((menor, c) => (c.vencimento < menor ? c.vencimento : menor), grupo[0].vencimento)
  const valor = grupo.filter((c) => c.vencimento === vencimento).reduce((soma, c) => soma + c.valorCentavos, 0)
  return { disponivel: true, valor_centavos: valor, vencimento, status: STATUS_FATURA[grupo[0].status] }
}

async function faturaDoResumo({ pedidos, asaas, log, faturaTimeoutMs }) {
  const assinaturas = pedidos
    .flatMap((p) => (Array.isArray(p.assinaturas) ? p.assinaturas : []))
    .filter((a) => a?.tipo === 'contas' || a?.tipo === 'dominios')
  // CIT-290: assinatura removida no Asaas pelo plano B (ainda `cancelamento_solicitado`) → 404 é "sem
  // próxima cobrança". `cancelada` nunca chega aqui (`listarPedidosDoResumo`).
  const removiveis = new Set(assinaturas
    .filter((a) => a.asaas_encerramento === 'removida')
    .map((a) => a.asaas_assinatura_id))
  const consulta = await consultarEmParalelo({
    ids: assinaturas.map((a) => a.asaas_assinatura_id),
    consultar: asaas && ((id, opcoes) => asaas.proximaCobranca(id, opcoes).catch((err) => {
      if (removiveis.has(id) && err?.tipo === 'http_4xx' && err.status === 404) return []
      throw err
    })),
    teto: TETO_ASSINATURAS,
    timeoutMs: faturaTimeoutMs
  })
  if (consulta.codigo) {
    log.warn({ codigo: consulta.codigo }, 'fatura indisponível')
    return { disponivel: false }
  }
  return proximaFatura(consulta.resultados.flat())
}

/**
 * Monta o corpo de `GET /api/painel/resumo`. `conta` é a da sessão (`buscarContaPorId`, com
 * `cliente_id` do banco). Falha do banco propaga (a rota responde 503 `resumo_indisponivel`).
 */
export async function montarResumo({ banco, asaas, conta, log, faturaTimeoutMs = FATURA_TIMEOUT_MS }) {
  const pedidos = await listarPedidosDoResumo(banco, conta.cliente_id)
  const estado = estadoDoServico(conta, pedidos)
  const { contas, addons } = somarItens(pedidos)
  // `sem_servico`: nenhuma chamada ao Asaas, mesmo com cobrança antiga de pedido cancelado.
  const fatura = pedidos.length === 0
    ? { disponivel: true }
    : await faturaDoResumo({ pedidos, asaas, log, faturaTimeoutMs })
  return { estado, dominio: dominioDoResumo(pedidos, estado), contas, addons, fatura }
}
