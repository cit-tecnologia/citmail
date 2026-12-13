// Deduplicação do alerta `dns` por estado (CIT-74), usada pela verificação e pelo `configurar_dns` da 333:
// `pedido_dominio.dns_alerta_estado` guarda o último código alertado. Alvo diferente do atual → CAS e, só se
// gravou, `filas.alertas.add`; `add` que falha → reversão por CAS (sem pisar escrita alheia) e a próxima
// execução tenta de novo. Risco aceito: crash entre o CAS e o `add` perde o alerta daquele estado.
import { comPrazo } from '../fila/prazo.js'
import { reverterAlertaDns, trocarAlertaDns } from './repositorio.js'

// Mesma lista do CHECK de `dns_alerta_estado` (migração `dns-verificacao`).
export const CODIGOS_ALERTA_DNS = Object.freeze(['dns_divergente', 'dns_regressao', 'dns_nao_verificado', 'verificacao_falha'])
// Alvo "inalterado": nenhuma escrita.
export const INALTERADO = Symbol('inalterado')

/**
 * Código-alvo pela tabela do plano (CA7).
 * @param {{ origem: 'configurar_dns' | 'verificacao' | 'erro', dnsEstado?: string,
 *   resultado?: 'verificado' | 'pendente' | 'regressao' | 'indeterminado', parada?: boolean,
 *   jaVerificado?: boolean }} entrada
 *   `parada`: `agora >= iniciada + 7 d`. `jaVerificado`: `dns_verificado_em` preenchido (com `parada`, nunca
 *   `dns_nao_verificado`). `origem: 'erro'` = erro irrecuperável da verificação.
 * @returns {string | null | typeof INALTERADO} código, null (nenhum alerta ativo) ou `INALTERADO`
 */
export function codigoAlvo({ origem, dnsEstado, resultado, parada = false, jaVerificado = false }) {
  if (origem === 'erro') return 'verificacao_falha'
  if (origem === 'configurar_dns') return dnsEstado === 'divergente' ? 'dns_divergente' : INALTERADO
  if (dnsEstado === 'falha') return INALTERADO
  if (resultado === 'verificado') return null
  if (resultado === 'regressao') return 'dns_regressao'
  if (parada) return jaVerificado ? INALTERADO : 'dns_nao_verificado'
  if (resultado === 'indeterminado') return INALTERADO
  return dnsEstado === 'divergente' ? 'dns_divergente' : null
}

/**
 * Aplica o alvo: nenhuma escrita se igual ao `lido` (ou `INALTERADO`); senão CAS e, para código não nulo,
 * o alerta `{ tipo: 'dns', pedidoId, codigo }` (`jobId` `alerta-dns-<pedidoId>-<codigo>-<sufixo>`). Nunca
 * lança: falhas vão ao log só com nome e código.
 * @returns {Promise<boolean>} true se o alerta foi enfileirado
 */
export async function aplicarAlertaDns({ pool, filas, log }, { dominioId, pedidoId, lido = null, alvo, sufixo }) {
  if (alvo === INALTERADO || alvo === lido) return false
  let gravou = false
  try {
    gravou = await trocarAlertaDns(pool, dominioId, lido, alvo)
  } catch (err) {
    log.error({ erro: err?.name, codigo: err?.code, pedidoId }, 'estado do alerta de dns não gravado')
    return false
  }
  if (!gravou || alvo === null) return false
  try {
    await comPrazo(filas.alertas.add('dns', { tipo: 'dns', pedidoId, codigo: alvo }, { jobId: `alerta-dns-${pedidoId}-${alvo}-${sufixo}` }))
    return true
  } catch (err) {
    log.error({ erro: err?.name, pedidoId, codigo: alvo }, 'alerta de dns não enfileirado')
    try {
      await reverterAlertaDns(pool, dominioId, lido, alvo)
    } catch (erroReversao) {
      log.error({ erro: erroReversao?.name, codigo: erroReversao?.code, pedidoId }, 'estado do alerta de dns não revertido')
    }
    return false
  }
}
