// Consumidores da inadimplência (CIT-79), dentro da transação do `processarEvento` e sem HTTP:
//   - `inadimplencia_vencida` (`cobranca_vencida`): grava a pendência da cobrança, só se a conta do titular
//     existe e o pedido da assinatura está `ativo` (fatura retida, 1ª fatura de pedido novo ou pedido
//     expirado → só log com o motivo);
//   - `inadimplencia_paga` (`cobranca_paga`): quita a pendência por CAS e, se a assinatura é `contas` e a conta
//     está `suspensa` ou tem marca das caixas, enfileira `ajustar_inadimplencia` (o job é reconciliador). Falha
//     do `add` lança: a marca do consumidor volta e a fila repete.
// Registrados só com `CITMAIL_INADIMPLENCIA_HABILITADO` e `filas` (`consumidoresDoAmbiente`).
import { UnrecoverableError } from 'bullmq'
import { comPrazo } from '../fila/prazo.js'
import {
  inserirPendencia, lerAssinaturaDoCliente, lerCaixaAlvo, lerContaDoCliente, quitarPorCobranca
} from './repositorio.js'
import { JOB_INADIMPLENCIA } from './vocabulario.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COBRANCA = /^[A-Za-z0-9_]{1,64}$/
const DATA = /^\d{4}-\d{2}-\d{2}$/

function dataValida(texto) {
  if (typeof texto !== 'string' || !DATA.test(texto)) return false
  const instante = Date.parse(`${texto}T00:00:00Z`)
  return Number.isFinite(instante) && new Date(instante).toISOString().slice(0, 10) === texto
}

function validarPayload(payload, { comVencimento }) {
  const { clienteId, assinaturaId, cobrancaAsaasId, vencimento } = payload ?? {}
  if (typeof clienteId !== 'string' || !UUID.test(clienteId)) throw new UnrecoverableError('clienteId inválido')
  if (typeof assinaturaId !== 'string' || !UUID.test(assinaturaId)) throw new UnrecoverableError('assinaturaId inválido')
  if (typeof cobrancaAsaasId !== 'string' || !COBRANCA.test(cobrancaAsaasId)) {
    throw new UnrecoverableError('cobrancaAsaasId inválido')
  }
  if (comVencimento && !dataValida(vencimento)) throw new UnrecoverableError('vencimento inválido')
  return { clienteId, assinaturaId, cobrancaAsaasId, vencimento }
}

/**
 * Registro `{ inadimplencia_vencida, inadimplencia_paga }` no formato de `consumidoresPadrao`.
 * @param {{ filas: { jobs: { add: Function } }, relogio?: () => number }} deps `filas`: as do publicador (falha
 *   rápida); `relogio` (ms, padrão `Date.now`): o instante da quitação.
 */
export function criarConsumidoresInadimplencia({ filas, relogio = Date.now }) {
  async function vencida({ cliente, evento, log }) {
    const { clienteId, assinaturaId, cobrancaAsaasId, vencimento } = validarPayload(evento.payload, { comVencimento: true })
    const assinatura = await lerAssinaturaDoCliente(cliente, assinaturaId, clienteId)
    if (!assinatura) throw new UnrecoverableError('assinatura de outro cliente ou inexistente')
    const conta = await lerContaDoCliente(cliente, clienteId)
    if (!conta) {
      log.info({ eventoId: evento.id, assinaturaId, motivo: 'sem_conta' }, 'inadimplencia: pendência não gravada')
      return
    }
    if (assinatura.pedido_estado !== 'ativo') {
      log.info({ eventoId: evento.id, assinaturaId, motivo: 'pedido_inativo' }, 'inadimplencia: pendência não gravada')
      return
    }
    const inserida = await inserirPendencia(cliente, {
      cobrancaAsaasId, assinaturaId, contaId: conta.id, tipo: assinatura.tipo, vencimento
    })
    log.info({ eventoId: evento.id, contaId: conta.id, tipo: assinatura.tipo, inserida }, 'inadimplencia: pendência gravada')
  }

  async function paga({ cliente, evento, log }) {
    const { clienteId, assinaturaId, cobrancaAsaasId } = validarPayload(evento.payload, { comVencimento: false })
    const quitada = await quitarPorCobranca(cliente, cobrancaAsaasId, assinaturaId, new Date(relogio()).toISOString())
    const assinatura = await lerAssinaturaDoCliente(cliente, assinaturaId, clienteId)
    if (!assinatura) throw new UnrecoverableError('assinatura de outro cliente ou inexistente')
    if (assinatura.tipo !== 'contas') {
      log.info({ eventoId: evento.id, quitada, tipo: assinatura.tipo }, 'inadimplencia: pagamento registrado')
      return
    }
    const conta = await lerContaDoCliente(cliente, clienteId)
    if (!conta || (conta.estado !== 'suspensa' && (await lerCaixaAlvo(cliente, conta.id)) === null)) {
      log.info({ eventoId: evento.id, quitada }, 'inadimplencia: pagamento registrado')
      return
    }
    await comPrazo(filas.jobs.add(JOB_INADIMPLENCIA, { contaId: conta.id }, {
      jobId: `inadimplencia-${conta.id}-pago-${cobrancaAsaasId}`, removeOnComplete: true, removeOnFail: true
    }))
    log.info({ eventoId: evento.id, contaId: conta.id, quitada }, 'inadimplencia: reativação enfileirada')
  }

  return Object.freeze({
    inadimplencia_vencida: { eventos: ['cobranca_vencida'], tratar: vencida },
    inadimplencia_paga: { eventos: ['cobranca_paga'], tratar: paga }
  })
}
