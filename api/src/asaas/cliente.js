// Adaptador HTTP da API v3 do Asaas (ADR 0014, D4; CIT-61). Injetável em
// `construirApp(config, { asaas })`; os testes usam só um stub local.
// Erros saem como `ErroAsaas` com `tipo` e `status`, nunca com corpo ou mensagem do
// Asaas. Premissas P1–P13 do ADR 0014, a confirmar no sandbox (#57).

const ID = /^[A-Za-z0-9_]{1,64}$/
const STATUS_PAGAMENTO = /^[A-Z_]{1,64}$/
const DATA = /^\d{4}-\d{2}-\d{2}$/
const INICIO_DATA = /^\d{4}-\d{2}-\d{2}/
const STATUS_EM_ABERTO = ['OVERDUE', 'PENDING']
const URL_FATURA_MAX = 2048
const USER_AGENT = 'citmail-api'
// Verbo da atualização do cliente (painel, CIT-87; premissa P11, a confirmar no sandbox).
export const METODO_ATUALIZAR_CLIENTE = 'PUT'
// Verbo da atualização do valor da assinatura (CIT-83; premissa P13, a confirmar no sandbox).
export const METODO_ATUALIZAR_ASSINATURA = 'PUT'

export class ErroAsaas extends Error {
  // `retryAfterMs` (CIT-79): só no 429, a espera pedida pelo `Retry-After` (ausente ou inválido → undefined).
  constructor(tipo, status, { retryAfterMs } = {}) {
    super(`asaas: ${tipo}`)
    this.name = 'ErroAsaas'
    this.tipo = tipo
    this.status = status
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
  }
}

/**
 * `Retry-After` em ms: segundos inteiros ou data HTTP (relativa a `agora`, ms). Ausente ou inválido →
 * undefined; data no passado → 0.
 */
export function lerRetryAfterMs(valor, agora = Date.now()) {
  if (typeof valor !== 'string' || valor.trim() === '') return undefined
  const texto = valor.trim()
  if (/^\d+$/.test(texto)) {
    const segundos = Number(texto)
    return Number.isSafeInteger(segundos * 1000) ? segundos * 1000 : undefined
  }
  const instante = Date.parse(texto)
  if (!Number.isFinite(instante) || !/^[A-Za-z]{3}, /.test(texto)) return undefined
  return Math.max(0, instante - agora)
}

// Valores do Asaas em reais. Exato para centavos inteiros (CA17).
export function centavosParaReais(centavos) {
  return centavos / 100
}

function idValido(valor) {
  if (typeof valor !== 'string' || !ID.test(valor)) throw new ErroAsaas('resposta_invalida')
  return valor
}

// Itens removidos (`deleted: true`) nunca são reaproveitados (P7).
function ativos(corpo) {
  if (!Array.isArray(corpo?.data)) throw new ErroAsaas('resposta_invalida')
  return corpo.data.filter((item) => item?.deleted !== true)
}

// `value` do Asaas (reais) em centavos: número finito ≥ 0, senão `resposta_invalida`.
function valorEmCentavos(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new ErroAsaas('resposta_invalida')
  return Math.round(value * 100)
}

function primeiroAtivo(corpo) {
  return ativos(corpo)[0] ?? null
}

