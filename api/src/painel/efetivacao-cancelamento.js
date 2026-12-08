// Varredura que efetiva o cancelamento na data de encerramento de cada assinatura (CIT-290; ADRs
// 0008, 0011 e 0014), no worker, no molde de `data-cancelamento.js`. Por assinatura, em duas fases:
// (A) a partir de `encerra_em - 1`, no Asaas: remove as cobranças futuras, põe o `endDate` (plano B:
// PUT recusado → remove a assinatura só sem dívida) e grava `asaas_encerrada_em`; (B) a partir de
// `encerra_em + 1`, conferência final no Asaas e transação curta: assinatura `cancelada`, pendências
// financeiras, evento `assinatura_cancelada`, auditoria, solicitação `efetivada` com a última
// assinatura e pedido `cancelado` quando todas saíram. Sob a trava `cancelamento` do cliente
// (ocupada → pula), `efetivacao_tentada_em` antes do Asaas, retentativa a cada `retentativaMs`.
// Sempre: alerta da efetivação (`cancelamento_efetivacao`, no máximo um a cada 24 h por solicitação)
// e das pendências financeiras (`cancelamento_pendencia_financeira`, um job por código). Log só com
// códigos e contagens: nunca comentário, motivo, e-mail nem ids do Asaas.
import { randomUUID } from 'node:crypto'
import { registrarAuditoria } from '../auditoria/servico.js'
import { registrarEvento } from '../eventos/servico.js'
import { comPrazo } from '../fila/prazo.js'
import { ESTADOS_PAGOS } from '../pedidos/estados.js'
import { CANCELAMENTO_TIMEOUT_MS, HOJE, TETO_ASSINATURAS_CANCELAMENTO } from './cancelamento.js'

export const INTERVALO_PADRAO_MS = 60000
export const LOTE_PADRAO = 10
export const RETENTATIVA_PADRAO_MS = 600000
// Cobranças futuras removidas por assinatura em cada passada (antes e depois do PUT).
export const TETO_FUTURAS_POR_CICLO = 5
// Chamadas ao Asaas por passada de remoção: TETO_FUTURAS_POR_CICLO remoções e no máximo 1 releitura
// da lista (só se alguma remoção for recusada).
export const CHAMADAS_REMOCAO = TETO_FUTURAS_POR_CICLO + 1
// Chamadas ao Asaas por assinatura num ciclo, fases A e B. Fase A: 2 leituras da assinatura, 2
// listas, 2 passadas de remoção, PUT e DELETE do plano B (18); fase B: 1 lista e 1 passada (7).
export const CHAMADAS_FASE_A = 2 + 2 + 2 * CHAMADAS_REMOCAO + 1 + 1
export const CHAMADAS_FASE_B = 1 + CHAMADAS_REMOCAO
export const CHAMADAS_POR_ASSINATURA = CHAMADAS_FASE_A + CHAMADAS_FASE_B
// Banco sob a trava, no pior caso (cada consulta até 2 s no cliente mais 2 s de conexão): releitura
// (2), `efetivacao_tentada_em` e o resultado (4 × 4 s = 16 s), e por assinatura a marca do PUT
// recusado e o CAS da fase A (2 × 4 s) e a transação da fase B (2 + 8 × 2 = 18 s): 16 + 8 × 26 = 224 s,
// mais folga.
export const PIOR_CASO_BANCO_MS = 240000
// Falhas que não passam sozinhas: alertam já no 1º ciclo (as demais, a partir de FALHAS_PARA_ALERTA).
// `data_fim_divergente`: PUT aceito, mas o `endDate` relido difere (nunca cai no plano B).
export const FALHAS_PERMANENTES = Object.freeze([
  'faturas_demais', 'remocao_recusada', 'encerramento_recusado_com_divida', 'data_fim_divergente'
])
export const FALHAS_PARA_ALERTA = 3
export const CODIGOS_PENDENCIA = Object.freeze(['divida_em_aberto', 'paga_apos_encerramento', 'a_conferir'])

