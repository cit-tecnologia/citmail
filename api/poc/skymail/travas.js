// Travas da PoC Skymail (CIT-48, "Modo de execução seguro"): funções puras que
// recusam alvo fora do domínio de teste, dono diferente do cliente `poc48`,
// caminho fora da lista branca do subcomando, `confirm_purchase` e criação sem
// licença sobrando. Toda recusa é um ErroDeTrava (o subcomando para ali).

export const DOMINIO_TESTE = 'novo.citmail.com.br'
export const PADRAO_CAIXA = /^poc48-[a-z0-9-]+@novo\.citmail\.com\.br$/
export const PADRAO_GRUPO = PADRAO_CAIXA

export class ErroDeTrava extends Error {
  constructor(mensagem) {
    super(`trava: ${mensagem}`)
    this.name = 'ErroDeTrava'
  }
}

const ID = '[A-Za-z0-9-]+'
const DOMINIO = DOMINIO_TESTE.replaceAll('.', '\\.')

// Lista branca de método + caminho (sem query) por subcomando. `GET /client`
// (listagem da revenda inteira) não está em nenhuma: o id do `poc48` vem só do manifesto.
export const CAMINHOS_PERMITIDOS = {
  'dry-run': [
    ['POST', '/auth/login'],
    ['GET', `/client/${ID}/product`],
    ['GET', `/client/${ID}/app-feature`],
    ['GET', `/domain/${DOMINIO}`],
    ['GET', `/domain/${DOMINIO}/mail-products`],
    ['GET', `/domain/${DOMINIO}/app-feature`],
    ['GET', '/cloud/billing'],
    ['GET', `/cloud/usage/client/${ID}/open-period-statement`]
  ].map(([metodo, caminho]) => ({ metodo, caminho: new RegExp(`^${caminho}$`) }))
}

export function exigirDominioTeste(dominio) {
  if (dominio !== DOMINIO_TESTE) throw new ErroDeTrava(`domínio fora do teste: ${dominio}`)
  return dominio
}

export function exigirCaixaTeste(caixa) {
  if (typeof caixa !== 'string' || !PADRAO_CAIXA.test(caixa)) throw new ErroDeTrava(`caixa fora do padrão poc48: ${caixa}`)
  return caixa
}

export function exigirGrupoTeste(grupo) {
  if (typeof grupo !== 'string' || !PADRAO_GRUPO.test(grupo)) throw new ErroDeTrava(`grupo fora do padrão poc48: ${grupo}`)
  return grupo
}

// Caixa e grupo não têm `clientId` próprio: o dono é sempre o do domínio do endereço.
export function dominioDoAlvo(alvo) {
  if (typeof alvo === 'string' && alvo.includes('@')) return exigirDominioTeste(exigirCaixaTeste(alvo).split('@')[1])
  return exigirDominioTeste(alvo)
}

// O id do `poc48` existe só no manifesto (gravado pelo `create-client`); sem ele, aborta.
export function exigirIdPoc(manifesto) {
  const id = manifesto?.poc48?.clientId
  if (id === undefined || id === null || id === '') {
    throw new ErroDeTrava('id do cliente poc48 ausente no manifesto; nenhum subcomando lista clientes para achá-lo')
  }
  return String(id)
}

// Compara o `clientId` devolvido por GET /domain/{d} com o id do `poc48` no manifesto.
export function conferirDono(respostaDominio, manifesto) {
  const idPoc = exigirIdPoc(manifesto)
  const dono = respostaDominio?.data?.clientId ?? respostaDominio?.clientId
  if (dono === undefined || dono === null || String(dono) !== idPoc) {
    throw new ErroDeTrava('dono do domínio diferente do cliente poc48')
  }
  return idPoc
}

// Antes de escrever em domínio, caixa ou grupo: lê o dono pelo domínio (GET
// /domain/{d}.clientId) e recusa se não for o `poc48`.
export async function confirmarDono(cliente, alvo, manifesto) {
  exigirIdPoc(manifesto)
  const dominio = dominioDoAlvo(alvo)
  const resposta = await cliente.requisitar('GET', `/domain/${dominio}`)
  if (resposta.status !== 200) throw new ErroDeTrava(`não foi possível ler o dono do domínio (HTTP ${resposta.status})`)
  return conferirDono(resposta.corpo, manifesto)
}

export function recusarConfirmPurchase(corpo) {
  if (corpo && Object.keys(corpo).some((campo) => campo.toLowerCase() === 'confirm_purchase')) {
    throw new ErroDeTrava('corpo com confirm_purchase recusado')
  }
}

export function verificarRequisicao(subcomando, metodo, caminho, corpo) {
  const permitidos = CAMINHOS_PERMITIDOS[subcomando]
  if (!permitidos) throw new ErroDeTrava(`subcomando sem lista branca: ${subcomando}`)
  const semQuery = caminho.split('?')[0]
  if (!permitidos.some((item) => item.metodo === metodo && item.caminho.test(semQuery))) {
    throw new ErroDeTrava(`${metodo} ${semQuery} fora da lista branca de "${subcomando}"`)
  }
  recusarConfirmPurchase(corpo)
}

// "Licença sobrando" = `amount > total` para o produto, lido na mesma execução.
// Enquanto a semântica de amount/total não for confirmada (suporte + painel;
// flag gravada no manifesto só pelo responsável), a resposta é sempre "sem licença".
export function licencaSobrando(produtos, productId, { semanticaConfirmada = false } = {}) {
  if (semanticaConfirmada !== true) return { sobrando: false, motivo: 'semântica de amount/total não confirmada' }
  const produto = (produtos ?? []).find((item) => String(item.productId) === String(productId))
  if (!produto) return { sobrando: false, motivo: `produto ${productId} ausente` }
  const amount = Number(produto.amount)
  const total = Number(produto.total)
  if (!Number.isFinite(amount) || !Number.isFinite(total)) return { sobrando: false, motivo: 'amount/total não numéricos' }
  if (amount > total) return { sobrando: true, motivo: `amount ${amount} > total ${total}` }
  return { sobrando: false, motivo: `amount ${amount} <= total ${total}` }
}

export function exigirLicencaSobrando(produtos, productId, manifesto) {
  const resultado = licencaSobrando(produtos, productId, {
    semanticaConfirmada: manifesto?.semanticaLicencaConfirmada === true
  })
  if (!resultado.sobrando) throw new ErroDeTrava(`sem licença sobrando do produto ${productId} (${resultado.motivo})`)
  return resultado
}

// CA8(d): segredo nunca entra por argumento de linha de comando (fica no histórico do shell).
const ARGUMENTOS_PROIBIDOS = /^--?(senha|chave|token|password|passwd|jti|jwt|key|private-key|secret|segredo)(=|$)/i

export function recusarSegredoEmArgumento(argumentos) {
  const proibido = argumentos.find((argumento) => ARGUMENTOS_PROIBIDOS.test(argumento))
  if (proibido) throw new ErroDeTrava(`segredo não entra por argumento (${proibido.split('=')[0]}); use o arquivo de credenciais`)
}
