import { ErroSkymail } from './erros.js'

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

// Hostname estrito (copiado das travas da PoC da CIT-48): minúsculas, rótulos [a-z0-9-] sem
// hífen nas pontas, ao menos um ponto; nada de `/ ? # %`.
const PADRAO_DOMINIO = /^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const PADRAO_LOCAL = /^[a-z0-9._+-]{1,64}$/
const PADRAO_ID = /^[A-Za-z0-9-]{1,64}$/
const CHAVE_TXT = 'sky-domain-verification'
const NAO_ASCII = /[\u0080-\uffff]/
const LIMITE_CORRELACAO = 128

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

// 404 vira `null` (ausente); os demais erros seguem.
async function ouNulo(promessa) {
  try {
    return await promessa
  } catch (erro) {
    if (erro instanceof ErroSkymail && erro.tipo === 'nao_encontrado') return null
    throw erro
  }
}

/** @param {{ requisitar: Function }} cliente transporte de `criarClienteSkymail` */
export function criarOperacoes(cliente) {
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

  async function alterarCaixa(operacao, { endereco, nome }, campos, contexto) {
    const caixa = normalizarEndereco(endereco)
    const corpo = nome === undefined ? campos : { ...campos, displayname: exigirTexto(nome) }
    await chamar(operacao, 'PUT', `/mailbox/${caixa.endereco}`, recursoCaixa(caixa), contexto, { corpo })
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

    // PUT /mailbox/{m} com `password` (e `displayname`, se `nome` vier).
    async trocarSenha({ endereco, senha, nome }, contexto) {
      await alterarCaixa('trocarSenha', { endereco, nome }, { password: exigirTexto(senha) }, contexto)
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
    // → `{ jaRemovida: true }`); 404 no definitivo → `{ jaRemovida: true }`.
    async excluirCaixa({ endereco, definitiva = false }, contexto) {
      const caixa = normalizarEndereco(endereco)
      try {
        await chamar('excluirCaixa', 'DELETE', `/mailbox/${caixa.endereco}`, recursoCaixa(caixa), contexto)
      } catch (erro) {
        if (!(erro instanceof ErroSkymail) || erro.tipo !== 'nao_encontrado') throw erro
        if (!(await ouNulo(lerCaixa('excluirCaixa', caixa, contexto, true)))) return { jaRemovida: true }
      }
      if (definitiva) {
        const removida = await ouNulo(chamar('excluirCaixa', 'DELETE', `/mailbox/deleted/${caixa.endereco}`, recursoCaixa(caixa), contexto))
        if (removida === null) return { jaRemovida: true }
      }
      return { jaRemovida: false }
    }
  }
}
