// Varredura `anonimizacao_exclusoes` (CIT-382; ADR 0013), no worker: executa os pedidos de exclusão
// `aprovada` com o prazo vencido (30 dias depois do mais recente entre a decisão e a efetivação do
// cancelamento, `SQL_PRAZO`). Quem decide e troca os dados é a função `public.anonimizar_cliente`, que
// só recebe o id e reconfere estado, prazo e bloqueios; aqui ficam a seleção, o fim das sessões e o
// alerta. Bloqueio ou erro: a solicitação segue `aprovada`, o ciclo seguinte tenta de novo e a equipe
// recebe no máximo um alerta a cada 24 h por solicitação. Pedido `criando` há mais de 1 h: um aviso
// próprio, e a função só anonimiza 24 h depois dele. Log e alerta só com protocolo e códigos.
import { comPrazo } from '../fila/prazo.js'
import { SQL_PRAZO } from './exclusao.js'

export const INTERVALO_PADRAO_MS = 600000
export const LOTE_PADRAO = 10

const STATEMENT_TIMEOUT_MS = 10000
const LOCK_TIMEOUT_MS = 1000

// As já tentadas vão para o fim, com ou sem alerta aceito pela fila: não seguram o lote.
async function buscarVencidas(pool, lote) {
  const { rows } = await pool.query(
    `SELECT s.id, s.conta_titular_id, s.protocolo, s.execucao_alertada_em, s.pedido_parado_alertado_em
       FROM solicitacao_exclusao s
      WHERE s.estado = 'aprovada' AND ${SQL_PRAZO} <= now()
      ORDER BY s.execucao_tentada_em NULLS FIRST, s.decidido_em, s.id
      LIMIT $1`,
    [lote]
  )
  return rows
}

// Transação curta só para os prazos de trava e de comando valerem na função. Devolve o resultado dela.
async function anonimizar(pool, id) {
  const conexao = await pool.connect()
  let erroDaConexao
  try {
    await conexao.query('BEGIN')
    await conexao.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
    const { rows: [{ resultado }] } = await conexao.query('SELECT public.anonimizar_cliente($1) AS resultado', [id])
    await conexao.query('COMMIT')
    return resultado
  } catch (err) {
    try {
      await conexao.query('ROLLBACK')
    } catch (erroRollback) {
      // Conexão em estado incerto: descartada do pool no release.
      erroDaConexao = erroRollback
    }
    throw err
  } finally {
    conexao.release(erroDaConexao)
  }
}

