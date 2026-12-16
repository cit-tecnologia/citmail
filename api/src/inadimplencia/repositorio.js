// Consultas da suspensão e da reativação por inadimplência (CIT-79). Todo instante entra como `$n::timestamptz`
// (texto ISO vindo do `relogio()` injetado): nenhum `now()` do SQL. A data local de referência (`hoje`) é a de
// São Paulo no instante. Domínio e endereço da caixa só existem em memória (a caixa é conferida por HMAC).
import { FUSO, REVISAO_SUSPENSAS_MS } from './vocabulario.js'

const HOJE = (n) => `($${n}::timestamptz AT TIME ZONE '${FUSO}')::date`
const JANELA_S = REVISAO_SUSPENSAS_MS / 1000

/** Assinatura do cliente com o estado do pedido dela, ou null (assinatura de outro cliente ou inexistente). */
export async function lerAssinaturaDoCliente(executor, assinaturaId, clienteId) {
  const { rows } = await executor.query(
    `SELECT a.id, a.tipo, a.estado, a.encerra_em::text AS encerra_em, a.pedido_id, p.estado AS pedido_estado
       FROM assinatura a JOIN pedido p ON p.id = a.pedido_id
      WHERE a.id = $1 AND a.cliente_id = $2`,
    [assinaturaId, clienteId]
  )
  return rows[0] ?? null
}

/** Conta do titular do cliente (`{ id, estado }`) ou null. */
export async function lerContaDoCliente(executor, clienteId) {
  const { rows } = await executor.query('SELECT id, estado FROM conta_titular WHERE cliente_id = $1', [clienteId])
  return rows[0] ?? null
}

/** Pendência por cobrança; repetida (mesma cobrança) não muda nada. true se inseriu. */
export async function inserirPendencia(executor, { cobrancaAsaasId, assinaturaId, contaId, tipo, vencimento }) {
  const { rowCount } = await executor.query(
    `INSERT INTO inadimplencia_cobranca (cobranca_asaas_id, assinatura_id, conta_titular_id, tipo, vencimento)
     VALUES ($1, $2, $3, $4, $5::date)
     ON CONFLICT (cobranca_asaas_id) DO NOTHING`,
    [cobrancaAsaasId, assinaturaId, contaId, tipo, vencimento]
  )
  return rowCount === 1
}

/** CAS `aberta → quitada (paga)` pela cobrança da assinatura dada. true se gravou. */
export async function quitarPorCobranca(executor, cobrancaAsaasId, assinaturaId, instante) {
  const { rowCount } = await executor.query(
    `UPDATE inadimplencia_cobranca
        SET situacao = 'quitada', motivo_resolucao = 'paga', resolvida_em = $3::timestamptz, conferida_em = $3::timestamptz
      WHERE cobranca_asaas_id = $1 AND assinatura_id = $2 AND situacao = 'aberta'`,
    [cobrancaAsaasId, assinaturaId, instante]
  )
  return rowCount === 1
}

/** Marca das caixas da conta (`caixa_alvo`) ou null sem linha. */
export async function lerCaixaAlvo(executor, contaId) {
  const { rows } = await executor.query('SELECT caixa_alvo FROM inadimplencia_conta WHERE conta_titular_id = $1', [contaId])
  return rows[0]?.caixa_alvo ?? null
}

/** Conta para o job: `{ id, cliente_id, estado, suspensa_em, motivo_suspensao }` ou null. */
export async function lerConta(executor, contaId) {
  const { rows } = await executor.query(
    'SELECT id, cliente_id, estado, suspensa_em, motivo_suspensao FROM conta_titular WHERE id = $1',
    [contaId]
  )
  return rows[0] ?? null
}

