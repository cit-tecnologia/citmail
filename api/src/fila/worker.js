// Workers da fila (ADR 0005; CIT-56): `jobs` roda os handlers com log correlacionado e,
// quando um job chega a `failed`, enfileira o alerta em `alertas`, que envia com
// limite por minuto (o excedente espera; nada é descartado, ADR 0011).
import { Job, UnrecoverableError, Worker } from 'bullmq'
import { executarJob } from '../jobs/executar.js'
import { jobExemplo } from '../jobs/exemplo.js'
import { chaveAddonSegura, pedidoSeguro } from '../alertas/telegram.js'

// Handlers fora de produção. Em produção (`nodeEnv === 'production'`) o job de
// exemplo não é registrado: enfileirado lá, vai a `failed` como job desconhecido.
export const handlersPadrao = { exemplo: jobExemplo }

// 20 por minuto: o limite do Telegram por grupo.
export const LIMITE_ALERTAS = { max: 20, duration: 60000 }

// Erro do ioredis traz host e porta: só `err.name` vai ao log.
function registrarErroDoWorker(worker, log) {
  worker.on('error', (err) => log.error({ erro: err?.name, fila: worker.name }, 'erro no worker'))
}

// `pedidoId` do alerta passa por `pedidoSeguro` (UUID estrito ou `-`): o job de alerta
// também fica no Redis. Decide pelo estado (não por `attemptsMade >= attempts`): cobre tentativas esgotadas
// e `UnrecoverableError`. Nunca rejeita (listener de evento).
export function criarAvisoDeEsgotado({ filas, log }) {
  return async function aoFalhar(job) {
    try {
      // No stalled o evento pode trazer só o id: sem `Job`, o alerta se perde (risco
      // aceito no ADR 0005; o job continua em `failed` e reprocessável).
      if (typeof job?.getState !== 'function') return
      if (await job.getState() !== 'failed') return
      let finalizadoEm = job.finishedOn
      if (!finalizadoEm) {
        finalizadoEm = (await Job.fromId(filas.jobs, job.id))?.finishedOn
      }
      if (!finalizadoEm) {
        log.error({ jobId: job.id }, 'alerta não enfileirado')
        return
      }
      // `jobId` deduplica o mesmo esgotamento; reprocessado e esgotado de novo, alerta novo.
      await filas.alertas.add('job_esgotado',
        { jobId: job.id, job: job.name, pedidoId: pedidoSeguro(job.data?.pedidoId) },
        { jobId: `alerta-${job.id}-${finalizadoEm}` })
    } catch (err) {
      log.error({ erro: err?.name, jobId: job?.id }, 'alerta não enfileirado')
    }
  }
}

/**
 * Cria os workers de `jobs` e `alertas`. `opcoesWorker` (`lockDuration`,
 * `stalledInterval`, `limiter`...) só nos testes; em produção, os padrões do BullMQ
 * e o limite de alertas acima. Sem `handlers`, usa `handlersPadrao`, exceto com
 * `nodeEnv === 'production'` (nenhum handler por enquanto).
 * `close()` fecha os workers (esperando o job ativo) e depois espera os listeners de
 * `failed` ainda em curso, para o alerta não se perder num encerramento normal.
 *
 * @returns {{ jobs: Worker, alertas: Worker, close: () => Promise<void> }}
 */
