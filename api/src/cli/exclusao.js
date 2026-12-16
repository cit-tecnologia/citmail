// Consulta, aprovação e recusa de pedidos de exclusão de dados (LGPD; CIT-101, CIT-382), no servidor:
// `npm run exclusao -- <subcomando>`. Sem endpoint: não há autenticação de equipe. Usa o
// mesmo `DATABASE_URL` da aplicação (papel `<banco>_aplicacao`), sem CORS, Redis nem
// Telegram. Saída 0 ok, 1 uso, entrada inválida, protocolo inexistente ou falha; 2 estado
// que não permite (recusar pedido já recusado ou executado; aprovar com serviço ativo ou pedido em
// aberto). `aprovar` só marca: a varredura do worker anonimiza 30 dias depois, e até lá `recusar` desfaz.
// Dados do titular só no stdout do `mostrar`, depois da auditoria; nunca em log nem no
// stderr, que recebe só mensagens fixas e o `code` do erro (nunca `message`/`detail`).
import { pathToFileURL } from 'node:url'
import { carregarConfigBanco } from '../config.js'
import { criarPool } from '../banco.js'
import { criarLogger } from '../log.js'
import { autorEquipe, IP_CLI } from '../auditoria/equipe.js'
import { registrarAuditoria } from '../auditoria/servico.js'
import { dataLocal } from '../dominios/dias-uteis.js'
import { lerBloqueios, SQL_PRAZO } from '../painel/exclusao.js'
import { usuarioDoSistema } from './dominio.js'

const PROTOCOLO = /^EXC-[0-9]{8}-[0-9A-HJKMNP-TV-Z]{8}$/
// Apelido do operador: nunca e-mail (`@` recusado).
const OPERADOR = /^[a-z][a-z0-9_.-]{1,31}$/
// Conta Unix do servidor; fora do formato → `-`.
const USUARIO_SISTEMA = /^[a-z_][a-z0-9_-]{0,31}$/
const MOTIVOS = ['recusa', 'desistencia']
const DIA_MS = 86_400_000

const USO = 'uso: npm run exclusao -- listar\n' +
  '       npm run exclusao -- mostrar <protocolo> --operador <apelido>\n' +
  '       npm run exclusao -- aprovar <protocolo> --operador <apelido>\n' +
  '       npm run exclusao -- recusar <protocolo> --motivo recusa|desistencia --operador <apelido>\n'

// Opções aceitas por subcomando (todas com valor).
const OPCOES = {
  listar: [],
  mostrar: ['--operador'],
  aprovar: ['--operador'],
  recusar: ['--motivo', '--operador']
}

const LOG_MUDO = { info() {} }

// `null` se os argumentos não cabem no subcomando (opção desconhecida, repetida ou sem valor).
function lerArgs(subcomando, resto) {
  const aceitas = OPCOES[subcomando]
  const posicionais = []
  const opcoes = {}
  for (let i = 0; i < resto.length; i++) {
    const arg = resto[i]
    if (!arg.startsWith('--')) {
      posicionais.push(arg)
      continue
    }
    if (!aceitas.includes(arg) || Object.hasOwn(opcoes, arg) || i + 1 >= resto.length) return null
    opcoes[arg] = resto[++i]
  }
  return { posicionais, opcoes }
}

// Caracteres de controle e de direção de um valor do banco viram `�` (terminal).
// eslint-disable-next-line no-control-regex -- neutralizar caractere de controle é o objetivo
const INSEGURO_NO_TERMINAL = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g

function exibivel(valor) {
  return String(valor).replace(INSEGURO_NO_TERMINAL, '�')
}

// Dias corridos entre as datas locais (São Paulo) do pedido e de `agora`.
function idadeEmDias(solicitadoEm, agora) {
  return Math.round((Date.parse(dataLocal(agora)) - Date.parse(dataLocal(solicitadoEm))) / DIA_MS)
}

function validarOperador(opcoes, erro) {
  const operador = opcoes['--operador']
  if (operador === undefined) {
    erro.write('--operador ausente\n')
    return null
  }
  if (!OPERADOR.test(operador)) {
    erro.write('--operador inválido: use de 2 a 32 caracteres a-z, 0-9, _, . ou -, começando por letra (nunca e-mail)\n')
    return null
  }
  return operador
}