/** Garante a linha de `inadimplencia_conta` e devolve o estado operacional dela. */
export async function garantirEstadoConta(executor, contaId) {
  await executor.query(
    'INSERT INTO inadimplencia_conta (conta_titular_id) VALUES ($1) ON CONFLICT (conta_titular_id) DO NOTHING',
    [contaId]
  )
  const { rows } = await executor.query(
    `SELECT cobranca_suspensao, caixa_alvo, put_enviado_em, incerto_em, conferida_em, falha_codigo
       FROM inadimplencia_conta WHERE conta_titular_id = $1`,
    [contaId]
  )
  return rows[0]
}

/**
 * Baixa sem HTTP das pendências abertas da conta: conta `cancelada` → `conta_cancelada`; assinatura `cancelada`
 * → `assinatura_cancelada`; pedido fora de `ativo` → `pedido_inativo`. Devolve as baixas `{ id, motivo }`.
 */
export async function baixarSemReleitura(executor, contaId, instante) {
  const { rows } = await executor.query(
    `UPDATE inadimplencia_cobranca ic
        SET situacao = 'descartada', resolvida_em = $2::timestamptz,
            motivo_resolucao = CASE WHEN c.estado = 'cancelada' THEN 'conta_cancelada'
                                    WHEN a.estado = 'cancelada' THEN 'assinatura_cancelada'
                                    ELSE 'pedido_inativo' END
       FROM assinatura a, pedido p, conta_titular c
      WHERE ic.conta_titular_id = $1 AND ic.situacao = 'aberta'
        AND a.id = ic.assinatura_id AND p.id = a.pedido_id AND c.id = ic.conta_titular_id
        AND (c.estado = 'cancelada' OR a.estado = 'cancelada' OR p.estado <> 'ativo')
      RETURNING ic.id, ic.motivo_resolucao AS motivo`,
    [contaId, instante]
  )
  return rows
}

/**
 * Até `limite` pendências `contas` abertas da conta, em `conferida_em NULLS FIRST, vencimento`, com a assinatura
 * (`asaas_assinatura_id`, `estado`, `encerra_em`) e o estado do pedido.
 */
export async function lerPendenciasAbertas(executor, contaId, limite) {
  const { rows } = await executor.query(
    `SELECT ic.id, ic.cobranca_asaas_id, ic.vencimento::text AS vencimento, a.asaas_assinatura_id,
            a.estado AS assinatura_estado, a.encerra_em::text AS encerra_em, p.estado AS pedido_estado
       FROM inadimplencia_cobranca ic
       JOIN assinatura a ON a.id = ic.assinatura_id
       JOIN pedido p ON p.id = a.pedido_id
      WHERE ic.conta_titular_id = $1 AND ic.situacao = 'aberta' AND ic.tipo = 'contas'
      ORDER BY ic.conferida_em ASC NULLS FIRST, ic.vencimento, ic.id
      LIMIT $2`,
    [contaId, limite]
  )
  return rows
}

/**
 * Grava o resultado da releitura de uma pendência (dentro da transação curta): `paga` → `quitada`; `removida` →
 * `descartada`; senão só `conferida_em` e o `vencimento` relido. Sempre CAS em `aberta`.
 */
export async function gravarReleitura(executor, { id, resultado, vencimento }, instante) {
  if (resultado === 'paga' || resultado === 'removida') {
    await executor.query(
      `UPDATE inadimplencia_cobranca
          SET situacao = $2, motivo_resolucao = $3, resolvida_em = $4::timestamptz, conferida_em = $4::timestamptz
        WHERE id = $1 AND situacao = 'aberta'`,
      [id, resultado === 'paga' ? 'quitada' : 'descartada', resultado, instante]
    )
    return
  }
  await executor.query(
    `UPDATE inadimplencia_cobranca SET conferida_em = $2::timestamptz, vencimento = COALESCE($3::date, vencimento)
      WHERE id = $1 AND situacao = 'aberta'`,
    [id, instante, vencimento ?? null]
  )
}

/** `inadimplencia_conta.conferida_em` = instante (rodízio da varredura). */
export async function marcarContaConferida(executor, contaId, instante) {
  await executor.query(
    'UPDATE inadimplencia_conta SET conferida_em = $2::timestamptz WHERE conta_titular_id = $1',
    [contaId, instante]
  )
}

