// Travas da PoC Skymail (CIT-48, "Modo de execução seguro"): funções puras que
// recusam alvo fora do domínio de teste, dono diferente do cliente `poc48`,
// caminho ou corpo fora da lista branca do subcomando, `confirm_purchase` e
// criação sem licença livre. Toda recusa é um ErroDeTrava (o subcomando para ali).

export const DOMINIO_TESTE = 'poc48.citmail.com.br'
export const PADRAO_CAIXA = /^poc48-[a-z0-9-]+@poc48\.citmail\.com\.br$/
export const PADRAO_GRUPO = PADRAO_CAIXA
// `inspect-domain`: hostname estrito (minúsculas, rótulos [a-z0-9-] sem hífen nas
// pontas, ao menos um ponto); nada de `/ ? # %` nem maiúsculas.
export const PADRAO_DOMINIO = /^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
export const PADRAO_ID_CLIENTE = /^[A-Za-z0-9-]+$/
// Modo "domínio existente" (decisão do responsável, 2026-11-18; alvo trocado
// para citflow.com.br em 2026-12-09): uma caixa de teste num domínio da CIT cujo
// dono é a própria revenda, com a licença SkyMail Premium 50GB que a revenda já
// tem livre, e a configuração de DNS de e-mail (MX, SPF, DKIM) por API, de forma
// reversível. Sem compra, sem escrita no domínio, no cliente nem em produto; no
// máximo 1 caixa viva; no DNS, só as rotas de `dns-setup` e as remoções do `cleanup`.
export const DOMINIO_EXISTENTE = 'citflow.com.br'
export const PADRAO_CAIXA_EXISTENTE = /^poc48-[0-9]+@citflow\.com\.br$/
// Seletor DKIM fixo do `dns-setup`.
export const SELETOR_DKIM = 'skymail'
export const PRODUTO_DOMINIO_EXISTENTE = 'SkyMail Premium 50GB'
export const LIMITE_CAIXAS_DOMINIO_EXISTENTE = 1

export class ErroDeTrava extends Error {
  constructor(mensagem) {
    super(`trava: ${mensagem}`)
    this.name = 'ErroDeTrava'
  }
}

const ID = '[A-Za-z0-9-]+'
const DOMINIO = DOMINIO_TESTE.replaceAll('.', '\\.')
// Marcadores trocados, na hora da checagem, pelo valor real: o id do `poc48`, o
// da revenda e o devolvido pelo POST /client do `create-client` em curso (do
// manifesto). Sem o valor no manifesto, o caminho nunca casa.
const POC = '{POC}'
const REVENDA = '{REVENDA}'
const NOVO = '{NOVO}'
// `inspect-domain`: o domínio do argumento e o `clientId` devolvido por GET /domain/{d}.
const ALVO = '{ALVO}'
const DONO = '{DONO}'
// Modo domínio existente: id do SkyMail Premium 50GB gravado no manifesto.
const PREMIUM = '{PREMIUM}'
const CAIXA = PADRAO_CAIXA.source.slice(1, -1)
const DOMINIO_EX = DOMINIO_EXISTENTE.replaceAll('.', '\\.')
const CAIXA_EX = PADRAO_CAIXA_EXISTENTE.source.slice(1, -1)
const FEATURE = '(skybox\\.enabletalk|skybox\\.enabledeck)'

function lista(itens) {
  return itens.map(([metodo, caminho]) => ({ metodo, caminho }))
}

