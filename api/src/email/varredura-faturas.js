// Varredura de faturas novas (CIT-102; ADR 0010), rotina `varredura_faturas` do worker, atrás de
// `CITMAIL_AVISO_FATURA_HABILITADO`. A cada intervalo, um lote de assinaturas com o 1º pagamento já visto, em
// rodízio por `assinatura.faturas_varridas_em` (as nulas primeiro): `listarFaturas` e, para cada fatura aberta,
// recente e ainda a vencer, uma transação com `INSERT ... ON CONFLICT DO NOTHING` em `cobranca_aviso` e, só se a
// linha nasceu, `solicitarEmail` (`fatura_nova`, chave `fatura_nova-<cobrancaAsaasId>`). Não toca pedido, assinatura
// (além da marca de rodízio) nem `evento`: o caminho do pagamento fica como está. Nunca lança; logs só com nome e
// código do erro e contagens.
import { FUSO } from '../inadimplencia/vocabulario.js'
import { solicitarEmail } from './servico.js'

export const INTERVALO_VARREDURA_FATURAS_MS = 21600000
export const LOTE_VARREDURA_FATURAS = 50
export const JANELA_EMISSAO_DIAS = 7
const STATUS_AVISAVEL = ['PENDING', 'AWAITING_RISK_ANALYSIS']
const ESTADOS_SEM_1O_PAGAMENTO = ['criando', 'aguardando_pagamento', 'falhou_na_criacao', 'cancelado', 'expirado']

const SQL_LOTE = `SELECT a.id, a.asaas_assinatura_id, c.id AS conta_id
  FROM assinatura a
  JOIN pedido p ON p.id = a.pedido_id
  JOIN conta_titular c ON c.cliente_id = a.cliente_id
 WHERE a.estado IN ('ativa', 'cancelamento_solicitado')
   AND NOT p.fatura_retida
   AND ((a.tipo = 'contas' AND NOT (p.estado = ANY($2)))
     OR (a.tipo = 'dominios' AND p.dominio_pago_em IS NOT NULL))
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

/**
 * Um ciclo. Nunca lança. Devolve `{ assinaturas, avisos, falhas }` (contagens), ou `erro` se a seleção falhar.
 * @param {{ pool: object, asaas: object, log: object, relogio?: () => number, lote?: number }} deps
 */
export async function executarVarreduraFaturas({ pool, asaas, log, relogio = Date.now, lote = LOTE_VARREDURA_FATURAS }) {
  const resultado = { assinaturas: 0, avisos: 0, falhas: 0 }
  let assinaturas
  try {
    ;({ rows: assinaturas } = await pool.query(SQL_LOTE, [lote, ESTADOS_SEM_1O_PAGAMENTO]))
  } catch (err) {
    log.warn({ erro: err?.name, codigo: err?.code }, 'seleção da varredura de faturas falhou')
    return { ...resultado, erro: err?.name ?? 'Error' }
  }
  const { hoje, limiteEmissao } = diasDeBrasilia(relogio(), JANELA_EMISSAO_DIAS)
  for (const assinatura of assinaturas) {
    resultado.assinaturas += 1
    try {
      const { itens, temMais } = await asaas.listarFaturas(assinatura.asaas_assinatura_id)
      if (temMais) log.warn({ assinaturaId: assinatura.id }, 'faturas da assinatura passam do limite da página')
      for (const item of itens) {
        if (item.subscription !== assinatura.asaas_assinatura_id || !STATUS_AVISAVEL.includes(item.status) ||
          item.vencimento < hoje || item.emissao < limiteEmissao) continue
        resultado.avisos += await avisar(pool, assinatura, item)
      }
      await pool.query('UPDATE assinatura SET faturas_varridas_em = now() WHERE id = $1', [assinatura.id])
    } catch (err) {
      resultado.falhas += 1
      log.warn({ erro: err?.name, codigo: err?.code ?? err?.tipo, assinaturaId: assinatura.id }, 'varredura de faturas da assinatura falhou')
    }
  }
  return resultado
}

/**
 * Inicia a rotina, na forma de `iniciarCalculoDatasCancelamento`: um ciclo logo ao iniciar e os seguintes a cada
 * `intervaloMs` depois do fim do anterior. `aoCiclo` só nos testes. `close()` cancela o próximo ciclo e espera o
 * que estiver em curso.
 * @returns {{ close: () => Promise<void> }}
 */
export function iniciarVarreduraFaturas({
  pool, asaas, log, intervaloMs = INTERVALO_VARREDURA_FATURAS_MS, relogio = Date.now, lote, aoCiclo
}) {
  let parado = false
  let timer
  let emCurso = null

  async function rodar() {
    try {
      aoCiclo?.(await executarVarreduraFaturas({ pool, asaas, log, relogio, lote }))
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
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}
