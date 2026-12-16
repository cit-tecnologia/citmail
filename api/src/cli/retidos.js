// Pedidos retidos por estorno ou contestação (CIT-481), no servidor: `npm run retidos -- <subcomando>`. Sem endpoint:
// não há autenticação de equipe. Usa o mesmo `DATABASE_URL` da aplicação (papel `<banco>_aplicacao`), sem CORS,
// Redis nem Telegram. Saída 0 ok, 1 uso, entrada inválida, pedido inexistente ou falha; 2 pedido não retido.
// Nunca mostra dado do titular; o stderr recebe só mensagens fixas e o `code` do erro.
import { pathToFileURL } from 'node:url'
import { criarPool } from '../banco.js'
import { carregarConfigBanco } from '../config.js'
import { criarLogger } from '../log.js'
import { registrarAuditoria } from '../auditoria/servico.js'
import { dataLocal } from '../dominios/dias-uteis.js'
import { liberarPedido, listarRetidos } from '../pedidos/retencao.js'
import { usuarioDoSistema } from './dominio.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Apelido do operador: nunca e-mail (`@` recusado).
const OPERADOR = /^[a-z][a-z0-9_.-]{1,31}$/
// Conta Unix do servidor; fora do formato → `-`.
const USUARIO_SISTEMA = /^[a-z_][a-z0-9_-]{0,31}$/

const USO = 'uso: npm run retidos -- listar\n' +
  '       npm run retidos -- liberar <pedidoId> --operador <apelido>\n'

const MOTIVOS = {
  pedido_inexistente: 'pedido inexistente',
  nao_retido: 'pedido não está retido: nada gravado'
}

const LOG_MUDO = { info() {} }

async function listar({ pool, saida }) {
  const pedidos = await listarRetidos(pool)
  if (pedidos.length === 0) {
    saida.write('nenhum pedido retido\n')
    return 0
  }
  saida.write('pedido\testado\tmotivo\tretido em\n')
  for (const pedido of pedidos) {
    saida.write(`${[pedido.id, pedido.estado, pedido.retido_motivo, dataLocal(pedido.retido_em)].join('\t')}\n`)
  }
  return 0
}

/**
 * Núcleo da CLI, com banco, saídas, log e auditoria injetáveis (testes).
 * @returns {Promise<number>} código de saída (0, 1 ou 2)
 */
export async function executarRetidos({
  pool, args = [], saida = process.stdout, erro = process.stderr, log = LOG_MUDO, auditoria = registrarAuditoria,
  usuarioSistema = usuarioDoSistema()
}) {
  const [subcomando, pedidoId, opcao, operador] = args
  if (subcomando === 'listar' && args.length === 1) {
    try {
      return await listar({ pool, saida })
    } catch (err) {
      erro.write(`falha ao listar (${err?.code ?? err?.name})\n`)
      return 1
    }
  }
  if (subcomando !== 'liberar' || args.length !== 4 || opcao !== '--operador') {
    erro.write(USO)
    return 1
  }
  if (!UUID.test(pedidoId)) {
    erro.write('pedidoId inválido: use o UUID do pedido\n')
    return 1
  }
  if (!OPERADOR.test(operador)) {
    erro.write('--operador inválido: use de 2 a 32 caracteres a-z, 0-9, _, . ou -, começando por letra (nunca e-mail)\n')
    return 1
  }
  let resultado
  try {
    resultado = await liberarPedido({
      pool, pedidoId: pedidoId.toLowerCase(), operador, auditoria,
      usuarioSistema: USUARIO_SISTEMA.test(usuarioSistema) ? usuarioSistema : '-'
    })
  } catch (err) {
    erro.write(`falha: nada gravado (${err?.code ?? err?.name})\n`)
    return 1
  }
  if (resultado.saida !== 0) {
    erro.write(`${MOTIVOS[resultado.motivo]}\n`)
    return resultado.saida
  }
  log.info({ pedidoId, retomado: resultado.retomado }, 'pedido liberado')
  saida.write(resultado.retomado
    ? `pedido ${pedidoId} liberado: criação da conta retomada\n`
    : `pedido ${pedidoId} liberado: segue em ${resultado.estado}\n`)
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
