// Consumidor `alerta_estorno` (CIT-481; ADR 0015): para cada `estorno_sinalizado`, gravado pelo webhook na transação do
// resultado do bruto, enfileira o alerta `webhook` à equipe. Fila fora → lança: a marca em `evento_processado` não fica e
// o job tenta de novo. O `jobId` leva o código: um bruto pode pedir mais de um alerta. Só ids e código, nunca dado pessoal.
import { UnrecoverableError } from 'bullmq'
import { comPrazo } from '../fila/prazo.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CODIGO = /^[a-z][a-z0-9_]{0,47}$/

/** `filas`: as do publicador (`alertas`), com falha rápida. */
export function criarAlertaEstorno({ filas }) {
  return {
    eventos: ['estorno_sinalizado'],
    async tratar({ evento, log }) {
      const { pedidoId, brutoId, codigo } = evento.payload ?? {}
      if (evento.agregado_tipo !== 'pedido') throw new UnrecoverableError('agregado do evento não é pedido')
      if (typeof pedidoId !== 'string' || !UUID.test(pedidoId)) throw new UnrecoverableError('pedidoId inválido')
      if (pedidoId !== evento.agregado_id) throw new UnrecoverableError('pedidoId diverge do agregado')
      if (typeof brutoId !== 'string' || !UUID.test(brutoId)) throw new UnrecoverableError('brutoId inválido')
      if (typeof codigo !== 'string' || !CODIGO.test(codigo)) throw new UnrecoverableError('codigo inválido')
      await comPrazo(filas.alertas.add('webhook',
        { tipo: 'webhook', codigo, brutoId, pedidoId },
        { jobId: `alerta-wh-${brutoId}-${codigo}` }))
      log.info({ eventoId: evento.id, pedidoId, brutoId, codigo }, 'alerta de estorno enfileirado')
    }
  }
}
