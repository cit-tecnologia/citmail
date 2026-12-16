// Login do painel (ADR 0008; CIT-70): POST /api/painel/login, POST /api/painel/logout e
// GET /api/painel/sessao (com `modo`, #355; modo restrito no ADR 0018). Registradas só com `PAINEL_HABILITADO` (app.js). Sem sessões
// (fora de produção sem `REDIS_URL`) ou com o Redis fora, 503 antes do banco e do hash.
// Toda resposta leva `Cache-Control: no-store`.
// Limite de tentativas do login (CIT-78, ADR 0013): `Origin` → schema → Redis pronto
// (sessões e limitador) → limite por IP → limite por e-mail (falhas; o sucesso apaga) →
// banco → Argon2. O 429 sai antes do banco e do hash.
import { registrarAuditoria } from '../auditoria/servico.js'
import { buscarContaParaLogin, buscarContaPorId } from '../contas/repositorio.js'
import {
  CANCELAMENTO_TIMEOUT_MS, gerarSufixoProtocolo, lerCancelamento, MOTIVOS_CANCELAMENTO, solicitarCancelamento
} from './cancelamento.js'
import { dadosDeCriacao, preverCriacao, solicitarCriacao } from '../caixas/criacao.js'
import { preverExclusao, solicitarExclusaoDeCaixa } from '../caixas/exclusao.js'
import { BLOQUEIOS_EXCLUSAO, MOTIVOS_FALHA, MOTIVOS_FALHA_EXCLUSAO } from '../caixas/vocabulario.js'
import { lerCaixasDoPainel, TETO_CAIXAS, TETO_NAO_CRIADAS } from './caixas.js'
import { alterarDados, DADOS_TIMEOUT_MS, lerDados } from './dados.js'
import { lerExclusao, solicitarExclusao } from './exclusao.js'
import { trocarSenhaDaCaixa } from './senha-caixa.js'
import { ESTADOS_DNS, NS_STATUS, SITUACOES_DNS, lerDnsDoPainel, solicitarVerificacaoDns } from './dns.js'
import { DESCRICOES_FATURA, ESTADOS_FATURA, montarFaturas } from './faturas.js'
import { consumirNaRota, consumirPorConta, EMAIL_ASCII, LIMITES, responderLimite, resposta429, segundosDeEspera } from '../limite/limitador.js'
import { HASH_FALSO, hashPadrao } from './senha.js'
import { CHAVES_ADDON, ESTADOS_RESUMO, FATURA_TIMEOUT_MS, montarResumo, PLANOS_SKYBOX } from './resumo.js'
import { MAX_FATURAS_SUSPENSAO, montarSuspensao } from './suspensao.js'

export const COOKIE_SESSAO = '__Host-citmail_sessao'
// `__Host-`: `Secure`, `Path=/` e sem `Domain`. Sem `Max-Age`/`Expires`: cookie de sessão do navegador.
const OPCOES_COOKIE = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' }

const respostaErro = {
  type: 'object',
  additionalProperties: false,
  required: ['erro'],
  properties: { erro: { type: 'string' } }
}

const corpoLogin = {
  type: 'object',
  additionalProperties: false,
  required: ['email', 'senha'],
  properties: {
    email: EMAIL_ASCII,
    senha: { type: 'string', minLength: 1, maxLength: 1024 }
  }
}

// Resumo do dashboard (CIT-73): sem parâmetro nem query; schema fechado em todos os níveis.
const objetoFechado = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', additionalProperties: false, required, properties })
const contaDoResumo = objetoFechado({
  contratadas: { type: 'integer', minimum: 0 },
  em_uso: { type: ['integer', 'null'], minimum: 0 }
})
const respostaResumo = objetoFechado({
  estado: { type: 'string', enum: ESTADOS_RESUMO },
  dominio: {
    type: ['object', 'null'],
    additionalProperties: false,
    required: ['principal', 'extras', 'vencimento'],
    properties: {
      principal: { type: 'string' },
      extras: { type: 'integer', minimum: 0 },
      vencimento: { type: ['string', 'null'] },
      fatura_dominio_url: { type: 'string' }
    }
  },
  contas: objetoFechado({ '5gb': contaDoResumo, '25gb': contaDoResumo, '50gb': contaDoResumo }),
  addons: {
    type: 'array',
    items: objetoFechado({
      chave: { type: 'string', enum: CHAVES_ADDON },
      quantidade: { type: 'integer', minimum: 1 },
      plano: { type: 'string', enum: PLANOS_SKYBOX }
    }, ['chave', 'quantidade'])
  },
  fatura: objetoFechado({
    disponivel: { type: 'boolean' },
    valor_centavos: { type: 'integer', minimum: 0 },
    vencimento: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
    status: { type: 'string', enum: ['pendente', 'vencida'] }
  }, ['disponivel'])
})

// Faturas do painel (CIT-86): sem ids do Asaas; datas `AAAA-MM-DD`; links opcionais.
const DATA_FATURA = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }
const respostaFaturas = objetoFechado({
  faturas: {
    type: 'array',
    items: objetoFechado({
      emissao: DATA_FATURA,
      descricao: { type: 'string', enum: DESCRICOES_FATURA },
      valor_centavos: { type: 'integer', minimum: 0 },
      vencimento: DATA_FATURA,
      estado: { type: 'string', enum: ESTADOS_FATURA },
      pago_em: DATA_FATURA,
      pagar_url: { type: 'string' },
      boleto_url: { type: 'string' },
      comprovante_url: { type: 'string' }
    }, ['emissao', 'descricao', 'valor_centavos', 'vencimento', 'estado'])
  },
  ha_mais_antigas: { type: 'boolean' },
  excesso: { type: 'boolean', enum: [true] }
}, ['faturas', 'ha_mais_antigas'])

// Dados cadastrais (CIT-87): corpo fechado, só nome e telefone (texto sem caractere de
// controle ou invisível); a regra de cada campo fica em `contato.js`.
const textoDados = (maxLength) => ({ type: 'string', minLength: 1, maxLength, pattern: '^\\P{C}*$' })
const corpoDados = objetoFechado({ nome: textoDados(200), telefone: textoDados(20) })
// 400 do POST: o da regra (`dados_invalidos`, `campos` com 'nome' | 'telefone') ou o do schema
// (`validacao`, `campos` com `{ campo, mensagem }` de `erros.js`; `json_invalido` sem `campos`).
const resposta400Dados = objetoFechado({
  erro: { type: 'string' },
  campos: {
    type: 'array',
    items: {
      anyOf: [
        { type: 'string', enum: ['nome', 'telefone'] },
        objetoFechado({ campo: { type: 'string' }, mensagem: { type: 'string' } })
      ]
    }
  }
}, ['erro'])
const respostaDados = objetoFechado({
  nome: { type: 'string' },
  telefone: { type: 'string' },
  email: { type: 'string' },
  documento: { type: 'string' },
  tipo_pessoa: { type: 'string', enum: ['fisica', 'juridica'] }
})

