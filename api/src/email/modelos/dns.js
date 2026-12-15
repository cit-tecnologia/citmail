import { destinatarioValido, html, limparLinha, texto } from '../html.js'
import { nomeNaSaudacao } from '../nome-saudacao.js'

// E-mails de DNS do domínio existente (CIT-75): `dns_instrucoes`, do consumidor
// `email_dns_instrucoes` (`dns_processado`), com os registros a publicar (ou os NS a apontar),
// o prazo de até 48 h e o link da aba DNS do painel; e `dominio_verificado`, do consumidor
// `email_dominio_verificado` (`dominio_verificado`). O estado é lido no envio, não no evento.
// Sem `painelUrlBase` o e-mail sai sem link e sem a frase do painel (nenhum código de sem
// envio por falta de base). Nenhum valor de DNS vai a `href`, ao assunto ou a log; todos passam
// por `semInvisiveis` antes do escape de `html`/`texto`.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const ASSUNTO_DNS_INSTRUCOES = 'Configure o DNS do seu domínio no CITMail'
export const ASSUNTO_DOMINIO_VERIFICADO = 'Seu domínio está verificado no CITMail'

const PAGINA = 'painel.html'
const MAX_REGISTROS = 20
const MAX_NS = 10
const ESTADOS_COM_INSTRUCOES = new Set(['aguardando_dns_externo', 'configurado'])

/**
 * Remove os caracteres de formato Unicode (`\p{Cf}`: largura zero, marcas de direção, controles
 * bidirecionais, U+FEFF, U+00AD etc.), que `limparLinha` mantém e a validação de entrada
 * (`^\P{C}*$`) recusa. Local: `limparLinha` é compartilhado.
 */
function semInvisiveis(valor) {
  if (valor === null || valor === undefined) return ''
  return String(valor).replace(/\p{Cf}/gu, '')
}

const preenchido = (valor) => typeof valor === 'string' && limparLinha(semInvisiveis(valor)).trim() !== ''

const linkDoPainel = (painelUrlBase) => (painelUrlBase ? `${new URL(PAGINA, painelUrlBase).href}#dns` : null)

const pedidoInativo = (linha) => linha.estado !== 'ativo' || linha.fatura_retida === true

// MX/TXT com nome e valor (a prioridade só se inteira), na ordem das instruções; o DKIM só
// com `dkim_estado = 'configurado'`.
function registrosAListar(instrucoes, dkimConfigurado) {
  const registros = Array.isArray(instrucoes?.registros) ? instrucoes.registros : []
  return registros
    .filter((r) => (r?.tipo === 'MX' || r?.tipo === 'TXT') && preenchido(r.nome) && preenchido(r.valor) &&
      (dkimConfigurado || !/_domainkey/i.test(r.nome)))
    .slice(0, MAX_REGISTROS)
    .map((r) => (Number.isSafeInteger(r.prioridade)
      ? { tipo: r.tipo, nome: r.nome, valor: r.valor, prioridade: r.prioridade }
      : { tipo: r.tipo, nome: r.nome, valor: r.valor }))
}

function nsAListar(instrucoes) {
  return (Array.isArray(instrucoes?.ns) ? instrucoes.ns : []).filter(preenchido).slice(0, MAX_NS)
}

// Cópia das variáveis com `semInvisiveis` em cada valor (antes do escape de `html`/`texto`).
function limparVariaveis(v) {
  return {
    nome: nomeNaSaudacao(v.nome),
    dominio: semInvisiveis(v.dominio),
    link: v.link,
    estado: v.estado,
    dkimPendente: v.dkimPendente === true,
    registros: (v.registros ?? []).map((r) => ({
      tipo: semInvisiveis(r.tipo),
      nome: semInvisiveis(r.nome),
      valor: semInvisiveis(r.valor),
      prioridade: r.prioridade === undefined ? null : semInvisiveis(r.prioridade)
    })),
    ns: (v.ns ?? []).map(semInvisiveis)
  }
}

