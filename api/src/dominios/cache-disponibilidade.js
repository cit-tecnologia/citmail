// Cache curto da disponibilidade de domínio (ADR 0009; CIT-90): chave
// `<prefixo>:dominio:disponibilidade:<rótulo>.com.br` com `EX ttlSegundos`, só para `ocupado`
// e `disponivel` (`indisponivel` nunca entra). O nome fica em claro (não é dado pessoal). Falha
// do Redis não derruba a consulta: na leitura vira cache vazio e na gravação é ignorada, com
// log `warn` só do código (nunca o domínio).

const SITUACOES = new Set(['ocupado', 'disponivel'])

export function criarCacheDisponibilidade({ redis, prefixo, ttlSegundos = 300, log }) {
  const chave = (dominio) => `${prefixo}:dominio:disponibilidade:${dominio}`
  const avisar = (erro, msg) => log?.warn({ codigo: erro.code ?? erro.name }, msg)

  return {
    // `ocupado`, `disponivel` ou null (ausente, valor estranho ou Redis com falha).
    async ler(dominio) {
      try {
        const valor = await redis.get(chave(dominio))
        return SITUACOES.has(valor) ? valor : null
      } catch (erro) {
        avisar(erro, 'falha ao ler o cache de disponibilidade')
        return null
      }
    },

    async gravar(dominio, situacao) {
      if (!SITUACOES.has(situacao)) return
      try {
        await redis.set(chave(dominio), situacao, 'EX', ttlSegundos)
      } catch (erro) {
        avisar(erro, 'falha ao gravar o cache de disponibilidade')
      }
    }
  }
}
