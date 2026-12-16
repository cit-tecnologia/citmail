import { UUID } from '../../senhas/servico.js'
import { destinatarioValido, html, texto } from '../html.js'
import { FRASE_NAO_FEZ } from './cancelamento.js'

// E-mail de recebimento do pedido de exclusão de dados (CIT-101, D14; ADR 0010), consumidor
// `email_exclusao_solicitada` do evento `exclusao_dados_solicitada`. `refs = { solicitacaoId,
// contaId }`; protocolo, data e destinatário (e-mail da conta) são lidos no envio, só da
// solicitação da própria conta. Sem nome nem documento. Data formatada no banco, no fuso de São
// Paulo. Texto sobre os prazos alinhado a `termos.html` e à tela (versão 2, CIT-382: só o que a rotina e a equipe fazem de fato); mudou o
// texto ou o contato, sobe a `versao`.

export const ASSUNTO_EXCLUSAO_SOLICITADA = 'Recebemos seu pedido de exclusão de dados do CITMail'
export const fraseRecebidoExclusao = (v) =>
  `Recebemos seu pedido de exclusão dos seus dados pessoais. Protocolo: ${v.protocolo}, registrado em ${v.solicitadoEm}.`
export const FRASE_ANALISE = 'Nossa equipe analisa o pedido e responde por este e-mail.'
export const FRASE_PRAZOS = 'Se o pedido for aceito, o e-mail e o telefone do nosso cadastro são trocados por dados fictícios a partir de 30 dias após a aprovação do pedido ou o encerramento do serviço, o que for mais recente. As caixas de e-mail ficam disponíveis para exportação por 30 dias após o encerramento e depois são apagadas pela nossa equipe.'
export const FRASE_MANTIDOS = 'Nome, CPF ou CNPJ e faturas são guardados por 5 anos, como exige a lei, e os registros de acesso, com o endereço IP, por no mínimo 6 meses. O e-mail e o telefone continuam no Asaas, que processa os pagamentos. Os dados mantidos ainda podem ser ligados a você: o resultado é uma pseudonimização, e não o apagamento de tudo.'

const SQL = `SELECT s.protocolo,
       to_char(s.solicitado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY') AS solicitado_em,
       c.email
  FROM solicitacao_exclusao s
  JOIN conta_titular c ON c.id = s.conta_titular_id AND c.cliente_id = s.cliente_id
 WHERE s.id = $1 AND s.conta_titular_id = $2`

export const exclusaoSolicitada = {
  versao: 2,
  // Qualquer `estado` envia: o pedido foi recebido. Refs fora do formato ou solicitação de outra
  // conta → `SEM_SOLICITACAO`, sem consultar o banco no primeiro caso.
  async carregar(pool, refs, contexto = {}) {
    const solicitacaoId = refs?.solicitacaoId
    const contaId = refs?.contaId
    if (typeof solicitacaoId !== 'string' || !UUID.test(solicitacaoId)) return { semEnvio: 'SEM_SOLICITACAO' }
    if (typeof contaId !== 'string' || !UUID.test(contaId)) return { semEnvio: 'SEM_SOLICITACAO' }
    const { rows: [linha] } = await pool.query(SQL, [solicitacaoId, contaId])
    if (!linha) {
      contexto.log?.info({ solicitacaoId }, 'solicitação de exclusão não encontrada para a conta')
      return { semEnvio: 'SEM_SOLICITACAO' }
    }
    if (!destinatarioValido(linha.email)) return null
    return { destinatario: linha.email, variaveis: { protocolo: linha.protocolo, solicitadoEm: linha.solicitado_em } }
  },
  assunto: () => ASSUNTO_EXCLUSAO_SOLICITADA,
  html: (v) => html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá.</p>
<p>${fraseRecebidoExclusao(v)}</p>
<p>${FRASE_ANALISE}</p>
<p>${FRASE_PRAZOS}</p>
<p>${FRASE_MANTIDOS}</p>
<p>${FRASE_NAO_FEZ}</p>
<p>Equipe CITMail</p>
</body>
</html>`,
  texto: (v) => [
    'Olá.', '', texto`${fraseRecebidoExclusao(v)}`, '', FRASE_ANALISE, '', FRASE_PRAZOS, '', FRASE_MANTIDOS, '', FRASE_NAO_FEZ, '',
    'Equipe CITMail', ''
  ].join('\n')
}
