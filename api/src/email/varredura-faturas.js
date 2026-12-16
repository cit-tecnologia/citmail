// Varredura de faturas novas (CIT-102; ADR 0010), rotina `varredura_faturas` do worker, atrás de
// `CITMAIL_AVISO_FATURA_HABILITADO`. A cada intervalo, todas as assinaturas com o 1º pagamento já visto, em lotes
// (rodízio por `assinatura.faturas_varridas_em`, as nulas primeiro), com pausa entre os lotes; a marca é gravada
// antes do GET, para uma assinatura que sempre falha ir ao fim da fila e não travar as outras. Por assinatura:
// `listarFaturas` e, para cada fatura `PENDING`, recente e ainda a vencer (e, com cancelamento solicitado, anterior
// ao `encerra_em`: a efetivação remove as cobranças a partir dele), uma transação com `INSERT ... ON CONFLICT DO
// NOTHING` em `cobranca_aviso` e, só se a linha nasceu, `solicitarEmail` (`fatura_nova`, chave
// `fatura_nova-<cobrancaAsaasId>`). Um 429 do Asaas encerra o ciclo; `signal` (o `close()` do worker) interrompe o
// GET em andamento e o laço. Não toca pedido, assinatura (além da marca de rodízio) nem `evento`: o caminho do
// pagamento fica como está. Nunca lança; logs só com nome e código do erro e contagens.
import { FUSO } from '../inadimplencia/vocabulario.js'
import { ErroAsaas } from '../asaas/cliente.js'
import { vencePosEncerramento } from './modelos/cobranca.js'
import { solicitarEmail } from './servico.js'

export const INTERVALO_VARREDURA_FATURAS_MS = 21600000
export const LOTE_VARREDURA_FATURAS = 50
export const PAUSA_ENTRE_LOTES_MS = 2000
export const JANELA_EMISSAO_DIAS = 7
// `AWAITING_RISK_ANALYSIS` fica de fora: o cliente já pagou no cartão e a fatura só aguarda a análise.
const STATUS_AVISAVEL = ['PENDING']
const ESTADOS_SEM_1O_PAGAMENTO = ['criando', 'aguardando_pagamento', 'falhou_na_criacao', 'cancelado', 'expirado']

// `$3`: instante de início do ciclo; `$4`: ids já tentados neste ciclo. O critério de parada não depende da marca
// nem do sucesso: uma assinatura tentada não volta no mesmo ciclo, mesmo que a gravação da marca falhe.
const SQL_LOTE = `SELECT a.id, a.asaas_assinatura_id, a.estado, to_char(a.encerra_em, 'YYYY-MM-DD') AS encerra_em,
       c.id AS conta_id
  FROM assinatura a
  JOIN pedido p ON p.id = a.pedido_id
  JOIN conta_titular c ON c.cliente_id = a.cliente_id
 WHERE a.estado IN ('ativa', 'cancelamento_solicitado')
   AND NOT p.fatura_retida
   AND ((a.tipo = 'contas' AND NOT (p.estado = ANY($2)))
     OR (a.tipo = 'dominios' AND p.dominio_pago_em IS NOT NULL))
   AND (a.faturas_varridas_em IS NULL OR a.faturas_varridas_em < $3::timestamptz)
   AND a.id <> ALL($4::uuid[])
 ORDER BY a.faturas_varridas_em NULLS FIRST, a.id
 LIMIT $1`

// Dia de Brasília (`AAAA-MM-DD`) do instante e esse dia menos `dias`.
function diasDeBrasilia(instanteMs, dias) {
  const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO }).format(new Date(instanteMs))
  const [a, m, d] = hoje.split('-').map(Number)
  return { hoje, limiteEmissao: new Date(Date.UTC(a, m - 1, d - dias)).toISOString().slice(0, 10) }
}

