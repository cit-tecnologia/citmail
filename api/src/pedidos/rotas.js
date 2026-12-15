// POST /api/pedidos (ADR 0014; CIT-61): cria o cliente e as assinaturas no Asaas.
// Registrada só com `PEDIDOS_HABILITADO` (app.js). O corpo é o do orçamento com
// `dominio.nome`, mais `dominios_extras`, `cliente`, `chave_idempotencia`,
// `versao_tabela`, `total_exibido_centavos` e `aceite` (CIT-62); todo objeto é fechado
// (campo de cartão → 400). Limite por IP e teto global (CIT-233, `LIMITES.pedido` do
// limitador): o 400 do schema não consome; sem limitador ou com o Redis fora → 503
// `pedido_indisponivel` (falha fechada); estouro → 429.
// POST /api/pedidos/status (ADR 0016; CIT-69): consulta pelo token de acompanhamento, só
// com o pool; responde mesmo sem adaptador do Asaas (fora do 503).
import { consumirPorIp, normalizarIp, resposta429 } from '../limite/limitador.js'
import { criarCorpoOrcamento } from '../precos/rotas.js'
import { LIMITES } from '../precos/tabela.js'
import { buscarStatusPorToken } from './repositorio.js'
import { AVISO_FATURA_PENDENTE, criarServicoPedidos } from './servico.js'
import { hashDoToken, tokenValido } from './token.js'
import { urlFaturaSegura } from './fatura.js'

function objetoFechado(properties, required = Object.keys(properties)) {
  return { type: 'object', additionalProperties: false, required, properties }
}

const texto = (minLength, maxLength) => ({ type: 'string', minLength, maxLength })
// Texto livre do contato sem caracteres de controle nem invisíveis (`\p{C}`): vai ao
// Asaas e ao banco. O Ajv compila `pattern` com a flag `u`.
const textoContato = (minLength, maxLength) => ({ ...texto(minLength, maxLength), pattern: '^\\P{C}*$' })

const baseOrcamento = criarCorpoOrcamento({ pedido: true })

// Sem `cupom`; com `CUPOM_HABILITADO` (CIT-100), a rota usa `corpoPedidoComCupom`.
export const corpoPedido = {
  ...baseOrcamento,
  required: [
    ...baseOrcamento.required, 'chave_idempotencia', 'versao_tabela', 'total_exibido_centavos', 'cliente', 'aceite'
  ],
  properties: {
    ...baseOrcamento.properties,
    chave_idempotencia: {
      type: 'string',
      pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    },
    versao_tabela: texto(1, 32),
    total_exibido_centavos: { type: 'integer', minimum: 0, maximum: 1000000000 },
    dominios_extras: { type: 'array', maxItems: LIMITES.extraDom, items: texto(1, 253) },
    cliente: objetoFechado({
      nome: textoContato(2, 100),
      email: { type: 'string', format: 'email', maxLength: 254, pattern: '^\\P{C}*$' },
      telefone: textoContato(10, 20),
      documento: textoContato(11, 20)
    }),
    // Corpo sem coerção (app.js): `"true"` não vira `true`.
    aceite: objetoFechado({
      termos: { type: 'boolean', const: true },
      versao_termos: { ...texto(1, 32), pattern: '^[0-9A-Za-z._-]+$' },
      versao_privacidade: { ...texto(1, 64), pattern: '^[0-9A-Za-z._-]+$' }
    })
  }
}

export const corpoPedidoComCupom = {
  ...corpoPedido,
  properties: {
    ...corpoPedido.properties,
    cupom: criarCorpoOrcamento({ pedido: true, cupom: true }).properties.cupom,
    // 1ª fatura das contas mostrada na tela: só para comparar com a do servidor (409 se divergir).
    primeira_fatura_exibida_centavos: { type: 'integer', minimum: 0, maximum: 1000000000 }
  }
}

const tipoTexto = { type: 'string' }
const respostaAsaas = objetoFechado({ erro: tipoTexto, mensagem: tipoTexto })
const respostaErro = objetoFechado({ erro: tipoTexto })

const respostas = {
  201: objetoFechado({
    pedidoId: tipoTexto,
    estado: tipoTexto,
    faturas: {
      type: 'array',
      items: objetoFechado({
        tipo: { type: 'string', enum: ['contas', 'dominios'] },
        url: { type: ['string', 'null'] }
      })
    },
    aviso: { type: 'string', enum: [AVISO_FATURA_PENDENTE] },
    token: tipoTexto
  }, ['pedidoId', 'estado', 'faturas', 'token']),
  409: objetoFechado({
    erro: tipoTexto,
    motivo: { type: 'string', enum: ['inexistente', 'expirado', 'esgotado', 'nao_permitido'] },
    mensagem: tipoTexto,
    total_centavos: { type: 'integer' },
    versao_tabela: tipoTexto,
    versao_termos: tipoTexto,
    versao_privacidade: tipoTexto
  }, ['erro']),
  422: respostaErro,
  429: resposta429,
  502: respostaAsaas,
  503: respostaErro,
  504: respostaAsaas
}