// Cancelamento (CIT-88): corpo fechado; comentário opcional, até 500 caracteres, sem caractere
// de controle ou invisível além da quebra de linha (`\n`).
const corpoCancelamento = objetoFechado({
  motivo: { type: 'string', enum: MOTIVOS_CANCELAMENTO },
  comentario: { type: 'string', maxLength: 500, pattern: '^(?:\\P{C}|\\n)*$' }
}, ['motivo'])
const DATA_CANCELAMENTO = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }
const camposAberta = {
  aberta: { type: 'boolean' },
  protocolo: { type: 'string' },
  solicitado_em: { type: 'string' },
  encerra_em: DATA_CANCELAMENTO,
  dominios_encerra_em: DATA_CANCELAMENTO,
  data_pendente: { type: 'boolean', const: true },
  motivo: { type: 'string', enum: MOTIVOS_CANCELAMENTO }
}
// GET: `{ aberta: false }` ou a aberta (sem data: sem `encerra_em` e com `data_pendente: true`,
// CIT-289). 409 `cancelamento_ja_solicitado` leva o mesmo corpo.
const respostaCancelamento = objetoFechado(camposAberta, ['aberta'])
const resposta409Cancelamento = objetoFechado({ erro: { type: 'string' }, ...camposAberta }, ['erro'])
// 201: com data (CIT-88) ou `{ protocolo, data_pendente: true }` (registro sem data, CIT-289); o
// serviço garante um dos dois.
const resposta201Cancelamento = objetoFechado({
  protocolo: { type: 'string' },
  encerra_em: DATA_CANCELAMENTO,
  dominios_encerra_em: DATA_CANCELAMENTO,
  data_pendente: { type: 'boolean', const: true }
}, ['protocolo'])
// 400: o da regra (`dados_invalidos`, `campos: ['comentario']`) ou o do schema (`erros.js`).
const resposta400Cancelamento = objetoFechado({
  erro: { type: 'string' },
  campos: {
    type: 'array',
    items: {
      anyOf: [
        { type: 'string', enum: ['comentario'] },
        objetoFechado({ campo: { type: 'string' }, mensagem: { type: 'string' } })
      ]
    }
  }
}, ['erro'])

// Exclusão de dados (CIT-101): corpo fechado, só a confirmação explícita.
const corpoExclusao = objetoFechado({ confirmacao: { type: 'boolean', const: true } })
const camposAbertaExclusao = {
  aberta: { type: 'boolean', const: true },
  protocolo: { type: 'string' },
  solicitado_em: { type: 'string' },
  estado: { type: 'string', enum: ['aberta', 'aprovada'] },
  // CIT-382: fim do prazo da anonimização (ISO), só com `aprovada`.
  prazo: { type: 'string' }
}
const obrigatoriosAbertaExclusao = ['aberta', 'protocolo', 'solicitado_em', 'estado']
// GET: o pedido vivo ou `{ aberta: false, servico_ativo, pedido_em_aberto }`. 409
// `exclusao_ja_solicitada` leva o corpo do pedido vivo; `servico_ativo` e `pedido_em_aberto`, só `erro`.
const respostaExclusao = {
  oneOf: [
    objetoFechado(camposAbertaExclusao, obrigatoriosAbertaExclusao),
    objetoFechado({
      aberta: { type: 'boolean', const: false },
      servico_ativo: { type: 'boolean' },
      pedido_em_aberto: { type: 'boolean' }
    })
  ]
}
const resposta409Exclusao = {
  oneOf: [
    objetoFechado(
      { erro: { type: 'string', const: 'exclusao_ja_solicitada' }, ...camposAbertaExclusao },
      ['erro', ...obrigatoriosAbertaExclusao]
    ),
    objetoFechado({ erro: { type: 'string', enum: ['servico_ativo', 'pedido_em_aberto'] } })
  ]
}
// 400: só o do schema (`erros.js`; `json_invalido` sem `campos`).
const resposta400Exclusao = objetoFechado({
  erro: { type: 'string' },
  campos: { type: 'array', items: objetoFechado({ campo: { type: 'string' }, mensagem: { type: 'string' } }) }
}, ['erro'])
const resposta201Exclusao = objetoFechado({ protocolo: { type: 'string' }, solicitado_em: { type: 'string' } })

// DNS do domínio (CIT-74): contrato fixado, schema fechado em todos os níveis; `prioridade` só em MX e `ns` só
// quando as instruções o trazem.
const DATA_HORA = { type: ['string', 'null'] }
const respostaDns = objetoFechado({
  estado: { type: 'string', enum: ESTADOS_DNS },
  dominio: { type: ['string', 'null'] },
  dkim: { type: ['string', 'null'], enum: ['configurado', 'em_geracao', null] },
  registros: {
    type: 'array',
    items: objetoFechado({
      tipo: { type: 'string', enum: ['MX', 'TXT', 'NS'] },
      nome: { type: 'string' },
      valor: { type: 'string' },
      prioridade: { type: 'integer' },
      obrigatorio: { type: 'boolean' },
      status: { type: 'string', enum: ['ok', 'ausente', 'incorreto', 'indeterminado', 'nao_verificado', 'informativo'] }
    }, ['tipo', 'nome', 'valor', 'obrigatorio', 'status'])
  },
  ns: { type: 'array', items: { type: 'string' } },
  verificadoEm: DATA_HORA,
  ultimaVerificacaoEm: DATA_HORA,
  aviso48h: { type: 'boolean' },
  // CIT-345: aditivos e sempre presentes; `null` fora do caso (sem `ns`; fora de `aguardando_publicacao`).
  nsStatus: { type: ['string', 'null'], enum: [...NS_STATUS, null] },
  situacao: { type: ['string', 'null'], enum: [...SITUACOES_DNS, null] }
}, ['estado', 'dominio', 'dkim', 'registros', 'verificadoEm', 'ultimaVerificacaoEm', 'aviso48h', 'nsStatus', 'situacao'])
const respostaVerificarDns = objetoFechado({ enfileirado: { type: 'boolean', const: true } })

