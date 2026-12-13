// Critério de "correto" da verificação de DNS (CIT-74): funções puras sobre as instruções da 333
// (`dns_instrucoes`) e as respostas do DNS público, mais `consultarDns`, que faz as consultas na porta do
// resolvedor em paralelo. "Verificado" exige MX, SPF, DKIM e, quando as instruções trazem `ns`, a delegação
// NS; DMARC e o TXT de posse são informativos (D3). Os registros devolvidos levam o valor das instruções,
// nunca o lido do DNS.
import { SELETOR_DKIM } from '../skymail/vocabulario.js'
import { ErroResolucao, classificarErroResolucao } from './resolvedor.js'

export const RESULTADOS_VERIFICACAO = Object.freeze(['pendente', 'verificado', 'regressao', 'indeterminado'])
export const STATUS_REGISTRO = Object.freeze(['ok', 'ausente', 'incorreto', 'indeterminado', 'nao_verificado', 'informativo'])

const SUFIXO_SKYMAIL = '.emailemnuvem.com.br'
const INCLUDE_SPF_SKYMAIL = 'include:spf.emailemnuvem.com.br'
const semPonto = (texto) => String(texto).trim().toLowerCase().replace(/\.+$/, '')
// TXT sem aspas, com os pedaços juntados e os espaços normalizados.
const textoTxt = (valor) => [valor].flat().join('').trim().replace(/^"(.*)"$/s, '$1').replace(/\s+/g, ' ').trim()
const hostMx = (valor) => semPonto(typeof valor === 'string' ? valor.trim().split(/\s+/).at(-1) : valor?.exchange ?? '')
const ehSpf = (texto) => /^v=spf1(\s|$)/i.test(texto)
const temIncludeSkymail = (texto) => texto.toLowerCase().split(/\s+/).includes(INCLUDE_SPF_SKYMAIL)

const nomeDkim = (dominio) => `${SELETOR_DKIM}._domainkey.${dominio}`
const nomeDmarc = (dominio) => `_dmarc.${dominio}`

/** Chave de junção do registro com o status gravado: `tipo + nome + valor` (valor das instruções). */
export function chaveRegistro({ tipo, nome, valor }) {
  return JSON.stringify([tipo, semPonto(nome), String(valor)])
}

/**
 * Papel de um registro das instruções: `mx`, `spf`, `dkim` (obrigatórios), `dmarc`, `posse` (informativos com
 * status) ou `alheio` (de outro provedor: `informativo`, não conta).
 */
export function papelDoRegistro(registro, dominio) {
  const nome = semPonto(registro.nome)
  const d = semPonto(dominio)
  if (registro.tipo === 'MX') return nome === d && hostMx(registro.valor).endsWith(SUFIXO_SKYMAIL) ? 'mx' : 'alheio'
  if (registro.tipo !== 'TXT') return 'alheio'
  const texto = textoTxt(registro.valor)
  if (nome === d && ehSpf(texto)) return temIncludeSkymail(texto) ? 'spf' : 'alheio'
  if (nome === d && /^sky-domain-verification=/i.test(texto)) return 'posse'
  if (nome === nomeDkim(d)) return 'dkim'
  if (nome === nomeDmarc(d) && /^v=DMARC1/i.test(texto)) return 'dmarc'
  return 'alheio'
}

/** Registro DKIM das instruções (o primeiro de `skymail._domainkey`), ou null. */
export function registroDkim(instrucoes, dominio) {
  return (instrucoes?.registros ?? []).find((r) => papelDoRegistro(r, dominio) === 'dkim') ?? null
}

const nsEsperados = (instrucoes) => Array.isArray(instrucoes?.ns) && instrucoes.ns.length > 0 ? instrucoes.ns : null

function codigoDoErro(erro) {
  if (erro instanceof ErroResolucao) return erro.code
  if (erro?.code === 'ausente' || erro?.code === 'indeterminado') return erro.code
  return classificarErroResolucao(erro)
}

/**
 * Consultas da verificação na porta do resolvedor, todas em `Promise.all`: MX e TXT da raiz, TXT do DKIM (só
 * com `dkimConhecido`), TXT do DMARC e NS da raiz (só com `ns` nas instruções). Cada resposta é
 * `{ valores }` ou `{ erro: 'ausente' | 'indeterminado' }`; ausente da resposta = não consultado.
 * @param {{ mx: Function, txt: Function, ns: Function }} resolvedor de `criarResolvedorDns` (ou falso)
 */
export async function consultarDns(resolvedor, dominio, instrucoes, { dkimConhecido }) {
  const embrulhar = (promessa) => Promise.resolve().then(() => promessa()).then(
    (valores) => ({ valores: Array.isArray(valores) ? valores : [] }),
    (erro) => ({ erro: codigoDoErro(erro) })
  )
  const consultas = {
    mx: () => resolvedor.mx(dominio),
    txt: () => resolvedor.txt(dominio),
    dmarc: () => resolvedor.txt(nomeDmarc(dominio)),
    ...(dkimConhecido ? { dkim: () => resolvedor.txt(nomeDkim(dominio)) } : {}),
    ...(nsEsperados(instrucoes) ? { ns: () => resolvedor.ns(dominio) } : {})
  }
  const chaves = Object.keys(consultas)
  const respostas = await Promise.all(chaves.map((chave) => embrulhar(consultas[chave])))
  return Object.fromEntries(chaves.map((chave, i) => [chave, respostas[i]]))
}