/** `inadimplencia_conta.tentada_em` = instante: execução que chegou à releitura, com sucesso ou não (ordem da varredura). */
export async function marcarContaTentada(executor, contaId, instante) {
  await executor.query(
    'UPDATE inadimplencia_conta SET tentada_em = $2::timestamptz WHERE conta_titular_id = $1',
    [contaId, instante]
  )
}

/**
 * "Tudo relido": nenhuma pendência `contas` aberta da conta fora de `relidas` (ids relidos nesta execução). A
 * releitura de outra execução não vale: o status lido nela não é guardado.
 */
export async function tudoRelido(executor, contaId, relidas) {
  const { rows } = await executor.query(
    `SELECT NOT EXISTS (
       SELECT 1 FROM inadimplencia_cobranca
        WHERE conta_titular_id = $1 AND situacao = 'aberta' AND tipo = 'contas' AND NOT (id = ANY($2::uuid[]))
     ) AS tudo`,
    [contaId, relidas]
  )
  return rows[0].tudo
}

/**
 * A assinatura da suspensão: a da pendência `cobranca_suspensao` ou, sem ela, as `contas` dos pedidos `ativo`
 * do cliente. Devolve as linhas `{ estado, encerra_em }` (vigência decidida pelo job).
 */
export async function assinaturasDaSuspensao(executor, { clienteId, cobrancaSuspensao }) {
  if (cobrancaSuspensao) {
    const { rows } = await executor.query(
      `SELECT a.estado, a.encerra_em::text AS encerra_em
         FROM inadimplencia_cobranca ic JOIN assinatura a ON a.id = ic.assinatura_id
        WHERE ic.cobranca_asaas_id = $1`,
      [cobrancaSuspensao]
    )
    if (rows.length > 0) return rows
  }
  const { rows } = await executor.query(
    `SELECT a.estado, a.encerra_em::text AS encerra_em
       FROM assinatura a JOIN pedido p ON p.id = a.pedido_id
      WHERE a.cliente_id = $1 AND a.tipo = 'contas' AND p.estado = 'ativo'`,
    [clienteId]
  )
  return rows
}

/** Pedidos `ativo` do cliente com domínio principal: `[{ pedido_id, dominio }]` (só em memória). */
export async function lerDominiosAtivos(executor, clienteId) {
  const { rows } = await executor.query(
    `SELECT p.id AS pedido_id, d.nome AS dominio
       FROM pedido p JOIN pedido_dominio d ON d.pedido_id = p.id AND d.papel = 'principal'
      WHERE p.cliente_id = $1 AND p.estado = 'ativo'
      ORDER BY p.id`,
    [clienteId]
  )
  return rows
}

/** Caixas adicionais `ativa` dos pedidos `ativo` do cliente (CIT-84): endereços, só em memória. */
export async function lerAdicionaisAtivas(executor, clienteId) {
  const { rows } = await executor.query(
    `SELECT c.endereco
       FROM caixa_adicional c JOIN pedido p ON p.id = c.pedido_id
      WHERE c.cliente_id = $1 AND c.estado = 'ativa' AND p.estado = 'ativo'
      ORDER BY c.criada_em, c.id`,
    [clienteId]
  )
  return rows.map((linha) => linha.endereco)
}

/** Reservas `caixa` com `post_enviado_em` entre os HMACs dados: `[{ recurso_hmac, pedido_id }]`. */
export async function lerReservasCaixa(executor, hmacs) {
  if (hmacs.length === 0) return []
  const { rows } = await executor.query(
    `SELECT recurso_hmac, pedido_id FROM provisionamento_recurso
      WHERE recurso_hmac = ANY($1::text[]) AND tipo = 'caixa' AND post_enviado_em IS NOT NULL`,
    [hmacs]
  )
  return rows
}

/**
 * Marca nascida nesta execução: `caixa_alvo` nulo → `alvo`. true se gravou (false: havia marca).
 */