const STATEMENT_TIMEOUT_MS = 1500
const LOCK_TIMEOUT_MS = 1000
const CODIGO = /^[a-z][a-z0-9_]{0,47}$/
const DATA = /^\d{4}-\d{2}-\d{2}$/
const EM_ABERTO = new Set(['PENDING', 'OVERDUE', 'AWAITING_RISK_ANALYSIS'])
const PAGAS = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH', 'DUNNING_RECEIVED'])
const ESTADOS = [...ESTADOS_PAGOS]

/** TTL da trava da varredura: até 8 assinaturas, as duas fases de cada uma, mais o banco. */
export function travaEfetivacaoMs(timeoutMs) {
  return TETO_ASSINATURAS_CANCELAMENTO * CHAMADAS_POR_ASSINATURA * timeoutMs + PIOR_CASO_BANCO_MS
}

// Falha de uma assinatura com código próprio (sem dado do Asaas).
class FalhaEfetivacao extends Error {
  constructor(codigo) {
    super(`efetivacao: ${codigo}`)
    this.name = 'FalhaEfetivacao'
    this.codigo = codigo
  }
}

const recusa = (err) => err?.name === 'ErroAsaas' && err.tipo === 'http_4xx' && err.status !== 429
const naoEncontrado = (err) => err?.name === 'ErroAsaas' && err.tipo === 'http_4xx' && err.status === 404

// Código gravado em `efetivacao_falha`; erro fora do Asaas (banco, evento, auditoria) → `banco` (transitório).
function codigoDaFalha(err) {
  if (err instanceof FalhaEfetivacao) return err.codigo
  if (err?.name !== 'ErroAsaas') return 'banco'
  if (err.tipo === 'http_4xx' && err.status === 429) return 'http_429'
  return typeof err.tipo === 'string' && CODIGO.test(err.tipo) ? err.tipo : 'desconhecido'
}

// Assinatura ainda em `cancelamento_solicitado` com data, na janela da fase A (até `encerra_em - 1`)
// ou da fase B (`encerra_em + 1`, depois da fase A). `$1` é o `hoje`.
const ELEGIVEL = `a.estado = 'cancelamento_solicitado' AND a.encerra_em IS NOT NULL
  AND ((a.asaas_encerrada_em IS NULL AND a.encerra_em <= $1::date + 1)
    OR (a.asaas_encerrada_em IS NOT NULL AND a.encerra_em < $1::date))`

async function resolverHoje(pool, hoje) {
  if (hoje !== undefined && hoje !== null) {
    if (typeof hoje !== 'string' || !DATA.test(hoje)) throw new TypeError('hoje inválido')
    return hoje
  }
  const { rows: [linha] } = await pool.query(`SELECT to_char(${HOJE}, 'YYYY-MM-DD') AS hoje`)
  return linha.hoje
}

// Abertas com data e assinatura elegível, não tentadas há pouco; nunca tentadas e mais antigas primeiro.
async function buscarElegiveis(pool, hoje, retentativaMs, lote) {
  const { rows } = await pool.query(
    `SELECT s.id, s.cliente_id FROM solicitacao_cancelamento s
      WHERE s.estado = 'aberta' AND s.encerra_em IS NOT NULL
        AND (s.efetivacao_tentada_em IS NULL
             OR s.efetivacao_tentada_em < now() - make_interval(secs => $2::double precision / 1000))
        AND EXISTS (SELECT 1 FROM assinatura a
                     WHERE a.solicitacao_cancelamento_id = s.id AND a.cliente_id = s.cliente_id AND ${ELEGIVEL})
      ORDER BY s.efetivacao_tentada_em NULLS FIRST, s.encerra_em, s.id
      LIMIT $3`,
    [hoje, retentativaMs, lote]
  )
  return rows
}