const FRASE_AGUARDANDO = (dominio) => `Suas caixas do CITMail estão criadas. Para enviar e receber mensagens com o domínio ${dominio}, publique os registros abaixo no provedor de DNS onde o domínio está hoje:`
const FRASE_CONFIGURADO = (dominio) => `Suas caixas do CITMail estão criadas, e os registros de e-mail do domínio ${dominio} já estão nos nossos servidores de DNS. Falta um passo: no registrador do domínio (onde ele foi comprado), troque os servidores de nomes (NS) por:`
const DKIM_COM_LINK = 'A chave DKIM ainda está sendo gerada. Quando ficar pronta, ela aparece na aba DNS do painel: publique-a também.'
const DKIM_SEM_LINK = 'A chave DKIM ainda está sendo gerada. Quando ficar pronta, fale com o suporte do CITMail para receber o valor e publique-a também.'
const PROPAGACAO = 'Depois da alteração, a propagação do DNS pode levar até 48 horas. Até lá, é normal que as mensagens ainda não cheguem: isso não é falha do serviço.'
const PAINEL_INSTRUCOES = 'Os registros e a verificação de cada um ficam na aba DNS do painel:'
const VERIFICADO = (dominio) => `Os registros de DNS do domínio ${dominio} estão corretos: o domínio está verificado no CITMail.`
const CAIXAS_PRONTAS = 'Suas caixas já podem enviar e receber mensagens com o seu domínio.'
const PAINEL_VERIFICADO = 'O status de cada registro fica na aba DNS do painel:'

