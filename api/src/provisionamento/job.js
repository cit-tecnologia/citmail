// Job `provisionar_pedido` (CIT-68; ADR 0017, requisitos da #68): cria na Skymail o domínio principal do
// pedido (existente, ou novo já registrado pela equipe; CIT-472) e só a caixa do titular (`contato@<domínio>`), depois leva o pedido a `ativo` e emite
// `conta_ativada` na mesma transação. Sob a trava `provisionamento` do pedido, sem transação aberta
// durante o HTTP:
//   1. relê o pedido (aceita `pago` e `falha_no_provisionamento`, para o `job.retry()`);
//   2. menos de 30 s desde um efeito incerto → adiado, sem HTTP;
//   3. transação curta: reserva do domínio e da caixa em `provisionamento_recurso` (de outro pedido →
//      conflito, sem HTTP) e `provisionamento_tentado_em`;
//   4. domínio: sem `post_enviado_em`, consulta (existe → conflito; 404 → marca e cria); com ele, cria e
//      aceita `jaExistia`;
//   5. caixa, com o mesmo critério; sob a trava `provisionamento_licenca` do `accounttype`, consulta a
//      licença (pulada com `post_enviado_em`), gera a senha, marca e cria;
//   6. transação curta: CAS para `ativo`, `conta_ativada` e auditoria `caixa_criada`.
// Pedido retido por estorno ou contestação (CIT-481): não começa; se a retenção chega no meio, o job a vê antes de
// criar o domínio e antes de criar a caixa, e o CAS do passo 6 a recusa. O alerta já saiu do webhook; a liberação
// (`npm run retidos`) enfileira de novo, e o que já foi criado é aceito por `post_enviado_em`. Webhook de estorno ainda
// não processado (a fila roda um job por vez, e o dele espera este): nos mesmos pontos, o job é adiado; se não se
// resolver até a última tentativa, para em `esgotado` com alerta, como todo adiamento.
// Parada (molde do e-mail, CIT-65): erro irrecuperável, ou repetível na última tentativa, grava
// `falha_no_provisionamento` com o código e enfileira o alerta `provisionamento` antes de relançar.
// A senha inicial vive só numa variável local até o POST: nunca vai a banco, log, evento, job ou erro.
import { randomBytes, randomUUID } from 'node:crypto'
import { UnrecoverableError } from 'bullmq'
import { registrarAuditoria } from '../auditoria/servico.js'
import { ATRASO_INCERTO_MS } from '../config.js'
import { registrarEvento } from '../eventos/servico.js'
import { comPrazo } from '../fila/prazo.js'
import { ErroSkymail } from '../skymail/erros.js'
import { classificarErro, FalhaProvisionamento, ProvisionamentoAdiado, ProvisionamentoRetido } from './erros.js'
import { LOCAL_TITULAR, normalizarDominio, planoDoPedido, TIPOS_CONTA } from './constantes.js'

export { LOCAL_TITULAR, normalizarDominio, planoDoPedido, TIPOS_CONTA }
import {
  ativarPedido, gravarIncerto, hmacRecurso, lerPedidoParaProvisionar, marcarFalha, marcarPostEnviado, marcarTentativa,
  motivoInelegivel, lerRetencao, reservarRecurso
} from './repositorio.js'

export const JOB_PROVISIONAMENTO = 'provisionar_pedido'
export const NS = Object.freeze(['ns1.emailemnuvem.com.br', 'ns2.emailemnuvem.com.br', 'ns3.emailemnuvem.com.br'])
// Requisições HTTP no pior caso: login 1 + domínio (GET, GET, POST, GET) 4 + caixa (GET, GET, GET lixeira,
// POST, GET, GET lixeira) 6 + licença 1.
export const CHAMADAS_PEDIDO = 12
// Sob a trava da licença: consulta 1 + `criarCaixa` 5 (sem o GET prévio da caixa).
export const CHAMADAS_LICENCA = 6
// Esperas de 429 do transporte POR REQUISIÇÃO (até 3 × 60 s cada, `skymail/cliente.js`) e o banco sob a trava.
export const ESPERA_429_MS = 3 * 60000
export const PIOR_CASO_BANCO_MS = 30000
export const ESTADOS_DO_JOB = ['pago', 'falha_no_provisionamento']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Teto de uma requisição: o timeout do transporte mais o intervalo mínimo entre envios. */
export function tetoChamadaMs(config) {
  return config.skymailTimeoutMs + config.skymailIntervaloMs
}

