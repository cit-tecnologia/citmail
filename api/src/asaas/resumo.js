// O que do webhook do Asaas pode ir para o log (ADR 0013, item 8; CIT-55): só
// estes quatro campos. Nunca logar `request.body`, o `payment`/`customer`
// inteiro nem o header `asaas-access-token`.

const STATUS = /^[A-Z_]{1,64}$/

function codigo(valor) {
  return typeof valor === 'string' && STATUS.test(valor) ? valor : undefined
}

function texto(valor) {
  return typeof valor === 'string' ? valor : undefined
}

export function resumoEventoAsaas(evento) {
  const pagamento = evento?.payment
  return {
    event: texto(evento?.event),
    paymentId: texto(pagamento?.id),
    paymentStatus: codigo(pagamento?.status),
    billingType: codigo(pagamento?.billingType)
  }
}
