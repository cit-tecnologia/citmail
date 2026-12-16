// Registro do estado dos add-ons de um pedido (CIT-76), usado pelo consumidor `addons_conta` e pelo
// `npm run addons -- sync`: o mesmo código, para que o `sync` produza exatamente o que o consumidor produziria.
// Idempotente: `ON CONFLICT DO NOTHING` e `jobId` determinístico. Nenhuma chamada à Skymail.
import { comPrazo } from '../fila/prazo.js'

// Estado inicial por chave de add-on do pedido (tabela de preços: `addonsAVenda` e as chaves legadas de `ADDONS`).
// Chave fora do mapa não some: vira `pendente_manual` com aviso no log (a equipe decide).
export const ESTADO_INICIAL = Object.freeze({
  grupoEmail: 'pendente_manual',
  talk: 'incluso',
  backup90: 'nao_suportado',
  backup365: 'nao_suportado',
  skybox: 'nao_suportado'
})

// Mesmo formato do CHECK de `pedido_addon.chave`.
const CHAVE = /^[a-zA-Z][a-zA-Z0-9]{1,31}$/
const LOG_MUDO = { info() {}, warn() {} }

/**
 * Grava uma linha por add-on do pedido e enfileira o alerta `addon` de cada `pendente_manual`, de chave
 * desconhecida ou de item inválido (sem `quantidade` inteira positiva ou com chave fora do formato; os demais
 * itens seguem). Roda na transação de `cliente`.
 * @param {{ cliente: { query: Function }, pedidoId: string, filas: { alertas: { add: Function } }, log?: object }} p
 * @returns {Promise<number>} linhas candidatas à gravação (itens válidos)
 */
export async function registrarAddonsDoPedido({ cliente, pedidoId, filas, log = LOG_MUDO }) {
  const { rows } = await cliente.query('SELECT itens FROM pedido WHERE id = $1', [pedidoId])
  if (rows.length !== 1) return -1
  const itens = (rows[0].itens?.itens ?? []).filter((item) => item?.tipo === 'addon')
  let validos = 0
  for (const [indice, item] of itens.entries()) {
    const { chave, quantidade } = item
    if (typeof chave !== 'string' || !CHAVE.test(chave) || !Number.isInteger(quantidade) || quantidade <= 0) {
      log.warn({ pedidoId, indice }, 'item de add-on inválido: sem linha, só alerta')
      await comPrazo(filas.alertas.add('addon',
        { tipo: 'addon', pedidoId, chave: typeof chave === 'string' ? chave : null, quantidade: Number.isInteger(quantidade) ? quantidade : null },
        { jobId: `alerta-addon-${pedidoId}-item${indice}` }))
      continue
    }
    validos++
    const conhecido = Object.hasOwn(ESTADO_INICIAL, chave)
    if (!conhecido) log.warn({ pedidoId, chave }, 'add-on desconhecido: registrado como pendente_manual')
    const estado = conhecido ? ESTADO_INICIAL[chave] : 'pendente_manual'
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
  return validos
}
