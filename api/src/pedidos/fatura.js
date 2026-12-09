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
