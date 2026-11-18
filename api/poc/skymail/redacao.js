// Redação de log da PoC Skymail (CIT-48, CA8). `poc.js` chama `instalar()` antes
// de importar qualquer outro módulo: daí em diante, tudo o que sai por stdout,
// stderr, `console`, `uncaughtException` e `unhandledRejection` passa por
// `redigir`. Mascara Authorization, password, jti, token, senha, chave e
// taxNumber por nome, todo JWT e cada valor registrado (os do arquivo de
// credenciais, o CNPJ do `poc48` e os gerados, como as senhas das caixas).

export const MASCARA = '[redigido]'

// Variáveis do arquivo de credenciais (chmod 600) cujos valores nunca aparecem.
export const VARIAVEIS_SECRETAS = ['CITMAIL_ADMIN_USERNAME', 'CITMAIL_ADMIN_PASSWORD', 'CITMAIL_PRIVATE_KEY']
// Opcionais no mesmo arquivo: o CNPJ do `poc48`, usado só pelo `create-client`.
export const VARIAVEIS_SECRETAS_OPCIONAIS = ['CITMAIL_POC_TAX_NUMBER']

// Valores mais curtos que isso não entram: mascarar 1–2 caracteres apagaria o log inteiro.
const TAMANHO_MINIMO = 3

// Nome sensível seguido de `:` ou `=` (JSON, query string, cabeçalho, objeto inspecionado).
const CAMPO_SENSIVEL =
  /\b(authorization|password|passwd|jti|token|senha|private[_-]?key|chave|tax_?number)(\\?["']?\s*[:=]\s*\\?["']?)(bearer\s+)?([^\s"'\\&,;})\]]+)/gi
const JWT = /\beyJ[\w-]+\.[\w-]+\.[\w-]*/g

const segredos = new Set()
// Ids de cliente (revenda, poc48, dono) → marcador, como no log de execução: em
// stdout/stderr, inclusive nas mensagens de ErroDeApi e de lista branca.
const marcadores = new Map()
let instalado = false

function escaparRegex(texto) {
  return texto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Registra um valor para mascarar em toda saída, também nas formas codificadas
// em URL e escapadas em JSON (stack traces e corpos repetem o valor assim).
export function registrarSegredo(valor) {
  if (typeof valor !== 'string' || valor.length < TAMANHO_MINIMO) return
  segredos.add(valor)
  segredos.add(encodeURIComponent(valor))
  segredos.add(new URLSearchParams({ v: valor }).toString().slice(2))
  segredos.add(JSON.stringify(valor).slice(1, -1))
}

// CPF/CNPJ como veio, só dígitos e formatado (000.000.000-00 ou 00.000.000/0000-00).
export function formasDoDocumento(valor) {
  if (typeof valor !== 'string' || valor === '') return []
  const digitos = valor.replace(/\D/g, '')
  const formas = [valor, digitos]
  if (digitos.length === 14) formas.push(digitos.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5'))
  if (digitos.length === 11) formas.push(digitos.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4'))
  return [...new Set(formas)].filter((forma) => forma.length >= TAMANHO_MINIMO)
}

export function registrarMarcador(valor, marcador) {
  if (valor === undefined || valor === null || String(valor) === '') return
  marcadores.set(String(valor), marcador)
}

export function registrarSegredosDoAmbiente(ambiente = process.env) {
  for (const nome of VARIAVEIS_SECRETAS) registrarSegredo(ambiente[nome])
  for (const forma of formasDoDocumento(ambiente.CITMAIL_POC_TAX_NUMBER)) registrarSegredo(forma)
}

export function redigir(texto) {
  let saida = String(texto)
  // Valores mais longos primeiro, para um segredo que contém outro sair inteiro.
  for (const valor of [...segredos].sort((a, b) => b.length - a.length)) {
    saida = saida.replace(new RegExp(escaparRegex(valor), 'g'), MASCARA)
  }
  // Só o valor inteiro, não pedaço de outro número.
  for (const [valor, marcador] of marcadores) {
    saida = saida.replace(new RegExp(`(?<![A-Za-z0-9])${escaparRegex(valor)}(?![A-Za-z0-9])`, 'g'), marcador)
  }
  return saida
    .replace(JWT, MASCARA)
    .replace(CAMPO_SENSIVEL, (_trecho, nome, separador, bearer = '') => `${nome}${separador}${bearer}${MASCARA}`)
}

// Buffer de linha: só linhas completas são redigidas e escritas, para um segredo
// partido entre duas escritas não escapar; o resto sai na saída do processo.
function embrulharEscrita(fluxo, processo) {
  const escreverOriginal = fluxo.write.bind(fluxo)
  let pendente = ''
  fluxo.write = (pedaco, ...resto) => {
    const texto = Buffer.isBuffer(pedaco) || pedaco instanceof Uint8Array ? Buffer.from(pedaco).toString('utf8') : String(pedaco)
    pendente += texto
    const fim = pendente.lastIndexOf('\n')
    if (fim === -1) {
      const aoTerminar = resto.find((item) => typeof item === 'function')
      if (aoTerminar) queueMicrotask(() => aoTerminar())
      return true
    }
    const completo = pendente.slice(0, fim + 1)
    pendente = pendente.slice(fim + 1)
    return escreverOriginal(redigir(completo), ...resto)
  }
  processo.on('exit', () => {
    if (pendente) escreverOriginal(redigir(pendente))
    pendente = ''
  })
}

function descreverErro(erro) {
  return erro instanceof Error ? (erro.stack ?? `${erro.name}: ${erro.message}`) : String(erro)
}

// Instala a redação no processo atual (idempotente). Erro não tratado sai
// redigido em stderr e encerra com código 1, sem passar pelo handler padrão do
// Node, que imprimiria a stack crua.
export function instalar({ ambiente = process.env, processo = process } = {}) {
  registrarSegredosDoAmbiente(ambiente)
  if (instalado) return
  instalado = true

  embrulharEscrita(processo.stdout, processo)
  embrulharEscrita(processo.stderr, processo)

  processo.on('uncaughtException', (erro) => {
    processo.stderr.write(`erro não tratado: ${descreverErro(erro)}\n`)
    processo.exit(1)
  })
  // Ctrl+C e SIGTERM: o handler de 'exit' esvazia o buffer de linha antes de sair.
  processo.on('SIGINT', () => processo.exit(130))
  processo.on('SIGTERM', () => processo.exit(143))
  processo.on('unhandledRejection', (motivo) => {
    processo.stderr.write(`promessa rejeitada sem tratamento: ${descreverErro(motivo)}\n`)
    processo.exit(1)
  })
}
