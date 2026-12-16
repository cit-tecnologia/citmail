// Porta do DNS público da verificação (CIT-74, D1): `node:dns` `promises.Resolver` com servidores fixos,
// timeout e tentativas fixos, e prazo próprio por consulta (`resolver.cancel()`). Nos testes, o resolvedor é
// falso (injetado) e `test/sem-rede.js` bloqueia o DNS real. Erro só com o código classificado: nem o nome
// consultado nem a resposta vão à mensagem.
import dns from 'node:dns'

export const SERVIDORES_DNS = Object.freeze(['1.1.1.1', '8.8.8.8'])
export const TIMEOUT_DNS_MS = 5000
export const TENTATIVAS_DNS = 2

const orcamento = (servidores, tentativas, timeoutMs) => servidores.length * tentativas * timeoutMs
/** Prazo de uma consulta (e do conjunto, que roda em `Promise.all`): servidores × tentativas × timeout (20 000). */
export const orcamentoResolvedorMs = orcamento(SERVIDORES_DNS, TENTATIVAS_DNS, TIMEOUT_DNS_MS)

const AUSENTE = new Set(['ENOTFOUND', 'ENODATA'])

/** Erro da porta: `code` `ausente` (nome ou tipo inexistente) ou `indeterminado` (qualquer outro). */
export class ErroResolucao extends Error {
  constructor(code, causa) {
    super(`dns: ${code}`)
    this.name = 'ErroResolucao'
    this.code = code
    this.causa = causa
  }
}

/** `ENOTFOUND`/`ENODATA` → `ausente`; `ETIMEOUT`, `ESERVFAIL`, `ECONNREFUSED`, `ECANCELLED` e outros → `indeterminado`. */
export function classificarErroResolucao(erro) {
  return AUSENTE.has(erro?.code) ? 'ausente' : 'indeterminado'
}

/**
 * @param {{ servidores?: string[], timeoutMs?: number, tentativas?: number, Resolver?: Function,
 *   agendar?: Function, cancelarAgendado?: Function }} [opcoes] `Resolver`: construtor (espião nos testes);
 *   `agendar`/`cancelarAgendado`: relógio do prazo próprio (`setTimeout`/`clearTimeout`).
 * @returns {{ mx: (nome: string) => Promise<Array<{ exchange: string, priority: number }>>,
 *   txt: (nome: string) => Promise<string[]>, ns: (nome: string) => Promise<string[]>, orcamentoMs: number }}
 *   `txt` devolve um texto por registro, com os pedaços juntados.
 */
export function criarResolvedorDns({
  servidores = SERVIDORES_DNS, timeoutMs = TIMEOUT_DNS_MS, tentativas = TENTATIVAS_DNS,
  Resolver = dns.promises.Resolver, agendar = setTimeout, cancelarAgendado = clearTimeout
} = {}) {
  const orcamentoMs = orcamento(servidores, tentativas, timeoutMs)

  // Um `Resolver` por consulta: o `cancel()` do prazo só derruba a própria consulta.
  async function consultar(metodo, nome) {
    const resolver = new Resolver({ timeout: timeoutMs, tries: tentativas })
    resolver.setServers([...servidores])
    let timer
    const prazo = new Promise((resolve, reject) => {
      timer = agendar(() => {
        resolver.cancel()
        const erro = new Error('prazo da consulta')
        erro.code = 'ECANCELLED'
        reject(erro)
      }, orcamentoMs)
    })
    try {
      return await Promise.race([resolver[metodo](nome), prazo])
    } catch (erro) {
      throw new ErroResolucao(classificarErroResolucao(erro), erro?.code)
    } finally {
      cancelarAgendado(timer)
    }
  }

  return Object.freeze({
    orcamentoMs,
    mx: (nome) => consultar('resolveMx', nome),
    txt: async (nome) => (await consultar('resolveTxt', nome)).map((pedacos) => [pedacos].flat().join('')),
    ns: (nome) => consultar('resolveNs', nome)
  })
}
