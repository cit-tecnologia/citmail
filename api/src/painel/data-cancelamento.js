// Varredura da data de encerramento das solicitações de cancelamento registradas sem data
// (CIT-289; ADRs 0008, 0011 e 0014), no worker, na forma de `assinaturas/reconciliacao.js`. A
// cada ciclo: (1) com adaptador do Asaas, calcula as `aberta` sem data mais velhas que
// `idadeMinMs` (maior que o TTL da trava do POST) e não tentadas nos últimos `retentativaMs`,
// sob a trava `cancelamento` do cliente (ocupada → pula): `data_tentada_em` antes do Asaas,
// `lerBases` em lotes de 8 com o dia do pedido como referência, guarda de um ciclo mais a folga
// de geração (`base_apos_pedido`) e transação curta com compare-and-set, evento
// `cancelamento_data_calculada` e auditoria; (2) sempre, alerta a equipe
// (`cancelamento_sem_data`) das sem data há mais de 24 h ou com falha permanente, no máximo um
// a cada 24 h por solicitação (uma geração por alerta). Log só com códigos e contagens: nunca
// comentário, motivo, e-mail nem ids do Asaas.
import { randomUUID } from 'node:crypto'
import { registrarAuditoria } from '../auditoria/servico.js'
import { registrarEvento } from '../eventos/servico.js'
import { comPrazo } from '../fila/prazo.js'
import {
  CANCELAMENTO_TIMEOUT_MS, encerraEmSql, lerBases, TETO_ASSINATURAS_CANCELAMENTO, travaCancelamentoMs
} from './cancelamento.js'

export const INTERVALO_PADRAO_MS = 60000
export const IDADE_MIN_PADRAO_MS = 120000
export const LOTE_PADRAO = 10
export const RETENTATIVA_PADRAO_MS = 600000

// Antecedência máxima com que o Asaas gera a cobrança de uma assinatura antes do vencimento
// (premissa P15 do ADR 0014, a conferir no sandbox): a guarda `base_apos_pedido` só dispara se
// `base - 1` passar de referência + 1 ciclo + esta folga.
export const FOLGA_GERACAO_DIAS = 40
// Consultas da varredura sob a trava além das do POST (`travaCancelamentoMs`): releitura (2),
// `data_tentada_em` e `data_falha`, cada uma até 2 s no cliente mais 2 s de conexão: 4 × 4 s.
const PIOR_CASO_VARREDURA_MS = 16000
const STATEMENT_TIMEOUT_MS = 1500
const LOCK_TIMEOUT_MS = 1000
const CODIGO = /^[a-z][a-z0-9_]{0,47}$/
// Falhas que não passam sozinhas: alertam já no 1º ciclo (as demais, só depois de 24 h).
export const FALHAS_PERMANENTES = Object.freeze(['assinatura_inativa', 'nao_encontrado', 'sem_assinatura', 'base_apos_pedido'])

// Aberta sem data, mais velha que a idade mínima e não tentada há pouco; nunca tentadas primeiro.
async function buscarSemData(pool, idadeMinMs, retentativaMs, lote) {
  const { rows } = await pool.query(
    `SELECT id, cliente_id FROM solicitacao_cancelamento
      WHERE estado = 'aberta' AND encerra_em IS NULL
        AND solicitado_em < now() - make_interval(secs => $1::double precision / 1000)
        AND (data_tentada_em IS NULL OR data_tentada_em < now() - make_interval(secs => $2::double precision / 1000))
      ORDER BY data_tentada_em NULLS FIRST, solicitado_em, id
      LIMIT $3`,
    [idadeMinMs, retentativaMs, lote]
  )
  return rows
}

const UM_CICLO = "CASE ciclo WHEN 'anual' THEN interval '1 year' ELSE interval '1 month' END"

// Relida sob a trava: ainda aberta e sem data, com as assinaturas ainda em `cancelamento_solicitado`.
async function relerSemData(pool, id) {
  const { rows: [solicitacao] } = await pool.query(
    `SELECT id, conta_titular_id, cliente_id, protocolo,
            to_char((solicitado_em AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYY-MM-DD') AS referencia
       FROM solicitacao_cancelamento WHERE id = $1 AND estado = 'aberta' AND encerra_em IS NULL`,
    [id]
  )
  if (!solicitacao) return null
  // `vencimento_maximo`: referência + 1 ciclo (cobrança criada depois do pedido vencendo até ele vale).
  const { rows: assinaturas } = await pool.query(
    `SELECT id, tipo, asaas_assinatura_id,
            to_char(($3::date + ${UM_CICLO})::date, 'YYYY-MM-DD') AS vencimento_maximo
       FROM assinatura
      WHERE solicitacao_cancelamento_id = $1 AND cliente_id = $2 AND estado = 'cancelamento_solicitado'
      ORDER BY id`,
    [id, solicitacao.cliente_id, solicitacao.referencia]
  )
  return { solicitacao, assinaturas }
}

