// Solicitação de cancelamento do serviço pelo painel (CIT-88, ADR 0008; E5-H10): leitura da
// solicitação aberta e abertura de uma nova. O serviço segue ativo até o fim do ciclo pago:
// nada muda no Asaas nem no pedido/conta (a efetivação é de outra história). Sequência:
// validação → leitura curta → trava `cancelamento` por cliente → releitura → Asaas (datas, com
// prazo, sem transação aberta; ADR 0014, decisão 5) → transação curta (releitura, INSERT,
// compare-and-set das assinaturas, evento e auditoria) → liberação da trava. O comentário do
// titular fica só na tabela; o log leva só códigos. Sem adaptador, com o Asaas em erro ou fora
// do prazo, ou com mais assinaturas que o teto, o pedido é registrado sem data (CIT-289): a
// varredura do worker calcula depois, com `lerBases` e `encerraEmSql` deste módulo.
import { randomBytes } from 'node:crypto'
import { ESTADOS_PAGOS } from '../pedidos/estados.js'
import { registrarEvento } from '../eventos/servico.js'
import { consultarEmParalelo } from './asaas-paralelo.js'

export const MOTIVOS_CANCELAMENTO = [
  'preco', 'outro_provedor', 'encerrou_atividade', 'insatisfacao', 'problema_tecnico', 'outro'
]
// Prazo total das duas rodadas de consultas ao Asaas (injetável por `painel.cancelamentoTimeoutMs`).
export const CANCELAMENTO_TIMEOUT_MS = 8000
// Uma consulta por assinatura em cada rodada: acima disso, registro sem data e sem chamada (CIT-289).
export const TETO_ASSINATURAS_CANCELAMENTO = 8
// Tudo o que roda sob a trava, no pior caso (cada consulta até 2 s no cliente, `query_timeout`
// do pool, e cada conexão do pool até 2 s, `connectionTimeoutMillis`):
// - releitura: 2 consultas pelo pool, cada uma com a sua conexão: 2 × (2 + 2) = 8 s;
// - transação: até 8 comandos, cada um com até 1,5 s no servidor (espera por trava em até 1 s)
//   e até 2 s no cliente, mais a conexão: 2 + 8 × 2 = 18 s;
// - leitura da aberta depois do ROLLBACK, na mesma conexão: 2 s.
// TTL da trava = prazo do Asaas + 8 + 18 + 2 + 4 s de folga (40 s no padrão).
const STATEMENT_TIMEOUT_MS = 1500
const LOCK_TIMEOUT_MS = 1000
const PIOR_CASO_LEITURA_MS = 8000
const PIOR_CASO_TRANSACAO_MS = 18000
const PIOR_CASO_LEITURA_FINAL_MS = 2000
const FOLGA_TRAVA_MS = 4000