/**
 * Orçamento de uma requisição: o teto do envio mais as esperas de 429 que o transporte pode fazer nela
 * (cada requisição repete até 3 vezes, esperando até 60 s a cada 429).
 */
export function orcamentoChamadaMs(config) {
  return tetoChamadaMs(config) + ESPERA_429_MS
}

/** TTL da trava do pedido: o orçamento de todas as requisições (com as esperas de 429) e o banco. */
export function travaProvisionamentoMs(config) {
  return CHAMADAS_PEDIDO * orcamentoChamadaMs(config) + PIOR_CASO_BANCO_MS
}

/** TTL da trava de licença: consulta e criação da caixa (com as esperas de 429) e o banco. */
export function travaLicencaMs(config) {
  return CHAMADAS_LICENCA * orcamentoChamadaMs(config) + PIOR_CASO_BANCO_MS
}

function senhaInicial() {
  return randomBytes(32).toString('base64url')
}


/** 404 da Skymail (`nao_encontrado`) vira null; os demais erros seguem. */
export async function ouNulo(promessa) {
  try {
    return await promessa
  } catch (erro) {
    if (erro instanceof ErroSkymail && erro.tipo === 'nao_encontrado') return null
    throw erro
  }
}

/** Transação curta no pool: `BEGIN`, `fn(cliente)`, `COMMIT` (ou `ROLLBACK` e relança). */
export async function emTransacao(pool, fn) {
  const cliente = await pool.connect()
  let erroDoCliente
  try {
    await cliente.query('BEGIN')
    const resultado = await fn(cliente)
    await cliente.query('COMMIT')
    return resultado
  } catch (erro) {
    try {
      await cliente.query('ROLLBACK')
    } catch (erroRollback) {
      erroDoCliente = erroRollback
    }
    throw erro
  } finally {
    cliente.release(erroDoCliente)
  }
}

// Barreira do estorno (CIT-481): retido encerra o job; webhook de estorno ainda não processado o adia.
async function exigirSemRetencao(executor, pedidoId) {
  const retencao = await lerRetencao(executor, pedidoId)
  if (retencao.retido) throw new ProvisionamentoRetido()
  if (retencao.estorno_pendente) throw new ProvisionamentoAdiado('estorno_pendente')
  return retencao
}

// `jobId` com a tentativa e o instante: um `job.retry()` que pare de novo com o mesmo código volta a alertar.
async function enfileirarAlerta({ filas, log }, pedidoId, codigo, sufixo) {
  try {
    await comPrazo(filas.alertas.add('provisionamento', { tipo: 'provisionamento', pedidoId, codigo },
      { jobId: `alerta-provisionamento-${pedidoId}-${codigo}-${sufixo}` }))
  } catch (err) {
    log.error({ erro: err?.name, pedidoId, codigo }, 'alerta de provisionamento não enfileirado')
  }
}

/**
 * Handler da fila `jobs` para `provisionar_pedido`.
 * @param {{ pool: import('pg').Pool, adaptador: object, trava: object, filas: { alertas: object },
 *   log: object, config: object, relogio?: () => number }} deps `adaptador`: `criarAdaptadorSkymail`;
 *   `trava`: `criarTrava`; `config`: `carregarConfigWorker` com a flag ligada; `relogio`: ms (base dos 30 s
 *   e do orçamento de tempo).
 * @returns {(contexto: { log?: object, tentativa?: { feita: number, maxima: number }, jobId?: string },
 *   dados: { pedidoId: string }) => Promise<void>}
 */
