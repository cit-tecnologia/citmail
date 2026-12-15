// Job `configurar_dns` (CIT-333; ADR 0017, requisitos da #68): depois do `ativo`, configura uma vez o DNS
// e o DKIM do domínio principal existente na Skymail e grava em `pedido_dominio` os registros lidos e o
// estado. Sob a trava `dns` do pedido, sem transação aberta durante o HTTP:
//   1. relê o pedido (só `ativo`; outro estado sai sem escrita) e exige a reserva do domínio deste pedido
//      com `post_enviado_em` (sem ela, `inelegivel`); desfecho já gravado com o DKIM configurado sai sem HTTP;
//   2. menos de 30 s desde um efeito incerto → adiado, sem HTTP;
//   3. transação curta: `dns_tentado_em` e `pendente` (sem desfecho anterior);
//   4. zona: `GET` das entradas; 404 → sem zona (nenhuma escrita em `/dns`). Com zona, sem a marca e sem as
//      entradas da Skymail, confere o orçamento, grava a marca e faz um `default-entries`; com a marca, nunca
//      repete. Erro que garante que o `POST` não saiu (sem efeito incerto) limpa a marca. O `GET` decide
//      `configurado` ou `divergente`;
//   5. TXT de posse (`criarPropriedade`, aceita `jaExistia`);
//   6. DKIM: sem a marca, consulta (configurado → aceita); senão grava a marca e configura uma vez (mesma
//      regra da marca do passo 4); o `GET` final decide `dkim_estado` (`success:true` sem registro → `pendente`);
//   7. transação curta: desfecho, instruções e `dns_processado` (idempotente: só o primeiro fica); `divergente`
//      alerta pela deduplicação por estado (`alerta.js`, CIT-74).
// Parada (molde do provisionamento): erro irrecuperável, ou repetível na última tentativa, grava `falha`
// com o código (CAS: só sem desfecho) e, se gravou, enfileira o alerta `dns` antes de relançar. Nunca toca
// `pedido.estado`. Log, erro e alerta não levam domínio nem valor de registro DNS.
import { randomUUID } from 'node:crypto'
import { UnrecoverableError } from 'bullmq'
import { ATRASO_INCERTO_MS } from '../config.js'
import { registrarEvento } from '../eventos/servico.js'
import { comPrazo } from '../fila/prazo.js'
import {
  emTransacao, ESPERA_429_MS, normalizarDominio, orcamentoChamadaMs, ouNulo, PIOR_CASO_BANCO_MS
} from '../provisionamento/job.js'
import { hmacRecurso } from '../provisionamento/repositorio.js'
import { ErroSkymail } from '../skymail/erros.js'
import { TIMEOUT_ENTRADAS_PADRAO_MS } from '../skymail/operacoes.js'
import { aplicarAlertaDns, codigoAlvo } from './alerta.js'
import { classificarErroDns, DnsAdiado, FalhaDns } from './erros.js'
import { entradasDaSkymailPresentes, instrucoesDaZona, instrucoesEsperadas } from './instrucoes.js'
import {
  ESTADOS_DESFECHO, gravarDesfechoDns, gravarIncertoDns, lerPedidoParaDns, limparMarcaPostDns, marcarFalhaDns,
  marcarPostDns, marcarTentativaDns, temReservaDoDominio
} from './repositorio.js'

export const JOB_DNS = 'configurar_dns'
// Requisições comuns no pior caso: login 1 + entradas (GET ≤ 2 páginas, GET ≤ 2 depois do POST) 4 +
// propriedade (consulta, POST, reconsulta) 3 + DKIM (consulta, POST, consulta final) 3. O `default-entries`
// tem orçamento próprio (timeout de 30 s).
export const CHAMADAS_DNS = 11
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Orçamento do `default-entries`: o timeout próprio, o intervalo entre envios e as esperas de 429. */
export function orcamentoEntradasPadraoMs(config) {
  return TIMEOUT_ENTRADAS_PADRAO_MS + config.skymailIntervaloMs + ESPERA_429_MS
}

/** TTL da trava `dns` do pedido: as 11 requisições comuns, o `default-entries` e o banco. */
export function travaDnsMs(config) {
  return CHAMADAS_DNS * orcamentoChamadaMs(config) + orcamentoEntradasPadraoMs(config) + PIOR_CASO_BANCO_MS
}

// `jobId` com a tentativa e o instante: uma reexecução que pare (ou divirja) de novo volta a alertar.
async function enfileirarAlerta({ filas, log }, pedidoId, codigo, sufixo) {
  try {
    await comPrazo(filas.alertas.add('dns', { tipo: 'dns', pedidoId, codigo }, { jobId: `alerta-dns-${pedidoId}-${codigo}-${sufixo}` }))
  } catch (err) {
    log.error({ erro: err?.name, pedidoId, codigo }, 'alerta de dns não enfileirado')
  }
}

