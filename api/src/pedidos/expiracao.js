// Varredura que expira o pedido nunca pago (CIT-291; ADRs 0008, 0011, 0013 e 0014), no worker, no molde
// de `painel/efetivacao-cancelamento.js`. Pedido `aguardando_pagamento` (sem domínio pago, sem fatura
// retida) cuja 1ª cobrança venceu há `V + 7 dias corridos + 3 dias úteis`: sob a trava `expiracao` do
// pedido (ocupada → pula), `expiracao_tentada_em` antes do Asaas e, no Asaas primeiro, cobrança a
// cobrança: (1) leitura e corte gravado (`expiracao_vencimento` e as ids em `expiracao_cobrancas`, por
// união) antes de qualquer DELETE; (2) remoção das cobranças em aberto de todas as assinaturas e nova
// listagem; (3) remoção das assinaturas com CAS em `asaas_encerrada_em`; por fim, transação condicional:
// pedido `expirado`, assinaturas `cancelada` e uma única auditoria `pedido_expirado`. Pagamento detectado
// depois do corte gravado → `conflito` (permanente). Alertas: `expiracao_pedido` (1 por dia),
// `expiracao_fatura_paga` (1 por dia) e `expiracao_pagamento_parcial` (1 por pedido). Log só com códigos
// e contagens: nunca e-mail, token nem ids do Asaas. Status fora de `STATUS_SEGUROS` falha fechado:
// `status_desconhecido` (aborto com alerta) antes do corte, `conflito` depois.
import { randomUUID } from 'node:crypto'
import { registrarAuditoria } from '../auditoria/servico.js'
import { comPrazo } from '../fila/prazo.js'
import { dataLocal, FUSO, somarDias, somarDiasUteis } from '../dominios/dias-uteis.js'

export const INTERVALO_PADRAO_MS = 60000
export const LOTE_PADRAO = 10
// Recuo da falha transitória e do pedido em andamento (corte gravado).
export const RETENTATIVA_PADRAO_MS = 600000
// Recuo dos demais (`nao_vencido`, `fatura_paga`, `em_analise_de_risco`).
export const RECUO_PADRAO_MS = 86400000
export const TIMEOUT_PADRAO_MS = 10000
// Pré-filtro sem Asaas: 3 dias de vencimento + 7 corridos + ao menos 3 úteis.
export const DIAS_PRE_FILTRO = 13
export const DIAS_CORRIDOS = 7
export const DIAS_UTEIS_FOLGA = 3
export const TETO_ASSINATURAS = 2
// Cobranças removidas por assinatura em cada ciclo.
export const TETO_COBRANCAS_POR_CICLO = 5
// Por assinatura e ciclo: lerAssinatura 1 + listarFaturas 2 + removerCobranca 5 + buscarPagamento 1 +
// removerAssinatura 1 + lerAssinatura 1 + folga 1.
export const CHAMADAS_POR_ASSINATURA = 12
// Banco sob a trava, no pior caso (cada consulta até 2 s no cliente mais 2 s de conexão): marca, leituras,
// corte, contadores, CAS, releitura, transação final e resultado (~30 × 4 s).
export const PIOR_CASO_BANCO_MS = 120000
export const FALHAS_PARA_ALERTA = 3
// Vocabulário fechado de `expiracao_falha` (CHECK da migração 1796200000000).
export const ABORTOS = Object.freeze(['fatura_paga', 'em_analise_de_risco', 'status_desconhecido'])
export const FALHAS_TRANSITORIAS = Object.freeze([
  'http_5xx', 'http_429', 'timeout', 'rede', 'resposta_invalida', 'banco', 'cobranca_restante',
  'assinatura_nao_removida', 'orcamento_esgotado'
])
export const FALHAS_PERMANENTES = Object.freeze([
  'sem_cobranca', 'faturas_demais', 'remocao_recusada', 'assinatura_removida_fora', 'conflito'
])

const STATEMENT_TIMEOUT_MS = 1500
const LOCK_TIMEOUT_MS = 1000
const ERROS_ASAAS = new Set(['http_5xx', 'timeout', 'rede', 'resposta_invalida'])
// Únicos status com que o pedido expira (as cobranças em aberto, removidas). Qualquer outro, inclusive
// `REFUNDED` e afins (houve dinheiro: decisão da equipe) e status futuro do Asaas, impede a expiração.
export const STATUS_SEGUROS = Object.freeze(['PENDING', 'OVERDUE'])
const ABERTAS = new Set(STATUS_SEGUROS)
const PAGAS = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH', 'DUNNING_RECEIVED'])
const EM_ANALISE = 'AWAITING_RISK_ANALYSIS'