export async function criarMarca(executor, contaId, alvo, instante) {
  const { rowCount } = await executor.query(
    `UPDATE inadimplencia_conta SET caixa_alvo = $2, put_enviado_em = $3::timestamptz
      WHERE conta_titular_id = $1 AND caixa_alvo IS NULL`,
    [contaId, alvo, instante]
  )
  return rowCount === 1
}

/** Reescreve a marca (herdada ou do sentido `active`) com o instante desta execução. */
export async function reescreverMarca(executor, contaId, alvo, instante) {
  await executor.query(
    `UPDATE inadimplencia_conta SET caixa_alvo = $2, put_enviado_em = $3::timestamptz
      WHERE conta_titular_id = $1`,
    [contaId, alvo, instante]
  )
}

/**
 * Limpa a marca por CAS no alvo e no instante gravado pela própria execução (marca reescrita por outra
 * execução fica). `completo`: também `incerto_em` (rodada inteira de PUT certa) e, no sentido `active`,
 * `cobranca_suspensao`. true se limpou.
 */
export async function limparMarca(executor, contaId, alvo, instante, { completo = false } = {}) {
  const extra = !completo ? '' : alvo === 'active' ? ', incerto_em = NULL, cobranca_suspensao = NULL' : ', incerto_em = NULL'
  const { rowCount } = await executor.query(
    `UPDATE inadimplencia_conta SET caixa_alvo = NULL, put_enviado_em = NULL${extra}
      WHERE conta_titular_id = $1 AND caixa_alvo = $2 AND put_enviado_em = $3::timestamptz`,
    [contaId, alvo, instante]
  )
  return rowCount === 1
}

export async function gravarIncerto(executor, contaId, instante) {
  await executor.query(
    'UPDATE inadimplencia_conta SET incerto_em = $2::timestamptz WHERE conta_titular_id = $1',
    [contaId, instante]
  )
}

/** CAS `ativa|sem_senha → suspensa` com data e motivo. true se gravou. */
export async function suspenderConta(executor, contaId, instante) {
  const { rowCount } = await executor.query(
    `UPDATE conta_titular SET estado = 'suspensa', suspensa_em = $2::timestamptz, motivo_suspensao = 'inadimplencia'
      WHERE id = $1 AND estado IN ('ativa', 'sem_senha')`,
    [contaId, instante]
  )
  return rowCount === 1
}

/**
 * CAS `suspensa → ativa|sem_senha` (pela senha), zerando data e motivo, só na suspensão por inadimplência com o
 * `suspensa_em` lido pelo job. true se gravou.
 */
export async function reativarConta(executor, contaId, suspensaEm) {
  const { rowCount } = await executor.query(
    `UPDATE conta_titular
        SET estado = CASE WHEN senha_hash IS NOT NULL THEN 'ativa' ELSE 'sem_senha' END,
            suspensa_em = NULL, motivo_suspensao = NULL
      WHERE id = $1 AND estado = 'suspensa' AND motivo_suspensao = 'inadimplencia' AND suspensa_em = $2::timestamptz`,
    [contaId, suspensaEm]
  )
  return rowCount === 1
}

export async function gravarCobrancaSuspensao(executor, contaId, cobrancaAsaasId) {
  await executor.query(
    'UPDATE inadimplencia_conta SET cobranca_suspensao = $2 WHERE conta_titular_id = $1',
    [contaId, cobrancaAsaasId]
  )
}

/** CAS da parada: grava o código só se mudou. true se gravou (só então o alerta sai). */
export async function marcarFalha(executor, contaId, codigo, instante) {
  await executor.query(
    'INSERT INTO inadimplencia_conta (conta_titular_id) VALUES ($1) ON CONFLICT (conta_titular_id) DO NOTHING',
    [contaId]
  )
  const { rowCount } = await executor.query(
    `UPDATE inadimplencia_conta SET falha_codigo = $2, falha_em = $3::timestamptz
      WHERE conta_titular_id = $1 AND falha_codigo IS DISTINCT FROM $2`,
    [contaId, codigo, instante]
  )
  return rowCount === 1
}

