// Teste de carga local do painel (CIT-97): 100 usuários virtuais contra a API no loopback, com o Asaas
// trocado por um stub. Subcomandos: seed, stub-asaas, run, cleanup e mediana (ver README.md desta pasta).
// Sem dependência nova: `fetch` nativo e `node:perf_hooks`. As funções puras ficam exportadas para
// `test/carga.test.js`; o resto só roda quando o arquivo é executado direto.
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { parse as lerUrlPg } from 'pg-connection-string'
import { ehModuloPrincipal } from '../src/cli/principal.js'
import { LIMITES } from '../src/limite/limitador.js'

const PASTA = dirname(fileURLToPath(import.meta.url))
const ARQUIVO_CREDENCIAIS = join(PASTA, '.credenciais.json')
const PASTA_RESULTADOS = join(PASTA, 'resultados')
const ROTAS = ['login', 'sessao', 'resumo', 'caixas', 'faturas']
const STATUS_ESPERADO = { login: 204, sessao: 200, resumo: 200, caixas: 200, faturas: 200 }
const HOSTS_LOOPBACK = ['127.0.0.1', 'localhost', '::1', '[::1]']
const LIMITE_P95_MS = 2000
const LIMITE_ERRO = 0.01
const TIMEOUT_MS = 10000
const BANCO_CARGA = 'citmail_carga'
const PREFIXO_REDIS_CARGA = 'carga'
const ID_ASSINATURA = /^[A-Za-z0-9_]{1,64}$/

/** Percentil por posição (nearest-rank) de uma lista de números; lista vazia → null. */
export function percentil(valores, p) {
  if (valores.length === 0) return null
  const ordenados = [...valores].sort((a, b) => a - b)
  const posicao = Math.max(1, Math.ceil((p / 100) * ordenados.length))
  return ordenados[posicao - 1]
}

/**
 * Máximo de chamadas por conta no roteiro, comparado a `LIMITES.<rota>.conta`. Recusa (lança) se algum
 * passar do limite: nesse caso o 429 seria do script, não da API. `faturasACada`: `faturas` a cada N iterações.
 */
export function conferirOrcamento({ duracao, pausaMin, faturasACada = 2 }) {
  const iteracoes = Math.ceil(duracao / pausaMin) + 1
  const maximos = { resumo: iteracoes, caixas: iteracoes, faturas: Math.ceil(iteracoes / faturasACada) }
  for (const [rota, maximo] of Object.entries(maximos)) {
    const limite = LIMITES[rota].conta
    if (maximo > limite) throw new Error(`orçamento do limitador estourado em ${rota}: ${maximo} chamadas por conta, limite ${limite}`)
  }
  return maximos
}

function hostEhLoopback(url) {
  try {
    return HOSTS_LOOPBACK.includes(new URL(url).hostname)
  } catch {
    return false
  }
}

/** Host efetivo e banco da URL do Postgres, lidos como o `pg` lê (`pg-connection-string`); inválida → null. */
function destinoPg(url) {
  try {
    const { host, database } = lerUrlPg(url)
    return { host: host ?? '', database }
  } catch {
    return null
  }
}

/**
 * Recusa (lança) destino fora do que a carga pode tocar: `--base-url` e `DATABASE_URL` no loopback, banco
 * `citmail_carga`, sem `host`/`hostaddr` na query, `NODE_ENV` diferente de production e prefixo do Redis
 * começando com `carga`. Todos opcionais.
 */
