import { ErroSkymail } from './erros.js'
import { SELETOR_DKIM } from './vocabulario.js'

// Operações do adaptador da Skymail (CIT-67), a API pública que a #68 usa. Cada operação recebe
// os dados e `{ correlacaoId, log }` (o `log` que `executarJob` entrega; o `correlacaoId` vem do
// chamador). Validação local antes de qualquer envio, com erro `invalido` sem o valor; domínio e
// endereço normalizados em minúsculas (o valor normalizado vai à rota e ao log).
//
// Os 3 POST de criação (`POST /domain`, `POST /domain/{d}/property`, `POST /mailbox`) nunca são
// repetidos pelo transporte (só após 401) e consultam antes de criar: recurso já existente com o
// mesmo dono → `{ jaExistia: true }`; outro dono ou caixa na lixeira → `conflito`. 409 ou outro
// 4xx no POST → nova consulta, com o mesmo tratamento; sem recurso na consulta, o 4xx original
// segue e o 409 vira `conflito` repetível com efeito incerto (criação possivelmente assíncrona).
// A exclusão de caixa é repetível (`jaRemovida`). A consulta de licença (CIT-68) só lê.
// DNS e DKIM (CIT-333): leitura paginada da zona, `default-entries` e configuração do DKIM; os dois
// POST não consultam antes (quem decide repetir é o job, pelas marcas e pelo GET).

// Hostname estrito (copiado das travas da PoC da CIT-48): minúsculas, rótulos [a-z0-9-] sem
// hífen nas pontas, ao menos um ponto; nada de `/ ? # %`.
const PADRAO_DOMINIO = /^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const PADRAO_LOCAL = /^[a-z0-9._+-]{1,64}$/
const PADRAO_ID = /^[A-Za-z0-9-]{1,64}$/
const CHAVE_TXT = 'sky-domain-verification'
const NAO_ASCII = /[\u0080-\uffff]/
const LIMITE_CORRELACAO = 128
// DNS e DKIM (CIT-333).
// Entradas por p\u00e1gina do `GET /dns/{d}/entry` e teto de p\u00e1ginas (acima \u2192 `resposta_invalida`).
export const POR_PAGINA_DNS = 500
export const MAX_PAGINAS_DNS = 2
// O `default-entries` levou 8,86 s no spike #48, contra o timeout padr\u00e3o de 10 s.
export const TIMEOUT_ENTRADAS_PADRAO_MS = 30_000
const ID_ENTRADA_DNS = /^(?:[0-9a-f]{32}|[0-9]+)$/

function invalido() {
  return new ErroSkymail('invalido')
}

// Não ASCII é recusado antes do `toLowerCase`, que leva caracteres Unicode a ASCII (ex.: o sinal
// de Kelvin U+212A vira `k`).
function minusculasAscii(texto) {
  return typeof texto === 'string' && !NAO_ASCII.test(texto) ? texto.toLowerCase() : ''
}

function normalizarDominio(dominio) {
  const valor = minusculasAscii(dominio)
  if (!PADRAO_DOMINIO.test(valor)) throw invalido()
  return valor
}

function normalizarEndereco(endereco) {
  const valor = minusculasAscii(endereco)
  const partes = valor.split('@')
  if (partes.length !== 2 || !PADRAO_LOCAL.test(partes[0]) || !PADRAO_DOMINIO.test(partes[1])) throw invalido()
  return { endereco: valor, local: partes[0], dominio: partes[1] }
}

function exigirId(valor) {
  const texto = typeof valor === 'number' && Number.isInteger(valor) ? String(valor) : valor
  if (typeof texto !== 'string' || !PADRAO_ID.test(texto)) throw invalido()
  return texto
}

function exigirTexto(valor) {
  if (typeof valor !== 'string' || valor === '') throw invalido()
  return valor
}

function dadosDe(resposta) {
  const dados = resposta.corpo?.data
  if (dados === null || typeof dados !== 'object') throw new ErroSkymail('resposta_invalida', { status: resposta.status })
  return dados
}

// TXT de verificação: `txt` pronto ou o par `key`/`value` da OpenAPI (`key=value`). Sem TXT: null.
function txtDe(dados) {
  if (typeof dados?.txt === 'string' && dados.txt !== '') return dados.txt
  if (dados?.key === CHAVE_TXT && typeof dados.value === 'string' && dados.value !== '') return `${CHAVE_TXT}=${dados.value}`
  return null
}

