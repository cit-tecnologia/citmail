// Consumidor `addons_conta` (CIT-76): a cada `conta_ativada`, grava o estado de cada add-on do pedido em
// `pedido_addon` (na transação do `processarEvento`) e, para o Grupo de E-mail (`pendente_manual`), enfileira o
// alerta `addon` à equipe (`jobId` `alerta-addon-<pedido>-<chave>`). Nenhuma chamada à Skymail: a equipe ativa
// no portal e conclui pela CLI (`npm run addons`). Idempotente: `ON CONFLICT DO NOTHING` e `jobId`
// determinístico. Registrado só com `CITMAIL_ADDONS_HABILITADO` e `filas` (`consumidoresDoAmbiente`).
import { UnrecoverableError } from 'bullmq'
import { comPrazo } from '../fila/prazo.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Estado inicial por chave de add-on do pedido (tabela de preços `addonsAVenda` + chaves legadas).
const ESTADO_INICIAL = Object.freeze({
  grupoEmail: 'pendente_manual',
  talk: 'incluso',
  backup90: 'nao_suportado',
  backup365: 'nao_suportado',
  skybox: 'nao_suportado'
})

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
    const { rows } = await cliente.query('SELECT itens FROM pedido WHERE id = $1', [pedidoId])
    if (rows.length !== 1) throw new UnrecoverableError('pedido inexistente')
    const addons = (rows[0].itens?.itens ?? []).filter((item) => item?.tipo === 'addon' && Object.hasOwn(ESTADO_INICIAL, item.chave))
    for (const { chave, quantidade } of addons) {
      const estado = ESTADO_INICIAL[chave]
      await cliente.query(
        `INSERT INTO pedido_addon (pedido_id, chave, quantidade, estado) VALUES ($1, $2, $3, $4)
         ON CONFLICT (pedido_id, chave) DO NOTHING`,
        [pedidoId, chave, quantidade, estado]
      )
      if (estado === 'pendente_manual') {
        await comPrazo(filas.alertas.add('addon', { tipo: 'addon', pedidoId, chave, quantidade },
          { jobId: `alerta-addon-${pedidoId}-${chave}` }))
      }
    }
    log.info({ pedidoId, addons: addons.length }, 'estado dos add-ons registrado')
  }

  return Object.freeze({ addons_conta: { eventos: ['conta_ativada'], tratar } })
}