/**
 * Handler da fila `jobs` para `configurar_dns`.
 * @param {{ pool: import('pg').Pool, adaptador: object, trava: object, filas: { alertas: object },
 *   log: object, config: object, relogio?: () => number }} deps `adaptador`: `criarAdaptadorSkymail`;
 *   `trava`: `criarTrava` (escopo `dns`); `config`: `carregarConfigWorker` com as flags ligadas;
 *   `relogio`: ms (base dos 30 s e do orçamento de tempo).
 * @returns {(contexto: { log?: object, tentativa?: { feita: number, maxima: number }, jobId?: string },
 *   dados: { pedidoId: string }) => Promise<void>}
 */
export function criarHandlerDns({ pool, adaptador, trava, filas, log: logRaiz, config, relogio = Date.now }) {
  const ttl = travaDnsMs(config)
  const orcamento = orcamentoChamadaMs(config)
  const orcamentoEntradas = orcamentoEntradasPadraoMs(config)

  return async function configurarDns({ log = logRaiz, tentativa } = {}, { pedidoId } = {}) {
    if (typeof pedidoId !== 'string' || !UUID.test(pedidoId)) throw new UnrecoverableError('pedidoId inválido')
    const contexto = { correlacaoId: log.bindings?.()?.reqId ?? randomUUID(), log }
    const estado = { etapa: 'leitura' }
    let token = null
    try {
      token = await trava.adquirir(pedidoId, ttl, 'dns')
      if (!token) throw new DnsAdiado('trava_ocupada')
      const limite = relogio() + ttl - PIOR_CASO_BANCO_MS
      // Orçamento de tempo antes de cada operação (`n` requisições de `ms` cada, no pior caso).
      const chamar = (n, fn, ms = orcamento) => {
        if (relogio() + n * ms > limite) throw new DnsAdiado('prazo')
        return fn()
      }
      await configurar({ pedidoId, contexto, estado, chamar, log, tentativa })
    } catch (erro) {
      await parar({ erro, pedidoId, estado, tentativa, log })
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

  async function configurar({ pedidoId, contexto, estado, chamar, log, tentativa }) {
    const pedido = await lerPedidoParaDns(pool, pedidoId)
    if (!pedido || pedido.estado !== 'ativo' || pedido.dominio_tipo !== 'existente') {
      log.info({ pedidoId, motivo: !pedido ? 'pedido_inexistente' : pedido.estado !== 'ativo' ? 'estado' : 'dominio_nao_existente' },
        'dns não configurado')
      return
    }
    const dominio = normalizarDominio(pedido.dominio_nome)
    if (!(await temReservaDoDominio(pool, { recursoHmac: hmacRecurso(dominio, config.skymailLogSegredo), pedidoId }))) {
      throw new FalhaDns('inelegivel')
    }
    const desfechoAnterior = ESTADOS_DESFECHO.includes(pedido.dns_estado)
    if (desfechoAnterior && pedido.dkim_estado === 'configurado') {
      log.info({ pedidoId, estado: pedido.dns_estado }, 'dns já configurado')
      return
    }
    const incertoEm = pedido.dns_incerto_em
    if (incertoEm && relogio() - incertoEm.getTime() < ATRASO_INCERTO_MS) throw new DnsAdiado('aguardando_incerto')

    const dominioId = pedido.dominio_id
    await marcarTentativaDns(pool, dominioId)

    const comIncerto = async (recurso, fn) => {
      try {
        return await fn()
      } catch (erro) {
        if (classificarErroDns(erro).incerto) await gravarIncertoDns(pool, dominioId, recurso, relogio())
        throw erro
      }
    }

    // POST único: orçamento conferido antes da marca; erro que garante que nada saiu (429 sem repetição,
    // login falho, rede antes do envio, recusa local) limpa a marca e o POST volta na próxima tentativa.
    const postComMarca = (coluna, recurso, fn, ms) => chamar(1, async () => {
      await marcarPostDns(pool, dominioId, coluna)
      try {
        return await comIncerto(recurso, fn)
      } catch (erro) {
        if (erro instanceof DnsAdiado || (erro instanceof ErroSkymail && erro.efeitoIncerto !== true)) {
          try {
            await limparMarcaPostDns(pool, dominioId, coluna)
          } catch (err) {
            log.error({ erro: err?.name, codigo: err?.code, pedidoId, recurso }, 'marca do dns não limpa')
          }
        }
        throw erro
      }
    }, ms)

    // Zona: só o GET decide; o POST com marca nunca se repete.
    estado.etapa = 'entradas_padrao'
    let entradas = await chamar(2, () => ouNulo(adaptador.consultarEntradasDns({ dominio }, contexto)))
    if (entradas && !pedido.dns_post_entradas_em && !entradasDaSkymailPresentes(entradas, dominio)) {
      await postComMarca('dns_post_entradas_em', 'entradas_padrao', () => adaptador.criarEntradasPadrao({ dominio }, contexto), orcamentoEntradas)
      entradas = await chamar(2, () => adaptador.consultarEntradasDns({ dominio }, contexto))
    }

    estado.etapa = 'propriedade'
    const propriedade = await comIncerto('propriedade', () =>
      chamar(3, () => adaptador.criarPropriedade({ dominio, clientId: config.skymailClientId }, contexto)))

    estado.etapa = 'dkim'
    if (!pedido.dns_post_dkim_em) {
      const atual = await chamar(1, () => ouNulo(adaptador.consultarDkim({ dominio }, contexto)))
      if (!atual?.configurado) {
        await postComMarca('dns_post_dkim_em', 'dkim', () => adaptador.configurarDkim({ dominio }, contexto))
      }
    }
    const dkim = await chamar(1, () => ouNulo(adaptador.consultarDkim({ dominio }, contexto)))
    const dkimEstado = dkim?.configurado ? 'configurado' : 'pendente'

    const reais = { txtPosse: propriedade.txt, dkimRegistro: dkim?.configurado ? dkim.registro : null }
    const instrucoes = entradas ? instrucoesDaZona(entradas, dominio, reais) : instrucoesEsperadas(dominio, reais)
    const dnsEstado = !entradas ? 'aguardando_dns_externo' : entradasDaSkymailPresentes(entradas, dominio) ? 'configurado' : 'divergente'

    estado.etapa = 'gravacao'
    await emTransacao(pool, async (cliente) => {
      await gravarDesfechoDns(cliente, dominioId, { estado: dnsEstado, dkim: dkimEstado, instrucoes })
      // Primeiro desfecho: a mesma chave na reexecução não cria evento novo (a #74 publica as mudanças).
      await registrarEvento(cliente, {
        nome: 'dns_processado',
        agregado: { tipo: 'pedido', id: pedidoId },
        chaveIdempotencia: `dns_processado-${pedidoId}`,
        payload: { pedidoId, dominioItemId: dominioId, estado: dnsEstado, dkim: dkimEstado },
        requestId: contexto.correlacaoId
      })
    })
    // Deduplicado por estado (CIT-74): só a mudança para `divergente` alerta.
    await aplicarAlertaDns({ pool, filas, log }, {
      dominioId, pedidoId, lido: pedido.dns_alerta_estado, alvo: codigoAlvo({ origem: 'configurar_dns', dnsEstado }),
      sufixo: `${tentativa?.feita ?? 0}-${relogio()}`
    })
    log.info({ pedidoId, estado: dnsEstado, dkim: dkimEstado, primeiro: !desfechoAnterior }, 'dns processado')
  }

  // Grava a falha e enfileira o alerta antes de relançar, quando o erro é definitivo ou é a última tentativa.
  // Todo adiamento (trava ocupada, erro do Redis, aguardando o incerto, prazo) é repetível e, na última
  // tentativa, para em `esgotado`. O CAS de `marcarFalhaDns` não sobrescreve um desfecho já gravado (por
  // exemplo, quem detém a trava terminou): o alerta só sai se o CAS gravou.
  async function parar({ erro, pedidoId, estado, tentativa, log }) {
    const { repetivel, motivo } = classificarErroDns(erro)
    const ultima = tentativa !== undefined && tentativa.feita + 1 >= tentativa.maxima
    if (repetivel && !ultima) {
      if (erro instanceof DnsAdiado) log.info({ pedidoId, codigo: erro.code }, 'dns adiado')
      throw erro
    }
    log.warn({ pedidoId, codigo: motivo, etapa: estado.etapa, erro: erro?.name, tipo: erro?.code }, 'dns parado')
    let gravou = false
    try {
      gravou = await marcarFalhaDns(pool, pedidoId, motivo)
    } catch (err) {
      log.error({ erro: err?.name, codigo: err?.code, pedidoId }, 'falha do dns não gravada')
    }
    if (gravou) await enfileirarAlerta({ filas, log }, pedidoId, motivo, `${tentativa?.feita ?? 0}-${relogio()}`)
    if (!repetivel) {
      const fim = new UnrecoverableError('dns')
      fim.code = motivo
      throw fim
    }
    throw erro
  }
}