// Relida sob a trava: ainda aberta, com as assinaturas elegíveis (até 8; as demais no ciclo seguinte).
async function relerElegivel(pool, id, hoje) {
  const { rows: [solicitacao] } = await pool.query(
    `SELECT id, conta_titular_id, cliente_id, protocolo
       FROM solicitacao_cancelamento WHERE id = $1 AND estado = 'aberta'`,
    [id]
  )
  if (!solicitacao) return null
  const { rows: assinaturas } = await pool.query(
    `SELECT a.id, a.tipo, a.pedido_id, a.asaas_assinatura_id, to_char(a.encerra_em, 'YYYY-MM-DD') AS encerra_em,
            a.asaas_encerrada_em IS NOT NULL AS fase_a_concluida, a.asaas_encerramento, a.pendencia_codigos,
            COALESCE(a.asaas_put_recusado_em > now() - interval '24 hours', false) AS put_recente
       FROM assinatura a
      WHERE a.solicitacao_cancelamento_id = $2 AND a.cliente_id = $3 AND ${ELEGIVEL}
      ORDER BY a.encerra_em, a.id
      LIMIT $4`,
    [hoje, id, solicitacao.cliente_id, TETO_ASSINATURAS_CANCELAMENTO]
  )
  return { solicitacao, assinaturas }
}

/**
 * Um ciclo da varredura. Nunca lança. `asaas` null: só os alertas (`sem_adaptador` para quem tem
 * assinatura vencida). `hoje` (`AAAA-MM-DD`) só nos testes; padrão, a data do banco em São Paulo.
 *
 * @returns {Promise<{ encerradas: number, efetivadas: number, falhas: number, puladas: number, alertadas: number,
 *   pendenciasAlertadas: number }>}
 */
export async function efetivarCancelamentos({
  pool, asaas, trava, filas, log, lote = LOTE_PADRAO, timeoutMs = CANCELAMENTO_TIMEOUT_MS,
  retentativaMs = RETENTATIVA_PADRAO_MS, hoje
}) {
  const resultado = { encerradas: 0, efetivadas: 0, falhas: 0, puladas: 0, alertadas: 0, pendenciasAlertadas: 0 }
  let dia
  try {
    dia = await resolverHoje(pool, hoje)
  } catch (err) {
    log.error({ erro: err?.name, codigo: err?.code }, 'efetivação do cancelamento falhou')
    return resultado
  }
  if (asaas) {
    let elegiveis = []
    try {
      elegiveis = await buscarElegiveis(pool, dia, retentativaMs, lote)
    } catch (err) {
      log.error({ erro: err?.name, codigo: err?.code }, 'efetivação do cancelamento falhou')
    }
    // Um item com erro não derruba os outros.
    for (const item of elegiveis) {
      try {
        await efetivarUma({ pool, asaas, trava, log, timeoutMs, hoje: dia, item, resultado })
      } catch (err) {
        log.error({ erro: err?.name, codigo: err?.code }, 'efetivação de um cancelamento falhou')
      }
    }
  }
  await alertarEfetivacao({ pool, filas, log, lote, hoje: dia, comAdaptador: Boolean(asaas), resultado })
  await alertarPendencias({ pool, filas, log, lote, resultado })
  return resultado
}

