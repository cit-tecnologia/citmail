import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  allowlistDeCompra,
  confirmarDonoExistente,
  DOMINIO_EXISTENTE,
  DOMINIO_TESTE,
  caixaNossa,
  ErroDeTrava,
  exigirIdPoc,
  idsDoDominio,
  PADRAO_CAIXA,
  PADRAO_CAIXA_EXISTENTE,
  PRODUTO_DOMINIO_EXISTENTE,
  produtoPremiumDoEstoque
} from './travas.js'

// Limpeza da PoC Skymail (CIT-48, CA9) e as leituras que as escritas usam para
// vigiar contratos e período aberto. `cleanup` é idempotente: só escreve no que
// ainda existe (404 = já removido), na ordem do plano (caixas → caixas
// deletadas → app-features → produtos da allowlist no `poc48` → domínio →
// bloqueio do `poc48`), e termina com a checagem de zero.

export const MOTIVO_BLOQUEIO = 'Outros motivos'

export function dadosDe(resposta) {
  return resposta?.corpo?.data
}

export function sucesso(resposta) {
  return resposta.status >= 200 && resposta.status < 300 && resposta.corpo?.success !== false
}

export function mensagemDe(resposta) {
  return typeof resposta.corpo?.message === 'string' ? resposta.corpo.message.slice(0, 200) : ''
}

function numero(valor) {
  if (typeof valor === 'number') return Number.isFinite(valor) ? valor : null
  if (typeof valor === 'string' && valor.trim() !== '' && Number.isFinite(Number(valor))) return Number(valor)
  return null
}

export async function lerContratos(cliente, idPoc) {
  const resposta = await cliente.requisitar('GET', `/client/${idPoc}/product`)
  if (resposta.status !== 200 || !Array.isArray(dadosDe(resposta))) {
    throw new ErroDeTrava(`não foi possível ler os contratos do poc48 (HTTP ${resposta.status})`)
  }
  return dadosDe(resposta).map(({ productId, name, amount }) => ({ productId, name, amount }))
}

// Detalhe do contrato (amount, count, items); null se o `poc48` não tem o produto.
export async function lerDetalheProduto(cliente, idPoc, productId) {
  const resposta = await cliente.requisitar('GET', `/client/${idPoc}/product/${productId}`)
  const dados = dadosDe(resposta)
  return resposta.status === 200 && dados && typeof dados === 'object' && !Array.isArray(dados) ? dados : null
}

// Modo domínio existente: id do SkyMail Premium 50GB pelo nome exato e único no
// estoque da revenda (gravado em `produtoDominioExistente`; se mudar, para) e o
// detalhe dele na revenda: { productId, amount, count } (null se ilegível).
export async function lerLicencaPremium(cliente, manifesto) {
  const idRevenda = manifesto?.revenda?.clientId
  if (!idRevenda) throw new ErroDeTrava('id da revenda ausente no manifesto; rode o dry-run')
  const estoque = await cliente.requisitar('GET', `/client/${idRevenda}/product`)
  if (estoque.status !== 200 || !Array.isArray(dadosDe(estoque))) {
    throw new ErroDeTrava(`não foi possível ler o estoque da revenda (HTTP ${estoque.status})`)
  }
  const achado = produtoPremiumDoEstoque(dadosDe(estoque))
  if (!achado) throw new ErroDeTrava(`"${PRODUTO_DOMINIO_EXISTENTE}" não achado (ou repetido) no estoque da revenda`)
  const gravado = manifesto.produtoDominioExistente
  if (gravado && String(gravado.productId) !== String(achado.productId)) {
    throw new ErroDeTrava(`id do ${PRODUTO_DOMINIO_EXISTENTE} no estoque difere do gravado no manifesto; conferir com o responsável`)
  }
  manifesto.produtoDominioExistente = { ...gravado, ...achado }
  const detalhe = await lerDetalheProduto(cliente, String(idRevenda), achado.productId)
  if (!detalhe) throw new ErroDeTrava(`detalhe do ${PRODUTO_DOMINIO_EXISTENTE} ilegível na revenda`)
  return { productId: achado.productId, amount: numero(detalhe.amount), count: numero(detalhe.count) }
}

export async function lerPeriodo(cliente, idPoc) {
  const resposta = await cliente.requisitar('GET', `/cloud/usage/client/${idPoc}/open-period-statement`)
  const dados = resposta.status === 200 ? dadosDe(resposta) : null
  const itens = Array.isArray(dados?.items) ? dados.items.length : numero(dados?.count)
  return { status: resposta.status, total: numero(dados?.total), itens }
}