// Caixas do painel (CIT-81): lista do banco local (`fonte` só `local` até a sincronização com a Skymail). CIT-84: `id` nulo
// no titular; `motivo` só em `nao_criada`; `podeCriar` e `criacao` só com `CITMAIL_CAIXA_CRIAR_HABILITADO` (`criacao`
// ausente sem um pedido ativo único). CIT-85: `exclusaoFalhou` só na ativa; `cobrancaEmAjuste` só `true`; `podeExcluir` só com
// `CITMAIL_CAIXA_EXCLUIR_HABILITADO`. Valores em centavos.
const TAMANHO_CAIXA = { type: 'string', enum: ['5gb', '25gb', '50gb'] }
const CENTAVOS = { type: 'integer', minimum: 0 }
const CICLO = { type: 'string', enum: ['mensal', 'anual'] }
const respostaCaixas = objetoFechado({
  fonte: { type: 'string', enum: ['local'] },
  atualizadoEm: { type: 'string' },
  caixas: {
    type: 'array',
    maxItems: TETO_CAIXAS + TETO_NAO_CRIADAS,
    items: objetoFechado({
      id: { type: ['string', 'null'] },
      endereco: { type: 'string' },
      tamanho: TAMANHO_CAIXA,
      estado: { type: 'string', enum: ['ativa', 'suspensa', 'criando', 'excluindo', 'nao_criada'] },
      criadaEm: DATA_HORA,
      motivo: { type: 'string', enum: MOTIVOS_FALHA },
      exclusaoFalhou: { type: 'string', enum: MOTIVOS_FALHA_EXCLUSAO }
    }, ['id', 'endereco', 'tamanho', 'estado', 'criadaEm'])
  },
  cobrancaEmAjuste: { type: 'boolean', const: true },
  podeExcluir: { type: 'boolean', const: true },
  podeCriar: { type: 'boolean' },
  criacao: objetoFechado({
    dominio: { type: 'string' },
    ciclo: CICLO,
    precos: objetoFechado({ '5gb': CENTAVOS, '25gb': CENTAVOS, '50gb': CENTAVOS })
  })
}, ['fonte', 'atualizadoEm', 'caixas'])

// Criação de caixa (CIT-84). `previa`: a mesma no 200 e no 409 `valor_mudou`; `minimo`: mínimo de contas do tamanho.
const camposPrevia = {
  acao: { type: 'string', enum: ['criar'] },
  tamanho: TAMANHO_CAIXA,
  ciclo: CICLO,
  de: CENTAVOS,
  para: CENTAVOS,
  mudaValor: { type: 'boolean' },
  valorAtualCentavos: CENTAVOS,
  valorNovoCentavos: CENTAVOS,
  minimoAplicado: { type: 'boolean' },
  minimo: CENTAVOS
}
const respostaPrevia = objetoFechado(camposPrevia)
const corpoCriarCaixa = objetoFechado({
  local: { type: 'string', maxLength: 64 },
  tamanho: TAMANHO_CAIXA,
  valorEsperado: { type: 'integer', minimum: 1 },
  senhaAtual: { type: 'string', minLength: 1, maxLength: 1024 }
})
const CAIXA_ID = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' }
// Exclusão de caixa (CIT-85). `previa`: os valores ou só `bloqueio`.
const respostaPreviaExclusao = objetoFechado({
  acao: { type: 'string', const: 'excluir' },
  tamanho: TAMANHO_CAIXA,
  minimo: CENTAVOS,
  bloqueio: { type: 'string', enum: BLOQUEIOS_EXCLUSAO },
  ciclo: CICLO,
  de: CENTAVOS,
  para: CENTAVOS,
  mudaValor: { type: 'boolean' },
  valorAtualCentavos: CENTAVOS,
  valorNovoCentavos: CENTAVOS
}, ['acao', 'tamanho', 'minimo'])
const corpoExcluirCaixa = objetoFechado({
  confirmacao: { type: 'string', maxLength: 320 },
  valorEsperado: { type: 'integer', minimum: 1 },
  senhaAtual: { type: 'string', minLength: 1, maxLength: 1024 }
})
const resposta202Exclusao = objetoFechado({ estado: { type: 'string', const: 'excluindo' } })
const resposta409ExclusaoCaixa = objetoFechado({ erro: { type: 'string' }, previa: respostaPreviaExclusao }, ['erro'])
const resposta422ExclusaoCaixa = objetoFechado({
  erro: { type: 'string', const: 'exclusao_bloqueada' }, motivo: { type: 'string', enum: BLOQUEIOS_EXCLUSAO }, minimo: CENTAVOS
})
const resposta202Caixa = objetoFechado({ estado: { type: 'string', const: 'criando' } })
const resposta400Caixa = objetoFechado({ erro: { type: 'string' }, campos: { type: 'array', items: { type: 'string' } } }, ['erro'])
const resposta409Caixa = objetoFechado({ erro: { type: 'string' }, previa: respostaPrevia }, ['erro'])

// Senha da caixa (CIT-82): o tamanho da senha é regra do serviço (400 `senha_invalida`); aqui, só um teto do corpo.
// `incerto`: a troca pode ter sido aplicada na Skymail.
const corpoSenhaCaixa = objetoFechado({
  endereco: { type: 'string', minLength: 3, maxLength: 254 },
  senhaAtual: { type: 'string', minLength: 1, maxLength: 1024 },
  senha: { type: 'string', maxLength: 1024 }
})
const respostaErroSkymail = objetoFechado({ erro: { type: 'string' }, incerto: { type: 'boolean', const: true } }, ['erro'])

// Sessão (#355): `modo` diz se a conta está suspensa por inadimplência (`restrito`) ou não (`completo`).
const respostaSessao = objetoFechado({ email: { type: 'string' }, modo: { type: 'string', enum: ['completo', 'restrito'] } })

// Faturas da conta suspensa (#355): sem ids; `valor_centavos` e `pagar_url` opcionais; `indisponivel` só `true`.
const respostaSuspensao = objetoFechado({
  faturas: {
    type: 'array',
    maxItems: MAX_FATURAS_SUSPENSAO,
    items: objetoFechado({
      tipo: { type: 'string', enum: ['contas', 'dominios'] },
      vencimento: DATA_FATURA,
      situacao: { type: 'string', enum: ['aberta', 'paga'] },
      valor_centavos: { type: 'integer', minimum: 0 },
      pagar_url: { type: 'string' }
    }, ['tipo', 'vencimento', 'situacao'])
  },
  indisponivel: { type: 'boolean', enum: [true] }
}, ['faturas'])

