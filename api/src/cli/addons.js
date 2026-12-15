// Consulta, conclusão e recuperação dos add-ons (CIT-76), no servidor: `npm run addons -- <subcomando>`. Sem
// endpoint: não há autenticação de equipe. Usa o mesmo `DATABASE_URL` da aplicação; só o `sync` usa o Redis
// (alertas). Nunca chama a Skymail. Saída 0 ok; 1 uso, entrada inválida, add-on inexistente, fora do estado
// esperado, domínio divergente, pedido cancelado ou falha. A equipe ativa o add-on no portal da Skymail e só
// então roda `concluir`. Saída e stderr só com o domínio do pedido (necessário ao roteiro), sem dado pessoal.
import { pathToFileURL } from 'node:url'
import { carregarConfigBanco, carregarConfigFila } from '../config.js'
import { criarPool } from '../banco.js'
import { criarLogger } from '../log.js'
import { criarConexaoProdutor } from '../fila/conexao.js'
import { criarFilas } from '../fila/filas.js'
import { autorEquipe, IP_CLI } from '../auditoria/equipe.js'
import { registrarAuditoria } from '../auditoria/servico.js'
import { registrarAddonsDoPedido } from '../addons/registro.js'
import { usuarioDoSistema } from './dominio.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CHAVE = /^[a-zA-Z][a-zA-Z0-9]{1,31}$/
// Apelido do operador: nunca e-mail (`@` recusado).
const OPERADOR = /^[a-z][a-z0-9_.-]{1,31}$/
// Conta Unix do servidor; fora do formato -> `-`.
const USUARIO_SISTEMA = /^[a-z_][a-z0-9_-]{0,31}$/
const DOMINIO = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i

const USO = 'uso: npm run addons -- listar\n' +
  '       npm run addons -- concluir <pedido> <chave> --dominio <dominio> --operador <apelido>\n' +
  '       npm run addons -- reabrir <pedido> <chave> --dominio <dominio> --operador <apelido>\n' +
  '       npm run addons -- sync\n'

const LOG_MUDO = { info() {}, warn() {} }

// Operações de estado: `concluir` e `reabrir` (a mesma ação de auditoria, diferenciada pelo detalhe `operacao`).
const OPERACOES = {
  concluir: { de: 'pendente_manual', para: 'ativo', verbo: 'concluído' },
  reabrir: { de: 'ativo', para: 'pendente_manual', verbo: 'reaberto' }
}

// Caracteres de controle e de direção de um valor do banco viram `\uFFFD` (terminal).
// eslint-disable-next-line no-control-regex -- neutralizar caractere de controle é o objetivo
const INSEGURO_NO_TERMINAL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

function exibivel(valor) {
  return String(valor).replace(INSEGURO_NO_TERMINAL, '\uFFFD')
}

async function listar({ pool, saida }) {
  const { rows } = await pool.query(
    `SELECT a.pedido_id, d.nome AS dominio, a.chave, a.quantidade, p.estado AS pedido_estado, a.criado_em
       FROM pedido_addon a
       JOIN pedido p ON p.id = a.pedido_id
       LEFT JOIN pedido_dominio d ON d.pedido_id = a.pedido_id AND d.papel = 'principal'
      WHERE a.estado = 'pendente_manual' ORDER BY a.criado_em, a.id`
  )
  if (rows.length === 0) {
    saida.write('nenhum add-on pendente\n')
    return 0
  }
  saida.write('pedido\tdomínio\tchave\tquantidade\testado do pedido\tregistrado em\n')
  for (const l of rows) {
    const colunas = [l.pedido_id, l.dominio ?? '-', l.chave, l.quantidade, l.pedido_estado, l.criado_em.toISOString()]
    saida.write(`${colunas.map(exibivel).join('\t')}\n`)
  }
  return 0
}

// Compare-and-set de estado (`concluir` ou `reabrir`), com conferência do domínio e do pedido, e auditoria
// na mesma transação.
async function mudarEstado({ pool, operacao, pedidoId, chave, dominio, operador, usuarioSistema, auditoria, saida, erro, log }) {
  const { de, para, verbo } = OPERACOES[operacao]
  let cliente
  try {
    cliente = await pool.connect()
    await cliente.query('BEGIN')
    const { rows: [alvo] } = await cliente.query(
      `SELECT a.estado, a.quantidade, p.estado AS pedido_estado, d.nome AS dominio
         FROM pedido_addon a
         JOIN pedido p ON p.id = a.pedido_id
         LEFT JOIN pedido_dominio d ON d.pedido_id = a.pedido_id AND d.papel = 'principal'
        WHERE a.pedido_id = $1 AND a.chave = $2 FOR UPDATE OF a`,
      [pedidoId, chave]
    )
    const recusa = !alvo ? 'add-on inexistente'
      : alvo.pedido_estado === 'cancelado' ? 'pedido cancelado'
        : alvo.dominio?.toLowerCase() !== dominio.toLowerCase() ? 'domínio diverge do pedido'
          : alvo.estado !== de ? `estado atual ${alvo.estado}, esperado ${de}` : null
    if (recusa) {
      await cliente.query('ROLLBACK')
      erro.write(`${recusa}: nada gravado\n`)
      return 1
    }
    await cliente.query('UPDATE pedido_addon SET estado = $3 WHERE pedido_id = $1 AND chave = $2', [pedidoId, chave, para])
    await auditoria(cliente, {
      autor: autorEquipe(operador),
      acao: 'addon_ativado',
      alvo: { tipo: 'pedido', id: pedidoId },
      resultado: 'sucesso',
      ip: IP_CLI,
      detalhes: { operacao, chave, quantidade: alvo.quantidade, usuarioSistema }
    })
    await cliente.query('COMMIT')
    saida.write(`add-on ${verbo}: pedido=${pedidoId} domínio=${exibivel(alvo.dominio)} chave=${chave} ` +
      `quantidade=${alvo.quantidade} estado=${para}\n`)
  } catch (err) {
    await cliente?.query('ROLLBACK').catch(() => {})
    erro.write(`falha: nada gravado (${err?.code ?? err?.name})\n`)
    return 1
  } finally {
    cliente?.release()
  }
  log.info({ pedidoId, chave, operacao }, 'add-on atualizado pela equipe')
  return 0
}