export function validarDestino({ baseUrl, databaseUrl, filaPrefixo, nodeEnv = process.env.NODE_ENV } = {}) {
  if (nodeEnv === 'production') throw new Error('NODE_ENV=production recusado')
  if (baseUrl !== undefined && !hostEhLoopback(baseUrl)) throw new Error('--base-url recusada: só o loopback é aceito')
  if (databaseUrl !== undefined) {
    let consulta
    try {
      consulta = new URL(databaseUrl).searchParams
    } catch {
      throw new Error('DATABASE_URL recusada: URL inválida')
    }
    if (consulta.has('host') || consulta.has('hostaddr')) throw new Error('DATABASE_URL recusada: host/hostaddr na query')
    const destino = destinoPg(databaseUrl)
    if (!destino || !HOSTS_LOOPBACK.includes(destino.host)) throw new Error('DATABASE_URL recusada: só o loopback é aceito')
    if (destino.database !== BANCO_CARGA) throw new Error(`DATABASE_URL recusada: o banco precisa ser ${BANCO_CARGA}`)
  }
  if (filaPrefixo !== undefined && !filaPrefixo.startsWith(PREFIXO_REDIS_CARGA)) {
    throw new Error(`FILA_PREFIXO recusado: precisa começar com "${PREFIXO_REDIS_CARGA}"`)
  }
}

/** Corpo da lista de pagamentos do stub para a assinatura `id`; `status` filtra os itens. Valores fictícios. */
export function corpoStubPagamentos(id, status) {
  const modelo = (n, estado, criada, vencimento, pagoEm) => ({
    object: 'payment',
    id: `pay_carga_${id}_${n}`,
    subscription: id,
    status: estado,
    value: 32.0,
    dateCreated: criada,
    dueDate: vencimento,
    paymentDate: pagoEm,
    deleted: false,
    invoiceUrl: `https://sandbox.asaas.com/i/carga${n}`,
    bankSlipUrl: null,
    transactionReceiptUrl: null
  })
  const todos = [
    modelo(1, 'RECEIVED', '2026-10-01', '2026-10-10', '2026-10-08'),
    modelo(2, 'OVERDUE', '2026-11-01', '2026-11-10', null),
    modelo(3, 'PENDING', '2026-12-01', '2027-01-10', null)
  ]
  const data = status === undefined ? todos : todos.filter((item) => item.status === status)
  return { object: 'list', hasMore: false, totalCount: data.length, limit: 100, offset: 0, data }
}

function lerArgumentos(argv) {
  const opcoes = {}
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error(`argumento inesperado: ${argv[i]}`)
    const nome = argv[i].slice(2)
    const proximo = argv[i + 1]
    if (proximo === undefined || proximo.startsWith('--')) opcoes[nome] = true
    else {
      opcoes[nome] = proximo
      i++
    }
  }
  return opcoes
}

function numero(opcoes, nome, padrao) {
  if (opcoes[nome] === undefined) return padrao
  const valor = Number(opcoes[nome])
  if (!Number.isFinite(valor) || valor < 0) throw new Error(`--${nome} inválida`)
  return valor
}

function emailDe(n) {
  return `carga-${String(n).padStart(3, '0')}@exemplo.invalid`
}

function exigirEnv(nome) {
  const valor = (process.env[nome] ?? '').trim()
  if (!valor) throw new Error(`${nome} não definida`)
  return valor
}

async function abrirPg() {
  const databaseUrl = exigirEnv('DATABASE_URL')
  validarDestino({ databaseUrl })
  const { default: pg } = await import('pg')
  const cliente = new pg.Client({ connectionString: databaseUrl })
  await cliente.connect()
  return cliente
}

