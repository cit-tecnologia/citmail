import { UUID } from '../../senhas/servico.js'
import { destinatarioValido, html, texto } from '../html.js'

// E-mail de cancelamento solicitado (E7-H8; CIT-89; ADR 0010), consumidor
// `email_cancelamento_solicitado` do evento `cancelamento_solicitado`. `refs = { solicitacaoId,
// contaId }`; protocolo, datas e destinatário (e-mail da conta) são lidos no envio, só da
// solicitação da própria conta. Nunca lê `motivo` nem `comentario`. Datas formatadas no banco
// (coluna `date`: sem o deslocamento de fuso do `Date`). Texto sobre os dados alinhado a
// `termos.html` (30 dias de exportação, 5 anos de dados fiscais); mudou o texto ou o contato, sobe a `versao`.
// Versão 2 (CIT-289): solicitação sem data troca o "Até ..." pela frase da data pendente.
// Versão 3 (CIT-101): prazo de 30 dias e retenção de 5 anos de dados fiscais.
// `cancelamento_data_calculada` (CIT-289), consumidor `email_cancelamento_data` do evento
// `cancelamento_data_calculada`: a data calculada depois pela varredura do worker, lida no envio;
// data já passada no envio (o piso é o dia do pedido) troca o "Até ..." por "Seu cancelamento
// vale a partir de ...", nos dois modelos (o do registro pode ser montado depois do cálculo).

export const ASSUNTO_CANCELAMENTO_SOLICITADO = 'Recebemos seu pedido de cancelamento do CITMail'
export const CONTATO_CANCELAMENTO = 'comercial@citmail.com.br'
export const FRASE_REVER = `Para rever o pedido, fale com ${CONTATO_CANCELAMENTO}.`
export const FRASE_NAO_FEZ = `Se você não fez este pedido, escreva para ${CONTATO_CANCELAMENTO}.`

export const fraseRecebido = (v) => `Recebemos seu pedido de cancelamento do CITMail. Protocolo: ${v.protocolo}.`
const DEPOIS_DA_DATA = 'Depois dessa data, o conteúdo das caixas fica disponível para exportação por 30 dias e então é apagado. Dados de cobrança e fiscais (nome, CPF/CNPJ e faturas) são guardados por 5 anos, como exige a lei. O domínio continua sendo seu.'
export const fraseEncerramento = (v) => `Até ${v.encerraEm} tudo segue funcionando. ${DEPOIS_DA_DATA}`
// Data já passada no envio (CIT-289): "o dia do seu pedido" só quando é mesmo o dia do pedido.
export const fraseVigencia = (v) => v.encerraNoPedido
  ? `Seu cancelamento vale a partir de ${v.encerraEm}, o dia do seu pedido. ${DEPOIS_DA_DATA}`
  : `Seu cancelamento vale a partir de ${v.encerraEm}. ${DEPOIS_DA_DATA}`
const fraseDaDataCalculada = (v) => (v.encerraPassada ? fraseVigencia(v) : fraseEncerramento(v))
export const fraseDominios = (v) => `A assinatura dos domínios segue até ${v.dominiosEncerraEm}.`
export const fraseDataPendente = () => 'A data de encerramento será informada por e-mail. Até lá, tudo segue funcionando. Depois dessa data, o conteúdo das caixas fica disponível para exportação por 30 dias e então é apagado. Dados de cobrança e fiscais (nome, CPF/CNPJ e faturas) são guardados por 5 anos, como exige a lei. O domínio continua sendo seu.'
const fraseDoEncerramento = (v) => (v.encerraEm ? fraseDaDataCalculada(v) : fraseDataPendente())
export const ASSUNTO_CANCELAMENTO_DATA = 'A data de encerramento do seu CITMail'
export const fraseDataCalculada = (v) => `Calculamos a data de encerramento do seu pedido de cancelamento do CITMail. Protocolo: ${v.protocolo}.`

