// Job `caixa_operacao` (CIT-84; emenda do ADR 0014): cria uma caixa adicional, com a cobrança antes da caixa. `job.data`
// só com `operacaoId`. Sob a trava `caixa_operacao` do cliente, cada execução relê a operação e retoma do estado gravado:
//   `pendente`      pré-checagem (conta, `de`/`para`/valor, endereço livre e licença); nada cobrado nem criado;
//   `cobrando`      `alterarQuantidadeContas` até a quantidade confirmada em `para` (pulada com `de = para`);
//   `criando_caixa` POST na Skymail, com `post_enviado_em` gravado antes; depois, a transação final;
//   `desfazendo`    a quantidade volta a `de`; só se chega aqui com a caixa comprovadamente ausente.
// Excluir uma caixa adicional (CIT-85) segue a ordem inversa, a caixa antes da cobrança:
//   `pendente`          confere posse, limites e o valor no Asaas; nada apagado, e só aqui a exclusão é recusada;
//   `excluindo`         os dois DELETE na Skymail, repetidos até a leitura não achar a caixa; a posse é relida antes;
//   `cobranca_pendente` `alterarQuantidadeContas` até a quantidade confirmada em `para`; sem ela, não fecha.
// Invariantes: nenhum POST sem a cobrança confirmada; nenhuma volta da cobrança com a caixa existente ou em dúvida;
// nenhuma operação fecha com a cobrança em dúvida. Quem repete é o banco (`proxima_tentativa_em` e o laço): a falha é
// gravada e o job termina sem erro. Endereço e senha nunca vão a log, fila, alerta nem auditoria (só o HMAC).
import { randomBytes, randomUUID } from 'node:crypto'
import { UnrecoverableError } from 'bullmq'
import {
  ALTERACAO_TIMEOUT_MS, criarServicoAssinaturas, lerEstado, quantidadesAtuais, retratoDoPedido, travaAlteracaoMs
} from '../assinaturas/quantidade.js'
import { registrarAuditoria } from '../auditoria/servico.js'
import { ATRASO_INCERTO_MS } from '../config.js'
import { comPrazo } from '../fila/prazo.js'
import { criarMarca, garantirEstadoConta, lerConta, lerContaDoCliente } from '../inadimplencia/repositorio.js'
import { JOB_INADIMPLENCIA } from '../inadimplencia/vocabulario.js'
import { classificarErro } from '../provisionamento/erros.js'
import {
  emTransacao, LOCAL_TITULAR, normalizarDominio, orcamentoChamadaMs, ouNulo, PIOR_CASO_BANCO_MS, travaLicencaMs
} from '../provisionamento/job.js'
import { ErroAsaas } from '../asaas/cliente.js'
import { ErroSkymail } from '../skymail/erros.js'
import { hmacCaixa } from '../skymail/registro.js'
import { avaliarCriacao, avaliarExclusao } from './calculo.js'

// Requisições à Skymail no pior caso de uma execução: login 1 + pré-checagem 3 + ausência antes do POST 2 + licença 1 +
// `criarCaixa` 5 + leitura que decide 2. A exclusão cabe nele: login 1 + leitura depois das 8 falhas 2 + `excluirCaixa` 3 +
// leitura que confirma 2.
export const CHAMADAS_OPERACAO = 14
// Falhas seguidas em `criando_caixa` antes de desistir (sem POST enviado) ou de decidir pela leitura, sem novo POST.
export const MAX_FALHAS_CRIACAO = 8
// Falhas seguidas em `excluindo` antes de decidir pela leitura.
export const MAX_FALHAS_EXCLUSAO = 8
export const FALHAS_ATE_ALERTA = 3
export const REALERTA_MS = 24 * 3600000
export const ADIAMENTO_MS = 60000
const MAX_PASSOS = 12
const RECUO_MAXIMO_MS = 60 * 60000
const TTL_INADIMPLENCIA_MS = PIOR_CASO_BANCO_MS
const STATEMENT_TIMEOUT_MS = 1500
const LOCK_TIMEOUT_MS = 1000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** TTL da trava `caixa_operacao`: a Skymail (com as esperas de 429), a cobrança e a volta dela, e o banco. */
export function travaOperacaoMs(config) {
  return CHAMADAS_OPERACAO * orcamentoChamadaMs(config) + 2 * travaAlteracaoMs(ALTERACAO_TIMEOUT_MS) + PIOR_CASO_BANCO_MS
}

/** Espera depois da n-ésima falha seguida: 1, 2, 4... até 60 min. */
export function recuoMs(falhas) {
  return Math.min(2 ** (falhas - 1) * 60000, RECUO_MAXIMO_MS)
}

// A operação segue aberta no mesmo estado. `alerta`: avisa já, sem esperar a 3ª falha (no máximo a cada 24 h).
class FalhaOperacao extends Error {
  constructor(codigo, { alerta = false } = {}) {
    super(`caixa: ${codigo}`)
    this.name = 'FalhaOperacao'
    this.code = codigo
    this.alerta = alerta
  }
}

