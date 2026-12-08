import { UUID } from '../../senhas/servico.js'
import { destinatarioValido, html, texto } from '../html.js'

// E-mail de cancelamento solicitado (E7-H8; CIT-89; ADR 0010), consumidor
// `email_cancelamento_solicitado` do evento `cancelamento_solicitado`. `refs = { solicitacaoId,
// contaId }`; protocolo, datas e destinatário (e-mail da conta) são lidos no envio, só da
// solicitação da própria conta. Nunca lê `motivo` nem `comentario`. Datas formatadas no banco
// (coluna `date`: sem o deslocamento de fuso do `Date`). Texto sobre os dados alinhado a
// `termos.html`, sem número de dias; mudou o texto ou o contato, sobe a `versao`.
// Versão 2 (CIT-289): solicitação sem data troca o "Até ..." pela frase da data pendente.
// `cancelamento_data_calculada` (CIT-289), consumidor `email_cancelamento_data` do evento
// `cancelamento_data_calculada`: a data calculada depois pela varredura do worker, lida no envio.

export const ASSUNTO_CANCELAMENTO_SOLICITADO = 'Recebemos seu pedido de cancelamento do CITMail'
export const CONTATO_CANCELAMENTO = 'comercial@citmail.com.br'
export const FRASE_REVER = `Para rever o pedido, fale com ${CONTATO_CANCELAMENTO}.`
export const FRASE_NAO_FEZ = `Se você não fez este pedido, escreva para ${CONTATO_CANCELAMENTO}.`

export const fraseRecebido = (v) => `Recebemos seu pedido de cancelamento do CITMail. Protocolo: ${v.protocolo}.`
export const fraseEncerramento = (v) => `Até ${v.encerraEm} tudo segue funcionando. Depois dessa data, o conteúdo das caixas fica disponível para exportação pelo prazo previsto nos Termos de Uso e então é apagado. O domínio continua sendo seu.`
export const fraseDominios = (v) => `A assinatura dos domínios segue até ${v.dominiosEncerraEm}.`
export const fraseDataPendente = () => 'A data de encerramento será informada por e-mail. Até lá, tudo segue funcionando. Depois dessa data, o conteúdo das caixas fica disponível para exportação pelo prazo previsto nos Termos de Uso e então é apagado. O domínio continua sendo seu.'
const fraseDoEncerramento = (v) => (v.encerraEm ? fraseEncerramento(v) : fraseDataPendente())
export const ASSUNTO_CANCELAMENTO_DATA = 'A data de encerramento do seu CITMail'
export const fraseDataCalculada = (v) => `Calculamos a data de encerramento do seu pedido de cancelamento do CITMail. Protocolo: ${v.protocolo}.`

const SQL = `SELECT s.protocolo, to_char(s.encerra_em, 'DD/MM/YYYY') AS encerra_em,
       (SELECT to_char(max(a.encerra_em), 'DD/MM/YYYY') FROM assinatura a
         WHERE a.solicitacao_cancelamento_id = s.id AND a.cliente_id = s.cliente_id AND a.tipo = 'dominios')
         AS dominios_encerra_em,
       c.email
  FROM solicitacao_cancelamento s
  JOIN conta_titular c ON c.id = s.conta_titular_id AND c.cliente_id = s.cliente_id
 WHERE s.id = $1 AND s.conta_titular_id = $2`

// Solicitação da conta (`refs` conferidos) ou `{ semEnvio: 'SEM_SOLICITACAO' }`.
async function lerSolicitacao(pool, refs, contexto) {
  const solicitacaoId = refs?.solicitacaoId
  const contaId = refs?.contaId
  if (typeof solicitacaoId !== 'string' || !UUID.test(solicitacaoId)) return { semEnvio: 'SEM_SOLICITACAO' }
  if (typeof contaId !== 'string' || !UUID.test(contaId)) return { semEnvio: 'SEM_SOLICITACAO' }
  const { rows: [linha] } = await pool.query(SQL, [solicitacaoId, contaId])
  if (!linha) {
    contexto.log?.info({ solicitacaoId }, 'solicitação de cancelamento não encontrada para a conta')
    return { semEnvio: 'SEM_SOLICITACAO' }
  }
  return { linha }
}

