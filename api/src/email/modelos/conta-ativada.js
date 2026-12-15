import { destinatarioValido, html, texto } from '../html.js'
import { nomeNaSaudacao } from '../nome-saudacao.js'
import { LOCAL_TITULAR, normalizarDominio, planoDoPedido, TIPOS_CONTA } from '../../provisionamento/constantes.js'

// E-mail de conta ativada (CIT-227), do consumidor `email_conta_ativada` (`conta_ativada`): webmail, caixa
// criada, licenças ainda a nomear e link do painel. Tudo é lido no envio. O e-mail não leva senha, token nem link
// de senha: a senha da caixa não é gravada (`provisionamento/job.js`) e a do painel o titular define pelo link de
// primeiro acesso. O webmail e o painel vêm do ambiente; nenhum valor do banco vai a `href`, ao assunto ou a log.
// Sem `painelUrlBase` o e-mail sai sem o link e sem a frase do painel.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const ASSUNTO_CONTA_ATIVADA = 'Sua conta CITMail está ativa'

const PAGINA = 'painel.html'
const TAMANHOS = { '5gb': '5 GB', '25gb': '25 GB', '50gb': '50 GB' }
const FRASE_PAINEL = 'Para entrar no painel, use a senha definida pelo link de primeiro acesso que enviamos por e-mail.'
const FRASE_SUPORTE = 'Fale com o suporte (comercial@citmail.com.br) para receber o acesso às caixas.'
const FRASE_DNS = 'Se o seu domínio usa DNS de outro provedor, o recebimento de mensagens só começa depois que o DNS apontar para o CITMail.'

/** Remove os caracteres de formato Unicode (`\p{Cf}`), como em `dns.js`. */
function semInvisiveis(valor) {
  if (valor === null || valor === undefined) return ''
  return String(valor).replace(/\p{Cf}/gu, '')
}

const linkDoPainel = (painelUrlBase) => (painelUrlBase ? new URL(PAGINA, painelUrlBase).href : null)

// Sem citar o painel: nomear caixas por lá ainda não existe, e o painel pode estar desligado.
const frasePendentes = (n) => `Você ainda tem ${n} ${n === 1 ? 'licença a nomear' : 'licenças a nomear'}. Para criar as caixas, fale com o nosso suporte.`

function limparVariaveis(v) {
  return {
    nome: nomeNaSaudacao(v.nome),
    webmailUrl: v.webmailUrl,
    link: v.link,
    caixas: (v.caixas ?? []).map((c) => ({ endereco: semInvisiveis(c.endereco), tamanho: c.tamanho })),
    licencasANomear: v.licencasANomear
  }
}

export const contaAtivada = {
  versao: 1,
  async carregar(cliente, refs, contexto = {}) {
    const pedidoId = refs?.pedidoId
    if (typeof pedidoId !== 'string' || !UUID.test(pedidoId)) return { semEnvio: 'SEM_PEDIDO' }
    const { rows } = await cliente.query(
      `SELECT p.estado, p.fatura_retida, p.contato_nome, p.contato_email, p.itens, d.nome AS dominio,
              (SELECT x.detalhes->>'plano'
                 FROM auditoria x
                WHERE x.alvo_tipo = 'pedido' AND x.alvo_id = p.id::text AND x.acao = 'caixa_criada' AND x.resultado = 'sucesso'
                ORDER BY x.ocorrido_em, x.id
                LIMIT 1) AS plano_auditado,
              (SELECT json_object_agg(q.tipo, q.quantidade)
                 FROM assinatura_quantidade q
                 JOIN assinatura s ON s.id = q.assinatura_id
                WHERE s.pedido_id = p.id AND s.tipo = 'contas') AS quantidades
         FROM pedido p
         LEFT JOIN pedido_dominio d ON d.pedido_id = p.id AND d.papel = 'principal'
        WHERE p.id = $1`,
      [pedidoId]
    )
    const linha = rows[0]
    if (!linha) return { semEnvio: 'SEM_PEDIDO' }
    if (linha.estado !== 'ativo' || linha.fatura_retida === true) return { semEnvio: 'PEDIDO_INATIVO' }
    const dominio = typeof linha.dominio === 'string' ? normalizarDominio(linha.dominio) : ''
    if (dominio.length === 0 || /[\s@]/.test(dominio)) return { semEnvio: 'SEM_DOMINIO' }
    const plano = planoDoPedido({ quantidades: linha.quantidades, itens: linha.itens })
    const tamanho = TIPOS_CONTA.includes(linha.plano_auditado) ? linha.plano_auditado : plano?.plano
    if (!TIPOS_CONTA.includes(tamanho)) return { semEnvio: 'SEM_PLANO' }
    if (!contexto.webmailUrl) return { semEnvio: 'SEM_URL_WEBMAIL' }
    if (!destinatarioValido(linha.contato_email)) return null

    const link = linkDoPainel(contexto.painelUrlBase)
    const licencasANomear = Object.values(plano?.licencasANomear ?? {}).reduce((soma, n) => soma + n, 0)
    contexto.log?.info({ pedidoId, caixas: 1, comLink: link !== null }, 'conta ativada montada')
    return {
      destinatario: linha.contato_email,
      variaveis: {
        nome: linha.contato_nome,
        webmailUrl: contexto.webmailUrl,
        link,
        caixas: [{ endereco: `${LOCAL_TITULAR}@${dominio}`, tamanho: TAMANHOS[tamanho] }],
        licencasANomear
      }
    }
  },
  assunto: () => ASSUNTO_CONTA_ATIVADA,
  html: (variaveis) => {
    const v = limparVariaveis(variaveis)
    return html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá, ${v.nome}.</p>
<p>Sua conta CITMail está ativa.</p>
<p>Acesse o webmail em <a href="${v.webmailUrl}">${v.webmailUrl}</a></p>
<p>Caixas criadas:</p>
<ul>
${v.caixas.map((c) => html`<li>${c.endereco} (${c.tamanho})</li>
`)}</ul>
${v.licencasANomear > 0 ? html`<p>${frasePendentes(v.licencasANomear)}</p>
` : ''}<p>${FRASE_SUPORTE}</p>
<p>${FRASE_DNS}</p>
${v.link ? html`<p>${FRASE_PAINEL} Acesse o painel: <a href="${v.link}">${v.link}</a></p>
` : ''}<p>Equipe CITMail</p>
</body>
</html>`
  },
  texto: (variaveis) => {
    const v = limparVariaveis(variaveis)
    const linhas = [
      texto`Olá, ${v.nome}.`, '', 'Sua conta CITMail está ativa.', '',
      texto`Acesse o webmail em ${v.webmailUrl}`, '', 'Caixas criadas:',
      ...v.caixas.map((c) => texto`- ${c.endereco} (${c.tamanho})`)
    ]
    if (v.licencasANomear > 0) linhas.push('', frasePendentes(v.licencasANomear))
    linhas.push('', FRASE_SUPORTE, FRASE_DNS)
    if (v.link) linhas.push('', texto`${FRASE_PAINEL} Acesse o painel: ${v.link}`)
    linhas.push('', 'Equipe CITMail', '')
    return linhas.join('\n')
  }
}