// Registra, com o código do consumidor, os pedidos `ativo` com add-on e sem nenhuma linha (conta ativada com
// `CITMAIL_ADDONS_HABILITADO` desligada). Uma transação por pedido; repetir não duplica linha nem alerta.
async function sincronizar({ pool, filas, saida, erro, log }) {
  const { rows } = await pool.query(
    `SELECT p.id FROM pedido p
      WHERE p.estado = 'ativo'
        AND jsonb_path_exists(p.itens, '$.itens[*] ? (@.tipo == "addon")')
        AND NOT EXISTS (SELECT 1 FROM pedido_addon a WHERE a.pedido_id = p.id)
      ORDER BY p.criado_em, p.id`
  )
  let registrados = 0
  let falhas = 0
  for (const { id } of rows) {
    let cliente
    try {
      cliente = await pool.connect()
      await cliente.query('BEGIN')
      await registrarAddonsDoPedido({ cliente, pedidoId: id, filas, log })
      await cliente.query('COMMIT')
      registrados++
    } catch (err) {
      await cliente?.query('ROLLBACK').catch(() => {})
      erro.write(`pedido ${id}: falha, nada gravado (${err?.code ?? err?.name})\n`)
      falhas++
    } finally {
      cliente?.release()
    }
  }
  saida.write(`pedidos registrados: ${registrados}; com falha: ${falhas}\n`)
  return falhas === 0 ? 0 : 1
}

/**
 * Núcleo da CLI, com banco, filas (só o `sync`), saídas, log e auditoria injetáveis (testes).
 * `args` sem o `node` e o script (`process.argv.slice(2)`).
 *
 * @returns {Promise<number>} código de saída (0 ou 1)
 */
export async function executarAddons({
  pool, filas, args = [], saida = process.stdout, erro = process.stderr, log = LOG_MUDO,
  auditoria = registrarAuditoria, usuarioSistema = usuarioDoSistema()
}) {
  const [subcomando, ...resto] = args
  const guardar = async (fn) => {
    try {
      return await fn()
    } catch (err) {
      erro.write(`falha (${err?.code ?? err?.name})\n`)
      return 1
    }
  }
  if (subcomando === 'listar' && resto.length === 0) return guardar(() => listar({ pool, saida }))
  if (subcomando === 'sync' && resto.length === 0) {
    if (!filas) {
      erro.write('sync exige o Redis (alertas)\n')
      return 1
    }
    return guardar(() => sincronizar({ pool, filas, saida, erro, log }))
  }
  const operacao = Object.hasOwn(OPERACOES, subcomando ?? '') ? subcomando : null
  if (!operacao || resto.length !== 6 || resto[2] !== '--dominio' || resto[4] !== '--operador') {
    erro.write(USO)
    return 1
  }
  const [pedidoId, chave, , dominio, , operador] = resto
  if (!UUID.test(pedidoId) || !CHAVE.test(chave) || !DOMINIO.test(dominio)) {
    erro.write('pedido, chave ou domínio inválidos\n')
    return 1
  }
  if (!OPERADOR.test(operador)) {
    erro.write('--operador inválido: use de 2 a 32 caracteres a-z, 0-9, _, . ou -, começando por letra (nunca e-mail)\n')
    return 1
  }
  const usuario = typeof usuarioSistema === 'string' && USUARIO_SISTEMA.test(usuarioSistema) ? usuarioSistema : '-'
  return mudarEstado({ pool, operacao, pedidoId, chave, dominio, operador, usuarioSistema: usuario, auditoria, saida, erro, log })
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
  const args = process.argv.slice(2)
  let conexao
  let filas
  try {
    if (args[0] === 'sync') {
      const configFila = carregarConfigFila()
      conexao = criarConexaoProdutor(configFila.redisUrl)
      filas = criarFilas({
        conexao,
        prefixo: configFila.filaPrefixo,
        tentativas: configFila.filaTentativas,
        backoffMs: configFila.filaBackoffMs,
        log: { error: (campos, mensagem) => console.error(`${mensagem}: ${campos.erro}`) }
      })
    }
    return await executarAddons({ pool, filas, args, log })
  } catch (err) {
    console.error(`falha (${err?.name})`)
    return 1
  } finally {
    await pool.end()
    conexao?.disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