// Código gravado em `data_falha`: 404 → `nao_encontrado`; 429 → `http_429`; fora do formato → `desconhecido`.
function codigoDaFalha({ codigo, status }) {
  if (codigo === 'http_4xx' && status === 404) return 'nao_encontrado'
  if (codigo === 'http_4xx' && status === 429) return 'http_429'
  return typeof codigo === 'string' && CODIGO.test(codigo) ? codigo : 'desconhecido'
}

async function registrarFalha(pool, id, codigo, resultado) {
  resultado.falhas += 1
  await pool.query(
    `UPDATE solicitacao_cancelamento SET data_falha = $2
      WHERE id = $1 AND estado = 'aberta' AND encerra_em IS NULL`,
    [id, codigo]
  )
}

// Bases em lotes sequenciais de até 8, prazo `timeoutMs` por lote, sem teto total.
async function basesEmLotes({ asaas, ids, timeoutMs, criadasAte, vencimentosMaximos }) {
  const bases = []
  for (let inicio = 0; inicio < ids.length; inicio += TETO_ASSINATURAS_CANCELAMENTO) {
    const lidas = await lerBases({
      asaas, ids: ids.slice(inicio, inicio + TETO_ASSINATURAS_CANCELAMENTO), timeoutMs, teto: TETO_ASSINATURAS_CANCELAMENTO,
      criadasAte, vencimentosMaximos: vencimentosMaximos.slice(inicio, inicio + TETO_ASSINATURAS_CANCELAMENTO)
    })
    if (!lidas.bases) return lidas
    bases.push(...lidas.bases)
  }
  return { bases }
}

/**
 * Um ciclo da varredura. Nunca lança. `asaas` null: só o alerta.
 *
 * @returns {Promise<{ calculadas: number, falhas: number, puladas: number, alertadas: number }>}
 */
export async function calcularDatasCancelamento({
  pool, asaas, trava, filas, log, idadeMinMs = IDADE_MIN_PADRAO_MS, lote = LOTE_PADRAO,
  timeoutMs = CANCELAMENTO_TIMEOUT_MS, retentativaMs = RETENTATIVA_PADRAO_MS
}) {
  const resultado = { calculadas: 0, falhas: 0, puladas: 0, alertadas: 0 }
  if (asaas) {
    let semData = []
    try {
      semData = await buscarSemData(pool, idadeMinMs, retentativaMs, lote)
    } catch (err) {
      log.error({ erro: err?.name, codigo: err?.code }, 'cálculo da data do cancelamento falhou')
    }
    // Um item com erro não derruba os outros.
    for (const item of semData) {
      try {
        await calcularUma({ pool, asaas, trava, log, timeoutMs, item, resultado })
      } catch (err) {
        log.error({ erro: err?.name, codigo: err?.code }, 'cálculo da data de um cancelamento falhou')
      }
    }
  }
  await alertarSemData({ pool, filas, log, lote, comAdaptador: Boolean(asaas), resultado })
  return resultado
}

async function calcularUma({ pool, asaas, trava, log, timeoutMs, item, resultado }) {
  // Leitura sem trava só para o tamanho do TTL (relida sob a trava).
  const { rows: [{ n }] } = await pool.query(
    "SELECT count(*)::int AS n FROM assinatura WHERE solicitacao_cancelamento_id = $1 AND estado = 'cancelamento_solicitado'",
    [item.id]
  )
  const lotes = Math.max(1, Math.ceil(n / TETO_ASSINATURAS_CANCELAMENTO))
  let token
  try {
    token = await trava.adquirir(item.cliente_id, travaCancelamentoMs(lotes * timeoutMs) + PIOR_CASO_VARREDURA_MS, 'cancelamento')
  } catch (err) {
    log.warn({ erro: err?.name }, 'trava do cálculo da data do cancelamento indisponível')
    resultado.puladas += 1
    return
  }
  if (!token) {
    resultado.puladas += 1
    return
  }
  try {
    const lida = await relerSemData(pool, item.id)
    if (!lida) return
    const { solicitacao, assinaturas } = lida
    await pool.query('UPDATE solicitacao_cancelamento SET data_tentada_em = now() WHERE id = $1', [solicitacao.id])
    if (assinaturas.length === 0) {
      await registrarFalha(pool, solicitacao.id, 'sem_assinatura', resultado)
      return
    }
    const lidas = await basesEmLotes({
      asaas,
      ids: assinaturas.map((a) => a.asaas_assinatura_id),
      timeoutMs,
      criadasAte: solicitacao.referencia,
      vencimentosMaximos: assinaturas.map((a) => a.vencimento_maximo)
    })
    if (!lidas.bases) {
      const codigo = codigoDaFalha(lidas)
      log.warn({ codigo: 'data_falha', tipo: codigo }, 'data do cancelamento não calculada')
      await registrarFalha(pool, solicitacao.id, codigo, resultado)
      return
    }
    const desfecho = await gravarData({ pool, solicitacao, assinaturas, bases: lidas.bases })
    if (desfecho === 'calculada') {
      resultado.calculadas += 1
      return
    }
    log.warn({ codigo: desfecho }, 'data do cancelamento não gravada')
    await registrarFalha(pool, solicitacao.id, desfecho, resultado)
  } finally {
    try {
      await trava.liberar(item.cliente_id, token, 'cancelamento')
    } catch (err) {
      // A trava vence sozinha pelo TTL.
      log.warn({ erro: err?.name }, 'falha ao liberar a trava do cálculo da data do cancelamento')
    }
  }
}