// 409 ou outro 4xx no POST de criação: vale a nova consulta. 429 e 401 já foram tratados pelo
// transporte; `nao_encontrado` num POST não indica recurso existente.
function pedeNovaConsulta(erro) {
  return erro instanceof ErroSkymail && (erro.tipo === 'conflito' || erro.tipo === 'http_4xx')
}

// Recurso ausente depois do POST: 409 → repetível com efeito incerto (a Skymail pode criar de forma
// assíncrona; ADR 0017, requisito 2 da #68); outro 4xx → o erro original.
function semRecursoDepoisDoPost(erro) {
  if (erro.tipo !== 'conflito') return erro
  return new ErroSkymail('conflito', { status: erro.status, efeitoIncerto: true, repetivel: true })
}

// Inteiro não negativo (número ou texto só de dígitos) ou null.
function inteiroOuNulo(valor) {
  if (Number.isSafeInteger(valor) && valor >= 0) return valor
  if (typeof valor === 'string' && /^[0-9]{1,15}$/.test(valor)) return Number(valor)
  return null
}

// Entrada DNS lida: `{ id, tipo, nome, valor, ttl, prioridade }`, nome minúsculo sem ponto final.
// Sem id reconhecível (32 hex ou dígitos), tipo ou valor em texto → `resposta_invalida`.
function entradaDnsDe(bruta) {
  const id = typeof bruta?.id === 'number' ? String(bruta.id) : bruta?.id
  const valor = bruta?.value ?? bruta?.content
  if (typeof id !== 'string' || !ID_ENTRADA_DNS.test(id.toLowerCase()) || typeof bruta.type !== 'string' ||
      bruta.type === '' || typeof valor !== 'string') {
    throw new ErroSkymail('resposta_invalida')
  }
  return {
    id: id.toLowerCase(),
    tipo: bruta.type.toUpperCase(),
    nome: typeof bruta.name === 'string' ? bruta.name.toLowerCase().replace(/\.+$/, '') : '',
    valor,
    ttl: inteiroOuNulo(bruta.ttl),
    prioridade: inteiroOuNulo(bruta.priority ?? bruta.prio)
  }
}

// 404 vira `null` (ausente); os demais erros seguem.
async function ouNulo(promessa) {
  try {
    return await promessa
  } catch (erro) {
    if (erro instanceof ErroSkymail && erro.tipo === 'nao_encontrado') return null
    throw erro
  }
}

/**
 * @param {{ requisitar: Function }} cliente transporte de `criarClienteSkymail`
 * @param {{ timeoutEntradasPadraoMs?: number }} [opcoes] timeout do `default-entries` (padrão
 *   `TIMEOUT_ENTRADAS_PADRAO_MS`; os testes o reduzem para simular o timeout sem esperar 30 s)
 */