// Status de um tipo a partir da resposta: erro vira o código; sem valores, `ausente`; senão a regra.
function porResposta(resposta, regra) {
  if (!resposta) return 'nao_verificado'
  if (resposta.erro) return resposta.erro
  if (resposta.valores.length === 0) return 'ausente'
  return regra(resposta.valores)
}

/**
 * Status por tipo: `{ mx, spf, dkim, dmarc, ns? }`. MX: algum host em `.emailemnuvem.com.br`; SPF: exatamente
 * um `v=spf1` na raiz, com o include da Skymail; DKIM: valor idêntico ao das instruções (sem registro conhecido,
 * `nao_verificado`); DMARC: algum `v=DMARC1`; NS: o mesmo conjunto das instruções (só com `ns`).
 */
export function statusPorTipo({ dominio, instrucoes, dkimEstado, respostas }) {
  const dkim = dkimEstado === 'configurado' ? registroDkim(instrucoes, dominio) : null
  const status = {
    mx: porResposta(respostas.mx, (valores) => valores.some((v) => hostMx(v).endsWith(SUFIXO_SKYMAIL)) ? 'ok' : 'incorreto'),
    spf: porResposta(respostas.txt, (valores) => {
      const spf = valores.map(textoTxt).filter(ehSpf)
      if (spf.length === 0) return 'ausente'
      return spf.length === 1 && temIncludeSkymail(spf[0]) ? 'ok' : 'incorreto'
    }),
    dkim: dkim ? porResposta(respostas.dkim, (valores) => valores.some((v) => textoTxt(v) === textoTxt(dkim.valor)) ? 'ok' : 'incorreto') : 'nao_verificado',
    dmarc: porResposta(respostas.dmarc, (valores) => valores.some((v) => /^v=DMARC1/i.test(textoTxt(v))) ? 'ok' : 'incorreto')
  }
  const ns = nsEsperados(instrucoes)
  if (ns) {
    status.ns = porResposta(respostas.ns, (valores) => {
      const lidos = new Set(valores.map(semPonto))
      const esperados = new Set(ns.map(semPonto))
      return lidos.size === esperados.size && [...esperados].every((n) => lidos.has(n)) ? 'ok' : 'incorreto'
    })
  }
  return status
}

/** Resultado pelos obrigatórios (MX, SPF, DKIM e NS quando houver): `verificado`, `indeterminado` ou `pendente`. */
export function resultadoDosTipos(status) {
  const obrigatorios = [status.mx, status.spf, status.dkim, ...(status.ns ? [status.ns] : [])]
  if (obrigatorios.every((s) => s === 'ok')) return 'verificado'
  if (obrigatorios.some((s) => s === 'ausente' || s === 'incorreto')) return 'pendente'
  return obrigatorios.some((s) => s === 'indeterminado') ? 'indeterminado' : 'pendente'
}

/**
 * Status de cada registro das instruções (na ordem delas), com o valor das instruções:
 * `[{ tipo, nome, valor, status, obrigatorio }]`. MX da Skymail: `ok` se o host está entre os publicados;
 * SPF/DKIM/DMARC pela regra do tipo; posse pela presença exata na raiz; alheio, `informativo`.
 */
export function statusDosRegistros({ dominio, instrucoes, status, respostas }) {
  const publicadosMx = new Set((respostas.mx?.valores ?? []).map(hostMx))
  const txtRaiz = (respostas.txt?.valores ?? []).map(textoTxt)
  return (instrucoes?.registros ?? []).map((registro) => {
    const papel = papelDoRegistro(registro, dominio)
    const base = { tipo: registro.tipo, nome: registro.nome, valor: registro.valor }
    switch (papel) {
      case 'mx': {
        const s = respostas.mx?.erro ?? (publicadosMx.size === 0 ? 'ausente' : publicadosMx.has(hostMx(registro.valor)) ? 'ok' : 'incorreto')
        return { ...base, status: s, obrigatorio: true }
      }
      case 'spf':
        return { ...base, status: status.spf, obrigatorio: true }
      case 'dkim':
        return { ...base, status: status.dkim, obrigatorio: true }
      case 'dmarc':
        return { ...base, status: status.dmarc, obrigatorio: false }
      case 'posse':
        return {
          ...base,
          status: respostas.txt?.erro ?? (txtRaiz.includes(textoTxt(registro.valor)) ? 'ok' : 'ausente'),
          obrigatorio: false
        }
      default:
        return { ...base, status: 'informativo', obrigatorio: false }
    }
  })
}

/**
 * Avaliação completa de uma execução (sem a regressão, que depende de `dns_verificado_em`). Com `ns` nas
 * instruções, os registros terminam com o item da delegação (CIT-345), lido pelo `nsStatus` do painel:
 * `{ tipo: 'NS', nome: dominio, valor: <ns ordenados, separados por espaço>, status, obrigatorio: true }`.
 * @returns {{ resultado: 'verificado' | 'pendente' | 'indeterminado', status: object,
 *   registros: Array<{ tipo, nome, valor, status, obrigatorio }> }}
 */
export function avaliarVerificacao({ dominio, instrucoes, dkimEstado, respostas }) {
  const status = statusPorTipo({ dominio, instrucoes, dkimEstado, respostas })
  const ns = nsEsperados(instrucoes)
  return {
    resultado: resultadoDosTipos(status),
    status,
    registros: [
      ...statusDosRegistros({ dominio, instrucoes, status, respostas }),
      ...(ns ? [{ tipo: 'NS', nome: dominio, valor: [...ns].sort().join(' '), status: status.ns, obrigatorio: true }] : [])
    ]
  }
}
