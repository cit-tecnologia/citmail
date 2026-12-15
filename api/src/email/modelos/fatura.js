import { urlFaturaDoAmbiente } from '../../pedidos/fatura.js'
import { destinatarioValido, html, texto } from '../html.js'
import { formatarData, formatarReais, lerCobranca, vencePosEncerramento } from './cobranca.js'

// E-mail de fatura nova (CIT-102; ADR 0010): `fatura_nova`, pedido pela varredura do worker
// (`varredura-faturas.js`) na mesma transação que grava `cobranca_aviso`, com a chave
// `fatura_nova-<cobrancaAsaasId>`. `refs = { contaId, assinaturaId, cobrancaAsaasId }`. Destinatário: só
// `conta_titular.email`. Estado da conta, da assinatura e `fatura_retida` são lidos no envio e de novo depois do GET
// da cobrança (`buscarPagamento`); valor e vencimento vêm desse GET e o link só passa por `urlFaturaDoAmbiente`.
// Só `PENDING` envia (`AWAITING_RISK_ANALYSIS` não: o cliente já pagou no cartão). Sem cliente Asaas, outro status,
// cobrança de outra assinatura ou sem vencimento: `COBRANCA_INDISPONIVEL` (sem valor, não há o que avisar). Com
// cancelamento solicitado, vencimento em ou depois do `encerra_em` (ou `encerra_em` nulo): `COBRANCA_APOS_ENCERRAMENTO`
// (a efetivação remove a cobrança). `ErroAsaas` que não seja 404 relança sempre, também na última tentativa: a linha
// fica `pendente` e o `email_parado` alerta. Logs só com ids e booleanos. Não cita o e-mail do Asaas (`notificationDisabled`).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COBRANCA = /^[A-Za-z0-9_]{1,64}$/
const STATUS_AVISAVEL = ['PENDING']

export const ASSUNTO_FATURA_NOVA = 'Sua fatura CITMail está disponível'

const frase = (v) => `Uma nova fatura do seu CITMail está disponível, no valor de ${v.valor}, com vencimento em ${v.vencimento}.`
const PAGAR_COM_LINK = 'Para pagar, use o link da fatura:'
const PAGAR_SEM_LINK = 'Para pagar, acesse o painel do CITMail, na área Financeiro.'

const SQL_ESTADO = `SELECT c.email, c.estado AS conta_estado, a.estado AS assinatura_estado, a.asaas_assinatura_id,
       to_char(a.encerra_em, 'YYYY-MM-DD') AS encerra_em, p.fatura_retida
  FROM conta_titular c
  JOIN assinatura a ON a.id = $2 AND a.cliente_id = c.cliente_id
  JOIN pedido p ON p.id = a.pedido_id
 WHERE c.id = $1`

// Códigos do estado local, na ordem da tabela do plano; null se nada impede o envio.
function bloqueio(linha) {
  if (linha.conta_estado === 'cancelada') return 'CONTA_CANCELADA'
  if (linha.assinatura_estado === 'cancelada') return 'ASSINATURA_CANCELADA'
  if (linha.fatura_retida) return 'FATURA_RETIDA'
  return null
}

export const faturaNova = {
  versao: 1,
  async carregar(cliente, refs, contexto = {}) {
    const { contaId, assinaturaId, cobrancaAsaasId } = refs ?? {}
    if (typeof contaId !== 'string' || !UUID.test(contaId) || typeof assinaturaId !== 'string' ||
      !UUID.test(assinaturaId) || typeof cobrancaAsaasId !== 'string' || !COBRANCA.test(cobrancaAsaasId)) {
      return { semEnvio: 'SEM_CONTA' }
    }
    const { rows: [antes] } = await cliente.query(SQL_ESTADO, [contaId, assinaturaId])
    if (!antes) return { semEnvio: 'SEM_CONTA' }
    if (bloqueio(antes)) return { semEnvio: bloqueio(antes) }

    const leitura = await lerCobranca(cobrancaAsaasId, contexto, { relancarNaUltima: true })
    if (leitura.semEnvio) return { semEnvio: leitura.semEnvio }
    if (leitura.falhou) return { semEnvio: 'COBRANCA_INDISPONIVEL' }
    const { pagamento } = leitura
    if (pagamento.status === 'OVERDUE') return { semEnvio: 'COBRANCA_VENCIDA' }
    if (!STATUS_AVISAVEL.includes(pagamento.status) || pagamento.subscription !== antes.asaas_assinatura_id) {
      return { semEnvio: 'COBRANCA_INDISPONIVEL' }
    }

    // Releitura depois do GET: conta, assinatura ou retenção podem ter mudado durante a chamada (e o e-mail do titular).
    const { rows: [atual] } = await cliente.query(SQL_ESTADO, [contaId, assinaturaId])
    if (!atual) return { semEnvio: 'SEM_CONTA' }
    if (bloqueio(atual)) return { semEnvio: bloqueio(atual) }
    if (!destinatarioValido(atual.email)) return null

    const link = urlFaturaDoAmbiente(pagamento.invoiceUrl, contexto.asaasBaseUrl)
    const valor = formatarReais(pagamento.value)
    const vencimento = formatarData(pagamento.dueDate)
    if (vencimento === null) return { semEnvio: 'COBRANCA_INDISPONIVEL' }
    if (vencePosEncerramento(atual.assinatura_estado, atual.encerra_em, pagamento.dueDate)) {
      return { semEnvio: 'COBRANCA_APOS_ENCERRAMENTO' }
    }
    contexto.log?.info({ contaId, comLink: link !== null }, 'fatura nova montada')
    return { destinatario: atual.email, variaveis: { valor, vencimento, link } }
  },
  assunto: () => ASSUNTO_FATURA_NOVA,
  html: (v) => html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá.</p>
<p>${frase(v)}</p>
${v.link
    ? html`<p>${PAGAR_COM_LINK} <a href="${v.link}">${v.link}</a></p>
`
    : html`<p>${PAGAR_SEM_LINK}</p>
`}<p>Equipe CITMail</p>
</body>
</html>`,
  texto: (v) => {
    const linhas = ['Olá.', '', texto`${frase(v)}`]
    linhas.push(v.link ? texto`${PAGAR_COM_LINK} ${v.link}` : PAGAR_SEM_LINK)
    linhas.push('', 'Equipe CITMail', '')
    return linhas.join('\n')
  }
}