async function efetivarUma({ pool, asaas, trava, log, timeoutMs, hoje, item, resultado }) {
  const ttl = travaEfetivacaoMs(timeoutMs)
  let token
  try {
    token = await trava.adquirir(item.cliente_id, ttl, 'cancelamento')
  } catch (err) {
    log.warn({ erro: err?.name }, 'trava da efetivação do cancelamento indisponível')
    resultado.puladas += 1
    return
  }
  if (!token) {
    resultado.puladas += 1
    return
  }
  // Para de chamar o Asaas quando o prazo restante da trava não cobre a próxima chamada.
  const limite = Date.now() + ttl - PIOR_CASO_BANCO_MS
  const chamar = (fn) => {
    if (Date.now() + timeoutMs > limite) throw new FalhaEfetivacao('timeout')
    return fn({ signal: AbortSignal.timeout(timeoutMs) })
  }
  try {
    const lida = await relerElegivel(pool, item.id, hoje)
    if (!lida || lida.assinaturas.length === 0) return
    const { solicitacao, assinaturas } = lida
    await pool.query('UPDATE solicitacao_cancelamento SET efetivacao_tentada_em = now() WHERE id = $1', [solicitacao.id])
    const codigos = []
    for (const assinatura of assinaturas) {
      try {
        if (!assinatura.fase_a_concluida) {
          Object.assign(assinatura, await faseA({ pool, asaas, chamar, assinatura }))
          resultado.encerradas += 1
        }
        if (assinatura.encerra_em < hoje) {
          await faseB({ pool, asaas, chamar, solicitacao, assinatura })
          resultado.efetivadas += 1
        }
      } catch (err) {
        // Nunca relança: a falha (inclusive de banco) conta no contador e as demais assinaturas seguem.
        const codigo = codigoDaFalha(err)
        codigos.push(codigo)
        log.warn({ codigo: 'efetivacao_falha', tipo: codigo, erro: codigo === 'banco' ? err?.code ?? err?.name : undefined },
          'cancelamento não efetivado')
        // Prazo da trava esgotado: as demais ficam para o ciclo seguinte.
        if (err instanceof FalhaEfetivacao && codigo === 'timeout') break
      }
    }
    if (codigos.length > 0) {
      resultado.falhas += 1
      await pool.query(
        `UPDATE solicitacao_cancelamento SET efetivacao_falha = $2, efetivacao_falhas = efetivacao_falhas + 1
          WHERE id = $1`,
        [solicitacao.id, codigos.find((c) => FALHAS_PERMANENTES.includes(c)) ?? codigos[0]]
      )
    } else {
      // Ciclo sem falha zera o contador (contas efetivadas e domínio com data futura não alertam).
      await pool.query(
        `UPDATE solicitacao_cancelamento SET efetivacao_falha = NULL, efetivacao_falhas = 0
          WHERE id = $1 AND (efetivacao_falha IS NOT NULL OR efetivacao_falhas <> 0)`,
        [solicitacao.id]
      )
    }
  } finally {
    try {
      await trava.liberar(item.cliente_id, token, 'cancelamento')
    } catch (err) {
      // A trava vence sozinha pelo TTL.
      log.warn({ erro: err?.name }, 'falha ao liberar a trava da efetivação do cancelamento')
    }
  }
}

// Lista das cobranças da assinatura (só as dela): 404 → null (removida); `temMais` → `faturas_demais`.
async function listar(asaas, chamar, asaasId) {
  let lista
  try {
    lista = await chamar((opcoes) => asaas.listarFaturas(asaasId, opcoes))
  } catch (err) {
    if (naoEncontrado(err)) return null
    throw err
  }
  if (lista.temMais) throw new FalhaEfetivacao('faturas_demais')
  return lista.itens.filter((item) => item.subscription === asaasId)
}

// Classificação pela `encerra_em` da assinatura (Decisão 3.2 do plano), a favor do titular: vencimento
// na própria `encerra_em` (pedido no dia do vencimento: `encerra_em = base`) já é ciclo seguinte.
function classificar(itens, encerraEm) {
  const futuras = []
  let divida = false
  let pagaApos = false
  let aConferir = false
  for (const item of itens) {
    const depois = item.vencimento >= encerraEm
    if (EM_ABERTO.has(item.status)) {
      if (depois) futuras.push(item)
      else divida = true
    } else if (depois) {
      if (PAGAS.has(item.status)) pagaApos = true
      else aConferir = true
    }
  }
  const pendencias = [divida && 'divida_em_aberto', pagaApos && 'paga_apos_encerramento', aConferir && 'a_conferir']
    .filter(Boolean)
  return { futuras, divida, pendencias }
}