async function listar({ pool, saida, agora }) {
  const { rows } = await pool.query(
    `SELECT s.protocolo, s.conta_titular_id, s.solicitado_em, s.estado, ${SQL_PRAZO} AS prazo
       FROM solicitacao_exclusao s WHERE s.estado IN ('aberta', 'aprovada') ORDER BY s.solicitado_em, s.id`
  )
  if (rows.length === 0) {
    saida.write('nenhum pedido de exclusão aberto ou aprovado\n')
    return 0
  }
  const instante = agora()
  saida.write('protocolo\tconta\tsolicitado em\tidade em dias\testado\tanonimiza a partir de\n')
  for (const linha of rows) {
    const colunas = [
      linha.protocolo, linha.conta_titular_id, dataLocal(linha.solicitado_em), idadeEmDias(linha.solicitado_em, instante),
      linha.estado, linha.estado === 'aprovada' ? dataLocal(linha.prazo) : '-'
    ]
    saida.write(`${colunas.map(exibivel).join('\t')}\n`)
  }
  return 0
}

// Serviço ativo hoje e pedido em aberto (D4): os mesmos bloqueios da rota do painel.
async function buscarDetalhe(pool, protocolo) {
  const { rows } = await pool.query(
    `SELECT s.protocolo, s.estado, s.solicitado_em, s.cliente_id, s.conta_titular_id, ct.email, c.nome
       FROM solicitacao_exclusao s
       JOIN conta_titular ct ON ct.id = s.conta_titular_id
       JOIN cliente c ON c.id = s.cliente_id
      WHERE s.protocolo = $1`,
    [protocolo]
  )
  if (!rows[0]) return null
  return { ...rows[0], ...(await lerBloqueios(pool, rows[0].conta_titular_id)) }
}

async function mostrar({ pool, protocolo, operador, usuarioSistema, auditoria, saida, erro, agora, log }) {
  let detalhe
  try {
    detalhe = await buscarDetalhe(pool, protocolo)
  } catch (err) {
    erro.write(`consulta falhou: nada exibido (${err?.code ?? err?.name})\n`)
    return 1
  }
  if (!detalhe) {
    erro.write('protocolo inexistente\n')
    return 1
  }
  try {
    await auditoria(pool, {
      autor: autorEquipe(operador),
      acao: 'dados_titular_consultados',
      alvo: { tipo: 'cliente', id: detalhe.cliente_id },
      resultado: 'sucesso',
      ip: IP_CLI,
      detalhes: { protocolo, usuarioSistema }
    })
  } catch (err) {
    erro.write(`auditoria não gravada: nada exibido (${err?.code ?? err?.name})\n`)
    return 1
  }
  log.info({ protocolo }, 'dados do titular consultados')
  const linhas = [
    ['protocolo', detalhe.protocolo],
    ['estado', detalhe.estado],
    ['solicitado em', dataLocal(detalhe.solicitado_em)],
    ['idade em dias', idadeEmDias(detalhe.solicitado_em, agora())],
    ['e-mail da conta', detalhe.email],
    ['nome do cliente', detalhe.nome],
    ['serviço ativo hoje', detalhe.servico_ativo ? 'sim' : 'não'],
    ['pedido em aberto', detalhe.pedido_em_aberto ? 'sim' : 'não']
  ]
  saida.write(linhas.map(([rotulo, valor]) => `${rotulo}: ${exibivel(valor)}\n`).join(''))
  return 0
}

// `aberta → aprovada`, com os bloqueios (D4) reconferidos. A auditoria `exclusao_aprovada` e o alerta à
// equipe nascem no trigger de `solicitacao_exclusao`, que lê o usuário do sistema da variável da
// transação. A trava da linha serializa aprovações e recusas concorrentes.
async function aprovar({ pool, protocolo, operador, usuarioSistema, erro, log }) {
  let cliente
  try {
    cliente = await pool.connect()
    await cliente.query('BEGIN')
    const { rows: [solicitacao] } = await cliente.query(
      'SELECT id, estado, conta_titular_id FROM solicitacao_exclusao WHERE protocolo = $1 FOR UPDATE', [protocolo]
    )
    if (solicitacao?.estado !== 'aberta') {
      await cliente.query('ROLLBACK')
      erro.write(solicitacao ? 'pedido já decidido: nada gravado\n' : 'protocolo inexistente\n')
      return 1
    }
    const bloqueios = await lerBloqueios(cliente, solicitacao.conta_titular_id)
    if (bloqueios.servico_ativo || bloqueios.pedido_em_aberto) {
      await cliente.query('ROLLBACK')
      erro.write(`${bloqueios.servico_ativo ? 'serviço ativo' : 'pedido em aberto'}: nada gravado\n`)
      return 2
    }
    await cliente.query("SELECT set_config('citmail.usuario_sistema', $1, true)", [usuarioSistema])
    await cliente.query(
      "UPDATE solicitacao_exclusao SET estado = 'aprovada', decidido_em = now(), decidido_por = $2 WHERE id = $1",
      [solicitacao.id, operador]
    )
    await cliente.query('COMMIT')
  } catch (err) {
    await cliente?.query('ROLLBACK').catch(() => {})
    erro.write(`falha: nada gravado (${err?.code ?? err?.name})\n`)
    return 1
  } finally {
    cliente?.release()
  }
  log.info({ protocolo }, 'pedido de exclusão aprovado')
  return 0
}

