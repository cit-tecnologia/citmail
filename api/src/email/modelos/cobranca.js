import { ErroAsaas } from '../../asaas/cliente.js'
import { STATUS_PAGO, STATUS_REMOVIDO } from '../../inadimplencia/vocabulario.js'

// Helpers de cobrança compartilhados pelos modelos `conta_suspensa` (CIT-80) e `fatura_nova` (CIT-102).
const DATA = /^(\d{4})-(\d{2})-(\d{2})$/
const BRL = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })

// Espaço comum no lugar do não separável do `Intl` ("R$ 59,90"), como em `compra-confirmada.js`.
export const formatarReais = (valor) => BRL.format(valor).replace(/\u00a0/g, ' ')

// `AAAA-MM-DD` → `DD/MM/AAAA` pelo texto, sem `Date` (sem deslocamento de fuso).
export function formatarData(valor) {
  const partes = typeof valor === 'string' ? DATA.exec(valor) : null
  return partes ? `${partes[3]}/${partes[2]}/${partes[1]}` : null
}

// GET da cobrança no envio: `{ semEnvio }` (paga, removida ou 404), `{ pagamento }` (qualquer outro status,
// que o modelo avalia) ou `{ falhou: true }` (sem cliente Asaas, ou `ErroAsaas` na última tentativa).
// `ErroAsaas` que não seja 404 relança fora da última tentativa (e também nela, com `relancarNaUltima`: a linha
// fica `pendente` para o alerta `email_parado`, em vez de `nao_enviado` sem sinal); erro de outro tipo (bug,
// parsing) relança sempre.
export async function lerCobranca(cobrancaAsaasId, contexto, { relancarNaUltima = false } = {}) {
  if (!contexto.asaas) return { falhou: true }
  let pagamento
  try {
    pagamento = await contexto.asaas.buscarPagamento(cobrancaAsaasId)
  } catch (err) {
    if (!(err instanceof ErroAsaas)) throw err
    if (err.status === 404) return { semEnvio: 'COBRANCA_REMOVIDA' }
    if (!contexto.ultimaTentativa || relancarNaUltima) throw err
    return { falhou: true }
  }
  if (STATUS_PAGO.includes(pagamento.status)) return { semEnvio: 'COBRANCA_PAGA' }
  if (pagamento.status === STATUS_REMOVIDO) return { semEnvio: 'COBRANCA_REMOVIDA' }
  return { pagamento }
}

// Com cancelamento solicitado, a fatura que vence em ou depois de `encerra_em` (ou sem `encerra_em`) será removida
// pela efetivação: não se avisa.
export const vencePosEncerramento = (estado, encerraEm, vencimento) =>
  estado === 'cancelamento_solicitado' && (!encerraEm || vencimento >= encerraEm)