// Estado → etapa exposta (ADR 0016): o estado cru nunca sai na resposta.
const ETAPAS = {
  criando: 'aguardando_confirmacao',
  aguardando_pagamento: 'aguardando_confirmacao',
  aguardando_pagamento_do_dominio: 'dominio_pendente',
  aguardando_registro_de_dominio: 'registro_dominio',
  pago: 'ativando',
  falha_no_provisionamento: 'ativando',
  ativo: 'ativo',
  falhou_na_criacao: 'erro_criacao',
  cancelado: 'cancelado',
  expirado: 'expirado'
}
const ETAPA_DESCONHECIDA = 'em_analise'

// Corpo fechado; token fora do padrão responde o mesmo 404 do inexistente.
export const corpoStatus = objetoFechado({ token: { type: 'string', maxLength: 128 } })

const respostasStatus = {
  200: objetoFechado({
    etapa: { type: 'string', enum: [...new Set([...Object.values(ETAPAS), ETAPA_DESCONHECIDA])] },
    dominioNovo: { type: 'boolean' },
    faturaContasUrl: tipoTexto,
    faturaDominioUrl: tipoTexto
  }, ['etapa', 'dominioNovo']),
  404: respostaErro
}

// `urlFaturaSegura` em `fatura.js` (CIT-73), reexportada para quem a importa daqui.
export { urlFaturaSegura }

// Lista branca (ADR 0016): etapa, domínio novo e as URLs das faturas em aberto, nunca com
// fatura retida. Sem id, nome, e-mail, domínio, valores nem datas.
function corpoDoStatus(linha) {
  const etapa = ETAPAS[linha.estado] ?? ETAPA_DESCONHECIDA
  const corpo = { etapa, dominioNovo: linha.dominio_novo }
  if (linha.fatura_retida) return corpo
  const urlContas = etapa === 'aguardando_confirmacao' ? urlFaturaSegura(linha.url_contas) : null
  const dominioEmAberto = etapa === 'dominio_pendente' ||
    (etapa === 'aguardando_confirmacao' && linha.dominio_novo && linha.dominio_em_aberto)
  const urlDominio = dominioEmAberto ? urlFaturaSegura(linha.url_dominios) : null
  if (urlContas) corpo.faturaContasUrl = urlContas
  if (urlDominio) corpo.faturaDominioUrl = urlDominio
  return corpo
}

const NAO_ENCONTRADO = { erro: 'nao_encontrado' }

export default async function rotasPedidos(app, opcoes) {
  // Antes do ramo do 503: só o pool. O token vai no corpo, que não é logado (ADR 0013).
  app.post('/pedidos/status', { schema: { body: corpoStatus, response: respostasStatus } }, async (request, reply) => {
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer')
    const { token } = request.body
    const linha = tokenValido(token) ? await buscarStatusPorToken(app.banco, hashDoToken(token)) : null
    if (!linha) return reply.code(404).send(NAO_ENCONTRADO)
    return reply.code(200).send(corpoDoStatus(linha))
  })

  const {
    asaas, asaasTimeoutMs, agora, versaoTabela, versaoTermos, versaoPrivacidade, prazoPedidoMs, prazoCriandoMs,
    limitador, cupomHabilitado = false, esperasCobrancaMs
  } = opcoes
  // Sem adaptador (fora de produção, sem chave): 503 sem tocar no banco.
  const servico = asaas
    ? criarServicoPedidos({
      pool: app.banco, asaas, asaasTimeoutMs, agora, versaoTabela, versaoTermos, versaoPrivacidade, prazoPedidoMs, prazoCriandoMs,
      esperasCobrancaMs
    })
    : null

  app.post('/pedidos', { schema: { body: cupomHabilitado ? corpoPedidoComCupom : corpoPedido, response: respostas } }, async (request, reply) => {
    if (!servico) return reply.code(503).send({ erro: 'asaas_nao_configurado' })
    // IP inválido antes do limitador, pelo critério dele (`normalizarIp` do limitador lança; sem
    // tratar aqui viraria 503): o mesmo 500 do serviço (ADR 0014, decisão 11), sem o valor no log.
    try {
      normalizarIp(request.ip)
    } catch {
      request.log.warn('ip inválido')
      return reply.code(500).send({ erro: 'interno', requestId: request.id })
    }
    if (!(await consumirPorIp({ limitador, request, reply, rota: 'pedido', erro503: 'pedido_indisponivel' }))) {
      return reply
    }
    // IP do aceite: `request.ip` (trustProxy só no loopback), nunca um header lido à mão.
    const { status, corpo } = await servico.criarPedido(request.body, {
      log: request.log, requestId: request.id, ip: request.ip
    })
    // O 201 leva o token de acompanhamento (ADR 0016): nada de cache intermediário.
    if (status === 201) reply.header('cache-control', 'no-store')
    return reply.code(status).send(corpo)
  })
}