// Transação curta: guarda de um ciclo, compare-and-set da solicitação e das assinaturas, evento e
// auditoria. Devolve `calculada`, `base_apos_pedido` ou `cas_sem_linha` (os dois últimos sem gravar).
async function gravarData({ pool, solicitacao, assinaturas, bases }) {
  const ids = assinaturas.map((a) => a.id)
  const tipos = assinaturas.map((a) => a.tipo)
  const referencia = '$4::date'
  // Sem requisição de origem: id próprio do worker, o mesmo no evento e na auditoria.
  const requestId = `worker-data-cancelamento-${randomUUID()}`
  const conexao = await pool.connect()
  let erroDaConexao
  try {
    await conexao.query('BEGIN')
    await conexao.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
    // `base - 1` além de um ciclo e da folga de geração depois do pedido (cobrança feita durante a
    // indisponibilidade): não grava.
    const { rows: [guarda] } = await conexao.query(
      `SELECT COALESCE(bool_or(t.base - 1 > ($2::date + CASE a.ciclo WHEN 'anual' THEN interval '1 year'
                                                                  ELSE interval '1 month' END)::date + $4::int), false) AS apos
         FROM unnest($1::uuid[], $3::date[]) AS t(id, base) JOIN assinatura a ON a.id = t.id`,
      [ids, solicitacao.referencia, bases, FOLGA_GERACAO_DIAS]
    )
    if (guarda.apos) {
      await conexao.query('ROLLBACK')
      return 'base_apos_pedido'
    }
    // Data da solicitação: a maior das `contas` (sem `contas`, a maior de todas).
    const { rows: [gravada], rowCount } = await conexao.query(
      `UPDATE solicitacao_cancelamento
          SET encerra_em = (SELECT COALESCE(max(${encerraEmSql('t.base', referencia)}) FILTER (WHERE t.tipo = 'contas'),
                                            max(${encerraEmSql('t.base', referencia)}))
                              FROM unnest($2::text[], $3::date[]) AS t(tipo, base)),
              data_falha = NULL
        WHERE id = $1 AND estado = 'aberta' AND encerra_em IS NULL
       RETURNING to_char(encerra_em, 'YYYY-MM-DD') AS encerra_em`,
      [solicitacao.id, tipos, bases, solicitacao.referencia]
    )
    if (rowCount !== 1) {
      await conexao.query('ROLLBACK')
      return 'cas_sem_linha'
    }
    const atualizadas = await conexao.query(
      `UPDATE assinatura a SET encerra_em = ${encerraEmSql('t.base', referencia)}
         FROM unnest($2::uuid[], $3::date[]) AS t(id, base)
        WHERE a.id = t.id AND a.solicitacao_cancelamento_id = $1 AND a.estado = 'cancelamento_solicitado'
          AND a.encerra_em IS NULL
       RETURNING a.tipo, to_char(a.encerra_em, 'YYYY-MM-DD') AS encerra_em`,
      [solicitacao.id, ids, bases, solicitacao.referencia]
    )
    if (atualizadas.rowCount !== ids.length) {
      await conexao.query('ROLLBACK')
      return 'cas_sem_linha'
    }
    const dominiosEncerraEm = atualizadas.rows.filter((a) => a.tipo === 'dominios').map((a) => a.encerra_em).sort().at(-1)
    await registrarEvento(conexao, {
      nome: 'cancelamento_data_calculada',
      agregado: { tipo: 'conta_titular', id: solicitacao.conta_titular_id },
      chaveIdempotencia: `cancelamento_data_calculada-${solicitacao.protocolo}`,
      payload: {
        contaId: solicitacao.conta_titular_id,
        solicitacaoId: solicitacao.id,
        protocolo: solicitacao.protocolo,
        encerraEm: gravada.encerra_em,
        ...(dominiosEncerraEm ? { dominiosEncerraEm } : {})
      },
      requestId
    })
    await registrarAuditoria(conexao, {
      autor: { tipo: 'sistema', id: null },
      acao: 'cancelamento_data_calculada',
      alvo: { tipo: 'conta', id: solicitacao.conta_titular_id },
      resultado: 'sucesso',
      ip: null,
      requestId,
      detalhes: { protocolo: solicitacao.protocolo, encerra_em: gravada.encerra_em }
    })
    await conexao.query('COMMIT')
    return 'calculada'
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

// Sem data há mais de 24 h, ou com falha permanente, e sem alerta nas últimas 24 h.
async function alertarSemData({ pool, filas, log, lote, comAdaptador, resultado }) {
  let paraAlertar = []
  try {
    const { rows } = await pool.query(
      `SELECT id, conta_titular_id, protocolo, data_falha, data_tentada_em, data_geracao
         FROM solicitacao_cancelamento
        WHERE estado = 'aberta' AND encerra_em IS NULL
          AND (solicitado_em < now() - interval '24 hours' OR data_falha = ANY($1::text[]))
          AND (data_alertada_em IS NULL OR data_alertada_em < now() - interval '24 hours')
        ORDER BY solicitado_em, id
        LIMIT $2`,
      [FALHAS_PERMANENTES, lote]
    )
    paraAlertar = rows
  } catch (err) {
    log.warn({ erro: err?.name, codigo: err?.code }, 'alerta de cancelamento sem data falhou')
  }
  for (const linha of paraAlertar) {
    const codigo = linha.data_falha ??
      (!comAdaptador ? 'sem_adaptador' : linha.data_tentada_em === null ? 'nunca_tentada' : 'sem_resultado')
    const geracao = linha.data_geracao + 1
    try {
      await comPrazo(filas.alertas.add('cancelamento_sem_data',
        { tipo: 'cancelamento_sem_data', codigo, solicitacaoId: linha.id, contaId: linha.conta_titular_id, protocolo: linha.protocolo },
        { jobId: `alerta-cancelamento_sem_data-${codigo}-${linha.id}-${geracao}` }))
    } catch (err) {
      // Erro do ioredis traz host e porta: só o nome.
      log.warn({ codigo, erro: err?.name }, 'alerta de cancelamento sem data não enfileirado')
      continue
    }
    try {
      const { rowCount } = await pool.query(
        `UPDATE solicitacao_cancelamento SET data_geracao = $2, data_alertada_em = now()
          WHERE id = $1 AND data_geracao = $3
            AND (data_alertada_em IS NULL OR data_alertada_em < now() - interval '24 hours')`,
        [linha.id, geracao, linha.data_geracao]
      )
      if (rowCount === 1) resultado.alertadas += 1
    } catch (err) {
      log.warn({ codigo: err?.code ?? err?.name }, 'marca do alerta de cancelamento sem data não gravada')
    }
  }
}

/**
 * Inicia o laço, na forma de `iniciarReconciliacaoAssinaturas`: um ciclo logo ao iniciar e os
 * seguintes a cada `intervaloMs` depois do fim do anterior. `aoCiclo` só nos testes. `close()`
 * cancela o próximo ciclo e espera o que estiver em curso.
 *
 * @returns {{ close: () => Promise<void> }}
 */
export function iniciarCalculoDatasCancelamento({
  pool, asaas, trava, filas, log, intervaloMs = INTERVALO_PADRAO_MS, idadeMinMs = IDADE_MIN_PADRAO_MS,
  lote = LOTE_PADRAO, timeoutMs = CANCELAMENTO_TIMEOUT_MS, retentativaMs = RETENTATIVA_PADRAO_MS, aoCiclo
}) {
  let parado = false
  let timer
  let emCurso = null

  async function rodar() {
    try {
      const resultado = await calcularDatasCancelamento({
        pool, asaas, trava, filas, log, idadeMinMs, lote, timeoutMs, retentativaMs
      })
      aoCiclo?.(resultado)
    } catch (err) {
      log.error({ erro: err?.name }, 'ciclo do cálculo da data do cancelamento falhou')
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
  log.info({ intervaloMs, comAdaptador: Boolean(asaas) }, 'cálculo da data do cancelamento iniciado')

  return {
    async close() {
      parado = true
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}
