import { ErroAsaas } from '../../asaas/cliente.js'
import { STATUS_PAGO, STATUS_REMOVIDO, STATUS_VENCIDO } from '../../inadimplencia/vocabulario.js'
import { urlFaturaDoAmbiente } from '../../pedidos/fatura.js'
import { destinatarioValido, html, texto } from '../html.js'

// E-mails da inadimplência (E7-H6; CIT-80; ADR 0010): `conta_suspensa`, do consumidor
// `email_conta_suspensa` (`conta_suspensa`), e `conta_reativada`, do consumidor
// `email_conta_reativada` (`conta_reativada`). `refs = { contaId, cobrancaAsaasId?, suspensaEm }`
// (`suspensaEm` em ms inteiro: o `suspensa_em` do fato). Destinatário: só `conta_titular.email`.
// O estado é lido no envio. Na suspensão, valor e link da fatura vêm de um GET no Asaas no envio
// (`buscarPagamento`), e o link só passa por `urlFaturaDoAmbiente`; `ErroAsaas` que não seja 404
// relança (a fila tenta de novo) e, na última tentativa, o e-mail sai sem link e sem valor, com o
// vencimento da pendência (D3). Erro de outro tipo sempre relança; sem cliente Asaas, sai sem link já
// na 1ª tentativa. Logs só com ids, códigos e booleanos: nunca e-mail, URL ou valor.
// Texto sem "painel" e sem senha até a #355; mudou o texto, sobe a `versao`.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COBRANCA = /^[A-Za-z0-9_]{1,64}$/
const DATA = /^(\d{4})-(\d{2})-(\d{2})$/

export const ASSUNTO_CONTA_SUSPENSA = 'Seu e-mail CITMail foi suspenso'
export const ASSUNTO_CONTA_REATIVADA = 'Seu e-mail CITMail foi reativado'

const BRL = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })

// Espaço comum no lugar do não separável do `Intl` ("R$ 59,90"), como em `compra-confirmada.js`.
const formatarReais = (valor) => BRL.format(valor).replace(/\u00a0/g, ' ')

// `AAAA-MM-DD` → `DD/MM/AAAA` pelo texto, sem `Date` (sem deslocamento de fuso).
function formatarData(valor) {
  const partes = typeof valor === 'string' ? DATA.exec(valor) : null
  return partes ? `${partes[3]}/${partes[2]}/${partes[1]}` : null
}

const fraseSuspensa = (v) => {
  if (!v.vencimento) return 'Seu e-mail CITMail foi suspenso por pagamento em atraso.'
  const valor = v.valor ? `, no valor de ${v.valor},` : ''
  return `Seu e-mail CITMail foi suspenso por pagamento em atraso: a cobrança com vencimento em ${v.vencimento}${valor} não foi paga.`
}
const PAGAR_COM_LINK = 'Para pagar, use o link da fatura:'
const PAGAR_SEM_LINK = 'Use o link do e-mail de cobrança enviado pelo Asaas para pagar.'
const OUTRAS_COBRANCAS = 'Há outras cobranças em atraso nesta conta; os links estão nos e-mails de cobrança do Asaas.'
const REATIVACAO_AUTOMATICA = 'Assim que o pagamento for confirmado, o e-mail é reativado automaticamente; se você já pagou, não precisa fazer nada.'
const REATIVADA = 'Seu e-mail CITMail foi reativado: as caixas voltaram a enviar e receber mensagens.'

const SQL_SUSPENSA = `SELECT c.estado, c.suspensa_em,
       (SELECT to_char(i.vencimento, 'YYYY-MM-DD') FROM inadimplencia_cobranca i
         WHERE i.conta_titular_id = c.id AND i.cobranca_asaas_id = $2) AS vencimento,
       (SELECT count(*)::int FROM inadimplencia_cobranca i
         WHERE i.conta_titular_id = c.id AND i.situacao = 'aberta') AS abertas,
       ARRAY(SELECT DISTINCT lower(d.nome) FROM pedido p JOIN pedido_dominio d ON d.pedido_id = p.id
              WHERE p.cliente_id = c.cliente_id) AS dominios
  FROM conta_titular c
 WHERE c.id = $1`

const suspensaNoFato = (linha, suspensaEm) =>
  linha.estado === 'suspensa' && linha.suspensa_em instanceof Date && linha.suspensa_em.getTime() === suspensaEm

// GET da cobrança no envio: `{ semEnvio }`, `{ pagamento }` (status `OVERDUE`), `{ statusOutro: true }`
// ou `{ falhou: true }` (sem cliente Asaas, ou `ErroAsaas` na última tentativa). `ErroAsaas` que não
// seja 404 relança fora da última tentativa; erro de outro tipo (bug, parsing) relança sempre.
async function lerCobranca(cobrancaAsaasId, contexto) {
  if (!contexto.asaas) return { falhou: true }
  let pagamento
  try {
    pagamento = await contexto.asaas.buscarPagamento(cobrancaAsaasId)
  } catch (err) {
    if (!(err instanceof ErroAsaas)) throw err
    if (err.status === 404) return { semEnvio: 'COBRANCA_REMOVIDA' }
    if (!contexto.ultimaTentativa) throw err
    return { falhou: true }
  }
  if (STATUS_PAGO.includes(pagamento.status)) return { semEnvio: 'COBRANCA_PAGA' }
  if (pagamento.status === STATUS_REMOVIDO) return { semEnvio: 'COBRANCA_REMOVIDA' }
  if (pagamento.status === STATUS_VENCIDO) return { pagamento }
  return { statusOutro: true }
}