/**
 * Alerta `caixa_operacao`: só o id da operação e o código. Devolve false com a fila fora (nada gravado: quem chamou tenta
 * de novo depois).
 */
export async function alertarOperacao({ pool, filas, log, relogio }, operacaoId, codigo) {
  try {
    await comPrazo(filas.alertas.add('caixa_operacao', { tipo: 'caixa_operacao', operacaoId, codigo },
      { jobId: `alerta-caixa-operacao-${operacaoId}-${codigo}-${relogio()}` }))
  } catch (erro) {
    log.error({ erro: erro?.name, operacaoId, codigo }, 'alerta da operação de caixa não enfileirado')
    return false
  }
  try {
    await pool.query('UPDATE caixa_operacao SET alertado_em = $2::timestamptz WHERE id = $1',
      [operacaoId, new Date(relogio()).toISOString()])
  } catch (erro) {
    log.warn({ operacaoId, codigo: erro?.code ?? erro?.name }, 'marca do alerta da operação de caixa não gravada')
  }
  return true
}

// Espera sem falha (trava ocupada, 30 s do efeito incerto, prazo): não conta em `tentativas`.
class OperacaoAdiada extends Error {
  constructor(codigo, { ate = null } = {}) {
    super(`caixa adiada: ${codigo}`)
    this.name = 'OperacaoAdiada'
    this.code = codigo
    this.ate = ate
  }
}

async function lerOperacao(executor, id) {
  const { rows } = await executor.query(
    `SELECT o.id, o.cliente_id, o.pedido_id, o.assinatura_id, o.caixa_id, o.acao, o.estado, o.tipo, o.de, o.para,
            o.valor_esperado_centavos, o.post_enviado_em, o.incerto_em, o.tentativas, o.alertado_em, o.codigo,
            o.autor_id, host(o.ip) AS ip, o.request_id, o.criado_em, c.endereco
       FROM caixa_operacao o JOIN caixa_adicional c ON c.id = o.caixa_id
      WHERE o.id = $1`,
    [id]
  )
  return rows[0] ?? null
}

/**
 * Handler da fila `jobs` para `caixa_operacao`. Nunca lança por falha da operação.
 * @param {{ pool: import('pg').Pool, adaptador: object, asaas: object, trava: object, filas: { jobs: object, alertas: object },
 *   log: object, config: object, relogio?: () => number }} deps `adaptador`: `criarAdaptadorSkymail` (o do worker, um por
 *   processo); `asaas`: `criarClienteAsaas`; `config`: `carregarConfigWorker` com a flag da Skymail ligada.
 * @returns {(contexto: { log?: object }, dados: { operacaoId: string }) => Promise<void>}
 */
