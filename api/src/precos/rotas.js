// POST /api/orcamento: rota pública, sem banco (ADR 0012). Schemas gerados de
// `tabela.js`, sem número de limite nem lista de chaves escritos à mão.
// Com `CUPOM_HABILITADO` (CIT-100), o corpo aceita `cupom` e só então a rota usa o limitador
// (`LIMITES.cupom`) e o banco; desligada, o campo é recusado com 400.
import { LIMITES as LIMITES_TAXA, prefixoIpv6De48, resposta429, responderLimite } from '../limite/limitador.js'
import { PADRAO_CUPOM, buscarSituacaoCupom, calcularCupom, normalizarCupom } from './cupom.js'
import { ADDONS, CONTAS, LIMITES } from './tabela.js'
import { calcularOrcamento, validarLimites } from './servico.js'

const CICLOS = ['mensal', 'anual']
const PLANOS_SKYBOX = Object.keys(ADDONS.skybox)
const TIPOS_DOMINIO = ['novo', 'existente']

function inteiro(maximo) {
  return { type: 'integer', minimum: 0, maximum: maximo }
}

function objetoFechado(properties, required = []) {
  return { type: 'object', additionalProperties: false, required, properties }
}

// Schema do corpo do orçamento. Com `pedido: true` (CIT-61), `dominio` é obrigatório
// e leva também o `nome`; o pedido acrescenta os próprios campos por cima. Com `cupom: true`
// (CIT-100), aceita o código opcional.
export function criarCorpoOrcamento({ pedido = false, cupom = false } = {}) {
  const dominio = pedido
    ? objetoFechado({
      tipo: { type: 'string', enum: TIPOS_DOMINIO },
      nome: { type: 'string', minLength: 1, maxLength: 253 }
    }, ['tipo', 'nome'])
    : objetoFechado({ tipo: { type: 'string', enum: TIPOS_DOMINIO } }, ['tipo'])
  return objetoFechado({
    ciclo: { type: 'string', enum: CICLOS },
    contas: objetoFechado(Object.fromEntries(Object.keys(CONTAS).map((tipo) => [tipo, inteiro(LIMITES.contasPorTipo)]))),
    addons: objetoFechado({
      ...Object.fromEntries(LIMITES.addonsAVenda.map((chave) => [chave, inteiro(LIMITES.addonsPorContaMax)])),
      extraDom: inteiro(LIMITES.extraDom)
    }),
    dominio,
    ...(cupom ? { cupom: { type: 'string', pattern: PADRAO_CUPOM } } : {})
  }, pedido ? ['ciclo', 'contas', 'dominio'] : ['ciclo', 'contas'])
}

const corpoOrcamento = criarCorpoOrcamento()

const camposCentavos = [
  'unit_atual_centavos',
  'unit_tabela_centavos',
  'unit_cobrado_centavos',
  'tabela_centavos',
  'atual_centavos',
  'subtotal_centavos'
]

const itemOrcamento = objetoFechado({
  tipo: { type: 'string', enum: ['conta', 'addon'] },
  chave: { type: 'string' },
  plano: { type: 'string', enum: PLANOS_SKYBOX },
  quantidade: { type: 'integer' },
  ...Object.fromEntries(camposCentavos.map((campo) => [campo, { type: 'integer' }])),
  descontos: {
    type: 'array',
    items: objetoFechado({ rotulo: { type: 'string' }, valor_centavos: { type: 'integer' } }, ['rotulo', 'valor_centavos'])
  }
}, ['tipo', 'chave', 'quantidade', ...camposCentavos, 'descontos'])

const avulsoOrcamento = objetoFechado({
  tipo: { type: 'string', enum: ['dominio_principal', 'dominio_extra'] },
  quantidade: { type: 'integer' },
  periodo: { type: 'string', enum: ['ano'] },
  unit_centavos: { type: 'integer' },
  subtotal_centavos: { type: 'integer' }
}, ['tipo', 'quantidade', 'periodo', 'unit_centavos', 'subtotal_centavos'])

