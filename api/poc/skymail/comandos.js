import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { BASE_PADRAO, criarCliente } from './cliente.js'
import { gerarToken } from './jwt.js'
import {
  bloquearPoc,
  coincideNomeETipo,
  compararComLinhaDeBase,
  confirmarPoc,
  confirmarPocComStatus,
  dadosDe,
  descreverEntradaDns,
  divergenciasDaLinhaDeBase,
  dkimTalvezConfigurado,
  esperadaNoPasso,
  fotografar,
  lerContratos,
  lerDetalheProduto,
  lerEntradasDns,
  lerLicencaPremium,
  lerPeriodo,
  limpar,
  limparDominioExistente,
  mensagemDe,
  OCUPAM_LICENCA,
  sucesso,
  variacoes
} from './limpeza.js'
import { formasDoDocumento, redigir, registrarMarcador, registrarSegredo, VARIAVEIS_SECRETAS, VARIAVEIS_SECRETAS_OPCIONAIS } from './redacao.js'
import {
  allowlistDeCompra,
  allowlistDoEstoque,
  caixaNossa,
  conferirDono,
  confirmarDono,
  confirmarDonoExistente,
  consumirMarca,
  DOMINIO_EXISTENTE,
  DOMINIO_TESTE,
  ErroDeTrava,
  exigirCaixaExistente,
  exigirCaixaTeste,
  exigirCompraPermitida,
  exigirDominioValido,
  exigirIdCliente,
  exigirIdPoc,
  exigirLicencaLivre,
  exigirLicencaPremium,
  exigirTeto,
  idsDoDominio,
  LIMITE_CAIXAS_DOMINIO_EXISTENTE,
  motivosDeBloqueioDns,
  PADRAO_CAIXA_EXISTENTE,
  PRODUTO_DOMINIO_EXISTENTE,
  produtoPremiumDosMailProducts,
  PRODUTOS_DA_ALLOWLIST,
  PRODUTOS_DO_DOMINIO,
  produtosDoDominioDoEstoque,
  recusarSegredoEmArgumento,
  registroDominioExistente,
  SELETOR_DKIM,
  verificarRequisicao
} from './travas.js'

// Subcomandos da PoC Skymail (CIT-48). Cada um lê o manifesto, faz um passo,
// grava o resultado e sai; nenhum espera humano. Os de escrita exigem
// `--confirm=<AAAA-MM-DD de hoje>`; `cleanup`, `password`, `dry-run`, `status`,
// `inspect-domain`, `check-secrets`, `existing-domain status`,
// `existing-domain cleanup`, `existing-domain dns-baseline` e
// `existing-domain dns-check` não.

// Modo domínio existente (citflow.com.br desde 2026-12-09; antes citmail.com.br,
// decisão de 2026-11-18): `existing-domain <ação>`.
export const SUBCOMANDOS_DOMINIO_EXISTENTE = [
  'existing-domain create-mailbox',
  'existing-domain change-password',
  'existing-domain suspend',
  'existing-domain reactivate',
  'existing-domain delete-mailbox',
  'existing-domain status',
  'existing-domain cleanup',
  'existing-domain dns-baseline',
  'existing-domain dns-setup',
  'existing-domain dns-check',
  'existing-domain addons'
]
export const ESCRITAS = [
  'create-client',
  'purchase-license',
  'create-domain',
  'verify-ownership',
  'create-mailbox',
  'change-password',
  'suspend',
  'reactivate',
  'change-quota',
  'feature',
  'delete-mailbox',
  'block-client',
  'unblock-client',
  ...SUBCOMANDOS_DOMINIO_EXISTENTE.filter((nome) => !/ (status|cleanup|dns-baseline|dns-check)$/.test(nome))
]
export const SUBCOMANDOS = [
  'dry-run',
  'status',
  'inspect-domain',
  'check-secrets',
  'cleanup',
  'password',
  'existing-domain',
  ...ESCRITAS.filter((nome) => !nome.startsWith('existing-domain '))
]
export const NOME_POC = 'poc48'
const BASE_SEM_V1 = BASE_PADRAO.replace(/\/v1$/, '')
const LIMITE_CAIXAS_VIVAS = 2
const VIVAS = ['active', 'suspended']
const FEATURES = { talk: 'skybox.enabletalk', deck: 'skybox.enabledeck' }
// Subcomandos que só leem: o manifesto fica como estava (só o log é gravado).
const SO_LEITURA = ['status', 'inspect-domain', 'existing-domain status', 'existing-domain dns-check']

export function pastaEstado(ambiente = process.env) {
  return ambiente.CITMAIL_POC_ESTADO ?? join(homedir(), '.local', 'state', 'citmail', 'poc48')
}

// O estado (ids reais, senhas) nunca fica dentro do repositório. Resolve
// symlinks pelo ancestral existente mais próximo e pergunta ao git a partir dele
// (`git -C`), então vale também com o cwd fora do repositório.
export function exigirPastaForaDoRepositorio(pasta, executarGit) {
  let existente = resolve(pasta)
  while (!existsSync(existente) && dirname(existente) !== existente) existente = dirname(existente)
  const real = existsSync(existente) ? realpathSync(existente) : existente
  const alvo = join(real, relative(existente, resolve(pasta)))
  let raiz
  try {
    raiz = realpathSync(executarGit(['-C', real, 'rev-parse', '--show-toplevel']).trim())
  } catch {
    return
  }
  if (alvo === raiz || alvo.startsWith(`${raiz}${sep}`)) throw new ErroDeTrava('CITMAIL_POC_ESTADO dentro do repositório: use uma pasta fora dele')
}

// O lock só vale se o pid dele for de fato um processo da PoC (`poc.js` na linha
// de comando). Processo sumido ou sem permissão de leitura (EPERM) = lock velho.
export function processoDaPoc(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').some((argumento) => basename(argumento) === 'poc.js')
  } catch {
    return false
  }
}

// Uma execução por vez: `manifesto.lock` com o pid, criado com 'wx'. Lock velho é
// renomeado para um nome único (sem janela entre apagar e recriar) e a criação
// é tentada de novo.
export function travarExecucao(pasta, { ehDaPoc = processoDaPoc } = {}) {
  const arquivo = join(pasta, 'manifesto.lock')
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    let descritor
    try {
      descritor = openSync(arquivo, 'wx', 0o600)
    } catch (erro) {
      if (erro.code !== 'EEXIST') throw erro
      let pid
      try {
        pid = Number(readFileSync(arquivo, 'utf8').trim())
      } catch (leitura) {
        if (leitura.code === 'ENOENT') continue
        throw leitura
      }
      if (Number.isInteger(pid) && pid > 0 && ehDaPoc(pid)) {
        throw new ErroDeTrava(`outra execução da PoC em andamento (pid ${pid}, lock ${arquivo}); se esse processo não for da PoC, remova o lock: rm ${arquivo}`)
      }
      try {
        renameSync(arquivo, `${arquivo}.velho-${process.pid}-${randomBytes(4).toString('hex')}`)
      } catch (renomear) {
        if (renomear.code !== 'ENOENT') throw renomear
      }
      continue
    }
    writeSync(descritor, `${process.pid}\n`)
    closeSync(descritor)
    return () => rmSync(arquivo, { force: true })
  }
  throw new ErroDeTrava(`não foi possível obter o lock ${arquivo}`)
}

// Pasta 700 e arquivos 600, com modo explícito também quando já existiam.
export function prepararPasta(pasta) {
  mkdirSync(pasta, { recursive: true, mode: 0o700 })
  chmodSync(pasta, 0o700)
  return pasta
}

export function gravarPrivado(arquivo, conteudo) {
  writeFileSync(arquivo, conteudo, { mode: 0o600 })
  chmodSync(arquivo, 0o600)
}

export function lerManifesto(pasta) {
  const arquivo = join(pasta, 'manifesto.json')
  return existsSync(arquivo) ? JSON.parse(readFileSync(arquivo, 'utf8')) : {}
}

// Gravação atômica: escreve em .tmp e renomeia; a versão anterior fica em .bak.
export function gravarManifesto(pasta, manifesto) {
  const arquivo = join(pasta, 'manifesto.json')
  const temporario = `${arquivo}.tmp`
  gravarPrivado(temporario, `${JSON.stringify(manifesto, null, 2)}\n`)
  if (existsSync(arquivo)) {
    copyFileSync(arquivo, `${arquivo}.bak`)
    chmodSync(`${arquivo}.bak`, 0o600)
  }
  renameSync(temporario, arquivo)
}

function exigirBase(manifesto) {
  const base = manifesto.base ?? BASE_PADRAO
  if (base !== BASE_PADRAO && base !== BASE_SEM_V1) throw new ErroDeTrava('base do manifesto fora das duas da Skymail')
  return base
}

// Data local de hoje (AAAA-MM-DD), a que `--confirm` precisa repetir.
export function hojeLocal(ms) {
  const data = new Date(ms)
  const dois = (valor) => String(valor).padStart(2, '0')
  return `${data.getFullYear()}-${dois(data.getMonth() + 1)}-${dois(data.getDate())}`
}

// Senha de caixa: 18 bytes aleatórios mais um caractere de cada tipo (a Skymail
// pede 3 tipos diferentes). Registrada na redação antes de qualquer envio.
export function gerarSenha() {
  const senha = `${randomBytes(18).toString('base64url')}Kq7#`
  registrarSegredo(senha)
  return senha
}