// Conta que entra (e fica) em modo restrito (#355, ADR 0018): só a suspensa por inadimplência. Motivo NULL
// segue fora (401, como antes).
function suspensaPorInadimplencia(conta) {
  return conta?.estado === 'suspensa' && conta.motivo_suspensao === 'inadimplencia'
}

// Sessão amarrada à senha (CIT-71): epoch ms de `senha_definida_em`, ou null.
function epochDaSenha(conta) {
  return conta.senha_definida_em ? conta.senha_definida_em.getTime() : null
}

// ADR 0003: o logout declara corpo, vazio e fechado.
const corpoVazio = { type: 'object', additionalProperties: false, properties: {} }

/**
 * Fábrica do preHandler das rotas autenticadas do painel (CIT-71): lê a sessão do cookie,
 * confere a conta e renova. Recusa com 401 (apagando a sessão) quando a conta não está
 * `ativa` nem suspensa por inadimplência, quando a sessão não tem `senhaEm` (anterior à
 * CIT-71) ou quando `senhaEm` diverge do valor atual da conta (senha trocada: segunda defesa,
 * além de `encerrarTodas`). Redis ou banco fora: 503. Conta suspensa por inadimplência (#355,
 * ADR 0018): depois da renovação, 403 `conta_suspensa` sem apagar a sessão, salvo na instância
 * com `permitirSuspensa` (allowlist por instância: `/sessao` e `/suspensao`). Válida:
 * `request.sessaoPainel = { sessao, conta, modo }`, `modo` `restrito` | `completo` (a rota decora o
 * request com `sessaoPainel`).
 */
export function criarExigirSessao({ sessoes, banco, permitirSuspensa = false }) {
  return async function exigirSessao(request, reply) {
    const indisponivel = () => reply.code(503).send({ erro: 'sessao_indisponivel' })
    if (!sessoes?.pronto()) return indisponivel()
    const semSessao = () => reply.code(401).send({ erro: 'sem_sessao' })

    let sessao
    try {
      sessao = await sessoes.ler(request.cookies[COOKIE_SESSAO])
    } catch (erro) {
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao ler a sessão do painel')
      return indisponivel()
    }
    if (!sessao) return semSessao()

    let conta
    try {
      conta = await buscarContaPorId(banco, sessao.dados.contaId)
      const senhaConfere = conta !== null && Object.hasOwn(sessao.dados, 'senhaEm') &&
        sessao.dados.senhaEm === epochDaSenha(conta)
      if ((conta?.estado !== 'ativa' && !suspensaPorInadimplencia(conta)) || !senhaConfere) {
        await sessoes.apagar(sessao.idHash, sessao.dados.contaId)
        return semSessao()
      }
      if (!(await sessoes.renovar(sessao))) return semSessao()
    } catch (erro) {
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao conferir a sessão do painel')
      return indisponivel()
    }
    const restrito = suspensaPorInadimplencia(conta)
    if (restrito && !permitirSuspensa) return reply.code(403).send({ erro: 'conta_suspensa' })
    request.sessaoPainel = { sessao, conta, modo: restrito ? 'restrito' : 'completo' }
  }
}