// Leituras que toda escrita em domínio ou caixa faz antes e depois (dono e fotografia).
const VIGIA = [
  ['POST', '/auth/login'],
  ['GET', `/domain/${DOMINIO}`],
  ['GET', `/client/${POC}/product`],
  ['GET', `/client/${POC}/product/${ID}`],
  ['GET', `/cloud/usage/client/${POC}/open-period-statement`]
]
const ESCRITA_EM_CAIXA = [...VIGIA, ['GET', `/mailbox/${CAIXA}`], ['PUT', `/mailbox/${CAIXA}`]]
// Modo domínio existente: dono de citmail.com.br e estoque/detalhe do Premium 50GB
// na revenda, só leitura. Nenhuma escrita em /domain, /client ou produto.
const BASE_EXISTENTE = [
  ['POST', '/auth/login'],
  ['GET', `/domain/${DOMINIO_EX}`],
  ['GET', `/domain/${DOMINIO_EX}/mail-products`],
  ['GET', `/client/${REVENDA}/product`],
  ['GET', `/client/${REVENDA}/product/${PREMIUM}`]
]
const CAIXA_EXISTENTE_LEITURA = [['GET', `/mailbox/${CAIXA_EX}`], ['GET', `/mailbox/deleted/${CAIXA_EX}`]]
const CAIXA_EXISTENTE_EXCLUSAO = [['DELETE', `/mailbox/${CAIXA_EX}`], ['DELETE', `/mailbox/deleted/${CAIXA_EX}`]]
// DNS do modo domínio existente: só as entradas da zona de citflow.com.br e o
// SPF/DKIM (seletor fixo) dela. Nunca POST /dns (cria zona, pode cobrar), DELETE
// /dns/{d} (zona), PUT de entrada, /dns-template, ldap-validation, produto de
// smtp-out, shared-quota nem message/send.
const DNS_BASE = [['POST', '/auth/login'], ['GET', `/domain/${DOMINIO_EX}`]]
const DNS_ENTRADAS = ['GET', `/dns/${DOMINIO_EX}/entry`]
const DNS_DKIM = `/smtp-out/dkim/${DOMINIO_EX}/${SELETOR_DKIM}`
// Id de entrada: numérico (exemplo da OpenAPI) ou hexadecimal de 32 caracteres (o que a API real devolve, 2026-12-09).
const ID_ENTRADA_DNS = '([0-9]+|[0-9a-f]{32})'
const PADRAO_ENTRADA_DNS = new RegExp(`^/dns/${DOMINIO_EX}/entry/${ID_ENTRADA_DNS}$`)
// A única query aceita no modo: a paginação da leitura da zona (números validados).
const CONSULTA_ENTRADAS_DNS = /^page=[1-9][0-9]?&per_page=[1-9][0-9]{0,2}$/