// Ordem determinística: `dateCreated` crescente e, no empate, id crescente. O
// `dateCreated` pode vir só com a data (`AAAA-MM-DD`): no mesmo dia, decide o id, que
// não é necessariamente a ordem de criação.
function maisAntigaPrimeiro(a, b) {
  const dataA = typeof a?.dateCreated === 'string' ? a.dateCreated : ''
  const dataB = typeof b?.dateCreated === 'string' ? b.dateCreated : ''
  if (dataA !== dataB) return dataA < dataB ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function urlHttps(valor) {
  if (typeof valor !== 'string' || valor.length > URL_FATURA_MAX || !valor.startsWith('https://')) return null
  try {
    return new URL(valor).protocol === 'https:' ? valor : null
  } catch {
    return null
  }
}

/**
 * @param {{ baseUrl: string, apiKey: string, timeoutMs: number, fetch?: typeof fetch }} opcoes
 */
export function criarClienteAsaas({ baseUrl, apiKey, timeoutMs, fetch = globalThis.fetch }) {
  const base = String(baseUrl).replace(/\/+$/, '')

  // Cada chamada tem o próprio timeout, combinado ao `signal` do chamador (prazo global).
  async function chamar(metodo, caminho, { corpo, signal } = {}) {
    const sinais = [AbortSignal.timeout(timeoutMs)]
    if (signal) sinais.push(signal)
    const sinal = AbortSignal.any(sinais)
    let resposta
    try {
      resposta = await fetch(`${base}${caminho}`, {
        method: metodo,
        headers: {
          access_token: apiKey,
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT
        },
        body: corpo === undefined ? undefined : JSON.stringify(corpo),
        redirect: 'error',
        signal: sinal
      })
    } catch {
      // Com `redirect: 'error'`, um 302 também cai aqui (TypeError) e vira `rede`.
      throw new ErroAsaas(sinal.aborted ? 'timeout' : 'rede')
    }

    const { status } = resposta
    if (status < 200 || status > 299) {
      // O corpo de erro nunca é lido: não chega a log nem a resposta.
      resposta.body?.cancel().catch(() => {})
      if (status === 429) {
        throw new ErroAsaas('http_4xx', status, { retryAfterMs: lerRetryAfterMs(resposta.headers?.get?.('retry-after') ?? undefined) })
      }
      if (status >= 400 && status <= 499) throw new ErroAsaas('http_4xx', status)
      if (status >= 500) throw new ErroAsaas('http_5xx', status)
      throw new ErroAsaas('resposta_invalida', status)
    }
    let texto
    try {
      texto = await resposta.text()
    } catch {
      throw new ErroAsaas(sinal.aborted ? 'timeout' : 'rede', status)
    }
    if (texto === '') return null
    try {
      return JSON.parse(texto)
    } catch {
      throw new ErroAsaas('resposta_invalida', status)
    }
  }

  return {
    // GET /customers?cpfCnpj= → `{ id, nome, email }` do primeiro cliente não removido,
    // ou null (P2). `nome` e `email` só servem para conferir o contato do pedido (nunca
    // vão a log nem a resposta); fora de texto, viram null.
    async buscarClientePorDocumento(documento, { signal } = {}) {
      const corpo = await chamar('GET', `/customers?${new URLSearchParams({ cpfCnpj: documento })}`, { signal })
      const item = primeiroAtivo(corpo)
      if (!item) return null
      return {
        id: idValido(item.id),
        nome: typeof item.name === 'string' ? item.name : null,
        email: typeof item.email === 'string' ? item.email : null
      }
    },

    // POST /customers com notificações do Asaas desligadas (ADR 0014, decisão 8).
    // Telefone com 10 dígitos vai em `phone`; com 11, em `mobilePhone` (P8).
    async criarCliente({ nome, email, telefone, documento, referencia }, { signal } = {}) {
      const campoTelefone = telefone.length === 11 ? 'mobilePhone' : 'phone'
      const corpo = await chamar('POST', '/customers', {
        signal,
        corpo: {
          name: nome,
          cpfCnpj: documento,
          email,
          [campoTelefone]: telefone,
          externalReference: referencia,
          notificationDisabled: true
        }
      })
      return idValido(corpo?.id)
    },

    // GET /customers/{id} (conferência antes da alteração pelo painel, CIT-87; P11) →
    // `{ id, externalReference, notificationDisabled, deleted }`: `externalReference` texto
    // ou null (ausente); `notificationDisabled` e `deleted` só são true se vierem true. 404 →
    // `ErroAsaas('nao_encontrado', 404)`; `id` diferente do pedido ou tipo fora do formato →
    // `resposta_invalida`. Nome, e-mail e telefone do Asaas não saem daqui.
    async buscarClientePorId(clienteId, { signal } = {}) {
      let corpo
      try {
        corpo = await chamar('GET', `/customers/${idValido(clienteId)}`, { signal })
      } catch (err) {
        if (err instanceof ErroAsaas && err.status === 404) throw new ErroAsaas('nao_encontrado', 404)
        throw err
      }
      if (typeof corpo !== 'object' || corpo === null || corpo.id !== clienteId) throw new ErroAsaas('resposta_invalida')
      const { externalReference } = corpo
      if (externalReference != null && typeof externalReference !== 'string') throw new ErroAsaas('resposta_invalida')
      return {
        id: clienteId,
        externalReference: externalReference ?? null,
        notificationDisabled: corpo.notificationDisabled === true,
        deleted: corpo.deleted === true
      }
    },

    // `METODO_ATUALIZAR_CLIENTE /customers/{id}` (painel, CIT-87; P11): atualização parcial
    // com `name` e o telefone pelo tamanho, 11 dígitos em `mobilePhone` e 10 em `phone`; o
    // outro vai vazio (`''`) e é limpo. Sem `cpfCnpj` nem e-mail. Resposta com outro `id` →
    // `resposta_invalida`; 4xx sai como `http_4xx` com o status.
    async atualizarContatoCliente(clienteId, { nome, telefone }, { signal } = {}) {
      const celular = telefone.length === 11
      const corpo = await chamar(METODO_ATUALIZAR_CLIENTE, `/customers/${idValido(clienteId)}`, {
        signal,
        corpo: { name: nome, mobilePhone: celular ? telefone : '', phone: celular ? '' : telefone }
      })
      if (corpo?.id !== clienteId) throw new ErroAsaas('resposta_invalida')
    },

    // GET /subscriptions?externalReference= → ids de todas as não removidas, da mais
    // antiga para a mais nova (P3); lista vazia se não houver.
    async listarAssinaturasPorReferencia(referencia, { signal } = {}) {
      const corpo = await chamar('GET', `/subscriptions?${new URLSearchParams({ externalReference: referencia })}`, { signal })
      return ativos(corpo).map((item) => ({ ...item, id: idValido(item?.id) })).sort(maisAntigaPrimeiro).map((item) => item.id)
    },

    // POST /subscriptions; o comprador escolhe a forma de pagamento na fatura (P4).
    async criarAssinatura({ cliente, valorCentavos, vencimento, ciclo, referencia }, { signal } = {}) {
      const corpo = await chamar('POST', '/subscriptions', {
        signal,
        corpo: {
          customer: cliente,
          billingType: 'UNDEFINED',
          value: centavosParaReais(valorCentavos),
          nextDueDate: vencimento,
          cycle: ciclo,
          description: referencia,
          externalReference: referencia
        }
      })
      return idValido(corpo?.id)
    },

    // URL da 1ª cobrança (GET /subscriptions/{id}/payments); só `https://`, senão null.
    async urlPrimeiraFatura(assinaturaId, { signal } = {}) {
      const corpo = await chamar('GET', `/subscriptions/${idValido(assinaturaId)}/payments`, { signal })
      const item = primeiroAtivo(corpo)
      return item ? urlHttps(item.invoiceUrl) : null
    },

    // GET /payments/{id} (conferência do webhook, ADR 0015; CIT-64) → `{ id, subscription,
    // status, value, dueDate, externalReference, invoiceUrl }` validados (`value` em reais; campo
    // opcional ausente → null). 404 → `ErroAsaas('nao_encontrado', 404)`; `id` diferente do
    // pedido → `resposta_invalida`. `invoiceUrl` (CIT-80): texto com até 2048 caracteres como
    // veio, senão null, sem lançar (o webhook, o job da inadimplência e a expiração não o usam);
    // quem o expõe passa por `urlFaturaDoAmbiente` (`pedidos/fatura.js`).
    async buscarPagamento(pagamentoId, { signal } = {}) {
      let corpo
      try {
        corpo = await chamar('GET', `/payments/${idValido(pagamentoId)}`, { signal })
      } catch (err) {
        if (err instanceof ErroAsaas && err.status === 404) throw new ErroAsaas('nao_encontrado', 404)
        throw err
      }
      if (typeof corpo !== 'object' || corpo === null) throw new ErroAsaas('resposta_invalida')
      const { subscription, status, value, dueDate, externalReference } = corpo
      if (typeof status !== 'string' || !STATUS_PAGAMENTO.test(status)) throw new ErroAsaas('resposta_invalida')
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new ErroAsaas('resposta_invalida')
      if (dueDate != null && (typeof dueDate !== 'string' || !DATA.test(dueDate))) throw new ErroAsaas('resposta_invalida')
      if (externalReference != null && typeof externalReference !== 'string') throw new ErroAsaas('resposta_invalida')
      // Pagamento diferente do pedido: resposta inválida (a fila tenta de novo).
      if (corpo.id !== pagamentoId) throw new ErroAsaas('resposta_invalida')
      return {
        id: pagamentoId,
        subscription: subscription == null ? null : idValido(subscription),
        status,
        value,
        dueDate: dueDate ?? null,
        externalReference: externalReference ?? null,
        invoiceUrl: typeof corpo.invoiceUrl === 'string' && corpo.invoiceUrl.length <= 2048 ? corpo.invoiceUrl : null
      }
    },

    // Cobranças em aberto da assinatura (painel, CIT-73): `GET /subscriptions/{id}/payments`
    // com `?status=OVERDUE` e `?status=PENDING` (P9), filtradas também aqui pelo status pedido
    // e sem as removidas. Devolve `[{ valorCentavos, vencimento, status, criadaEm? }]` (sem
    // `invoiceUrl`, E5-H8; `criadaEm` de `dateCreated`, só quando presente, para a data do
    // cancelamento, CIT-289); valor ou data fora do formato → `resposta_invalida`.
    async proximaCobranca(assinaturaId, { signal } = {}) {
      const id = idValido(assinaturaId)
      const listas = await Promise.all(STATUS_EM_ABERTO.map(async (status) => {
        const corpo = await chamar('GET', `/subscriptions/${id}/payments?${new URLSearchParams({ status })}`, { signal })
        return ativos(corpo).filter((item) => item?.status === status).map((item) => {
          const { value, dueDate, dateCreated } = item
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new ErroAsaas('resposta_invalida')
          if (typeof dueDate !== 'string' || !DATA.test(dueDate)) throw new ErroAsaas('resposta_invalida')
          // `dateCreated` pode vir com hora: só o dia (`AAAA-MM-DD`) entra em `criadaEm`.
          if (dateCreated != null && (typeof dateCreated !== 'string' || !INICIO_DATA.test(dateCreated))) {
            throw new ErroAsaas('resposta_invalida')
          }
          return {
            valorCentavos: Math.round(value * 100),
            vencimento: dueDate,
            status,
            ...(dateCreated == null ? {} : { criadaEm: dateCreated.slice(0, 10) })
          }
        })
      }))
      return listas.flat()
    },

    // Faturas da assinatura (painel, CIT-86): `GET /subscriptions/{id}/payments?limit=100`,
    // sem as removidas. Devolve `{ itens: [{ id, subscription, status, valorCentavos, emissao,
    // vencimento, pagoEm, invoiceUrl, bankSlipUrl, transactionReceiptUrl }], temMais }`. URL
    // que não é https vira null; o resto fora do formato → `resposta_invalida`. O descarte
    // por `subscription` (diferente, null ou ausente) fica no chamador. Premissa P10.
    async listarFaturas(assinaturaId, { signal } = {}) {
      const id = idValido(assinaturaId)
      const corpo = await chamar('GET', `/subscriptions/${id}/payments?${new URLSearchParams({ limit: '100' })}`, { signal })
      const itens = ativos(corpo).map((item) => {
        if (typeof item !== 'object' || item === null) throw new ErroAsaas('resposta_invalida')
        const { subscription, status, value, dateCreated, dueDate, paymentDate } = item
        if (typeof status !== 'string' || !STATUS_PAGAMENTO.test(status)) throw new ErroAsaas('resposta_invalida')
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new ErroAsaas('resposta_invalida')
        if (typeof dateCreated !== 'string' || !DATA.test(dateCreated)) throw new ErroAsaas('resposta_invalida')
        if (typeof dueDate !== 'string' || !DATA.test(dueDate)) throw new ErroAsaas('resposta_invalida')
        if (paymentDate != null && (typeof paymentDate !== 'string' || !DATA.test(paymentDate))) {
          throw new ErroAsaas('resposta_invalida')
        }
        return {
          id: idValido(item.id),
          subscription: subscription == null ? null : idValido(subscription),
          status,
          valorCentavos: Math.round(value * 100),
          emissao: dateCreated,
          vencimento: dueDate,
          pagoEm: paymentDate ?? null,
          invoiceUrl: urlHttps(item.invoiceUrl),
          bankSlipUrl: urlHttps(item.bankSlipUrl),
          transactionReceiptUrl: urlHttps(item.transactionReceiptUrl)
        }
      })
      if (corpo.hasMore !== undefined && typeof corpo.hasMore !== 'boolean') throw new ErroAsaas('resposta_invalida')
      return { itens, temMais: corpo.hasMore === true }
    },

    // GET /subscriptions/{id} (cancelamento pelo painel, CIT-88; P12) → `{ proximoVencimento,
    // valorCentavos }` (`nextDueDate`, `AAAA-MM-DD`; `value` em centavos, CIT-83, P13). Removida
    // (`deleted: true`) ou `status` diferente de `ACTIVE` → `ErroAsaas('assinatura_inativa')`; `id`
    // diferente do pedido, data ou valor fora do formato → `resposta_invalida`; 404 sai como `http_4xx`.
    async consultarAssinatura(assinaturaId, { signal } = {}) {
      const id = idValido(assinaturaId)
      const corpo = await chamar('GET', `/subscriptions/${id}`, { signal })
      if (typeof corpo !== 'object' || corpo === null || corpo.id !== id) throw new ErroAsaas('resposta_invalida')
      if (corpo.deleted === true || corpo.status !== 'ACTIVE') throw new ErroAsaas('assinatura_inativa')
      if (typeof corpo.nextDueDate !== 'string' || !DATA.test(corpo.nextDueDate)) throw new ErroAsaas('resposta_invalida')
      return { proximoVencimento: corpo.nextDueDate, valorCentavos: valorEmCentavos(corpo.value) }
    },

    // `METODO_ATUALIZAR_ASSINATURA /subscriptions/{id}` (quantidade de contas, CIT-83; P13): corpo
    // `{ value, updatePendingPayments: false }` (a cobrança já gerada mantém o valor). Resposta
    // conferida: mesmo `id`, mesmo valor em centavos e `nextDueDate` `AAAA-MM-DD`, senão
    // `resposta_invalida`. Devolve `{ proximoVencimento }`; 4xx sai como `http_4xx` com o status.
    async atualizarValorAssinatura(assinaturaId, valorCentavos, { signal } = {}) {
      const id = idValido(assinaturaId)
      const corpo = await chamar(METODO_ATUALIZAR_ASSINATURA, `/subscriptions/${id}`, {
        signal,
        corpo: { value: centavosParaReais(valorCentavos), updatePendingPayments: false }
      })
      if (typeof corpo !== 'object' || corpo === null || corpo.id !== id) throw new ErroAsaas('resposta_invalida')
      if (valorEmCentavos(corpo.value) !== valorCentavos) throw new ErroAsaas('resposta_invalida')
      if (typeof corpo.nextDueDate !== 'string' || !DATA.test(corpo.nextDueDate)) throw new ErroAsaas('resposta_invalida')
      return { proximoVencimento: corpo.nextDueDate }
    },

    // DELETE /subscriptions/{id}: remove a assinatura e as cobranças pendentes (P5, a confirmar). 404 →
    // `{ jaRemovida: true }` (expiração do pedido, CIT-291); 2xx → `{ jaRemovida: false }`.
    async removerAssinatura(assinaturaId, { signal } = {}) {
      try {
        await chamar('DELETE', `/subscriptions/${idValido(assinaturaId)}`, { signal })
      } catch (err) {
        if (err instanceof ErroAsaas && err.status === 404) return { jaRemovida: true }
        throw err
      }
      return { jaRemovida: false }
    },

    // DELETE /payments/{id} (efetivação do cancelamento, CIT-290). 404 → `{ jaRemovida: true }`; 2xx exige
    // `deleted === true` (senão `resposta_invalida`) e devolve `{ jaRemovida: false }`.
    async removerCobranca(pagamentoId, { signal } = {}) {
      let corpo
      try {
        corpo = await chamar('DELETE', `/payments/${idValido(pagamentoId)}`, { signal })
      } catch (err) {
        if (err instanceof ErroAsaas && err.status === 404) return { jaRemovida: true }
        throw err
      }
      if (typeof corpo !== 'object' || corpo === null || corpo.deleted !== true) throw new ErroAsaas('resposta_invalida')
      return { jaRemovida: false }
    },

    // `METODO_ATUALIZAR_ASSINATURA /subscriptions/{id}` com `{ endDate }` (`AAAA-MM-DD`; CIT-290). Resposta
    // com outro `id` → `resposta_invalida`; 4xx sai como `http_4xx` com o status. Sem retorno.
    async encerrarAssinatura(assinaturaId, dataFim, { signal } = {}) {
      const id = idValido(assinaturaId)
      const corpo = await chamar(METODO_ATUALIZAR_ASSINATURA, `/subscriptions/${id}`, { signal, corpo: { endDate: dataFim } })
      if (typeof corpo !== 'object' || corpo === null || corpo.id !== id) throw new ErroAsaas('resposta_invalida')
    },

    // GET /subscriptions/{id} (CIT-290) → `{ removida, status, dataFim, referencia }`. 404 → `removida: true` e o resto
    // null; `deleted: true` → `removida: true`. `endDate` ausente → `dataFim: null`; `externalReference` ausente →
    // `referencia: null` (CIT-488); `id` diferente, `status` ou `externalReference` fora de texto ou `endDate` fora de
    // `AAAA-MM-DD` → `resposta_invalida`.
    async lerAssinatura(assinaturaId, { signal } = {}) {
      const id = idValido(assinaturaId)
      let corpo
      try {
        corpo = await chamar('GET', `/subscriptions/${id}`, { signal })
      } catch (err) {
        if (err instanceof ErroAsaas && err.status === 404) return { removida: true, status: null, dataFim: null, referencia: null }
        throw err
      }
      if (typeof corpo !== 'object' || corpo === null || corpo.id !== id) throw new ErroAsaas('resposta_invalida')
      const { status, endDate, externalReference } = corpo
      if (status != null && (typeof status !== 'string' || !STATUS_PAGAMENTO.test(status))) throw new ErroAsaas('resposta_invalida')
      if (endDate != null && (typeof endDate !== 'string' || !DATA.test(endDate))) throw new ErroAsaas('resposta_invalida')
      if (externalReference != null && typeof externalReference !== 'string') throw new ErroAsaas('resposta_invalida')
      return {
        removida: corpo.deleted === true, status: status ?? null, dataFim: endDate ?? null, referencia: externalReference ?? null
      }
    }
  }
}
