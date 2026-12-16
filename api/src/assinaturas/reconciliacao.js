// Varredura das alterações de assinatura `pendente` no worker (CIT-83; ADR 0011), na forma do
// enfileirador do e-mail (CIT-65): sem rota, só ela (e a chamada seguinte do mesmo cliente)
// resolve uma pendente. A cada ciclo, reconcilia as pendentes mais velhas que `idadeMinMs`
// (maior que o TTL da trava) sob a trava `cancelamento` do cliente (ocupada → pula) e alerta
// uma vez por dia as que seguem pendentes há mais de `alertaMin` minutos (`pendente_antiga`,
// uma geração por alerta). Pendente tentada há menos de `retentativaMs` sai do lote (`tentado_em`):
// as presas não tomam o lote das outras. Log só com códigos e contagens.
import {
  ALTERACAO_TIMEOUT_MS, ESCOPO_TRAVA, enfileirarAlertaAssinatura, reconciliarAlteracao, travaAlteracaoMs
} from './quantidade.js'

export const INTERVALO_PADRAO_MS = 60000
export const IDADE_MIN_PADRAO_MS = 120000
export const ALERTA_MIN_PADRAO = 15
export const LOTE_PADRAO = 10
export const RETENTATIVA_PADRAO_MS = 600000

const COLUNAS = `x.id, x.assinatura_id, x.tipo, x.de, x.para, x.valor_anterior_centavos, x.valor_novo_centavos,
  x.geracao, x.alertado_em, x.autor_tipo, x.autor_id, a.cliente_id, a.asaas_assinatura_id, p.itens`
const ORIGEM = `assinatura_alteracao x
  JOIN assinatura a ON a.id = x.assinatura_id
  JOIN pedido p ON p.id = a.pedido_id AND p.cliente_id = a.cliente_id`

// Pendentes mais velhas que `idadeMinMs` e não tentadas nos últimos `retentativaMs`, as nunca
// tentadas (ou tentadas há mais tempo) primeiro.
async function buscarAntigas(pool, idadeMinMs, retentativaMs, lote) {
  const { rows } = await pool.query(
    `SELECT ${COLUNAS} FROM ${ORIGEM}
      WHERE x.estado = 'pendente' AND x.criado_em < now() - make_interval(secs => $1::double precision / 1000)
        AND (x.tentado_em IS NULL OR x.tentado_em < now() - make_interval(secs => $2::double precision / 1000))
      ORDER BY x.tentado_em NULLS FIRST, x.criado_em, x.id
      LIMIT $3`,
    [idadeMinMs, retentativaMs, lote]
  )
  return rows
}

async function relerPendente(pool, id) {
  const { rows } = await pool.query(`SELECT ${COLUNAS} FROM ${ORIGEM} WHERE x.id = $1 AND x.estado = 'pendente'`, [id])
  return rows[0] ?? null
}

// Pendentes há mais de `alertaMin` minutos sem alerta nas últimas 24 h.
async function buscarParaAlertar(pool, alertaMin, lote) {
  const { rows } = await pool.query(
    `SELECT id, assinatura_id, geracao, alertado_em FROM assinatura_alteracao
      WHERE estado = 'pendente' AND criado_em < now() - make_interval(mins => $1)
        AND (alertado_em IS NULL OR alertado_em < now() - interval '24 hours')
      ORDER BY criado_em, id
      LIMIT $2`,
    [alertaMin, lote]
  )
  return rows
}

/**
 * Um ciclo da varredura. Nunca lança.
 *
 * @returns {Promise<{ aplicadas: number, falhas: number, pendentes: number, puladas: number, alertadas: number }>}
 */