function escaparRegex(texto) {
  return texto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Log de execução: uma linha por chamada, já redigida, com ids reais trocados
// por marcadores (só o valor inteiro, não pedaço de outro número). Os ids de
// produto são números pequenos: o marcador só entra no caminho (`/product/<id>`),
// no campo `productId` e na coluna productId das tabelas de contratos (início da
// linha, antes de ` | `), nunca num `amount` ou `count` de mesmo valor.
// Duas sessões no mesmo instante (o `cleanup` abre outra) escrevem no mesmo arquivo.
function abrirLog(pasta, agora) {
  const arquivo = join(pasta, `execucao-${new Date(agora()).toISOString().replace(/[:.]/g, '-')}.log`)
  if (!existsSync(arquivo)) gravarPrivado(arquivo, '')
  const marcadores = new Map()
  const deProduto = new Map()
  const marcar = (texto) => {
    let saida = texto
    for (const [valor, marcador] of marcadores) {
      saida = saida.replace(new RegExp(`(?<![A-Za-z0-9])${escaparRegex(valor)}(?![A-Za-z0-9])`, 'g'), marcador)
    }
    for (const [valor, marcador] of deProduto) {
      const id = `${escaparRegex(valor)}(?![A-Za-z0-9])`
      saida = saida
        .replace(new RegExp(`(/product/)${id}`, 'g'), `$1${marcador}`)
        .replace(new RegExp(`(\\bproductId\\\\?["']?\\s*[:=]\\s*\\\\?["']?)${id}`, 'g'), `$1${marcador}`)
        .replace(new RegExp(`^(\\s*)${escaparRegex(valor)}(?= \\| )`, 'gm'), `$1${marcador}`)
    }
    return saida
  }
  const definir = (mapa, valor, nome) => {
    if (valor !== undefined && valor !== null && String(valor) !== '') mapa.set(String(valor), nome)
  }
  return {
    arquivo,
    marcar,
    // Ids de cliente também saem mascarados em stdout/stderr (mensagens de erro).
    marcador: (valor, nome) => {
      definir(marcadores, valor, nome)
      registrarMarcador(valor, nome)
    },
    marcadorDeProduto: (valor, nome) => definir(deProduto, valor, nome),
    escrever(linha) {
      appendFileSync(arquivo, `${redigir(marcar(linha))}\n`)
    }
  }
}

function lerOpcoes(argumentos) {
  const opcoes = {}
  const posicionais = []
  for (const argumento of argumentos) {
    const casamento = /^--([a-z-]+)=(.*)$/.exec(argumento)
    if (casamento) opcoes[casamento[1]] = casamento[2]
    else posicionais.push(argumento)
  }
  return { opcoes, posicionais }
}

function contextoDasTravas(manifesto) {
  const dns = manifesto.dominioExistente?.nome === DOMINIO_EXISTENTE ? manifesto.dominioExistente.dns : null
  return {
    dnsCriadas: (dns?.criadas ?? []).filter((entrada) => !entrada.removida && !entrada.suspeita).map((entrada) => String(entrada.id)),
    dnsLinhaDeBase: (dns?.linhaDeBase ?? []).map((entrada) => String(entrada.id)),
    idPoc: manifesto.poc48?.clientId,
    idRevenda: manifesto.revenda?.clientId,
    idNovo: manifesto.criacaoCliente?.clientIdDevolvido,
    allowlist: Object.values(allowlistDeCompra(manifesto)).map((produto) => produto.productId),
    idPremium: manifesto.produtoDominioExistente?.productId,
    accounttypePremium: manifesto.produtoDominioExistente?.accounttype
  }
}

// Caixas do modo domínio existente (separadas das do poc48 em `manifesto.caixas`).
function caixasDoDominioExistente(manifesto) {
  return manifesto.dominioExistente?.caixas ?? []
}

// Inclui as caixas dos registros arquivados (senhas seguem na redação e no check-secrets).
function todasAsCaixas(manifesto) {
  const anteriores = (manifesto.dominioExistente?.anteriores ?? []).flatMap((registro) => registro.caixas ?? [])
  return [...(manifesto.caixas ?? []), ...caixasDoDominioExistente(manifesto), ...anteriores]
}

// Sessão de um subcomando: manifesto, log com marcadores, cliente com a lista
// branca do subcomando e `salvar` (grava o manifesto com os `jti` emitidos).
// O `cleanup` chamado por uma escrita abre outra sessão sobre o mesmo manifesto.
function abrirSessao(subcomando, dependencias, manifesto = lerManifesto(dependencias.pasta)) {
  const { pasta, ambiente, fetch, agora, dormir, escreverSaida } = dependencias
  // Valores conferidos pelo próprio subcomando (o domínio e o dono do `inspect-domain`).
  const travasExtras = {}
  for (const caixa of todasAsCaixas(manifesto)) {
    for (const senha of [caixa.senha, caixa.senhaPendente, ...(caixa.senhasAnteriores ?? [])]) registrarSegredo(senha)
  }
  const log = abrirLog(pasta, agora)
  log.marcador(manifesto.revenda?.clientId, '<clientId-revenda>')
  log.marcador(manifesto.poc48?.clientId, '<clientId-poc>')
  for (const [chave, produto] of Object.entries(allowlistDeCompra(manifesto))) log.marcadorDeProduto(produto.productId, `<productId-${chave}>`)
  log.marcadorDeProduto(manifesto.produtoDominioExistente?.productId, '<productId-premium50>')

  const cliente = criarCliente({
    base: exigirBase(manifesto),
    usuario: ambiente.CITMAIL_ADMIN_USERNAME,
    senha: ambiente.CITMAIL_ADMIN_PASSWORD,
    chavePrivada: ambiente.CITMAIL_PRIVATE_KEY,
    fetch,
    agora,
    dormir,
    autorizar: (metodo, caminho, corpo) =>
      verificarRequisicao(subcomando, metodo, caminho, corpo, { ...contextoDasTravas(manifesto), ...travasExtras }),
    registrar: ({ metodo, caminho, status, ms, resumo }) => log.escrever(`${metodo} ${caminho} ${status} ${ms}ms ${resumo}`)
  })
  return {
    subcomando,
    manifesto,
    cliente,
    log,
    travasExtras,
    pasta,
    agora,
    instante: () => new Date(agora()).toISOString(),
    dizer: (texto) => escreverSaida(`${log.marcar(texto)}\n`),
    salvar() {
      manifesto.jtisEmitidos = [...new Set([...(manifesto.jtisEmitidos ?? []), ...cliente.jtisEmitidos])]
      gravarManifesto(pasta, manifesto)
    },
    async limparAgora() {
      this.salvar()
      return limpar(abrirSessao('cleanup', dependencias, manifesto))
    },
    // Outra sessão (outra lista branca) sobre o mesmo manifesto.
    abrirOutra(nome) {
      this.salvar()
      return abrirSessao(nome, dependencias, manifesto)
    }
  }
}

function produtosDe(resposta) {
  if (resposta.status !== 200 || !Array.isArray(resposta.corpo?.data)) return null
  return resposta.corpo.data.map(({ productId, name, amount, total }) => ({ productId, name, amount, total }))
}

function leitura(resposta) {
  return { status: resposta.status, corpo: resposta.status === 200 ? resposta.corpo : null }
}

// `dry-run`: login (descobre se a base responde com ou sem /v1), estoque de licenças
// da revenda (e a allowlist de compra: ids do SkyMail 5GB e 25GB), licenças do
// `poc48` (só se o id já estiver no manifesto), features, leituras do domínio de
// teste (só se o manifesto registra o domínio) e extratos auxiliares. Grava a
// fotografia no manifesto. Nunca chama GET /client.
export async function dryRun({ opcoes, ambiente, pasta, fetch, agora, dormir, escreverSaida }) {
  const manifesto = lerManifesto(pasta)
  // id da revenda: --revenda, ou ID_CLIENTE (no arquivo de credenciais ou no ambiente), ou o manifesto
  const revenda = opcoes.revenda ?? ambiente.ID_CLIENTE ?? manifesto.revenda?.clientId
  if (!revenda || !/^[A-Za-z0-9-]+$/.test(String(revenda))) {
    throw new ErroDeTrava('informe o id do cliente da revenda (a própria CIT) com --revenda=<id> ou ID_CLIENTE; ele fica no manifesto')
  }
  const idPoc = manifesto.poc48?.clientId
  const log = abrirLog(pasta, agora)
  log.marcador(revenda, '<clientId-revenda>')
  log.marcador(idPoc, '<clientId-poc>')

  const montar = (base) =>
    criarCliente({
      base,
      usuario: ambiente.CITMAIL_ADMIN_USERNAME,
      senha: ambiente.CITMAIL_ADMIN_PASSWORD,
      chavePrivada: ambiente.CITMAIL_PRIVATE_KEY,
      fetch,
      agora,
      dormir,
      autorizar: (metodo, caminho, corpo) => verificarRequisicao('dry-run', metodo, caminho, corpo, { idRevenda: revenda, idPoc }),
      registrar: ({ metodo, caminho, status, ms, resumo }) => log.escrever(`${metodo} ${caminho} ${status} ${ms}ms ${resumo}`)
    })

  let base = exigirBase(manifesto)
  let cliente = montar(base)
  try {
    await cliente.login()
  } catch (erro) {
    // 404 sem corpo JSON na base com /v1 = rota inexistente: tenta a base do `servers` da spec.
    if (manifesto.base || !erro.rotaInexistente) throw erro
    base = BASE_SEM_V1
    cliente = montar(base)
    await cliente.login()
  }

  const ler = (caminho) => cliente.requisitar('GET', caminho)
  const fotografia = { em: new Date(agora()).toISOString(), base }

  fotografia.licencasRevenda = produtosDe(await ler(`/client/${revenda}/product`))
  fotografia.featuresRevenda = leitura(await ler(`/client/${revenda}/app-feature`))
  if (idPoc) fotografia.licencasPoc = produtosDe(await ler(`/client/${idPoc}/product`))
  if (manifesto.dominio?.nome === DOMINIO_TESTE) {
    fotografia.dominio = leitura(await ler(`/domain/${DOMINIO_TESTE}`))
    fotografia.produtosDoDominio = leitura(await ler(`/domain/${DOMINIO_TESTE}/mail-products`))
    fotografia.featuresDoDominio = leitura(await ler(`/domain/${DOMINIO_TESTE}/app-feature`))
  }
  fotografia.extratos = {
    cobrancasCloud: leitura(await ler(`/cloud/billing?client=${encodeURIComponent(revenda)}`)),
    periodoAberto: leitura(await ler(`/cloud/usage/client/${revenda}/open-period-statement`))
  }

  manifesto.base = base
  manifesto.revenda = { clientId: String(revenda) }
  manifesto.jtisEmitidos = [...(manifesto.jtisEmitidos ?? []), ...cliente.jtisEmitidos]
  manifesto.fotografias = [...(manifesto.fotografias ?? []), fotografia]
  if (fotografia.licencasRevenda) {
    manifesto.produtosPermitidos = allowlistDoEstoque(fotografia.licencasRevenda)
    manifesto.produtosDoDominio = produtosDoDominioDoEstoque(fotografia.licencasRevenda)
  }
  gravarManifesto(pasta, manifesto)

  const permitidos = new Map(Object.entries(manifesto.produtosPermitidos ?? {}).map(([chave, produto]) => [String(produto.productId), chave]))
  const linhas = [`base: ${base === BASE_PADRAO ? 'com /v1' : 'sem /v1'}`]
  linhas.push('licenças da revenda (productId | nome | amount | total | allowlist de compra):')
  for (const produto of fotografia.licencasRevenda ?? []) {
    linhas.push(`  ${produto.productId} | ${produto.name} | ${produto.amount} | ${produto.total} | ${permitidos.get(String(produto.productId)) ?? 'não'}`)
  }
  if (!fotografia.licencasRevenda) linhas.push('  (leitura falhou; ver log)')
  for (const [chave, nome] of Object.entries(PRODUTOS_DA_ALLOWLIST)) {
    if (!manifesto.produtosPermitidos?.[chave]) linhas.push(`allowlist: "${nome}" não achado (ou repetido) no estoque; purchase-license ${chave} fica recusado`)
  }
  for (const [chave, nome] of Object.entries(PRODUTOS_DO_DOMINIO)) {
    const produto = manifesto.produtosDoDominio?.[chave]
    linhas.push(produto ? `acompanha o domínio: ${produto.productId} | ${nome}` : `acompanha o domínio: "${nome}" não achado (ou repetido) no estoque`)
  }
  linhas.push(`features da revenda: HTTP ${fotografia.featuresRevenda.status}`)
  linhas.push(`extratos: billing HTTP ${fotografia.extratos.cobrancasCloud.status}, período aberto HTTP ${fotografia.extratos.periodoAberto.status}`)
  linhas.push(`manifesto e log em ${pasta}`)
  escreverSaida(`${log.marcar(linhas.join('\n'))}\n`)
  return 0
}

// Antes e depois da escrita, relê contratos e período aberto do `poc48`; variação
// não prevista → registra, chama o `cleanup` e sai com 3. No `create-domain`, a
// variação nos produtos que acompanham o domínio é esperada: vai para
// `contratosDoDominio` e não dispara o cleanup.
async function vigiada(sessao, escrita) {
  const { manifesto, cliente, agora } = sessao
  const idPoc = exigirIdPoc(manifesto)
  const antes = await fotografar(cliente, idPoc, agora)
  const codigo = await escrita()
  const depois = await fotografar(cliente, idPoc, agora)
  const esperados = sessao.subcomando === 'create-domain' ? idsDoDominio(manifesto) : new Set()
  const { licencas, esperadas, periodo } = variacoes(antes, depois, { esperados })
  manifesto.escritas = [...(manifesto.escritas ?? []), { subcomando: sessao.subcomando, antes, depois, licencas, esperadas, periodo }]
  for (const { productId, variacao } of esperadas) {
    const contrato = depois.contratos.find((item) => String(item.productId) === productId)
    manifesto.contratosDoDominio = [...(manifesto.contratosDoDominio ?? []), { productId, nome: contrato?.name, amount: contrato?.amount, variacao, em: depois.em }]
  }
  if (esperadas.length > 0) sessao.dizer(`contratos que acompanham o domínio (esperados, não cancelados pelo script): ${esperadas.map((item) => item.variacao).join('; ')}`)
  sessao.salvar()
  if (licencas.length > 0) {
    sessao.dizer(`variação não prevista nas licenças do poc48: ${licencas.join('; ')}; chamando cleanup`)
    await sessao.limparAgora()
    return 3
  }
  if (periodo.length > 0) {
    // Comportamento real do período aberto ainda não observado: avisa e para, sem cancelar nada.
    sessao.dizer(`variação no período aberto do poc48: ${periodo.join('; ')}; gravada no manifesto; avise o responsável (nada foi cancelado)`)
    return 3
  }
  return codigo
}

function exigirConferido(manifesto) {
  exigirIdPoc(manifesto)
  if (manifesto.poc48.conferido !== true) throw new ErroDeTrava('poc48 sem a conferência do create-client')
}

function produtoDaChave(manifesto, chave) {
  if (!Object.hasOwn(PRODUTOS_DA_ALLOWLIST, chave)) throw new ErroDeTrava(`produto desconhecido: ${chave} (use 5gb ou 25gb)`)
  const produto = allowlistDeCompra(manifesto)[chave]
  if (!produto) throw new ErroDeTrava(`id do produto ${chave} ausente no manifesto; rode o dry-run`)
  return produto
}

function caixaDoManifesto(manifesto, endereco) {
  exigirCaixaTeste(endereco)
  const caixa = (manifesto.caixas ?? []).find((item) => item.endereco === endereco)
  if (!caixa) throw new ErroDeTrava(`caixa ${endereco} não registrada no manifesto`)
  return caixa
}

// Caixas que podem ocupar licença do produto (ativas, suspensas, deletadas e
// pendentes), para quando GET /client/{id}/product/{productId} não traz `count`.
function caixasDoProduto(manifesto, chave) {
  return (manifesto.caixas ?? []).filter((caixa) => caixa.produto === chave && [...VIVAS, 'deleted', 'pending'].includes(caixa.estado)).length
}

async function exigirLicenca(sessao, chave) {
  const { manifesto, cliente } = sessao
  const produto = produtoDaChave(manifesto, chave)
  const detalhe = await lerDetalheProduto(cliente, exigirIdPoc(manifesto), produto.productId)
  return exigirLicencaLivre(detalhe, chave, { caixasDoProduto: caixasDoProduto(manifesto, chave) })
}

// `create-client`: POST /client com name=poc48 e o CNPJ só da variável
// CITMAIL_POC_TAX_NUMBER. Só grava o id como do `poc48` se, todos juntos: id ≠
// revenda, GET /client/{id} com name=poc48 e status active, e 0 contratos.
// Qualquer recusa ou divergência para aqui, sem cancelar nada.
async function criarClientePoc(sessao, { ambiente }) {
  const { manifesto, cliente } = sessao
  const revenda = manifesto.revenda?.clientId
  if (!revenda) throw new ErroDeTrava('id da revenda ausente no manifesto; rode o dry-run antes')
  if (manifesto.poc48?.clientId) throw new ErroDeTrava('poc48 já criado (id no manifesto); create-client não repete')
  const anterior = manifesto.criacaoCliente?.estado
  if (anterior && anterior !== 'done') {
    throw new ErroDeTrava(`create-client anterior ficou "${anterior}"; conferir no painel com o responsável (nenhum subcomando lista clientes)`)
  }
  const taxNumber = String(ambiente.CITMAIL_POC_TAX_NUMBER ?? '').replace(/\D/g, '')
  if (!/^(\d{11}|\d{14})$/.test(taxNumber)) {
    throw new ErroDeTrava('CITMAIL_POC_TAX_NUMBER ausente ou inválida (11 ou 14 dígitos) no arquivo de credenciais')
  }
  for (const forma of formasDoDocumento(taxNumber)) registrarSegredo(forma)

  const estoque = await cliente.requisitar('GET', `/client/${revenda}/product`)
  if (estoque.status !== 200 || !Array.isArray(dadosDe(estoque))) {
    throw new ErroDeTrava(`não foi possível fotografar o estoque da revenda (HTTP ${estoque.status})`)
  }
  manifesto.estoqueRevendaAntes = {
    em: sessao.instante(),
    produtos: dadosDe(estoque).map(({ productId, name, amount }) => ({ productId, name, amount }))
  }
  manifesto.criacaoCliente = { estado: 'pending', em: sessao.instante() }
  sessao.salvar()

  const resposta = await cliente.requisitar('POST', '/client', { corpo: { name: NOME_POC, taxNumber } })
  const id = dadosDe(resposta)?.clientId ?? dadosDe(resposta)?.client_id
  if (!sucesso(resposta) || id === undefined || id === null || String(id) === '') {
    manifesto.criacaoCliente = { estado: 'refused', em: sessao.instante(), status: resposta.status, mensagem: mensagemDe(resposta) }
    sessao.salvar()
    sessao.dizer(`create-client recusado (HTTP ${resposta.status}) ${mensagemDe(resposta)}; pare e pergunte ao suporte`)
    return 1
  }
  sessao.log.marcador(id, '<clientId-poc>')
  manifesto.criacaoCliente.clientIdDevolvido = String(id)
  sessao.salvar()

  const motivos = []
  if (String(id) === String(revenda)) motivos.push('id devolvido igual ao da revenda')
  else {
    const info = await cliente.requisitar('GET', `/client/${id}`)
    const dados = dadosDe(info) ?? {}
    if (info.status !== 200) motivos.push(`GET /client/{id} HTTP ${info.status}`)
    if (dados.name !== NOME_POC) motivos.push('name diferente de poc48')
    if (String(dados.client_status ?? dados.status ?? '').toLowerCase() !== 'active') motivos.push('status diferente de active')
    const produtos = await cliente.requisitar('GET', `/client/${id}/product`)
    if (produtos.status !== 200 || !Array.isArray(dadosDe(produtos)) || dadosDe(produtos).length !== 0) {
      motivos.push(`produtos não vazios ou ilegíveis (HTTP ${produtos.status})`)
    }
  }
  if (motivos.length > 0) {
    manifesto.criacaoCliente = { estado: 'divergent', em: sessao.instante(), clientIdDevolvido: String(id), motivos }
    sessao.salvar()
    sessao.dizer(`create-client divergente: ${motivos.join('; ')}; nada foi cancelado; pare e pergunte ao suporte`)
    return 1
  }

  const periodo = await lerPeriodo(cliente, String(id))
  manifesto.poc48 = { clientId: String(id), nome: NOME_POC, conferido: true, criadoEm: sessao.instante(), linhaDeBase: { contratos: [], periodo } }
  manifesto.criacaoCliente = { estado: 'done', em: sessao.instante() }
  sessao.salvar()
  sessao.dizer('poc48 criado e conferido (id ≠ revenda, name poc48, status active, 0 contratos)')
  return 0
}

function mesmosContratos(contratos, esperados) {
  const normalizar = (lista) => lista.map((item) => `${item.productId}:${Number(item.amount)}`).sort().join(',')
  return normalizar(contratos) === normalizar(esperados)
}

// Confere o resultado de uma compra só por GET: exatamente 1 contrato novo, do
// produto pedido, com amount 1. amount > 1 → PUT amount=1 (ou cancela) e bloqueia
// a segunda compra; outro contrato novo → para e bloqueia.
async function conferirCompra(sessao, chave) {
  const { manifesto, cliente } = sessao
  const idPoc = exigirIdPoc(manifesto)
  const compra = manifesto.compras[chave]
  const productId = String(compra.productId)
  const depois = { contratos: await lerContratos(cliente, idPoc), periodo: await lerPeriodo(cliente, idPoc) }
  compra.depois = depois
  const antes = new Map((compra.antes?.contratos ?? []).map((item) => [String(item.productId), Number(item.amount)]))
  const doProduto = depois.contratos.find((item) => String(item.productId) === productId && !antes.has(productId))
  const outros = depois.contratos.filter((item) => String(item.productId) !== productId && antes.get(String(item.productId)) !== Number(item.amount))

  if (!doProduto && outros.length === 0) {
    // POST aceito (2xx) e contrato ainda não visível: continua pending (nunca absent).
    if (compra.post?.sucesso) {
      compra.estado = 'pending'
      sessao.salvar()
      sessao.dizer(`compra de ${chave} aceita (HTTP ${compra.post.status}) mas ainda ausente no GET; fica pending: rode de novo mais tarde (só GET)`)
      return 1
    }
    if (!compra.post) {
      // O POST não teve resposta (tempo-limite, queda, redirect): pode ter sido processado.
      compra.estado = 'absent-sem-resposta'
      sessao.salvar()
      sessao.dizer(`compra de ${chave} sem resposta e ausente no GET; confira no painel e grave compraConferidaNoPainel: "${chave}" antes de nova tentativa`)
      return 1
    }
    compra.estado = 'absent'
    sessao.salvar()
    sessao.dizer(`compra de ${chave} ausente em GET /client/{poc48}/product; nova tentativa só com compraLiberadaPeloResponsavel: "${chave}" no manifesto`)
    return 1
  }
  compra.estado = doProduto ? 'done' : 'absent'
  if (outros.length > 0) {
    compra.anomalia = `contrato não previsto: ${outros.map((item) => item.productId).join(', ')}`
    manifesto.comprasBloqueadas = compra.anomalia
    sessao.salvar()
    sessao.dizer(`PARE: ${compra.anomalia}; avise o responsável; a segunda compra está bloqueada`)
    return 1
  }
  if (doProduto.amount === undefined || doProduto.amount === null || !Number.isFinite(Number(doProduto.amount))) {
    compra.anomalia = 'amount ausente na resposta'
    manifesto.comprasBloqueadas = compra.anomalia
    sessao.salvar()
    sessao.dizer(`PARE: ${compra.anomalia}; nada foi ajustado; avise o responsável; a segunda compra está bloqueada`)
    return 1
  }
  if (Number(doProduto.amount) !== 1) {
    compra.anomalia = `amount ${doProduto.amount} em vez de 1`
    manifesto.comprasBloqueadas = compra.anomalia
    let ajuste = await cliente.requisitar('PUT', `/client/${idPoc}/product/${productId}`, { corpo: { amount: '1' } })
    compra.ajuste = { acao: 'PUT amount=1', status: ajuste.status, mensagem: mensagemDe(ajuste) }
    if (!sucesso(ajuste)) {
      ajuste = await cliente.requisitar('DELETE', `/client/${idPoc}/product/${productId}`)
      compra.ajuste = { acao: 'DELETE', status: ajuste.status, mensagem: mensagemDe(ajuste) }
    }
    sessao.salvar()
    sessao.dizer(`PARE: ${compra.anomalia}; ${compra.ajuste.acao} HTTP ${ajuste.status}; avise o responsável; a segunda compra está bloqueada`)
    return 1
  }
  compra.amount = 1
  compra.feitaEm = sessao.instante()
  sessao.salvar()
  sessao.dizer(`compra de ${chave} conferida: 1 contrato novo com amount 1; período aberto R$ ${depois.periodo.total ?? '?'}`)
  return 0
}

// `purchase-license <5gb|25gb>`: única compra possível. Grava `pending` antes do
// POST e nunca o repete: com `pending` no manifesto, só reconcilia por GET.
async function comprarLicenca(sessao, { posicionais }) {
  const { manifesto, cliente } = sessao
  const chave = posicionais[0]
  if (!Object.hasOwn(PRODUTOS_DA_ALLOWLIST, chave)) throw new ErroDeTrava(`produto fora da allowlist de compra: ${chave} (use 5gb ou 25gb)`)
  const idPoc = await confirmarPoc(cliente, manifesto)
  if (manifesto.compras?.[chave]?.estado === 'pending') {
    sessao.dizer(`compra de ${chave} pendente: reconciliando só por GET (o POST não é repetido)`)
    return conferirCompra(sessao, chave)
  }
  const produto = exigirCompraPermitida(manifesto, chave)

  const antes = { contratos: await lerContratos(cliente, idPoc), periodo: await lerPeriodo(cliente, idPoc) }
  if (antes.contratos.some((item) => String(item.productId) === String(produto.productId))) {
    throw new ErroDeTrava(`poc48 já tem contrato do produto ${chave}; nunca compra duas vezes`)
  }
  // Os contratos que acompanham o domínio ficam de fora da comparação.
  const doDominio = idsDoDominio(manifesto)
  const atuais = antes.contratos.filter((item) => !doDominio.has(String(item.productId)))
  const esperados = chave === '25gb' ? [{ productId: allowlistDeCompra(manifesto)['5gb'].productId, amount: 1 }] : []
  if (!mesmosContratos(atuais, esperados)) throw new ErroDeTrava('contratos do poc48 diferentes do esperado antes da compra')
  exigirTeto(antes.periodo, produto)

  // Nova tentativa ou recompra liberada: o registro anterior vai para `anteriores` (histórico).
  const anterior = manifesto.compras?.[chave]
  const anteriores = anterior ? [...(anterior.anteriores ?? []), { ...anterior, anteriores: undefined }] : undefined
  manifesto.compras = { ...manifesto.compras, [chave]: { estado: 'pending', productId: produto.productId, em: sessao.instante(), antes, anteriores } }
  for (const marca of ['compraLiberadaPeloResponsavel', 'compraConferidaNoPainel', 'recompraLiberadaPeloResponsavel']) consumirMarca(manifesto, marca, chave)
  sessao.salvar()
  let resposta
  try {
    resposta = await cliente.requisitar('POST', `/client/${idPoc}/product`, {
      corpo: { product: String(produto.productId), amount: '1' },
      repetir: false
    })
  } catch (erro) {
    manifesto.compras[chave].semResposta = { em: sessao.instante(), erro: erro.name }
    sessao.salvar()
    sessao.dizer(`compra de ${chave} sem resposta (${erro.name}); fica pending: a próxima execução só reconcilia por GET`)
    throw erro
  }
  manifesto.compras[chave].post = { status: resposta.status, sucesso: sucesso(resposta), ms: resposta.ms, mensagem: mensagemDe(resposta) }
  sessao.salvar()
  if (resposta.status < 500 && !sucesso(resposta)) {
    // Recusa explícita da Skymail (4xx ou 200 com success:false): nada a reconciliar.
    manifesto.compras[chave].estado = 'refused'
    sessao.salvar()
    sessao.dizer(`compra de ${chave} recusada (HTTP ${resposta.status}) ${mensagemDe(resposta)}; nova tentativa só com compraLiberadaPeloResponsavel: "${chave}"`)
    return 1
  }
  if (resposta.status >= 500) {
    sessao.dizer(`compra de ${chave} com HTTP ${resposta.status}; fica pending: a próxima execução só reconcilia por GET`)
    return 1
  }
  return conferirCompra(sessao, chave)
}

// `create-domain`: POST /domain com o `clientId` do `poc48`; logo depois, GET
// confirma o dono (divergente → aborta sem limpar). Imprime o TXT de verificação.
async function criarDominio(sessao) {
  const { manifesto, cliente } = sessao
  exigirConferido(manifesto)
  const idPoc = manifesto.poc48.clientId
  manifesto.dominio = { ...manifesto.dominio, nome: DOMINIO_TESTE }
  return vigiada(sessao, async () => {
    const atual = await cliente.requisitar('GET', `/domain/${DOMINIO_TESTE}`)
    if (atual.status === 200) {
      conferirDono(atual.corpo, manifesto)
    } else if (atual.status === 404) {
      const resposta = await cliente.requisitar('POST', '/domain', { corpo: { domain: DOMINIO_TESTE, clientId: idPoc } })
      manifesto.dominio.criacao = { em: sessao.instante(), status: resposta.status, ms: resposta.ms, mensagem: mensagemDe(resposta) }
      if (!sucesso(resposta)) {
        sessao.dizer(`create-domain recusado (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
        return 1
      }
      manifesto.latencias = [...(manifesto.latencias ?? []), { acao: 'POST /domain', ms: resposta.ms, em: manifesto.dominio.criacao.em }]
      const conferencia = await cliente.requisitar('GET', `/domain/${DOMINIO_TESTE}`)
      if (conferencia.status !== 200 || String(dadosDe(conferencia)?.clientId) !== idPoc) {
        manifesto.dominio.estado = 'owner-mismatch'
        sessao.salvar()
        throw new ErroDeTrava('dono do domínio recém-criado diferente do poc48: abortado SEM limpar; decidir com o responsável')
      }
    } else {
      throw new ErroDeTrava(`não foi possível ler o domínio (HTTP ${atual.status})`)
    }
    manifesto.dominio.estado = 'created'
    const registrada = manifesto.dominio.verificacao
    if (registrada?.value && registrada.status >= 200 && registrada.status < 300) {
      sessao.dizer(`domínio ${DOMINIO_TESTE} do poc48; TXT já registrado: ${registrada.type ?? 'TXT'} ${registrada.key} = ${registrada.value}`)
      return 0
    }
    const propriedade = await cliente.requisitar('POST', `/domain/${DOMINIO_TESTE}/property?clientId=${idPoc}`, { corpo: { clientId: idPoc } })
    const { type, key, value } = dadosDe(propriedade) ?? {}
    manifesto.dominio.verificacao = { status: propriedade.status, type, key, value }
    sessao.dizer(
      sucesso(propriedade)
        ? `domínio ${DOMINIO_TESTE} do poc48; publicar ${type ?? 'TXT'} ${key} = ${value}`
        : `domínio do poc48, mas o registro de verificação não veio (HTTP ${propriedade.status})`
    )
    return sucesso(propriedade) ? 0 : 1
  })
}

// `verify-ownership`: uma leitura de GET /domain/{d}/property por execução (sem
// espera); registra a tentativa e o primeiro instante confirmado.
async function verificarPosse(sessao) {
  const { manifesto, cliente } = sessao
  exigirConferido(manifesto)
  await confirmarDono(cliente, DOMINIO_TESTE, manifesto)
  const resposta = await cliente.requisitar('GET', `/domain/${DOMINIO_TESTE}/property?clientId=${manifesto.poc48.clientId}`)
  const confirmada = resposta.status === 200 && resposta.corpo?.success === true
  manifesto.dominio = { ...manifesto.dominio, nome: DOMINIO_TESTE }
  manifesto.dominio.tentativasPosse = [...(manifesto.dominio.tentativasPosse ?? []), { em: sessao.instante(), status: resposta.status, confirmada }]
  if (confirmada && !manifesto.dominio.posseConfirmadaEm) manifesto.dominio.posseConfirmadaEm = sessao.instante()
  sessao.salvar()
  sessao.dizer(`posse de ${DOMINIO_TESTE}: ${confirmada ? 'confirmada' : 'ainda não'} (HTTP ${resposta.status})`)
  return confirmada ? 0 : 1
}

// `create-mailbox <5gb|25gb>`: dono pelo domínio, licença livre (count < amount),
// no máximo 2 caixas vivas; `pending` antes do POST, reconciliado por GET.
async function criarCaixa(sessao, { posicionais }) {
  const { manifesto, cliente } = sessao
  exigirConferido(manifesto)
  const chave = posicionais[0]
  const produto = produtoDaChave(manifesto, chave)
  manifesto.caixas ??= []
  const pendente = manifesto.caixas.find((caixa) => caixa.estado === 'pending')
  if (pendente) {
    await confirmarDono(cliente, pendente.endereco, manifesto)
    const leituraCaixa = await cliente.requisitar('GET', `/mailbox/${pendente.endereco}`)
    pendente.estado = leituraCaixa.status === 200 ? 'active' : 'absent'
    sessao.salvar()
    sessao.dizer(`caixa pendente ${pendente.endereco} reconciliada por GET: ${pendente.estado} (o POST não é repetido)`)
    return pendente.estado === 'active' ? 0 : 1
  }
  if (manifesto.caixas.filter((caixa) => VIVAS.includes(caixa.estado)).length >= LIMITE_CAIXAS_VIVAS) {
    throw new ErroDeTrava(`limite de ${LIMITE_CAIXAS_VIVAS} caixas vivas atingido`)
  }
  // Endereço nunca repetido: o primeiro número livre entre todos os já registrados.
  const usados = new Set(manifesto.caixas.map((caixa) => caixa.endereco))
  let sequencia = 1
  while (usados.has(`${NOME_POC}-${chave}-${sequencia}@${DOMINIO_TESTE}`)) sequencia++
  const endereco = exigirCaixaTeste(`${NOME_POC}-${chave}-${sequencia}@${DOMINIO_TESTE}`)

  return vigiada(sessao, async () => {
    await confirmarDono(cliente, endereco, manifesto)
    await exigirLicenca(sessao, chave)
    const senha = gerarSenha()
    const caixa = { endereco, produto: chave, productId: produto.productId, nomeExibicao: `poc48 ${chave}`, senha, estado: 'pending', em: sessao.instante() }
    manifesto.caixas.push(caixa)
    sessao.salvar()
    const resposta = await cliente.requisitar('POST', '/mailbox', {
      corpo: { mail: endereco, displayname: caixa.nomeExibicao, password: senha, accounttype: String(produto.productId), accountstatus: 'active' }
    })
    caixa.criacao = { em: sessao.instante(), status: resposta.status, ms: resposta.ms, mensagem: mensagemDe(resposta) }
    if (!sucesso(resposta)) {
      if (resposta.status < 500) caixa.estado = 'absent'
      sessao.dizer(`create-mailbox recusado (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
      return 1
    }
    caixa.estado = 'active'
    manifesto.latencias = [...(manifesto.latencias ?? []), { acao: `POST /mailbox ${chave}`, ms: resposta.ms, em: caixa.criacao.em }]
    const detalhe = await lerDetalheProduto(cliente, manifesto.poc48.clientId, produto.productId)
    caixa.licencaDepois = { amount: detalhe?.amount, count: detalhe?.count }
    sessao.dizer(`caixa ${endereco} criada (HTTP ${resposta.status}, ${resposta.ms} ms); senha só pelo subcomando password, no terminal do responsável`)
    return 0
  })
}

// PUT /mailbox exige displayname e password: reenvia a senha atual.
// Sem a senha atual: a API recusa um PUT que reenvia a mesma senha ("você deve
// completar uma senha diferente da atual"); só a troca de senha manda `password`.
function corpoDaCaixa(caixa, extras) {
  return { displayname: caixa.nomeExibicao, ...extras }
}

// Troca a senha de uma caixa já conferida (dono) pelo chamador.
async function trocarSenhaDaCaixa(sessao, caixa) {
  const { cliente } = sessao
  const nova = gerarSenha()
  caixa.senhaPendente = nova
  sessao.salvar()
  const resposta = await cliente.requisitar('PUT', `/mailbox/${caixa.endereco}`, { corpo: corpoDaCaixa(caixa, { password: nova }) })
  delete caixa.senhaPendente
  if (!sucesso(resposta)) {
    sessao.dizer(`change-password recusado (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
    return 1
  }
  caixa.senhasAnteriores = [...(caixa.senhasAnteriores ?? []), caixa.senha]
  caixa.senha = nova
  caixa.senhaTrocadaEm = sessao.instante()
  sessao.dizer(`senha de ${caixa.endereco} trocada em ${caixa.senhaTrocadaEm} (HTTP ${resposta.status}); a nova sai só pelo subcomando password`)
  return 0
}

async function trocarSenha(sessao, { posicionais }) {
  const { manifesto, cliente } = sessao
  exigirConferido(manifesto)
  const caixa = caixaDoManifesto(manifesto, posicionais[0])
  return vigiada(sessao, async () => {
    await confirmarDono(cliente, caixa.endereco, manifesto)
    return trocarSenhaDaCaixa(sessao, caixa)
  })
}

// `suspend|reactivate <mailbox|domain>`: caixa com accountstatus
// (disabled por padrão, --status=noaccess) e domínio com status blocked/active.
async function mudarStatus(sessao, { posicionais, opcoes }) {
  const { manifesto, cliente } = sessao
  exigirConferido(manifesto)
  const suspender = sessao.subcomando === 'suspend'
  const alvo = posicionais[0]
  if (alvo === DOMINIO_TESTE || alvo === 'domain') {
    const status = suspender ? 'blocked' : 'active'
    return vigiada(sessao, async () => {
      await confirmarDono(cliente, DOMINIO_TESTE, manifesto)
      const resposta = await cliente.requisitar('PUT', `/domain/${DOMINIO_TESTE}`, { corpo: { status } })
      manifesto.dominio = { ...manifesto.dominio, status, statusEm: sessao.instante(), statusHttp: resposta.status }
      sessao.dizer(`domínio ${status} em ${manifesto.dominio.statusEm} (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
      return sucesso(resposta) ? 0 : 1
    })
  }
  const caixa = caixaDoManifesto(manifesto, alvo)
  const accountstatus = statusPedido(suspender, opcoes)
  return vigiada(sessao, async () => {
    await confirmarDono(cliente, caixa.endereco, manifesto)
    return mudarStatusDaCaixa(sessao, caixa, accountstatus)
  })
}

function statusPedido(suspender, opcoes) {
  const accountstatus = suspender ? (opcoes.status ?? 'disabled') : 'active'
  if (suspender && !['disabled', 'noaccess'].includes(accountstatus)) throw new ErroDeTrava('--status aceita disabled ou noaccess')
  return accountstatus
}

// Só o `accountstatus` da caixa (com o displayname; sem a senha).
async function mudarStatusDaCaixa(sessao, caixa, accountstatus) {
  const resposta = await sessao.cliente.requisitar('PUT', `/mailbox/${caixa.endereco}`, { corpo: corpoDaCaixa(caixa, { accountstatus }) })
  if (sucesso(resposta)) caixa.estado = accountstatus === 'active' ? 'active' : 'suspended'
  caixa.statusConta = { accountstatus, em: sessao.instante(), status: resposta.status }
  sessao.dizer(`${caixa.endereco} ${accountstatus} em ${caixa.statusConta.em} (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
  return sucesso(resposta) ? 0 : 1
}

function cota(resposta) {
  const dados = dadosDe(resposta) ?? {}
  return { accounttype: dados.accounttype, mailBoxQuotaSize: dados.mailBoxQuotaSize, skyBoxQuotaSize: dados.skyBoxQuotaSize }
}

// `change-quota <mailbox> <5gb|25gb>`: PUT /mailbox com accounttype, sem
// confirm_purchase, só com licença livre do produto de destino.
async function trocarCota(sessao, { posicionais }) {
  const { manifesto, cliente } = sessao
  exigirConferido(manifesto)
  const caixa = caixaDoManifesto(manifesto, posicionais[0])
  const chave = posicionais[1]
  const produto = produtoDaChave(manifesto, chave)
  if (caixa.produto === chave) throw new ErroDeTrava(`${caixa.endereco} já está em ${chave}`)
  return vigiada(sessao, async () => {
    await confirmarDono(cliente, caixa.endereco, manifesto)
    await exigirLicenca(sessao, chave)
    const antes = cota(await cliente.requisitar('GET', `/mailbox/${caixa.endereco}`))
    const resposta = await cliente.requisitar('PUT', `/mailbox/${caixa.endereco}`, {
      corpo: corpoDaCaixa(caixa, { accounttype: String(produto.productId) })
    })
    const depois = cota(await cliente.requisitar('GET', `/mailbox/${caixa.endereco}`))
    caixa.trocasDeCota = [...(caixa.trocasDeCota ?? []), { de: caixa.produto, para: chave, em: sessao.instante(), status: resposta.status, antes, depois }]
    if (sucesso(resposta)) Object.assign(caixa, { produto: chave, productId: produto.productId })
    sessao.dizer(
      [
        `change-quota ${caixa.endereco} → ${chave}: HTTP ${resposta.status} ${mensagemDe(resposta)}`,
        `  antes: ${JSON.stringify(antes.mailBoxQuotaSize ?? null)} skybox ${JSON.stringify(antes.skyBoxQuotaSize ?? null)}`,
        `  depois: ${JSON.stringify(depois.mailBoxQuotaSize ?? null)} skybox ${JSON.stringify(depois.skyBoxQuotaSize ?? null)}`
      ].join('\n')
    )
    return sucesso(resposta) ? 0 : 1
  })
}

// `feature <on|off> <mailbox> <talk|deck>`: marca a feature como ligada antes do
// POST (o cleanup desliga mesmo se a execução cair no meio).
async function mudarFeature(sessao, { posicionais }) {
  const { manifesto, cliente } = sessao
  exigirConferido(manifesto)
  const [acao, endereco, nome] = posicionais
  if (!['on', 'off'].includes(acao)) throw new ErroDeTrava('use feature on|off <mailbox> <talk|deck>')
  const chave = FEATURES[nome]
  if (!chave) throw new ErroDeTrava('feature aceita só talk ou deck')
  const caixa = caixaDoManifesto(manifesto, endereco)
  manifesto.features ??= []
  let feature = manifesto.features.find((item) => item.caixa === caixa.endereco && item.chave === chave)
  if (!feature) {
    feature = { caixa: caixa.endereco, chave, ligada: false }
    manifesto.features.push(feature)
  }
  return vigiada(sessao, async () => {
    await confirmarDono(cliente, caixa.endereco, manifesto)
    if (acao === 'on') feature.ligada = true
    sessao.salvar()
    const resposta = await cliente.requisitar(acao === 'on' ? 'POST' : 'DELETE', `/mailbox/${caixa.endereco}/app-feature/${chave}`)
    if (acao === 'off' && (sucesso(resposta) || resposta.status === 404)) feature.ligada = false
    feature.historico = [...(feature.historico ?? []), { acao, em: sessao.instante(), status: resposta.status, mensagem: mensagemDe(resposta) }]
    const lista = await cliente.requisitar('GET', `/mailbox/${caixa.endereco}/app-feature`)
    feature.leitura = { status: lista.status, corpo: lista.status === 200 ? dadosDe(lista) : null }
    sessao.dizer(`feature ${acao} ${chave} em ${caixa.endereco}: HTTP ${resposta.status} ${mensagemDe(resposta)}`)
    return sucesso(resposta) ? 0 : 1
  })
}

// `delete-mailbox <mailbox>`: exclusão lógica e definitiva de uma caixa (passo
// 2.6: libera a licença para o change-quota e mede se a licença volta).
async function excluirCaixa(sessao, { posicionais }) {
  const { manifesto, cliente } = sessao
  exigirConferido(manifesto)
  const caixa = caixaDoManifesto(manifesto, posicionais[0])
  return vigiada(sessao, async () => {
    await confirmarDono(cliente, caixa.endereco, manifesto)
    const { logica, definitiva } = await excluirDuasVezes(sessao, caixa)
    const detalhe = await lerDetalheProduto(cliente, manifesto.poc48.clientId, caixa.productId)
    caixa.licencaDepoisDaExclusao = { amount: detalhe?.amount, count: detalhe?.count }
    sessao.dizer(
      `delete-mailbox ${caixa.endereco}: lógica HTTP ${logica.status}, definitiva HTTP ${definitiva.status}; licença: amount ${detalhe?.amount ?? '?'} count ${detalhe?.count ?? '?'}`
    )
    return caixa.estado === 'purged' ? 0 : 1
  })
}

// Exclusão lógica e definitiva (404 = já feita); o chamador conferiu o dono.
async function excluirDuasVezes(sessao, caixa) {
  const { cliente } = sessao
  const logica = await cliente.requisitar('DELETE', `/mailbox/${caixa.endereco}`)
  if (sucesso(logica) || logica.status === 404) caixa.estado = 'deleted'
  const definitiva = await cliente.requisitar('DELETE', `/mailbox/deleted/${caixa.endereco}`)
  if (sucesso(definitiva) || definitiva.status === 404) caixa.estado = 'purged'
  caixa.exclusao = { em: sessao.instante(), logica: logica.status, definitiva: definitiva.status }
  return { logica, definitiva }
}

async function bloquearCliente(sessao) {
  const { manifesto, cliente, agora } = sessao
  await confirmarPoc(cliente, manifesto)
  const resultado = await bloquearPoc(cliente, manifesto, agora)
  sessao.salvar()
  sessao.dizer(`block-client (reason=Outros motivos, formato ${manifesto.poc48.bloqueio.formato}): HTTP ${resultado.status} ${resultado.mensagem}`)
  return resultado.ok ? 0 : 1
}

// `unblock-client`: PUT /client/{poc48}/unblock (sem corpo). Idempotente: com o
// `poc48` já ativo, nada é escrito. Desbloqueado, o `cleanup` volta a bloquear.
async function desbloquearCliente(sessao) {
  const { manifesto, cliente } = sessao
  const { idPoc, status } = await confirmarPocComStatus(cliente, manifesto)
  if (status === 'active') {
    delete manifesto.poc48.bloqueadoEm
    sessao.dizer('unblock-client: poc48 já ativo; nada a fazer')
    return 0
  }
  const resposta = await cliente.requisitar('PUT', `/client/${idPoc}/unblock`)
  const ok = sucesso(resposta)
  manifesto.poc48.desbloqueios = [
    ...(manifesto.poc48.desbloqueios ?? []),
    { em: sessao.instante(), statusAntes: status, status: resposta.status, mensagem: mensagemDe(resposta) }
  ]
  if (ok) delete manifesto.poc48.bloqueadoEm
  sessao.dizer(`unblock-client (status antes: ${status || '?'}): HTTP ${resposta.status} ${mensagemDe(resposta)}`)
  return ok ? 0 : 1
}

// `status`: só leituras do `poc48` (cliente, contratos, domínio, período aberto)
// e as caixas do manifesto. Não grava o manifesto; só o log da execução.
async function mostrarStatus(sessao) {
  const { manifesto, cliente } = sessao
  const idPoc = exigirIdPoc(manifesto)
  const linhas = []
  const info = await cliente.requisitar('GET', `/client/${idPoc}`)
  const dados = dadosDe(info) ?? {}
  linhas.push(`poc48: HTTP ${info.status}, name ${dados.name ?? '?'}, status ${dados.client_status ?? dados.status ?? '?'}`)
  const allowlist = new Map(Object.entries(allowlistDeCompra(manifesto)).map(([chave, produto]) => [String(produto.productId), chave]))
  const doDominio = idsDoDominio(manifesto)
  linhas.push('contratos (productId | nome | amount):')
  try {
    const contratos = await lerContratos(cliente, idPoc)
    for (const contrato of contratos) {
      const id = String(contrato.productId)
      const marca = allowlist.has(id) ? ` (allowlist ${allowlist.get(id)})` : doDominio.has(id) ? ' (acompanha o domínio)' : ''
      linhas.push(`  ${contrato.productId} | ${contrato.name ?? '?'} | ${contrato.amount ?? '?'}${marca}`)
    }
    if (contratos.length === 0) linhas.push('  (nenhum)')
  } catch (erro) {
    linhas.push(`  ${erro.message}`)
  }
  const dominio = await cliente.requisitar('GET', `/domain/${DOMINIO_TESTE}`)
  if (dominio.status === 404) linhas.push(`domínio ${DOMINIO_TESTE}: não existe`)
  else if (dominio.status === 200) {
    const dono = String(dadosDe(dominio)?.clientId) === idPoc ? 'poc48' : 'outro cliente'
    linhas.push(`domínio ${DOMINIO_TESTE}: existe (dono ${dono}, status ${dadosDe(dominio)?.status ?? '?'})`)
  } else linhas.push(`domínio ${DOMINIO_TESTE}: ilegível (HTTP ${dominio.status})`)
  const caixas = manifesto.caixas ?? []
  linhas.push(`caixas no manifesto: ${caixas.length === 0 ? '(nenhuma)' : ''}`.trimEnd())
  for (const caixa of caixas) linhas.push(`  ${caixa.endereco} | ${caixa.produto} | ${caixa.estado}`)
  const compras = Object.entries(manifesto.compras ?? {}).map(([chave, compra]) => `${chave} ${compra.estado}`)
  linhas.push(`compras no manifesto: ${compras.length > 0 ? compras.join(', ') : '(nenhuma)'}`)
  const periodo = await lerPeriodo(cliente, idPoc)
  linhas.push(`período aberto: HTTP ${periodo.status}, total R$ ${periodo.total ?? '?'}, itens ${periodo.itens ?? '?'}`)
  sessao.dizer(linhas.join('\n'))
  return 0
}

// `inspect-domain <domínio>`: só leituras de um domínio qualquer e do dono dele.
// Imprime se existe, status, dono por papel ("revenda", "poc48" ou "<outro
// cliente>"; nunca id, nome ou CNPJ), os produtos de caixa do domínio (nome) e os
// contratos do dono, com `count` de uso nos produtos SkyMail. Nenhum endereço de
// caixa. O id do dono vai só para o log, trocado pelo marcador.
async function inspecionarDominio(sessao, { posicionais }) {
  const { manifesto, cliente, log, travasExtras } = sessao
  const dominio = exigirDominioValido(posicionais[0])
  travasExtras.dominioAlvo = encodeURIComponent(dominio)
  const caminho = `/domain/${travasExtras.dominioAlvo}`
  const linhas = []
  const resposta = await cliente.requisitar('GET', caminho)
  if (resposta.status === 404) {
    sessao.dizer(`domínio ${dominio}: não existe`)
    return 0
  }
  if (resposta.status !== 200) {
    sessao.dizer(`domínio ${dominio}: ilegível (HTTP ${resposta.status})`)
    return 1
  }
  const dados = dadosDe(resposta) ?? {}
  const idDono = exigirIdCliente(dados.clientId)
  const papel =
    idDono === String(manifesto.revenda?.clientId ?? '') ? 'revenda' : idDono === String(manifesto.poc48?.clientId ?? '') ? 'poc48' : '<outro cliente>'
  if (papel === '<outro cliente>') log.marcador(idDono, '<clientId-dono>')
  travasExtras.idDono = idDono
  linhas.push(`domínio ${dominio}: existe, status ${dados.status ?? '?'}, dono ${papel}`)

  const produtos = await cliente.requisitar('GET', `${caminho}/mail-products`)
  const nomes = produtos.status === 200 && Array.isArray(dadosDe(produtos)) ? dadosDe(produtos).map((produto) => produto?.name ?? '?') : null
  linhas.push(`produtos de caixa do domínio: ${nomes ? (nomes.length > 0 ? nomes.join(', ') : '(nenhum)') : `ilegível (HTTP ${produtos.status})`}`)

  const infoDono = await cliente.requisitar('GET', `/client/${idDono}`)
  const dadosDono = dadosDe(infoDono) ?? {}
  linhas.push(`dono: HTTP ${infoDono.status}, status ${dadosDono.client_status ?? dadosDono.status ?? '?'}`)

  linhas.push('contratos do dono (productId | nome | amount | count):')
  try {
    const contratos = await lerContratos(cliente, idDono)
    for (const contrato of contratos) {
      let count = '-'
      if (/skymail/i.test(String(contrato.name ?? ''))) {
        const detalhe = await lerDetalheProduto(cliente, idDono, encodeURIComponent(String(contrato.productId)))
        count = detalhe?.count ?? '?'
      }
      linhas.push(`  ${contrato.productId} | ${contrato.name ?? '?'} | ${contrato.amount ?? '?'} | ${count}`)
    }
    if (contratos.length === 0) linhas.push('  (nenhum)')
  } catch (erro) {
    linhas.push(`  ${erro.message.replace('do poc48', 'do dono')}`)
  }
  sessao.dizer(linhas.join('\n'))
  return 0
}

// --- Modo domínio existente (citflow.com.br desde 2026-12-09) ---
// Dono conferido a cada execução (= revenda), licença SkyMail Premium 50GB que a
// revenda já tem (nunca compra), no máximo 1 caixa viva, endereço
// poc48-<n>@citflow.com.br. Nenhuma escrita no domínio, no cliente nem em produto;
// no DNS, só o `dns-setup` (entradas padrão, SPF, DKIM) e as remoções do `cleanup`.

function caixaDoDominioExistente(manifesto, endereco) {
  exigirCaixaExistente(endereco)
  const caixa = registroDominioExistente(manifesto).caixas.find((item) => item.endereco === endereco)
  if (!caixa) throw new ErroDeTrava(`caixa ${endereco} não registrada no manifesto (modo domínio existente)`)
  if (!caixaNossa(caixa)) throw new ErroDeTrava(`caixa ${endereco} sem a conferência de endereço livre antes do POST (ou sem POST 2xx): não tocada`)
  return caixa
}

const TENTATIVAS_ENDERECO = 3

// Antes do POST: o endereço tem de dar 404 ativo e deletado (nunca tocar caixa
// que o script não criou). Ocupado → registra e tenta o próximo número livre,
// no máximo TENTATIVAS_ENDERECO vezes.
async function enderecoLivre(sessao, registro) {
  const usados = new Set([...registro.caixas.map((caixa) => caixa.endereco), ...(registro.enderecosOcupados ?? []).map((item) => item.endereco)])
  for (let tentativa = 0; tentativa < TENTATIVAS_ENDERECO; tentativa++) {
    let sequencia = 1
    while (usados.has(`${NOME_POC}-${sequencia}@${DOMINIO_EXISTENTE}`)) sequencia++
    const endereco = exigirCaixaExistente(`${NOME_POC}-${sequencia}@${DOMINIO_EXISTENTE}`)
    const ativa = await sessao.cliente.requisitar('GET', `/mailbox/${endereco}`)
    const deletada = await sessao.cliente.requisitar('GET', `/mailbox/deleted/${endereco}`)
    if (ativa.status === 404 && deletada.status === 404) return endereco
    usados.add(endereco)
    registro.enderecosOcupados = [...(registro.enderecosOcupados ?? []), { endereco, em: sessao.instante(), ativa: ativa.status, deletada: deletada.status }]
    sessao.salvar()
    sessao.dizer(`${endereco} não está livre (ativa HTTP ${ativa.status}, deletada HTTP ${deletada.status}): não tocada`)
  }
  throw new ErroDeTrava(`nenhum endereço livre em ${TENTATIVAS_ENDERECO} tentativas; nada foi criado`)
}

// Antes do POST: o accounttype é o id do Premium 50GB em mail-products do domínio
// (o productId do estoque continua sendo o da contagem).
async function conferirAccounttype(sessao) {
  const { manifesto, cliente } = sessao
  delete manifesto.produtoDominioExistente.accounttype
  const resposta = await cliente.requisitar('GET', `/domain/${DOMINIO_EXISTENTE}/mail-products`)
  const id = resposta.status === 200 ? produtoPremiumDosMailProducts(dadosDe(resposta)) : null
  if (!id) throw new ErroDeTrava(`${PRODUTO_DOMINIO_EXISTENTE} ausente (ou repetido) em mail-products de ${DOMINIO_EXISTENTE} (HTTP ${resposta.status}); nada foi criado`)
  manifesto.produtoDominioExistente.accounttype = id
  if (id !== String(manifesto.produtoDominioExistente.productId)) {
    sessao.dizer(`accounttype de mail-products (${id}) difere do productId do estoque; uso o de mail-products e conto pelo do estoque`)
  }
  return id
}

async function lerPremium(sessao) {
  const licenca = await lerLicencaPremium(sessao.cliente, sessao.manifesto)
  sessao.log.marcadorDeProduto(licenca.productId, '<productId-premium50>')
  return licenca
}

// `existing-domain create-mailbox`: `count < amount` (com o max das caixas do modo
// no manifesto) lido logo antes do POST; depois, `amount` igual e `count` + 1.
async function criarCaixaExistente(sessao) {
  const { manifesto, cliente } = sessao
  const registro = registroDominioExistente(manifesto, sessao.instante)
  const pendente = registro.caixas.find((caixa) => caixa.estado === 'pending')
  if (pendente) {
    if (!caixaNossa(pendente)) throw new ErroDeTrava(`caixa pendente ${pendente.endereco} sem a conferência de endereço livre antes do POST: não tocada`)
    await confirmarDonoExistente(cliente, manifesto)
    const leituraCaixa = await cliente.requisitar('GET', `/mailbox/${pendente.endereco}`)
    // Só 404 é ausência; outro status (5xx, 403) mantém pending (e o limite de 1).
    if (leituraCaixa.status === 200) pendente.estado = 'active'
    else if (leituraCaixa.status === 404) pendente.estado = 'absent'
    sessao.salvar()
    sessao.dizer(`caixa pendente ${pendente.endereco} reconciliada por GET (HTTP ${leituraCaixa.status}): ${pendente.estado} (o POST não é repetido)`)
    return pendente.estado === 'active' ? 0 : 1
  }
  const ocupadas = registro.caixas.filter((caixa) => OCUPAM_LICENCA.includes(caixa.estado)).length
  if (ocupadas >= LIMITE_CAIXAS_DOMINIO_EXISTENTE) {
    throw new ErroDeTrava(`limite de ${LIMITE_CAIXAS_DOMINIO_EXISTENTE} caixa viva em ${DOMINIO_EXISTENTE} atingido (rode existing-domain delete-mailbox ou cleanup)`)
  }

  await confirmarDonoExistente(cliente, manifesto)
  const endereco = await enderecoLivre(sessao, registro)
  await lerPremium(sessao)
  const accounttype = await conferirAccounttype(sessao)
  const antes = await lerPremium(sessao)
  exigirLicencaPremium(antes, ocupadas)
  registro.linhaDeBase ??= { amount: antes.amount, count: antes.count, em: sessao.instante() }
  const senha = gerarSenha()
  const caixa = {
    endereco,
    productId: antes.productId,
    accounttype,
    nomeExibicao: `${NOME_POC} premium50`,
    senha,
    livreConferido: true,
    estado: 'pending',
    em: sessao.instante(),
    licencaAntes: { amount: antes.amount, count: antes.count }
  }
  registro.caixas.push(caixa)
  sessao.salvar()
  const resposta = await cliente.requisitar('POST', '/mailbox', {
    corpo: { mail: endereco, displayname: caixa.nomeExibicao, password: senha, accounttype, accountstatus: 'active' }
  })
  caixa.criacao = { em: sessao.instante(), status: resposta.status, ms: resposta.ms, mensagem: mensagemDe(resposta) }
  if (!sucesso(resposta)) {
    if (resposta.status < 500) caixa.estado = 'absent'
    sessao.dizer(`existing-domain create-mailbox recusado (HTTP ${resposta.status}) ${mensagemDe(resposta)}`)
    return 1
  }
  caixa.estado = 'active'
  manifesto.latencias = [...(manifesto.latencias ?? []), { acao: `POST /mailbox premium50 ${DOMINIO_EXISTENTE}`, ms: resposta.ms, em: caixa.criacao.em }]
  sessao.salvar()
  const depois = await lerPremium(sessao)
  caixa.licencaDepois = { amount: depois.amount, count: depois.count }
  const licenca = `${PRODUTO_DOMINIO_EXISTENTE}: amount ${antes.amount} → ${depois.amount}, count ${antes.count} → ${depois.count}`
  if (depois.amount !== antes.amount || depois.count !== antes.count + 1) {
    caixa.anomalia = licenca
    sessao.dizer(`PARE: caixa ${endereco} criada, mas ${licenca} (esperado count + 1 e amount igual); avise o responsável, rode existing-domain cleanup e confira no painel`)
    return 3
  }
  sessao.dizer(`caixa ${endereco} criada (HTTP ${resposta.status}, ${resposta.ms} ms); ${licenca}; senha só pelo subcomando password, no terminal do responsável`)
  return 0
}

async function trocarSenhaExistente(sessao, { posicionais }) {
  const caixa = caixaDoDominioExistente(sessao.manifesto, posicionais[0])
  await confirmarDonoExistente(sessao.cliente, sessao.manifesto)
  return trocarSenhaDaCaixa(sessao, caixa)
}

// `existing-domain suspend|reactivate <mailbox>`: só o `accountstatus` da caixa.
async function mudarStatusExistente(sessao, { posicionais, opcoes }) {
  const caixa = caixaDoDominioExistente(sessao.manifesto, posicionais[0])
  const accountstatus = statusPedido(sessao.subcomando === 'existing-domain suspend', opcoes)
  await confirmarDonoExistente(sessao.cliente, sessao.manifesto)
  return mudarStatusDaCaixa(sessao, caixa, accountstatus)
}

// `existing-domain delete-mailbox <mailbox>`: lógica e definitiva; depois, o
// `count` do Premium 50GB tem de voltar ao de antes da criação.
async function excluirCaixaExistente(sessao, { posicionais }) {
  const caixa = caixaDoDominioExistente(sessao.manifesto, posicionais[0])
  await confirmarDonoExistente(sessao.cliente, sessao.manifesto)
  await lerPremium(sessao)
  const { logica, definitiva } = await excluirDuasVezes(sessao, caixa)
  sessao.salvar()
  const depois = await lerPremium(sessao)
  caixa.licencaDepoisDaExclusao = { amount: depois.amount, count: depois.count }
  const anterior = caixa.licencaAntes?.count
  const voltou = Number.isFinite(anterior) && depois.count === anterior
  sessao.dizer(
    `existing-domain delete-mailbox ${caixa.endereco}: lógica HTTP ${logica.status}, definitiva HTTP ${definitiva.status}; ` +
      `${PRODUTO_DOMINIO_EXISTENTE}: count ${depois.count ?? '?'} (antes da criação ${anterior ?? '?'}): ${voltou ? 'voltou' : 'NÃO voltou; conferir no painel'}`
  )
  return caixa.estado === 'purged' && voltou ? 0 : 1
}

// `existing-domain status`: só leituras (dono, Premium 50GB, caixas do modo).
async function mostrarStatusExistente(sessao) {
  const { manifesto, cliente } = sessao
  if (!manifesto.revenda?.clientId) throw new ErroDeTrava('id da revenda ausente no manifesto; rode o dry-run')
  registroDominioExistente(manifesto, sessao.instante)
  const linhas = []
  const dominio = await cliente.requisitar('GET', `/domain/${DOMINIO_EXISTENTE}`)
  if (dominio.status === 200) {
    const dono = String(dadosDe(dominio)?.clientId) === String(manifesto.revenda.clientId) ? 'revenda' : '<outro cliente>'
    linhas.push(`domínio ${DOMINIO_EXISTENTE}: existe, status ${dadosDe(dominio)?.status ?? '?'}, dono ${dono}`)
  } else linhas.push(`domínio ${DOMINIO_EXISTENTE}: ${dominio.status === 404 ? 'não existe' : `ilegível (HTTP ${dominio.status})`}`)
  try {
    const licenca = await lerPremium(sessao)
    linhas.push(`${PRODUTO_DOMINIO_EXISTENTE} na revenda: amount ${licenca.amount ?? '?'}, count ${licenca.count ?? '?'}`)
  } catch (erro) {
    if (!(erro instanceof ErroDeTrava)) throw erro
    linhas.push(erro.message)
  }
  const caixas = caixasDoDominioExistente(manifesto)
  linhas.push(`caixas do modo no manifesto: ${caixas.length === 0 ? '(nenhuma)' : ''}`.trimEnd())
  for (const caixa of caixas) {
    const ativa = await cliente.requisitar('GET', `/mailbox/${caixa.endereco}`)
    let naSkymail = `ativa, accountstatus ${dadosDe(ativa)?.accountstatus ?? '?'}`
    if (ativa.status === 404) {
      const deletada = await cliente.requisitar('GET', `/mailbox/deleted/${caixa.endereco}`)
      naSkymail = deletada.status === 200 ? 'deletada (lógica)' : deletada.status === 404 ? 'ausente' : `ilegível (HTTP ${deletada.status})`
    } else if (ativa.status !== 200) naSkymail = `ilegível (HTTP ${ativa.status})`
    linhas.push(`  ${caixa.endereco}: manifesto ${caixa.estado}; Skymail ${naSkymail}`)
  }
  sessao.dizer(linhas.join('\n'))
  return 0
}

// `existing-domain addons <mailbox>` (mini-spike da CIT-60, 2026-12-11): Talk só
// leitura (há o produto pago "Talk Add-on"); Deck GET, POST, GET, DELETE, GET;
// tenta desligar com `DELETE`; na caixa o estado é herdado (ver o spike). Contratos e período aberto da revenda lidos antes e
// depois: contrato novo, sumido ou com outro `amount`, ou período maior, → PARE (3).
async function addonsExistente(sessao, { posicionais }) {
  const { manifesto, cliente, agora } = sessao
  const caixa = caixaDoDominioExistente(manifesto, posicionais[0])
  if (caixa.estado !== 'active') throw new ErroDeTrava(`caixa ${caixa.endereco} não está ativa no manifesto (${caixa.estado}): nada foi chamado`)
  await confirmarDonoExistente(cliente, manifesto)
  const revenda = String(manifesto.revenda.clientId)
  const antes = await fotografar(cliente, revenda, agora)
  if (antes.periodo.status !== 200 || antes.periodo.total === null) {
    throw new ErroDeTrava(`período aberto da revenda ilegível antes (HTTP ${antes.periodo.status}): nenhuma feature tocada`)
  }
  const premiumAntes = await lerPremium(sessao)
  const base = `/mailbox/${caixa.endereco}/app-feature`
  const chamadas = []
  const chamar = async (metodo, chave) => {
    const resposta = await cliente.requisitar(metodo, `${base}/${chave}`, metodo === 'GET' ? undefined : { repetir: false })
    const corpo = resposta.status === 200 && metodo === 'GET' ? JSON.stringify(dadosDe(resposta) ?? null).slice(0, 200) : mensagemDe(resposta)
    chamadas.push({ metodo, chave, em: sessao.instante(), status: resposta.status, ms: resposta.ms, corpo })
    sessao.dizer(`${metodo} ${chave}: HTTP ${resposta.status} (${resposta.ms} ms) ${corpo}`)
    return resposta
  }
  const registro = { em: sessao.instante(), caixa: caixa.endereco, chamadas }
  registroDominioExistente(manifesto).addons = [...(registroDominioExistente(manifesto).addons ?? []), registro]
  await chamar('GET', FEATURES.talk)
  await chamar('GET', FEATURES.deck)
  sessao.salvar()
  await chamar('POST', FEATURES.deck)
  await chamar('GET', FEATURES.deck)
  const remocao = await chamar('DELETE', FEATURES.deck)
  const final = await chamar('GET', FEATURES.deck)
  const depois = await fotografar(cliente, revenda, agora)
  const premiumDepois = await lerPremium(sessao)
  const { licencas, periodo } = variacoes(antes, depois)
  if (premiumDepois.amount !== premiumAntes.amount || premiumDepois.count !== premiumAntes.count) {
    licencas.push(`${PRODUTO_DOMINIO_EXISTENTE}: amount ${premiumAntes.amount} → ${premiumDepois.amount}, count ${premiumAntes.count} → ${premiumDepois.count}`)
  }
  Object.assign(registro, {
    contratos: { antes: antes.contratos.length, depois: depois.contratos.length },
    periodo: { antes: antes.periodo, depois: depois.periodo },
    variacoes: [...licencas, ...periodo]
  })
  sessao.dizer(
    `revenda: contratos ${antes.contratos.length} → ${depois.contratos.length}; período aberto total ${antes.periodo.total} → ${depois.periodo.total}, itens ${antes.periodo.itens ?? '?'} → ${depois.periodo.itens ?? '?'}; ` +
      `${PRODUTO_DOMINIO_EXISTENTE} count ${premiumAntes.count} → ${premiumDepois.count}`
  )
  if (registro.variacoes.length > 0) {
    sessao.dizer(`PARE: variação na cobrança da revenda (${registro.variacoes.join('; ')}); avise o responsável e confira no painel`)
    return 3
  }
  const removido = remocao.status >= 200 && remocao.status < 300
  const aindaLigado = dadosDe(final)?.isEnable === true
  if (!removido || aindaLigado) {
    sessao.dizer(`AVISO: o Deck não terminou desligado (DELETE HTTP ${remocao.status}; GET final ${aindaLigado ? 'com isEnable: true' : `HTTP ${final.status}`}); na caixa o estado é herdado (ver o spike)`)
    return 1
  }
  return final.status === 200 || final.status === 404 ? 0 : 1
}

// --- DNS de e-mail do modo domínio existente (decisão de 2026-12-09) ---
// Reversível só partindo do zero: `dns-baseline` grava a zona inteira; o
// `dns-setup` cria MX/SPF/DKIM por API e, depois de cada passo, confere que a
// linha de base segue intacta (por id e todos os campos), adota em `dns.criadas`
// só o que o passo pode criar; o `cleanup` remove só isso.

const PASSOS_DNS = [
  { chave: 'default-entries', caminho: `/dns/${DOMINIO_EXISTENTE}/entry/default-entries`, corpo: { force: 'false' } },
  { chave: 'spf', caminho: `/smtp-out/spf/${DOMINIO_EXISTENTE}` },
  { chave: 'dkim', caminho: `/smtp-out/dkim/${DOMINIO_EXISTENTE}/${SELETOR_DKIM}/configuration` }
]
const CAMINHO_DKIM = `/smtp-out/dkim/${DOMINIO_EXISTENTE}/${SELETOR_DKIM}`
// `reconciliado`: POST sem resposta conferido depois só por GET (nunca repetido).
// `dispensado`: SPF recusado com o TXT v=spf1 já criado pelas entradas padrão.
const PASSO_CONCLUIDO = ['done', 'reconciliado', 'dispensado']

function spfJaCriado(dns) {
  return (dns.criadas ?? []).some((entrada) => !entrada.removida && String(entrada.type).toUpperCase() === 'TXT' && /^["'\s]*v=spf1/i.test(String(entrada.value ?? '')))
}

// O que impede gravar outra linha de base por cima (o que foi criado sairia da conta do cleanup).
function pendenciasDns(dns) {
  const motivos = []
  const vivas = (dns.criadas ?? []).filter((entrada) => !entrada.removida)
  if (vivas.length > 0) motivos.push(`${vivas.length} entrada(s) de dns.criadas não removida(s)`)
  const pendentes = PASSOS_DNS.filter((passo) => dns.passos?.[passo.chave]?.estado === 'pending').map((passo) => passo.chave)
  if (pendentes.length > 0) motivos.push(`passo(s) sem resposta: ${pendentes.join(', ')}`)
  const semConferencia = PASSOS_DNS.filter((passo) => [...PASSO_CONCLUIDO, 'refused'].includes(dns.passos?.[passo.chave]?.estado) && dns.passos[passo.chave].conferido !== true)
  if (semConferencia.length > 0) motivos.push(`passo(s) sem conferência da zona: ${semConferencia.map((passo) => passo.chave).join(', ')}`)
  if (dkimTalvezConfigurado(dns)) motivos.push(`DKIM ${SELETOR_DKIM} configurado e não removido`)
  return motivos
}

// `existing-domain dns-baseline` (sem --confirm; só lê a API, mas grava o
// manifesto): a zona inteira, normalizada, vira `dns.linhaDeBase`. Com MX, TXT
// v=spf1, nome em _domainkey ou DKIM `skymail` já registrado na Skymail, grava e
// marca `dns.bloqueado`. Depois de um `dns-setup`, nunca grava com entrada fora
// da linha de base anterior (desconhecida ou não removida).
async function linhaDeBaseDns(sessao) {
  const { manifesto, cliente } = sessao
  const registro = registroDominioExistente(manifesto, sessao.instante)
  const anterior = registro.dns
  if (anterior?.linhaDeBase) {
    const pendencias = pendenciasDns(anterior)
    if (pendencias.length > 0) {
      throw new ErroDeTrava(`linha de base DNS já gravada e ${pendencias.join('; ')}: rode existing-domain cleanup antes; nada foi sobrescrito`)
    }
  }
  await confirmarDonoExistente(cliente, manifesto)
  const dkim = await cliente.requisitar('GET', CAMINHO_DKIM)
  if (dkim.status !== 200 && dkim.status !== 404) throw new ErroDeTrava(`DKIM ${SELETOR_DKIM} de ${DOMINIO_EXISTENTE} ilegível (HTTP ${dkim.status}); nada foi gravado`)
  const entradas = await lerEntradasDns(cliente)
  if (anterior?.linhaDeBase && Object.keys(anterior.passos ?? {}).length > 0) {
    const fora = compararComLinhaDeBase(anterior.linhaDeBase, entradas).novas
    if (fora.length > 0) {
      throw new ErroDeTrava(`zona com ${fora.length} entrada(s) fora da linha de base anterior (${fora.map(descreverEntradaDns).join(', ')}): rode existing-domain cleanup e confira no painel; nada foi sobrescrito`)
    }
  }
  const motivos = motivosDeBloqueioDns(entradas)
  if (dkim.status === 200) motivos.push(`DKIM ${SELETOR_DKIM} já configurado na Skymail`)
  const dns = { linhaDeBase: entradas, linhaDeBaseEm: sessao.instante(), criadas: [], passos: {} }
  if (motivos.length > 0) dns.bloqueado = motivos.join('; ')
  if (anterior) {
    const { anteriores = [], ...resto } = anterior
    dns.anteriores = [...anteriores, resto]
  }
  registro.dns = dns
  sessao.salvar()
  const linhas = [`dns-baseline ${DOMINIO_EXISTENTE}: ${entradas.length} entrada(s) gravada(s) como linha de base`]
  for (const entrada of entradas) linhas.push(`  ${descreverEntradaDns(entrada)}`)
  if (dns.bloqueado) linhas.push(`BLOQUEADO: ${dns.bloqueado}; o dns-setup recusa (o teste só é reversível partindo do zero)`)
  sessao.dizer(linhas.join('\n'))
  return dns.bloqueado ? 1 : 0
}

// GET das entradas e diff contra a linha de base. Com `passo`, as entradas novas
// que o passo pode criar vão para `dns.criadas` (com `suspeita` se repetem nome e
// tipo de entrada sumida ou alterada da linha de base); sem `passo`, ou fora do
// esperado, entrada nova é divergência. Linha de base alterada → PARE (3). Zona
// ilegível → sai 1 sem divergência gravada (a próxima execução confere de novo).
async function conferirPassoDns(sessao, dns, passo) {
  const rotulo = passo ?? 'antes do próximo passo'
  let entradas
  try {
    entradas = await lerEntradasDns(sessao.cliente)
  } catch (erro) {
    if (!(erro instanceof ErroDeTrava)) throw erro
    sessao.salvar()
    sessao.dizer(`dns-setup: ${erro.message} (${rotulo}); nada mais é feito nesta execução; a próxima refaz a conferência`)
    return { parar: 1 }
  }
  const diff = compararComLinhaDeBase(dns.linhaDeBase, entradas)
  const conhecidas = new Set(dns.criadas.map((entrada) => String(entrada.id)))
  const desconhecidas = diff.novas.filter((entrada) => !conhecidas.has(String(entrada.id)))
  const registroPasso = passo ? dns.passos[passo] : null
  const mexidas = [...diff.faltando, ...diff.alteradas.map((alterada) => alterada.antes)]
  const adotadas = []
  const estranhas = []
  for (const entrada of desconhecidas) {
    if (!passo || !esperadaNoPasso(passo, entrada, registroPasso.idsDevolvidos)) {
      estranhas.push(entrada)
      continue
    }
    adotadas.push({ ...entrada, passo, em: sessao.instante(), ...(coincideNomeETipo(entrada, mexidas) ? { suspeita: true } : {}) })
  }
  dns.criadas.push(...adotadas)
  if (registroPasso) {
    registroPasso.conferido = true
    const ausentes = (registroPasso.idsDevolvidos ?? []).filter((id) => !entradas.some((entrada) => entrada.id === id))
    if (ausentes.length > 0) registroPasso.idsDevolvidosAusentes = ausentes
  }
  sessao.salvar()
  const itens = [
    ...divergenciasDaLinhaDeBase(diff),
    ...estranhas.map((entrada) => `entrada nova fora do esperado (${rotulo}): ${descreverEntradaDns(entrada)}`)
  ]
  if (itens.length === 0) return { adotadas }
  dns.divergencias = [...(dns.divergencias ?? []), { passo: rotulo, em: sessao.instante(), itens }]
  sessao.salvar()
  sessao.dizer(
    `PARE: DNS de ${DOMINIO_EXISTENTE} divergente (${rotulo}): ${itens.join('; ')}. Nada mais é feito nem desfeito automaticamente; ` +
      'avise o responsável (o cleanup só remove o que está em dns.criadas)'
  )
  return { parar: 3 }
}

// `existing-domain dns-setup --confirm=<hoje>`: entradas padrão (force=false),
// SPF e DKIM (seletor fixo), nessa ordem, cada um uma vez só (POST sem reenvio
// em 401/429), com o período aberto da revenda lido antes e depois.
async function configurarDnsExistente(sessao) {
  const { manifesto, cliente } = sessao
  const registro = registroDominioExistente(manifesto, sessao.instante)
  const dns = registro.dns
  if (!dns?.linhaDeBase) throw new ErroDeTrava(`sem linha de base do DNS de ${DOMINIO_EXISTENTE}: rode existing-domain dns-baseline antes`)
  if (dns.bloqueado) throw new ErroDeTrava(`DNS de ${DOMINIO_EXISTENTE} bloqueado na linha de base (${dns.bloqueado}); o teste só é reversível partindo do zero`)
  if (dns.zeradoEm || dns.dkimRemovido || (dns.criadas ?? []).some((entrada) => entrada.removida)) {
    throw new ErroDeTrava('o cleanup já desfez (parte de) este dns-setup: rode existing-domain dns-baseline para recomeçar')
  }
  if ((dns.divergencias ?? []).length > 0) {
    throw new ErroDeTrava(`divergência do DNS já registrada (${dns.divergencias.at(-1).passo}); rode existing-domain cleanup e confira com o responsável antes de nova linha de base`)
  }
  dns.passos ??= {}
  dns.criadas ??= []
  await confirmarDonoExistente(cliente, manifesto)

  // POST sem resposta numa execução anterior: só reconcilia por GET, sem repetir.
  const pendente = PASSOS_DNS.find((passo) => dns.passos[passo.chave]?.estado === 'pending')
  if (pendente) {
    const conferencia = await conferirPassoDns(sessao, dns, pendente.chave)
    if (conferencia.parar) return conferencia.parar
    dns.passos[pendente.chave].estado = 'reconciliado'
    sessao.salvar()
    const novas = conferencia.adotadas.map(descreverEntradaDns).join(', ') || 'nenhuma'
    sessao.dizer(`dns-setup: passo ${pendente.chave} sem resposta reconciliado por GET (o POST não é repetido); entradas novas: ${novas}. Rode dns-setup de novo para seguir`)
    return 1
  }
  // Antes do próximo passo: linha de base intacta e nenhuma entrada desconhecida
  // (um passo sem a conferência da zona, como depois de leitura ilegível, fica
  // com as entradas novas que ele pode criar).
  const semConferencia = PASSOS_DNS.find((passo) => [...PASSO_CONCLUIDO, 'refused'].includes(dns.passos[passo.chave]?.estado) && dns.passos[passo.chave].conferido !== true)
  const previa = await conferirPassoDns(sessao, dns, semConferencia?.chave ?? null)
  if (previa.parar) return previa.parar
  const recusado = PASSOS_DNS.find((passo) => dns.passos[passo.chave]?.estado === 'refused')
  if (recusado) {
    throw new ErroDeTrava(`passo ${recusado.chave} recusado pela Skymail (HTTP ${dns.passos[recusado.chave].status}); não é repetido: rode existing-domain cleanup e dns-baseline para recomeçar`)
  }

  const linhas = [`dns-setup ${DOMINIO_EXISTENTE}:`]
  const aFazer = PASSOS_DNS.filter((passo) => !PASSO_CONCLUIDO.includes(dns.passos[passo.chave]?.estado))
  let codigo = 0
  let periodoAntes = null
  if (aFazer.length > 0) {
    periodoAntes = await lerPeriodo(cliente, manifesto.revenda.clientId)
    if (periodoAntes.total === null) throw new ErroDeTrava(`período aberto da revenda ilegível (HTTP ${periodoAntes.status}); nada foi feito no DNS`)
  }
  for (const passo of PASSOS_DNS) {
    if (!aFazer.includes(passo)) {
      linhas.push(`  ${passo.chave}: já concluído (${dns.passos[passo.chave].estado}); não repetido`)
      continue
    }
    const registroPasso = { estado: 'pending', em: sessao.instante() }
    dns.passos[passo.chave] = registroPasso
    sessao.salvar()
    const resposta = await cliente.requisitar('POST', passo.caminho, { corpo: passo.corpo, repetir: false })
    Object.assign(registroPasso, { status: resposta.status, ms: resposta.ms, respondidoEm: sessao.instante(), mensagem: mensagemDe(resposta) })
    manifesto.latencias = [...(manifesto.latencias ?? []), { acao: `POST ${passo.caminho}`, status: resposta.status, ms: resposta.ms, em: registroPasso.respondidoEm }]
    if (!sucesso(resposta) && resposta.status >= 500) {
      sessao.salvar()
      linhas.push(`  ${passo.chave}: sem resposta conclusiva (HTTP ${resposta.status}) ${mensagemDe(resposta)}; a próxima execução só reconcilia por GET (o POST não é repetido)`)
      codigo = 1
      break
    }
    if (sucesso(resposta)) {
      registroPasso.estado = 'done'
      const dados = dadosDe(resposta)
      if (Array.isArray(dados)) registroPasso.idsDevolvidos = dados.filter((item) => item?.id !== undefined && item?.id !== null).map((item) => String(item.id))
    } else registroPasso.estado = passo.chave === 'spf' && spfJaCriado(dns) ? 'dispensado' : 'refused'
    sessao.salvar()
    // Também depois de recusa: registra o que tiver nascido.
    const conferencia = await conferirPassoDns(sessao, dns, passo.chave)
    if (conferencia.parar) {
      codigo = conferencia.parar
      break
    }
    const novas = conferencia.adotadas.map(descreverEntradaDns).join(', ') || 'nenhuma'
    if (registroPasso.estado === 'refused') {
      linhas.push(`  ${passo.chave}: recusado (HTTP ${resposta.status}) ${mensagemDe(resposta)}; entradas novas: ${novas}; nada mais é feito`)
      codigo = 1
      break
    }
    const situacao = registroPasso.estado === 'dispensado' ? `recusado (HTTP ${resposta.status}), dispensado: o TXT v=spf1 já veio das entradas padrão` : `HTTP ${resposta.status}, ${resposta.ms} ms`
    linhas.push(`  ${passo.chave}: ${situacao}; linha de base intacta; entradas novas: ${novas}`)
  }
  if (periodoAntes) {
    const depois = await lerPeriodo(cliente, manifesto.revenda.clientId)
    if (depois.total === null || depois.total > periodoAntes.total + 0.005) {
      dns.cobranca = [...(dns.cobranca ?? []), { em: sessao.instante(), antes: periodoAntes.total, depois: depois.total, status: depois.status }]
      sessao.salvar()
      linhas.push(`PARE: período aberto da revenda ${periodoAntes.total} → ${depois.total ?? `ilegível (HTTP ${depois.status})`} depois do dns-setup; avise o responsável e confira a cobrança no painel`)
      codigo = 3
    }
  }
  if (codigo === 0) linhas.push(`${dns.criadas.filter((entrada) => !entrada.removida).length} entrada(s) em dns.criadas; desfazer com existing-domain cleanup`)
  sessao.dizer(linhas.join('\n'))
  return codigo
}

// Resumo de resposta para a saída: nunca chave privada (campo com "priv",
// "secret", senha, PEM privado, texto acima de 300 caracteres ou com cara de
// base64 longo vira <omitida>, salvo `publicKey` e valores `v=DKIM1`); texto
// longo truncado.
function resumoSeguro(valor, campo = '') {
  if (typeof valor === 'string') {
    const publica = campo === 'publicKey' || valor.startsWith('v=DKIM1')
    if (/PRIVATE KEY/i.test(valor)) return '<omitida>'
    if (!publica && (valor.length > 300 || /^[A-Za-z0-9+/=\s]{200,}$/.test(valor))) return '<omitida>'
    return valor.length > 60 ? `${valor.slice(0, 40)}…(${valor.length})` : valor
  }
  if (Array.isArray(valor)) return valor.map((item) => resumoSeguro(item, campo))
  if (valor && typeof valor === 'object') {
    return Object.fromEntries(Object.entries(valor).map(([chave, item]) => [chave, /priv|secret|senha|password/i.test(chave) ? '<omitida>' : resumoSeguro(item, chave)]))
  }
  return valor
}

// `existing-domain dns-check` (só leitura, não grava): validação de SPF/DKIM na
// Skymail e o diff da zona contra a linha de base.
async function conferirDnsExistente(sessao) {
  const { manifesto, cliente } = sessao
  const registro = registroDominioExistente(manifesto, sessao.instante)
  const linhas = [`dns-check ${DOMINIO_EXISTENTE}:`]
  for (const [rotulo, caminho] of [
    ['SPF', `/smtp-out/${DOMINIO_EXISTENTE}/spf`],
    ['DKIM', `/smtp-out/${DOMINIO_EXISTENTE}/dkim`],
    [`DKIM ${SELETOR_DKIM}`, `/smtp-out/dkim/${DOMINIO_EXISTENTE}/${SELETOR_DKIM}`]
  ]) {
    const resposta = await cliente.requisitar('GET', caminho)
    linhas.push(`  ${rotulo}: HTTP ${resposta.status} ${JSON.stringify(resumoSeguro(resposta.corpo?.data ?? resposta.corpo) ?? null).slice(0, 400)}`)
  }
  const entradas = await lerEntradasDns(cliente)
  const dns = registro.dns
  if (!dns?.linhaDeBase) {
    linhas.push(`  DNS: ${entradas.length} entrada(s); sem linha de base gravada (rode existing-domain dns-baseline)`)
    for (const entrada of entradas) linhas.push(`    ${descreverEntradaDns(entrada)}`)
    sessao.dizer(linhas.join('\n'))
    return 1
  }
  const diff = compararComLinhaDeBase(dns.linhaDeBase, entradas)
  const divergencias = divergenciasDaLinhaDeBase(diff)
  linhas.push(`  linha de base (${dns.linhaDeBase.length} entrada(s)): ${divergencias.length > 0 ? 'ALTERADA' : 'intacta'}`)
  for (const texto of divergencias) linhas.push(`    ${texto}`)
  const criadas = new Set((dns.criadas ?? []).filter((entrada) => !entrada.removida).map((entrada) => String(entrada.id)))
  const desconhecidas = diff.novas.filter((entrada) => !criadas.has(String(entrada.id)))
  linhas.push(`  fora da linha de base: ${diff.novas.length} (${diff.novas.length - desconhecidas.length} de dns.criadas, ${desconhecidas.length} desconhecida(s))`)
  for (const entrada of diff.novas) {
    linhas.push(`    ${criadas.has(String(entrada.id)) ? 'criada' : 'DESCONHECIDA'}: ${descreverEntradaDns(entrada)} ${resumoSeguro(String(entrada.value ?? ''))}`)
  }
  sessao.dizer(linhas.join('\n'))
  return divergencias.length > 0 || desconhecidas.length > 0 ? 1 : 0
}

// `cleanup`: primeiro a caixa do modo domínio existente (sessão e lista branca
// próprias), depois o poc48. Sai ≠ 0 se qualquer uma deixar pendência.
async function limparTudo(sessao) {
  const existente = await limparDominioExistente(sessao.abrirOutra('existing-domain cleanup'))
  const poc = await limpar(sessao)
  return Math.max(existente, poc)
}

// `password <mailbox>`: só num terminal (o orquestrador nunca o roda); grava a
// senha atual num arquivo 600 da pasta de estado e imprime só o caminho.
function mostrarSenha({ posicionais, pasta, tty, escreverSaida }) {
  if (!tty) throw new ErroDeTrava('password só roda num terminal (TTY), pelo responsável')
  const manifesto = lerManifesto(pasta)
  const endereco = posicionais[0]
  const caixa = PADRAO_CAIXA_EXISTENTE.test(endereco ?? '') ? caixaDoDominioExistente(manifesto, endereco) : caixaDoManifesto(manifesto, endereco)
  if (!caixa.senha) throw new ErroDeTrava(`caixa ${caixa.endereco} sem senha no manifesto`)
  const arquivo = join(pasta, `password-${caixa.endereco}.txt`)
  gravarPrivado(arquivo, `${caixa.senha}\n`)
  escreverSaida(`${arquivo}\n`)
  return 0
}

function arquivosDoDiff(executarGit) {
  const raiz = executarGit(['rev-parse', '--show-toplevel']).trim()
  return executarGit(['diff', '--name-only', 'origin/develop...HEAD'])
    .split('\n')
    .filter(Boolean)
    .map((caminho) => join(raiz, caminho))
}

function contarOcorrencias(texto, valor) {
  let total = 0
  for (let indice = texto.indexOf(valor); indice !== -1; indice = texto.indexOf(valor, indice + valor.length)) total++
  return total
}

// Valores procurados: os do arquivo de credenciais (lidos por este processo,
// inclusive o CNPJ do `poc48`), os `jti` emitidos e os JWT derivados deles, e
// as senhas de caixa do manifesto (atuais, anteriores e pendentes).
function valoresProcurados(ambiente, manifesto) {
  const valores = [...VARIAVEIS_SECRETAS, ...VARIAVEIS_SECRETAS_OPCIONAIS].map((nome) => ambiente[nome]).filter((valor) => valor && valor.length >= 3)
  valores.push(...formasDoDocumento(ambiente.CITMAIL_POC_TAX_NUMBER))
  for (const jti of manifesto.jtisEmitidos ?? []) {
    valores.push(jti)
    if (ambiente.CITMAIL_PRIVATE_KEY) valores.push(gerarToken(jti, ambiente.CITMAIL_PRIVATE_KEY))
  }
  for (const caixa of todasAsCaixas(manifesto)) {
    for (const senha of [caixa.senha, caixa.senhaPendente, ...(caixa.senhasAnteriores ?? [])]) if (senha) valores.push(senha)
  }
  return [...new Set(valores.flatMap((valor) => [valor, encodeURIComponent(valor), JSON.stringify(valor).slice(1, -1)]))]
}

// `check-secrets [arquivo...]`: procura os valores secretos nos arquivos do
// diff contra origin/develop e nos passados; imprime só contagens.
export function verificarSegredos({ posicionais, ambiente, pasta, executarGit, escreverSaida }) {
  const faltando = VARIAVEIS_SECRETAS.filter((nome) => !ambiente[nome])
  if (faltando.length > 0) throw new ErroDeTrava(`variáveis ausentes: ${faltando.join(', ')} (rode com --env-file)`)
  const valores = valoresProcurados(ambiente, existsSync(join(pasta, 'manifesto.json')) ? lerManifesto(pasta) : {})

  const arquivos = [...new Set([...arquivosDoDiff(executarGit), ...posicionais.map((caminho) => resolve(caminho))])]
  let verificados = 0
  let ocorrencias = 0
  let comOcorrencia = 0
  for (const arquivo of arquivos) {
    if (!existsSync(arquivo) || !statSync(arquivo).isFile()) continue
    const texto = readFileSync(arquivo, 'utf8')
    verificados++
    const noArquivo = valores.reduce((soma, valor) => soma + contarOcorrencias(texto, valor), 0)
    if (noArquivo > 0) comOcorrencia++
    ocorrencias += noArquivo
  }
  escreverSaida(`${verificados} arquivo(s) verificado(s), ${ocorrencias} ocorrência(s) em ${comOcorrencia} arquivo(s)\n`)
  return ocorrencias === 0 ? 0 : 1
}

// stderr capturado (vai na mensagem do erro), nunca no terminal: fora de
// repositório, `git -C` reclama "fatal: not a git repository" e isso é o caso OK.
export function executarGitReal(argumentos) {
  return execFileSync('git', argumentos, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

const ACOES = {
  'create-client': criarClientePoc,
  'purchase-license': comprarLicenca,
  'create-domain': criarDominio,
  'verify-ownership': verificarPosse,
  'create-mailbox': criarCaixa,
  'change-password': trocarSenha,
  suspend: mudarStatus,
  reactivate: mudarStatus,
  'change-quota': trocarCota,
  feature: mudarFeature,
  'delete-mailbox': excluirCaixa,
  'block-client': bloquearCliente,
  'unblock-client': desbloquearCliente,
  status: mostrarStatus,
  'inspect-domain': inspecionarDominio,
  cleanup: limparTudo,
  'existing-domain create-mailbox': criarCaixaExistente,
  'existing-domain change-password': trocarSenhaExistente,
  'existing-domain suspend': mudarStatusExistente,
  'existing-domain reactivate': mudarStatusExistente,
  'existing-domain delete-mailbox': excluirCaixaExistente,
  'existing-domain status': mostrarStatusExistente,
  'existing-domain cleanup': (sessao) => limparDominioExistente(sessao),
  'existing-domain dns-baseline': linhaDeBaseDns,
  'existing-domain dns-setup': configurarDnsExistente,
  'existing-domain dns-check': conferirDnsExistente,
  'existing-domain addons': addonsExistente
}

export async function executar(argumentos, {
  ambiente = process.env,
  fetch = globalThis.fetch,
  agora = Date.now,
  dormir,
  executarGit = executarGitReal,
  tty = process.stdout.isTTY === true,
  processoDaPoc: processoDaPocInjetado = processoDaPoc,
  escreverSaida = (texto) => process.stdout.write(texto)
} = {}) {
  recusarSegredoEmArgumento(argumentos)
  const [subcomando, ...resto] = argumentos
  if (!SUBCOMANDOS.includes(subcomando)) {
    throw new ErroDeTrava(`subcomando desconhecido: ${subcomando ?? '(nenhum)'}; disponíveis: ${SUBCOMANDOS.join(', ')}`)
  }
  const lidos = lerOpcoes(resto)
  const { opcoes } = lidos
  let { posicionais } = lidos
  // `existing-domain <ação> ...`: o subcomando efetivo é "existing-domain <ação>".
  let efetivo = subcomando
  if (subcomando === 'existing-domain') {
    efetivo = `existing-domain ${posicionais[0] ?? ''}`
    if (!SUBCOMANDOS_DOMINIO_EXISTENTE.includes(efetivo)) {
      throw new ErroDeTrava(`existing-domain: ação desconhecida: ${posicionais[0] ?? '(nenhuma)'}; disponíveis: ${SUBCOMANDOS_DOMINIO_EXISTENTE.map((nome) => nome.split(' ')[1]).join(', ')}`)
    }
    posicionais = posicionais.slice(1)
  }
  if (ESCRITAS.includes(efetivo) && opcoes.confirm !== hojeLocal(agora())) {
    throw new ErroDeTrava(`${efetivo} escreve na conta real: exige --confirm=${hojeLocal(agora())} (data de hoje) e a autorização do responsável`)
  }
  exigirPastaForaDoRepositorio(pastaEstado(ambiente), executarGit)
  const pasta = prepararPasta(pastaEstado(ambiente))
  if (subcomando === 'check-secrets') return verificarSegredos({ posicionais, ambiente, pasta, executarGit, escreverSaida })
  if (subcomando === 'password') return mostrarSenha({ posicionais, pasta, tty, escreverSaida })
  const destravar = travarExecucao(pasta, { ehDaPoc: processoDaPocInjetado })
  try {
    if (subcomando === 'dry-run') return await dryRun({ opcoes, ambiente, pasta, fetch, agora, dormir, escreverSaida })
    const sessao = abrirSessao(efetivo, { pasta, ambiente, fetch, agora, dormir, escreverSaida })
    try {
      return await ACOES[efetivo](sessao, { posicionais, opcoes, ambiente })
    } finally {
      if (!SO_LEITURA.includes(efetivo)) sessao.salvar()
    }
  } finally {
    destravar()
  }
}