export function travaCancelamentoMs(timeoutMs) {
  return timeoutMs + PIOR_CASO_LEITURA_MS + PIOR_CASO_TRANSACAO_MS + PIOR_CASO_LEITURA_FINAL_MS + FOLGA_TRAVA_MS
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** 8 caracteres Crockford de 40 bits aleatórios (sufixo do protocolo `CAN-AAAAMMDD-XXXXXXXX`). */
export function gerarSufixoProtocolo() {
  let valor = BigInt(`0x${randomBytes(5).toString('hex')}`)
  let sufixo = ''
  for (let i = 0; i < 8; i++) {
    sufixo = CROCKFORD[Number(valor & 31n)] + sufixo
    valor >>= 5n
  }
  return sufixo
}

export const HOJE = "(now() AT TIME ZONE 'America/Sao_Paulo')::date"

/**
 * SQL da data de encerramento (regra da CIT-88): `GREATEST(base - 1, referencia)`; base nula →
 * nula (registro sem data, CIT-289; o `GREATEST` do PostgreSQL ignoraria o nulo). `base` e
 * `referencia` são expressões SQL (no POST, `referencia` é hoje; na varredura, o dia do pedido).
 */
export function encerraEmSql(base, referencia = HOJE) {
  return `CASE WHEN ${base} IS NULL THEN NULL ELSE GREATEST(${base} - 1, ${referencia}) END`
}

// Solicitação aberta da conta, no formato do GET (sem `dominios_encerra_em` quando não há
// assinatura de domínios na solicitação ou data). Sem data (CIT-289): sem `encerra_em` nem
// `dominios_encerra_em` (nunca null) e com `data_pendente: true`. `solicitado_em` em ISO (UTC).
async function lerAberta(executor, conta) {
  const { rows } = await executor.query(
    `SELECT s.protocolo, s.motivo,
            to_char(s.solicitado_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS solicitado_em,
            to_char(s.encerra_em, 'YYYY-MM-DD') AS encerra_em,
            (SELECT to_char(max(a.encerra_em), 'YYYY-MM-DD') FROM assinatura a
              WHERE a.solicitacao_cancelamento_id = s.id AND a.cliente_id = s.cliente_id
                AND a.tipo = 'dominios') AS dominios_encerra_em
       FROM solicitacao_cancelamento s
      WHERE s.conta_titular_id = $1 AND s.cliente_id = $2 AND s.estado = 'aberta'`,
    [conta.id, conta.cliente_id]
  )
  const linha = rows[0]
  if (!linha) return null
  return {
    aberta: true,
    protocolo: linha.protocolo,
    solicitado_em: linha.solicitado_em,
    ...(linha.encerra_em ? { encerra_em: linha.encerra_em } : { data_pendente: true }),
    ...(linha.encerra_em && linha.dominios_encerra_em ? { dominios_encerra_em: linha.dominios_encerra_em } : {}),
    motivo: linha.motivo
  }
}

// Assinaturas elegíveis: `ativa`, do cliente, de pedidos do cliente em estado pago que têm
// assinatura `contas` `ativa` (mesmo filtro do resumo). Ordenadas por id.
const SQL_ELEGIVEIS = `
  SELECT a.id, a.tipo, a.asaas_assinatura_id
    FROM assinatura a
    JOIN pedido p ON p.id = a.pedido_id
   WHERE a.cliente_id = $1 AND p.cliente_id = $1 AND a.estado = 'ativa'
     AND p.estado = ANY($2::text[])
     AND EXISTS (SELECT 1 FROM assinatura c
                  WHERE c.pedido_id = p.id AND c.cliente_id = $1 AND c.tipo = 'contas' AND c.estado = 'ativa')
   ORDER BY a.id`

const ESTADOS = [...ESTADOS_PAGOS]

async function lerElegiveis(executor, clienteId) {
  return (await executor.query(SQL_ELEGIVEIS, [clienteId, ESTADOS])).rows
}

/** Corpo de `GET /api/painel/cancelamento`. Falha do banco propaga (a rota responde 503). */
export async function lerCancelamento({ banco, conta }) {
  return (await lerAberta(banco, conta)) ?? { aberta: false }
}

const resposta = (status, corpo) => ({ status, corpo })
const jaSolicitado = (aberta) => resposta(409, { erro: 'cancelamento_ja_solicitado', ...aberta })
const emAndamento = () => resposta(409, { erro: 'cancelamento_em_andamento' })
const semServico = () => resposta(409, { erro: 'sem_servico_ativo' })
const indisponivel = () => resposta(503, { erro: 'cancelamento_indisponivel' })

// Leitura curta (antes e depois da trava): aberta → 409 com o corpo do GET; nenhuma
// elegível → 409. Devolve `{ recusa }` ou `{ elegiveis }`.
async function avaliar({ banco, conta, log }) {
  let aberta
  let elegiveis
  try {
    aberta = await lerAberta(banco, conta)
    if (!aberta) elegiveis = await lerElegiveis(banco, conta.cliente_id)
  } catch (erro) {
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao ler o cancelamento')
    return { recusa: indisponivel() }
  }
  if (aberta) return { recusa: jaSolicitado(aberta) }
  if (elegiveis.length === 0) return { recusa: semServico() }
  return { elegiveis }
}

/**
 * Base de cada id do Asaas (`AAAA-MM-DD`; função comum do POST e da varredura do worker,
 * CIT-289): vencimento mais antigo entre as cobranças em aberto (1ª rodada) ou, sem nenhuma, o
 * `nextDueDate` da assinatura (2ª rodada, com o prazo que sobrou). `criadasAte` (`AAAA-MM-DD`,
 * só na varredura, com `vencimentosMaximos`, um `AAAA-MM-DD` por id) descarta a cobrança criada
 * depois do dia `criadasAte` (comparação só do dia: criada no mesmo dia conta como anterior)
 * **e** com vencimento depois do máximo do id (referência + 1 ciclo): a cobrança do ciclo pago,
 * gerada pelo Asaas depois do pedido, continua valendo (sem `criadaEm` → `resposta_invalida`).
 * Descartar nunca vai à 2ª rodada: sem outra cobrança, a base é o menor vencimento das
 * descartadas (o `nextDueDate` seria ainda mais tarde), e a guarda `base_apos_pedido` decide.
 * Tudo ou nada: `{ bases }` (na ordem de `ids`) ou `{ codigo, status? }` (`excesso_assinaturas`
 * acima do `teto`, sem chamada; `timeout` sem prazo para a 2ª rodada; o código do adaptador).
 */
export async function lerBases({ asaas, ids, timeoutMs, teto, criadasAte, vencimentosMaximos }) {
  const inicio = performance.now()
  const primeira = await consultarEmParalelo({
    ids,
    consultar: (id, opcoes) => asaas.proximaCobranca(id, opcoes),
    teto,
    timeoutMs
  })
  if (primeira.codigo) return primeira
  const bases = []
  for (const [indice, cobrancas] of primeira.resultados.entries()) {
    let menor = null
    let menorDescartada = null
    for (const { vencimento, criadaEm } of cobrancas) {
      if (criadasAte !== undefined) {
        if (typeof criadaEm !== 'string') return { codigo: 'resposta_invalida' }
        if (criadaEm > criadasAte && vencimento > vencimentosMaximos[indice]) {
          if (menorDescartada === null || vencimento < menorDescartada) menorDescartada = vencimento
          continue
        }
      }
      if (menor === null || vencimento < menor) menor = vencimento
    }
    bases.push(menor ?? menorDescartada)
  }
  const faltam = bases.flatMap((base, indice) => (base === null ? [indice] : []))
  if (faltam.length === 0) return { bases }

  const restante = timeoutMs - (performance.now() - inicio)
  if (restante <= 0) return { codigo: 'timeout' }
  const segunda = await consultarEmParalelo({
    ids: faltam.map((indice) => ids[indice]),
    consultar: (id, opcoes) => asaas.consultarAssinatura(id, opcoes),
    teto,
    timeoutMs: restante
  })
  if (segunda.codigo) return segunda
  faltam.forEach((indice, i) => { bases[indice] = segunda.resultados[i].proximoVencimento })
  return { bases }
}

// Transação curta. Datas e protocolo calculados no banco (`hoje` em America/Sao_Paulo):
// `encerra_em = GREATEST(base - 1, hoje)`; a da solicitação é a maior entre as `contas`. Sem
// `bases` (CIT-289): solicitação e assinaturas sem data, evento com `dataPendente: true`.
async function gravar({ banco, auditoria, conta, elegiveis, bases, motivo, comentario, gerarSufixo, ip, requestId, log }) {
  const ids = elegiveis.map((a) => a.id)
  const pendente = bases === null
  const basesSql = pendente ? ids.map(() => null) : bases
  let conexao
  let erroDaConexao
  try {
    conexao = await banco.connect()
    await conexao.query('BEGIN')
    await conexao.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
    const { rows: [estado] } = await conexao.query(
      `SELECT EXISTS (SELECT 1 FROM solicitacao_cancelamento
                       WHERE conta_titular_id = $3 AND estado = 'aberta') AS aberta,
              COALESCE((SELECT array_agg(e.id::text ORDER BY e.id) FROM (${SQL_ELEGIVEIS}) e), '{}') AS ids`,
      [conta.cliente_id, ESTADOS, conta.id]
    )
    if (estado.aberta) {
      await conexao.query('ROLLBACK')
      // Na mesma conexão: o pool não segura duas por requisição.
      const aberta = await lerAberta(conexao, conta)
      return aberta ? jaSolicitado(aberta) : emAndamento()
    }
    if (estado.ids.length !== ids.length || estado.ids.some((id, i) => id !== ids[i])) {
      await conexao.query('ROLLBACK')
      log.warn({ codigo: 'cas_sem_linha' }, 'assinaturas alteradas durante o cancelamento')
      return emAndamento()
    }

    const { rows: [solicitacao] } = await conexao.query(
      `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, comentario, encerra_em)
       SELECT $1::uuid, $2::uuid, 'CAN-' || to_char(${HOJE}, 'YYYYMMDD') || '-' || $3::text, $4::text, $5::text,
              (SELECT max(${encerraEmSql('t.base')}) FROM unnest($6::text[], $7::date[]) AS t(tipo, base)
                WHERE t.tipo = 'contas')
       RETURNING id, protocolo, to_char(encerra_em, 'YYYY-MM-DD') AS encerra_em`,
      [conta.id, conta.cliente_id, gerarSufixo(), motivo, comentario, elegiveis.map((a) => a.tipo), basesSql]
    )
    const atualizadas = await conexao.query(
      `UPDATE assinatura a
          SET estado = 'cancelamento_solicitado', solicitacao_cancelamento_id = $1,
              encerra_em = ${encerraEmSql('t.base')}
         FROM unnest($2::uuid[], $3::date[]) AS t(id, base)
        WHERE a.id = t.id AND a.cliente_id = $4 AND a.estado = 'ativa'
       RETURNING a.tipo, to_char(a.encerra_em, 'YYYY-MM-DD') AS encerra_em`,
      [solicitacao.id, ids, basesSql, conta.cliente_id]
    )
    if (atualizadas.rowCount !== ids.length) {
      await conexao.query('ROLLBACK')
      log.warn({ codigo: 'cas_sem_linha' }, 'assinaturas alteradas durante o cancelamento')
      return emAndamento()
    }
    const dominios = atualizadas.rows.filter((a) => a.tipo === 'dominios').map((a) => a.encerra_em).sort()
    const dominiosEncerraEm = dominios.at(-1) ?? null

    await registrarEvento(conexao, {
      nome: 'cancelamento_solicitado',
      agregado: { tipo: 'conta_titular', id: conta.id },
      chaveIdempotencia: `cancelamento_solicitado-${solicitacao.protocolo}`,
      payload: {
        contaId: conta.id,
        solicitacaoId: solicitacao.id,
        assinaturaIds: [...ids].sort(),
        protocolo: solicitacao.protocolo,
        ...(pendente ? { dataPendente: true } : { encerraEm: solicitacao.encerra_em }),
        ...(dominiosEncerraEm ? { dominiosEncerraEm } : {})
      },
      requestId
    })
    await auditoria(conexao, {
      autor: { tipo: 'cliente', id: conta.id },
      acao: 'cancelamento_solicitado',
      alvo: { tipo: 'conta', id: conta.id },
      resultado: 'sucesso',
      ip,
      requestId,
      detalhes: { protocolo: solicitacao.protocolo, motivo }
    })
    await conexao.query('COMMIT')
    if (pendente) return resposta(201, { protocolo: solicitacao.protocolo, data_pendente: true })
    return resposta(201, {
      protocolo: solicitacao.protocolo,
      encerra_em: solicitacao.encerra_em,
      ...(dominiosEncerraEm ? { dominios_encerra_em: dominiosEncerraEm } : {})
    })
  } catch (erro) {
    if (conexao) {
      try {
        await conexao.query('ROLLBACK')
      } catch (erroRollback) {
        // Conexão em estado incerto: descartada do pool no release.
        erroDaConexao = erroRollback
      }
    }
    // Corrida pelo índice parcial (outra solicitação aberta confirmada antes): 409 com a existente.
    // Releitura na mesma conexão (com o ROLLBACK feito); conexão em estado incerto → 503.
    if (erro?.code === '23505' && erro.constraint === 'solicitacao_cancelamento_aberta_idx' && !erroDaConexao) {
      log.warn({ codigo: 'solicitacao_concorrente' }, 'solicitação de cancelamento concorrente')
      try {
        const aberta = await lerAberta(conexao, conta)
        return aberta ? jaSolicitado(aberta) : emAndamento()
      } catch (erroLeitura) {
        log.error({ codigo: erroLeitura?.code ?? erroLeitura?.name }, 'falha ao ler o cancelamento')
        return indisponivel()
      }
    }
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao gravar o cancelamento')
    return indisponivel()
  } finally {
    conexao?.release(erroDaConexao)
  }
}

/**
 * Solicitação de `POST /api/painel/cancelamento`. `conta` é a da sessão; `corpo` já passou
 * pelo schema (`{ motivo, comentario? }`). Devolve `{ status, corpo }`. `auditoria(executor,
 * dados)` é chamada com a conexão da transação; `gerarSufixo()` dá o sufixo do protocolo. A
 * trava (`cancelamento`) é liberada em todo desfecho que a adquiriu.
 */
export async function solicitarCancelamento({
  banco, asaas, trava, auditoria, conta, corpo, ip, requestId, log, timeoutMs, gerarSufixo = gerarSufixoProtocolo
}) {
  const motivo = corpo.motivo
  const comentario = typeof corpo.comentario === 'string' && corpo.comentario.trim() !== '' ? corpo.comentario.trim() : null
  if (motivo === 'outro' && comentario === null) return resposta(400, { erro: 'dados_invalidos', campos: ['comentario'] })

  const previa = await avaliar({ banco, conta, log })
  if (previa.recusa) return previa.recusa

  if (!trava?.pronto()) return resposta(503, { erro: 'sessao_indisponivel' })
  let token
  try {
    token = await trava.adquirir(conta.cliente_id, travaCancelamentoMs(timeoutMs), 'cancelamento')
  } catch (erro) {
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha na trava do cancelamento')
    return resposta(503, { erro: 'sessao_indisponivel' })
  }
  if (!token) return emAndamento()

  try {
    // Relida sob a trava: outra solicitação pode ter terminado entre a 1ª leitura e a aquisição.
    const atual = await avaliar({ banco, conta, log })
    if (atual.recusa) return atual.recusa
    const { elegiveis } = atual
    // Sem adaptador ou com o Asaas indisponível: registra sem data (CIT-289; sem 503).
    const lidas = asaas
      ? await lerBases({
        asaas, ids: elegiveis.map((a) => a.asaas_assinatura_id), timeoutMs, teto: TETO_ASSINATURAS_CANCELAMENTO
      })
      : { codigo: 'sem_adaptador' }
    const bases = lidas.bases ?? null
    if (!bases) log.warn({ codigo: 'data_pendente', tipo: lidas.codigo }, 'cancelamento registrado sem data')
    return await gravar({
      banco, auditoria, conta, elegiveis, bases, motivo, comentario, gerarSufixo, ip, requestId, log
    })
  } finally {
    try {
      await trava.liberar(conta.cliente_id, token, 'cancelamento')
    } catch (erro) {
      // A trava vence sozinha pelo TTL.
      log.warn({ codigo: erro?.code ?? erro?.name }, 'falha ao liberar a trava do cancelamento')
    }
  }
}
