// Varredura dos pedidos com cupom presos em `criando` (CIT-100, D7). Uma queda entre a criação da
// assinatura com o valor da 1ª fatura e o PUT para o valor cheio deixaria o desconto recorrente no
// Asaas. Passado o prazo de retomada mais uma folga, a varredura toma a posse do pedido, remove as
// assinaturas dele achadas pelo `externalReference` e grava `falhou_na_criacao`
// (`criacao_abandonada`), o que também libera o uso do cupom. Só pedidos com `cupom_id`. Logs só com
// ids e códigos.
import { buscarCriacoesAbandonadas, marcarFalha, retomarPedido } from './repositorio.js'
import { compensarPedido, prazoDeRetomadaMs } from './servico.js'

export const MOTIVO_ABANDONADA = 'criacao_abandonada'
export const FOLGA_MS = 5 * 60 * 1000
export const INTERVALO_PADRAO_MS = 5 * 60 * 1000
export const LOTE_PADRAO = 50

/**
 * Um ciclo. A posse é atômica (`retomarPedido`): com outra instância ou a retomada do cliente na
 * frente, o pedido é pulado. Compensação incompleta (Asaas fora) → o pedido continua em `criando` e
 * volta depois do prazo; encerrá-lo deixaria a assinatura com desconto viva. Devolve contagens.
 */
export async function encerrarCriacoesAbandonadas({
  pool, asaas, log, asaasTimeoutMs = 10000, prazoMs = prazoDeRetomadaMs(asaasTimeoutMs) + FOLGA_MS,
  lote = LOTE_PADRAO, deveParar = () => false
}) {
  const resultado = { encerrados: 0, adiados: 0, falhas: 0 }
  for (const pedidoId of await buscarCriacoesAbandonadas(pool, prazoMs, lote)) {
    if (deveParar()) break
    try {
      const posse = await retomarPedido(pool, pedidoId, prazoMs)
      if (!posse) continue
      if (!(await compensarPedido({ asaas, asaasTimeoutMs, pedidoId, log }))) {
        resultado.adiados += 1
        log.warn({ pedidoId, codigo: 'compensacao_incompleta' }, 'criação abandonada adiada')
        continue
      }
      if (await marcarFalha(pool, pedidoId, posse, MOTIVO_ABANDONADA)) {
        resultado.encerrados += 1
        log.warn({ pedidoId, falhaMotivo: MOTIVO_ABANDONADA }, 'pedido falhou na criação')
      }
    } catch (err) {
      resultado.falhas += 1
      log.error({ pedidoId, erro: err?.name, codigo: err?.code }, 'criação abandonada não encerrada')
    }
  }
  return resultado
}

/**
 * Inicia o laço, na forma de `iniciarExpiracaoPedidos`: um ciclo logo ao iniciar e os seguintes a cada
 * `intervaloMs` depois do fim do anterior. Desligada (`habilitada` falsa) → null; sem adaptador do
 * Asaas → null e aviso no log. `prazoMs` e `aoCiclo` só nos testes. `close()` cancela o próximo ciclo
 * e espera o que estiver em curso, que para entre um pedido e outro.
 *
 * @returns {{ close: () => Promise<void> } | null}
 */
export function iniciarCriacaoAbandonada({
  pool, asaas, log, habilitada, asaasTimeoutMs, prazoMs, intervaloMs = INTERVALO_PADRAO_MS, lote = LOTE_PADRAO, aoCiclo
}) {
  if (!habilitada) return null
  if (!asaas) {
    log.warn('criação abandonada sem adaptador do asaas: desligada')
    return null
  }
  let parado = false
  let timer
  let emCurso = null

  async function rodar() {
    try {
      const resultado = await encerrarCriacoesAbandonadas({
        pool, asaas, log, asaasTimeoutMs, prazoMs, lote, deveParar: () => parado
      })
      if (Object.values(resultado).some((n) => n !== 0)) log.info(resultado, 'ciclo da criação abandonada')
      aoCiclo?.(resultado)
    } catch (err) {
      log.error({ erro: err?.name, codigo: err?.code }, 'ciclo da criação abandonada falhou')
    }
  }

  function agendar(atrasoMs) {
    timer = setTimeout(() => {
      emCurso = rodar().finally(() => {
        emCurso = null
        if (!parado) agendar(intervaloMs)
      })
    }, atrasoMs)
  }

  agendar(0)
  log.info({ intervaloMs }, 'varredura da criação abandonada iniciada')

  return {
    async close() {
      parado = true
      clearTimeout(timer)
      if (emCurso) await emCurso
    }
  }
}