async function avisar(pool, assinatura, item) {
  const cliente = await pool.connect()
  try {
    await cliente.query('BEGIN')
    const { rowCount } = await cliente.query(
      `INSERT INTO cobranca_aviso (cobranca_asaas_id, assinatura_id, vencimento) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [item.id, assinatura.id, item.vencimento]
    )
    if (rowCount === 1) {
      await solicitarEmail(cliente, {
        chaveIdempotencia: `fatura_nova-${item.id}`,
        modelo: 'fatura_nova',
        refs: { contaId: assinatura.conta_id, assinaturaId: assinatura.id, cobrancaAsaasId: item.id }
      })
    }
    await cliente.query('COMMIT')
    return rowCount
  } catch (err) {
    await cliente.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    cliente.release()
  }
}

// Pausa entre lotes; acaba antes se o `signal` abortar.
function esperar(ms, signal) {
  return new Promise((resolver) => {
    if (signal?.aborted) return resolver()
    const timer = setTimeout(fim, ms)
    function fim() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', fim)
      resolver()
    }
    signal?.addEventListener('abort', fim, { once: true })
  })
}

/**
 * Um ciclo (todos os lotes). Nunca lança. Devolve `{ assinaturas, avisos, falhas, lotes }` (contagens), mais
 * `limitado: true` se o Asaas respondeu 429 e `erro` se a seleção falhou.
 * @param {{ pool: object, asaas: object, log: object, relogio?: () => number, lote?: number, pausaMs?: number, signal?: AbortSignal }} deps
 */
export async function executarVarreduraFaturas({
  pool, asaas, log, relogio = Date.now, lote = LOTE_VARREDURA_FATURAS, pausaMs = PAUSA_ENTRE_LOTES_MS, signal
}) {
  const resultado = { assinaturas: 0, avisos: 0, falhas: 0, lotes: 0 }
  const { hoje, limiteEmissao } = diasDeBrasilia(relogio(), JANELA_EMISSAO_DIAS)
  try {
    // Texto: um Date perde os microssegundos e pularia uma assinatura marcada no mesmo milissegundo.
    const { rows: [{ inicio }] } = await pool.query('SELECT clock_timestamp()::text AS inicio')
    const tentadas = []
    laco: while (!signal?.aborted) {
      const { rows: assinaturas } = await pool.query(SQL_LOTE, [lote, ESTADOS_SEM_1O_PAGAMENTO, inicio, tentadas])
      if (assinaturas.length === 0) break
      resultado.lotes += 1
      for (const assinatura of assinaturas) {
        if (signal?.aborted) break laco
        resultado.assinaturas += 1
        tentadas.push(assinatura.id)
        try {
          await pool.query('UPDATE assinatura SET faturas_varridas_em = clock_timestamp() WHERE id = $1', [assinatura.id])
          const { itens, temMais } = await asaas.listarFaturas(assinatura.asaas_assinatura_id, { signal })
          if (temMais) log.warn({ assinaturaId: assinatura.id }, 'faturas da assinatura passam do limite da página')
          for (const item of itens) {
            if (item.subscription !== assinatura.asaas_assinatura_id || !STATUS_AVISAVEL.includes(item.status) ||
              item.vencimento < hoje || item.emissao < limiteEmissao ||
              vencePosEncerramento(assinatura.estado, assinatura.encerra_em, item.vencimento)) continue
            resultado.avisos += await avisar(pool, assinatura, item)
          }
        } catch (err) {
          if (signal?.aborted) break laco
          resultado.falhas += 1
          log.warn({ erro: err?.name, codigo: err?.code ?? err?.tipo, assinaturaId: assinatura.id }, 'varredura de faturas da assinatura falhou')
          if (err instanceof ErroAsaas && err.status === 429) {
            resultado.limitado = true
            break laco
          }
        }
      }
      if (assinaturas.length < lote) break
      await esperar(pausaMs, signal)
    }
  } catch (err) {
    log.warn({ erro: err?.name, codigo: err?.code }, 'seleção da varredura de faturas falhou')
    return { ...resultado, erro: err?.name ?? 'Error' }
  }
  // Só contagens; falhas repetidas (a mesma assinatura em ciclos seguidos) aparecem como `falhas` > 0 a cada ciclo.
  log[resultado.falhas > 0 ? 'warn' : 'info'](resultado, 'varredura de faturas concluída')
  return resultado
}

/**
 * Inicia a rotina, na forma de `iniciarCalculoDatasCancelamento`: um ciclo logo ao iniciar e os seguintes a cada
 * `intervaloMs` depois do fim do anterior. `aoCiclo` só nos testes. `close()` cancela o próximo ciclo e espera o
 * que estiver em curso.
 * @returns {{ close: () => Promise<void> }}
 */
export function iniciarVarreduraFaturas({
  pool, asaas, log, intervaloMs = INTERVALO_VARREDURA_FATURAS_MS, relogio = Date.now, lote, pausaMs, aoCiclo
}) {
  let parado = false
  let timer
  let emCurso = null
  const abortador = new AbortController()

  async function rodar() {
    try {
      // O resultado é lido antes: `aoCiclo?.(await ...)` não avaliaria o argumento sem `aoCiclo` (o ciclo nunca rodaria).
      const resultado = await executarVarreduraFaturas({ pool, asaas, log, relogio, lote, pausaMs, signal: abortador.signal })
      aoCiclo?.(resultado)
    } catch (err) {
      log.error({ erro: err?.name }, 'ciclo da varredura de faturas falhou')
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
  log.info({ intervaloMs }, 'varredura de faturas iniciada')

  return {
    async close() {
      parado = true
      abortador.abort()
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}
