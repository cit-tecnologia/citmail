// Reprocessamento de job em `failed` (ADR 0005; CIT-56): `npm run reprocessar -- <jobId>`.
// Devolve o job para `waiting` com o mesmo id e as tentativas zeradas. Não usa CORS e
// nunca imprime `job.data`. O banco (`DATABASE_URL`) só é lido em `provisionar-<pedidoId>` (CIT-472): pedido
// inexistente ou não elegível é recusado com o motivo, e o job que não está na fila é criado (pedido parado em
// `pago` cujo evento já foi publicado, ou cujo job falho já expirou).
import { pathToFileURL } from 'node:url'
import { Job } from 'bullmq'
import { criarPool } from '../banco.js'
import { carregarConfigBanco, carregarConfigFila } from '../config.js'
import { criarConexaoProdutor } from '../fila/conexao.js'
import { criarFilas } from '../fila/filas.js'
import { ESTADOS_DO_JOB, JOB_PROVISIONAMENTO } from '../provisionamento/job.js'
import { lerPedidoParaProvisionar, motivoInelegivel } from '../provisionamento/repositorio.js'

// Ids do BullMQ (números ou `jobId` próprio, ex.: `alerta-<id>-<ts>`); outro formato
// nem chega ao Redis.
const JOB_ID_VALIDO = /^[\w-]{1,64}$/

const JOB_ID_PROVISIONAMENTO = /^provisionar-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

// Com o Redis fora, o BullMQ espera a conexão indefinidamente: a CLI desiste antes.
const LIMITE_MS = 10000

/**
 * `pool` só é usado em `provisionar-<pedidoId>`.
 * @returns {Promise<number>} 0 reenfileirado (ou provisionamento criado); 1 uso, `jobId` inválido, job não
 *   encontrado ou pedido inexistente; 2 fora de `failed` ou pedido não elegível ao provisionamento.
 */
export async function reprocessar({ filas, pool, jobId, saida = process.stdout }) {
  if (!jobId) {
    saida.write('uso: npm run reprocessar -- <jobId>\n')
    return 1
  }
  if (!JOB_ID_VALIDO.test(jobId)) {
    saida.write('jobId inválido: use só letras, números, _ e - (até 64 caracteres)\n')
    return 1
  }
  const job = await Job.fromId(filas.jobs, jobId)
  const pedidoId = JOB_ID_PROVISIONAMENTO.exec(jobId)?.[1]
  if (!job && !pedidoId) {
    saida.write('job não encontrado\n')
    return 1
  }
  const estado = await job?.getState()
  if (job && estado !== 'failed') {
    saida.write(`job não está em failed (estado: ${estado})\n`)
    return 2
  }
  if (pedidoId) {
    const pedido = await lerPedidoParaProvisionar(pool, pedidoId)
    if (!pedido) {
      saida.write('pedido inexistente\n')
      return 1
    }
    const motivo = motivoInelegivel(pedido, ESTADOS_DO_JOB)
    if (motivo) {
      saida.write(`pedido não elegível (motivo: ${motivo === 'estado' ? `estado ${pedido.estado}` : motivo}): nada enfileirado\n`)
      return 2
    }
  }
  if (!job) {
    await filas.jobs.add(JOB_PROVISIONAMENTO, { pedidoId }, { jobId, removeOnComplete: true })
    saida.write(`job ${jobId} criado\n`)
    return 0
  }
  await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true })
  saida.write(`job ${job.id} reenfileirado\n`)
  return 0
}

async function main() {
  const jobId = process.argv[2]
  let config
  let databaseUrl
  try {
    config = carregarConfigFila()
    if (JOB_ID_PROVISIONAMENTO.test(jobId)) databaseUrl = carregarConfigBanco().databaseUrl
  } catch (erro) {
    console.error(`Configuração inválida: ${erro.message}`)
    return 1
  }
  const conexao = criarConexaoProdutor(config.redisUrl)
  // Erro do ioredis traz host e porta: só o nome vai à saída de erro.
  const log = { error: (campos, mensagem) => console.error(`${mensagem}: ${campos.erro}`) }
  const filas = criarFilas({
    conexao,
    prefixo: config.filaPrefixo,
    tentativas: config.filaTentativas,
    backoffMs: config.filaBackoffMs,
    log
  })
  const pool = databaseUrl ? criarPool(databaseUrl) : undefined
  let timer
  try {
    return await Promise.race([
      reprocessar({ filas, pool, jobId }),
      new Promise((_, rejeitar) => {
        timer = setTimeout(() => rejeitar(Object.assign(new Error('limite'), { name: 'TimeoutError' })), LIMITE_MS)
      })
    ])
  } catch (erro) {
    console.error(`falha ao reprocessar: ${erro?.name}`)
    return 1
  } finally {
    clearTimeout(timer)
    conexao.disconnect()
    await pool?.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
