// Job `verificar_dns` (CIT-74): confere no DNS público se o cliente publicou os registros do domínio principal
// (MX, SPF, DKIM e, com `ns` nas instruções, a delegação NS), relê na Skymail o DKIM `pendente` (só `GET`),
// publica `dominio_verificado` uma única vez e alerta por estado (`alerta.js`). Sob a trava `dns:<pedidoId>`
// (a mesma da 333), sem transação aberta durante HTTP ou DNS:
//   1. lê o domínio pelo `dominioItemId`; não elegível → sai sem escrita;
//   2. trava; relê e confere de novo a elegibilidade (o `configurar_dns` pode ter reescrito as instruções);
//   3. marca de início: `iniciada_em` (só se nula), `ultima_em` e `proxima_em` pela agenda (parado → nula);
//   4. DKIM `pendente` → `consultarDkim`; configurado → grava `dkim_estado` e o registro nas instruções. Erro da
//      Skymail não para a verificação (DKIM `nao_verificado`), salvo `nao_autorizado` (`config_invalida`);
//   5. consultas na porta do resolvedor (`Promise.all`) e avaliação por `verificacao.js`;
//   6. transação curta: resultado, registros e, no primeiro `verificado`, CAS de `dns_verificado_em` com o evento;
//   7. depois do commit, o alerta pelo código-alvo.
// Parada: irrecuperável → alerta `verificacao_falha` (se o CAS do alerta gravou) e `UnrecoverableError` com o
// código; repetível na última tentativa → `indeterminado` por CAS (só se `ultima_em` não mudou), sem alerta.
// Log, erro, alerta, evento e banco nunca levam domínio nem valor lido do DNS.
import { randomUUID } from 'node:crypto'
import { UnrecoverableError } from 'bullmq'
import { registrarEvento } from '../eventos/servico.js'
import { dominioExistenteValido } from '../pedidos/dominio.js'
import { emTransacao, normalizarDominio, orcamentoChamadaMs, ouNulo, PIOR_CASO_BANCO_MS } from '../provisionamento/job.js'
import { ErroSkymail } from '../skymail/erros.js'
import { aplicarAlertaDns, codigoAlvo } from './alerta.js'
import { DnsAdiado } from './erros.js'
import { acrescentarDkim } from './instrucoes.js'
import {
  gravarDkimRelido, gravarResultadoVerificacao, lerDominioParaVerificacao, marcarIndeterminadoSeInalterado,
  marcarInicioVerificacao, marcarVerificado
} from './repositorio.js'
import { orcamentoResolvedorMs } from './resolvedor.js'
import { avaliarVerificacao, consultarDns, registroDkim } from './verificacao.js'

export const JOB_VERIFICAR_DNS = 'verificar_dns'
// Requisições à Skymail no pior caso: login 1 + `consultarDkim` 1.
export const CHAMADAS_VERIFICACAO = 2
export const JANELA_INICIAL_MS = 48 * 3600000
export const INTERVALO_INICIAL_MS = 30 * 60000
export const INTERVALO_TARDIO_MS = 6 * 3600000
export const DURACAO_VERIFICACAO_MS = 7 * 24 * 3600000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** TTL da trava `dns` na verificação: as 2 requisições da Skymail, as consultas DNS (em paralelo) e o banco. */
export function travaVerificacaoMs(config) {
  return CHAMADAS_VERIFICACAO * orcamentoChamadaMs(config) + orcamentoResolvedorMs + PIOR_CASO_BANCO_MS
}

/**
 * Agenda (ms): `agora < fim` → `min(agora + (agora - iniciada < 48 h ? 30 min : 6 h), fim)`; `agora >= fim` → null
 * (parada). `fim = iniciada + 7 d`.
 */
export function proximaVerificacao(iniciadaMs, agoraMs) {
  const fim = iniciadaMs + DURACAO_VERIFICACAO_MS
  if (agoraMs >= fim) return null
  return Math.min(agoraMs + (agoraMs - iniciadaMs < JANELA_INICIAL_MS ? INTERVALO_INICIAL_MS : INTERVALO_TARDIO_MS), fim)
}