// Compare-and-set `aberta` ou `aprovada` (desfaz a aprovação) `→ recusada` e auditoria na mesma transação.
async function recusar({ pool, protocolo, motivo, operador, usuarioSistema, auditoria, erro, log }) {
  let cliente
  try {
    cliente = await pool.connect()
    await cliente.query('BEGIN')
    const { rows } = await cliente.query(
      `UPDATE solicitacao_exclusao SET estado = 'recusada', decidido_em = now(), decidido_por = $2
        WHERE protocolo = $1 AND estado IN ('aberta', 'aprovada') RETURNING conta_titular_id`,
      [protocolo, operador]
    )
    if (rows.length === 0) {
      const { rowCount } = await cliente.query('SELECT 1 FROM solicitacao_exclusao WHERE protocolo = $1', [protocolo])
      await cliente.query('ROLLBACK')
      if (rowCount === 0) {
        erro.write('protocolo inexistente\n')
        return 1
      }
      erro.write('pedido já decidido: nada gravado\n')
      return 2
    }
    await auditoria(cliente, {
      autor: autorEquipe(operador),
      acao: 'exclusao_recusada',
      alvo: { tipo: 'conta', id: rows[0].conta_titular_id },
      resultado: 'sucesso',
      ip: IP_CLI,
      detalhes: { protocolo, motivo, usuarioSistema }
    })
    await cliente.query('COMMIT')
  } catch (err) {
    await cliente?.query('ROLLBACK').catch(() => {})
    erro.write(`falha: nada gravado (${err?.code ?? err?.name})\n`)
    return 1
  } finally {
    cliente?.release()
  }
  log.info({ protocolo, motivo }, 'pedido de exclusão recusado')
  return 0
}

/**
 * Núcleo da CLI, com banco, saídas, log, relógio e auditoria injetáveis (testes).
 * `args` sem o `node` e o script (`process.argv.slice(2)`).
 *
 * @returns {Promise<number>} código de saída (0, 1 ou 2)
 */
export async function executarExclusao({
  pool, args = [], saida = process.stdout, erro = process.stderr, log = LOG_MUDO, agora = () => new Date(),
  auditoria = registrarAuditoria, usuarioSistema = usuarioDoSistema()
}) {
  const [subcomando, ...resto] = args
  const lidos = Object.hasOwn(OPCOES, subcomando ?? '') ? lerArgs(subcomando, resto) : null
  const esperados = subcomando === 'listar' ? 0 : 1
  if (!lidos || lidos.posicionais.length !== esperados) {
    erro.write(USO)
    return 1
  }
  const { posicionais: [protocolo], opcoes } = lidos
  if (subcomando === 'listar') {
    try {
      return await listar({ pool, saida, agora })
    } catch (err) {
      erro.write(`falha ao listar (${err?.code ?? err?.name})\n`)
      return 1
    }
  }

  if (!PROTOCOLO.test(protocolo)) {
    erro.write('protocolo inválido: use o formato EXC-AAAAMMDD-XXXXXXXX\n')
    return 1
  }
  const operador = validarOperador(opcoes, erro)
  if (!operador) return 1
  const usuario = typeof usuarioSistema === 'string' && USUARIO_SISTEMA.test(usuarioSistema) ? usuarioSistema : '-'

  if (subcomando === 'mostrar') {
    return mostrar({ pool, protocolo, operador, usuarioSistema: usuario, auditoria, saida, erro, agora, log })
  }
  if (subcomando === 'aprovar') {
    return aprovar({ pool, protocolo, operador, usuarioSistema: usuario, erro, log })
  }

  const motivo = opcoes['--motivo']
  if (!MOTIVOS.includes(motivo)) {
    erro.write('--motivo ausente ou inválido: use recusa ou desistencia\n')
    return 1
  }
  return recusar({ pool, protocolo, motivo, operador, usuarioSistema: usuario, auditoria, erro, log })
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
    return await executarExclusao({ pool, args: process.argv.slice(2), log })
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
