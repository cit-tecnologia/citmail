import { destinatarioValido, html, texto } from '../html.js'

// E-mail de cancelamento solicitado (E7-H8; CIT-89; ADR 0010), consumidor
// `email_cancelamento_solicitado` do evento `cancelamento_solicitado`. `refs = { solicitacaoId,
// contaId }`; protocolo, datas e destinatário (e-mail da conta) são lidos no envio, só da
// solicitação da própria conta. Nunca lê `motivo` nem `comentario`. Datas formatadas no banco
// (coluna `date`: sem o deslocamento de fuso do `Date`). Texto sobre os dados alinhado a
// `termos.html`, sem número de dias; mudou o texto ou o contato, sobe a `versao`.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const ASSUNTO_CANCELAMENTO_SOLICITADO = 'Recebemos seu pedido de cancelamento do CITMail'
export const CONTATO_CANCELAMENTO = 'comercial@citmail.com.br'
export const FRASE_REVER = `Para rever o pedido, fale com ${CONTATO_CANCELAMENTO}.`
export const FRASE_NAO_FEZ = `Se você não fez este pedido, escreva para ${CONTATO_CANCELAMENTO}.`

export const fraseRecebido = (v) => `Recebemos seu pedido de cancelamento do CITMail. Protocolo: ${v.protocolo}.`
export const fraseEncerramento = (v) => `Até ${v.encerraEm} tudo segue funcionando. Depois dessa data, o conteúdo das caixas fica disponível para exportação pelo prazo previsto nos Termos de Uso e então é apagado. O domínio continua sendo seu.`
export const fraseDominios = (v) => `A assinatura dos domínios segue até ${v.dominiosEncerraEm}.`

const SQL = `SELECT s.protocolo, to_char(s.encerra_em, 'DD/MM/YYYY') AS encerra_em,
       (SELECT to_char(max(a.encerra_em), 'DD/MM/YYYY') FROM assinatura a
         WHERE a.solicitacao_cancelamento_id = s.id AND a.cliente_id = s.cliente_id AND a.tipo = 'dominios')
         AS dominios_encerra_em,
       c.email
  FROM solicitacao_cancelamento s
  JOIN conta_titular c ON c.id = s.conta_titular_id AND c.cliente_id = s.cliente_id
 WHERE s.id = $1 AND s.conta_titular_id = $2`

export const cancelamentoSolicitado = {
  versao: 1,
  // Qualquer `estado` envia (inclusive `efetivada`): o pedido foi recebido.
  async carregar(pool, refs, contexto = {}) {
    const solicitacaoId = refs?.solicitacaoId
    const contaId = refs?.contaId
    if (typeof solicitacaoId !== 'string' || !UUID.test(solicitacaoId)) return { semEnvio: 'SEM_SOLICITACAO' }
    if (typeof contaId !== 'string' || !UUID.test(contaId)) return { semEnvio: 'SEM_SOLICITACAO' }
    const { rows: [linha] } = await pool.query(SQL, [solicitacaoId, contaId])
    if (!linha) {
      contexto.log?.info({ solicitacaoId }, 'solicitação de cancelamento não encontrada para a conta')
      return { semEnvio: 'SEM_SOLICITACAO' }
    }
    if (!destinatarioValido(linha.email)) return null
    return {
      destinatario: linha.email,
      variaveis: {
        protocolo: linha.protocolo,
        encerraEm: linha.encerra_em,
        dominiosEncerraEm: linha.dominios_encerra_em
      }
    }
  },
  assunto: () => ASSUNTO_CANCELAMENTO_SOLICITADO,
  html: (v) => html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá.</p>
<p>${fraseRecebido(v)}</p>
<p>${fraseEncerramento(v)}</p>
${v.dominiosEncerraEm ? html`<p>${fraseDominios(v)}</p>
` : ''}<p>${FRASE_REVER}</p>
<p>${FRASE_NAO_FEZ}</p>
<p>Equipe CITMail</p>
</body>
</html>`,
  texto: (v) => {
    const linhas = ['Olá.', '', texto`${fraseRecebido(v)}`, '', texto`${fraseEncerramento(v)}`, '']
    if (v.dominiosEncerraEm) linhas.push(texto`${fraseDominios(v)}`, '')
    linhas.push(FRASE_REVER, '', FRASE_NAO_FEZ, '', 'Equipe CITMail', '')
    return linhas.join('\n')
  }
}
