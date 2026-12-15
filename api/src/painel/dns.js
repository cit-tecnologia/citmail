// DNS do domínio no painel (CIT-74): leitura do estado com o contrato fixado de `GET /api/painel/dns` e a
// solicitação manual de verificação (`POST /api/painel/dns/verificar`), que só enfileira o job: nenhuma consulta
// DNS no HTTP. O pedido vem sempre de `conta.cliente_id` (do banco); o instante, do relógio da API, como
// `$n::timestamptz`.
import { comPrazo } from '../fila/prazo.js'
import { JOB_VERIFICAR_DNS } from '../dns/job-verificacao.js'
import { chaveRegistro, papelDoRegistro } from '../dns/verificacao.js'

export const ESTADOS_DNS = Object.freeze(['sem_dominio', 'em_configuracao', 'aguardando_publicacao', 'verificado', 'falha'])
export const LIMITE_VERIFICACAO_S = 60
const JANELA_AVISO_MS = 48 * 3600000

// Domínio principal existente do pedido `ativo` mais recente do cliente.
const SELECT_DOMINIO = `SELECT d.id, d.nome, d.dns_estado, d.dkim_estado, d.dns_instrucoes, d.dns_verificado_em,
         d.dns_verificacao_iniciada_em, d.dns_verificacao_ultima_em, d.dns_verificacao_registros,
         d.dns_verificacao_solicitada_em
    FROM pedido p JOIN pedido_dominio d ON d.pedido_id = p.id AND d.papel = 'principal' AND d.tipo = 'existente'
   WHERE p.cliente_id = $1 AND p.estado = 'ativo'
   ORDER BY p.criado_em DESC, p.id DESC
   LIMIT 1`

const ELEGIVEL = ['configurado', 'aguardando_dns_externo', 'divergente']
// CIT-345: vocabulários aditivos do GET. `situacao` só em `aguardando_publicacao`, a partir do `dns_estado`.
export const NS_STATUS = Object.freeze(['ok', 'ausente', 'incorreto', 'indeterminado', 'nao_verificado'])
export const SITUACOES_DNS = Object.freeze(['aguardando_registros', 'aguardando_dns_externo', 'divergente'])
const SITUACAO_DO_ESTADO = { configurado: 'aguardando_registros', aguardando_dns_externo: 'aguardando_dns_externo', divergente: 'divergente' }

function estadoDo(linha) {
  if (!linha) return 'sem_dominio'
  if (linha.dns_estado === 'falha') return 'falha'
  if (linha.dns_estado === null || linha.dns_estado === 'pendente') return 'em_configuracao'
  return linha.dns_verificado_em ? 'verificado' : 'aguardando_publicacao'
}

/** Corpo de `GET /api/painel/dns` (contrato fixado no plano). `agora`: ms. */
export async function lerDnsDoPainel({ banco, conta, agora }) {
  const { rows } = await banco.query(SELECT_DOMINIO, [conta.cliente_id])
  const linha = rows[0] ?? null
  const estado = estadoDo(linha)
  if (!linha) {
    return {
      estado, dominio: null, dkim: null, registros: [], verificadoEm: null, ultimaVerificacaoEm: null, aviso48h: false,
      nsStatus: null, situacao: null
    }
  }
  const instrucoes = linha.dns_instrucoes ?? { registros: [] }
  const lidos = linha.dns_verificacao_registros ?? []
  const gravados = new Map(lidos.map((r) => [chaveRegistro(r), r.status]))
  const registros = (instrucoes.registros ?? []).map((r) => {
    const papel = papelDoRegistro(r, linha.nome)
    return {
      tipo: r.tipo,
      nome: r.nome,
      valor: r.valor,
      ...(r.tipo === 'MX' && Number.isInteger(r.prioridade) ? { prioridade: r.prioridade } : {}),
      obrigatorio: papel === 'mx' || papel === 'spf' || papel === 'dkim',
      status: papel === 'alheio' ? 'informativo' : gravados.get(chaveRegistro(r)) ?? 'nao_verificado'
    }
  })
  const iniciada = linha.dns_verificacao_iniciada_em
  const ns = Array.isArray(instrucoes.ns) && instrucoes.ns.length > 0 ? { ns: [...instrucoes.ns] } : {}
  // Item `NS` gravado pela verificação, casado pelo valor (NS esperados ordenados, como o worker grava); linha antiga
  // sem ele ou NS esperados mudados: `ok` se verificado, senão `nao_verificado`.
  const nsEsperados = ns.ns ? [...ns.ns].sort().join(' ') : null
  const itemNs = lidos.find((r) => r.tipo === 'NS' && r.valor === nsEsperados)
  const nsStatus = !ns.ns ? null
    : NS_STATUS.includes(itemNs?.status) ? itemNs.status
      : estado === 'verificado' ? 'ok' : 'nao_verificado'
  return {
    estado,
    dominio: linha.nome,
    dkim: linha.dkim_estado === 'configurado' ? 'configurado' : linha.dkim_estado === 'pendente' ? 'em_geracao' : null,
    registros,
    ...ns,
    verificadoEm: linha.dns_verificado_em?.toISOString() ?? null,
    ultimaVerificacaoEm: linha.dns_verificacao_ultima_em?.toISOString() ?? null,
    aviso48h: estado === 'aguardando_publicacao' && (!iniciada || agora - iniciada.getTime() < JANELA_AVISO_MS),
    nsStatus,
    situacao: estado === 'aguardando_publicacao' ? SITUACAO_DO_ESTADO[linha.dns_estado] ?? null : null
  }
}