export function criarOperacoes(cliente, { timeoutEntradasPadraoMs = TIMEOUT_ENTRADAS_PADRAO_MS } = {}) {
  function chamar(operacao, metodo, caminho, recurso, { correlacaoId, log } = {}, extras = {}) {
    // A coluna `correlacao_id` aceita até 128 caracteres: trunca para não perder a linha do log.
    const correlacao = typeof correlacaoId === 'string' ? correlacaoId.slice(0, LIMITE_CORRELACAO) : correlacaoId
    return cliente.requisitar(metodo, caminho, { ...recurso, ...extras, operacao, correlacaoId: correlacao, log })
  }

  const recursoDominio = (dominio) => ({ recursoTipo: 'dominio', recursoRef: dominio })
  const recursoCaixa = (caixa) => ({ recursoTipo: 'caixa', recursoRef: caixa.dominio, endereco: caixa.endereco })

  async function lerDominio(operacao, dominio, contexto) {
    return dadosDe(await chamar(operacao, 'GET', `/domain/${dominio}`, recursoDominio(dominio), contexto))
  }

  async function lerPropriedade(operacao, dominio, contexto) {
    const resposta = await chamar(operacao, 'GET', `/domain/${dominio}/property`, recursoDominio(dominio), contexto)
    return { txt: txtDe(resposta.corpo?.data) }
  }

  async function lerCaixa(operacao, caixa, contexto, lixeira = false) {
    const caminho = lixeira ? `/mailbox/deleted/${caixa.endereco}` : `/mailbox/${caixa.endereco}`
    return dadosDe(await chamar(operacao, 'GET', caminho, recursoCaixa(caixa), contexto))
  }

  // Domínio existente: mesmo dono → `jaExistia`; outro → `conflito`; sem dono na resposta →
  // `resposta_invalida` (contrato do GET /domain/{d} não verificado; ADR 0017, riscos).
  function doMesmoDono(existente, dominio, clientId) {
    const dono = existente.clientId ?? existente.client_id
    if (dono === undefined || dono === null || dono === '') throw new ErroSkymail('resposta_invalida')
    if (String(dono) !== clientId) throw new ErroSkymail('conflito')
    return { jaExistia: true, dominio }
  }

  // Propriedade existente: só é sucesso com o TXT (sem ele a #68 não orienta o cliente).
  function propriedadeExistente(atual) {
    if (!atual.txt) throw new ErroSkymail('conflito')
    return { jaExistia: true, txt: atual.txt }
  }

  // Caixa existente → `jaExistia`; na lixeira → `conflito`; nenhuma → null.
  async function caixaExistente(caixa, contexto) {
    const ativa = await ouNulo(lerCaixa('criarCaixa', caixa, contexto))
    if (ativa) return { jaExistia: true, caixa: ativa }
    if (await ouNulo(lerCaixa('criarCaixa', caixa, contexto, true))) throw new ErroSkymail('conflito')
    return null
  }

  async function alterarCaixa(operacao, { endereco, nome }, campos, contexto, extras = {}) {
    const caixa = normalizarEndereco(endereco)
    const corpo = nome === undefined ? campos : { ...campos, displayname: exigirTexto(nome) }
    return chamar(operacao, 'PUT', `/mailbox/${caixa.endereco}`, recursoCaixa(caixa), contexto, { ...extras, corpo })
  }

  return {
    // GET /domain/{d} → dados do domínio; 404 → `nao_encontrado`.
    async obterDominio({ dominio }, contexto) {
      return lerDominio('obterDominio', normalizarDominio(dominio), contexto)
    },

    // POST /domain com `domain` e `clientId`, depois de conferir que o domínio não existe.
    async criarDominio({ dominio, clientId }, contexto) {
      const d = normalizarDominio(dominio)
      const id = exigirId(clientId)
      const existente = await ouNulo(lerDominio('criarDominio', d, contexto))
      if (existente) return doMesmoDono(existente, d, id)
      try {
        await chamar('criarDominio', 'POST', '/domain', recursoDominio(d), contexto, {
          corpo: { domain: d, clientId: id }, repetir: false
        })
      } catch (erro) {
        if (!pedeNovaConsulta(erro)) throw erro
        const atual = await ouNulo(lerDominio('criarDominio', d, contexto))
        if (atual) return doMesmoDono(atual, d, id)
        throw semRecursoDepoisDoPost(erro)
      }
      return { jaExistia: false, dominio: d }
    },

    // GET /domain/{d}/property → `{ txt }` (null sem TXT reconhecível); 404 → `nao_encontrado`.
    async consultarPropriedade({ dominio }, contexto) {
      return lerPropriedade('consultarPropriedade', normalizarDominio(dominio), contexto)
    },

    // POST /domain/{d}/property?clientId=<id> → `{ jaExistia, txt }` com o TXT de verificação.
    async criarPropriedade({ dominio, clientId }, contexto) {
      const d = normalizarDominio(dominio)
      const id = exigirId(clientId)
      const atual = await ouNulo(lerPropriedade('criarPropriedade', d, contexto))
      if (atual) return propriedadeExistente(atual)
      let resposta
      try {
        resposta = await chamar('criarPropriedade', 'POST', `/domain/${d}/property?${new URLSearchParams({ clientId: id })}`,
          recursoDominio(d), contexto, { corpo: { clientId: id }, repetir: false })
      } catch (erro) {
        if (!pedeNovaConsulta(erro)) throw erro
        const depois = await ouNulo(lerPropriedade('criarPropriedade', d, contexto))
        if (depois) return propriedadeExistente(depois)
        throw semRecursoDepoisDoPost(erro)
      }
      const txt = txtDe(resposta.corpo?.data)
      if (!txt) throw new ErroSkymail('resposta_invalida', { status: resposta.status, efeitoIncerto: true })
      return { jaExistia: false, txt }
    },

    // GET /mailbox/{m} → dados da caixa; 404 → `nao_encontrado`.
    async obterCaixa({ endereco }, contexto) {
      return lerCaixa('obterCaixa', normalizarEndereco(endereco), contexto)
    },

    // GET /mailbox/deleted/{m} → dados da caixa na lixeira; 404 → `nao_encontrado`.
    async obterCaixaExcluida({ endereco }, contexto) {
      return lerCaixa('obterCaixaExcluida', normalizarEndereco(endereco), contexto, true)
    },

    // POST /mailbox com a cota em `accounttype` (id do produto), depois de conferir a caixa ativa
    // e a lixeira. `nome` (displayname) é opcional: sem ele, vai a parte local do endereço.
    async criarCaixa({ endereco, senha, accounttype, nome }, contexto) {
      const caixa = normalizarEndereco(endereco)
      const corpo = {
        mail: caixa.endereco,
        displayname: nome === undefined ? caixa.local : exigirTexto(nome),
        password: exigirTexto(senha),
        accounttype: exigirId(accounttype)
      }
      const existente = await caixaExistente(caixa, contexto)
      if (existente) return existente
      try {
        await chamar('criarCaixa', 'POST', '/mailbox', recursoCaixa(caixa), contexto, { corpo, repetir: false })
      } catch (erro) {
        if (!pedeNovaConsulta(erro)) throw erro
        const depois = await caixaExistente(caixa, contexto)
        if (depois) return depois
        throw semRecursoDepoisDoPost(erro)
      }
      return { jaExistia: false }
    },

    // GET /client/{id}/product/{productId} → `{ contratadas, emUso }` (`amount` e `count` do
    // produto; spike CIT-48). Só leitura: a compra continua recusada pelo transporte. Fora de
    // inteiro não negativo → `resposta_invalida`; produto inexistente → `nao_encontrado`.
    async consultarLicenca({ clientId, productId }, contexto) {
      const id = exigirId(clientId)
      const produto = exigirId(productId)
      const dados = dadosDe(await chamar('consultarLicenca', 'GET', `/client/${id}/product/${produto}`,
        { recursoTipo: 'licenca', recursoRef: produto }, contexto))
      const { amount, count } = dados
      if (!Number.isInteger(amount) || amount < 0 || !Number.isInteger(count) || count < 0) {
        throw new ErroSkymail('resposta_invalida')
      }
      return { contratadas: amount, emUso: count }
    },

    // GET /dns/{d}/entry?page=N&per_page=500, paginado até `count` e no máximo `MAX_PAGINAS_DNS` páginas
    // (CIT-333) → `[{ id, tipo, nome, valor, ttl, prioridade }]`. Zona inexistente → `nao_encontrado`.
    // `count` ausente ou acima do teto, total que muda entre páginas, lista incompleta ou id repetido →
    // `resposta_invalida`.
    async consultarEntradasDns({ dominio }, contexto) {
      const d = normalizarDominio(dominio)
      const entradas = []
      let total = null
      for (let pagina = 1; total === null || entradas.length < total; pagina++) {
        if (pagina > MAX_PAGINAS_DNS) throw new ErroSkymail('resposta_invalida')
        const query = new URLSearchParams({ page: String(pagina), per_page: String(POR_PAGINA_DNS) })
        const resposta = await chamar('consultarEntradasDns', 'GET', `/dns/${d}/entry?${query}`, recursoDominio(d), contexto)
        const dados = resposta.corpo?.data
        const contagem = inteiroOuNulo(resposta.corpo?.count)
        if (!Array.isArray(dados) || contagem === null || contagem > MAX_PAGINAS_DNS * POR_PAGINA_DNS ||
            (total !== null && contagem !== total)) {
          throw new ErroSkymail('resposta_invalida', { status: resposta.status })
        }
        total = contagem
        entradas.push(...dados.map(entradaDnsDe))
        if (dados.length === 0) break
      }
      const ids = new Set(entradas.map((entrada) => entrada.id))
      if (entradas.length !== total || ids.size !== entradas.length) throw new ErroSkymail('resposta_invalida')
      return entradas
    },

    // POST /dns/{d}/entry/default-entries com só `force=false` (nunca sobrescreve MX/SPF existentes; troca
    // os 3 NS da zona). Sem consulta interna, nunca repetido pelo transporte; timeout próprio de 30 s.
    // 5xx ou timeout saem com `efeitoIncerto`. Zona inexistente → `nao_encontrado`.
    async criarEntradasPadrao({ dominio }, contexto) {
      const d = normalizarDominio(dominio)
      await chamar('criarEntradasPadrao', 'POST', `/dns/${d}/entry/default-entries`, recursoDominio(d), contexto, {
        corpo: { force: 'false' }, repetir: false, timeoutMs: timeoutEntradasPadraoMs
      })
      return {}
    },

    // GET /smtp-out/dkim/{d}/skymail → `{ configurado, seletor, registro }`. `success:false` →
    // `configurado: false`; `success:true` sem `record` (chave talvez gerada depois; o CA12 confirma) →
    // `configurado: false` com `semRegistro: true`; 404 → `nao_encontrado`; outro formato →
    // `resposta_invalida`. Nunca devolve a chave privada (só o seletor e o registro público).
    async consultarDkim({ dominio }, contexto) {
      const d = normalizarDominio(dominio)
      const resposta = await chamar('consultarDkim', 'GET', `/smtp-out/dkim/${d}/${SELETOR_DKIM}`, recursoDominio(d), contexto)
      const corpo = resposta.corpo
      if (corpo?.success === false) return { configurado: false, seletor: SELETOR_DKIM, registro: null }
      const registro = corpo?.data?.record
      if (corpo?.success === true && (registro === undefined || registro === null)) {
        return { configurado: false, seletor: SELETOR_DKIM, registro: null, semRegistro: true }
      }
      if (corpo?.success !== true || typeof registro !== 'string' || registro === '') {
        throw new ErroSkymail('resposta_invalida', { status: resposta.status })
      }
      return { configurado: true, seletor: SELETOR_DKIM, registro }
    },

    // POST /smtp-out/dkim/{d}/skymail/configuration, sem corpo, nunca repetido pelo transporte. A resposta
    // (que pode trazer a chave privada) é descartada.
    async configurarDkim({ dominio }, contexto) {
      const d = normalizarDominio(dominio)
      await chamar('configurarDkim', 'POST', `/smtp-out/dkim/${d}/${SELETOR_DKIM}/configuration`, recursoDominio(d), contexto, {
        repetir: false
      })
      return {}
    },

    // PUT /mailbox/{m} com `password` (e `displayname`, se `nome` vier). `opcoes` (CIT-82): `repetir`,
    // `sinal` e `prazoMs` do transporte. 2xx com `success: false` não é troca: `resposta_invalida` com efeito incerto.
    async trocarSenha({ endereco, senha, nome }, contexto, { repetir, sinal, prazoMs } = {}) {
      const valor = exigirTexto(senha)
      const { status, corpo } = await alterarCaixa('trocarSenha', { endereco, nome }, { password: valor }, contexto, { repetir, sinal, prazoMs })
      if (corpo?.success === false) throw new ErroSkymail('resposta_invalida', { status, efeitoIncerto: true })
    },

    // PUT /mailbox/{m} com `accountstatus=disabled`.
    async suspenderCaixa({ endereco, nome }, contexto) {
      await alterarCaixa('suspenderCaixa', { endereco, nome }, { accountstatus: 'disabled' }, contexto)
    },

    // PUT /mailbox/{m} com `accountstatus=active`.
    async reativarCaixa({ endereco, nome }, contexto) {
      await alterarCaixa('reativarCaixa', { endereco, nome }, { accountstatus: 'active' }, contexto)
    },

    // DELETE /mailbox/{m} (exclusão lógica) e, com `definitiva`, DELETE /mailbox/deleted/{m}
    // (libera a licença). Repetível: 404 no lógico consulta a lixeira (presente → segue; ausente
    // → `{ jaRemovida: true }`); 404 no definitivo → `{ jaRemovida: true }`. 2xx com `success: false` não é exclusão:
    // `resposta_invalida` com efeito incerto. Quem depende da ausência a confirma por leitura.
    async excluirCaixa({ endereco, definitiva = false }, contexto) {
      const caixa = normalizarEndereco(endereco)
      const apagar = async (caminho) => {
        const { status, corpo } = await chamar('excluirCaixa', 'DELETE', caminho, recursoCaixa(caixa), contexto)
        if (corpo?.success === false) throw new ErroSkymail('resposta_invalida', { status, efeitoIncerto: true })
        return true
      }
      try {
        await apagar(`/mailbox/${caixa.endereco}`)
      } catch (erro) {
        if (!(erro instanceof ErroSkymail) || erro.tipo !== 'nao_encontrado') throw erro
        if (!(await ouNulo(lerCaixa('excluirCaixa', caixa, contexto, true)))) return { jaRemovida: true }
      }
      if (definitiva) {
        const removida = await ouNulo(apagar(`/mailbox/deleted/${caixa.endereco}`))
        if (removida === null) return { jaRemovida: true }
      }
      return { jaRemovida: false }
    }
  }
}
