import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { BASE_PADRAO, criarCliente } from './cliente.js'
import { gerarToken } from './jwt.js'
import { redigir, VARIAVEIS_SECRETAS } from './redacao.js'
import { DOMINIO_TESTE, ErroDeTrava, licencaSobrando, recusarSegredoEmArgumento, verificarRequisicao } from './travas.js'

// Subcomandos da PoC Skymail (CIT-48, passo 1a): `dry-run` (só leituras) e
// `check-secrets`. Os de escrita, `cleanup` e `password` são do passo 1c.

export const SUBCOMANDOS = ['dry-run', 'check-secrets']
const BASE_SEM_V1 = BASE_PADRAO.replace(/\/v1$/, '')

export function pastaEstado(ambiente = process.env) {
  return ambiente.CITMAIL_POC_ESTADO ?? join(homedir(), '.local', 'state', 'citmail', 'poc48')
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

export function gravarManifesto(pasta, manifesto) {
  gravarPrivado(join(pasta, 'manifesto.json'), `${JSON.stringify(manifesto, null, 2)}\n`)
}

// Log de execução: uma linha por chamada, já redigida, com ids reais trocados por marcadores.
function abrirLog(pasta, agora) {
  const arquivo = join(pasta, `execucao-${new Date(agora()).toISOString().replace(/[:.]/g, '-')}.log`)
  gravarPrivado(arquivo, '')
  const marcadores = new Map()
  const marcar = (texto) => {
    let saida = texto
    for (const [valor, marcador] of marcadores) saida = saida.split(valor).join(marcador)
    return saida
  }
  return {
    arquivo,
    marcar,
    marcador(valor, nome) {
      if (valor !== undefined && valor !== null && String(valor) !== '') marcadores.set(String(valor), nome)
    },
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

function produtosDe(resposta) {
  if (resposta.status !== 200 || !Array.isArray(resposta.corpo?.data)) return null
  return resposta.corpo.data.map(({ productId, name, amount, total }) => ({ productId, name, amount, total }))
}

function leitura(resposta) {
  return { status: resposta.status, corpo: resposta.status === 200 ? resposta.corpo : null }
}

// `dry-run`: login (descobre se a base responde com ou sem /v1), estoque de licenças
// da revenda, licenças do `poc48` (só se o id já estiver no manifesto), features,
// leituras do domínio de teste (só se o manifesto registra o domínio) e extratos
// auxiliares. Grava a fotografia no manifesto. Nunca chama GET /client.
export async function dryRun({ opcoes, ambiente, pasta, fetch, agora, dormir, escreverSaida }) {
  const manifesto = lerManifesto(pasta)
  // id da revenda: --revenda, ou ID_CLIENTE (no arquivo de credenciais ou no ambiente), ou o manifesto
  const revenda = opcoes.revenda ?? process.env.ID_CLIENTE ?? manifesto.revenda?.clientId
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
      autorizar: (metodo, caminho, corpo) => verificarRequisicao('dry-run', metodo, caminho, corpo),
      registrar: ({ metodo, caminho, status, ms, resumo }) => log.escrever(`${metodo} ${caminho} ${status} ${ms}ms ${resumo}`)
    })

  let base = manifesto.base ?? BASE_PADRAO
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
  gravarManifesto(pasta, manifesto)

  const semanticaConfirmada = manifesto.semanticaLicencaConfirmada === true
  const linhas = [`base: ${base === BASE_PADRAO ? 'com /v1' : 'sem /v1'}`]
  linhas.push(`semântica de amount/total confirmada: ${semanticaConfirmada ? 'sim' : 'não (toda criação é recusada)'}`)
  linhas.push('licenças da revenda (productId | nome | amount | total | sobrando):')
  for (const produto of fotografia.licencasRevenda ?? []) {
    const { sobrando, motivo } = licencaSobrando(fotografia.licencasRevenda, produto.productId, { semanticaConfirmada })
    linhas.push(`  ${produto.productId} | ${produto.name} | ${produto.amount} | ${produto.total} | ${sobrando ? 'sim' : `não (${motivo})`}`)
  }
  if (!fotografia.licencasRevenda) linhas.push('  (leitura falhou; ver log)')
  linhas.push(`features da revenda: HTTP ${fotografia.featuresRevenda.status}`)
  linhas.push(`extratos: billing HTTP ${fotografia.extratos.cobrancasCloud.status}, período aberto HTTP ${fotografia.extratos.periodoAberto.status}`)
  linhas.push(`manifesto e log em ${pasta}`)
  escreverSaida(`${log.marcar(linhas.join('\n'))}\n`)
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

// Valores procurados: os do arquivo de credenciais (lidos por este processo),
// os `jti` emitidos e os JWT derivados deles, e senhas de caixa do manifesto.
function valoresProcurados(ambiente, manifesto) {
  const valores = VARIAVEIS_SECRETAS.map((nome) => ambiente[nome]).filter((valor) => valor && valor.length >= 3)
  for (const jti of manifesto.jtisEmitidos ?? []) {
    valores.push(jti)
    if (ambiente.CITMAIL_PRIVATE_KEY) valores.push(gerarToken(jti, ambiente.CITMAIL_PRIVATE_KEY))
  }
  for (const caixa of manifesto.caixas ?? []) if (caixa.senha) valores.push(caixa.senha)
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

function executarGitReal(argumentos) {
  return execFileSync('git', argumentos, { encoding: 'utf8' })
}

export async function executar(argumentos, {
  ambiente = process.env,
  fetch = globalThis.fetch,
  agora = Date.now,
  dormir,
  executarGit = executarGitReal,
  escreverSaida = (texto) => process.stdout.write(texto)
} = {}) {
  recusarSegredoEmArgumento(argumentos)
  const [subcomando, ...resto] = argumentos
  if (!SUBCOMANDOS.includes(subcomando)) {
    throw new ErroDeTrava(`subcomando desconhecido: ${subcomando ?? '(nenhum)'}; disponíveis: ${SUBCOMANDOS.join(', ')}`)
  }
  const { opcoes, posicionais } = lerOpcoes(resto)
  const pasta = prepararPasta(pastaEstado(ambiente))
  if (subcomando === 'dry-run') return dryRun({ opcoes, ambiente, pasta, fetch, agora, dormir, escreverSaida })
  return verificarSegredos({ posicionais, ambiente, pasta, executarGit, escreverSaida })
}