// Lista branca de método + caminho (sem query) por subcomando. `GET /client`
// (listagem da revenda inteira) não está em nenhuma: o id do `poc48` vem só do
// manifesto. `POST /client/{id}/product` (compra) só no `purchase-license`.
export const CAMINHOS_PERMITIDOS = {
  'dry-run': lista([
    ['POST', '/auth/login'],
    ['GET', `/client/${REVENDA}/product`],
    ['GET', `/client/${REVENDA}/app-feature`],
    ['GET', `/client/${POC}/product`],
    ['GET', `/domain/${DOMINIO}`],
    ['GET', `/domain/${DOMINIO}/mail-products`],
    ['GET', `/domain/${DOMINIO}/app-feature`],
    ['GET', '/cloud/billing'],
    ['GET', `/cloud/usage/client/${REVENDA}/open-period-statement`]
  ]),
  'create-client': lista([
    ['POST', '/auth/login'],
    ['GET', `/client/${REVENDA}/product`],
    ['POST', '/client'],
    ['GET', `/client/${NOVO}`],
    ['GET', `/client/${NOVO}/product`],
    ['GET', `/cloud/usage/client/${NOVO}/open-period-statement`]
  ]),
  'purchase-license': lista([
    ['POST', '/auth/login'],
    ['GET', `/client/${POC}`],
    ['GET', `/client/${POC}/product`],
    ['GET', `/client/${POC}/product/${ID}`],
    ['POST', `/client/${POC}/product`],
    ['PUT', `/client/${POC}/product/${ID}`],
    ['DELETE', `/client/${POC}/product/${ID}`],
    ['GET', `/cloud/usage/client/${POC}/open-period-statement`]
  ]),
  'create-domain': lista([...VIGIA, ['POST', '/domain'], ['POST', `/domain/${DOMINIO}/property`]]),
  'verify-ownership': lista([...VIGIA, ['GET', `/domain/${DOMINIO}/property`]]),
  'create-mailbox': lista([...VIGIA, ['POST', '/mailbox'], ['GET', `/mailbox/${CAIXA}`]]),
  'change-password': lista(ESCRITA_EM_CAIXA),
  'change-quota': lista(ESCRITA_EM_CAIXA),
  suspend: lista([...ESCRITA_EM_CAIXA, ['PUT', `/domain/${DOMINIO}`]]),
  reactivate: lista([...ESCRITA_EM_CAIXA, ['PUT', `/domain/${DOMINIO}`]]),
  feature: lista([
    ...VIGIA,
    ['GET', `/mailbox/${CAIXA}/app-feature`],
    ['POST', `/mailbox/${CAIXA}/app-feature/${FEATURE}`],
    ['DELETE', `/mailbox/${CAIXA}/app-feature/${FEATURE}`]
  ]),
  'delete-mailbox': lista([...VIGIA, ['DELETE', `/mailbox/${CAIXA}`], ['DELETE', `/mailbox/deleted/${CAIXA}`]]),
  // Só leitura de um domínio qualquer e do dono dele; não lista caixas.
  'inspect-domain': lista([
    ['POST', '/auth/login'],
    ['GET', `/domain/${ALVO}`],
    ['GET', `/domain/${ALVO}/mail-products`],
    ['GET', `/client/${DONO}`],
    ['GET', `/client/${DONO}/product`],
    ['GET', `/client/${DONO}/product/${ID}`]
  ]),
  'block-client': lista([['POST', '/auth/login'], ['GET', `/client/${POC}`], ['PUT', `/client/${POC}/block`]]),
  'unblock-client': lista([['POST', '/auth/login'], ['GET', `/client/${POC}`], ['PUT', `/client/${POC}/unblock`]]),
  status: lista([...VIGIA, ['GET', `/client/${POC}`]]),
  cleanup: lista([
    ...VIGIA,
    ['GET', `/client/${POC}`],
    ['GET', `/client/${REVENDA}/product`],
    ['GET', `/mailbox/${CAIXA}`],
    ['DELETE', `/mailbox/${CAIXA}`],
    ['GET', `/mailbox/deleted/${CAIXA}`],
    ['DELETE', `/mailbox/deleted/${CAIXA}`],
    ['DELETE', `/mailbox/${CAIXA}/app-feature/${FEATURE}`],
    ['DELETE', `/client/${POC}/product/${ID}`],
    ['DELETE', `/domain/${DOMINIO}`],
    ['PUT', `/client/${POC}/block`]
  ]),
  'existing-domain create-mailbox': lista([...BASE_EXISTENTE, ['POST', '/mailbox'], ...CAIXA_EXISTENTE_LEITURA]),
  'existing-domain change-password': lista([...BASE_EXISTENTE, ['PUT', `/mailbox/${CAIXA_EX}`]]),
  'existing-domain suspend': lista([...BASE_EXISTENTE, ['PUT', `/mailbox/${CAIXA_EX}`]]),
  'existing-domain reactivate': lista([...BASE_EXISTENTE, ['PUT', `/mailbox/${CAIXA_EX}`]]),
  'existing-domain delete-mailbox': lista([...BASE_EXISTENTE, ...CAIXA_EXISTENTE_EXCLUSAO]),
  'existing-domain status': lista([...BASE_EXISTENTE, ...CAIXA_EXISTENTE_LEITURA]),
  'existing-domain cleanup': lista([
    ...BASE_EXISTENTE,
    ...CAIXA_EXISTENTE_LEITURA,
    ...CAIXA_EXISTENTE_EXCLUSAO,
    DNS_ENTRADAS,
    ['GET', DNS_DKIM],
    ['DELETE', DNS_DKIM],
    ['DELETE', `/dns/${DOMINIO_EX}/entry/${ID_ENTRADA_DNS}`]
  ]),
  // Mini-spike da CIT-60: contratos e período aberto da revenda (só leitura), Talk
  // só GET, Deck GET/POST/DELETE. Nada de /client/{id}/product com escrita.
  'existing-domain addons': lista([
    ...BASE_EXISTENTE,
    ['GET', `/cloud/usage/client/${REVENDA}/open-period-statement`],
    ['GET', `/mailbox/${CAIXA_EX}/app-feature/skybox\\.enabletalk`],
    ['GET', `/mailbox/${CAIXA_EX}/app-feature/skybox\\.enabledeck`],
    ['POST', `/mailbox/${CAIXA_EX}/app-feature/skybox\\.enabledeck`],
    ['DELETE', `/mailbox/${CAIXA_EX}/app-feature/skybox\\.enabledeck`]
  ]),
  'existing-domain dns-baseline': lista([...DNS_BASE, DNS_ENTRADAS, ['GET', DNS_DKIM]]),
  // Vigia de cobrança: período aberto da revenda antes e depois (só leitura).
  'existing-domain dns-setup': lista([
    ...DNS_BASE,
    DNS_ENTRADAS,
    ['GET', `/cloud/usage/client/${REVENDA}/open-period-statement`],
    ['POST', `/dns/${DOMINIO_EX}/entry/default-entries`],
    ['POST', `/smtp-out/spf/${DOMINIO_EX}`],
    ['POST', `${DNS_DKIM}/configuration`]
  ]),
  'existing-domain dns-check': lista([
    ['POST', '/auth/login'],
    DNS_ENTRADAS,
    ['GET', `/smtp-out/${DOMINIO_EX}/spf`],
    ['GET', `/smtp-out/${DOMINIO_EX}/dkim`],
    ['GET', DNS_DKIM]
  ])
}

export function exigirDominioTeste(dominio) {
  if (dominio !== DOMINIO_TESTE) throw new ErroDeTrava(`domínio fora do teste: ${dominio}`)
  return dominio
}

export function exigirDominioValido(dominio) {
  if (typeof dominio !== 'string' || !PADRAO_DOMINIO.test(dominio)) throw new ErroDeTrava(`domínio inválido: ${String(dominio).slice(0, 80)}`)
  return dominio
}

