// Trava por cliente das escritas de serviço do cliente que passam pelo Asaas (ADR 0008): uma por
// vez em cada escopo, sem transação aberta durante o Asaas (ADR 0014, decisão 5). Escopos: `dados`
// (alteração dos dados cadastrais, CIT-87; o padrão) e `cancelamento` (solicitação de
// cancelamento, CIT-88, e alteração da quantidade de contas da assinatura, CIT-83, que o
// compartilham: as duas escritas são serializadas por cliente) e `expiracao` (expiração do pedido não
// pago, CIT-291, com o id do pedido no lugar do cliente), `provisionamento` (provisionamento do pedido na
// Skymail, CIT-68, com o id do pedido) e `provisionamento_licenca` (consulta e consumo da licença de um
// produto da Skymail, CIT-68, com o `accounttype`) e `dns` (DNS e DKIM do domínio do pedido, CIT-333, com o
// id do pedido) e `inadimplencia` (suspensão e reativação da conta do titular por inadimplência, CIT-79, com o
// id da conta; `senha_caixa`, CIT-82, também o id da conta) e `caixa_operacao` (criação e exclusão de caixa, CIT-84, com o id do
// cliente), independentes. Chave `<prefixo>:trava:<escopo>:<clienteId>` (fora de
// `limite:*`), `SET NX PX` com token aleatório; a liberação só apaga a chave se o valor for o
// token de quem a adquiriu.
import { randomBytes } from 'node:crypto'

const ESCOPOS = new Set(['dados', 'cancelamento', 'expiracao', 'provisionamento', 'provisionamento_licenca', 'dns', 'inadimplencia',
  'senha_caixa', 'caixa_operacao'])

// KEYS[1]: a chave da trava; ARGV[1]: o token. 1 se apagou, 0 se a trava é de outro (ou venceu).
const SCRIPT_LIBERAR = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`

/**
 * `adquirir(clienteId, ttlMs, escopo = 'dados')` → token (texto) ou null se a trava já está
 * ocupada. `liberar(clienteId, token, escopo = 'dados')` → true se apagou a própria trava.
 * Escopo fora de `ESCOPOS` → TypeError. Erro do Redis propaga.
 */
export function criarTrava({ redis, prefixo }) {
  function chave(clienteId, escopo) {
    if (!ESCOPOS.has(escopo)) throw new TypeError('trava: escopo inválido')
    return `${prefixo}:trava:${escopo}:${clienteId}`
  }

  return {
    pronto() {
      return redis.status === 'ready'
    },

    async adquirir(clienteId, ttlMs, escopo = 'dados') {
      const alvo = chave(clienteId, escopo)
      const token = randomBytes(16).toString('hex')
      const resposta = await redis.set(alvo, token, 'PX', ttlMs, 'NX')
      return resposta === 'OK' ? token : null
    },

    async liberar(clienteId, token, escopo = 'dados') {
      return (await redis.eval(SCRIPT_LIBERAR, 1, chave(clienteId, escopo), token)) === 1
    }
  }
}