async function seed(opcoes) {
  const usuarios = numero(opcoes, 'usuarios', 100)
  if (!Number.isInteger(usuarios) || usuarios < 1 || usuarios > 250) throw new Error('--usuarios inválida: use de 1 a 250')
  const { gerarHashSenha } = await import('../src/painel/senha.js')
  const senha = randomBytes(18).toString('base64url')
  const senhaHash = await gerarHashSenha(senha)
  const banco = await abrirPg()
  try {
    await apagarLinhas(banco)
    await banco.query('BEGIN')
    for (let n = 1; n <= usuarios; n++) {
      const email = emailDe(n)
      const sufixo = String(n).padStart(3, '0')
      const { rows: [cliente] } = await banco.query(
        `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
         VALUES ('fisica', $1, 'Titular Carga', $2, '11999990000') RETURNING id`,
        [String(40000000000 + n), email]
      )
      await banco.query(
        `INSERT INTO conta_titular (cliente_id, email, estado, senha_hash, senha_definida_em)
         VALUES ($1, $2, 'ativa', $3, now())`,
        [cliente.id, email, senhaHash]
      )
      const itens = { itens: [{ tipo: 'conta', chave: '5gb', quantidade: 2 }], avulsos: [] }
      const { rows: [pedido] } = await banco.query(
        `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, ciclo, itens, total_centavos,
                             versao_tabela_precos, contato_nome, contato_email, contato_telefone, aceite_em,
                             versao_termos, versao_privacidade, ip_aceite)
         VALUES ($1, gen_random_uuid(), repeat('a', 64), 'ativo', 'mensal', $2::jsonb, 4990,
                 '2026-01-01.1', 'Titular Carga', 'titular@exemplo.invalid', '11999990000', now(), '0.1', 'p1', '127.0.0.1')
         RETURNING id`,
        [cliente.id, JSON.stringify(itens)]
      )
      await banco.query(
        "INSERT INTO pedido_dominio (pedido_id, nome, tipo, papel) VALUES ($1, $2, 'novo', 'principal')",
        [pedido.id, `carga-${sufixo}.com.br`]
      )
      for (const [tipo, ciclo, sufixoId] of [['contas', 'mensal', 'c'], ['dominios', 'anual', 'd']]) {
        await banco.query(
          `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, estado, asaas_assinatura_id)
           VALUES ($1, $2, $3, $4, 3200, 'ativa', $5)`,
          [pedido.id, cliente.id, tipo, ciclo, `sub_carga_${sufixo}_${sufixoId}`]
        )
      }
    }
    await banco.query('COMMIT')
  } catch (erro) {
    await banco.query('ROLLBACK').catch(() => {})
    throw erro
  } finally {
    await banco.end()
  }
  writeFileSync(ARQUIVO_CREDENCIAIS, JSON.stringify({ usuarios, senha }), { mode: 0o600 })
  chmodSync(ARQUIVO_CREDENCIAIS, 0o600)
  console.log(`seed: ${usuarios} contas ${emailDe(1)} ... ${emailDe(usuarios)}; credenciais em api/carga/.credenciais.json`)
}

// Só as linhas `carga-%`: assinatura, domínios e pedidos antes do cliente (as contas saem com ele).
async function apagarLinhas(banco) {
  await banco.query('BEGIN')
  try {
    const filtro = "SELECT id FROM cliente WHERE email LIKE 'carga-%@exemplo.invalid'"
    await banco.query(`DELETE FROM assinatura WHERE cliente_id IN (${filtro})`)
    await banco.query(`DELETE FROM pedido_dominio WHERE pedido_id IN (SELECT id FROM pedido WHERE cliente_id IN (${filtro}))`)
    await banco.query(`DELETE FROM pedido WHERE cliente_id IN (${filtro})`)
    await banco.query(`DELETE FROM conta_titular WHERE cliente_id IN (${filtro})`)
    await banco.query(`DELETE FROM cliente WHERE id IN (${filtro})`)
    await banco.query('COMMIT')
  } catch (erro) {
    await banco.query('ROLLBACK').catch(() => {})
    throw erro
  }
}

async function limparRedis() {
  const url = exigirEnv('REDIS_URL')
  const prefixo = (process.env.FILA_PREFIXO ?? '').trim()
  validarDestino({ baseUrl: url, filaPrefixo: prefixo })
  const { Redis } = await import('ioredis')
  const redis = new Redis(url)
  let apagadas = 0
  try {
    for (const padrao of [`${prefixo}:sessao*`, `${prefixo}:limite:*`]) {
      const chaves = []
      for await (const lote of redis.scanStream({ match: padrao, count: 200 })) chaves.push(...lote)
      if (chaves.length > 0) apagadas += await redis.del(...chaves)
    }
  } finally {
    redis.disconnect()
  }
  return apagadas
}