export default async function rotasPainel(app, {
  origens, sessoes, limitador, trava, hash = hashPadrao, auditoria, asaas, faturaTimeoutMs = FATURA_TIMEOUT_MS,
  auditoriaTransacional = registrarAuditoria, dadosTimeoutMs = DADOS_TIMEOUT_MS,
  cancelamentoTimeoutMs = CANCELAMENTO_TIMEOUT_MS, gerarSufixo = gerarSufixoProtocolo,
  dnsHabilitado = false, caixaCriarHabilitado = false, caixaExcluirHabilitado = false, filas, agora = Date.now, asaasBaseUrl, skymail, hmacDaCaixa
}) {
  const registrar = auditoria ?? ((dados) => registrarAuditoria(app.banco, dados))

  app.addHook('onSend', async (request, reply) => {
    reply.header('cache-control', 'no-store')
  })

  // CSRF (ADR 0008): `Origin` presente e exato, antes do corpo, do Redis e do banco.
  async function exigirOrigem(request, reply) {
    if (!origens.includes(request.headers.origin)) {
      return reply.code(403).send({ erro: 'origem_recusada' })
    }
  }

  function indisponivel(reply) {
    return reply.code(503).send({ erro: 'sessao_indisponivel' })
  }

  // Falha da trilha é logada e não muda a resposta. Sem e-mail em `detalhes`.
  async function auditar(request, dados) {
    try {
      await registrar({ ...dados, ip: request.ip, requestId: request.id })
    } catch (erro) {
      request.log.error({ err: erro }, 'falha ao gravar a auditoria do login')
    }
  }

  function falhaDeLogin(request, reply, detalhes) {
    return auditar(request, {
      autor: { tipo: 'cliente', id: null },
      acao: 'login_falhou',
      alvo: { tipo: 'conta', id: null },
      resultado: 'falha',
      ...(detalhes ? { detalhes } : {})
    }).then(() => reply.code(401).send({ erro: 'credenciais_invalidas' }))
  }

  // Transição para o bloqueio (5ª falha do e-mail na janela): quem bloqueia é o servidor
  // (autor `sistema`), em qualquer estado da conta. Sem conta, não há alvo: só o log.
  // Sem `await` no chamador: a gravação não atrasa o 401 da conta existente (o tempo não
  // revela a conta); a falha é logada em `auditar`.
  function auditarBloqueio(request, conta, consumo) {
    if (consumo.contagens[1] !== LIMITES.login.email) return
    if (!conta) {
      request.log.info('bloqueio sem conta')
      return
    }
    void auditar(request, {
      autor: { tipo: 'sistema', id: null },
      acao: 'conta_bloqueada',
      alvo: { tipo: 'conta', id: conta.id },
      resultado: 'sucesso',
      detalhes: { motivo: 'tentativas' }
    })
  }

  app.post('/painel/login', {
    onRequest: exigirOrigem,
    schema: {
      body: corpoLogin,
      response: { 401: respostaErro, 403: respostaErro, 429: resposta429, 503: respostaErro }
    }
  }, async (request, reply) => {
    if (!sessoes?.pronto() || !limitador?.pronto()) return indisponivel(reply)
    const { email, senha } = request.body
    // A tentativa conta ao entrar (reserva da vaga): limite exato com tentativas concorrentes.
    const consumo = await consumirNaRota({ limitador, request, reply, rota: 'login', email })
    if (!consumo) return reply
    if (consumo.excedida) {
      request.log.info({ rota: 'login', tipo: 'email' }, 'limite de tentativas excedido')
      return responderLimite(reply, consumo.excedida.pttl)
    }
    const conta = await buscarContaParaLogin(app.banco, email)
    // #355 (ADR 0018): a conta suspensa por inadimplência entra, em modo restrito.
    const restrito = suspensaPorInadimplencia(conta)
    const podeEntrar = (conta?.estado === 'ativa' || restrito) && typeof conta.senha_hash === 'string'
    // Sempre uma verificação: e-mail inexistente e conta sem login usam o hash falso, e o
    // resultado dessa verificação é ignorado de propósito (só iguala o tempo de resposta).
    const confere = await hash.verificar(podeEntrar ? conta.senha_hash : HASH_FALSO, senha)
    if (!podeEntrar || !confere) {
      auditarBloqueio(request, conta, consumo)
      return falhaDeLogin(request, reply, { motivo: 'credenciais' })
    }

    let id
    try {
      // Fixação: a sessão do cookie anterior sai antes de a nova ser gravada.
      await sessoes.encerrar(request.cookies[COOKIE_SESSAO])
      id = await sessoes.criar({
        contaId: conta.id,
        clienteId: conta.cliente_id,
        senhaEm: epochDaSenha(conta),
        ip: request.ip,
        agenteUsuario: request.headers['user-agent']
      })
    } catch (erro) {
      // O mesmo 401 da senha errada: o status não revela que a senha conferiu. Só o código
      // do erro: o comando do Redis traz IP e agente de usuário.
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao gravar a sessão do painel')
      // A vaga ficou contada: na 5ª, o bloqueio é auditado como no 401 da senha errada.
      auditarBloqueio(request, conta, consumo)
      return falhaDeLogin(request, reply)
    }
    // Limpeza do conjunto é manutenção: a falha vai ao log e não derruba o login.
    try {
      await sessoes.limparConjunto(conta.id)
    } catch (erro) {
      request.log.warn({ codigo: erro.code ?? erro.name }, 'falha ao limpar as sessões vencidas da conta')
    }
    // O sucesso zera as falhas do e-mail; a falha da remoção vai ao log e não derruba o login.
    try {
      await limitador.limpar('login', 'email', email)
    } catch (erro) {
      request.log.warn({ codigo: erro.code ?? erro.name }, 'falha ao limpar o limite de tentativas')
    }

    await auditar(request, {
      autor: { tipo: 'cliente', id: conta.cliente_id },
      acao: 'login',
      alvo: { tipo: 'conta', id: conta.id },
      resultado: 'sucesso',
      ...(restrito ? { detalhes: { modo: 'restrito' } } : {})
    })
    reply.setCookie(COOKIE_SESSAO, id, OPCOES_COOKIE)
    return reply.code(204).send()
  })

  // Sempre 204 com o cookie expirado, com ou sem sessão, com o Redis fora ou sem ele
  // (sem `REDIS_URL`): a falha da remoção vai só para o log.
  app.post('/painel/logout', {
    onRequest: exigirOrigem,
    schema: { body: corpoVazio, response: { 403: respostaErro } }
  }, async (request, reply) => {
    try {
      if (sessoes) await sessoes.encerrar(request.cookies[COOKIE_SESSAO])
    } catch (erro) {
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao apagar a sessão do painel')
    }
    reply.clearCookie(COOKIE_SESSAO, OPCOES_COOKIE)
    return reply.code(204).send()
  })

  // #355 (ADR 0018): toda rota autenticada usa `exigirSessao` (conta suspensa por inadimplência → 403);
  // só a allowlist (`/sessao` e `/suspensao`) usa `exigirSessaoRestrita`. Rota nova nasce bloqueada.
  const exigirSessao = criarExigirSessao({ sessoes, banco: app.banco })
  const exigirSessaoRestrita = criarExigirSessao({ sessoes, banco: app.banco, permitirSuspensa: true })

  app.decorateRequest('sessaoPainel', null)

  app.get('/painel/sessao', {
    preHandler: exigirSessaoRestrita,
    schema: {
      response: { 200: respostaSessao, 401: respostaErro, 403: respostaErro, 503: respostaErro }
    }
  }, async (request) => {
    return { email: request.sessaoPainel.conta.email, modo: request.sessaoPainel.modo }
  })

  // #355 (ADR 0018): faturas da conta suspensa por inadimplência, sempre registrada. Sem parâmetro (query → 400).
  // Ordem: sessão restrita → limite por conta (`LIMITES.suspensao`; 429 sem banco nem Asaas) → banco → Asaas
  // (`montarSuspensao`, falha parcial por item). Conta ativa → `{ faturas: [] }`; banco fora → 503.
  app.get('/painel/suspensao', {
    preHandler: exigirSessaoRestrita,
    schema: {
      querystring: { type: 'object', additionalProperties: false, properties: {} },
      response: { 200: respostaSuspensao, 401: respostaErro, 403: respostaErro, 429: resposta429, 503: respostaErro }
    }
  }, async (request, reply) => {
    const { conta } = request.sessaoPainel
    if (!(await consumirPorConta({ limitador, request, reply, rota: 'suspensao', contaId: conta.id }))) return reply
    try {
      return await montarSuspensao({ banco: app.banco, asaas, conta, log: request.log, faturaTimeoutMs, asaasBaseUrl })
    } catch (erro) {
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao ler as faturas da suspensão')
      return reply.code(503).send({ erro: 'suspensao_indisponivel' })
    }
  })

  // CIT-73: `cliente_id` vem do banco pela conta da sessão (o `clienteId` gravado na sessão
  // não é usado). Query recusada (400): não há como pedir dados de outro cliente.
  // Limite por conta (`LIMITES.resumo`) depois da sessão e antes do banco e do Asaas: o 429
  // não consulta nada; limitador fora → 503 (fail closed).
  app.get('/painel/resumo', {
    preHandler: exigirSessao,
    schema: {
      querystring: { type: 'object', additionalProperties: false, properties: {} },
      response: { 200: respostaResumo, 401: respostaErro, 403: respostaErro, 429: resposta429, 503: respostaErro }
    }
  }, async (request, reply) => {
    const { conta } = request.sessaoPainel
    if (!(await consumirPorConta({ limitador, request, reply, rota: 'resumo', contaId: conta.id }))) return reply
    try {
      return await montarResumo({
        banco: app.banco,
        asaas,
        conta,
        log: request.log,
        faturaTimeoutMs
      })
    } catch (erro) {
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao montar o resumo do painel')
      return reply.code(503).send({ erro: 'resumo_indisponivel' })
    }
  })

  // CIT-86: faturas do cliente da conta da sessão (`cliente_id` do banco), por assinatura.
  // Sem parâmetro (query → 400). Ordem: sessão → limite por conta (`LIMITES.faturas`; 429
  // sem banco nem Asaas) → banco → Asaas. Asaas indisponível ou falha do banco → 503
  // `faturas_indisponiveis`; excesso de assinaturas → 200 com `excesso: true`.
  app.get('/painel/faturas', {
    preHandler: exigirSessao,
    schema: {
      querystring: { type: 'object', additionalProperties: false, properties: {} },
      response: { 200: respostaFaturas, 401: respostaErro, 403: respostaErro, 429: resposta429, 503: respostaErro }
    }
  }, async (request, reply) => {
    const { conta } = request.sessaoPainel
    if (!(await consumirPorConta({ limitador, request, reply, rota: 'faturas', contaId: conta.id }))) return reply
    let corpo
    try {
      corpo = await montarFaturas({ banco: app.banco, asaas, conta, log: request.log, faturaTimeoutMs })
    } catch (erro) {
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao listar as faturas do painel')
      return reply.code(503).send({ erro: 'faturas_indisponiveis' })
    }
    if (!corpo) return reply.code(503).send({ erro: 'faturas_indisponiveis' })
    return corpo
  })

  // CIT-87: dados cadastrais do cliente da conta da sessão (`cliente_id` do banco). Sem
  // parâmetro (query → 400) e sem limitador (só banco, como `/sessao`); banco fora → 503.
  app.get('/painel/dados', {
    preHandler: exigirSessao,
    schema: {
      querystring: { type: 'object', additionalProperties: false, properties: {} },
      response: { 200: respostaDados, 401: respostaErro, 403: respostaErro, 503: respostaErro }
    }
  }, async (request, reply) => {
    try {
      return await lerDados({ banco: app.banco, conta: request.sessaoPainel.conta })
    } catch (erro) {
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao ler os dados cadastrais')
      return reply.code(503).send({ erro: 'dados_indisponiveis' })
    }
  })

  // CIT-87: alteração do nome e do telefone. POST (o CORS só libera GET e POST). Ordem:
  // `Origin` (403 antes do corpo) → schema → sessão → limite por conta (`LIMITES.dados`; 429
  // sem banco, trava nem Asaas) → `alterarDados` (leitura, validação, trava, Asaas, banco).
  app.post('/painel/dados', {
    onRequest: exigirOrigem,
    preHandler: exigirSessao,
    schema: {
      body: corpoDados,
      response: { 200: respostaDados, 400: resposta400Dados, 401: respostaErro, 403: respostaErro, 409: respostaErro, 429: resposta429, 503: respostaErro }
    }
  }, async (request, reply) => {
    const { conta } = request.sessaoPainel
    if (!(await consumirPorConta({ limitador, request, reply, rota: 'dados', contaId: conta.id }))) return reply
    const { status, corpo } = await alterarDados({
      banco: app.banco,
      asaas,
      trava,
      auditoria: auditoriaTransacional,
      conta,
      corpo: request.body,
      ip: request.ip,
      requestId: request.id,
      log: request.log,
      timeoutMs: dadosTimeoutMs
    })
    return reply.code(status).send(corpo)
  })

  // CIT-88: solicitação de cancelamento aberta da conta da sessão. Sem parâmetro (query → 400)
  // e sem limitador (só banco, como `/dados`); banco fora → 503.
  app.get('/painel/cancelamento', {
    preHandler: exigirSessao,
    schema: {
      querystring: { type: 'object', additionalProperties: false, properties: {} },
      response: { 200: respostaCancelamento, 401: respostaErro, 403: respostaErro, 503: respostaErro }
    }
  }, async (request, reply) => {
    try {
      return await lerCancelamento({ banco: app.banco, conta: request.sessaoPainel.conta })
    } catch (erro) {
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao ler o cancelamento')
      return reply.code(503).send({ erro: 'cancelamento_indisponivel' })
    }
  })

  // CIT-88: solicitação de cancelamento. Ordem: `Origin` (403 antes do corpo) → schema →
  // sessão → limite por conta (`LIMITES.cancelamento`; 429 sem banco, trava nem Asaas) →
  // `solicitarCancelamento` (validação, leitura, trava, Asaas, transação).
  app.post('/painel/cancelamento', {
    onRequest: exigirOrigem,
    preHandler: exigirSessao,
    schema: {
      body: corpoCancelamento,
      response: {
        201: resposta201Cancelamento,
        400: resposta400Cancelamento,
        401: respostaErro,
        403: respostaErro,
        409: resposta409Cancelamento,
        429: resposta429,
        503: respostaErro
      }
    }
  }, async (request, reply) => {
    const { conta } = request.sessaoPainel
    if (!(await consumirPorConta({ limitador, request, reply, rota: 'cancelamento', contaId: conta.id }))) return reply
    const { status, corpo } = await solicitarCancelamento({
      banco: app.banco,
      asaas,
      trava,
      auditoria: auditoriaTransacional,
      conta,
      corpo: request.body,
      ip: request.ip,
      requestId: request.id,
      log: request.log,
      timeoutMs: cancelamentoTimeoutMs,
      gerarSufixo
    })
    return reply.code(status).send(corpo)
  })

  // CIT-101: pedido de exclusão de dados vivo da conta da sessão, ou os bloqueios (D4). Sem parâmetro
  // (query → 400) e sem limitador (só banco, como `/cancelamento`); banco fora → 503.
  app.get('/painel/exclusao', {
    preHandler: exigirSessao,
    schema: {
      querystring: { type: 'object', additionalProperties: false, properties: {} },
      response: { 200: respostaExclusao, 401: respostaErro, 403: respostaErro, 503: respostaErro }
    }
  }, async (request, reply) => {
    try {
      return await lerExclusao({ banco: app.banco, conta: request.sessaoPainel.conta })
    } catch (erro) {
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao ler o pedido de exclusão')
      return reply.code(503).send({ erro: 'exclusao_indisponivel' })
    }
  })

  // CIT-101: pedido de exclusão de dados. Ordem: `Origin` (403 antes do corpo) → schema
  // (`{ confirmacao: true }`) → sessão → limite por conta (`LIMITES.exclusao`; 429 sem banco) →
  // `solicitarExclusao` (transação curta com bloqueios, INSERT, evento e auditoria).
  app.post('/painel/exclusao', {
    onRequest: exigirOrigem,
    preHandler: exigirSessao,
    schema: {
      body: corpoExclusao,
      response: {
        201: resposta201Exclusao,
        400: resposta400Exclusao,
        401: respostaErro,
        403: respostaErro,
        409: resposta409Exclusao,
        429: resposta429,
        503: respostaErro
      }
    }
  }, async (request, reply) => {
    const { conta } = request.sessaoPainel
    if (!(await consumirPorConta({ limitador, request, reply, rota: 'exclusao', contaId: conta.id }))) return reply
    const { status, corpo } = await solicitarExclusao({
      banco: app.banco,
      auditoria: auditoriaTransacional,
      conta,
      ip: request.ip,
      requestId: request.id,
      log: request.log,
      gerarSufixo
    })
    return reply.code(status).send(corpo)
  })

  // CIT-81: caixas da conta. Sem query (400); sessão → limite por conta (`LIMITES.caixas`; 429 sem banco) → banco;
  // banco fora → 503 `caixas_indisponiveis`. Linha descartada → warn `caixa_descartada` com o `pedidoId`. Log só com o
  // código do erro ou o `pedidoId`, nunca o endereço.
  app.get('/painel/caixas', {
    preHandler: exigirSessao,
    schema: {
      querystring: { type: 'object', additionalProperties: false, properties: {} },
      response: { 200: respostaCaixas, 401: respostaErro, 403: respostaErro, 429: resposta429, 503: respostaErro }
    }
  }, async (request, reply) => {
    const { conta } = request.sessaoPainel
    if (!(await consumirPorConta({ limitador, request, reply, rota: 'caixas', contaId: conta.id }))) return reply
    try {
      const { corpo, descartes, titulares } = await lerCaixasDoPainel({ banco: app.banco, conta, agora: agora() })
      for (const { pedidoId, motivo } of descartes) {
        request.log.warn({ motivo: 'caixa_descartada', pedidoId, causa: motivo }, 'caixa descartada na lista do painel')
      }
      if (caixaExcluirHabilitado) corpo.podeExcluir = true
      if (!caixaCriarHabilitado) return corpo
      const criacao = dadosDeCriacao(titulares)
      return { ...corpo, podeCriar: true, ...(criacao ? { criacao } : {}) }
    } catch (erro) {
      request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao ler as caixas do painel')
      return reply.code(503).send({ erro: 'caixas_indisponiveis' })
    }
  })

  // Falhas da senha do painel pedida na troca da senha, na criação e na exclusão de caixa: uma contagem só por conta.
  const falhasDaSenha = (request, reply, conta) => ({
    consumirFalha: () => consumirPorConta({ limitador, request, reply, rota: 'senhaCaixaReautenticacao', contaId: conta.id }),
    zerarFalhas: () => limitador.limpar('senhaCaixaReautenticacao', 'conta', conta.id)
  })

  // Prévia do valor de criar (CIT-84) e de excluir caixa (CIT-85), cada `acao` só com a flag dela (sem nenhuma, 404). Nada
  // aqui nem no POST chama o Asaas ou a Skymail: quem mexe na cobrança e na caixa é o worker.
  if (caixaCriarHabilitado || caixaExcluirHabilitado) {
    const acoes = [
      ...(caixaCriarHabilitado ? [objetoFechado({ acao: { type: 'string', const: 'criar' }, tamanho: TAMANHO_CAIXA })] : []),
      ...(caixaExcluirHabilitado ? [objetoFechado({ acao: { type: 'string', const: 'excluir' }, caixa: CAIXA_ID })] : [])
    ]
    // Schema fechado → sessão → limite por conta (`LIMITES.caixaPrevia`) → banco.
    app.get('/painel/caixas/previa', {
      preHandler: exigirSessao,
      schema: {
        querystring: { type: 'object', oneOf: acoes },
        response: {
          200: { oneOf: [respostaPrevia, respostaPreviaExclusao] },
          401: respostaErro,
          403: respostaErro,
          404: respostaErro,
          409: respostaErro,
          422: respostaErro,
          429: resposta429,
          503: respostaErro
        }
      }
    }, async (request, reply) => {
      const { conta } = request.sessaoPainel
      const { acao, tamanho, caixa } = request.query
      if (!(await consumirPorConta({ limitador, request, reply, rota: 'caixaPrevia', contaId: conta.id }))) return reply
      const { status, corpo } = acao === 'excluir'
        ? await preverExclusao({ banco: app.banco, filas, conta, caixaId: caixa, log: request.log })
        : await preverCriacao({ banco: app.banco, conta, tamanho, log: request.log })
      return reply.code(status).send(corpo)
    })
  }

  // CIT-84: criação de caixa, só com `CITMAIL_CAIXA_CRIAR_HABILITADO` (desligada, 404).
  if (caixaCriarHabilitado) {

    // `Origin` (403 antes do corpo) → sessão → schema fechado (400 `dados_invalidos`) → limite por conta
    // (`LIMITES.caixaCriar`) → nome → senha do painel (403 `reautenticacao`; a mesma contagem de falhas da CIT-82) →
    // transação curta → fila. Cliente, autor e IP só da sessão e do request.
    app.post('/painel/caixas', {
      onRequest: exigirOrigem,
      preHandler: exigirSessao,
      attachValidation: true,
      schema: {
        body: corpoCriarCaixa,
        response: {
          202: resposta202Caixa,
          400: resposta400Caixa,
          401: respostaErro,
          403: respostaErro,
          409: resposta409Caixa,
          422: respostaErro,
          429: resposta429,
          503: respostaErro
        }
      }
    }, async (request, reply) => {
      if (request.validationError) return reply.code(400).send({ erro: 'dados_invalidos' })
      const { conta } = request.sessaoPainel
      if (!(await consumirPorConta({ limitador, request, reply, rota: 'caixaCriar', contaId: conta.id }))) return reply
      const { status, corpo } = await solicitarCriacao({
        banco: app.banco,
        filas,
        conta,
        corpo: request.body,
        verificarSenha: hash.verificar,
        ...falhasDaSenha(request, reply, conta),
        ip: request.ip,
        requestId: request.id,
        log: request.log
      })
      // O 429 ou o 503 da contagem de falhas já respondeu.
      if (status === undefined) return reply
      return reply.code(status).send(corpo)
    })
  }

  // CIT-85: exclusão de uma caixa adicional, só com `CITMAIL_CAIXA_EXCLUIR_HABILITADO` (desligada, 404). Ordem: `Origin` →
  // sessão → schema fechado (400 `dados_invalidos`) → limite por conta (`LIMITES.caixaExcluir`) → senha do painel (403
  // `reautenticacao`) → transação curta (posse 404, endereço digitado 400, bloqueio 422, valor 409) → fila.
  if (caixaExcluirHabilitado) {
    app.post('/painel/caixas/:id/exclusao', {
      onRequest: exigirOrigem,
      preHandler: exigirSessao,
      attachValidation: true,
      schema: {
        params: objetoFechado({ id: CAIXA_ID }),
        body: corpoExcluirCaixa,
        response: {
          202: resposta202Exclusao,
          400: respostaErro,
          401: respostaErro,
          403: respostaErro,
          404: respostaErro,
          409: resposta409ExclusaoCaixa,
          422: resposta422ExclusaoCaixa,
          429: resposta429,
          503: respostaErro
        }
      }
    }, async (request, reply) => {
      if (request.validationError) return reply.code(400).send({ erro: 'dados_invalidos' })
      const { conta } = request.sessaoPainel
      if (!(await consumirPorConta({ limitador, request, reply, rota: 'caixaExcluir', contaId: conta.id }))) return reply
      const { status, corpo } = await solicitarExclusaoDeCaixa({
        banco: app.banco,
        filas,
        conta,
        caixaId: request.params.id,
        corpo: request.body,
        verificarSenha: hash.verificar,
        ...falhasDaSenha(request, reply, conta),
        ip: request.ip,
        requestId: request.id,
        log: request.log
      })
      // O 429 ou o 503 da contagem de falhas já respondeu.
      if (status === undefined) return reply
      return reply.code(status).send(corpo)
    })
  }

  // CIT-82: troca da senha de uma caixa da conta. Ordem: `Origin` (403 antes do corpo) → schema → sessão → limite por conta
  // (`LIMITES.senhaCaixa`; 429 sem banco) → política → flag → senha do painel (403 `reautenticacao`; 5 falhas por janela) →
  // posse → trava por conta (409) → auditoria da intenção → Skymail (fora de transação) → auditoria do resultado. A senha não vai a
  // log, resposta nem auditoria. Flag da Skymail desligada → 503 `troca_senha_indisponivel`.
  app.post('/painel/caixas/senha', {
    onRequest: exigirOrigem,
    preHandler: exigirSessao,
    schema: {
      body: corpoSenhaCaixa,
      response: {
        204: { type: 'null' },
        400: resposta400Exclusao,
        401: respostaErro,
        403: respostaErro,
        404: respostaErro,
        409: respostaErro,
        429: resposta429,
        502: respostaErroSkymail,
        503: respostaErro
      }
    }
  }, async (request, reply) => {
    const { conta } = request.sessaoPainel
    if (!(await consumirPorConta({ limitador, request, reply, rota: 'senhaCaixa', contaId: conta.id }))) return reply
    const { status, corpo, esperaMs } = await trocarSenhaDaCaixa({
      banco: app.banco,
      trava,
      verificarSenha: hash.verificar,
      ...falhasDaSenha(request, reply, conta),
      skymail,
      hmacDaCaixa,
      auditoria: registrar,
      conta,
      corpo: request.body,
      agora: agora(),
      ip: request.ip,
      requestId: request.id,
      log: request.log
    })
    // O 429 ou o 503 da contagem de falhas já respondeu.
    if (status === undefined) return reply
    if (esperaMs !== undefined) reply.header('retry-after', String(segundosDeEspera(esperaMs)))
    return reply.code(status).send(corpo)
  })

  // CIT-74: DNS do domínio, só com `CITMAIL_DNS_VERIFICACAO_HABILITADO` (desligada, 404). Sem query (400);
  // sessão → limite por conta (`LIMITES.dns`; 429 sem banco) → banco; banco fora → 503 `dns_indisponivel`.
  if (dnsHabilitado) {
    app.get('/painel/dns', {
      preHandler: exigirSessao,
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: {} },
        response: { 200: respostaDns, 401: respostaErro, 403: respostaErro, 429: resposta429, 503: respostaErro }
      }
    }, async (request, reply) => {
      const { conta } = request.sessaoPainel
      if (!(await consumirPorConta({ limitador, request, reply, rota: 'dns', contaId: conta.id }))) return reply
      try {
        return await lerDnsDoPainel({ banco: app.banco, conta, agora: agora() })
      } catch (erro) {
        request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao ler o dns do painel')
        return reply.code(503).send({ erro: 'dns_indisponivel' })
      }
    })

    // "Verificar agora": `Origin` (403) → schema (corpo vazio) → sessão → domínio elegível (404 `sem_dominio`) →
    // 1 por minuto por domínio (429 com `Retry-After`) → job na fila (fora → 503 e o limite revertido).
    app.post('/painel/dns/verificar', {
      onRequest: exigirOrigem,
      preHandler: exigirSessao,
      schema: {
        body: corpoVazio,
        response: { 202: respostaVerificarDns, 401: respostaErro, 403: respostaErro, 404: respostaErro, 429: resposta429, 503: respostaErro }
      }
    }, async (request, reply) => {
      let saida
      try {
        saida = await solicitarVerificacaoDns({ banco: app.banco, filas, conta: request.sessaoPainel.conta, agora: agora(), log: request.log })
      } catch (erro) {
        request.log.error({ codigo: erro.code ?? erro.name }, 'falha ao solicitar a verificação do dns')
        return reply.code(503).send({ erro: 'dns_indisponivel' })
      }
      if (saida.esperaSegundos) reply.header('retry-after', String(saida.esperaSegundos))
      return reply.code(saida.status).send(saida.corpo)
    })
  }
}
