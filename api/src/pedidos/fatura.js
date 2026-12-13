// URL de fatura do Asaas exposta ao comprador (ADR 0016) e ao titular no resumo do painel
// (CIT-73): a mesma regra nos dois.

// Mesma regra de `urlFaturaSegura` do checkout: `https:`, host exato do Asaas, sem porta
// nem credenciais. null se a URL não passa.
export const HOSTS_FATURA = ['www.asaas.com', 'sandbox.asaas.com']
export function urlFaturaSegura(url) {
  if (typeof url !== 'string') return null
  let u
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || !HOSTS_FATURA.includes(u.hostname) || u.port !== '' || u.username !== '' ||
      u.password !== '') return null
  return u.href
}

// Host da fatura por ambiente da API do Asaas (CIT-80): produção só `www.asaas.com`, sandbox só
// `sandbox.asaas.com`.
const HOST_FATURA_POR_BASE = { 'api.asaas.com': 'www.asaas.com', 'api-sandbox.asaas.com': 'sandbox.asaas.com' }

/**
 * URL de fatura para o e-mail de suspensão (CIT-80) e o aviso do painel (#355): a regra de
 * `urlFaturaSegura` e host exato do ambiente de `asaasBaseUrl`. Base desconhecida, inválida ou
 * ausente → null (falha fechada). Devolve o `href` normalizado, nunca a entrada crua.
 */
export function urlFaturaDoAmbiente(url, asaasBaseUrl) {
  let base
  try {
    base = new URL(asaasBaseUrl)
  } catch {
    return null
  }
  if (base.protocol !== 'https:' || !Object.hasOwn(HOST_FATURA_POR_BASE, base.hostname)) return null
  const segura = urlFaturaSegura(url)
  if (segura === null) return null
  const u = new URL(segura)
  return u.hostname === HOST_FATURA_POR_BASE[base.hostname] ? u.href : null
}
