// Alteração da quantidade de contas de uma assinatura `contas` (E3-H6; CIT-83; ADRs 0012 e 0014):
// recalcula o valor pela tabela de preços do servidor (volume por tipo no mensal, 20% sem volume
// no anual, add-ons do retrato do pedido, sem pro-rata) e o escreve no Asaas. Sem rota: a
// chamada é das telas de criar e excluir caixa (#84/#85), que passam o `clienteId` da sessão.
// Sequência: validação → leitura curta (posse, recusas, no-op, limites) → trava `cancelamento`
// do cliente (compartilhada com a solicitação de cancelamento) → releitura (com pendente:
// reconciliação) → alteração `pendente` em autocommit → `PUT` no Asaas sem transação aberta →
// transação curta com compare-and-set e auditoria → liberação da trava. Falha do Asaas ou do
// banco depois do `PUT` nunca deixa valor divergente sem registro: a linha fica `pendente`, com
// alerta, e a reconciliação (na chamada seguinte ou na varredura do worker) a resolve.
// Log só com códigos, nunca ids do Asaas nem corpo de erro.
import { isIP } from 'node:net'
import { ErroAsaas } from '../asaas/cliente.js'
import { registrarAuditoria } from '../auditoria/servico.js'
import { AUTORES } from '../auditoria/vocabulario.js'
import { comPrazo } from '../fila/prazo.js'
import { calcularOrcamento, validarLimites } from '../precos/servico.js'
import { CONTAS, LIMITES, VERSAO } from '../precos/tabela.js'

// Prazo de cada chamada ao Asaas (`GET` da reconciliação e `PUT`), injetável.
export const ALTERACAO_TIMEOUT_MS = 8000
// Tudo o que roda sob a trava, no pior caso (cada consulta até 2 s no cliente, `query_timeout`
// do pool, e cada conexão do pool até 2 s, `connectionTimeoutMillis`): `GET` (T) + `PUT` (T) +
// releitura (2 + 2) + transação da reconciliação (2 + 8 × 2) + releitura pós-reconciliação
// (2 + 2) + INSERT da pendente (2 + 2) + transação principal (2 + 8 × 2) + marca de falha
// (2 + 2) + folga 4 s = 2T + 56 s (72 s no padrão).
const STATEMENT_TIMEOUT_MS = 1500
const LOCK_TIMEOUT_MS = 1000
const PIOR_CASO_LEITURA_MS = 4000
const PIOR_CASO_TRANSACAO_MS = 18000
const FOLGA_TRAVA_MS = 4000

