import { createHmac } from 'node:crypto'

// Log de chamadas à Skymail (CIT-67): uma linha em `skymail_chamada` por requisição HTTP.
// Grava sempre pelo pool (nunca pelo client de transação do chamador). Falha ao gravar não
// derruba a chamada: vira `log.error` com a operação e o código, sem segredo nem mensagem do banco.

// HMAC-SHA256 (hex, 64 caracteres) do endereço inteiro em minúsculas. HMAC, não hash puro:
// endereço tem pouca entropia e o hash simples se reverte por dicionário.
export function hmacCaixa(endereco, segredo) {
  return createHmac('sha256', segredo).update(String(endereco).toLowerCase()).digest('hex')
}

/**
 * @param {{ pool: { query: Function }, segredo: Buffer }} deps
 * @returns {(linha: object, contexto?: { log?: object }) => Promise<void>} `registrar`: a linha leva
 *   `operacao`, `metodo`, `rotaModelo`, `recursoTipo`, `recursoRef`, `endereco` (opcional; vira
 *   `caixa_hmac`, nunca é gravado), `httpStatus`, `resultado`, `erroTipo`, `duracaoMs`, `tentativa`,
 *   `correlacaoId`. Nunca rejeita.
 */
export function criarRegistro({ pool, segredo }) {
  return async function registrar(linha, { log } = {}) {
    try {
      await pool.query(
        `INSERT INTO skymail_chamada
           (operacao, metodo, rota_modelo, recurso_tipo, recurso_ref, caixa_hmac, http_status,
            resultado, erro_tipo, duracao_ms, tentativa, correlacao_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          linha.operacao, linha.metodo, linha.rotaModelo, linha.recursoTipo, linha.recursoRef ?? null,
          linha.endereco ? hmacCaixa(linha.endereco, segredo) : null, linha.httpStatus ?? null,
          linha.resultado, linha.erroTipo ?? null, Math.max(0, Math.round(linha.duracaoMs)),
          linha.tentativa ?? 1, linha.correlacaoId ?? null
        ]
      )
    } catch (erro) {
      log?.error({ operacao: linha.operacao, codigo: erro?.code }, 'falha ao gravar skymail_chamada')
    }
  }
}