/** TTL da trava do pedido: até 2 assinaturas com o orçamento inteiro de chamadas, mais o banco. */
export function travaExpiracaoMs(timeoutMs) {
  return TETO_ASSINATURAS * CHAMADAS_POR_ASSINATURA * timeoutMs + PIOR_CASO_BANCO_MS
}

/** Último dia do prazo (`AAAA-MM-DD`): o 3º dia útil estritamente depois de `V + 7`. Expira quando `hoje > limite`. */
export function limiteExpiracao(vencimento) {
  return somarDiasUteis(somarDias(vencimento, DIAS_CORRIDOS), DIAS_UTEIS_FOLGA)
}

// Falha do pedido com código do vocabulário (sem dado do Asaas).
class FalhaExpiracao extends Error {
  constructor(codigo) {
    super(`expiracao: ${codigo}`)
    this.name = 'FalhaExpiracao'
    this.codigo = codigo
  }
}

const recusa = (err) => err?.name === 'ErroAsaas' && err.tipo === 'http_4xx' && err.status !== 429 && err.status !== 404

// Código gravado em `expiracao_falha`; erro fora do Asaas (banco, auditoria, gancho) → `banco`. Outro 4xx
// (fora da remoção de cobrança) não tem código próprio no vocabulário: `resposta_invalida`.
function codigoDaFalha(err) {
  if (err instanceof FalhaExpiracao) return err.codigo
  if (err?.name !== 'ErroAsaas') return 'banco'
  if (err.tipo === 'http_4xx' && err.status === 429) return 'http_429'
  return ERROS_ASAAS.has(err.tipo) ? err.tipo : 'resposta_invalida'
}

// Pedido na seleção. `$1` agora, `$2` recuo da transitória e do em andamento (ms), `$3` recuo dos demais
// (ms), `$4` permanentes, `$5` transitórias. Sem bruto `pendente` do webhook de assinatura do pedido (o
// join é pelo id do Asaas).
const ELEGIVEL = `p.estado = 'aguardando_pagamento' AND p.dominio_pago_em IS NULL AND p.fatura_retida = false
  AND p.criado_em < $1::timestamptz - interval '${DIAS_PRE_FILTRO} days'
  AND (p.expiracao_falha IS NULL OR NOT (p.expiracao_falha = ANY($4::text[])))
  AND NOT EXISTS (SELECT 1 FROM assinatura a JOIN asaas_webhook_evento e ON e.assinatura_id = a.asaas_assinatura_id
                   WHERE a.pedido_id = p.id AND e.situacao = 'pendente')
  AND (p.expiracao_tentada_em IS NULL
       OR ((p.expiracao_falha = ANY($5::text[]) OR p.expiracao_vencimento IS NOT NULL)
           AND p.expiracao_tentada_em < $1::timestamptz - make_interval(secs => $2::double precision / 1000))
       OR p.expiracao_tentada_em < $1::timestamptz - make_interval(secs => $3::double precision / 1000))`

function parametrosElegivel(instante, retentativaMs, recuoMs) {
  return [instante, retentativaMs, recuoMs, FALHAS_PERMANENTES, FALHAS_TRANSITORIAS]
}

// Nunca tentados primeiro, depois os mais antigos (sem starvation pelos recuados).
async function buscarElegiveis(pool, instante, retentativaMs, recuoMs, lote) {
  const { rows } = await pool.query(
    `SELECT p.id FROM pedido p
      WHERE ${ELEGIVEL}
      ORDER BY p.expiracao_tentada_em NULLS FIRST, p.criado_em, p.id
      LIMIT $6`,
    [...parametrosElegivel(instante, retentativaMs, recuoMs), lote]
  )
  return rows
}

// Marca da tentativa antes do Asaas, sob a trava e com a mesma elegibilidade (outra instância pode ter
// acabado de tentar): sem linha → para, sem chamada.
async function marcarTentativa(pool, pedidoId, instante, retentativaMs, recuoMs) {
  const { rows: [pedido] } = await pool.query(
    `UPDATE pedido p SET expiracao_tentada_em = $1::timestamptz
      WHERE p.id = $6 AND ${ELEGIVEL}
      RETURNING p.id, to_char(p.expiracao_vencimento, 'YYYY-MM-DD') AS vencimento`,
    [...parametrosElegivel(instante, retentativaMs, recuoMs), pedidoId]
  )
  return pedido ?? null
}

// Assinaturas do pedido, `contas` primeiro.
async function lerAssinaturas(pool, pedidoId) {
  const { rows } = await pool.query(
    `SELECT id, tipo, asaas_assinatura_id, estado, asaas_encerrada_em IS NOT NULL AS encerrada, expiracao_cobrancas,
            expiracao_cobrancas_confirmadas
       FROM assinatura WHERE pedido_id = $1
      ORDER BY (tipo <> 'contas'), id`,
    [pedidoId]
  )
  return rows
}