// Domínio do destinatário igual a um domínio de pedido da conta (D2): a caixa pode estar suspensa.
function avisarDominioSuspenso(linha, contaId, log) {
  const dominio = linha.email.slice(linha.email.lastIndexOf('@') + 1).toLowerCase()
  if ((linha.dominios ?? []).includes(dominio)) {
    log?.warn({ contaId, aviso: 'destinatario_no_dominio_suspenso' }, 'destinatário no domínio da conta suspensa')
  }
}

export const contaSuspensa = {
  versao: 1,
  async carregar(cliente, refs, contexto = {}) {
    const { contaId, cobrancaAsaasId, suspensaEm } = refs ?? {}
    if (typeof contaId !== 'string' || !UUID.test(contaId) || typeof cobrancaAsaasId !== 'string' ||
      !COBRANCA.test(cobrancaAsaasId) || !Number.isSafeInteger(suspensaEm)) return { semEnvio: 'SEM_CONTA' }
    const { rows: [linha] } = await cliente.query(SQL_SUSPENSA, [contaId, cobrancaAsaasId])
    if (!linha) return { semEnvio: 'SEM_CONTA' }
    if (linha.estado === 'cancelada') return { semEnvio: 'CONTA_CANCELADA' }
    if (!suspensaNoFato(linha, suspensaEm)) return { semEnvio: 'CONTA_NAO_SUSPENSA' }

    const leitura = await lerCobranca(cobrancaAsaasId, contexto)
    if (leitura.semEnvio) return { semEnvio: leitura.semEnvio }
    // Releitura depois do GET: a conta pode ter sido reativada (ou suspensa de novo) durante a chamada.
    // O destinatário também vem da releitura (o e-mail do titular pode ter mudado durante o GET).
    const { rows: [atual] } = await cliente.query(
      'SELECT email, estado, suspensa_em FROM conta_titular WHERE id = $1', [contaId]
    )
    if (!atual || !suspensaNoFato(atual, suspensaEm)) return { semEnvio: 'CONTA_NAO_SUSPENSA' }
    if (!destinatarioValido(atual.email)) return null
    avisarDominioSuspenso({ email: atual.email, dominios: linha.dominios }, contaId, contexto.log)

    const pagamento = leitura.pagamento
    const link = pagamento ? urlFaturaDoAmbiente(pagamento.invoiceUrl, contexto.asaasBaseUrl) : null
    const valor = pagamento ? formatarReais(pagamento.value) : null
    const vencimento = formatarData(pagamento?.dueDate) ?? formatarData(linha.vencimento)
    contexto.log?.info(
      { contaId, comLink: link !== null, comValor: valor !== null, statusOutro: leitura.statusOutro === true,
        consultaFalhou: leitura.falhou === true },
      'suspensão por inadimplência montada'
    )
    return {
      destinatario: atual.email,
      variaveis: { vencimento, valor, link, outrasCobrancas: linha.abertas > 1 }
    }
  },
  assunto: () => ASSUNTO_CONTA_SUSPENSA,
  html: (v) => html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá.</p>
<p>${fraseSuspensa(v)}</p>
${v.link
    ? html`<p>${PAGAR_COM_LINK} <a href="${v.link}">${v.link}</a></p>
`
    : html`<p>${PAGAR_SEM_LINK}</p>
`}${v.outrasCobrancas ? html`<p>${OUTRAS_COBRANCAS}</p>
` : ''}<p>${REATIVACAO_AUTOMATICA}</p>
<p>Equipe CITMail</p>
</body>
</html>`,
  texto: (v) => {
    const linhas = ['Olá.', '', texto`${fraseSuspensa(v)}`]
    linhas.push(v.link ? texto`${PAGAR_COM_LINK} ${v.link}` : PAGAR_SEM_LINK)
    if (v.outrasCobrancas) linhas.push(OUTRAS_COBRANCAS)
    linhas.push(REATIVACAO_AUTOMATICA, '', 'Equipe CITMail', '')
    return linhas.join('\n')
  }
}

export const contaReativada = {
  versao: 1,
  // Sem GET no Asaas: só o estado da conta no envio.
  async carregar(cliente, refs, contexto = {}) {
    const { contaId, suspensaEm } = refs ?? {}
    if (typeof contaId !== 'string' || !UUID.test(contaId) || !Number.isSafeInteger(suspensaEm)) {
      return { semEnvio: 'SEM_CONTA' }
    }
    const { rows: [linha] } = await cliente.query('SELECT email, estado FROM conta_titular WHERE id = $1', [contaId])
    if (!linha) return { semEnvio: 'SEM_CONTA' }
    if (linha.estado === 'cancelada') return { semEnvio: 'CONTA_CANCELADA' }
    // Suspensa de novo (outro ciclo): o "reativado" ficou obsoleto.
    if (linha.estado === 'suspensa') return { semEnvio: 'CONTA_SUSPENSA' }
    if (!destinatarioValido(linha.email)) return null
    contexto.log?.info({ contaId }, 'reativação por inadimplência montada')
    return { destinatario: linha.email, variaveis: {} }
  },
  assunto: () => ASSUNTO_CONTA_REATIVADA,
  html: () => html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá.</p>
<p>${REATIVADA}</p>
<p>Equipe CITMail</p>
</body>
</html>`,
  texto: () => ['Olá.', '', REATIVADA, '', 'Equipe CITMail', ''].join('\n')
}