export function criarHandlerCaixaOperacao({ pool, adaptador, asaas, trava, filas, log: logRaiz, config, relogio = Date.now }) {
  const ttl = travaOperacaoMs(config)
  const orcamento = orcamentoChamadaMs(config)
  const iso = (ms = relogio()) => new Date(ms).toISOString()

  async function executarOperacao({ log = logRaiz } = {}, { operacaoId } = {}) {
    if (typeof operacaoId !== 'string' || !UUID.test(operacaoId)) throw new UnrecoverableError('operacaoId inválido')
    let operacao
    let token
    try {
      operacao = await lerOperacao(pool, operacaoId)
      if (!operacao) {
        log.info({ operacaoId }, 'operação de caixa inexistente')
        return
      }
      token = await trava.adquirir(operacao.cliente_id, ttl, 'caixa_operacao')
    } catch (erro) {
      // Banco ou Redis fora: nada foi feito; o laço enfileira de novo.
      log.error({ erro: erro?.name, codigo: erro?.code, operacaoId }, 'operação de caixa não iniciada')
      return
    }
    if (!token) {
      log.info({ operacaoId }, 'operação de caixa já em execução')
      return
    }
    const limite = relogio() + ttl - PIOR_CASO_BANCO_MS
    // Orçamento de tempo antes de cada passo, em ms ou em `n` requisições à Skymail.
    const reservar = (ms) => {
      if (relogio() + ms > limite) throw new OperacaoAdiada('prazo')
    }
    const execucao = {
      log,
      contexto: { correlacaoId: log.bindings?.()?.reqId ?? randomUUID(), log },
      reservar,
      chamar: (n, fn) => {
        reservar(n * orcamento)
        return fn()
      }
    }
    try {
      // Cada passo muda o estado ou lança: o laço termina em `concluida`, `falhou` ou na falha gravada.
      // O teto só protege o worker de um passo que não avance: a operação para com falha e o ciclo a retoma.
      for (let n = 0; n < MAX_PASSOS; n++) {
        operacao = await lerOperacao(pool, operacaoId)
        const passo = passos[operacao.acao][operacao.estado]
        if (!passo) return
        await passo(operacao, execucao)
      }
      throw new Error('operação de caixa sem avanço')
    } catch (erro) {
      await registrarParada(operacao, erro, log)
    } finally {
      await soltar(operacao.cliente_id, token, 'caixa_operacao', operacaoId, log)
    }
  }

  async function soltar(id, token, escopo, operacaoId, log) {
    try {
      await trava.liberar(id, token, escopo)
    } catch (erro) {
      // A trava vence sozinha pelo TTL.
      log.warn({ erro: erro?.name, operacaoId, escopo }, 'falha ao liberar a trava da operação de caixa')
    }
  }

  // Grava a parada e agenda a próxima execução. Em `desfazendo`, `codigo` guarda o motivo original. Banco fora: só o log;
  // `proxima_tentativa_em` continua vencida e o laço retoma.
  async function registrarParada(operacao, erro, log) {
    const { id, estado } = operacao
    const adiada = erro instanceof OperacaoAdiada
    let codigo = erro?.code
    if (!adiada && !(erro instanceof FalhaOperacao)) codigo = erro instanceof ErroSkymail ? 'skymail_indisponivel' : 'erro_interno'
    const tentativas = adiada ? operacao.tentativas : operacao.tentativas + 1
    const proxima = adiada ? (erro.ate ?? relogio() + ADIAMENTO_MS) : relogio() + recuoMs(tentativas)
    const campos = { operacaoId: id, estado, codigo, tentativas }
    if (adiada) log.info(campos, 'operação de caixa adiada')
    else log.warn({ ...campos, erro: erro?.name, tipo: erro?.code }, 'operação de caixa não avançou')
    try {
      await pool.query(
        `UPDATE caixa_operacao SET tentativas = $3, proxima_tentativa_em = $4::timestamptz,
                                   codigo = CASE WHEN estado = 'desfazendo' THEN codigo ELSE $5 END
          WHERE id = $1 AND estado = $2`,
        [id, estado, tentativas, iso(proxima), codigo]
      )
    } catch (err) {
      log.error({ operacaoId: id, erro: err?.name, codigo: err?.code }, 'parada da operação de caixa não gravada')
    }
    const semAvisoHa = relogio() - (operacao.alertado_em ?? operacao.criado_em).getTime()
    // Na exclusão, o motivo que pede a equipe sai já, uma vez, mesmo com outro alerta da operação há menos de 24 h.
    const pedeEquipe = operacao.acao === 'excluir' && erro.alerta === true
    const avisar = semAvisoHa >= REALERTA_MS || (pedeEquipe
      ? operacao.alertado_em === null || operacao.codigo !== codigo
      : (!adiada && tentativas === FALHAS_ATE_ALERTA) ||
        (operacao.alertado_em === null && !adiada && (erro.alerta === true || tentativas > FALHAS_ATE_ALERTA)))
    if (avisar) await alertar(id, codigo, log)
  }

  const alertar = (operacaoId, codigo, log) => alertarOperacao({ pool, filas, log, relogio }, operacaoId, codigo)

  async function mudarEstado({ id, estado }, novo, codigo = null) {
    const { rowCount } = await pool.query(
      `UPDATE caixa_operacao SET estado = $3, codigo = $4, tentativas = 0, proxima_tentativa_em = $5::timestamptz
        WHERE id = $1 AND estado = $2`,
      [id, estado, novo, codigo, iso()]
    )
    if (rowCount !== 1) throw new FalhaOperacao('erro_interno')
  }

  // Fecha a operação e a caixa numa transação, com a auditoria do cliente. O IP sai da operação (a auditoria o guarda).
  async function fechar(operacao, { sucesso, codigo = null }, extra) {
    await emTransacao(pool, async (cliente) => {
      await cliente.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
      const daOperacao = await cliente.query(
        `UPDATE caixa_operacao SET estado = $3, codigo = $4, ip = NULL, concluida_em = now() WHERE id = $1 AND estado = $2`,
        [operacao.id, operacao.estado, sucesso ? 'concluida' : 'falhou', codigo]
      )
      const daCaixa = await cliente.query(
        sucesso
          ? `UPDATE caixa_adicional SET estado = 'ativa' WHERE id = $1 AND estado = 'criando'`
          : `UPDATE caixa_adicional SET estado = 'falhou', encerrada_em = now() WHERE id = $1 AND estado = 'criando'`,
        [operacao.caixa_id]
      )
      if (daOperacao.rowCount !== 1 || daCaixa.rowCount !== 1) throw new FalhaOperacao('erro_interno')
      await extra?.(cliente)
      await registrarAuditoria(cliente, {
        autor: { tipo: 'cliente', id: operacao.autor_id },
        acao: 'caixa_criada',
        alvo: { tipo: 'caixa', id: hmacCaixa(operacao.endereco, config.skymailLogSegredo) },
        resultado: sucesso ? 'sucesso' : 'falha',
        ip: operacao.ip,
        requestId: operacao.request_id,
        detalhes: { plano: operacao.tipo, ...(codigo ? { codigo } : {}) }
      })
    })
  }

  async function falhar(operacao, codigo, { log }) {
    await fechar(operacao, { sucesso: false, codigo })
    log.warn({ operacaoId: operacao.id, codigo }, 'caixa não criada')
  }

  // Fechar com a cobrança sem caixa (ou sem assinatura): o alerta antes; sem ele na fila, a operação segue aberta.
  async function falharComAlerta(operacao, codigo, execucao) {
    if (!(await alertar(operacao.id, codigo, execucao.log))) throw new FalhaOperacao('erro_interno')
    await falhar(operacao, codigo, execucao)
  }

  // Fechar sem efeito por um motivo que depende da equipe: o cliente pode repetir o pedido, então o mesmo motivo alerta
  // uma vez a cada `REALERTA_MS` por conta.
  async function falharAvisandoUmaVez(operacao, codigo, execucao) {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM caixa_operacao
        WHERE cliente_id = $1 AND id <> $2 AND estado = 'falhou' AND codigo = $3 AND alertado_em > $4::timestamptz LIMIT 1`,
      [operacao.cliente_id, operacao.id, codigo, iso(relogio() - REALERTA_MS)]
    )
    return rowCount > 0 ? falhar(operacao, codigo, execucao) : falharComAlerta(operacao, codigo, execucao)
  }

  // Caixa comprovadamente ausente: desfaz a cobrança, ou só fecha se ela não mudou.
  async function desistir(operacao, codigo, execucao) {
    if (operacao.de === operacao.para) {
      return codigo === 'sem_licenca' ? falharAvisandoUmaVez(operacao, codigo, execucao) : falhar(operacao, codigo, execucao)
    }
    await mudarEstado(operacao, 'desfazendo', codigo)
    await alertar(operacao.id, codigo, execucao.log)
  }

  /**
   * Leva a quantidade paga de `origem` a `alvo`: `confirmado`, `recusado` (a quantidade gravada é `origem`),
   * `valor_mudou` (idem; o valor do `PUT` não seria o `valorEsperado`) ou `encerrada` (assinatura cancelada). Em dúvida, lança: decide a quantidade gravada, nunca só o código do erro.
   */
  async function levarQuantidade(operacao, { origem, alvo, valorEsperado, autor, ip }, { log, reservar }) {
    const ler = async () => {
      const estado = await lerEstado(pool, operacao.assinatura_id, operacao.cliente_id)
      if (!estado) throw new FalhaOperacao('erro_interno')
      return estado
    }
    if ((await ler()).estado === 'cancelada') return 'encerrada'
    if (origem === alvo) return 'confirmado'

    reservar(travaAlteracaoMs(ALTERACAO_TIMEOUT_MS))
    const { alterarQuantidadeContas } = criarServicoAssinaturas({ banco: pool, asaas, trava, filas, log })
    const { status, corpo } = await alterarQuantidadeContas({
      clienteId: operacao.cliente_id,
      assinaturaId: operacao.assinatura_id,
      tipo: operacao.tipo,
      quantidade: alvo,
      quantidadeEsperada: origem,
      valorEsperado,
      autor,
      ip,
      requestId: operacao.request_id
    })
    if (status === 200) return 'confirmado'
    if (status === 503) throw new FalhaOperacao('cobranca_indisponivel')
    if (corpo.erro === 'alteracao_em_andamento') throw new OperacaoAdiada('trava_ocupada')
    if (corpo.erro === 'alteracao_pendente') throw new FalhaOperacao('cobranca_pendente')

    const estado = await ler()
    if (estado.estado === 'cancelada') return 'encerrada'
    if (estado.pendente) throw new FalhaOperacao('cobranca_pendente')
    const atual = quantidadesAtuais(estado, retratoDoPedido(estado.itens))[operacao.tipo]
    if (atual === alvo) return 'confirmado'
    if (atual === origem) return corpo.erro === 'valor_mudou' ? 'valor_mudou' : 'recusado'
    throw new FalhaOperacao('cobranca_divergente', { alerta: true })
  }

  // Erro da Skymail que a repetição não resolve (o resto segue como falha ou adiamento).
  function definitivo(erro, etapa) {
    return erro instanceof ErroSkymail && !classificarErro(erro, etapa).repetivel
  }

  async function situacaoDaCaixa({ endereco }, { chamar, contexto }) {
    if (await chamar(1, () => ouNulo(adaptador.obterCaixa({ endereco }, contexto)))) return 'ativa'
    return (await chamar(1, () => ouNulo(adaptador.obterCaixaExcluida({ endereco }, contexto)))) ? 'lixeira' : 'ausente'
  }

  async function temLicenca({ tipo }, { chamar, contexto }) {
    const licenca = await chamar(1, () => adaptador.consultarLicenca(
      { clientId: config.skymailClientId, productId: config.skymailAccounttypes[tipo] }, contexto))
    return licenca.contratadas - licenca.emUso >= 1
  }

  async function prechecar(operacao, execucao) {
    const conta = await lerContaDoCliente(pool, operacao.cliente_id)
    if (conta?.estado !== 'ativa') return falhar(operacao, 'conta_indisponivel', execucao)
    const avaliacao = await avaliarCriacao(pool, { clienteId: operacao.cliente_id, tipo: operacao.tipo, operacao })
    if (avaliacao.recusa) {
      // A própria operação não conta: aqui, só uma alteração de assinatura `pendente`.
      if (avaliacao.recusa.corpo.erro === 'operacao_em_andamento') throw new FalhaOperacao('cobranca_pendente')
      return falhar(operacao, 'conta_indisponivel', execucao)
    }
    if (avaliacao.pedidoId !== operacao.pedido_id || avaliacao.assinaturaId !== operacao.assinatura_id) {
      return falhar(operacao, 'conta_indisponivel', execucao)
    }
    const { de, para, valorNovoCentavos } = avaliacao.previa
    if (de !== operacao.de || para !== operacao.para || valorNovoCentavos !== operacao.valor_esperado_centavos) {
      return falhar(operacao, 'valor_mudou', execucao)
    }
    let recusa = null
    try {
      if (await situacaoDaCaixa(operacao, execucao) !== 'ausente') recusa = 'caixa_existente'
      else if (!(await temLicenca(operacao, execucao))) recusa = 'sem_licenca'
    } catch (erro) {
      if (!definitivo(erro, 'licenca')) throw erro
      recusa = 'servico_recusou'
    }
    if (recusa === 'sem_licenca') return falharAvisandoUmaVez(operacao, recusa, execucao)
    if (recusa) return falhar(operacao, recusa, execucao)
    await mudarEstado(operacao, 'cobrando')
  }

  async function cobrar(operacao, execucao) {
    const resultado = await levarQuantidade(operacao, {
      origem: operacao.de,
      alvo: operacao.para,
      valorEsperado: operacao.valor_esperado_centavos,
      autor: { tipo: 'cliente', id: operacao.autor_id },
      ip: operacao.ip
    }, execucao)
    if (resultado === 'confirmado') return mudarEstado(operacao, 'criando_caixa')
    if (resultado === 'valor_mudou') return falhar(operacao, 'valor_mudou', execucao)
    if (resultado === 'encerrada') return falharComAlerta(operacao, 'assinatura_encerrada', execucao)
    return falharAvisandoUmaVez(operacao, 'cobranca_recusada', execucao)
  }

  async function desfazer(operacao, execucao) {
    const resultado = await levarQuantidade(operacao, {
      origem: operacao.para, alvo: operacao.de, autor: { tipo: 'sistema', id: operacao.id }, ip: null
    }, execucao)
    if (resultado === 'confirmado') return falhar(operacao, operacao.codigo, execucao)
    return falharComAlerta(operacao, resultado === 'encerrada' ? 'assinatura_encerrada' : 'cobranca_sem_caixa', execucao)
  }

  // Depois do POST, só a leitura decide: ativa → conclui (há cobrança); ausente → desfaz; em dúvida → segue aberta.
  async function decidirPorLeitura(operacao, codigo, execucao) {
    let situacao
    try {
      situacao = await situacaoDaCaixa(operacao, execucao)
    } catch (erro) {
      if (erro instanceof ErroSkymail) throw new FalhaOperacao('caixa_sem_leitura', { alerta: true })
      throw erro
    }
    if (situacao === 'lixeira') throw new FalhaOperacao('caixa_na_lixeira', { alerta: true })
    return situacao === 'ativa' ? concluir(operacao, execucao) : desistir(operacao, codigo, execucao)
  }

  async function criarCaixa(operacao, execucao) {
    const postEm = operacao.incerto_em ?? operacao.post_enviado_em
    if (postEm && relogio() - postEm.getTime() < ATRASO_INCERTO_MS) {
      throw new OperacaoAdiada('aguardando_incerto', { ate: postEm.getTime() + ATRASO_INCERTO_MS })
    }
    const conta = await lerContaDoCliente(pool, operacao.cliente_id)
    const assinatura = await lerEstado(pool, operacao.assinatura_id, operacao.cliente_id)
    const elegivel = conta?.estado === 'ativa' && assinatura?.estado === 'ativa' && assinatura.pedido_estado === 'ativo'

    if (operacao.post_enviado_em) {
      if (!elegivel) return decidirPorLeitura(operacao, 'conta_indisponivel', execucao)
      if (operacao.tentativas >= MAX_FALHAS_CRIACAO) return decidirPorLeitura(operacao, 'servico_indisponivel', execucao)
    } else {
      if (!elegivel) return desistir(operacao, 'conta_indisponivel', execucao)
      // Nada foi enviado: a Skymail fora não deixa o cliente cobrado sem caixa por tempo indefinido.
      if (operacao.tentativas >= MAX_FALHAS_CRIACAO) return desistir(operacao, 'servico_indisponivel', execucao)
      // Sem POST desta operação, a caixa que já existe é de outra origem.
      let situacao
      try {
        situacao = await situacaoDaCaixa(operacao, execucao)
      } catch (erro) {
        if (definitivo(erro, 'caixa')) return desistir(operacao, 'servico_recusou', execucao)
        throw erro
      }
      if (situacao !== 'ausente') return desistir(operacao, 'caixa_existente', execucao)
    }

    // Motivo para não criar, ou null com a caixa criada. `enviado`: houve POST, só a leitura decide.
    let motivo = null
    let enviado = operacao.post_enviado_em !== null
    const accounttype = config.skymailAccounttypes[operacao.tipo]
    const token = await trava.adquirir(accounttype, travaLicencaMs(config), 'provisionamento_licenca')
    if (!token) throw new OperacaoAdiada('trava_ocupada')
    try {
      if (!enviado) {
        if (!(await temLicenca(operacao, execucao))) motivo = 'sem_licenca'
        else {
          execucao.reservar(5 * orcamento)
          await marcarPost(operacao)
          enviado = true
        }
      }
      // Sem `sinal`: um prazo vencido depois do POST não pode sair como "sem efeito". A senha é descartada (CIT-82).
      if (!motivo) {
        await execucao.chamar(5, () => adaptador.criarCaixa(
          { endereco: operacao.endereco, senha: randomBytes(32).toString('base64url'), accounttype }, execucao.contexto))
      }
    } catch (erro) {
      // Resposta inválida na reconsulta depois do POST: o efeito é desconhecido, não uma recusa.
      const emDuvida = enviado && erro instanceof ErroSkymail && erro.tipo === 'resposta_invalida'
      if (emDuvida || !definitivo(erro, enviado ? 'caixa' : 'licenca')) {
        if (erro instanceof ErroSkymail && enviado) await marcarIncerto(operacao)
        throw erro
      }
      motivo = 'servico_recusou'
    } finally {
      await soltar(accounttype, token, 'provisionamento_licenca', operacao.id, execucao.log)
    }
    if (!motivo) return concluir(operacao, execucao)
    return enviado ? decidirPorLeitura(operacao, motivo, execucao) : desistir(operacao, motivo, execucao)
  }

  // Antes do POST: daí em diante, a caixa existente na Skymail é desta operação.
  async function marcarPost({ id }) {
    const { rowCount } = await pool.query(
      `UPDATE caixa_operacao SET post_enviado_em = $2::timestamptz
        WHERE id = $1 AND estado = 'criando_caixa' AND post_enviado_em IS NULL`,
      [id, iso()]
    )
    if (rowCount !== 1) throw new FalhaOperacao('erro_interno')
  }

  async function marcarIncerto({ id }) {
    await pool.query(`UPDATE caixa_operacao SET incerto_em = $2::timestamptz WHERE id = $1 AND estado = 'criando_caixa'`, [id, iso()])
  }

  // Transação final (`gravar(extra)`) sob a trava `inadimplencia` da conta: um ajuste em curso já leu a lista de caixas e
  // apagaria a marca sem ver a caixa que passa a `ativa`. `alvoDaMarca(conta)`: `disabled`, `active` ou null, sem marca (a
  // existente fica). Com marca, o ajuste é enfileirado já sem a trava.
  async function ativarCaixa(operacao, { log }, alvoDaMarca, gravar) {
    const conta = await lerContaDoCliente(pool, operacao.cliente_id)
    if (!conta) throw new FalhaOperacao('erro_interno')
    const token = await trava.adquirir(conta.id, TTL_INADIMPLENCIA_MS, 'inadimplencia')
    if (!token) throw new OperacaoAdiada('trava_ocupada')
    let alvo = null
    try {
      await gravar(async (cliente) => {
        alvo = alvoDaMarca(await lerConta(cliente, conta.id))
        if (!alvo) return
        await garantirEstadoConta(cliente, conta.id)
        await criarMarca(cliente, conta.id, alvo, iso())
      })
    } finally {
      await soltar(conta.id, token, 'inadimplencia', operacao.id, log)
    }
    if (!alvo || !config.inadimplenciaHabilitado) return
    try {
      await comPrazo(filas.jobs.add(JOB_INADIMPLENCIA, { contaId: conta.id },
        { jobId: `inadimplencia-${conta.id}`, removeOnComplete: true, removeOnFail: true }))
    } catch (erro) {
      log.warn({ erro: erro?.name, operacaoId: operacao.id }, 'ajuste da inadimplência não enfileirado; a varredura o retoma')
    }
  }

  const suspensaPorInadimplencia = (conta) => conta?.estado === 'suspensa' && conta.motivo_suspensao === 'inadimplencia'

  async function concluir(operacao, execucao) {
    await ativarCaixa(operacao, execucao, (conta) => (suspensaPorInadimplencia(conta) ? 'disabled' : null),
      (extra) => fechar(operacao, { sucesso: true }, extra))
    execucao.log.info({ operacaoId: operacao.id, plano: operacao.tipo }, 'caixa criada')
  }

  // --- Excluir (CIT-85) ---------------------------------------------------------------------------------------------

  async function gravarExclusao(operacao, { operacaoPara, codigo, caixaPara, resultado }, extra) {
    const fechada = operacaoPara === 'concluida' || operacaoPara === 'falhou'
    await emTransacao(pool, async (cliente) => {
      await cliente.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
      const daOperacao = await cliente.query(
        `UPDATE caixa_operacao SET estado = $3, codigo = $4, tentativas = 0, proxima_tentativa_em = $5::timestamptz,
                ip = CASE WHEN $6 THEN NULL ELSE ip END, concluida_em = CASE WHEN $6 THEN now() END
          WHERE id = $1 AND estado = $2`,
        [operacao.id, operacao.estado, operacaoPara, codigo ?? null, iso(), fechada]
      )
      if (daOperacao.rowCount !== 1) throw new FalhaOperacao('erro_interno')
      if (caixaPara) {
        const daCaixa = await cliente.query(
          `UPDATE caixa_adicional SET estado = $3, encerrada_em = CASE WHEN $3 = 'excluida' THEN now() END
            WHERE id = $1 AND cliente_id = $2 AND estado = 'excluindo'`,
          [operacao.caixa_id, operacao.cliente_id, caixaPara]
        )
        // Sem posse, a caixa pode ser de outro cliente: fica como está.
        if (daCaixa.rowCount !== 1 && codigo !== 'posse_divergente') throw new FalhaOperacao('erro_interno')
      }
      await extra?.(cliente)
      if (!resultado) return
      await registrarAuditoria(cliente, {
        autor: { tipo: 'cliente', id: operacao.autor_id },
        acao: 'caixa_excluida',
        alvo: { tipo: 'caixa', id: hmacCaixa(operacao.endereco, config.skymailLogSegredo) },
        resultado,
        ip: operacao.ip,
        requestId: operacao.request_id,
        detalhes: { plano: operacao.tipo, ...(codigo ? { codigo } : {}) }
      })
    })
  }

  // A caixa continua existindo: volta a `ativa` e segue o estado da conta, que pode ter mudado enquanto ela estava
  // `excluindo` (o ajuste da inadimplência só toca as ativas).
  async function devolverCaixa(operacao, codigo, execucao, { alerta = false } = {}) {
    if (alerta && !(await alertar(operacao.id, codigo, execucao.log))) throw new FalhaOperacao('erro_interno')
    await ativarCaixa(operacao, execucao,
      (conta) => (suspensaPorInadimplencia(conta) ? 'disabled' : conta?.estado === 'ativa' ? 'active' : null),
      (extra) => gravarExclusao(operacao, { operacaoPara: 'falhou', codigo, caixaPara: 'ativa', resultado: 'falha' }, extra))
    execucao.log.warn({ operacaoId: operacao.id, codigo }, 'caixa não excluída')
  }

  // Dono, pedido, assinatura, tamanho, estado e endereço (no domínio do pedido e nunca o titular), relidos do banco.
  async function temPosse(operacao) {
    const { rows: [linha] } = await pool.query(
      `SELECT c.endereco, d.nome AS dominio
         FROM caixa_operacao o
         JOIN caixa_adicional c ON c.id = o.caixa_id AND c.cliente_id = o.cliente_id AND c.pedido_id = o.pedido_id
         JOIN pedido p ON p.id = c.pedido_id AND p.cliente_id = o.cliente_id
         JOIN pedido_dominio d ON d.pedido_id = p.id AND d.papel = 'principal'
         JOIN assinatura a ON a.id = o.assinatura_id AND a.pedido_id = p.id AND a.cliente_id = o.cliente_id AND a.tipo = 'contas'
        WHERE o.id = $1 AND o.acao = 'excluir' AND o.estado = $2 AND c.estado = 'excluindo' AND c.tamanho = o.tipo`,
      [operacao.id, operacao.estado]
    )
    return linha?.endereco === operacao.endereco &&
      linha.endereco.endsWith(`@${normalizarDominio(linha.dominio)}`) && !linha.endereco.startsWith(`${LOCAL_TITULAR}@`)
  }

  // O valor no Asaas é o do banco? Só um "não" do Asaas recusa; fora ou sem acesso, a operação espera com a caixa intacta.
  async function valorConfere(asaasAssinaturaId, valorCentavos) {
    try {
      const lida = await asaas.consultarAssinatura(asaasAssinaturaId, { signal: AbortSignal.timeout(ALTERACAO_TIMEOUT_MS) })
      return lida.valorCentavos === valorCentavos
    } catch (erro) {
      if (erro instanceof ErroAsaas && (erro.tipo === 'assinatura_inativa' || erro.status === 404)) return false
      throw new FalhaOperacao('cobranca_indisponivel')
    }
  }

  // Nada é apagado antes de saber que a cobrança pode descer.
  async function prechecarExclusao(operacao, execucao) {
    if (!(await temPosse(operacao))) return devolverCaixa(operacao, 'posse_divergente', execucao, { alerta: true })
    const conta = await lerContaDoCliente(pool, operacao.cliente_id)
    if (conta?.estado !== 'ativa') return devolverCaixa(operacao, 'exclusao_indisponivel', execucao)
    const avaliacao = await avaliarExclusao(pool, { clienteId: operacao.cliente_id, caixaId: operacao.caixa_id, operacao })
    if (avaliacao.recusa) return devolverCaixa(operacao, 'posse_divergente', execucao, { alerta: true })
    if (avaliacao.bloqueio === 'cobranca_em_ajuste') throw new FalhaOperacao('cobranca_pendente')
    if (avaliacao.bloqueio) {
      return devolverCaixa(operacao, avaliacao.bloqueio, execucao, { alerta: avaliacao.bloqueio === 'exclusao_indisponivel' })
    }
    const { de, para, valorAtualCentavos, valorNovoCentavos } = avaliacao.previa
    if (avaliacao.assinaturaId !== operacao.assinatura_id || de !== operacao.de || para !== operacao.para ||
        valorNovoCentavos !== operacao.valor_esperado_centavos) {
      return devolverCaixa(operacao, 'valor_mudou', execucao)
    }
    execucao.reservar(ALTERACAO_TIMEOUT_MS)
    if (!(await valorConfere(avaliacao.asaasAssinaturaId, valorAtualCentavos))) {
      return devolverCaixa(operacao, 'cobranca_divergente', execucao, { alerta: true })
    }
    await mudarEstado(operacao, 'excluindo')
  }

  async function lerSituacaoNaExclusao(operacao, execucao, { alerta }) {
    try {
      return await situacaoDaCaixa(operacao, execucao)
    } catch (erro) {
      if (erro instanceof ErroSkymail) throw new FalhaOperacao('caixa_sem_leitura', { alerta })
      throw erro
    }
  }

  // Daqui em diante só a leitura decide: ausente → excluída; ativa → volta, se a Skymail recusou de vez ou falhou 8 vezes;
  // na lixeira, em dúvida ou ainda ativa depois de um DELETE aceito → segue excluindo e repete.
  async function excluirCaixa(operacao, execucao) {
    if (!(await temPosse(operacao))) throw new FalhaOperacao('posse_divergente', { alerta: true })
    // As falhas repetíveis esperam ao menos 1 min: nenhum DELETE anterior está em curso nesta leitura.
    if (operacao.tentativas >= MAX_FALHAS_EXCLUSAO) {
      const situacao = await lerSituacaoNaExclusao(operacao, execucao, { alerta: true })
      if (situacao === 'ativa') return devolverCaixa(operacao, 'servico_indisponivel', execucao, { alerta: true })
      if (situacao === 'ausente') return marcarExcluida(operacao, execucao)
    }
    let recusada = false
    try {
      // Reserva também as 2 da leitura.
      await execucao.chamar(5, () => adaptador.excluirCaixa({ endereco: operacao.endereco, definitiva: true }, execucao.contexto))
    } catch (erro) {
      if (!definitivo(erro, 'caixa')) throw erro
      recusada = true
    }
    const situacao = await lerSituacaoNaExclusao(operacao, execucao, { alerta: recusada })
    if (situacao === 'ausente') return marcarExcluida(operacao, execucao)
    if (situacao === 'ativa' && recusada) return devolverCaixa(operacao, 'servico_recusou', execucao, { alerta: true })
    throw new FalhaOperacao(situacao === 'lixeira' ? 'caixa_na_lixeira' : 'skymail_indisponivel', { alerta: recusada })
  }

  async function marcarExcluida(operacao, { log }) {
    await gravarExclusao(operacao, { operacaoPara: 'cobranca_pendente', caixaPara: 'excluida', resultado: 'sucesso' })
    log.info({ operacaoId: operacao.id, plano: operacao.tipo }, 'caixa excluída')
  }

  // A caixa já saiu: recusada, a redução segue aberta, com alerta já e a cada 24 h, até o valor descer ou a equipe dar a
  // baixa. Sem `valorEsperado`: reduzir nunca cobra a mais do que o cliente já paga.
  async function reduzirCobranca(operacao, execucao) {
    const resultado = await levarQuantidade(operacao, {
      origem: operacao.de, alvo: operacao.para, autor: { tipo: 'cliente', id: operacao.autor_id }, ip: operacao.ip
    }, execucao)
    if (resultado === 'recusado') throw new FalhaOperacao('cobranca_sem_caixa', { alerta: true })
    const codigo = resultado === 'encerrada' ? 'assinatura_encerrada' : null
    if (codigo && !(await alertar(operacao.id, codigo, execucao.log))) throw new FalhaOperacao('erro_interno')
    await gravarExclusao(operacao, { operacaoPara: 'concluida', codigo })
  }

  const passos = {
    criar: { pendente: prechecar, cobrando: cobrar, criando_caixa: criarCaixa, desfazendo: desfazer },
    excluir: { pendente: prechecarExclusao, excluindo: excluirCaixa, cobranca_pendente: reduzirCobranca }
  }
  return executarOperacao
}
