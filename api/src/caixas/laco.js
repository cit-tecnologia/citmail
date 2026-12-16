// Laço das operações de caixa no worker (CIT-84, regra 5): a cada minuto, enfileira as abertas com
// `proxima_tentativa_em` vencida e repete o alerta das cobranças sem caixa que a equipe ainda não resolveu. Quem repete é o banco, não as tentativas da fila: cobre também a fila fora na rota e o
// worker caído no meio. O `jobId` fixo evita dois jobs da mesma operação. Também a montagem no worker.
import { comPrazo } from '../fila/prazo.js'
import { alertarOperacao, criarHandlerCaixaOperacao, REALERTA_MS } from './operacao.js'
import { JOB_CAIXA_OPERACAO } from './vocabulario.js'

export const INTERVALO_LACO_MS = 60000
export const LOTE_LACO = 50

/** Opções do job: removido ao terminar e ao falhar, para o mesmo `jobId` poder voltar à fila. */
export function opcoesDoJob(operacaoId) {
  return { jobId: `caixa-operacao-${operacaoId}`, attempts: 1, removeOnComplete: true, removeOnFail: true }
}

/** Um ciclo. Nunca lança. Devolve `{ enfileiradas, erro? }`. */
export async function executarCicloCaixas({ pool, filas, log, relogio = Date.now }) {
  await realertarSemCaixa({ pool, filas, log, relogio })
  try {
    const { rows } = await pool.query(
      `SELECT id FROM caixa_operacao
        WHERE acao = 'criar' AND estado NOT IN ('concluida', 'falhou') AND proxima_tentativa_em <= $1::timestamptz
        ORDER BY proxima_tentativa_em, id LIMIT $2`,
      [new Date(relogio()).toISOString(), LOTE_LACO]
    )
    if (rows.length > 0) {
      await comPrazo(filas.jobs.addBulk(rows.map(({ id }) => ({
        name: JOB_CAIXA_OPERACAO, data: { operacaoId: id }, opts: opcoesDoJob(id)
      }))))
    }
    return { enfileiradas: rows.length }
  } catch (err) {
    // Erro do ioredis traz host e porta: só nome e código.
    log.warn({ erro: err?.name, codigo: err?.code }, 'ciclo das operações de caixa falhou')
    return { enfileiradas: 0, erro: err?.name ?? 'Error' }
  }
}

// `cobranca_sem_caixa`: o cliente paga por uma conta sem caixa. Alerta a cada `REALERTA_MS` até a baixa da equipe
// (`baixa_em`; procedimento no README, "Caixas adicionais").
async function realertarSemCaixa({ pool, filas, log, relogio }) {
  try {
    const { rows } = await pool.query(
      `SELECT id, codigo FROM caixa_operacao
        WHERE estado = 'falhou' AND codigo = 'cobranca_sem_caixa' AND baixa_em IS NULL
          AND COALESCE(alertado_em, concluida_em) <= $1::timestamptz
        ORDER BY concluida_em, id LIMIT $2`,
      [new Date(relogio() - REALERTA_MS).toISOString(), LOTE_LACO]
    )
    for (const { id, codigo } of rows) await alertarOperacao({ pool, filas, log, relogio }, id, codigo)
  } catch (err) {
    log.warn({ erro: err?.name, codigo: err?.code }, 'alerta das cobranças sem caixa falhou')
  }
}

/** Um ciclo ao iniciar e os seguintes `intervaloMs` depois do fim do anterior. `close()` espera o que estiver em curso. */
export function iniciarLacoCaixas({ pool, filas, log, intervaloMs = INTERVALO_LACO_MS, relogio = Date.now, aoCiclo }) {
  let parado = false
  let timer
  let emCurso = null

  function agendar(atrasoMs) {
    timer = setTimeout(() => {
      emCurso = executarCicloCaixas({ pool, filas, log, relogio })
        .then((resultado) => aoCiclo?.(resultado))
        .catch(() => {})
        .finally(() => {
          emCurso = null
          if (!parado) agendar(intervaloMs)
        })
    }, atrasoMs)
  }

  agendar(0)
  log.info({ intervaloMs }, 'laço das operações de caixa iniciado')
  return {
    async close() {
      parado = true
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}

/**
 * Montagem no worker: com os adaptadores da Skymail e do Asaas, o handler e o laço, sem olhar a flag da API (desligá-la
 * não deixa operação aberta para trás). Sem algum deles, `{ handlers: {}, iniciarLaco: null }`.
 */
export function montarCaixas({ config, pool, adaptador, asaas, trava, filas, log, relogio = Date.now }) {
  if (!adaptador || !asaas) return { handlers: {}, iniciarLaco: null }
  return {
    handlers: { [JOB_CAIXA_OPERACAO]: criarHandlerCaixaOperacao({ pool, adaptador, asaas, trava, filas, log, config, relogio }) },
    iniciarLaco: () => iniciarLacoCaixas({ pool, filas, log, relogio })
  }
}
