import { createHmac } from 'node:crypto'

// JWT HS256 da Skymail (CIT-48; ADR 0008): payload com o `jti` de POST /auth/login,
// assinado com a chave privada do ambiente. Só `node:crypto`, sem dependência.

function base64url(dados) {
  return Buffer.from(dados).toString('base64url')
}

// Monta o JWS compacto a partir do JSON exato do cabeçalho e do payload (os
// bytes entram como vieram, o que permite conferir o vetor da RFC 7515, A.1).
export function assinarHS256(cabecalhoJson, payloadJson, chave) {
  const entrada = `${base64url(cabecalhoJson)}.${base64url(payloadJson)}`
  const assinatura = createHmac('sha256', chave).update(entrada).digest('base64url')
  return `${entrada}.${assinatura}`
}

export function gerarToken(jti, chavePrivada) {
  if (!jti || !chavePrivada) throw new Error('jwt: jti e chave privada são obrigatórios')
  return assinarHS256(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), JSON.stringify({ jti }), chavePrivada)
}
