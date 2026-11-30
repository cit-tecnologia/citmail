// Trava por cliente da alteração de dados cadastrais do painel (CIT-87, ADR 0008): uma
// alteração por vez, sem transação aberta durante o Asaas (ADR 0014, decisão 5). Chave
// `<prefixo>:trava:dados:<clienteId>` (fora de `limite:*`), `SET NX PX` com token aleatório;
// a liberação só apaga a chave se o valor for o token de quem a adquiriu.
import { randomBytes } from 'node:crypto'

// KEYS[1]: a chave da trava; ARGV[1]: o token. 1 se apagou, 0 se a trava é de outro (ou venceu).
const SCRIPT_LIBERAR = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`

/**
 * `adquirir(clienteId, ttlMs)` → token (texto) ou null se a trava já está ocupada.
 * `liberar(clienteId, token)` → true se apagou a própria trava. Erro do Redis propaga.
 */
export function criarTrava({ redis, prefixo }) {
  const chave = (clienteId) => `${prefixo}:trava:dados:${clienteId}`

  return {
    pronto() {
      return redis.status === 'ready'
    },

    async adquirir(clienteId, ttlMs) {
      const token = randomBytes(16).toString('hex')
      const resposta = await redis.set(chave(clienteId), token, 'PX', ttlMs, 'NX')
      return resposta === 'OK' ? token : null
    },

    async liberar(clienteId, token) {
      return (await redis.eval(SCRIPT_LIBERAR, 1, chave(clienteId), token)) === 1
    }
  }
}