const SQL = `SELECT s.protocolo, to_char(s.encerra_em, 'DD/MM/YYYY') AS encerra_em,
       (SELECT to_char(max(a.encerra_em), 'DD/MM/YYYY') FROM assinatura a
         WHERE a.solicitacao_cancelamento_id = s.id AND a.cliente_id = s.cliente_id AND a.tipo = 'dominios')
         AS dominios_encerra_em,
       s.encerra_em < (now() AT TIME ZONE 'America/Sao_Paulo')::date AS encerra_passada,
       s.encerra_em = (s.solicitado_em AT TIME ZONE 'America/Sao_Paulo')::date AS encerra_no_pedido,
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
  dominiosEncerraEm: linha.dominios_encerra_em,
  encerraPassada: linha.encerra_passada,
  encerraNoPedido: linha.encerra_no_pedido
})

export const cancelamentoSolicitado = {
  versao: 3,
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

// Margem entre o cálculo da data e o envio do e-mail do registro para ter certeza de que ele foi
// montado já com a data (o `carregar` roda antes do SMTP, que leva até 3 × `SMTP_TIMEOUT_MS`).
export const MARGEM_REGISTRO_MS = 600000

// Estado do e-mail do registro (`cancelamento_solicitado-<solicitacaoId>`) e se ele saiu depois do
// evento que gerou este e-mail (`evento_id` da linha `cancelamento_data_calculada-<solicitacaoId>`)
// mais a margem.
const SQL_REGISTRO = `SELECT r.estado,
       COALESCE(r.estado = 'enviado'
                AND r.enviado_em > e.ocorrido_em + make_interval(secs => $3::double precision / 1000), false) AS com_data
  FROM email_envio r
  LEFT JOIN email_envio d ON d.chave_idempotencia = $2
  LEFT JOIN evento e ON e.id = d.evento_id
 WHERE r.chave_idempotencia = $1`

/** E-mail do registro ainda `pendente`: erro transitório, o job do e-mail da data tenta de novo. */
export class ErroRegistroPendente extends Error {
  constructor() {
    super('e-mail do registro do cancelamento ainda pendente')
    this.name = 'ErroRegistroPendente'
  }
}

export const cancelamentoDataCalculada = {
  versao: 2,
  // Sem data no banco → `SEM_DATA`. E-mail do registro `pendente` (pode ter sido montado sem a
  // data e estar no SMTP ou em retentativa) → `ErroRegistroPendente` (nova tentativa). Registro
  // enviado depois do cálculo mais a margem → `DATA_NO_REGISTRO` (ele já levou a data). Registro
  // `falhou`, `nao_enviado`, enviado antes ou ausente → envia (repetir é melhor que perder a data).
  async carregar(pool, refs, contexto = {}) {
    const { linha, semEnvio } = await lerSolicitacao(pool, refs, contexto)
    if (semEnvio) return { semEnvio }
    if (!linha.encerra_em) return { semEnvio: 'SEM_DATA' }
    const { rows: [registro] } = await pool.query(SQL_REGISTRO, [
      `cancelamento_solicitado-${refs.solicitacaoId}`, `cancelamento_data_calculada-${refs.solicitacaoId}`, MARGEM_REGISTRO_MS
    ])
    if (registro?.estado === 'pendente') throw new ErroRegistroPendente()
    if (registro?.com_data) return { semEnvio: 'DATA_NO_REGISTRO' }
    if (!destinatarioValido(linha.email)) return null
    return {
      destinatario: linha.email,
      variaveis: variaveisDe(linha)
    }
  },
  assunto: () => ASSUNTO_CANCELAMENTO_DATA,
  html: (v) => html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá.</p>
<p>${fraseDataCalculada(v)}</p>
<p>${fraseDaDataCalculada(v)}</p>
${v.dominiosEncerraEm ? html`<p>${fraseDominios(v)}</p>
` : ''}<p>${FRASE_REVER}</p>
<p>${FRASE_NAO_FEZ}</p>
<p>Equipe CITMail</p>
</body>
</html>`,
  texto: (v) => {
    const linhas = ['Olá.', '', texto`${fraseDataCalculada(v)}`, '', texto`${fraseDaDataCalculada(v)}`, '']
    if (v.dominiosEncerraEm) linhas.push(texto`${fraseDominios(v)}`, '')
    linhas.push(FRASE_REVER, '', FRASE_NAO_FEZ, '', 'Equipe CITMail', '')
    return linhas.join('\n')
  }
}
