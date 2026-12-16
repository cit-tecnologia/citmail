// Consumidor `addons_conta` (CIT-76): a cada `conta_ativada`, registra o estado dos add-ons do pedido
// (`registro.js`) na transação do `processarEvento`. Nenhuma chamada à Skymail: a equipe ativa no portal e
// conclui pela CLI (`npm run addons`). Registrado só com `CITMAIL_ADDONS_HABILITADO` e `filas`
// (`consumidoresDoAmbiente`). Pedido ativado com a flag desligada não tem linha: `npm run addons -- sync`.
import { UnrecoverableError } from 'bullmq'
import { registrarAddonsDoPedido } from './registro.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Registro `{ addons_conta }` no formato de `consumidoresPadrao`.
 * @param {{ filas: { alertas: { add: Function } } }} deps as filas do publicador (falha rápida)
 */
export function criarConsumidoresAddons({ filas }) {
  async function tratar({ cliente, evento, log }) {
    if (evento.agregado_tipo !== 'pedido') throw new UnrecoverableError('agregado do evento não é pedido')
    const pedidoId = evento.agregado_id
    if (typeof pedidoId !== 'string' || !UUID.test(pedidoId) || evento.payload?.pedidoId !== pedidoId) {
      throw new UnrecoverableError('pedidoId diverge do agregado')
    }
    const validos = await registrarAddonsDoPedido({ cliente, pedidoId, filas, log })
    if (validos < 0) throw new UnrecoverableError('pedido inexistente')
    log.info({ pedidoId, addons: validos }, 'estado dos add-ons registrado')
  }

  return Object.freeze({ addons_conta: { eventos: ['conta_ativada'], tratar } })
}