export function criarWorkers({
  conexao, filas, prefixo, log, nodeEnv,
  handlers = nodeEnv === 'production' ? {} : handlersPadrao,
  enviarAlerta, opcoesWorker = {}
}) {
  const { limiter = LIMITE_ALERTAS, ...opcoesComuns } = opcoesWorker
  // Listeners de `failed` em curso (nunca rejeitam): `close()` espera por eles.
  const pendentes = new Set()
  const rastreado = (listener) => (...args) => {
    const promessa = listener(...args)
    pendentes.add(promessa)
    promessa.finally(() => pendentes.delete(promessa))
  }

  const jobs = new Worker('jobs', async (job) => {
    const handler = Object.hasOwn(handlers, job.name) ? handlers[job.name] : undefined
    if (typeof handler !== 'function') {
      // Vai a `failed` na hora (sem as tentativas) e gera alerta.
      log.error({ jobId: job.id }, 'job desconhecido')
      // Job removido ao falhar (`removeOnFail: true`, ex.: `senha_esqueci` com a API e o
      // worker em flags diferentes, CIT-71) some antes do aviso de esgotamento: alerta aqui,
      // só com o id e o nome (nunca `job.data`).
      if (job.opts?.removeOnFail === true) {
        try {
          await filas.alertas.add('job_esgotado', { jobId: job.id, job: job.name },
            { jobId: `alerta-${job.id}-desconhecido` })
        } catch (err) {
          log.error({ erro: err?.name, jobId: job.id }, 'alerta não enfileirado')
        }
      }
      throw new UnrecoverableError('job desconhecido')
    }
    // `tentativa` (CIT-65): a atual (`feita`, contadas as anteriores) e o máximo, sem o
    // `job` inteiro; o handler do e-mail grava `falhou` antes de relançar na última.
    // `jobId` (CIT-71): o "esqueci a senha" alerta sozinho na última (job removido ao falhar).
    const tentativa = { feita: job.attemptsMade, maxima: job.opts?.attempts ?? 1 }
    return executarJob({ nome: job.name, correlacaoId: job.data?.requestId, log },
      (contexto) => handler({ ...contexto, tentativa, jobId: job.id }, job.data))
  }, { ...opcoesComuns, connection: conexao, prefix: prefixo })

  // Sem listener de esgotado aqui: alerta que falha não gera outro alerta.
  const alertas = new Worker('alertas', async (job) => {
    await enviarAlerta(job.data)
  }, { ...opcoesComuns, limiter, connection: conexao, prefix: prefixo })

  jobs.on('failed', rastreado(criarAvisoDeEsgotado({ filas, log })))
  alertas.on('failed', rastreado(async (job) => {
    try {
      if (typeof job?.getState !== 'function') return
      if (await job.getState() === 'failed') {
        // Alertas do webhook (CIT-64), do e-mail parado (CIT-65) e dos demais tipos (até o
        // provisionamento, CIT-68, e o DNS, CIT-333): sem `jobId` no payload, só os ids validados (UUID ou `-`).
        const ids = job.data?.tipo === 'webhook'
          ? { brutoId: pedidoSeguro(job.data?.brutoId) }
          : job.data?.tipo === 'email_parado'
            ? { envioId: pedidoSeguro(job.data?.envioId) }
            : job.data?.tipo === 'dominio'
              ? { tarefaId: pedidoSeguro(job.data?.tarefaId), pedidoId: pedidoSeguro(job.data?.pedidoId) }
              : job.data?.tipo === 'cancelamento' || job.data?.tipo === 'cancelamento_sem_data' ||
                  job.data?.tipo === 'cancelamento_efetivacao' || job.data?.tipo === 'exclusao' ||
                  job.data?.tipo === 'exclusao_execucao' || job.data?.tipo === 'exclusao_aprovada'
                ? { solicitacaoId: pedidoSeguro(job.data?.solicitacaoId) }
                : job.data?.tipo === 'cancelamento_pendencia_financeira'
                  ? { assinaturaId: pedidoSeguro(job.data?.assinaturaId) }
                  : job.data?.tipo === 'assinatura'
                    ? { alteracaoId: pedidoSeguro(job.data?.alteracaoId) }
                    : job.data?.tipo === 'provisionamento' || job.data?.tipo === 'dns'
                      ? { pedidoId: pedidoSeguro(job.data?.pedidoId) }
                      : job.data?.tipo === 'caixa_operacao'
                        ? { operacaoId: pedidoSeguro(job.data?.operacaoId) }
                        : job.data?.tipo === 'addon'
                          ? { pedidoId: pedidoSeguro(job.data?.pedidoId), chave: chaveAddonSegura(job.data?.chave) }
                          : { jobId: job.data?.jobId }
        log.error(ids, 'alerta falhou')
      }
    } catch (err) {
      log.error({ erro: err?.name }, 'alerta falhou')
    }
  }))
  registrarErroDoWorker(jobs, log)
  registrarErroDoWorker(alertas, log)

  return {
    jobs,
    alertas,
    async close() {
      await Promise.all([jobs.close(), alertas.close()])
      while (pendentes.size > 0) {
        await Promise.allSettled([...pendentes])
      }
    }
  }
}