async function cleanup(opcoes) {
  if (opcoes['so-redis'] !== true) {
    const banco = await abrirPg()
    try {
      await apagarLinhas(banco)
    } finally {
      await banco.end()
    }
    console.log('cleanup: linhas carga-% apagadas do banco')
  }
  console.log(`cleanup: ${await limparRedis()} chaves apagadas do Redis`)
}

function stubAsaas(opcoes) {
  const porta = numero(opcoes, 'porta', 3299)
  const atraso = numero(opcoes, 'atraso', 150)
  let chamadas = 0
  const servidor = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
    const casou = /^\/subscriptions\/([^/]+)\/payments$/.exec(pathname)
    if (req.method !== 'GET' || !casou || !ID_ASSINATURA.test(casou[1])) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"errors":[]}')
      return
    }
    chamadas++
    const corpo = JSON.stringify(corpoStubPagamentos(casou[1], searchParams.get('status') ?? undefined))
    setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end(corpo), atraso)
  })
  // SIGUSR2 imprime e zera a contagem (uma por rodada); SIGTERM/SIGINT imprimem o total e encerram.
  process.on('SIGUSR2', () => {
    console.log(JSON.stringify({ chamadas }))
    chamadas = 0
  })
  const encerrar = () => {
    console.log(JSON.stringify({ chamadasFinal: chamadas }))
    servidor.close(() => process.exit(0))
    servidor.closeAllConnections()
  }
  process.on('SIGTERM', encerrar)
  process.on('SIGINT', encerrar)
  servidor.listen(porta, '127.0.0.1', () => console.log(`stub-asaas em http://127.0.0.1:${porta} (atraso ${atraso} ms)`))
}

function estatisticas(amostras, segundos) {
  const tempos = amostras.map((a) => a.ms)
  const erros = {}
  for (const a of amostras) if (a.erro) erros[a.erro] = (erros[a.erro] ?? 0) + 1
  const totalErros = Object.values(erros).reduce((soma, n) => soma + n, 0)
  const arredondar = (v) => (v === null ? null : Math.round(v))
  return {
    n: amostras.length,
    p50: arredondar(percentil(tempos, 50)),
    p95: arredondar(percentil(tempos, 95)),
    p99: arredondar(percentil(tempos, 99)),
    max: arredondar(tempos.length ? Math.max(...tempos) : null),
    erros,
    totalErros,
    taxaErro: amostras.length ? totalErros / amostras.length : 0,
    reqPorSegundo: Number((amostras.length / segundos).toFixed(2))
  }
}