export async function reconciliarAssinaturas({
  pool, asaas, trava, filas, log, idadeMinMs = IDADE_MIN_PADRAO_MS, alertaMin = ALERTA_MIN_PADRAO, lote = LOTE_PADRAO,
  timeoutMs = ALTERACAO_TIMEOUT_MS, retentativaMs = RETENTATIVA_PADRAO_MS
}) {
  const resultado = { aplicadas: 0, falhas: 0, pendentes: 0, puladas: 0, alertadas: 0 }
  let antigas = []
  try {
    antigas = await buscarAntigas(pool, idadeMinMs, retentativaMs, lote)
  } catch (err) {
    log.error({ erro: err?.name, codigo: err?.code }, 'reconciliação de assinaturas falhou')
  }
  // Um item com erro não derruba os outros.
  for (const antiga of antigas) {
    try {
      await reconciliarUma({ pool, asaas, trava, filas, log, timeoutMs, antiga, resultado })
    } catch (err) {
      log.error({ erro: err?.name, codigo: err?.code }, 'reconciliação de uma assinatura falhou')
    }
  }

  let paraAlertar = []
  try {
    paraAlertar = await buscarParaAlertar(pool, alertaMin, lote)
  } catch (err) {
    log.warn({ erro: err?.name, codigo: err?.code }, 'alerta de assinatura pendente falhou')
  }
  for (const pendente of paraAlertar) {
    try {
      if (await enfileirarAlertaAssinatura({ banco: pool, filas, log }, pendente, 'pendente_antiga')) resultado.alertadas += 1
    } catch (err) {
      log.warn({ erro: err?.name, codigo: err?.code }, 'alerta de assinatura pendente falhou')
    }
  }
  return resultado
}

async function reconciliarUma({ pool, asaas, trava, filas, log, timeoutMs, antiga, resultado }) {
  let token
  try {
    token = await trava.adquirir(antiga.cliente_id, travaAlteracaoMs(timeoutMs), ESCOPO_TRAVA)
  } catch (err) {
    log.warn({ erro: err?.name }, 'trava da reconciliação de assinatura indisponível')
    resultado.puladas += 1
    return
  }
  if (!token) {
    resultado.puladas += 1
    return
  }
  try {
    // Relida sob a trava: a chamada do cliente pode tê-la resolvido.
    const alteracao = await relerPendente(pool, antiga.id)
    if (!alteracao) return
    await pool.query(
      "UPDATE assinatura_alteracao SET tentado_em = now() WHERE id = $1 AND estado = 'pendente'", [alteracao.id]
    )
    const { estado } = await reconciliarAlteracao({
      executor: pool, asaas, alteracao, signal: AbortSignal.timeout(timeoutMs), filas, log
    })
    if (estado === 'aplicada') resultado.aplicadas += 1
    else if (estado === 'falhou') resultado.falhas += 1
    else resultado.pendentes += 1
  } finally {
    try {
      await trava.liberar(antiga.cliente_id, token, ESCOPO_TRAVA)
    } catch (err) {
      // A trava vence sozinha pelo TTL.
      log.warn({ erro: err?.name }, 'falha ao liberar a trava da reconciliação de assinatura')
    }
  }
}

/**
 * Inicia o laço, na forma de `iniciarEnfileiradorEmail`: um ciclo logo ao iniciar e os seguintes
 * a cada `intervaloMs` depois do fim do anterior. `aoCiclo` só nos testes. `close()` cancela o
 * próximo ciclo e espera o que estiver em curso.
 *
 * @returns {{ close: () => Promise<void> }}
 */
export function iniciarReconciliacaoAssinaturas({
  pool, asaas, trava, filas, log, intervaloMs = INTERVALO_PADRAO_MS, idadeMinMs = IDADE_MIN_PADRAO_MS,
  alertaMin = ALERTA_MIN_PADRAO, lote = LOTE_PADRAO, timeoutMs = ALTERACAO_TIMEOUT_MS,
  retentativaMs = RETENTATIVA_PADRAO_MS, aoCiclo
}) {
  let parado = false
  let timer
  let emCurso = null

  async function rodar() {
    try {
      const resultado = await reconciliarAssinaturas({
        pool, asaas, trava, filas, log, idadeMinMs, alertaMin, lote, timeoutMs, retentativaMs
      })
      aoCiclo?.(resultado)
    } catch (err) {
      log.error({ erro: err?.name }, 'ciclo da reconciliação de assinaturas falhou')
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
  log.info({ intervaloMs }, 'reconciliação de assinaturas iniciada')

  return {
    async close() {
      parado = true
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}