// A marca só depois de o job ser aceito (fila fora → o ciclo seguinte reenvia). O `jobId` leva a marca
// anterior: se a gravação da nova falhar, o reenvio é o mesmo job e a fila o descarta.
async function alertar({ pool, filas, log, linha, codigo, resultado, coluna = 'execucao_alertada_em' }) {
  const { id, protocolo, [coluna]: anterior } = linha
  try {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM solicitacao_exclusao
        WHERE id = $1 AND (${coluna} IS NULL OR ${coluna} < now() - interval '24 hours')`,
      [id]
    )
    if (rowCount === 0) return
    await comPrazo(filas.alertas.add('exclusao_execucao',
      { tipo: 'exclusao_execucao', codigo, solicitacaoId: id, protocolo },
      { jobId: `alerta-exclusao_execucao-${codigo}-${id}-${anterior?.getTime() ?? 0}` }))
    await pool.query(`UPDATE solicitacao_exclusao SET ${coluna} = now() WHERE id = $1`, [id])
    resultado.alertadas += 1
  } catch (err) {
    // Erro do ioredis traz host e porta: só o nome ou o código.
    log.warn({ protocolo, codigo: err?.code ?? err?.name }, 'alerta da anonimização não concluído')
  }
}

/**
 * Um ciclo da varredura. Nunca lança.
 *
 * @returns {Promise<{ executadas: number, bloqueadas: number, falhas: number, alertadas: number }>}
 */
export async function anonimizarExclusoes({ pool, sessoes, filas, log, lote = LOTE_PADRAO }) {
  const resultado = { executadas: 0, bloqueadas: 0, falhas: 0, alertadas: 0 }
  let vencidas
  try {
    vencidas = await buscarVencidas(pool, lote)
  } catch (err) {
    log.error({ codigo: err?.code ?? err?.name }, 'leitura das exclusões aprovadas falhou')
    return resultado
  }
  for (const linha of vencidas) {
    const { protocolo } = linha
    let desfecho
    try {
      await pool.query('UPDATE solicitacao_exclusao SET execucao_tentada_em = now() WHERE id = $1', [linha.id])
      desfecho = await anonimizar(pool, linha.id)
    } catch (err) {
      resultado.falhas += 1
      // Nunca a mensagem do `pg`: pode trazer o valor da linha.
      log.error({ protocolo, codigo: err?.code ?? err?.name }, 'anonimização falhou')
      try {
        await pool.query('UPDATE solicitacao_exclusao SET execucao_falha_em = now() WHERE id = $1', [linha.id])
      } catch (erroDaMarca) {
        log.warn({ protocolo, codigo: erroDaMarca?.code ?? erroDaMarca?.name }, 'marca da falha da anonimização não gravada')
      }
      await alertar({ pool, filas, log, linha, codigo: 'falha', resultado })
      continue
    }
    if (desfecho === 'bloqueada') {
      resultado.bloqueadas += 1
      log.warn({ protocolo }, 'anonimização bloqueada: serviço ativo ou pedido em aberto')
      await alertar({ pool, filas, log, linha, codigo: 'bloqueada', resultado })
      continue
    }
    if (desfecho === 'pedido_parado') {
      resultado.bloqueadas += 1
      log.warn({ protocolo }, 'anonimização adiada: pedido parado na criação')
      await alertar({ pool, filas, log, linha, codigo: 'pedido_parado', resultado, coluna: 'pedido_parado_alertado_em' })
      continue
    }
    // `fora_do_prazo` ou `fora_do_estado`: mudou desde a seleção; nada foi alterado.
    if (desfecho !== 'executada') continue
    resultado.executadas += 1
    log.info({ protocolo }, 'dados do titular anonimizados')
    try {
      await comPrazo(sessoes.encerrarTodas(linha.conta_titular_id))
    } catch (err) {
      // Segunda defesa: sem `senha_definida_em`, a API recusa a sessão que sobrar.
      log.error({ protocolo, codigo: err?.code ?? err?.name }, 'sessões da conta anonimizada não encerradas')
    }
  }
  return resultado
}

/**
 * Inicia o laço, na forma de `iniciarEfetivacaoCancelamentos`: um ciclo logo ao iniciar e os
 * seguintes a cada `intervaloMs` depois do fim do anterior. `aoCiclo` só nos testes. `close()`
 * cancela o próximo ciclo e espera o que estiver em curso.
 *
 * @returns {{ close: () => Promise<void> }}
 */
export function iniciarAnonimizacaoExclusoes({
  pool, sessoes, filas, log, intervaloMs = INTERVALO_PADRAO_MS, lote = LOTE_PADRAO, aoCiclo
}) {
  let parado = false
  let timer
  let emCurso = null

  async function rodar() {
    try {
      const resultado = await anonimizarExclusoes({ pool, sessoes, filas, log, lote })
      aoCiclo?.(resultado)
    } catch (err) {
      log.error({ erro: err?.name }, 'ciclo da anonimização falhou')
    }
  }

  function agendar(atrasoMs) {
    timer = setTimeout(() => {
      emCurso = rodar().finally(() => {
        emCurso = null
        if (!parado) agendar(intervaloMs)
      })
    }, atrasoMs)
  }

  agendar(0)
  log.info({ intervaloMs }, 'anonimização das exclusões aprovadas iniciada')

  return {
    async close() {
      parado = true
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}