async function chamar(baseUrl, origem, rota, caminho, usuario, amostras) {
  const inicio = performance.now()
  let erro = null
  let resposta = null
  try {
    resposta = await fetch(`${baseUrl}${caminho}`, {
      method: rota === 'login' ? 'POST' : 'GET',
      headers: {
        'x-forwarded-for': usuario.ip,
        ...(rota === 'login' ? { origin: origem, 'content-type': 'application/json' } : { cookie: usuario.cookie })
      },
      body: rota === 'login' ? JSON.stringify({ email: usuario.email, senha: usuario.senha }) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    await resposta.arrayBuffer()
    if (resposta.status !== STATUS_ESPERADO[rota]) {
      erro = resposta.status === 429 ? '429' : resposta.status >= 500 ? '5xx' : `status_${resposta.status}`
    }
  } catch (e) {
    erro = e.name === 'TimeoutError' ? 'timeout' : 'rede'
  }
  amostras.push({ rota, ms: performance.now() - inicio, erro })
  return erro === null ? resposta : null
}

const dormir = (ms) => new Promise((resolver) => setTimeout(resolver, ms))

async function usuarioVirtual(n, parametros, amostras) {
  const { baseUrl, origem, rampa, usuarios, duracao, pausaMin, pausaMax, senha } = parametros
  const usuario = { email: emailDe(n), senha, ip: `198.51.100.${n}`, cookie: null }
  await dormir((rampa * 1000 * (n - 1)) / usuarios)
  const resposta = await chamar(baseUrl, origem, 'login', '/api/painel/login', usuario, amostras)
  if (!resposta) return
  usuario.cookie = (resposta.headers.getSetCookie()[0] ?? '').split(';')[0]
  const fim = performance.now() + duracao * 1000
  for (let iteracao = 1; performance.now() < fim; iteracao++) {
    await chamar(baseUrl, origem, 'sessao', '/api/painel/sessao', usuario, amostras)
    await chamar(baseUrl, origem, 'resumo', '/api/painel/resumo', usuario, amostras)
    await chamar(baseUrl, origem, 'caixas', '/api/painel/caixas', usuario, amostras)
    if (iteracao % 2 === 1) await chamar(baseUrl, origem, 'faturas', '/api/painel/faturas', usuario, amostras)
    await dormir((pausaMin + Math.random() * (pausaMax - pausaMin)) * 1000)
  }
}

/** Veredito das metas (p95 < 2 s e erro < 1% por rota, erro total < 1%); compartilhado por `run` e `mediana`. */
function julgar(rotas, total) {
  const reprovadas = ROTAS.filter((r) => rotas[r].n > 0 && (rotas[r].p95 >= LIMITE_P95_MS || rotas[r].taxaErro >= LIMITE_ERRO))
  return { reprovadas, veredito: reprovadas.length === 0 && total.taxaErro < LIMITE_ERRO ? 'APROVADO' : 'REPROVADO' }
}

async function run(opcoes) {
  const baseUrl = String(opcoes['base-url'] ?? 'http://127.0.0.1:3200')
  validarDestino({ baseUrl })
  const rajada = opcoes.rajada === true
  const parametros = {
    baseUrl,
    origem: String(opcoes.origem ?? 'http://127.0.0.1:4200'),
    usuarios: numero(opcoes, 'usuarios', 100),
    rampa: rajada ? 0 : numero(opcoes, 'rampa', 30),
    duracao: rajada ? 0 : numero(opcoes, 'duracao', 120),
    pausaMin: numero(opcoes, 'pausa-min', 8),
    pausaMax: numero(opcoes, 'pausa-max', 12),
    rajada
  }
  if (parametros.pausaMax < parametros.pausaMin) throw new Error('--pausa-max menor que --pausa-min')
  if (!rajada) parametros.orcamento = conferirOrcamento(parametros)
  if (!existsSync(ARQUIVO_CREDENCIAIS)) throw new Error('credenciais ausentes: rode o subcomando seed antes')
  const credenciais = JSON.parse(readFileSync(ARQUIVO_CREDENCIAIS, 'utf8'))
  if (parametros.usuarios > credenciais.usuarios) throw new Error('--usuarios maior que o semeado')
  parametros.senha = credenciais.senha

  const amostras = []
  const inicio = performance.now()
  await Promise.all(Array.from({ length: parametros.usuarios }, (_, i) => usuarioVirtual(i + 1, parametros, amostras)))
  const segundos = (performance.now() - inicio) / 1000

  const { senha: _descartada, ...publicos } = parametros
  const rotas = {}
  for (const rota of ROTAS) rotas[rota] = estatisticas(amostras.filter((a) => a.rota === rota), segundos)
  const total = estatisticas(amostras, segundos)
  const { reprovadas, veredito } = julgar(rotas, total)
  const resultado = {
    data: new Date().toISOString(),
    maquina: { cpus: os.cpus().length, modelo: os.cpus()[0]?.model, memoriaMb: Math.round(os.totalmem() / 1048576) },
    parametros: publicos, segundos: Number(segundos.toFixed(1)), rotas, total, reprovadas, veredito
  }
  mkdirSync(PASTA_RESULTADOS, { recursive: true })
  const arquivo = join(PASTA_RESULTADOS, `${resultado.data.replace(/[:.]/g, '-')}${rajada ? '-rajada' : ''}.json`)
  writeFileSync(arquivo, JSON.stringify(resultado, null, 2))

  console.log(`rota      n     p50    p95    p99    max  erros`)
  for (const rota of ROTAS) {
    const e = rotas[rota]
    console.log(`${rota.padEnd(8)} ${String(e.n).padStart(4)} ${String(e.p50).padStart(6)} ${String(e.p95).padStart(6)} ${String(e.p99).padStart(6)} ${String(e.max).padStart(6)}  ${e.totalErros} ${JSON.stringify(e.erros)}`)
  }
  console.log(`total: n=${total.n} erros=${total.totalErros} (${(total.taxaErro * 100).toFixed(2)}%) ${total.reqPorSegundo} req/s em ${resultado.segundos} s`)
  console.log(`rotas fora da meta: ${reprovadas.join(', ') || 'nenhuma'}`)
  console.log(`veredito: ${veredito}`)
  console.log(`resultado: ${arquivo}`)
}

// Mediana por rota (p95, p99 e taxa de erro) de arquivos de `resultados/`.
function mediana(arquivos) {
  if (arquivos.length === 0) throw new Error('informe os arquivos JSON das rodadas')
  const rodadas = arquivos.map((a) => JSON.parse(readFileSync(a, 'utf8')))
  const med = (valores) => percentil(valores, 50)
  const rotas = {}
  for (const rota of ROTAS) {
    const dados = rodadas.map((r) => r.rotas[rota])
    rotas[rota] = { n: med(dados.map((d) => d.n)), p95: med(dados.map((d) => d.p95)), taxaErro: med(dados.map((d) => d.taxaErro)) }
    console.log(`${rota}: p50=${med(dados.map((d) => d.p50))} p95=${med(dados.map((d) => d.p95))} p99=${med(dados.map((d) => d.p99))} max=${med(dados.map((d) => d.max))} taxaErro=${(med(dados.map((d) => d.taxaErro)) * 100).toFixed(2)}%`)
  }
  const total = { taxaErro: med(rodadas.map((r) => r.total.taxaErro)) }
  console.log(`total: taxaErro=${(total.taxaErro * 100).toFixed(2)}%`)
  const { reprovadas, veredito } = julgar(rotas, total)
  console.log(`rotas fora da meta: ${reprovadas.join(', ') || 'nenhuma'}`)
  console.log(`veredito: ${veredito}`)
}

const AJUDA = `uso: node carga/carga.js <subcomando> [opções]
  seed [--usuarios 100]        semeia contas carga-NNN@exemplo.invalid (DATABASE_URL no loopback)
  stub-asaas [--porta 3299] [--atraso 150]   stub do Asaas em 127.0.0.1 (SIGUSR2 imprime e zera as chamadas)
  run [--base-url http://127.0.0.1:3200] [--rampa 30] [--duracao 120] [--pausa-min 8] [--pausa-max 12] [--rajada]
  cleanup [--so-redis]         apaga as linhas carga-% e as chaves de sessão e limite do Redis
  mediana <json...>            mediana por rota das rodadas em carga/resultados/`

async function principal() {
  const [subcomando, ...resto] = process.argv.slice(2)
  if (!subcomando || subcomando === '--help' || subcomando === 'help') return console.log(AJUDA)
  if (subcomando === 'mediana') return mediana(resto)
  const opcoes = lerArgumentos(resto)
  if (subcomando === 'seed') return seed(opcoes)
  if (subcomando === 'cleanup') return cleanup(opcoes)
  if (subcomando === 'run') return run(opcoes)
  if (subcomando === 'stub-asaas') return stubAsaas(opcoes)
  throw new Error(`subcomando desconhecido: ${subcomando}`)
}

if (ehModuloPrincipal(import.meta.url)) {
  principal().catch((erro) => {
    console.error(`erro: ${erro.message}`)
    process.exit(1)
  })
}