/**
 * "Verificar agora": domínio elegível do cliente → CAS de 1 por minuto → `verificar_dns` na fila `jobs`
 * (`jobId` `verificar-dns-<id>`, ou com o sufixo do minuto se o fixo está `active`).
 * @returns {Promise<{ status: number, corpo: object, esperaSegundos?: number }>}
 */
export async function solicitarVerificacaoDns({ banco, filas, conta, agora, log }) {
  const { rows } = await banco.query(SELECT_DOMINIO, [conta.cliente_id])
  const linha = rows[0]
  if (!linha || !ELEGIVEL.includes(linha.dns_estado)) return { status: 404, corpo: { erro: 'sem_dominio' } }
  if (!filas?.jobs) return { status: 503, corpo: { erro: 'verificacao_indisponivel' } }
  const instante = new Date(agora).toISOString()
  const lido = linha.dns_verificacao_solicitada_em
  const { rowCount } = await banco.query(
    `UPDATE pedido_dominio SET dns_verificacao_solicitada_em = $2::timestamptz
      WHERE id = $1 AND (dns_verificacao_solicitada_em IS NULL
        OR dns_verificacao_solicitada_em <= $2::timestamptz - make_interval(secs => $3))`,
    [linha.id, instante, LIMITE_VERIFICACAO_S]
  )
  if (rowCount !== 1) {
    const restante = lido ? Math.ceil((lido.getTime() + LIMITE_VERIFICACAO_S * 1000 - agora) / 1000) : LIMITE_VERIFICACAO_S
    const esperaSegundos = Math.min(LIMITE_VERIFICACAO_S, Math.max(1, restante))
    return { status: 429, corpo: { erro: 'limite', esperaSegundos }, esperaSegundos }
  }
  try {
    let jobId = `verificar-dns-${linha.id}`
    const existente = await comPrazo(Promise.resolve(filas.jobs.getJob?.(jobId)))
    if (existente && (await existente.getState?.()) === 'active') jobId = `${jobId}-m${Math.floor(agora / 60000)}`
    await comPrazo(filas.jobs.add(JOB_VERIFICAR_DNS, { dominioItemId: linha.id }, { jobId, removeOnComplete: true, removeOnFail: true }))
  } catch (erro) {
    log.error({ erro: erro?.name, codigo: erro?.code }, 'verificação de dns não enfileirada')
    try {
      await banco.query(
        `UPDATE pedido_dominio SET dns_verificacao_solicitada_em = $2::timestamptz
          WHERE id = $1 AND dns_verificacao_solicitada_em = $3::timestamptz`,
        [linha.id, lido ? lido.toISOString() : null, instante]
      )
    } catch (err) {
      log.error({ erro: err?.name, codigo: err?.code }, 'solicitação de verificação não revertida')
    }
    return { status: 503, corpo: { erro: 'verificacao_indisponivel' } }
  }
  return { status: 202, corpo: { enfileirado: true } }
}