export async function fotografar(cliente, idPoc, agora) {
  return {
    em: new Date(agora()).toISOString(),
    contratos: await lerContratos(cliente, idPoc),
    periodo: await lerPeriodo(cliente, idPoc)
  }
}

// Diferenças entre duas fotografias, separadas: `licencas` (contrato novo, sumido
// ou com outro `amount`), `esperadas` (variação em contrato de `esperados`, os
// produtos que acompanham o domínio no `create-domain`) e `periodo` (total ou
// itens do período aberto a mais; período ilegível depois). Só `licencas`
// dispara o cleanup automático. Contrato sem `amount` nas duas leituras não varia.
export function variacoes(antes, depois, { esperados = new Set() } = {}) {
  const licencas = []
  const esperadas = []
  const periodo = []
  const quantidade = (valor) => (numero(valor) === null ? 'sem amount' : numero(valor))
  const mapa = (contratos) => new Map(contratos.map((contrato) => [String(contrato.productId), quantidade(contrato.amount)]))
  const [a, d] = [mapa(antes.contratos), mapa(depois.contratos)]
  for (const id of new Set([...a.keys(), ...d.keys()])) {
    if (a.get(id) === d.get(id)) continue
    const texto = `contrato ${id}: amount ${a.get(id) ?? 'ausente'} → ${d.get(id) ?? 'ausente'}`
    if (esperados.has(id) && d.has(id)) esperadas.push({ productId: id, variacao: texto })
    else licencas.push(texto)
  }
  if (antes.periodo.total !== null && depois.periodo.total === null) periodo.push('período aberto ilegível depois da escrita')
  if (antes.periodo.total !== null && depois.periodo.total !== null && depois.periodo.total > antes.periodo.total + 0.005) {
    periodo.push(`total do período aberto ${antes.periodo.total} → ${depois.periodo.total}`)
  }
  if (antes.periodo.itens !== null && depois.periodo.itens !== null && depois.periodo.itens > antes.periodo.itens) {
    periodo.push(`itens do período aberto ${antes.periodo.itens} → ${depois.periodo.itens}`)
  }
  return { licencas, esperadas, periodo }
}

// Antes de escrever em nome do `poc48` (compra, cleanup, bloqueio): revenda no
// manifesto, id do poc48 ≠ revenda e GET /client/{poc48} com name = poc48. Não
// exige status ativo (o `cleanup` roda com o `poc48` bloqueado); devolve o status.
export async function confirmarPocComStatus(cliente, manifesto) {
  if (!manifesto?.revenda?.clientId) throw new ErroDeTrava('id da revenda ausente no manifesto')
  const idPoc = exigirIdPoc(manifesto)
  const resposta = await cliente.requisitar('GET', `/client/${idPoc}`)
  const dados = dadosDe(resposta)
  if (resposta.status !== 200 || dados?.name !== 'poc48') {
    throw new ErroDeTrava(`GET /client/{poc48} não confirma o cliente poc48 (HTTP ${resposta.status}); nada foi escrito`)
  }
  return { idPoc, status: String(dados.client_status ?? dados.status ?? '').toLowerCase() }
}

export async function confirmarPoc(cliente, manifesto) {
  return (await confirmarPocComStatus(cliente, manifesto)).idPoc
}

// PUT /client/{poc48}/block com reason=Outros motivos. A spec mostra o enum entre
// crases: se a forma simples for recusada (400), tenta uma vez com crases.
export async function bloquearPoc(cliente, manifesto, agora) {
  const idPoc = exigirIdPoc(manifesto)
  let resposta = await cliente.requisitar('PUT', `/client/${idPoc}/block`, { corpo: { reason: MOTIVO_BLOQUEIO } })
  let formato = 'simples'
  if (resposta.status === 400) {
    resposta = await cliente.requisitar('PUT', `/client/${idPoc}/block`, { corpo: { reason: `\`${MOTIVO_BLOQUEIO}\`` } })
    formato = 'crases'
  }
  const ok = sucesso(resposta)
  manifesto.poc48.bloqueio = { em: new Date(agora()).toISOString(), status: resposta.status, formato, mensagem: mensagemDe(resposta) }
  if (ok) manifesto.poc48.bloqueadoEm = manifesto.poc48.bloqueio.em
  return { ok, status: resposta.status, mensagem: mensagemDe(resposta) }
}

