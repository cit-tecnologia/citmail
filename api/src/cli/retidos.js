// Pedidos retidos por estorno ou contestação (CIT-481), no servidor: `npm run retidos -- <subcomando>`. Sem endpoint:
// não há autenticação de equipe. Usa o mesmo `DATABASE_URL` da aplicação (papel `<banco>_aplicacao`), sem CORS,
// Redis nem Telegram. Saída 0 ok, 1 uso, entrada inválida, pedido inexistente ou falha; 2 pedido fora da situação que o
// comando aceita (não retido, retenção mudou, já retido, conta ativa ou encerrado).
// Nunca mostra dado do titular; o stderr recebe só mensagens fixas e o `code` do erro.
import { pathToFileURL } from 'node:url'
import { criarPool } from '../banco.js'
import { carregarConfigBanco } from '../config.js'
import { criarLogger } from '../log.js'
import { registrarAuditoria } from '../auditoria/servico.js'
import { dataLocal } from '../dominios/dias-uteis.js'
import { liberarPedido, listarRetidos, MOTIVOS_RETENCAO, reterManualmente } from '../pedidos/retencao.js'
import { usuarioDoSistema } from './dominio.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Apelido do operador: nunca e-mail (`@` recusado).
const OPERADOR = /^[a-z][a-z0-9_.-]{1,31}$/
// Conta Unix do servidor; fora do formato → `-`.
const USUARIO_SISTEMA = /^[a-z_][a-z0-9_-]{0,31}$/

const USO = 'uso: npm run retidos -- listar\n' +
  '       npm run retidos -- liberar <pedidoId> --retencao <código de listar> --operador <apelido>\n' +
  '       npm run retidos -- reter <pedidoId> --motivo <estorno|contestacao> --operador <apelido>\n'

// Opções de cada subcomando com pedido: todas obrigatórias, em qualquer ordem.
const OPCOES = {
  liberar: ['--retencao', '--operador'],
  reter: ['--motivo', '--operador']
}

const MOTIVOS = {
  pedido_inexistente: 'pedido inexistente',
  nao_retido: 'pedido não está retido: nada gravado',
  retencao_mudou: 'a retenção mudou desde a conferência: nada gravado; rodar listar, conferir de novo no Asaas e usar o código novo',
  ja_retido: 'pedido já está retido: nada gravado',
  conta_ativa: 'conta já ativa, não dá para reter: nada gravado',
  pedido_encerrado: 'pedido encerrado ou ainda em criação: nada gravado'
}

const LOG_MUDO = { info() {} }

// `null` se os argumentos não cabem no subcomando (opção ausente, desconhecida, repetida ou sem valor).
function lerArgs([subcomando, pedidoId, ...resto]) {
  const esperadas = Object.hasOwn(OPCOES, subcomando ?? '') ? OPCOES[subcomando] : null
  if (!esperadas || resto.length !== esperadas.length * 2) return null
  const opcoes = {}
  for (let i = 0; i < resto.length; i += 2) {
    if (!esperadas.includes(resto[i]) || Object.hasOwn(opcoes, resto[i])) return null
    opcoes[resto[i]] = resto[i + 1]
  }
  return { subcomando, pedidoId, opcoes }
}

// Mensagem do primeiro valor inválido, ou null.
function erroDosValores({ pedidoId, opcoes }) {
  if (!UUID.test(pedidoId)) return 'pedidoId inválido: use o UUID do pedido'
  if ('--retencao' in opcoes && !UUID.test(opcoes['--retencao'])) {
    return '--retencao inválida: use o código da coluna "retenção" de listar'
  }
  if ('--motivo' in opcoes && !MOTIVOS_RETENCAO.includes(opcoes['--motivo'])) return '--motivo inválido: use estorno ou contestacao'
  if (!OPERADOR.test(opcoes['--operador'])) {
    return '--operador inválido: use de 2 a 32 caracteres a-z, 0-9, _, . ou -, começando por letra (nunca e-mail)'
  }
  return null
}

async function listar({ pool, saida }) {
  const pedidos = await listarRetidos(pool)
  if (pedidos.length === 0) {
    saida.write('nenhum pedido retido\n')
    return 0
  }
  saida.write('pedido\testado\tmotivo\tretido em\tretenção\n')
  for (const pedido of pedidos) {
    saida.write(`${[pedido.id, pedido.estado, pedido.retido_motivo, dataLocal(pedido.retido_em), pedido.retencao_id].join('\t')}\n`)
  }
  return 0
}

function textoDaLiberacao(pedidoId, { retomado, inelegivel, estado, motivoLiberado }) {
  const inicio = `pedido ${pedidoId} liberado (motivo: ${motivoLiberado})`
  if (retomado) return `${inicio}: retomada da criação da conta solicitada\n`
  if (inelegivel) return `${inicio}, mas a conta não será criada agora (motivo: ${inelegivel})\n`
  return `${inicio}: segue em ${estado}\n`
}

/**
 * Núcleo da CLI, com banco, saídas, log e auditoria injetáveis (testes).
 * @returns {Promise<number>} código de saída (0, 1 ou 2)
 */
export async function executarRetidos({
  pool, args = [], saida = process.stdout, erro = process.stderr, log = LOG_MUDO, auditoria = registrarAuditoria,
  usuarioSistema = usuarioDoSistema()
}) {
  if (args[0] === 'listar' && args.length === 1) {
    try {
      return await listar({ pool, saida })
    } catch (err) {
      erro.write(`falha ao listar (${err?.code ?? err?.name})\n`)
      return 1
    }
  }
  const lidos = lerArgs(args)
  if (!lidos) {
    erro.write(USO)
    return 1
  }
  const invalido = erroDosValores(lidos)
  if (invalido) {
    erro.write(`${invalido}\n`)
    return 1
  }
  const { subcomando, opcoes } = lidos
  const pedidoId = lidos.pedidoId.toLowerCase()
  const comuns = {
    pool, pedidoId, operador: opcoes['--operador'], auditoria,
    usuarioSistema: USUARIO_SISTEMA.test(usuarioSistema) ? usuarioSistema : '-'
  }
  let resultado
  try {
    resultado = subcomando === 'reter'
      ? await reterManualmente({ ...comuns, motivo: opcoes['--motivo'] })
      : await liberarPedido({ ...comuns, retencaoId: opcoes['--retencao'].toLowerCase() })
  } catch (err) {
    erro.write(`falha: nada gravado (${err?.code ?? err?.name})\n`)
    return 1
  }
  if (resultado.saida !== 0) {
    erro.write(`${MOTIVOS[resultado.motivo]}\n`)
    return resultado.saida
  }
  if (subcomando === 'reter') {
    log.info({ pedidoId, motivo: opcoes['--motivo'] }, 'pedido retido')
    saida.write(`pedido ${pedidoId} retido (motivo: ${opcoes['--motivo']}), retenção ${resultado.retencaoId}: a conta não será criada\n`)
    return 0
  }
  log.info({ pedidoId, retomado: resultado.retomado }, 'pedido liberado')
  saida.write(textoDaLiberacao(pedidoId, resultado))
  return 0
}

async function main() {
  let config
  try {
    config = carregarConfigBanco()
  } catch (erro) {
    console.error(`Configuração inválida: ${erro.message}`)
    return 1
  }
  // Log no stderr: o stdout é a saída do comando.
  const log = criarLogger({ level: config.logLevel, stream: process.stderr })
  const pool = criarPool(config.databaseUrl, log)
  try {
    return await executarRetidos({ pool, args: process.argv.slice(2), log })
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