/** Erro irrecuperável da verificação: `config_invalida` (Skymail `nao_autorizado`) ou `dados_invalidos` (nome inválido). */
export class FalhaVerificacao extends Error {
  constructor(codigo) {
    super(`verificacao dns: ${codigo}`)
    this.name = 'FalhaVerificacao'
    this.code = codigo
  }
}

const iso = (ms) => new Date(ms).toISOString()

/**
 * Handler da fila `jobs` para `verificar_dns`.
 * @param {{ pool: import('pg').Pool, adaptador: object, resolvedor: { mx: Function, txt: Function, ns: Function },
 *   trava: object, filas: { alertas: object }, log: object, config: object, relogio?: () => number }} deps
 *   `resolvedor`: `criarResolvedorDns()` (falso nos testes); `relogio`: ms (todo instante gravado vem dele).
 * @returns {(contexto: { log?: object, tentativa?: { feita: number, maxima: number }, jobId?: string },
 *   dados: { dominioItemId: string }) => Promise<void>}
 */
export function criarHandlerVerificacaoDns({ pool, adaptador, resolvedor, trava, filas, log: logRaiz, config, relogio = Date.now }) {
  const ttl = travaVerificacaoMs(config)
  const orcamento = orcamentoChamadaMs(config)

  return async function verificarDns({ log = logRaiz, tentativa } = {}, { dominioItemId } = {}) {
    if (typeof dominioItemId !== 'string' || !UUID.test(dominioItemId)) throw new UnrecoverableError('dominioItemId inválido')
    const lido = await lerDominioParaVerificacao(pool, dominioItemId)
    if (!lido?.elegivel) {
      log.info({ dominioItemId, motivo: lido ? 'inelegivel' : 'inexistente' }, 'dns não verificado')
      return
    }
    const pedidoId = lido.pedido_id
    // `ultimaEm`: base do CAS da última tentativa; `alerta`: `dns_alerta_estado` lido (base do CAS do alerta).
    const estado = { ultimaEm: lido.dns_verificacao_ultima_em, alerta: lido.dns_alerta_estado }
    const contexto = { correlacaoId: log.bindings?.()?.reqId ?? randomUUID(), log }
    let token = null
    try {
      token = await trava.adquirir(pedidoId, ttl, 'dns')
      if (!token) throw new DnsAdiado('trava_ocupada')
      // Reserva só o resolvedor, que roda depois da Skymail: o `PIOR_CASO_BANCO_MS` do TTL cobre o banco do job
      // inteiro (antes e depois das chamadas), como em `provisionamento/job.js` e `dns/job.js`. Descontá-lo aqui
      // também zeraria a folga (limite = início + 2 × orçamento) e o DKIM pendente nunca seria relido.
      const limite = relogio() + ttl - orcamentoResolvedorMs
      const chamar = (n, fn) => {
        if (relogio() + n * orcamento > limite) throw new DnsAdiado('prazo')
        return fn()
      }
      await verificar({ dominioItemId, pedidoId, estado, contexto, chamar, log, tentativa })
    } catch (erro) {
      await parar({ erro, dominioItemId, pedidoId, estado, tentativa, log })
    } finally {
      if (token) {
        try {
          await trava.liberar(pedidoId, token, 'dns')
        } catch (err) {
          log.warn({ erro: err?.name, pedidoId }, 'falha ao liberar a trava do dns')
        }
      }
    }
  }

  async function verificar({ dominioItemId, pedidoId, estado, contexto, chamar, log, tentativa }) {
    const dominio = await lerDominioParaVerificacao(pool, dominioItemId)
    if (!dominio?.elegivel) {
      log.info({ dominioItemId, motivo: 'inelegivel' }, 'dns não verificado')
      return
    }
    estado.ultimaEm = dominio.dns_verificacao_ultima_em
    estado.alerta = dominio.dns_alerta_estado
    const agora = relogio()
    const iniciada = dominio.dns_verificacao_iniciada_em?.getTime() ?? agora
    const parado = dominio.dns_verificacao_iniciada_em !== null && dominio.dns_verificacao_proxima_em === null
    const proxima = parado ? null : proximaVerificacao(iniciada, agora)
    const parada = agora >= iniciada + DURACAO_VERIFICACAO_MS
    await marcarInicioVerificacao(pool, dominioItemId, { agora: iso(agora), proxima: proxima === null ? null : iso(proxima) })
    estado.ultimaEm = new Date(agora)

    const nome = normalizarDominio(dominio.dominio_nome)
    // Revalida antes da Skymail e do resolvedor: o nome do banco nunca vai a uma consulta sem passar pela regra.
    if (!dominioExistenteValido(nome)) throw new FalhaVerificacao('dados_invalidos')
    let instrucoes = dominio.dns_instrucoes ?? { registros: [] }
    let dkimEstado = dominio.dkim_estado
    if (dkimEstado === 'pendente') {
      try {
        const dkim = await chamar(CHAMADAS_VERIFICACAO, () => ouNulo(adaptador.consultarDkim({ dominio: nome }, contexto)))
        if (dkim?.configurado) {
          instrucoes = acrescentarDkim(instrucoes, nome, dkim.registro)
          await gravarDkimRelido(pool, dominioItemId, instrucoes)
          dkimEstado = 'configurado'
        }
      } catch (erro) {
        if (erro instanceof ErroSkymail && erro.tipo === 'nao_autorizado') throw new FalhaVerificacao('config_invalida')
        if (!(erro instanceof ErroSkymail) && !(erro instanceof DnsAdiado)) throw erro
        log.warn({ pedidoId, erro: erro?.name, tipo: erro?.tipo ?? erro?.code }, 'dkim não relido')
      }
    }

    const dkimConhecido = dkimEstado === 'configurado' && registroDkim(instrucoes, nome) !== null
    const respostas = await consultarDns(resolvedor, nome, instrucoes, { dkimConhecido })
    const avaliacao = avaliarVerificacao({ dominio: nome, instrucoes, dkimEstado, respostas })
    const jaVerificado = dominio.dns_verificado_em !== null
    const resultado = jaVerificado && avaliacao.resultado === 'pendente' ? 'regressao' : avaliacao.resultado

    let publicou = false
    await emTransacao(pool, async (cliente) => {
      await gravarResultadoVerificacao(cliente, dominioItemId, { resultado, registros: avaliacao.registros })
      if (resultado === 'verificado' && (await marcarVerificado(cliente, dominioItemId, iso(agora)))) {
        await registrarEvento(cliente, {
          nome: 'dominio_verificado',
          agregado: { tipo: 'pedido', id: pedidoId },
          chaveIdempotencia: `dominio_verificado-${dominioItemId}`,
          payload: { pedidoId, dominioItemId, verificadoEm: iso(agora) },
          requestId: contexto.correlacaoId
        })
        publicou = true
      }
    })

    await aplicarAlertaDns({ pool, filas, log }, {
      dominioId: dominioItemId,
      pedidoId,
      lido: estado.alerta,
      alvo: codigoAlvo({ origem: 'verificacao', dnsEstado: dominio.dns_estado, resultado, parada, jaVerificado }),
      sufixo: `${tentativa?.feita ?? 0}-${agora}`
    })
    log.info({ pedidoId, dominioItemId, resultado, status: avaliacao.status, publicou, parada }, 'dns verificado')
  }

  async function parar({ erro, dominioItemId, pedidoId, estado, tentativa, log }) {
    if (erro instanceof FalhaVerificacao) {
      log.warn({ pedidoId, codigo: erro.code }, 'verificação de dns parada')
      await aplicarAlertaDns({ pool, filas, log }, {
        dominioId: dominioItemId, pedidoId, lido: estado.alerta, alvo: codigoAlvo({ origem: 'erro' }),
        sufixo: `${tentativa?.feita ?? 0}-${relogio()}`
      })
      const fim = new UnrecoverableError(erro.code)
      fim.code = erro.code
      throw fim
    }
    const ultima = tentativa !== undefined && tentativa.feita + 1 >= tentativa.maxima
    if (!ultima) {
      log.info({ pedidoId, erro: erro?.name, codigo: erro?.code }, 'verificação de dns adiada')
      throw erro
    }
    log.warn({ pedidoId, erro: erro?.name, codigo: erro?.code }, 'verificação de dns esgotada')
    try {
      await marcarIndeterminadoSeInalterado(pool, dominioItemId, estado.ultimaEm === null ? null : estado.ultimaEm.toISOString())
    } catch (err) {
      log.error({ erro: err?.name, codigo: err?.code, pedidoId }, 'indeterminado da verificação não gravado')
    }
    throw erro
  }
}