// Cancela um produto; se a API pedir `payment-info`, lê o valor no GET do
// produto e repete uma única vez (sem laço).
async function cancelarProduto(cliente, idPoc, productId) {
  const caminho = `/client/${idPoc}/product/${productId}`
  const resposta = await cliente.requisitar('DELETE', caminho)
  if (resposta.status !== 400 || !/payment/i.test(mensagemDe(resposta))) return resposta
  const detalhe = await lerDetalheProduto(cliente, idPoc, productId)
  const valores = Object.entries(detalhe ?? {}).filter(([campo, valor]) => /payment/i.test(campo) && numero(valor) !== null)
  if (valores.length !== 1) return resposta
  return cliente.requisitar('DELETE', `${caminho}?payment-info=${encodeURIComponent(valores[0][1])}`)
}

function removido(resposta) {
  return sucesso(resposta) || resposta.status === 404
}

// `sessao`: { manifesto, cliente, salvar, agora, pasta, dizer }. Devolve o código de saída.
export async function limpar({ manifesto, cliente, salvar, agora, pasta, dizer }) {
  const idPoc = await confirmarPoc(cliente, manifesto)
  const instante = () => new Date(agora()).toISOString()
  const allowlist = allowlistDeCompra(manifesto)
  const idsAllowlist = new Map(Object.entries(allowlist).map(([chave, produto]) => [String(produto.productId), chave]))
  const doDominio = idsDoDominio(manifesto)
  const registro = { em: instante(), acoes: [], falhas: [], restos: [], acompanhamDominio: [] }
  const falhar = (texto) => registro.falhas.push(texto)

  // Dono pelo domínio exato: só mexe em caixa e domínio se forem do poc48.
  const leituraDominio = await cliente.requisitar('GET', `/domain/${DOMINIO_TESTE}`)
  let dominio = 'alheio'
  if (leituraDominio.status === 404) dominio = 'ausente'
  else if (leituraDominio.status === 200 && String(dadosDe(leituraDominio)?.clientId) === idPoc) dominio = 'poc'
  if (dominio === 'alheio') falhar(`domínio ${DOMINIO_TESTE} não confirmado como do poc48 (HTTP ${leituraDominio.status}): caixas e domínio não tocados`)

  // Caixas candidatas: as do manifesto e as que ocupam licença da allowlist no poc48.
  const caixas = new Set((manifesto.caixas ?? []).map((caixa) => caixa.endereco).filter((endereco) => PADRAO_CAIXA.test(endereco)))
  for (const productId of idsAllowlist.keys()) {
    const detalhe = await lerDetalheProduto(cliente, idPoc, productId)
    for (const item of Array.isArray(detalhe?.items) ? detalhe.items : []) {
      if (typeof item?.item === 'string' && PADRAO_CAIXA.test(item.item)) caixas.add(item.item)
    }
  }
  const doManifesto = (endereco) => (manifesto.caixas ?? []).find((caixa) => caixa.endereco === endereco)

  if (dominio !== 'alheio') {
    for (const endereco of caixas) {
      const leitura = await cliente.requisitar('GET', `/mailbox/${endereco}`)
      if (leitura.status === 404) continue
      if (leitura.status !== 200) {
        falhar(`caixa ${endereco} ilegível (HTTP ${leitura.status}): não tocada`)
        continue
      }
      const resposta = await cliente.requisitar('DELETE', `/mailbox/${endereco}`)
      if (removido(resposta)) {
        registro.acoes.push(`DELETE /mailbox/${endereco} ${resposta.status}`)
        if (doManifesto(endereco)) doManifesto(endereco).estado = 'deleted'
      } else falhar(`caixa ${endereco} não excluída (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
    }
    for (const endereco of caixas) {
      const leitura = await cliente.requisitar('GET', `/mailbox/deleted/${endereco}`)
      if (leitura.status === 404) continue
      if (leitura.status !== 200) {
        falhar(`caixa deletada ${endereco} ilegível (HTTP ${leitura.status}): não tocada`)
        continue
      }
      const dono = dadosDe(leitura)?.clientId ?? dadosDe(leitura)?.client?.client_id
      if (dono !== undefined && dono !== null && String(dono) !== idPoc) {
        falhar(`caixa deletada ${endereco} com dono diferente do poc48: não tocada`)
        continue
      }
      const resposta = await cliente.requisitar('DELETE', `/mailbox/deleted/${endereco}`)
      if (removido(resposta)) {
        registro.acoes.push(`DELETE /mailbox/deleted/${endereco} ${resposta.status}`)
        if (doManifesto(endereco)) doManifesto(endereco).estado = 'purged'
      } else falhar(`caixa deletada ${endereco} não removida em definitivo (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
    }
    for (const feature of (manifesto.features ?? []).filter((item) => item.ligada)) {
      const resposta = await cliente.requisitar('DELETE', `/mailbox/${feature.caixa}/app-feature/${feature.chave}`)
      if (removido(resposta)) {
        feature.ligada = false
        registro.acoes.push(`DELETE app-feature ${feature.chave} ${resposta.status}`)
      } else falhar(`app-feature ${feature.chave} de ${feature.caixa} não desligada (HTTP ${resposta.status})`)
    }
  }

  // Todo produto da allowlist presente no poc48, registrado no manifesto ou não.
  // 404 no DELETE não decide nada: reconcilia por GET (em 2026-10-13 veio 404
  // "WebHookClient not found" e o contrato sumiu mesmo assim).
  for (const contrato of await lerContratos(cliente, idPoc)) {
    const chave = idsAllowlist.get(String(contrato.productId))
    if (!chave) continue
    const resposta = await cancelarProduto(cliente, idPoc, contrato.productId)
    let resultado = sucesso(resposta) ? 'cancelado' : null
    if (resposta.status === 404) {
      const presente = (await lerContratos(cliente, idPoc)).some((item) => String(item.productId) === String(contrato.productId))
      if (!presente) {
        resultado = 'cancelado-com-404'
        const cancelamento = { chave, productId: contrato.productId, em: instante(), status: 404, resultado, mensagem: mensagemDe(resposta) }
        manifesto.cancelamentos = [...(manifesto.cancelamentos ?? []), cancelamento]
      }
    }
    if (resultado) {
      registro.acoes.push(`DELETE produto ${chave} ${resposta.status}${resultado === 'cancelado-com-404' ? ` → cancelado-com-404 (sumiu do GET; ${mensagemDe(resposta)})` : ''}`)
      manifesto.compras ??= {}
      manifesto.compras[chave] = { ...manifesto.compras[chave], cancelamento: { em: instante(), status: resposta.status, resultado } }
    } else {
      const recusa = { chave, productId: contrato.productId, em: instante(), status: resposta.status, mensagem: mensagemDe(resposta) }
      manifesto.cancelamentosRecusados = [...(manifesto.cancelamentosRecusados ?? []), recusa]
      falhar(`cancelamento do produto ${chave} recusado (HTTP ${resposta.status}) ${recusa.mensagem}: avisar o responsável; cancelamento manual antes do próximo ciclo`)
    }
  }

  if (dominio === 'poc') {
    const resposta = await cliente.requisitar('DELETE', `/domain/${DOMINIO_TESTE}`)
    if (removido(resposta)) {
      registro.acoes.push(`DELETE /domain/${DOMINIO_TESTE} ${resposta.status}`)
      if (manifesto.dominio) manifesto.dominio.estado = 'deleted'
    } else falhar(`domínio não excluído (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
  }

  if (!manifesto.poc48.bloqueadoEm) {
    const bloqueio = await bloquearPoc(cliente, manifesto, agora)
    if (bloqueio.ok) registro.acoes.push(`PUT /client/<clientId-poc>/block ${bloqueio.status}`)
    else falhar(`bloqueio do poc48 recusado (HTTP ${bloqueio.status}) ${bloqueio.mensagem}`)
  }

  // Checagem de zero (CA9).
  for (const contrato of await lerContratos(cliente, idPoc)) {
    if (doDominio.has(String(contrato.productId))) {
      registro.acompanhamDominio.push(`contrato ${contrato.productId}${contrato.name ? ` ${contrato.name}` : ''} (amount ${contrato.amount})`)
      continue
    }
    registro.restos.push(`contrato ${idsAllowlist.get(String(contrato.productId)) ?? contrato.productId} (amount ${contrato.amount})`)
  }
  if (dominio !== 'alheio') {
    for (const endereco of caixas) {
      // Só 404 conta como ausente: qualquer outro status fica como resto.
      const ativa = await cliente.requisitar('GET', `/mailbox/${endereco}`)
      if (ativa.status !== 404) registro.restos.push(`caixa ${endereco} (HTTP ${ativa.status})`)
      const deletada = await cliente.requisitar('GET', `/mailbox/deleted/${endereco}`)
      if (deletada.status !== 404) registro.restos.push(`caixa deletada ${endereco} (HTTP ${deletada.status})`)
    }
    const final = await cliente.requisitar('GET', `/domain/${DOMINIO_TESTE}`)
    if (final.status !== 404) registro.restos.push(`domínio ${DOMINIO_TESTE} (HTTP ${final.status})`)
  }
  for (const feature of (manifesto.features ?? []).filter((item) => item.ligada)) registro.restos.push(`app-feature ${feature.chave} em ${feature.caixa}`)
  if (manifesto.estoqueRevendaAntes && manifesto.revenda?.clientId) {
    const leitura = await cliente.requisitar('GET', `/client/${manifesto.revenda.clientId}/product`)
    if (leitura.status !== 200 || !Array.isArray(dadosDe(leitura))) registro.restos.push(`estoque da revenda ilegível (HTTP ${leitura.status})`)
    else {
      const antes = new Map(manifesto.estoqueRevendaAntes.produtos.map((produto) => [String(produto.productId), Number(produto.amount)]))
      const agoraEstoque = new Map(dadosDe(leitura).map((produto) => [String(produto.productId), Number(produto.amount)]))
      for (const id of new Set([...antes.keys(), ...agoraEstoque.keys()])) {
        if (antes.get(id) !== agoraEstoque.get(id)) registro.restos.push(`estoque da revenda difere no produto ${id} (conferir: pode ser movimento de cliente real)`)
      }
    }
  }
  if (!manifesto.poc48.bloqueadoEm) registro.restos.push('poc48 não bloqueado')

  for (const nome of readdirSync(pasta)) {
    if (/^password-.+\.txt$/.test(nome)) rmSync(join(pasta, nome), { force: true })
  }

  manifesto.limpezas = [...(manifesto.limpezas ?? []), registro]
  salvar()

  const linhas = [`cleanup: ${registro.acoes.length} remoção(ões)`]
  for (const acao of registro.acoes) linhas.push(`  ${acao}`)
  for (const falha of registro.falhas) linhas.push(`  FALHA: ${falha}`)
  for (const resto of registro.restos) linhas.push(`  RESTA: ${resto}`)
  // Fora da allowlist e do script: não contam como pendência (ver README).
  for (const resto of registro.acompanhamDominio) linhas.push(`  RESTA (acompanha o domínio): ${resto}`)
  const pendencias = registro.falhas.length + registro.restos.length
  linhas.push(pendencias === 0 ? '0 recursos de teste restantes (poc48 bloqueado; sem DELETE /client)' : `${pendencias} pendência(s)`)
  dizer(linhas.join('\n'))
  return pendencias === 0 ? 0 : 1
}

// Estados em que uma caixa do modo domínio existente pode ocupar a licença.
export const OCUPAM_LICENCA = ['active', 'suspended', 'deleted', 'pending']

// `existing-domain cleanup` (e o começo do `cleanup`): remove só as caixas
// poc48-<n>@citmail.com.br registradas no manifesto, com o dono de citmail.com.br
// conferido (= revenda). Nunca escreve no domínio, no cliente nem em produto.
// Checagem de zero: cada caixa 404 ativa e deletada, 0 caixas do modo vivas no
// manifesto e `count`/`amount` do Premium 50GB iguais aos de antes da primeira criação.
export async function limparDominioExistente({ manifesto, cliente, salvar, agora, pasta, dizer, log }) {
  const registro = manifesto.dominioExistente
  const doPadrao = (registro?.caixas ?? []).filter((caixa) => PADRAO_CAIXA_EXISTENTE.test(caixa.endereco))
  // Só as caixas que o script criou (endereço conferido livre antes do POST).
  const caixas = doPadrao.filter(caixaNossa)
  const alheias = doPadrao.filter((caixa) => !caixaNossa(caixa) && OCUPAM_LICENCA.includes(caixa.estado))
  if (caixas.length === 0 && alheias.length === 0) {
    dizer(`cleanup ${DOMINIO_EXISTENTE}: nenhuma caixa registrada no manifesto`)
    return 0
  }
  const limpeza = { em: new Date(agora()).toISOString(), acoes: [], falhas: [], restos: [] }
  for (const caixa of alheias) limpeza.falhas.push(`caixa ${caixa.endereco} sem a conferência de endereço livre antes do POST (ou sem POST 2xx): não tocada`)
  let donoConfirmado = true
  try {
    await confirmarDonoExistente(cliente, manifesto)
  } catch (erro) {
    if (!(erro instanceof ErroDeTrava)) throw erro
    donoConfirmado = false
    limpeza.falhas.push(`${erro.message}: caixas não tocadas`)
  }

  if (donoConfirmado) {
    for (const caixa of caixas) {
      const ativa = await cliente.requisitar('GET', `/mailbox/${caixa.endereco}`)
      if (ativa.status === 200) {
        const resposta = await cliente.requisitar('DELETE', `/mailbox/${caixa.endereco}`)
        if (removido(resposta)) {
          limpeza.acoes.push(`DELETE /mailbox/${caixa.endereco} ${resposta.status}`)
          caixa.estado = 'deleted'
        } else limpeza.falhas.push(`caixa ${caixa.endereco} não excluída (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
      } else if (ativa.status !== 404) limpeza.falhas.push(`caixa ${caixa.endereco} ilegível (HTTP ${ativa.status}): não tocada`)
      const deletada = await cliente.requisitar('GET', `/mailbox/deleted/${caixa.endereco}`)
      if (deletada.status === 200) {
        const resposta = await cliente.requisitar('DELETE', `/mailbox/deleted/${caixa.endereco}`)
        if (removido(resposta)) limpeza.acoes.push(`DELETE /mailbox/deleted/${caixa.endereco} ${resposta.status}`)
        else limpeza.falhas.push(`caixa deletada ${caixa.endereco} não removida em definitivo (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
      } else if (deletada.status !== 404) limpeza.falhas.push(`caixa deletada ${caixa.endereco} ilegível (HTTP ${deletada.status}): não tocada`)
    }
    // Checagem de zero: só 404 conta como ausente.
    for (const caixa of caixas) {
      const ativa = await cliente.requisitar('GET', `/mailbox/${caixa.endereco}`)
      const deletada = await cliente.requisitar('GET', `/mailbox/deleted/${caixa.endereco}`)
      if (ativa.status !== 404) limpeza.restos.push(`caixa ${caixa.endereco} (HTTP ${ativa.status})`)
      if (deletada.status !== 404) limpeza.restos.push(`caixa deletada ${caixa.endereco} (HTTP ${deletada.status})`)
      if (ativa.status === 404 && deletada.status === 404 && OCUPAM_LICENCA.includes(caixa.estado)) caixa.estado = 'purged'
    }
    try {
      const licenca = await lerLicencaPremium(cliente, manifesto)
      log?.marcadorDeProduto(licenca.productId, '<productId-premium50>')
      const base = registro.linhaDeBase
      if (base && (licenca.count !== base.count || licenca.amount !== base.amount)) {
        limpeza.restos.push(`${PRODUTO_DOMINIO_EXISTENTE}: amount ${licenca.amount} count ${licenca.count}, antes amount ${base.amount} count ${base.count}`)
      }
    } catch (erro) {
      if (!(erro instanceof ErroDeTrava)) throw erro
      limpeza.restos.push(erro.message)
    }
  } else limpeza.restos.push(`caixas de ${DOMINIO_EXISTENTE} não conferidas`)
  const vivas = caixas.filter((caixa) => OCUPAM_LICENCA.includes(caixa.estado))
  if (vivas.length > 0) limpeza.restos.push(`${vivas.length} caixa(s) poc48-* em ${DOMINIO_EXISTENTE} viva(s) no manifesto`)

  for (const caixa of caixas) rmSync(join(pasta, `password-${caixa.endereco}.txt`), { force: true })
  registro.limpezas = [...(registro.limpezas ?? []), limpeza]
  salvar()

  const linhas = [`cleanup ${DOMINIO_EXISTENTE}: ${limpeza.acoes.length} remoção(ões)`]
  for (const acao of limpeza.acoes) linhas.push(`  ${acao}`)
  for (const falha of limpeza.falhas) linhas.push(`  FALHA: ${falha}`)
  for (const resto of limpeza.restos) linhas.push(`  RESTA: ${resto}`)
  const pendencias = limpeza.falhas.length + limpeza.restos.length
  linhas.push(
    pendencias === 0
      ? `0 caixas poc48-* em ${DOMINIO_EXISTENTE}; ${PRODUTO_DOMINIO_EXISTENTE} com o count de antes (domínio e revenda não tocados)`
      : `${pendencias} pendência(s) em ${DOMINIO_EXISTENTE}`
  )
  dizer(linhas.join('\n'))
  return pendencias === 0 ? 0 : 1
}