export async function limparFalha(executor, contaId) {
  await executor.query(
    'UPDATE inadimplencia_conta SET falha_codigo = NULL, falha_em = NULL WHERE conta_titular_id = $1 AND falha_codigo IS NOT NULL',
    [contaId]
  )
}

/**
 * Varredura, grupo prioritário (até `limite`): (a) conta `ativa`/`sem_senha` com pendência `contas` aberta além
 * da tolerância, de assinatura vigente e pedido `ativo`; (c) conta não cancelada com marca; (c') conta `suspensa`
 * com pendência resolvida depois de `inadimplencia_conta.conferida_em` (ou sem ela). Ordem: marca primeiro,
 * depois `conferida_em NULLS FIRST` (quem não avança, como "devendo sem caixa", vai para o fim da fila) e a pendência
 * aberta mais antiga.
 */
export async function buscarPrioritarias(executor, { instante, toleranciaDias, limite }) {
  const { rows } = await executor.query(
    `SELECT c.id
       FROM conta_titular c
       LEFT JOIN inadimplencia_conta ic ON ic.conta_titular_id = c.id
      WHERE c.estado <> 'cancelada' AND (
        ic.caixa_alvo IS NOT NULL
        OR (c.estado IN ('ativa', 'sem_senha') AND EXISTS (
          SELECT 1 FROM inadimplencia_cobranca p
            JOIN assinatura a ON a.id = p.assinatura_id
            JOIN pedido pe ON pe.id = a.pedido_id
           WHERE p.conta_titular_id = c.id AND p.situacao = 'aberta' AND p.tipo = 'contas'
             AND p.vencimento + $2::int <= ${HOJE(1)}
             AND pe.estado = 'ativo'
             AND (a.estado = 'ativa' OR (a.estado = 'cancelamento_solicitado' AND a.encerra_em >= ${HOJE(1)}))))
        OR (c.estado = 'suspensa' AND c.motivo_suspensao = 'inadimplencia' AND EXISTS (
          SELECT 1 FROM inadimplencia_cobranca p
           WHERE p.conta_titular_id = c.id AND p.situacao <> 'aberta'
             AND (ic.conferida_em IS NULL OR p.resolvida_em > ic.conferida_em))))
      ORDER BY (ic.caixa_alvo IS NOT NULL) DESC, GREATEST(ic.conferida_em, ic.tentada_em) ASC NULLS FIRST,
               (SELECT min(p.vencimento) FROM inadimplencia_cobranca p
                 WHERE p.conta_titular_id = c.id AND p.situacao = 'aberta') ASC NULLS LAST, c.id
      LIMIT $3`,
    [instante, toleranciaDias, limite]
  )
  return rows.map((linha) => linha.id)
}

/**
 * Varredura, rodízio (b): suspensas por inadimplência fora de `excluir` sem tentativa nas últimas 24 h, pela mais
 * recente entre `conferida_em` e `tentada_em` (`NULLS FIRST`): conta que falha também sai do topo.
 */
export async function buscarSuspensasParaRevisao(executor, { instante, excluir, limite }) {
  const { rows } = await executor.query(
    `SELECT c.id
       FROM conta_titular c
       LEFT JOIN inadimplencia_conta ic ON ic.conta_titular_id = c.id
      WHERE c.estado = 'suspensa' AND c.motivo_suspensao = 'inadimplencia' AND NOT (c.id = ANY($2::uuid[]))
        AND (GREATEST(ic.conferida_em, ic.tentada_em) IS NULL
             OR GREATEST(ic.conferida_em, ic.tentada_em) <= $1::timestamptz - make_interval(secs => $4))
      ORDER BY GREATEST(ic.conferida_em, ic.tentada_em) ASC NULLS FIRST, c.id
      LIMIT $3`,
    [instante, excluir, limite, JANELA_S]
  )
  return rows.map((linha) => linha.id)
}
