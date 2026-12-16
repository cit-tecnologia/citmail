// Consulta de disponibilidade de domínio `.com.br` no RDAP do Registro.br (ADR 0009; CIT-90).
// Só recebe nome já validado (`<rótulo>.com.br`, regras de `pedidos/dominio.js`). Nunca lança:
// 200 → `ocupado`; 404 → `disponivel`; qualquer outra coisa → `indisponivel` com o `codigo`
// (`status`, `redirect`, `rede`, `timeout` ou `tamanho`). Sem cookie nem credencial; redirect
// não é seguido; o prazo (`timeoutMs`) cobre cabeçalho e corpo; corpo acima de `limiteBytes`
// aborta. `baseUrl` só muda nos testes (sem variável de ambiente).

const USER_AGENT = 'CITMail'

/**
 * @param {{ baseUrl?: string, timeoutMs?: number, limiteBytes?: number, fetch?: typeof fetch }} [opcoes]
 */
export function criarConsultaRdap({
  baseUrl = 'https://rdap.registro.br', timeoutMs = 5000, limiteBytes = 65536, fetch = globalThis.fetch
} = {}) {
  const base = String(baseUrl).replace(/\/+$/, '')

  // Lê o corpo por stream, até `limiteBytes`; passou → cancela e devolve false.
  async function lerAteOLimite(corpo) {
    if (!corpo) return true
    const leitor = corpo.getReader()
    let total = 0
    for (;;) {
      const { done, value } = await leitor.read()
      if (done) return true
      total += value.byteLength
      if (total > limiteBytes) {
        leitor.cancel().catch(() => {})
        return false
      }
    }
  }

  return {
    async consultar(nomeCompleto) {
      const sinal = AbortSignal.timeout(timeoutMs)
      const indisponivel = (codigo) => ({ situacao: 'indisponivel', codigo })
      let resposta
      try {
        resposta = await fetch(`${base}/domain/${encodeURIComponent(nomeCompleto)}`, {
          method: 'GET',
          headers: { accept: 'application/rdap+json', 'user-agent': USER_AGENT },
          credentials: 'omit',
          redirect: 'manual',
          signal: sinal
        })
      } catch {
        return indisponivel(sinal.aborted ? 'timeout' : 'rede')
      }
      const { status } = resposta
      if (status === 200) {
        try {
          return (await lerAteOLimite(resposta.body)) ? { situacao: 'ocupado' } : indisponivel('tamanho')
        } catch {
          return indisponivel(sinal.aborted ? 'timeout' : 'rede')
        }
      }
      // O corpo de qualquer outra resposta nunca é lido.
      resposta.body?.cancel().catch(() => {})
      if (status === 404) return { situacao: 'disponivel' }
      if (resposta.type === 'opaqueredirect' || (status >= 300 && status <= 399)) return indisponivel('redirect')
      return indisponivel('status')
    }
  }
}