const variaveisDe = (linha) => ({
  protocolo: linha.protocolo,
  encerraEm: linha.encerra_em,
  dominiosEncerraEm: linha.dominios_encerra_em
})

export const cancelamentoSolicitado = {
  versao: 2,
  // Qualquer `estado` envia (inclusive `efetivada`): o pedido foi recebido. Sem data, a frase
  // da data pendente (CIT-289).
  async carregar(pool, refs, contexto = {}) {
    const { linha, semEnvio } = await lerSolicitacao(pool, refs, contexto)
    if (semEnvio) return { semEnvio }
    if (!destinatarioValido(linha.email)) return null
    return { destinatario: linha.email, variaveis: variaveisDe(linha) }
  },
  assunto: () => ASSUNTO_CANCELAMENTO_SOLICITADO,
  html: (v) => html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá.</p>
<p>${fraseRecebido(v)}</p>
<p>${fraseDoEncerramento(v)}</p>
${v.dominiosEncerraEm ? html`<p>${fraseDominios(v)}</p>
` : ''}<p>${FRASE_REVER}</p>
<p>${FRASE_NAO_FEZ}</p>
<p>Equipe CITMail</p>
</body>
</html>`,
  texto: (v) => {
    const linhas = ['Olá.', '', texto`${fraseRecebido(v)}`, '', texto`${fraseDoEncerramento(v)}`, '']
    if (v.dominiosEncerraEm) linhas.push(texto`${fraseDominios(v)}`, '')
    linhas.push(FRASE_REVER, '', FRASE_NAO_FEZ, '', 'Equipe CITMail', '')
    return linhas.join('\n')
  }
}

// E-mail do registro (`cancelamento_solicitado-<solicitacaoId>`) ainda pendente: ele sai com a
// data, lida no envio; este não sai (evita dois e-mails).
const SQL_REGISTRO_PENDENTE = "SELECT 1 FROM email_envio WHERE chave_idempotencia = $1 AND estado = 'pendente'"

export const cancelamentoDataCalculada = {
  versao: 1,
  // Sem data no banco → `SEM_DATA`; e-mail do registro ainda pendente → `DATA_NO_REGISTRO`.
  async carregar(pool, refs, contexto = {}) {
    const { linha, semEnvio } = await lerSolicitacao(pool, refs, contexto)
    if (semEnvio) return { semEnvio }
    if (!linha.encerra_em) return { semEnvio: 'SEM_DATA' }
    const { rowCount } = await pool.query(SQL_REGISTRO_PENDENTE, [`cancelamento_solicitado-${refs.solicitacaoId}`])
    if (rowCount > 0) return { semEnvio: 'DATA_NO_REGISTRO' }
    if (!destinatarioValido(linha.email)) return null
    return { destinatario: linha.email, variaveis: variaveisDe(linha) }
  },
  assunto: () => ASSUNTO_CANCELAMENTO_DATA,
  html: (v) => html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá.</p>
<p>${fraseDataCalculada(v)}</p>
<p>${fraseEncerramento(v)}</p>
${v.dominiosEncerraEm ? html`<p>${fraseDominios(v)}</p>
` : ''}<p>${FRASE_REVER}</p>
<p>${FRASE_NAO_FEZ}</p>
<p>Equipe CITMail</p>
</body>
</html>`,
  texto: (v) => {
    const linhas = ['Olá.', '', texto`${fraseDataCalculada(v)}`, '', texto`${fraseEncerramento(v)}`, '']
    if (v.dominiosEncerraEm) linhas.push(texto`${fraseDominios(v)}`, '')
    linhas.push(FRASE_REVER, '', FRASE_NAO_FEZ, '', 'Equipe CITMail', '')
    return linhas.join('\n')
  }
}
