import { UUID } from '../../senhas/servico.js'
import { destinatarioValido, html, texto } from '../html.js'
import { FRASE_NAO_FEZ } from './cancelamento.js'

// Aviso ao titular do pedido de exclusão de uma caixa adicional (CIT-85; ADR 0010), consumidor
// `email_caixa_exclusao_solicitada`. `refs = { operacaoId, contaId }`; endereço, data e destinatário (e-mail da conta) são lidos
// no envio, só da operação da própria conta. Sem senha nem link de ação. Data formatada no banco, no fuso de São Paulo. Mudou
// o texto ou o contato, sobe a `versao`.

export const ASSUNTO_CAIXA_EXCLUSAO = 'Recebemos o pedido de exclusão de uma caixa do CITMail'
export const fraseCaixaExclusao = (v) => `Recebemos, em ${v.solicitadoEm}, o pedido de exclusão da caixa ${v.endereco}.`
export const FRASE_CAIXA_MENSAGENS = 'As mensagens dessa caixa são apagadas e não podem ser recuperadas. Se a exclusão não puder ser feita, o motivo aparece na aba E-mails do painel.'

const SQL = `SELECT x.endereco, c.email,
       to_char(o.criado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY "às" HH24:MI') AS solicitado_em
  FROM caixa_operacao o
  JOIN caixa_adicional x ON x.id = o.caixa_id AND x.cliente_id = o.cliente_id
  JOIN conta_titular c ON c.id = o.autor_id AND c.cliente_id = o.cliente_id
 WHERE o.id = $1 AND o.acao = 'excluir' AND c.id = $2`

export const caixaExclusaoSolicitada = {
  versao: 1,
  async carregar(pool, refs, contexto = {}) {
    const { operacaoId, contaId } = refs ?? {}
    if (![operacaoId, contaId].every((id) => typeof id === 'string' && UUID.test(id))) return { semEnvio: 'SEM_OPERACAO' }
    const { rows: [linha] } = await pool.query(SQL, [operacaoId, contaId])
    if (!linha) {
      contexto.log?.info({ operacaoId }, 'operação de exclusão não encontrada para a conta')
      return { semEnvio: 'SEM_OPERACAO' }
    }
    if (!destinatarioValido(linha.email)) return null
    return { destinatario: linha.email, variaveis: { endereco: linha.endereco, solicitadoEm: linha.solicitado_em } }
  },
  assunto: () => ASSUNTO_CAIXA_EXCLUSAO,
  html: (v) => html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá.</p>
<p>${fraseCaixaExclusao(v)}</p>
<p>${FRASE_CAIXA_MENSAGENS}</p>
<p>${FRASE_NAO_FEZ}</p>
<p>Equipe CITMail</p>
</body>
</html>`,
  texto: (v) => ['Olá.', '', texto`${fraseCaixaExclusao(v)}`, '', FRASE_CAIXA_MENSAGENS, '', FRASE_NAO_FEZ, '', 'Equipe CITMail', ''].join('\n')
}