// Remove até TETO_FUTURAS_POR_CICLO futuras. Recusas (4xx exceto 429; 404 = já removida) → relê a lista
// 1 vez no fim: viraram pagas ou sumiram → segue; alguma ainda em aberto → `remocao_recusada`. Acima do
// teto → `futura_restante`.
async function removerFuturas({ asaas, chamar, asaasId, futuras }) {
  const recusadas = new Set()
  for (const futura of futuras.slice(0, TETO_FUTURAS_POR_CICLO)) {
    try {
      await chamar((opcoes) => asaas.removerCobranca(futura.id, opcoes))
    } catch (err) {
      if (!recusa(err)) throw err
      recusadas.add(futura.id)
    }
  }
  if (recusadas.size > 0) {
    const itens = await listar(asaas, chamar, asaasId)
    if (itens?.some((item) => recusadas.has(item.id) && EM_ABERTO.has(item.status))) {
      throw new FalhaEfetivacao('remocao_recusada')
    }
  }
  if (futuras.length > TETO_FUTURAS_POR_CICLO) throw new FalhaEfetivacao('futura_restante')
}

// CAS da fase A: só a assinatura ainda pendente e sem encerramento gravado.
async function gravarFaseA(pool, assinaturaId, encerramento, pendencias) {
  const { rowCount } = await pool.query(
    `UPDATE assinatura SET asaas_encerrada_em = now(), asaas_encerramento = $2, pendencia_codigos = $3::text[]
      WHERE id = $1 AND estado = 'cancelamento_solicitado' AND asaas_encerrada_em IS NULL`,
    [assinaturaId, encerramento, pendencias]
  )
  if (rowCount !== 1) throw new FalhaEfetivacao('cas_sem_linha')
  return { fase_a_concluida: true, asaas_encerramento: encerramento, pendencia_codigos: pendencias }
}

// Fase A (Decisão 3 do plano): futuras removidas antes do PUT do `endDate`; PUT recusado (4xx exceto
// 429) → plano B; PUT aceito com `endDate` relido diferente → `data_fim_divergente`, sem DELETE.
async function faseA({ pool, asaas, chamar, assinatura }) {
  const asaasId = assinatura.asaas_assinatura_id
  const encerraEm = assinatura.encerra_em
  // Removida fora do sistema (ou DELETE do plano B sem resposta): a dívida não dá mais para avaliar.
  const removidaFora = () => gravarFaseA(pool, assinatura.id, 'removida', ['a_conferir'])
  const lida = await chamar((opcoes) => asaas.lerAssinatura(asaasId, opcoes))
  if (lida.removida) return removidaFora()
  let itens = await listar(asaas, chamar, asaasId)
  if (!itens) return removidaFora()
  let classe = classificar(itens, encerraEm)
  await removerFuturas({ asaas, chamar, asaasId, futuras: classe.futuras })

  if (lida.dataFim !== encerraEm) {
    let recusado = true
    // Com dívida, o PUT recusado desta assinatura só se repete 1 vez por dia.
    if (!(classe.divida && assinatura.put_recente)) {
      try {
        await chamar((opcoes) => asaas.encerrarAssinatura(asaasId, encerraEm, opcoes))
        recusado = false
      } catch (err) {
        if (!recusa(err)) throw err
      }
      if (!recusado) {
        const conferida = await chamar((opcoes) => asaas.lerAssinatura(asaasId, opcoes))
        if (conferida.removida) return removidaFora()
        if (conferida.dataFim !== encerraEm) throw new FalhaEfetivacao('data_fim_divergente')
      } else if (classe.divida) {
        await pool.query('UPDATE assinatura SET asaas_put_recusado_em = now() WHERE id = $1', [assinatura.id])
      }
    }
    if (recusado) {
      // Plano B: com dívida, nunca DELETE (saída manual); sem dívida, remove a assinatura.
      if (classe.divida) throw new FalhaEfetivacao('encerramento_recusado_com_divida')
      try {
        await chamar((opcoes) => asaas.removerAssinatura(asaasId, opcoes))
      } catch (err) {
        if (!naoEncontrado(err)) throw err
      }
      return gravarFaseA(pool, assinatura.id, 'removida', classe.pendencias)
    }
  }

  // Releitura: futura gerada no meio do caminho também sai (mesmo teto).
  itens = await listar(asaas, chamar, asaasId)
  if (!itens) return removidaFora()
  classe = classificar(itens, encerraEm)
  await removerFuturas({ asaas, chamar, asaasId, futuras: classe.futuras })
  return gravarFaseA(pool, assinatura.id, 'data_fim', [])
}