export function travaAlteracaoMs(timeoutMs) {
  return 2 * timeoutMs + 4 * PIOR_CASO_LEITURA_MS + 2 * PIOR_CASO_TRANSACAO_MS + FOLGA_TRAVA_MS
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIPOS = Object.keys(CONTAS)
const ADDONS_POR_CONTA = LIMITES.addonsPorConta
// Escopo da trava por cliente, compartilhado com a solicitação de cancelamento (ADR 0008).
export const ESCOPO_TRAVA = 'cancelamento'
const REALERTA_HORAS = 24
const TIPOS_ERRO_TRANSITORIO = new Set(['timeout', 'rede', 'http_5xx'])

const resposta = (status, corpo) => ({ status, corpo })
const indisponivel = () => resposta(503, { erro: 'alteracao_indisponivel' })
const asaasIndisponivel = () => resposta(503, { erro: 'asaas_indisponivel' })
const pendenteExistente = () => resposta(409, { erro: 'alteracao_pendente' })
const emAndamento = () => resposta(409, { erro: 'alteracao_em_andamento' })

const quantidadeValida = (valor) => Number.isInteger(valor) && valor >= 0 && valor <= LIMITES.contasPorTipo

// Assinatura, pedido, quantidades e a pendente, sempre com a posse do cliente.
const SQL_ESTADO = `
  SELECT a.id, a.tipo, a.estado, a.valor_centavos, a.asaas_assinatura_id, a.cliente_id,
         p.estado AS pedido_estado, p.ciclo AS pedido_ciclo, p.itens,
         (SELECT json_object_agg(q.tipo, q.quantidade) FROM assinatura_quantidade q
           WHERE q.assinatura_id = a.id) AS quantidades,
         (SELECT row_to_json(x) FROM (
            SELECT id, assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos, geracao,
                   alertado_em, autor_tipo, autor_id
              FROM assinatura_alteracao WHERE assinatura_id = a.id AND estado = 'pendente') x) AS pendente
    FROM assinatura a
    JOIN pedido p ON p.id = a.pedido_id
   WHERE a.id = $1 AND a.cliente_id = $2 AND p.cliente_id = $2`

export async function lerEstado(executor, assinaturaId, clienteId) {
  return (await executor.query(SQL_ESTADO, [assinaturaId, clienteId])).rows[0] ?? null
}

// Retrato da compra (`pedido.itens`): contas por tipo e add-ons (sem `extraDom`, que é avulso).
// Item fora do formato é ignorado (a conferência de coerência recusa o resultado).
export function retratoDoPedido(itens) {
  const contas = {}
  const addons = {}
  const lista = Array.isArray(itens?.itens) ? itens.itens : []
  for (const item of lista) {
    if (!Number.isSafeInteger(item?.quantidade) || item.quantidade <= 0) continue
    if (item.tipo === 'conta' && TIPOS.includes(item.chave)) {
      contas[item.chave] = (contas[item.chave] ?? 0) + item.quantidade
    } else if (item.tipo === 'addon' && ADDONS_POR_CONTA.includes(item.chave)) {
      addons[item.chave] = (addons[item.chave] ?? 0) + item.quantidade
    } else if (item.tipo === 'addon' && item.chave === 'skybox' && typeof item.plano === 'string') {
      addons.skybox = { plano: item.plano, quantidade: item.quantidade }
    }
  }
  return { contas, addons }
}

// Quantidades atuais: as linhas de `assinatura_quantidade` (tipo ausente = 0) ou, sem nenhuma,
// o retrato. Exportada, como `lerEstado` e `avaliar`, para o cálculo da caixa nova (CIT-84).
export function quantidadesAtuais(estado, retrato) {
  if (estado.quantidades && Object.keys(estado.quantidades).length > 0) {
    return Object.fromEntries(TIPOS.map((tipo) => [tipo, estado.quantidades[tipo] ?? 0]))
  }
  return Object.fromEntries(TIPOS.map((tipo) => [tipo, retrato.contas[tipo] ?? 0]))
}

function valorDe(ciclo, contas, addons) {
  return calcularOrcamento({ ciclo, contas, addons }).totais.recorrente_ciclo_centavos
}

// Recusas sem Asaas (D7, D11), no-op e limites (D6), com o estado sem pendente. Devolve
// `{ recusa }` ou `{ plano }` com o que a alteração grava.
export function avaliar(estado, { tipo, quantidade, quantidadeEsperada, valorEsperado }) {
  if (estado.tipo !== 'contas') return { recusa: resposta(409, { erro: 'assinatura_de_dominios' }) }
  if (estado.estado === 'cancelamento_solicitado') return { recusa: resposta(409, { erro: 'cancelamento_solicitado' }) }
  if (estado.estado !== 'ativa') return { recusa: resposta(409, { erro: 'assinatura_inativa' }) }
  if (estado.pedido_estado !== 'ativo') return { recusa: resposta(409, { erro: 'pedido_nao_ativo' }) }
  const retrato = retratoDoPedido(estado.itens)
  const atuais = quantidadesAtuais(estado, retrato)
  let anterior
  try {
    anterior = valorDe(estado.pedido_ciclo, atuais, retrato.addons)
  } catch {
    anterior = null
  }
  if (anterior !== estado.valor_centavos) return { recusa: resposta(409, { erro: 'valor_divergente' }) }
  const atual = atuais[tipo]
  if (quantidadeEsperada !== atual) return { recusa: resposta(409, { erro: 'quantidade_divergente', atual }) }
  if (quantidade === atual) return { recusa: resposta(200, { alterada: false }) }
  const novas = { ...atuais, [tipo]: quantidade }
  const limites = validarLimites({ contas: novas, addons: retrato.addons })
  if (limites.length > 0) {
    return { recusa: resposta(400, { erro: 'dados_invalidos', campos: limites.map((l) => l.campo) }) }
  }
  const valorNovo = valorDe(estado.pedido_ciclo, novas, retrato.addons)
  if (valorEsperado !== undefined && valorEsperado !== valorNovo) return { recusa: resposta(409, { erro: 'valor_mudou' }) }
  return { plano: { de: atual, para: quantidade, valorAnterior: anterior, valorNovo } }
}

function validarEntrada({ clienteId, assinaturaId, tipo, quantidade, quantidadeEsperada, autor, ip }) {
  const campos = []
  if (typeof clienteId !== 'string' || !UUID.test(clienteId)) campos.push('clienteId')
  if (typeof assinaturaId !== 'string' || !UUID.test(assinaturaId)) campos.push('assinaturaId')
  if (!TIPOS.includes(tipo)) campos.push('tipo')
  if (!quantidadeValida(quantidade)) campos.push('quantidade')
  if (!quantidadeValida(quantidadeEsperada)) campos.push('quantidadeEsperada')
  if (typeof autor !== 'object' || autor === null || !AUTORES.includes(autor.tipo) ||
      typeof autor.id !== 'string' || !UUID.test(autor.id)) {
    campos.push('autor')
  } else if (autor.tipo !== 'sistema' && (typeof ip !== 'string' || ip.includes('%') || isIP(ip) === 0)) {
    // A auditoria exige IP fora do autor `sistema`: conferido antes do Asaas.
    campos.push('ip')
  }
  return campos
}

const alertadaHaPouco = (alertadoEm) =>
  alertadoEm != null && Date.now() - new Date(alertadoEm).getTime() < REALERTA_HORAS * 3600000

/**
 * Alerta `assinatura` de uma alteração, no máximo um a cada 24 h por alteração (o serviço, a
 * reconciliação e a varredura do worker usam este). Alertada há menos de 24 h → nada. Senão,
 * enfileira na geração seguinte (`jobId` `alerta-assinatura-<codigo>-<alteracaoId>-<geracao>`)
 * e só então grava `geracao` e `alertado_em`, por compare-and-set (mesma geração, ainda
 * `pendente`, sem alerta nas últimas 24 h). Fila fora → só log, nada gravado. Nunca lança.
 * `alteracao`: `{ id, assinatura_id, geracao, alertado_em }`. Devolve true se marcou.
 */
export async function enfileirarAlertaAssinatura({ banco, filas, log }, alteracao, codigo) {
  if (alertadaHaPouco(alteracao.alertado_em)) return false
  const geracao = alteracao.geracao + 1
  try {
    await comPrazo(filas.alertas.add('assinatura',
      { tipo: 'assinatura', codigo, alteracaoId: alteracao.id, assinaturaId: alteracao.assinatura_id },
      { jobId: `alerta-assinatura-${codigo}-${alteracao.id}-${geracao}` }))
  } catch (erro) {
    // Erro do ioredis traz host e porta: só o nome.
    log.warn({ codigo, erro: erro?.name }, 'alerta da assinatura não enfileirado')
    return false
  }
  try {
    const { rowCount } = await banco.query(
      `UPDATE assinatura_alteracao SET geracao = $2, alertado_em = now()
        WHERE id = $1 AND geracao = $3 AND estado = 'pendente'
          AND (alertado_em IS NULL OR alertado_em < now() - make_interval(hours => $4))`,
      [alteracao.id, geracao, alteracao.geracao, REALERTA_HORAS]
    )
    return rowCount === 1
  } catch (erro) {
    log.warn({ codigo: erro?.code ?? erro?.name }, 'marca do alerta da assinatura não gravada')
    return false
  }
}

const alertar = enfileirarAlertaAssinatura

// `pendente → falhou` com o motivo. false se não gravou (a linha fica `pendente`).
async function marcarFalhou(banco, alteracao, motivo, log) {
  try {
    const { rowCount } = await banco.query(
      `UPDATE assinatura_alteracao SET estado = 'falhou', falha_motivo = $2, concluida_em = now()
        WHERE id = $1 AND estado = 'pendente'`,
      [alteracao.id, motivo]
    )
    return rowCount === 1
  } catch (erro) {
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao marcar a alteração da assinatura')
    return false
  }
}

/**
 * Transação curta que conclui a alteração `aplicada` (passo 6 da sequência; também a da
 * reconciliação): materializa as quantidades (tipos do retrato, só se a assinatura ainda não
 * tem linhas, e o tipo alterado com `de`), compare-and-set da quantidade, do valor e do estado
 * da alteração, e auditoria. Devolve `{ ok: true }` ou `{ codigo: 'cas_apos_asaas' |
 * 'banco_apos_asaas' }` (com ROLLBACK).
 */
async function concluirAplicada({ banco, auditoria, alteracao, clienteId, itens, autor, ip, requestId, log, detalhesExtras = {} }) {
  const retrato = retratoDoPedido(itens)
  const materializar = { ...retrato.contas, [alteracao.tipo]: alteracao.de }
  const tipos = Object.keys(materializar)
  let conexao
  let erroDaConexao
  try {
    conexao = await banco.connect()
    await conexao.query('BEGIN')
    await conexao.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
    await conexao.query(
      `INSERT INTO assinatura_quantidade (assinatura_id, tipo, quantidade)
       SELECT $1, t.tipo, t.quantidade FROM unnest($2::text[], $3::int[]) AS t(tipo, quantidade)
        WHERE t.tipo = $4
           OR NOT EXISTS (SELECT 1 FROM assinatura_quantidade WHERE assinatura_id = $1)
       ON CONFLICT DO NOTHING`,
      [alteracao.assinatura_id, tipos, tipos.map((tipo) => materializar[tipo]), alteracao.tipo]
    )
    const quantidade = await conexao.query(
      'UPDATE assinatura_quantidade SET quantidade = $3 WHERE assinatura_id = $1 AND tipo = $2 AND quantidade = $4',
      [alteracao.assinatura_id, alteracao.tipo, alteracao.para, alteracao.de]
    )
    const valor = await conexao.query(
      `UPDATE assinatura SET valor_centavos = $3
        WHERE id = $1 AND cliente_id = $2 AND estado <> 'cancelada' AND valor_centavos = $4`,
      [alteracao.assinatura_id, clienteId, alteracao.valor_novo_centavos, alteracao.valor_anterior_centavos]
    )
    const estado = await conexao.query(
      `UPDATE assinatura_alteracao SET estado = 'aplicada', concluida_em = now()
        WHERE id = $1 AND estado = 'pendente'`,
      [alteracao.id]
    )
    if (quantidade.rowCount !== 1 || valor.rowCount !== 1 || estado.rowCount !== 1) {
      await conexao.query('ROLLBACK')
      log.warn({ codigo: 'cas_apos_asaas' }, 'alteração da assinatura não concluída')
      return { codigo: 'cas_apos_asaas' }
    }
    await auditoria(conexao, {
      autor,
      acao: 'assinatura_alterada',
      alvo: { tipo: 'assinatura', id: alteracao.assinatura_id },
      resultado: 'sucesso',
      ip,
      requestId,
      detalhes: {
        tipo: alteracao.tipo,
        de: alteracao.de,
        para: alteracao.para,
        valor_anterior_centavos: alteracao.valor_anterior_centavos,
        valor_novo_centavos: alteracao.valor_novo_centavos,
        ...detalhesExtras
      }
    })
    const fim = await conexao.query('COMMIT')
    if (fim.command === 'ROLLBACK') throw new Error('transação da alteração abortada')
    return { ok: true }
  } catch (erro) {
    if (conexao) {
      try {
        await conexao.query('ROLLBACK')
      } catch (erroRollback) {
        // Conexão em estado incerto: descartada do pool no release.
        erroDaConexao = erroRollback
      }
    }
    log.error({ codigo: 'banco_apos_asaas', erro: erro?.code ?? erro?.name }, 'alteração da assinatura não concluída')
    return { codigo: 'banco_apos_asaas' }
  } finally {
    conexao?.release(erroDaConexao)
  }
}

/**
 * Reconciliação de uma alteração `pendente` (D14; usada pela chamada e pela varredura do
 * worker). `alteracao`: `{ id, assinatura_id, tipo, de, para, valor_anterior_centavos,
 * valor_novo_centavos, geracao, alertado_em, autor_tipo, autor_id, cliente_id, asaas_assinatura_id,
 * itens }`. Consulta o valor no Asaas: o novo → conclui `aplicada` (auditoria com autor
 * `sistema`, o id da alteração e o autor original nos detalhes); o anterior → `falhou`
 * (`nao_aplicada`); outro → continua `pendente` com alerta `valor_desconhecido`; assinatura
 * removida ou inativa (ou 404) → `pendente` com alerta `assinatura_inativa` (alertas no máximo
 * um a cada 24 h, `enfileirarAlertaAssinatura`); falha transitória ou resposta inválida →
 * `pendente`, sem alerta (só a regra de idade da varredura). Falha do banco ao concluir →
 * `pendente` com `bancoFalhou`. Nunca lança.
 *
 * @returns {Promise<{ estado: 'aplicada' | 'falhou' | 'pendente', asaasFalhou?: boolean, bancoFalhou?: boolean }>}
 */
export async function reconciliarAlteracao({
  executor, asaas, alteracao, signal, filas, log, auditoria = registrarAuditoria
}) {
  const contexto = { banco: executor, filas, log }
  let valorCentavos
  try {
    ({ valorCentavos } = await asaas.consultarAssinatura(alteracao.asaas_assinatura_id, { signal }))
  } catch (erro) {
    const tipo = erro instanceof ErroAsaas ? erro.tipo : erro?.name
    const statusAsaas = erro instanceof ErroAsaas ? erro.status : undefined
    log.warn({ codigo: 'reconciliacao_sem_asaas', tipo, statusAsaas }, 'reconciliação da assinatura sem resposta')
    if (tipo === 'assinatura_inativa' || (tipo === 'http_4xx' && statusAsaas === 404)) {
      await alertar(contexto, alteracao, 'assinatura_inativa')
      return { estado: 'pendente' }
    }
    return { estado: 'pendente', asaasFalhou: true }
  }
  if (valorCentavos === alteracao.valor_novo_centavos) {
    const concluida = await concluirAplicada({
      banco: executor,
      auditoria,
      alteracao,
      clienteId: alteracao.cliente_id,
      itens: alteracao.itens,
      autor: { tipo: 'sistema', id: null },
      ip: null,
      requestId: null,
      log,
      detalhesExtras: {
        alteracao_id: alteracao.id, autor_original_tipo: alteracao.autor_tipo, autor_original_id: alteracao.autor_id
      }
    })
    if (concluida.ok) return { estado: 'aplicada' }
    return concluida.codigo === 'banco_apos_asaas' ? { estado: 'pendente', bancoFalhou: true } : { estado: 'pendente' }
  }
  if (valorCentavos === alteracao.valor_anterior_centavos) {
    if (await marcarFalhou(executor, alteracao, 'nao_aplicada', log)) return { estado: 'falhou' }
    return { estado: 'pendente', bancoFalhou: true }
  }
  log.warn({ codigo: 'valor_desconhecido' }, 'reconciliação da assinatura com valor desconhecido')
  await alertar(contexto, alteracao, 'valor_desconhecido')
  return { estado: 'pendente' }
}

// Contexto da reconciliação a partir do estado lido.
function alteracaoDoEstado(estado) {
  return {
    ...estado.pendente,
    cliente_id: estado.cliente_id,
    asaas_assinatura_id: estado.asaas_assinatura_id,
    itens: estado.itens
  }
}

/**
 * `criarServicoAssinaturas({ banco, asaas, trava, filas, log, timeoutMs, auditoria })` →
 * `{ alterarQuantidadeContas }`. `trava` é a de `criarTrava` (escopo `cancelamento`); `filas`
 * recebe os alertas; `auditoria(executor, dados)` é chamada na transação.
 */
export function criarServicoAssinaturas({
  banco, asaas, trava, filas, log, timeoutMs = ALTERACAO_TIMEOUT_MS, auditoria = registrarAuditoria
}) {
  const contexto = { banco, filas, log }

  // Releitura sob a trava, com a reconciliação de uma pendente. `{ recusa }` ou `{ estado, plano }`.
  async function relerSobTrava(entrada) {
    let estado
    try {
      estado = await lerEstado(banco, entrada.assinaturaId, entrada.clienteId)
    } catch (erro) {
      log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao ler a assinatura')
      return { recusa: indisponivel() }
    }
    if (!estado) return { recusa: resposta(404, { erro: 'assinatura_inexistente' }) }
    if (estado.pendente) {
      const { estado: final, asaasFalhou, bancoFalhou } = await reconciliarAlteracao({
        executor: banco, asaas, alteracao: alteracaoDoEstado(estado), signal: AbortSignal.timeout(timeoutMs), filas, log, auditoria
      })
      if (final === 'pendente') {
        if (bancoFalhou) return { recusa: indisponivel() }
        return { recusa: asaasFalhou ? asaasIndisponivel() : pendenteExistente() }
      }
      try {
        estado = await lerEstado(banco, entrada.assinaturaId, entrada.clienteId)
      } catch (erro) {
        log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao ler a assinatura')
        return { recusa: indisponivel() }
      }
      if (!estado) return { recusa: resposta(404, { erro: 'assinatura_inexistente' }) }
      if (estado.pendente) return { recusa: pendenteExistente() }
    }
    const avaliacao = avaliar(estado, entrada)
    return avaliacao.recusa ? avaliacao : { estado, plano: avaliacao.plano }
  }

  // Alteração `pendente` → PUT → transação. Chamada já sob a trava.
  async function aplicar(entrada, estado, plano) {
    let alteracao
    try {
      const { rows: [linha] } = await banco.query(
        `INSERT INTO assinatura_alteracao (assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos,
                                           versao_tabela, autor_tipo, autor_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos, geracao, alertado_em`,
        [estado.id, entrada.tipo, plano.de, plano.para, plano.valorAnterior, plano.valorNovo, VERSAO,
          entrada.autor.tipo, entrada.autor.id]
      )
      alteracao = linha
    } catch (erro) {
      if (erro?.code === '23505' && erro.constraint === 'assinatura_alteracao_pendente_idx') return pendenteExistente()
      log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao registrar a alteração da assinatura')
      return indisponivel()
    }

    let proximoVencimento
    try {
      ({ proximoVencimento } = await asaas.atualizarValorAssinatura(
        estado.asaas_assinatura_id, plano.valorNovo, { signal: AbortSignal.timeout(timeoutMs) }
      ))
    } catch (erro) {
      return falhaDoPut(erro, alteracao)
    }

    const concluida = await concluirAplicada({
      banco,
      auditoria,
      alteracao,
      clienteId: entrada.clienteId,
      itens: estado.itens,
      autor: { tipo: entrada.autor.tipo, id: entrada.autor.id },
      ip: entrada.ip ?? null,
      requestId: entrada.requestId ?? null,
      log
    })
    if (!concluida.ok) {
      await alertar(contexto, alteracao, concluida.codigo)
      return resposta(503, { erro: 'alteracao_nao_concluida' })
    }
    return resposta(200, {
      alterada: true,
      assinatura_id: estado.id,
      tipo: entrada.tipo,
      de: plano.de,
      para: plano.para,
      valor_anterior_centavos: plano.valorAnterior,
      valor_novo_centavos: plano.valorNovo,
      proximo_vencimento: proximoVencimento
    })
  }

  // D15: 4xx definitivo → `falhou`; 404 → `falhou` com alerta; transitório ou resposta
  // inválida → `pendente` com alerta.
  async function falhaDoPut(erro, alteracao) {
    const tipo = erro instanceof ErroAsaas ? erro.tipo : erro?.name
    const statusAsaas = erro instanceof ErroAsaas ? erro.status : undefined
    log.warn({ codigo: 'asaas_put_falhou', tipo, statusAsaas }, 'asaas não atualizou o valor da assinatura')
    if (tipo === 'http_4xx' && statusAsaas !== 429) {
      const naoEncontrada = statusAsaas === 404
      const gravou = await marcarFalhou(banco, alteracao, naoEncontrada ? 'nao_encontrada' : 'http_4xx', log)
      if (!gravou) await alertar(contexto, alteracao, 'marca_falhou')
      else if (naoEncontrada) await alertar(contexto, alteracao, 'assinatura_inativa')
      return resposta(502, { erro: 'asaas_recusou' })
    }
    const transitorio = TIPOS_ERRO_TRANSITORIO.has(tipo) || (tipo === 'http_4xx' && statusAsaas === 429)
    await alertar(contexto, alteracao, transitorio || tipo !== 'resposta_invalida' ? 'asaas_indisponivel' : 'resposta_invalida')
    return asaasIndisponivel()
  }

  /**
   * `alterarQuantidadeContas({ clienteId, assinaturaId, tipo, quantidade, quantidadeEsperada,
   * valorEsperado?, autor: { tipo, id }, ip?, requestId? })` → `{ status, corpo }`. `quantidade` é absoluta;
   * `quantidadeEsperada` é a que o chamador viu (compare-and-set); `valorEsperado`, o valor do `PUT` em centavos que o
   * cliente confirmou (outro → 409 `valor_mudou`, sem `PUT`). `ip` obrigatório fora do autor
   * `sistema` (auditoria). Nunca lança.
   */
  async function alterarQuantidadeContas(entrada = {}) {
    const campos = validarEntrada(entrada)
    if (campos.length > 0) return resposta(400, { erro: 'dados_invalidos', campos })

    let estado
    try {
      estado = await lerEstado(banco, entrada.assinaturaId, entrada.clienteId)
    } catch (erro) {
      log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao ler a assinatura')
      return indisponivel()
    }
    if (!estado) return resposta(404, { erro: 'assinatura_inexistente' })
    // Com pendente, as recusas esperam a reconciliação sob a trava.
    if (!estado.pendente) {
      const previa = avaliar(estado, entrada)
      if (previa.recusa) return previa.recusa
    }
    if (!asaas) {
      log.warn({ codigo: 'asaas_indisponivel', tipo: 'sem_adaptador' }, 'asaas indisponível na alteração da assinatura')
      return asaasIndisponivel()
    }

    if (!trava?.pronto()) return resposta(503, { erro: 'sessao_indisponivel' })
    let token
    try {
      token = await trava.adquirir(entrada.clienteId, travaAlteracaoMs(timeoutMs), ESCOPO_TRAVA)
    } catch (erro) {
      log.error({ codigo: erro?.code ?? erro?.name }, 'falha na trava da alteração da assinatura')
      return resposta(503, { erro: 'sessao_indisponivel' })
    }
    if (!token) return emAndamento()

    try {
      const atual = await relerSobTrava(entrada)
      if (atual.recusa) return atual.recusa
      return await aplicar(entrada, atual.estado, atual.plano)
    } finally {
      try {
        await trava.liberar(entrada.clienteId, token, ESCOPO_TRAVA)
      } catch (erro) {
        // A trava vence sozinha pelo TTL.
        log.warn({ codigo: erro?.code ?? erro?.name }, 'falha ao liberar a trava da alteração da assinatura')
      }
    }
  }

  return { alterarQuantidadeContas }
}