const camposTotais = [
  'recorrente_mensal_centavos',
  'recorrente_ciclo_centavos',
  'tabela_mensal_centavos',
  'economia_mensal_centavos',
  'avulso_centavos'
]

export const respostaOrcamento = objetoFechado({
  versao_tabela: { type: 'string' },
  ciclo: { type: 'string', enum: CICLOS },
  itens: { type: 'array', items: itemOrcamento },
  avulsos: { type: 'array', items: avulsoOrcamento },
  totais: objetoFechado(Object.fromEntries(camposTotais.map((campo) => [campo, { type: 'integer' }])), camposTotais)
}, ['versao_tabela', 'ciclo', 'itens', 'avulsos', 'totais'])

// Resposta com o bloco opcional do cupom: `motivo` só em `invalido`; valores só em `aplicado`.
export const respostaOrcamentoComCupom = {
  ...respostaOrcamento,
  properties: {
    ...respostaOrcamento.properties,
    cupom: objetoFechado({
      codigo: { type: 'string' },
      situacao: { type: 'string', enum: ['aplicado', 'nao_vantajoso', 'invalido'] },
      motivo: { type: 'string', enum: ['inexistente', 'expirado', 'esgotado', 'indisponivel'] },
      desconto_centavos: { type: 'integer' },
      primeira_fatura_centavos: { type: 'integer' }
    }, ['codigo', 'situacao'])
  }
}

// Consome `LIMITES.cupom`. Limitador ausente, fora ou com erro → 'indisponivel' (o orçamento sai
// sem desconto, sem consultar o código); estouro → 'excedido', com o 429 já respondido.
async function consumirCupom(limitador, request, reply) {
  if (!limitador?.pronto()) return 'indisponivel'
  let resultado
  try {
    const regras = [{ rota: 'cupom', tipo: 'ip', valor: request.ip }]
    if (LIMITES_TAXA.cupom.ip48 !== undefined && prefixoIpv6De48(request.ip) !== null) {
      regras.push({ rota: 'cupom', tipo: 'ip48', valor: request.ip })
    }
    regras.push({ rota: 'cupom', tipo: 'global', valor: 'cupom' })
    resultado = await limitador.consumir(regras)
  } catch (erro) {
    request.log.error({ codigo: erro.code ?? erro.name }, 'falha no limitador de tentativas')
    return 'indisponivel'
  }
  if (!resultado.excedida) return 'ok'
  request.log.warn({ rota: 'cupom', tipo: resultado.excedida.regra.tipo }, 'limite de tentativas excedido')
  responderLimite(reply, resultado.excedida.pttl, resultado.excedida.janelaMs)
  return 'excedido'
}

// `cupomHabilitado`, `banco` e `limitador` só chegam com a flag ligada (app.js).
export default async function rotasPrecos(app, { cupomHabilitado = false, banco, limitador } = {}) {
  const schema = cupomHabilitado
    ? { body: criarCorpoOrcamento({ cupom: true }), response: { 200: respostaOrcamentoComCupom, 429: resposta429 } }
    : { body: corpoOrcamento, response: { 200: respostaOrcamento } }

  app.post('/orcamento', { schema }, async (request, reply) => {
    const campos = validarLimites(request.body)
    if (campos.length > 0) return reply.code(400).send({ erro: 'validacao', campos })
    const orcamento = calcularOrcamento(request.body)
    if (!cupomHabilitado || request.body.cupom === undefined) return orcamento

    const codigo = normalizarCupom(request.body.cupom)
    const invalido = (motivo) => ({ ...orcamento, cupom: { codigo, situacao: 'invalido', motivo } })
    const vaga = await consumirCupom(limitador, request, reply)
    if (vaga === 'excedido') return reply
    if (vaga === 'indisponivel') return invalido('indisponivel')
    let situacao
    try {
      situacao = await buscarSituacaoCupom(banco, codigo)
    } catch (erro) {
      request.log.error({ code: erro?.code, routine: erro?.routine }, 'erro de banco no cupom')
      return invalido('indisponivel')
    }
    if (situacao.motivo) return invalido(situacao.motivo)
    return { ...orcamento, cupom: calcularCupom(situacao.cupom, orcamento) }
  })
}
