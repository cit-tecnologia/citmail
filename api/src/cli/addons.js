// Consulta e conclusão dos add-ons pendentes (CIT-76), no servidor: `npm run addons -- <subcomando>`. Sem
// endpoint: não há autenticação de equipe. Usa o mesmo `DATABASE_URL` da aplicação, sem Redis, Telegram nem
// Skymail. Saída 0 ok; 1 uso, entrada inválida, add-on inexistente, fora de `pendente_manual` ou falha.
// A equipe ativa o add-on no portal da Skymail e só então roda `concluir`. Saída e stderr sem dado pessoal.
import { pathToFileURL } from 'node:url'
import { carregarConfigBanco } from '../config.js'
import { criarPool } from '../banco.js'
import { criarLogger } from '../log.js'
import { autorEquipe, IP_CLI } from '../auditoria/equipe.js'
import { registrarAuditoria } from '../auditoria/servico.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CHAVE = /^[a-zA-Z][a-zA-Z0-9]{1,31}$/
// Apelido do operador: nunca e-mail (`@` recusado).
const OPERADOR = /^[a-z][a-z0-9_.-]{1,31}$/

const USO = 'uso: npm run addons -- listar\n' +
  '       npm run addons -- concluir <pedido> <chave> --operador <apelido>\n'

const LOG_MUDO = { info() {} }

async function listar({ pool, saida }) {
  const { rows } = await pool.query(
    `SELECT pedido_id, chave, quantidade, criado_em FROM pedido_addon
      WHERE estado = 'pendente_manual' ORDER BY criado_em, id`
  )
  if (rows.length === 0) {
    saida.write('nenhum add-on pendente\n')
    return 0
  }
  saida.write('pedido\tchave\tquantidade\tregistrado em\n')
  for (const l of rows) saida.write(`${l.pedido_id}\t${l.chave}\t${l.quantidade}\t${l.criado_em.toISOString()}\n`)
  return 0
}

// Compare-and-set `pendente_manual → ativo` e auditoria na mesma transação.
async function concluir({ pool, pedidoId, chave, operador, auditoria, erro, log }) {
  let cliente
  try {
    cliente = await pool.connect()
    await cliente.query('BEGIN')
    const { rows } = await cliente.query(
      `UPDATE pedido_addon SET estado = 'ativo'
        WHERE pedido_id = $1 AND chave = $2 AND estado = 'pendente_manual' RETURNING quantidade`,
      [pedidoId, chave]
    )
    if (rows.length === 0) {
      await cliente.query('ROLLBACK')
      erro.write('add-on inexistente ou fora de pendente_manual: nada gravado\n')
      return 1
    }
    await auditoria(cliente, {
      autor: autorEquipe(operador),
      acao: 'addon_ativado',
      alvo: { tipo: 'pedido', id: pedidoId },
      resultado: 'sucesso',
      ip: IP_CLI,
      detalhes: { chave, quantidade: rows[0].quantidade }
    })
    await cliente.query('COMMIT')
  } catch (err) {
    await cliente?.query('ROLLBACK').catch(() => {})
    erro.write(`falha: nada gravado (${err?.code ?? err?.name})\n`)
    return 1
  } finally {
    cliente?.release()
  }
  log.info({ pedidoId, chave }, 'add-on concluído pela equipe')
  return 0
}

/**
 * Núcleo da CLI, com banco, saídas, log e auditoria injetáveis (testes).
 * `args` sem o `node` e o script (`process.argv.slice(2)`).
 *
 * @returns {Promise<number>} código de saída (0 ou 1)
 */
export async function executarAddons({
  pool, args = [], saida = process.stdout, erro = process.stderr, log = LOG_MUDO, auditoria = registrarAuditoria
}) {
  const [subcomando, ...resto] = args
  if (subcomando === 'listar' && resto.length === 0) {
    try {
      return await listar({ pool, saida })
    } catch (err) {
      erro.write(`falha ao listar (${err?.code ?? err?.name})\n`)
      return 1
    }
  }
  if (subcomando !== 'concluir' || resto.length !== 4 || resto[2] !== '--operador') {
    erro.write(USO)
    return 1
  }
  const [pedidoId, chave, , operador] = resto
  if (!UUID.test(pedidoId) || !CHAVE.test(chave)) {
    erro.write('pedido ou chave inválidos\n')
    return 1
  }
  if (!OPERADOR.test(operador)) {
    erro.write('--operador inválido: use de 2 a 32 caracteres a-z, 0-9, _, . ou -, começando por letra (nunca e-mail)\n')
    return 1
  }
  return concluir({ pool, pedidoId, chave, operador, auditoria, erro, log })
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
    return await executarAddons({ pool, args: process.argv.slice(2), log })
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