export function exigirIdCliente(id) {
  if (id === undefined || id === null || !PADRAO_ID_CLIENTE.test(String(id))) throw new ErroDeTrava('clientId do dono fora do padrão [A-Za-z0-9-]+')
  return String(id)
}

export function exigirCaixaTeste(caixa) {
  if (typeof caixa !== 'string' || !PADRAO_CAIXA.test(caixa)) throw new ErroDeTrava(`caixa fora do padrão poc48: ${caixa}`)
  return caixa
}

export function exigirCaixaExistente(caixa) {
  if (typeof caixa !== 'string' || !PADRAO_CAIXA_EXISTENTE.test(caixa)) throw new ErroDeTrava(`caixa fora do padrão poc48-<n>@${DOMINIO_EXISTENTE}: ${caixa}`)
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
  if (String(id) === String(manifesto?.revenda?.clientId)) throw new ErroDeTrava('id do poc48 igual ao da revenda')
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

// Modo domínio existente: GET /domain/citflow.com.br a cada execução; o dono tem
// de ser a revenda do manifesto, senão para antes de qualquer escrita.
export function conferirDonoExistente(respostaDominio, manifesto) {
  const idRevenda = manifesto?.revenda?.clientId
  if (idRevenda === undefined || idRevenda === null || String(idRevenda) === '') throw new ErroDeTrava('id da revenda ausente no manifesto; rode o dry-run')
  const dono = respostaDominio?.data?.clientId ?? respostaDominio?.clientId
  if (dono === undefined || dono === null || String(dono) !== String(idRevenda)) {
    throw new ErroDeTrava(`dono de ${DOMINIO_EXISTENTE} diferente da revenda; nada foi escrito`)
  }
  return String(idRevenda)
}

export async function confirmarDonoExistente(cliente, manifesto) {
  conferirDonoExistente({ clientId: manifesto?.revenda?.clientId }, manifesto)
  const resposta = await cliente.requisitar('GET', `/domain/${DOMINIO_EXISTENTE}`)
  if (resposta.status !== 200) throw new ErroDeTrava(`não foi possível ler o dono de ${DOMINIO_EXISTENTE} (HTTP ${resposta.status}); nada foi escrito`)
  return conferirDonoExistente(resposta.corpo, manifesto)
}

export function recusarConfirmPurchase(corpo) {
  if (corpo && Object.keys(corpo).some((campo) => campo.toLowerCase() === 'confirm_purchase')) {
    throw new ErroDeTrava('corpo com confirm_purchase recusado')
  }
}

function escaparRegex(texto) {
  return texto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function casaCaminho(padrao, caminho, contexto) {
  let fonte = padrao
  const marcadores = [
    [POC, contexto.idPoc],
    [REVENDA, contexto.idRevenda],
    [NOVO, contexto.idNovo],
    [ALVO, contexto.dominioAlvo],
    [DONO, contexto.idDono],
    [PREMIUM, contexto.idPremium]
  ]
  for (const [marcador, valor] of marcadores) {
    if (!fonte.includes(marcador)) continue
    if (valor === undefined || valor === null || String(valor) === '') return false
    fonte = fonte.replaceAll(marcador, escaparRegex(String(valor)))
  }
  return new RegExp(`^${fonte}$`).test(caminho)
}

// Trava sobre o corpo: `clientId` só o do `poc48`, domínio só o constante,
// caixa só no padrão, produto só da allowlist e sempre com quantidade 1.
function verificarCorpo(corpo, contexto) {
  if (!corpo) return
  if ('clientId' in corpo && String(corpo.clientId) !== String(contexto.idPoc ?? '')) {
    throw new ErroDeTrava('clientId do corpo diferente do poc48')
  }
  if ('domain' in corpo) exigirDominioTeste(corpo.domain)
  if ('mail' in corpo) exigirCaixaTeste(corpo.mail)
  if ('product' in corpo && !(contexto.allowlist ?? []).map(String).includes(String(corpo.product))) {
    throw new ErroDeTrava(`produto ${corpo.product} fora da allowlist de compra`)
  }
  if ('amount' in corpo && String(corpo.amount) !== '1') throw new ErroDeTrava(`quantidade ${corpo.amount} diferente de 1`)
}

// Modo domínio existente: campos de corpo por rota (nenhum fora delas), caixa só
// no padrão poc48-<n>@citflow.com.br, accounttype só o do Premium 50GB, `force`
// só `false` nas entradas padrão do DNS (SPF e DKIM sem corpo), DELETE de entrada
// DNS só das criadas pelo `dns-setup` e fora da linha de base, e nada de query
// string (nem clientId, nem confirm_purchase por outro caminho).
const CAMPOS_EXISTENTE = {
  'POST /mailbox': ['mail', 'displayname', 'password', 'accounttype', 'accountstatus'],
  'PUT /mailbox': ['displayname', 'password', 'accountstatus'],
  [`POST /dns/${DOMINIO_EXISTENTE}/entry/default-entries`]: ['force']
}
const ACCOUNTSTATUS = ['active', 'disabled', 'noaccess']

function verificarCorpoExistente(metodo, caminho, corpo, contexto) {
  if (caminho.includes('?')) {
    const [base, consulta] = caminho.split('?')
    const paginacao = metodo === 'GET' && base === `/dns/${DOMINIO_EXISTENTE}/entry` && CONSULTA_ENTRADAS_DNS.test(consulta)
    if (!paginacao) throw new ErroDeTrava(`query string recusada no modo domínio existente: ${metodo} ${base}`)
  }
  const rota = `${metodo} ${caminho.startsWith('/mailbox/') ? '/mailbox' : caminho}`
  const dados = corpo ?? {}
  const fora = Object.keys(dados).filter((campo) => !(CAMPOS_EXISTENTE[rota] ?? []).includes(campo))
  if (fora.length > 0) throw new ErroDeTrava(`campo(s) ${fora.join(', ')} recusado(s) em ${metodo} ${caminho} no modo domínio existente`)
  if ('mail' in dados) exigirCaixaExistente(dados.mail)
  // accounttype: o id do Premium 50GB conferido em GET /domain/{domínio}/mail-products.
  if ('accounttype' in dados && String(dados.accounttype) !== String(contexto.accounttypePremium ?? '')) {
    throw new ErroDeTrava(`accounttype ${dados.accounttype} diferente do ${PRODUTO_DOMINIO_EXISTENTE} conferido em mail-products`)
  }
  if ('accountstatus' in dados && !ACCOUNTSTATUS.includes(dados.accountstatus)) throw new ErroDeTrava(`accountstatus ${dados.accountstatus} fora de ${ACCOUNTSTATUS.join('|')}`)
  // force=true sobrescreveria entradas existentes da zona (o A da raiz).
  if ('force' in dados && String(dados.force) !== 'false') throw new ErroDeTrava(`force=${dados.force} recusado em ${metodo} ${caminho} (só force=false)`)
  const entrada = metodo === 'DELETE' ? PADRAO_ENTRADA_DNS.exec(caminho) : null
  if (entrada) {
    if ((contexto.dnsLinhaDeBase ?? []).includes(entrada[1])) throw new ErroDeTrava(`entrada DNS ${entrada[1]} é da linha de base: nunca apagada`)
    // dnsCriadas: só as não removidas e não suspeitas de recriar entrada da linha de base.
    if (!(contexto.dnsCriadas ?? []).includes(entrada[1])) throw new ErroDeTrava(`entrada DNS ${entrada[1]} não está em dns.criadas: não apagada`)
  }
}

// `contexto`: { idPoc, idRevenda, idNovo, allowlist, idPremium, accounttypePremium,
// dnsCriadas, dnsLinhaDeBase } lidos do manifesto e, no `inspect-domain`,
// { dominioAlvo, idDono } conferidos pelo subcomando.
export function verificarRequisicao(subcomando, metodo, caminho, corpo, contexto = {}) {
  const permitidos = CAMINHOS_PERMITIDOS[subcomando]
  if (!permitidos) throw new ErroDeTrava(`subcomando sem lista branca: ${subcomando}`)
  const semQuery = caminho.split('?')[0]
  if (!permitidos.some((item) => item.metodo === metodo && casaCaminho(item.caminho, semQuery, contexto))) {
    throw new ErroDeTrava(`${metodo} ${semQuery} fora da lista branca de "${subcomando}"`)
  }
  recusarConfirmPurchase(corpo)
  if (subcomando.startsWith('existing-domain ')) return verificarCorpoExistente(metodo, caminho, corpo, contexto)
  // Sem clientId, POST /domain cria no cliente do usuário administrativo (a CIT).
  if (metodo === 'POST' && semQuery === '/domain' && !corpo?.clientId) throw new ErroDeTrava('POST /domain sem clientId do poc48')
  const consulta = new URLSearchParams(caminho.split('?')[1] ?? '')
  verificarCorpo(consulta.has('clientId') ? { ...corpo, clientId: consulta.get('clientId') } : corpo, contexto)
}

// Trava de licença: o `poc48` precisa ter contrato do produto e `count < amount`
// em GET /client/{poc48}/product/{productId}, lido na mesma execução. Usa o maior
// entre `count` e as caixas poc48 do produto no manifesto (ativas, deletadas e
// pendentes): caixa deletada pode seguir ocupando licença (conservador).
export function licencaLivre(detalhe, { caixasDoProduto } = {}) {
  if (!detalhe || typeof detalhe !== 'object') return { livre: false, motivo: 'sem contrato do produto no poc48' }
  const amount = Number(detalhe.amount)
  if (!Number.isFinite(amount) || amount < 1) return { livre: false, motivo: 'sem contrato do produto no poc48' }
  const count = detalhe.count !== undefined && detalhe.count !== null && Number.isFinite(Number(detalhe.count)) ? Number(detalhe.count) : null
  const caixas = Number.isFinite(caixasDoProduto) ? caixasDoProduto : null
  if (count === null && caixas === null) return { livre: false, motivo: 'sem count e sem contagem de caixas' }
  const usadas = Math.max(count ?? 0, caixas ?? 0)
  const origem = `max(count ${count ?? '-'}, caixas poc48 ${caixas ?? '-'}) = ${usadas}`
  if (usadas < amount) return { livre: true, motivo: `${origem} < amount ${amount}` }
  return { livre: false, motivo: `${origem} >= amount ${amount}` }
}

export function exigirLicencaLivre(detalhe, productId, opcoes) {
  const resultado = licencaLivre(detalhe, opcoes)
  if (!resultado.livre) throw new ErroDeTrava(`sem licença livre do produto ${productId} (${resultado.motivo})`)
  return resultado
}

// Modo domínio existente: `count` do Premium 50GB na revenda é obrigatório (sem
// ele não há como conferir depois que subiu 1) e `max(count, caixas do modo no
// manifesto) < amount`.
export function exigirLicencaPremium(detalhe, caixasDoModo) {
  const count = detalhe?.count
  if (count === undefined || count === null || !Number.isFinite(Number(count))) {
    throw new ErroDeTrava(`${PRODUTO_DOMINIO_EXISTENTE} sem count na revenda; nada é criado`)
  }
  return exigirLicencaLivre(detalhe, PRODUTO_DOMINIO_EXISTENTE, { caixasDoProduto: caixasDoModo })
}

// CA8(d): segredo nunca entra por argumento de linha de comando (fica no histórico do shell).
const ARGUMENTOS_PROIBIDOS = /^--?(senha|chave|token|password|passwd|jti|jwt|key|private-key|secret|segredo)(=|$)/i

export function recusarSegredoEmArgumento(argumentos) {
  const proibido = argumentos.find((argumento) => ARGUMENTOS_PROIBIDOS.test(argumento))
  if (proibido) throw new ErroDeTrava(`segredo não entra por argumento (${proibido.split('=')[0]}); use o arquivo de credenciais`)
}

// Compra controlada (plano, "Compra só por purchase-license"): allowlist fechada
// com os dois produtos abaixo, ids lidos do estoque da revenda no `dry-run`.
export const PRODUTOS_DA_ALLOWLIST = { '5gb': 'SkyMail 5GB', '25gb': 'SkyMail 25GB' }
// Contratos que a Skymail acrescenta sozinha ao `poc48` no POST /domain (execução
// de 2026-10-13). Esperados no `create-domain`; o script nunca os cancela.
export const PRODUTOS_DO_DOMINIO = { dominio: 'Domínio', quarentena: 'E-mail Quarentena' }
// As duas compras e a recompra das duas, um mês cada, sem pró-rata (resposta do
// suporte): 3 + 5 + 3 + 5. Vale para o período aberto do `poc48` com a compra somada.
export const TETO_REAIS = 16

function unicoNoEstoque(produtos, nome) {
  const achados = (produtos ?? []).filter((produto) => produto.name === nome)
  return achados.length === 1 ? achados[0] : null
}

// Nome exato e único no estoque; preço unitário = total (R$) / amount (quantidade).
export function allowlistDoEstoque(produtos) {
  const allowlist = {}
  for (const [chave, nome] of Object.entries(PRODUTOS_DA_ALLOWLIST)) {
    const achado = unicoNoEstoque(produtos, nome)
    if (!achado) continue
    const amount = Number(achado.amount)
    const total = Number(achado.total)
    allowlist[chave] = {
      productId: achado.productId,
      nome,
      precoUnitario: amount > 0 && Number.isFinite(total) ? total / amount : null
    }
  }
  return allowlist
}

// Modo domínio existente: o Premium 50GB em GET /domain/citflow.com.br/mail-products,
// pelo nome exato e único (espaços ignorados: a spec mostra "SkyMail 25 GB").
export function produtoPremiumDosMailProducts(produtos) {
  const nome = (texto) => String(texto ?? '').replace(/\s+/g, '')
  const achados = (Array.isArray(produtos) ? produtos : []).filter((produto) => nome(produto?.name) === nome(PRODUTO_DOMINIO_EXISTENTE))
  return achados.length === 1 && achados[0].productId !== undefined && achados[0].productId !== null ? String(achados[0].productId) : null
}

// Modo domínio existente: uma caixa só é tocada (cleanup, delete-mailbox,
// reconciliação, troca de senha, status da conta) se o script a criou: endereço
// conferido livre (404 ativa e deletada) antes do POST e POST 2xx, ou `pending`
// depois daquela conferência.
export function caixaNossa(caixa) {
  if (caixa?.livreConferido !== true || !PADRAO_CAIXA_EXISTENTE.test(caixa.endereco ?? '')) return false
  const status = caixa.criacao?.status
  return (Number.isInteger(status) && status >= 200 && status < 300) || caixa.estado === 'pending'
}

// Modo domínio existente: o Premium 50GB pelo nome exato e único no estoque da revenda.
export function produtoPremiumDoEstoque(produtos) {
  const achado = unicoNoEstoque(produtos, PRODUTO_DOMINIO_EXISTENTE)
  return achado ? { productId: achado.productId, nome: PRODUTO_DOMINIO_EXISTENTE } : null
}

// Estados de caixa que permitem arquivar o registro de um domínio anterior.
const CAIXA_ENCERRADA = ['purged', 'absent']

// Registro do modo domínio existente para o domínio atual. Se o manifesto ainda
// tem o registro de outro domínio (citmail.com.br, antes de 2026-12-09), ele vai
// inteiro para `dominioExistente.anteriores` e começa um registro limpo (nova
// linha de base de licença); com caixa daquele domínio não purgada/ausente, recusa.
export function registroDominioExistente(manifesto, instante = () => new Date().toISOString()) {
  const atual = manifesto.dominioExistente
  if (!atual) {
    manifesto.dominioExistente = { nome: DOMINIO_EXISTENTE, caixas: [] }
    return manifesto.dominioExistente
  }
  if (atual.nome === DOMINIO_EXISTENTE) {
    atual.caixas ??= []
    return atual
  }
  const vivas = (atual.caixas ?? []).filter((caixa) => !CAIXA_ENCERRADA.includes(caixa.estado))
  if (vivas.length > 0) {
    throw new ErroDeTrava(
      `registro de ${atual.nome ?? '(sem nome)'} com caixa não purgada (${vivas.map((caixa) => `${caixa.endereco} ${caixa.estado}`).join(', ')}): ` +
        `nada foi arquivado nem feito em ${DOMINIO_EXISTENTE}; conferir com o responsável`
    )
  }
  const anterior = { ...atual }
  delete anterior.anteriores
  manifesto.dominioExistente = {
    nome: DOMINIO_EXISTENTE,
    caixas: [],
    anteriores: [...(atual.anteriores ?? []), { ...anterior, arquivadoEm: instante() }]
  }
  return manifesto.dominioExistente
}

// Nome de entrada DNS da zona: o domínio exato ou um subdomínio dele.
export function nomeNoDominioExistente(nome) {
  const texto = String(nome ?? '').toLowerCase().replace(/\.$/, '')
  return texto === DOMINIO_EXISTENTE || texto.endsWith(`.${DOMINIO_EXISTENTE}`)
}

// Precondição do `dns-setup` (o teste só é reversível partindo do zero): na linha
// de base, nenhum MX, nenhum TXT `v=spf1` e nenhum nome em `_domainkey`.
export function motivosDeBloqueioDns(entradas) {
  const motivos = []
  for (const entrada of entradas) {
    const tipo = String(entrada.type ?? '').toUpperCase()
    const valor = String(entrada.value ?? '').replace(/^["'\s]+/, '').toLowerCase()
    if (tipo === 'MX') motivos.push(`MX ${entrada.name} já existe`)
    if (tipo === 'TXT' && valor.startsWith('v=spf1')) motivos.push(`TXT SPF em ${entrada.name} já existe`)
    if (/(^|\.)_domainkey(\.|$)/i.test(String(entrada.name ?? ''))) motivos.push(`${tipo} ${entrada.name} (DKIM) já existe`)
  }
  return motivos
}

export function produtosDoDominioDoEstoque(produtos) {
  const encontrados = {}
  for (const [chave, nome] of Object.entries(PRODUTOS_DO_DOMINIO)) {
    const achado = unicoNoEstoque(produtos, nome)
    if (achado) encontrados[chave] = { productId: achado.productId, nome }
  }
  return encontrados
}

function ultimoEstoque(manifesto) {
  return (manifesto?.fotografias ?? []).findLast((item) => Array.isArray(item.licencasRevenda))?.licencasRevenda
}

export function allowlistDeCompra(manifesto) {
  if (manifesto?.produtosPermitidos) return manifesto.produtosPermitidos
  return allowlistDoEstoque(ultimoEstoque(manifesto))
}

// Ids (texto) dos produtos que acompanham o domínio, do manifesto ou do último estoque gravado.
export function idsDoDominio(manifesto) {
  const produtos = manifesto?.produtosDoDominio ?? produtosDoDominioDoEstoque(ultimoEstoque(manifesto))
  return new Set(Object.values(produtos).map((produto) => String(produto.productId)))
}

// Marca gravada pelo responsável: o nome do produto ou uma lista deles.
export function marcaLibera(valor, chave) {
  return Array.isArray(valor) ? valor.includes(chave) : valor === chave
}

// Consome a marca para o produto (só ele, se for lista).
export function consumirMarca(manifesto, marca, chave) {
  const valor = manifesto[marca]
  if (!marcaLibera(valor, chave)) return
  const resto = Array.isArray(valor) ? valor.filter((item) => item !== chave) : []
  if (resto.length > 0) manifesto[marca] = resto
  else delete manifesto[marca]
}

// Pré-condições da compra, todas no manifesto: produto da allowlist, `poc48`
// criado e conferido, marca da resposta do suporte (gravada pelo responsável),
// nenhuma compra anterior do produto (salvo recompra liberada), ordem 5gb → 25gb,
// sem anomalia na primeira. A recompra também exige o contrato ausente no
// `poc48`, conferido por GET em `purchase-license`.
export function exigirCompraPermitida(manifesto, chave) {
  if (!Object.hasOwn(PRODUTOS_DA_ALLOWLIST, chave)) throw new ErroDeTrava(`produto fora da allowlist de compra: ${chave} (use 5gb ou 25gb)`)
  exigirIdPoc(manifesto)
  if (manifesto.poc48.conferido !== true) throw new ErroDeTrava('poc48 sem a conferência do create-client')
  if (manifesto.respostaSuporteContratacao !== true) {
    throw new ErroDeTrava('sem a marca da resposta do suporte sobre contratação mínima e ciclo (respostaSuporteContratacao: true, gravada pelo responsável)')
  }
  const produto = allowlistDeCompra(manifesto)[chave]
  if (!produto) throw new ErroDeTrava(`id do produto ${chave} ausente no manifesto; rode o dry-run`)
  if (manifesto.comprasBloqueadas) throw new ErroDeTrava(`compras bloqueadas: ${manifesto.comprasBloqueadas}`)
  const estado = manifesto.compras?.[chave]?.estado
  if (estado === 'pending') throw new ErroDeTrava(`compra de ${chave} já registrada (pending); nunca compra duas vezes`)
  if (estado === 'done' && !marcaLibera(manifesto.recompraLiberadaPeloResponsavel, chave)) {
    throw new ErroDeTrava(`compra de ${chave} já registrada (done); nunca compra duas vezes sem recompraLiberadaPeloResponsavel: "${chave}" gravada pelo responsável`)
  }
  // absent/refused: a Skymail respondeu e nada foi contratado → marca de liberação.
  // absent-sem-resposta: o POST ficou sem resposta → só depois de conferir no painel.
  if ((estado === 'absent' || estado === 'refused') && manifesto.compraLiberadaPeloResponsavel !== chave) {
    throw new ErroDeTrava(`compra de ${chave} ficou ${estado}; nova tentativa só com compraLiberadaPeloResponsavel: "${chave}" gravada pelo responsável`)
  }
  if (estado === 'absent-sem-resposta' && manifesto.compraConferidaNoPainel !== chave) {
    throw new ErroDeTrava(`compra de ${chave} ficou sem resposta; confira no painel e grave compraConferidaNoPainel: "${chave}" antes de nova tentativa`)
  }
  if (chave === '25gb' && manifesto.compras?.['5gb']?.estado !== 'done') throw new ErroDeTrava('compre 5gb antes (ordem: 5gb, depois 25gb)')
  return produto
}

// Teto antes de cada compra: período aberto do `poc48` legível e, somado ao preço
// unitário do produto a comprar, até TETO_REAIS.
export function exigirTeto(periodo, produto) {
  if (periodo?.total === null || periodo?.total === undefined) throw new ErroDeTrava('open-period-statement do poc48 ilegível; a compra não é feita')
  const preco = produto?.precoUnitario
  if (!Number.isFinite(preco)) throw new ErroDeTrava(`preço unitário de ${produto?.nome ?? 'produto'} desconhecido; rode o dry-run; a compra não é feita`)
  if (periodo.total + preco > TETO_REAIS + 0.005) {
    throw new ErroDeTrava(`período aberto R$ ${periodo.total} + R$ ${preco} (${produto.nome}) acima do teto R$ ${TETO_REAIS}; a compra não é feita`)
  }
}