async function emTransacao(pool, fn) {
  const conexao = await pool.connect()
  let erroDaConexao
  try {
    await conexao.query('BEGIN')
    await conexao.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
    const valor = await fn(conexao)
    await conexao.query('COMMIT')
    return valor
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

// Desfaz a transação sem erro (resultado esperado, não falha de banco).
class Desfazer extends Error {
  constructor(valor) {
    super('desfazer')
    this.valor = valor
  }
}

async function transacaoCondicional(pool, fn) {
  try {
    return await emTransacao(pool, fn)
  } catch (err) {
    if (err instanceof Desfazer) return err.valor
    throw err
  }
}

const UNIAO = 'ARRAY(SELECT DISTINCT x FROM unnest(expiracao_cobrancas || $2::text[]) x ORDER BY x)'

// União das ids em `expiracao_cobrancas` (nunca encolhe); devolve a lista gravada.
async function unirCobrancas(executor, assinaturaId, ids) {
  const { rows: [linha] } = await executor.query(
    `UPDATE assinatura SET expiracao_cobrancas = ${UNIAO} WHERE id = $1 RETURNING expiracao_cobrancas`,
    [assinaturaId, ids]
  )
  return linha?.expiracao_cobrancas ?? ids
}

// Corte gravado antes de qualquer DELETE, numa transação curta. false: o pedido saiu de
// `aguardando_pagamento` (ou ganhou domínio pago) antes.
async function gravarCorte(pool, pedidoId, vencimento, porAssinatura) {
  return transacaoCondicional(pool, async (conexao) => {
    const { rowCount } = await conexao.query(
      `UPDATE pedido SET expiracao_vencimento = COALESCE(expiracao_vencimento, $2::date)
        WHERE id = $1 AND estado = 'aguardando_pagamento' AND dominio_pago_em IS NULL`,
      [pedidoId, vencimento]
    )
    if (rowCount !== 1) throw new Desfazer(false)
    for (const { assinatura, ids } of porAssinatura) {
      if (ids.length > 0) assinatura.expiracao_cobrancas = await unirCobrancas(conexao, assinatura.id, ids)
    }
    return true
  })
}

// Lista das cobranças da assinatura (só as dela): 404 → null (removida); `temMais` → `faturas_demais`.
async function listar(asaas, chamar, asaasId) {
  let lista
  try {
    lista = await chamar((opcoes) => asaas.listarFaturas(asaasId, opcoes))
  } catch (err) {
    if (err?.name === 'ErroAsaas' && err.status === 404) return null
    throw err
  }
  if (lista.temMais) throw new FalhaExpiracao('faturas_demais')
  return lista.itens.filter((item) => item.subscription === asaasId)
}

function situacaoDePagamento(itens) {
  if (itens.some((item) => PAGAS.has(item.status))) return 'fatura_paga'
  if (itens.some((item) => item.status === EM_ANALISE)) return 'em_analise_de_risco'
  if (itens.some((item) => !ABERTAS.has(item.status))) return 'status_desconhecido'
  return null
}

const idsAbertas = (itens) => itens.filter((item) => ABERTAS.has(item.status)).map((item) => item.id)

/**
 * Um ciclo da varredura. Nunca lança. `asaas` null: só os alertas. `agora` (função que devolve o
 * instante, ou o próprio instante) só nos testes: define `hoje` (data de São Paulo) e os instantes
 * gravados e comparados pela varredura. `ganchos` só nos testes: `aposFase2({ pedidoId })` (depois da
 * remoção das cobranças) e `antesDaFinal({ pedidoId })` (antes da transação final); exceção num gancho
 * conta como falha `banco`. `deveParar()` verdadeiro interrompe o lote entre um pedido e outro.
 *
 * @returns {Promise<{ expirados: number, naoVencidos: number, abortados: number, falhas: number,
 *   puladas: number, alertados: number, parciaisAlertados: number }>}
 */
export async function expirarPedidos({
  pool, asaas, trava, filas, log, lote = LOTE_PADRAO, timeoutMs = TIMEOUT_PADRAO_MS,
  retentativaMs = RETENTATIVA_PADRAO_MS, recuoMs = RECUO_PADRAO_MS, agora = () => new Date(), ganchos = {},
  deveParar = () => false
}) {
  const resultado = { expirados: 0, naoVencidos: 0, abortados: 0, falhas: 0, puladas: 0, alertados: 0, parciaisAlertados: 0 }
  let instante
  let hoje
  try {
    instante = new Date(typeof agora === 'function' ? agora() : agora)
    hoje = dataLocal(instante)
  } catch (err) {
    log.error({ erro: err?.name }, 'expiração dos pedidos falhou')
    return resultado
  }
  const contexto = { pool, asaas, trava, filas, log, timeoutMs, retentativaMs, recuoMs, instante, hoje, ganchos, resultado }
  if (asaas) {
    let elegiveis = []
    try {
      elegiveis = await buscarElegiveis(pool, instante, retentativaMs, recuoMs, lote)
    } catch (err) {
      log.error({ erro: err?.name, codigo: err?.code }, 'expiração dos pedidos falhou')
    }
    // Um pedido com erro não derruba os outros.
    for (const item of elegiveis) {
      if (deveParar()) break
      try {
        await expirarUm({ ...contexto, pedidoId: item.id })
      } catch (err) {
        log.error({ erro: err?.name, codigo: err?.code }, 'expiração de um pedido falhou')
      }
    }
  }
  await alertarFalhas({ pool, filas, log, lote, instante, hoje, resultado })
  await alertarParciais({ pool, filas, log, lote, instante, resultado })
  return resultado
}

async function expirarUm(contexto) {
  const { pool, trava, log, timeoutMs, retentativaMs, recuoMs, instante, pedidoId, resultado } = contexto
  const ttl = travaExpiracaoMs(timeoutMs)
  let token
  try {
    token = await trava.adquirir(pedidoId, ttl, 'expiracao')
  } catch (err) {
    log.warn({ erro: err?.name }, 'trava da expiração do pedido indisponível')
    resultado.puladas += 1
    return
  }
  if (!token) {
    resultado.puladas += 1
    return
  }
  // Orçamento de chamadas ao Asaas (por assinatura pendente) e prazo restante da trava.
  const limite = Date.now() + ttl - PIOR_CASO_BANCO_MS
  const estado = { chamadas: 0, orcamento: CHAMADAS_POR_ASSINATURA }
  const chamar = (fn) => {
    if (estado.chamadas >= estado.orcamento) throw new FalhaExpiracao('orcamento_esgotado')
    if (Date.now() + timeoutMs > limite) throw new FalhaExpiracao('timeout')
    estado.chamadas += 1
    return fn({ signal: AbortSignal.timeout(timeoutMs) })
  }
  try {
    const pedido = await marcarTentativa(pool, pedidoId, instante, retentativaMs, recuoMs)
    if (!pedido) return
    let desfecho
    try {
      desfecho = await processar({ ...contexto, pedido, chamar, estado })
    } catch (err) {
      desfecho = codigoDaFalha(err)
      log.warn({ codigo: 'expiracao_falha', tipo: desfecho, erro: desfecho === 'banco' ? err?.code ?? err?.name : undefined },
        'pedido não expirado')
    }
    try {
      await registrarDesfecho({ ...contexto, desfecho })
    } catch (err) {
      // Falha engolida: `expiracao_falhas` não é incrementado neste ciclo; o recuo já foi gravado por
      // `marcarTentativa`, então o pedido só volta à seleção depois dele.
      log.warn({ codigo: err?.code ?? err?.name }, 'desfecho da expiração do pedido não gravado')
    }
  } finally {
    try {
      await trava.liberar(pedidoId, token, 'expiracao')
    } catch (err) {
      // A trava vence sozinha pelo TTL.
      log.warn({ erro: err?.name }, 'falha ao liberar a trava da expiração do pedido')
    }
  }
}

// Fases 1 a 3 e a transação final (Decisão 4 do plano). Devolve `expirado`, `nao_vencido`, `saiu` (o
// pedido deixou de ser elegível sem nada removido), um aborto (`fatura_paga`, `em_analise_de_risco`,
// `status_desconhecido`) ou
// lança `FalhaExpiracao`/erro do Asaas ou do banco.
async function processar({ pool, asaas, chamar, estado, pedido, hoje, ganchos }) {
  const assinaturas = await lerAssinaturas(pool, pedido.id)
  const pendentes = assinaturas.filter((a) => a.estado === 'ativa' && !a.encerrada).slice(0, TETO_ASSINATURAS)
  estado.orcamento = CHAMADAS_POR_ASSINATURA * Math.max(1, pendentes.length)
  // Em andamento: corte gravado (vencimento) ou ids guardadas numa assinatura ainda sem marca de encerramento
  // (as marcadas não contam: "Dar novo prazo" no ADR 0014 só zera as ids das sem `asaas_encerrada_em`).
  let emAndamento = pedido.vencimento !== null || assinaturas.some((a) => !a.encerrada && a.expiracao_cobrancas.length > 0)

  // Fase 1: leitura e corte.
  const listadas = new Map()
  const retomadas = new Set()
  for (const assinatura of pendentes) {
    const lida = await chamar((opcoes) => asaas.lerAssinatura(assinatura.asaas_assinatura_id, opcoes))
    const itens = lida.removida ? null : await listar(asaas, chamar, assinatura.asaas_assinatura_id)
    if (itens) {
      listadas.set(assinatura.id, itens)
    } else if (emAndamento) {
      // Removida no Asaas depois do corte (entre o DELETE e o CAS de um ciclo anterior): retomada pelas
      // ids guardadas (talvez nenhuma, se não havia cobrança em aberto no corte) e marca pelo CAS.
      // Assinatura viva com listagem 404 não é retomada (a fase 3 a marcaria sem removê-la).
      if (!lida.removida) throw new FalhaExpiracao('resposta_invalida')
      retomadas.add(assinatura.id)
    } else {
      throw new FalhaExpiracao('assinatura_removida_fora')
    }
  }
  const todos = [...listadas.values()].flat()
  let vencimento = pedido.vencimento
  if (!emAndamento) {
    if (todos.length === 0) throw new FalhaExpiracao('sem_cobranca')
    vencimento = todos.reduce((menor, item) => item.vencimento < menor ? item.vencimento : menor, todos[0].vencimento)
    if (!(hoje > limiteExpiracao(vencimento))) return 'nao_vencido'
  }
  const pagamento = situacaoDePagamento(todos)
  if (pagamento) {
    if (emAndamento) throw new FalhaExpiracao('conflito')
    return pagamento
  }
  const gravado = await gravarCorte(pool, pedido.id, vencimento,
    pendentes.filter((a) => listadas.has(a.id)).map((a) => ({ assinatura: a, ids: idsAbertas(listadas.get(a.id)) })))
  if (!gravado) {
    if (emAndamento) throw new FalhaExpiracao('conflito')
    return 'saiu'
  }
  emAndamento = true

  // Fase 2: remoção das cobranças de todas as assinaturas antes de qualquer DELETE de assinatura.
  const usadas = new Map()
  const remover = (assinatura, ids, confirmar = false) =>
    removerCobrancas({ pool, asaas, chamar, pedidoId: pedido.id, assinatura, ids, usadas, confirmar })
  for (const assinatura of pendentes) {
    if (listadas.has(assinatura.id)) await remover(assinatura, idsAbertas(listadas.get(assinatura.id)))
    else if (retomadas.has(assinatura.id)) {
      // Retomada: só as ids ainda não confirmadas removidas (progresso entre ciclos).
      const confirmadas = new Set(assinatura.expiracao_cobrancas_confirmadas)
      await remover(assinatura, assinatura.expiracao_cobrancas.filter((id) => !confirmadas.has(id)), true)
    }
  }
  // Nova listagem: paga ou em análise → conflito; cobrança gerada no meio → união e remoção (mesmo teto).
  for (const assinatura of pendentes) {
    if (!listadas.has(assinatura.id)) continue
    const itens = await listar(asaas, chamar, assinatura.asaas_assinatura_id)
    if (!itens) continue
    if (situacaoDePagamento(itens)) throw new FalhaExpiracao('conflito')
    const novas = idsAbertas(itens)
    if (novas.length === 0) continue
    assinatura.expiracao_cobrancas = await unirCobrancas(pool, assinatura.id, novas)
    await remover(assinatura, novas)
  }
  await ganchos.aposFase2?.({ pedidoId: pedido.id })

  // Fase 3: remoção das assinaturas, com o pedido relido.
  const { rows: [atual] } = await pool.query(
    'SELECT estado, dominio_pago_em IS NOT NULL AS dominio_pago FROM pedido WHERE id = $1',
    [pedido.id]
  )
  if (atual?.estado === 'expirado') return 'saiu'
  if (!atual || atual.estado !== 'aguardando_pagamento' || atual.dominio_pago) throw new FalhaExpiracao('conflito')
  for (const assinatura of pendentes) {
    if (!retomadas.has(assinatura.id)) {
      const asaasId = assinatura.asaas_assinatura_id
      await chamar((opcoes) => asaas.removerAssinatura(asaasId, opcoes))
      const conferida = await chamar((opcoes) => asaas.lerAssinatura(asaasId, opcoes))
      if (!conferida.removida) throw new FalhaExpiracao('assinatura_nao_removida')
    }
    // Marca de progresso da retomada (modelo da CIT-290); sem linha: outra instância já marcou.
    await pool.query(
      `UPDATE assinatura SET asaas_encerrada_em = now(), asaas_encerramento = 'removida'
        WHERE id = $1 AND estado = 'ativa' AND asaas_encerrada_em IS NULL`,
      [assinatura.id]
    )
  }
  await ganchos.antesDaFinal?.({ pedidoId: pedido.id })
  return transacaoFinal(pool, pedido.id)
}

// Remove as cobranças em aberto da assinatura até o teto do ciclo. 404 = já removida (não conta no teto,
// só no orçamento de chamadas); recusa → `buscarPagamento`: paga ou em análise → `conflito` (o corte já
// foi gravado); outro status ou inexistente → `remocao_recusada` (nunca vale como removida). `confirmar`
// (retomada): as ids removidas ou 404 entram em `expiracao_cobrancas_confirmadas`, também quando o ciclo
// para no meio, e o ciclo seguinte não as consulta de novo.
async function removerCobrancas({ pool, asaas, chamar, pedidoId, assinatura, ids, usadas, confirmar }) {
  const confirmadas = []
  let erro = null
  try {
    for (const id of ids) {
      const usadasAqui = usadas.get(assinatura.id) ?? 0
      if (usadasAqui >= TETO_COBRANCAS_POR_CICLO) throw new FalhaExpiracao('cobranca_restante')
      let removida
      try {
        removida = await chamar((opcoes) => asaas.removerCobranca(id, opcoes))
      } catch (err) {
        if (!recusa(err)) throw err
        await conferirRecusa(asaas, chamar, id)
      }
      confirmadas.push(id)
      if (removida.jaRemovida) continue
      usadas.set(assinatura.id, usadasAqui + 1)
      // Limite inferior (uma queda entre o DELETE e este UPDATE o deixa abaixo do real): só informativo.
      await pool.query(
        'UPDATE pedido SET expiracao_cobrancas_removidas = expiracao_cobrancas_removidas + 1 WHERE id = $1',
        [pedidoId]
      )
    }
  } catch (err) {
    erro = err
  }
  if (confirmar && confirmadas.length > 0) {
    try {
      await pool.query(
        `UPDATE assinatura SET expiracao_cobrancas_confirmadas =
           ARRAY(SELECT DISTINCT x FROM unnest(expiracao_cobrancas_confirmadas || $2::text[]) x ORDER BY x)
          WHERE id = $1`,
        [assinatura.id, confirmadas]
      )
    } catch (err) {
      // A falha original do ciclo prevalece; sem ela, a do banco.
      erro ??= err
    }
  }
  if (erro) throw erro
}

async function conferirRecusa(asaas, chamar, id) {
  let pagamento
  try {
    pagamento = await chamar((opcoes) => asaas.buscarPagamento(id, opcoes))
  } catch (err) {
    if (err?.name === 'ErroAsaas' && err.tipo === 'nao_encontrado') throw new FalhaExpiracao('remocao_recusada')
    throw err
  }
  if (PAGAS.has(pagamento.status) || pagamento.status === EM_ANALISE) throw new FalhaExpiracao('conflito')
  throw new FalhaExpiracao('remocao_recusada')
}

// Transação final condicional: o CAS do estado garante uma única auditoria mesmo com duas instâncias.
async function transacaoFinal(pool, pedidoId) {
  const desfecho = await transacaoCondicional(pool, async (conexao) => {
    const { rows: [pedido] } = await conexao.query(
      `SELECT estado, to_char(expiracao_vencimento, 'YYYY-MM-DD') AS vencimento, expiracao_cobrancas_removidas
         FROM pedido WHERE id = $1 FOR UPDATE`,
      [pedidoId]
    )
    if (pedido?.estado === 'expirado') throw new Desfazer('saiu')
    const { rowCount } = await conexao.query(
      `UPDATE pedido SET estado = 'expirado', expiracao_falha = NULL, expiracao_falhas = 0
        WHERE id = $1 AND estado = 'aguardando_pagamento' AND dominio_pago_em IS NULL
          AND NOT EXISTS (SELECT 1 FROM assinatura a WHERE a.pedido_id = $1 AND a.asaas_encerrada_em IS NULL)`,
      [pedidoId]
    )
    if (rowCount !== 1) throw new Desfazer('conflito')
    const { rowCount: assinaturas } = await conexao.query(
      `UPDATE assinatura SET estado = 'cancelada'
        WHERE pedido_id = $1 AND estado = 'ativa' AND asaas_encerrada_em IS NOT NULL`,
      [pedidoId]
    )
    await registrarAuditoria(conexao, {
      autor: { tipo: 'sistema', id: null },
      acao: 'pedido_expirado',
      alvo: { tipo: 'pedido', id: pedidoId },
      resultado: 'sucesso',
      ip: null,
      // Sem requisição de origem: id próprio do worker.
      requestId: `worker-expiracao-pedido-${randomUUID()}`,
      detalhes: { vencimento: pedido.vencimento, assinaturas, cobrancasRemovidas: pedido.expiracao_cobrancas_removidas }
    })
    return 'expirado'
  })
  if (desfecho === 'conflito') throw new FalhaExpiracao('conflito')
  return desfecho
}

// Grava o resultado do ciclo do pedido (tabela da Decisão 6) e enfileira o alerta do aborto.
async function registrarDesfecho({ pool, filas, log, hoje, pedidoId, desfecho, resultado }) {
  if (desfecho === 'expirado') {
    resultado.expirados += 1
    return
  }
  if (desfecho === 'saiu') return
  if (desfecho === 'nao_vencido') {
    resultado.naoVencidos += 1
    await pool.query(
      `UPDATE pedido SET expiracao_falha = NULL, expiracao_falhas = 0
        WHERE id = $1 AND (expiracao_falha IS NOT NULL OR expiracao_falhas <> 0)`,
      [pedidoId]
    )
    return
  }
  if (ABORTOS.includes(desfecho)) {
    resultado.abortados += 1
    await pool.query('UPDATE pedido SET expiracao_falha = $2, expiracao_falhas = 0 WHERE id = $1', [pedidoId, desfecho])
    try {
      await comPrazo(filas.alertas.add('expiracao_fatura_paga',
        { tipo: 'expiracao_fatura_paga', codigo: desfecho, pedidoId },
        { jobId: `alerta-exp-paga-${pedidoId}-${hoje}` }))
    } catch (err) {
      // Erro do ioredis traz host e porta: só o nome.
      log.warn({ codigo: desfecho, erro: err?.name }, 'alerta da expiração do pedido não enfileirado')
    }
    return
  }
  resultado.falhas += 1
  if (desfecho === 'conflito') {
    await registrarConflito(pool, pedidoId)
  } else if (FALHAS_PERMANENTES.includes(desfecho)) {
    await pool.query('UPDATE pedido SET expiracao_falha = $2 WHERE id = $1', [pedidoId, desfecho])
  } else {
    await pool.query(
      'UPDATE pedido SET expiracao_falha = $2, expiracao_falhas = expiracao_falhas + 1 WHERE id = $1',
      [pedidoId, desfecho]
    )
  }
}

// `conflito` e a auditoria `pedido_expirado` com `resultado: 'falha'` na mesma transação, uma vez por
// ocorrência: o UPDATE condicional não regrava (nem audita de novo) um `conflito` já gravado.
async function registrarConflito(pool, pedidoId) {
  await emTransacao(pool, async (conexao) => {
    const { rows: [pedido] } = await conexao.query(
      `UPDATE pedido SET expiracao_falha = 'conflito'
        WHERE id = $1 AND expiracao_falha IS DISTINCT FROM 'conflito'
        RETURNING expiracao_cobrancas_removidas`,
      [pedidoId]
    )
    if (!pedido) return
    await registrarAuditoria(conexao, {
      autor: { tipo: 'sistema', id: null },
      acao: 'pedido_expirado',
      alvo: { tipo: 'pedido', id: pedidoId },
      resultado: 'falha',
      ip: null,
      requestId: `worker-expiracao-pedido-${randomUUID()}`,
      detalhes: { codigo: 'conflito', cobrancasRemovidas: pedido.expiracao_cobrancas_removidas }
    })
  })
}

// Transitória a partir da FALHAS_PARA_ALERTA-ésima seguida (pedido ainda aguardando pagamento) ou
// permanente (inclusive `conflito` com o pedido já pago); no máximo 1 por dia (data de
// São Paulo). Fila fora → não grava `expiracao_alertada_em`: o ciclo seguinte reenvia (o `jobId` deduplica).
async function alertarFalhas({ pool, filas, log, lote, instante, hoje, resultado }) {
  let paraAlertar = []
  try {
    const { rows } = await pool.query(
      `SELECT id, expiracao_falha AS codigo, expiracao_falhas, expiracao_cobrancas_removidas
         FROM pedido
        WHERE expiracao_falha IS NOT NULL
          AND ((expiracao_falha = ANY($1::text[]) AND expiracao_falhas >= $2 AND estado = 'aguardando_pagamento')
               OR expiracao_falha = ANY($3::text[]))
          AND (expiracao_alertada_em IS NULL OR (expiracao_alertada_em AT TIME ZONE '${FUSO}')::date < $4::date)
        ORDER BY id
        LIMIT $5`,
      [FALHAS_TRANSITORIAS, FALHAS_PARA_ALERTA, FALHAS_PERMANENTES, hoje, lote]
    )
    paraAlertar = rows
  } catch (err) {
    log.warn({ erro: err?.name, codigo: err?.code }, 'alerta da expiração do pedido falhou')
  }
  for (const linha of paraAlertar) {
    try {
      await comPrazo(filas.alertas.add('expiracao_pedido',
        {
          tipo: 'expiracao_pedido',
          codigo: linha.codigo,
          pedidoId: linha.id,
          falhas: linha.expiracao_falhas,
          cobrancasRemovidas: linha.expiracao_cobrancas_removidas
        },
        { jobId: `alerta-exp-${linha.id}-${hoje}` }))
    } catch (err) {
      log.warn({ codigo: linha.codigo, erro: err?.name }, 'alerta da expiração do pedido não enfileirado')
      continue
    }
    try {
      await pool.query('UPDATE pedido SET expiracao_alertada_em = $2::timestamptz WHERE id = $1', [linha.id, instante])
      resultado.alertados += 1
    } catch (err) {
      log.warn({ codigo: err?.code ?? err?.name }, 'marca do alerta da expiração do pedido não gravada')
    }
  }
}

// Pago em parte (domínio pago, contas não) e antigo o bastante para expirar: não expira; alerta único,
// sem Asaas.
async function alertarParciais({ pool, filas, log, lote, instante, resultado }) {
  let paraAlertar = []
  try {
    const { rows } = await pool.query(
      `SELECT id FROM pedido
        WHERE estado = 'aguardando_pagamento' AND dominio_pago_em IS NOT NULL AND expiracao_parcial_alertada_em IS NULL
          AND criado_em < $1::timestamptz - interval '${DIAS_PRE_FILTRO} days'
        ORDER BY criado_em, id
        LIMIT $2`,
      [instante, lote]
    )
    paraAlertar = rows
  } catch (err) {
    log.warn({ erro: err?.name, codigo: err?.code }, 'alerta do pedido pago em parte falhou')
  }
  for (const linha of paraAlertar) {
    try {
      await comPrazo(filas.alertas.add('expiracao_pagamento_parcial',
        { tipo: 'expiracao_pagamento_parcial', pedidoId: linha.id },
        { jobId: `alerta-exp-parcial-${linha.id}` }))
    } catch (err) {
      log.warn({ erro: err?.name }, 'alerta do pedido pago em parte não enfileirado')
      continue
    }
    try {
      const { rowCount } = await pool.query(
        `UPDATE pedido SET expiracao_parcial_alertada_em = $2::timestamptz
          WHERE id = $1 AND expiracao_parcial_alertada_em IS NULL`,
        [linha.id, instante]
      )
      if (rowCount === 1) resultado.parciaisAlertados += 1
    } catch (err) {
      log.warn({ codigo: err?.code ?? err?.name }, 'marca do alerta do pedido pago em parte não gravada')
    }
  }
}

/**
 * Inicia o laço, na forma de `iniciarEfetivacaoCancelamentos`: um ciclo logo ao iniciar e os seguintes a
 * cada `intervaloMs` depois do fim do anterior. Desligada (`habilitada` falsa) → null; sem adaptador do
 * Asaas → null e aviso no log. Independe de `PAINEL_HABILITADO`. `agora`, `ganchos` e `aoCiclo` só nos
 * testes. `close()` cancela o próximo ciclo e espera o que estiver em curso, que para entre um pedido e outro.
 *
 * @returns {{ close: () => Promise<void> } | null}
 */
export function iniciarExpiracaoPedidos({
  pool, asaas, trava, filas, log, habilitada, intervaloMs = INTERVALO_PADRAO_MS, lote = LOTE_PADRAO,
  timeoutMs = TIMEOUT_PADRAO_MS, retentativaMs = RETENTATIVA_PADRAO_MS, recuoMs = RECUO_PADRAO_MS, agora, ganchos,
  aoCiclo
}) {
  if (!habilitada) return null
  if (!asaas) {
    log.warn('expiração do pedido sem adaptador do asaas: desligada')
    return null
  }
  let parado = false
  let timer
  let emCurso = null

  async function rodar() {
    try {
      const resultado = await expirarPedidos({
        pool, asaas, trava, filas, log, lote, timeoutMs, retentativaMs, recuoMs, agora, ganchos,
        deveParar: () => parado
      })
      // Só contagens; ciclo sem nada a fazer não loga.
      if (Object.values(resultado).some((n) => n !== 0)) log.info(resultado, 'ciclo da expiração dos pedidos')
      aoCiclo?.(resultado)
    } catch (err) {
      log.error({ erro: err?.name }, 'ciclo da expiração dos pedidos falhou')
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
  log.info({ intervaloMs }, 'expiração dos pedidos iniciada')

  return {
    async close() {
      parado = true
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}