// Fase B (Decisão 4 do plano): conferência final no Asaas e transação curta.
async function faseB({ pool, asaas, chamar, solicitacao, assinatura }) {
  const asaasId = assinatura.asaas_assinatura_id
  const pendencias = new Set(assinatura.pendencia_codigos ?? [])
  const itens = await listar(asaas, chamar, asaasId)
  if (itens) {
    const classe = classificar(itens, assinatura.encerra_em)
    if (classe.futuras.length > 0) {
      // Gerada apesar do `endDate`: remove e não efetiva neste ciclo.
      await removerFuturas({ asaas, chamar, asaasId, futuras: classe.futuras })
      throw new FalhaEfetivacao('futura_restante')
    }
    for (const codigo of classe.pendencias) pendencias.add(codigo)
  }
  const codigos = CODIGOS_PENDENCIA.filter((c) => pendencias.has(c))
  const desfecho = await efetivarAssinatura({ pool, solicitacao, assinatura, pendencias: codigos })
  if (desfecho !== 'efetivada') throw new FalhaEfetivacao(desfecho)
}

// Transação curta, cada UPDATE com `rowCount` conferido. Devolve `efetivada` ou `cas_sem_linha`.
async function efetivarAssinatura({ pool, solicitacao, assinatura, pendencias }) {
  // Sem requisição de origem: id próprio do worker, o mesmo no evento e na auditoria.
  const requestId = `worker-efetivacao-cancelamento-${randomUUID()}`
  const conexao = await pool.connect()
  let erroDaConexao
  try {
    await conexao.query('BEGIN')
    await conexao.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
    const { rowCount } = await conexao.query(
      `UPDATE assinatura SET estado = 'cancelada', pendencia_codigos = $2::text[]
        WHERE id = $1 AND estado = 'cancelamento_solicitado' AND asaas_encerrada_em IS NOT NULL`,
      [assinatura.id, pendencias]
    )
    if (rowCount !== 1) {
      await conexao.query('ROLLBACK')
      return 'cas_sem_linha'
    }
    await conexao.query(
      `UPDATE assinatura_alteracao SET estado = 'falhou', falha_motivo = 'assinatura_cancelada', concluida_em = now()
        WHERE assinatura_id = $1 AND estado = 'pendente'`,
      [assinatura.id]
    )
    await conexao.query(
      `UPDATE pedido SET estado = 'cancelado'
        WHERE id = $1 AND estado = ANY($2::text[])
          AND NOT EXISTS (SELECT 1 FROM assinatura a WHERE a.pedido_id = $1 AND a.estado <> 'cancelada')`,
      [assinatura.pedido_id, ESTADOS]
    )
    await conexao.query(
      `UPDATE solicitacao_cancelamento
          SET estado = 'efetivada', efetivada_em = now(), efetivacao_falha = NULL, efetivacao_falhas = 0
        WHERE id = $1 AND estado = 'aberta'
          AND NOT EXISTS (SELECT 1 FROM assinatura a
                           WHERE a.solicitacao_cancelamento_id = $1 AND a.estado = 'cancelamento_solicitado')`,
      [solicitacao.id]
    )
    await registrarEvento(conexao, {
      nome: 'assinatura_cancelada',
      agregado: { tipo: 'assinatura', id: assinatura.id },
      chaveIdempotencia: `assinatura_cancelada-${assinatura.id}`,
      payload: {
        assinaturaId: assinatura.id,
        pedidoId: assinatura.pedido_id,
        contaId: solicitacao.conta_titular_id,
        solicitacaoId: solicitacao.id,
        tipo: assinatura.tipo,
        encerraEm: assinatura.encerra_em,
        canceladaEm: new Date().toISOString(),
        houveReembolso: false
      },
      requestId
    })
    await registrarAuditoria(conexao, {
      autor: { tipo: 'sistema', id: null },
      acao: 'assinatura_cancelada',
      alvo: { tipo: 'assinatura', id: assinatura.id },
      resultado: 'sucesso',
      ip: null,
      requestId,
      detalhes: {
        protocolo: solicitacao.protocolo,
        encerra_em: assinatura.encerra_em,
        encerramento: assinatura.asaas_encerramento,
        pendencias
      }
    })
    await conexao.query('COMMIT')
    return 'efetivada'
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

// Com adaptador: falha há FALHAS_PARA_ALERTA ciclos seguidos ou permanente. Sem adaptador: assinatura
// elegível (`sem_adaptador`). Nos dois, sem alerta nas últimas 24 h.
async function alertarEfetivacao({ pool, filas, log, lote, hoje, comAdaptador, resultado }) {
  let paraAlertar = []
  try {
    const sem24h = "(s.efetivacao_alertada_em IS NULL OR s.efetivacao_alertada_em < now() - interval '24 hours')"
    const { rows } = comAdaptador
      ? await pool.query(
        `SELECT s.id, s.conta_titular_id, s.protocolo, s.efetivacao_falha AS codigo, s.efetivacao_falhas, s.efetivacao_geracao
           FROM solicitacao_cancelamento s
          WHERE s.estado = 'aberta' AND s.efetivacao_falha IS NOT NULL
            AND (s.efetivacao_falhas >= $1 OR s.efetivacao_falha = ANY($2::text[])) AND ${sem24h}
          ORDER BY s.encerra_em, s.id
          LIMIT $3`,
        [FALHAS_PARA_ALERTA, FALHAS_PERMANENTES, lote]
      )
      : await pool.query(
        `SELECT s.id, s.conta_titular_id, s.protocolo, 'sem_adaptador' AS codigo, s.efetivacao_falhas, s.efetivacao_geracao
           FROM solicitacao_cancelamento s
          WHERE s.estado = 'aberta' AND s.encerra_em IS NOT NULL AND ${sem24h}
            AND EXISTS (SELECT 1 FROM assinatura a
                         WHERE a.solicitacao_cancelamento_id = s.id AND a.cliente_id = s.cliente_id AND ${ELEGIVEL})
          ORDER BY s.encerra_em, s.id
          LIMIT $2`,
        [hoje, lote]
      )
    paraAlertar = rows
  } catch (err) {
    log.warn({ erro: err?.name, codigo: err?.code }, 'alerta de efetivação do cancelamento falhou')
  }
  for (const linha of paraAlertar) {
    const { codigo } = linha
    const geracao = linha.efetivacao_geracao + 1
    try {
      await comPrazo(filas.alertas.add('cancelamento_efetivacao',
        {
          tipo: 'cancelamento_efetivacao',
          codigo,
          solicitacaoId: linha.id,
          contaId: linha.conta_titular_id,
          protocolo: linha.protocolo,
          falhas: linha.efetivacao_falhas
        },
        { jobId: `alerta-cancelamento_efetivacao-${codigo}-${linha.id}-${geracao}` }))
    } catch (err) {
      // Erro do ioredis traz host e porta: só o nome.
      log.warn({ codigo, erro: err?.name }, 'alerta de efetivação do cancelamento não enfileirado')
      continue
    }
    try {
      const { rowCount } = await pool.query(
        `UPDATE solicitacao_cancelamento SET efetivacao_geracao = $2, efetivacao_alertada_em = now()
          WHERE id = $1 AND efetivacao_geracao = $3
            AND (efetivacao_alertada_em IS NULL OR efetivacao_alertada_em < now() - interval '24 hours')`,
        [linha.id, geracao, linha.efetivacao_geracao]
      )
      if (rowCount === 1) resultado.alertadas += 1
    } catch (err) {
      log.warn({ codigo: err?.code ?? err?.name }, 'marca do alerta de efetivação do cancelamento não gravada')
    }
  }
}

// Assinatura `cancelada` com pendência financeira ainda não alertada: um job por código; a marca só
// depois de todos aceitos (fila fora → o ciclo seguinte reenvia; o `jobId` deduplica).
async function alertarPendencias({ pool, filas, log, lote, resultado }) {
  let paraAlertar = []
  try {
    const { rows } = await pool.query(
      `SELECT a.id, a.tipo, a.pendencia_codigos, s.id AS solicitacao_id, s.protocolo
         FROM assinatura a
         LEFT JOIN solicitacao_cancelamento s ON s.id = a.solicitacao_cancelamento_id
        WHERE a.estado = 'cancelada' AND cardinality(a.pendencia_codigos) > 0 AND a.pendencia_alertada_em IS NULL
        ORDER BY a.id
        LIMIT $1`,
      [lote]
    )
    paraAlertar = rows
  } catch (err) {
    log.warn({ erro: err?.name, codigo: err?.code }, 'alerta de pendência do cancelamento falhou')
  }
  for (const linha of paraAlertar) {
    let aceitos = true
    for (const codigo of linha.pendencia_codigos) {
      try {
        await comPrazo(filas.alertas.add('cancelamento_pendencia_financeira',
          {
            tipo: 'cancelamento_pendencia_financeira',
            codigo,
            assinaturaId: linha.id,
            assinaturaTipo: linha.tipo,
            solicitacaoId: linha.solicitacao_id,
            protocolo: linha.protocolo
          },
          { jobId: `alerta-cancelamento_pendencia_financeira-${codigo}-${linha.id}-1` }))
      } catch (err) {
        log.warn({ codigo, erro: err?.name }, 'alerta de pendência do cancelamento não enfileirado')
        aceitos = false
        break
      }
    }
    if (!aceitos) continue
    try {
      const { rowCount } = await pool.query(
        'UPDATE assinatura SET pendencia_alertada_em = now() WHERE id = $1 AND pendencia_alertada_em IS NULL',
        [linha.id]
      )
      if (rowCount === 1) resultado.pendenciasAlertadas += 1
    } catch (err) {
      log.warn({ codigo: err?.code ?? err?.name }, 'marca do alerta de pendência do cancelamento não gravada')
    }
  }
}

/**
 * Inicia o laço, na forma de `iniciarCalculoDatasCancelamento`: um ciclo logo ao iniciar e os
 * seguintes a cada `intervaloMs` depois do fim do anterior. `aoCiclo` só nos testes. `close()`
 * cancela o próximo ciclo e espera o que estiver em curso.
 *
 * @returns {{ close: () => Promise<void> }}
 */
export function iniciarEfetivacaoCancelamentos({
  pool, asaas, trava, filas, log, intervaloMs = INTERVALO_PADRAO_MS, lote = LOTE_PADRAO,
  timeoutMs = CANCELAMENTO_TIMEOUT_MS, retentativaMs = RETENTATIVA_PADRAO_MS, aoCiclo
}) {
  let parado = false
  let timer
  let emCurso = null

  async function rodar() {
    try {
      const resultado = await efetivarCancelamentos({ pool, asaas, trava, filas, log, lote, timeoutMs, retentativaMs })
      aoCiclo?.(resultado)
    } catch (err) {
      log.error({ erro: err?.name }, 'ciclo da efetivação do cancelamento falhou')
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
  log.info({ intervaloMs, comAdaptador: Boolean(asaas) }, 'efetivação do cancelamento iniciada')

  return {
    async close() {
      parado = true
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}