export function criarHandlerProvisionamento({ pool, adaptador, trava, filas, log: logRaiz, config, relogio = Date.now }) {
  const ttlPedido = travaProvisionamentoMs(config)
  const ttlLicenca = travaLicencaMs(config)
  const orcamento = orcamentoChamadaMs(config)

  return async function provisionarPedido({ log = logRaiz, tentativa } = {}, { pedidoId } = {}) {
    if (typeof pedidoId !== 'string' || !UUID.test(pedidoId)) throw new UnrecoverableError('pedidoId inválido')
    // Mesmo `correlacaoId` do `executarJob` (o `reqId` do log filho) nas linhas de `skymail_chamada`, no
    // evento e na auditoria; chamado fora do `executarJob` (sem `reqId`), um UUID novo.
    const contexto = { correlacaoId: log.bindings?.()?.reqId ?? randomUUID(), log }
    const estado = { etapa: 'dominio' }
    let token = null
    try {
      // Dentro do bloco tratado: erro do Redis ao adquirir segue a regra da última tentativa.
      token = await trava.adquirir(pedidoId, ttlPedido, 'provisionamento')
      if (!token) throw new ProvisionamentoAdiado('trava_ocupada')
      const limite = relogio() + ttlPedido - PIOR_CASO_BANCO_MS
      // Orçamento de tempo antes de cada operação (pior caso de `n` requisições, com as esperas de 429).
      const chamar = (n, fn) => {
        if (relogio() + n * orcamento > limite) throw new ProvisionamentoAdiado('prazo')
        return fn()
      }
      await provisionar({ pedidoId, contexto, estado, chamar, log })
    } catch (erro) {
      if (erro instanceof ProvisionamentoRetido) {
        log.info({ pedidoId, etapa: estado.etapa }, 'pedido retido: provisionamento interrompido')
        return
      }
      await parar({ erro, pedidoId, estado, tentativa, log })
    } finally {
      if (token) {
        try {
          await trava.liberar(pedidoId, token, 'provisionamento')
        } catch (err) {
          // A trava vence sozinha pelo TTL.
          log.warn({ erro: err?.name, pedidoId }, 'falha ao liberar a trava do provisionamento')
        }
      }
    }
  }

  async function provisionar({ pedidoId, contexto, estado, chamar, log }) {
    const pedido = await lerPedidoParaProvisionar(pool, pedidoId)
    const inelegivel = motivoInelegivel(pedido, ESTADOS_DO_JOB)
    if (inelegivel) {
      log.info({ pedidoId, motivo: inelegivel }, 'pedido não provisionado')
      return
    }
    await exigirSemRetencao(pool, pedidoId)
    const incertoEm = pedido.provisionamento_incerto_em
    if (incertoEm && relogio() - incertoEm.getTime() < ATRASO_INCERTO_MS) throw new ProvisionamentoAdiado('aguardando_incerto')

    const plano = planoDoPedido(pedido)
    if (!plano) throw new FalhaProvisionamento('dados_invalidos')
    const accounttype = config.skymailAccounttypes[plano.plano]
    const clientId = config.skymailClientId
    const dominio = normalizarDominio(pedido.dominio_nome)
    const caixa = `${LOCAL_TITULAR}@${dominio}`
    const hmacDominio = hmacRecurso(dominio, config.skymailLogSegredo)
    const hmacCaixaTitular = hmacRecurso(caixa, config.skymailLogSegredo)

    // Reserva antes de qualquer HTTP: o recurso de outro pedido não recebe nenhuma requisição.
    const reservas = await emTransacao(pool, async (cliente) => {
      const doDominio = await reservarRecurso(cliente, { recursoHmac: hmacDominio, tipo: 'dominio', pedidoId })
      if (doDominio.pedidoId !== pedidoId) throw new FalhaProvisionamento('conflito_dominio')
      const daCaixa = await reservarRecurso(cliente, { recursoHmac: hmacCaixaTitular, tipo: 'caixa', pedidoId })
      if (daCaixa.pedidoId !== pedidoId) throw new FalhaProvisionamento('conflito_caixa')
      await marcarTentativa(cliente, pedidoId)
      return { dominio: doDominio, caixa: daCaixa }
    })

    const comIncerto = async (recurso, fn) => {
      try {
        return await fn()
      } catch (erro) {
        if (classificarErro(erro, estado.etapa).incerto) await gravarIncerto(pool, pedidoId, recurso, relogio())
        throw erro
      }
    }

    estado.etapa = 'dominio'
    await comIncerto('dominio', async () => {
      if (!reservas.dominio.postEnviadoEm) {
        if (await chamar(1, () => ouNulo(adaptador.obterDominio({ dominio }, contexto)))) {
          throw new FalhaProvisionamento('conflito_dominio')
        }
      }
      await exigirSemRetencao(pool, pedidoId)
      if (!reservas.dominio.postEnviadoEm) await marcarPostEnviado(pool, hmacDominio, pedidoId)
      await chamar(4, () => adaptador.criarDominio({ dominio, clientId }, contexto))
    })

    estado.etapa = 'caixa'
    if (!reservas.caixa.postEnviadoEm) {
      if (await chamar(1, () => ouNulo(adaptador.obterCaixa({ endereco: caixa }, contexto)))) {
        throw new FalhaProvisionamento('conflito_caixa')
      }
    }
    const tokenLicenca = await trava.adquirir(accounttype, ttlLicenca, 'provisionamento_licenca')
    if (!tokenLicenca) throw new ProvisionamentoAdiado('trava_licenca_ocupada')
    try {
      if (!reservas.caixa.postEnviadoEm) {
        estado.etapa = 'licenca'
        const licenca = await chamar(1, () => adaptador.consultarLicenca({ clientId, productId: accounttype }, contexto))
        if (licenca.contratadas - licenca.emUso < 1) throw new FalhaProvisionamento('sem_licenca')
        estado.etapa = 'caixa'
      }
      await exigirSemRetencao(pool, pedidoId)
      if (!reservas.caixa.postEnviadoEm) await marcarPostEnviado(pool, hmacCaixaTitular, pedidoId)
      await comIncerto('caixa', () => chamar(5, () =>
        adaptador.criarCaixa({ endereco: caixa, senha: senhaInicial(), accounttype }, contexto)))
    } finally {
      try {
        await trava.liberar(accounttype, tokenLicenca, 'provisionamento_licenca')
      } catch (err) {
        log.warn({ erro: err?.name, pedidoId }, 'falha ao liberar a trava da licença')
      }
    }

    estado.etapa = 'ativacao'
    const ativado = await emTransacao(pool, async (cliente) => {
      if (!(await ativarPedido(cliente, pedidoId))) {
        const { estado: atual } = await exigirSemRetencao(cliente, pedidoId)
        // O estorno pendente foi resolvido entre os dois comandos: a próxima tentativa ativa o pedido.
        if (ESTADOS_DO_JOB.includes(atual)) throw new ProvisionamentoAdiado('estorno_pendente')
        return false
      }
      await registrarEvento(cliente, {
        nome: 'conta_ativada',
        agregado: { tipo: 'pedido', id: pedidoId },
        chaveIdempotencia: `conta_ativada-${pedidoId}`,
        payload: {
          pedidoId,
          clienteId: pedido.cliente_id,
          dominio,
          caixaTitular: caixa,
          plano: plano.plano,
          licencasANomear: plano.licencasANomear,
          dns: { ns: [...NS], dkim: 'pendente' }
        },
        requestId: contexto.correlacaoId
      })
      await registrarAuditoria(cliente, {
        autor: { tipo: 'sistema', id: null },
        acao: 'caixa_criada',
        alvo: { tipo: 'pedido', id: pedidoId },
        resultado: 'sucesso',
        ip: null,
        requestId: contexto.correlacaoId,
        detalhes: { plano: plano.plano }
      })
      return true
    })
    log.info({ pedidoId, ativado, plano: plano.plano }, ativado ? 'pedido provisionado' : 'pedido mudou de estado antes da ativação')
  }

  // Grava a falha e enfileira o alerta antes de relançar, quando o erro é definitivo ou é a última tentativa.
  // Todo adiamento (travas ocupadas, erro do Redis, aguardando o incerto, prazo) é repetível e, na última
  // tentativa, para em `esgotado`. Trava DO PEDIDO ocupada: quem a detém (job travado ou worker que caiu
  // com a trava viva) não relê o estado; o CAS de `marcarFalha` só sai de `pago`/`falha_no_provisionamento`
  // e o `ativarPedido` de quem detém a trava aceita `falha_no_provisionamento`, então a marca não impede a
  // ativação dele. O alerta só sai se o CAS gravou (pedido já `ativo` ou fora do fluxo: nada a avisar).
  async function parar({ erro, pedidoId, estado, tentativa, log }) {
    const { repetivel, motivo } = classificarErro(erro, estado.etapa)
    const ultima = tentativa !== undefined && tentativa.feita + 1 >= tentativa.maxima
    if (repetivel && !ultima) {
      if (erro instanceof ProvisionamentoAdiado) log.info({ pedidoId, codigo: erro.code }, 'provisionamento adiado')
      throw erro
    }
    const travaDoPedido = erro instanceof ProvisionamentoAdiado && erro.code === 'trava_ocupada'
    log.warn({ pedidoId, codigo: motivo, etapa: estado.etapa, erro: erro?.name, tipo: erro?.code }, 'provisionamento parado')
    let gravou = false
    try {
      gravou = await marcarFalha(pool, pedidoId, motivo)
    } catch (err) {
      log.error({ erro: err?.name, codigo: err?.code, pedidoId }, 'falha do provisionamento não gravada')
    }
    if (!travaDoPedido || gravou) await enfileirarAlerta({ filas, log }, pedidoId, motivo, `${tentativa?.feita ?? 0}-${relogio()}`)
    if (!repetivel) {
      const fim = new UnrecoverableError('provisionamento')
      fim.code = motivo
      throw fim
    }
    throw erro
  }
}