export const dnsInstrucoes = {
  versao: 1,
  async carregar(cliente, refs, contexto = {}) {
    const pedidoId = refs?.pedidoId
    if (typeof pedidoId !== 'string' || !UUID.test(pedidoId)) return { semEnvio: 'SEM_PEDIDO' }
    const { rows } = await cliente.query(
      `SELECT p.estado, p.fatura_retida, p.contato_nome, p.contato_email,
              d.nome AS dominio, d.tipo, d.dns_estado, d.dkim_estado, d.dns_instrucoes,
              d.dns_verificado_em IS NOT NULL AS verificado
         FROM pedido p
         LEFT JOIN pedido_dominio d ON d.pedido_id = p.id AND d.papel = 'principal'
        WHERE p.id = $1`,
      [pedidoId]
    )
    const linha = rows[0]
    if (!linha) return { semEnvio: 'SEM_PEDIDO' }
    if (pedidoInativo(linha)) return { semEnvio: 'PEDIDO_INATIVO' }
    if (linha.tipo !== 'existente') return { semEnvio: 'SEM_DOMINIO' }
    if (linha.verificado) return { semEnvio: 'JA_VERIFICADO' }
    if (linha.dns_estado === 'divergente') return { semEnvio: 'DNS_DIVERGENTE' }
    if (!ESTADOS_COM_INSTRUCOES.has(linha.dns_estado)) return { semEnvio: 'DNS_SEM_DESFECHO' }

    const estado = linha.dns_estado
    const aguardando = estado === 'aguardando_dns_externo'
    const registros = aguardando ? registrosAListar(linha.dns_instrucoes, linha.dkim_estado === 'configurado') : []
    const ns = aguardando ? [] : nsAListar(linha.dns_instrucoes)
    if (aguardando && registros.length === 0) return { semEnvio: 'SEM_INSTRUCOES' }
    if (!aguardando && ns.length === 0) {
      // Terminal e sem outro aviso: a equipe confere a zona e reenvia (README).
      contexto.log?.warn({ pedidoId, motivo: 'SEM_INSTRUCOES' }, 'instruções de DNS sem NS')
      return { semEnvio: 'SEM_INSTRUCOES' }
    }
    // Como em `senha.js`: o destinatário antes da base de URL.
    if (!destinatarioValido(linha.contato_email)) return null

    const link = linkDoPainel(contexto.painelUrlBase)
    const dkimPendente = aguardando &&
      (linha.dkim_estado !== 'configurado' || !registros.some((r) => /_domainkey/i.test(r.nome)))
    contexto.log?.info(
      { pedidoId, estado, dkimPendente, registros: registros.length, ns: ns.length, comLink: link !== null },
      'instruções de DNS montadas'
    )
    return {
      destinatario: linha.contato_email,
      variaveis: { nome: linha.contato_nome, dominio: linha.dominio, link, estado, dkimPendente, registros, ns }
    }
  },
  assunto: () => ASSUNTO_DNS_INSTRUCOES,
  html: (variaveis) => {
    const v = limparVariaveis(variaveis)
    const aguardando = v.estado === 'aguardando_dns_externo'
    return html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá, ${v.nome}.</p>
${aguardando
    ? html`<p>${FRASE_AGUARDANDO(v.dominio)}</p>
<ul>
${v.registros.map((r) => html`<li>${r.tipo} · Nome: <code style="word-break:break-all">${r.nome}</code> · Valor: <code style="word-break:break-all">${r.valor}</code>${r.prioridade === null ? '' : html` · Prioridade: ${r.prioridade}`}</li>
`)}</ul>
${v.dkimPendente ? html`<p>${v.link ? DKIM_COM_LINK : DKIM_SEM_LINK}</p>
` : ''}`
    : html`<p>${FRASE_CONFIGURADO(v.dominio)}</p>
<ul>
${v.ns.map((ns) => html`<li><code>${ns}</code></li>
`)}</ul>
`}<p>${PROPAGACAO}</p>
${v.link ? html`<p>${PAINEL_INSTRUCOES} <a href="${v.link}">${v.link}</a></p>
` : ''}<p>Equipe CITMail</p>
</body>
</html>`
  },
  // Cada linha com valor é um `texto` próprio; as linhas são unidas com `\n` só aqui.
  texto: (variaveis) => {
    const v = limparVariaveis(variaveis)
    const linhas = [texto`Olá, ${v.nome}.`, '']
    if (v.estado === 'aguardando_dns_externo') {
      linhas.push(
        texto`${FRASE_AGUARDANDO(v.dominio)}`,
        ...v.registros.map((r) => texto`- ${r.tipo} | Nome: ${r.nome} | Valor: ${r.valor}${r.prioridade === null ? '' : texto` | Prioridade: ${r.prioridade}`}`)
      )
      if (v.dkimPendente) linhas.push(v.link ? DKIM_COM_LINK : DKIM_SEM_LINK)
    } else {
      linhas.push(texto`${FRASE_CONFIGURADO(v.dominio)}`, ...v.ns.map((ns) => texto`- ${ns}`))
    }
    linhas.push('', PROPAGACAO)
    if (v.link) linhas.push(texto`${PAINEL_INSTRUCOES} ${v.link}`)
    linhas.push('', 'Equipe CITMail', '')
    return linhas.join('\n')
  }
}

export const dominioVerificado = {
  versao: 1,
  async carregar(cliente, refs, contexto = {}) {
    const pedidoId = refs?.pedidoId
    const dominioItemId = refs?.dominioItemId
    if (typeof pedidoId !== 'string' || !UUID.test(pedidoId) ||
      typeof dominioItemId !== 'string' || !UUID.test(dominioItemId)) return { semEnvio: 'SEM_PEDIDO' }
    const { rows } = await cliente.query(
      `SELECT p.estado, p.fatura_retida, p.contato_nome, p.contato_email,
              d.id IS NOT NULL AS tem_dominio, d.pedido_id = p.id AS do_pedido, d.papel, d.tipo,
              d.nome AS dominio, d.dns_verificado_em IS NOT NULL AS verificado
         FROM pedido p
         LEFT JOIN pedido_dominio d ON d.id = $2
        WHERE p.id = $1`,
      [pedidoId, dominioItemId]
    )
    const linha = rows[0]
    if (!linha || !linha.tem_dominio) return { semEnvio: 'SEM_PEDIDO' }
    if (pedidoInativo(linha)) return { semEnvio: 'PEDIDO_INATIVO' }
    if (!linha.do_pedido || linha.papel !== 'principal' || linha.tipo !== 'existente') return { semEnvio: 'SEM_DOMINIO' }
    if (!linha.verificado) return { semEnvio: 'NAO_VERIFICADO' }
    if (!destinatarioValido(linha.contato_email)) return null

    const link = linkDoPainel(contexto.painelUrlBase)
    contexto.log?.info({ pedidoId, dominioItemId, comLink: link !== null }, 'domínio verificado montado')
    return {
      destinatario: linha.contato_email,
      variaveis: { nome: linha.contato_nome, dominio: linha.dominio, link }
    }
  },
  assunto: () => ASSUNTO_DOMINIO_VERIFICADO,
  html: (variaveis) => {
    const v = limparVariaveis(variaveis)
    return html`<!doctype html>
<html lang="pt-BR">
<body>
<p>Olá, ${v.nome}.</p>
<p>${VERIFICADO(v.dominio)}</p>
<p>${CAIXAS_PRONTAS}</p>
${v.link ? html`<p>${PAINEL_VERIFICADO} <a href="${v.link}">${v.link}</a></p>
` : ''}<p>Equipe CITMail</p>
</body>
</html>`
  },
  texto: (variaveis) => {
    const v = limparVariaveis(variaveis)
    const linhas = [texto`Olá, ${v.nome}.`, '', texto`${VERIFICADO(v.dominio)}`, CAIXAS_PRONTAS]
    if (v.link) linhas.push(texto`${PAINEL_VERIFICADO} ${v.link}`)
    linhas.push('', 'Equipe CITMail', '')
    return linhas.join('\n')
  }
}
