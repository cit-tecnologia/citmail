// Instruções de DNS do domínio principal (CIT-333), gravadas em `pedido_dominio.dns_instrucoes`: funções
// puras, sem HTTP nem banco. Formato: `{ ns?: [..], registros: [{ tipo, nome, valor, prioridade? }],
// origem: 'zona' | 'esperado' }`; `ns` só com `origem = 'zona'` (sem zona na Skymail, trocar os NS
// derrubaria site e e-mail do cliente). Nunca leva a chave privada do DKIM: só o registro público.
import { SELETOR_DKIM } from '../skymail/vocabulario.js'

// Registros esperados do `default-entries` (spike #48), usados quando a zona não está na Skymail.
export const MX_ESPERADO = 'mx-ha.emailemnuvem.com.br'
export const SPF_ESPERADO = 'v=spf1 include:spf.emailemnuvem.com.br -all'
export const DMARC_ESPERADO = 'v=DMARC1; p=none;'
const SUFIXO_SKYMAIL = '.emailemnuvem.com.br'
const INCLUDE_SPF_SKYMAIL = 'include:spf.emailemnuvem.com.br'

const semPonto = (texto) => String(texto).trim().toLowerCase().replace(/\.+$/, '')

function naRaiz(entrada, dominio) {
  return entrada.nome === '' || entrada.nome === '@' || entrada.nome === dominio
}

// Valor do TXT sem as aspas que alguns painéis devolvem.
const valorTxt = (valor) => String(valor).trim().replace(/^"(.*)"$/s, '$1')

function registro(tipo, nome, valor, prioridade) {
  return prioridade === null || prioridade === undefined ? { tipo, nome, valor } : { tipo, nome, valor, prioridade }
}

const mxDaRaiz = (entradas, dominio) => entradas.filter((e) => e.tipo === 'MX' && naRaiz(e, dominio))
const spfDaRaiz = (entradas, dominio) =>
  entradas.filter((e) => e.tipo === 'TXT' && naRaiz(e, dominio) && /^v=spf1(\s|$)/i.test(valorTxt(e.valor)))

/**
 * Entradas da Skymail presentes na zona: há MX na raiz e todos terminam em `.emailemnuvem.com.br`, e há
 * TXT `v=spf1` na raiz com `include:spf.emailemnuvem.com.br`.
 * @param {Array<{ tipo: string, nome: string, valor: string }>} entradas as de `consultarEntradasDns`
 */
export function entradasDaSkymailPresentes(entradas, dominio) {
  const mx = mxDaRaiz(entradas, dominio)
  const servidorMx = (valor) => semPonto(String(valor).trim().split(/\s+/).at(-1))
  return mx.length > 0 && mx.every((e) => servidorMx(e.valor).endsWith(SUFIXO_SKYMAIL)) &&
    spfDaRaiz(entradas, dominio).some((e) => valorTxt(e.valor).toLowerCase().split(/\s+/).includes(INCLUDE_SPF_SKYMAIL))
}

// TXT de posse e DKIM reais (os dois caminhos), sem repetir o que já veio da zona.
function extras(registros, dominio, { txtPosse, dkimRegistro }) {
  const novos = []
  const tem = (nome, valor) => registros.some((r) => r.tipo === 'TXT' && r.nome === nome && valorTxt(r.valor) === valor)
  if (txtPosse && !tem(dominio, txtPosse)) novos.push(registro('TXT', dominio, txtPosse))
  const nomeDkim = `${SELETOR_DKIM}._domainkey.${dominio}`
  if (dkimRegistro && !tem(nomeDkim, dkimRegistro)) novos.push(registro('TXT', nomeDkim, dkimRegistro))
  return novos
}

/**
 * Com zona: os registros lidos (MX e TXT `v=spf1` da raiz, DMARC, DKIM do seletor, TXT de posse) mais o
 * TXT de posse e o DKIM reais, e os NS da raiz lidos. Outros registros (A, CNAME, SRV) ficam fora.
 */
export function instrucoesDaZona(entradas, dominio, { txtPosse, dkimRegistro } = {}) {
  // Nome relativo (`_dmarc`, `skymail._domainkey`) ou FQDN, como na raiz; gravado sempre como FQDN.
  const fqdn = (nome) => nome === '' || nome === '@' || nome === dominio ? dominio : nome.endsWith(`.${dominio}`) ? nome : `${nome}.${dominio}`
  const dmarc = `_dmarc.${dominio}`
  const dkim = `${SELETOR_DKIM}._domainkey.${dominio}`
  const registros = entradas
    .filter((e) => (e.tipo === 'MX' && naRaiz(e, dominio)) ||
      (e.tipo === 'TXT' && (naRaiz(e, dominio) ? /^(v=spf1|sky-domain-verification=)/i.test(valorTxt(e.valor)) : fqdn(e.nome) === dmarc || fqdn(e.nome) === dkim)))
    .map((e) => registro(e.tipo, fqdn(e.nome), e.tipo === 'TXT' ? valorTxt(e.valor) : e.valor, e.prioridade))
  const ns = entradas.filter((e) => e.tipo === 'NS' && naRaiz(e, dominio)).map((e) => semPonto(e.valor))
  return { ns, registros: [...registros, ...extras(registros, dominio, { txtPosse, dkimRegistro })], origem: 'zona' }
}

/** Sem zona na Skymail: os registros esperados mais o TXT de posse e o DKIM reais, sem `ns`. */
export function instrucoesEsperadas(dominio, { txtPosse, dkimRegistro } = {}) {
  const registros = [
    registro('MX', dominio, MX_ESPERADO, 10),
    registro('TXT', dominio, SPF_ESPERADO),
    registro('TXT', `_dmarc.${dominio}`, DMARC_ESPERADO)
  ]
  return { registros: [...registros, ...extras(registros, dominio, { txtPosse, dkimRegistro })], origem: 'esperado' }
}

/** DKIM relido como configurado (CIT-74): as instruções com o registro DKIM, sem duplicar o que já existe. */
export function acrescentarDkim(instrucoes, dominio, dkimRegistro) {
  const registros = instrucoes?.registros ?? []
  return { ...instrucoes, registros: [...registros, ...extras(registros, dominio, { dkimRegistro })] }
}
