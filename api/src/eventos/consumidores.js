// Consumidores de eventos de domínio (ADR 0005; CIT-166). Cada consumidor recebe o
// evento num job próprio (`name = <consumidor>`, `jobId = <consumidor>-<eventoId>`) e
// é idempotente: a marca em `evento_processado` e o efeito no banco vão na mesma
// transação. Efeito externo (e-mail, Skymail) não é transacional: consultar antes de criar (a
// Skymail vai num job próprio, `provisionar_pedido`, CIT-68).
import { UnrecoverableError } from 'bullmq'
import { criarAlertaEstorno } from '../asaas/consumidor-alerta-estorno.js'
import { tarefaRegistroDominio } from '../dominios/consumidor-tarefa-registro.js'
import { emailCaixaExclusaoSolicitada } from '../email/consumidor-caixa-exclusao.js'
import { emailCancelamentoData } from '../email/consumidor-cancelamento-data.js'
import { emailCancelamentoSolicitado } from '../email/consumidor-cancelamento-solicitado.js'
import { emailCompraConfirmada } from '../email/consumidor-compra-confirmada.js'
import { emailContaAtivada } from '../email/consumidor-conta-ativada.js'
import { emailDnsInstrucoes, emailDominioVerificado } from '../email/consumidor-dns.js'
import { emailDefinicaoSenha } from '../email/consumidor-definicao-senha.js'
import { emailExclusaoSolicitada } from '../email/consumidor-exclusao-solicitada.js'
import { emailContaReativada, emailContaSuspensa } from '../email/consumidor-inadimplencia.js'
import { handlersPadrao } from '../fila/worker.js'
import { criarConsumidoresDns } from '../dns/consumidor.js'
import { criarConsumidoresAddons } from '../addons/consumidor.js'
import { criarConsumidoresInadimplencia } from '../inadimplencia/consumidor.js'
import { criarAlertaCancelamento } from '../painel/consumidor-alerta-cancelamento.js'
import { criarAlertaExclusao, criarAlertaExclusaoAprovada } from '../painel/consumidor-alerta-exclusao.js'
import { criarConsumidoresProvisionamento } from '../provisionamento/consumidor.js'
import { senhaPrimeiroAcesso } from '../senhas/consumidor-primeiro-acesso.js'
import { buscarEvento, marcarProcessado } from './repositorio.js'
import { NOMES_EVENTOS } from './vocabulario.js'

// Sem hífen: é o separador do `jobId`. Mesmo formato do CHECK de `evento_processado`.
const NOME_CONSUMIDOR = /^[a-z][a-z0-9_]{0,47}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Registro dos consumidores: `{ <consumidor>: { eventos: [<nome>...], tratar } }`, com
 * `tratar: async ({ cliente, evento, log }) => {}`. `cliente` é o da transação que grava
 * a marca; `evento` é a linha de `evento`. `email_compra_confirmada` (CIT-66) consome
 * `pedido_pago` e `tarefa_registro_dominio` (CIT-77), `dominio_pago`; os demais de negócio
 * chegam com as próximas histórias.
 */
export const consumidoresPadrao = Object.freeze({
  email_compra_confirmada: emailCompraConfirmada,
  tarefa_registro_dominio: tarefaRegistroDominio
})

/**
 * Consumidores do processo: os padrão e, com `PAINEL_HABILITADO`, `senha_primeiro_acesso`
 * (CIT-71), que cria a solicitação de primeiro acesso a cada `conta_titular_criada`, e
 * `email_definicao_senha` (CIT-72), que pede o e-mail do link a cada
 * `definicao_senha_solicitada`, e `email_cancelamento_solicitado` (CIT-89), que pede o
 * e-mail ao titular a cada `cancelamento_solicitado`, e `email_cancelamento_data` (CIT-289), que
 * pede o e-mail da data calculada a cada `cancelamento_data_calculada`, e `email_exclusao_solicitada` (CIT-101), que
 * pede o e-mail de recebimento a cada `exclusao_dados_solicitada`, e `email_caixa_exclusao_solicitada` (CIT-85), que avisa o
 * titular a cada `caixa_exclusao_solicitada` (os quatro não usam fila
 * própria: independem de `filas`); com a flag **e** `filas` (as do publicador), `alerta_cancelamento` (CIT-88), que
 * avisa a equipe a cada `cancelamento_solicitado`, e `alerta_exclusao` (CIT-101), a cada `exclusao_dados_solicitada`. Desligada, nenhum deles. Só
 * com `filas`, sem depender de flag, `alerta_exclusao_aprovada` (CIT-382), a cada `exclusao_dados_aprovada`: a aprovação sai
 * da CLI ou do banco mesmo com o painel desligado; e `alerta_estorno` (CIT-481), a cada `estorno_sinalizado` do webhook. Com
 * `servicoEmailHabilitado` (`CITMAIL_SERVICO_EMAIL_HABILITADO`) **e** `filas`, `provisionamento_conta`,
 * `provisionamento_titular` (CIT-68), `provisionamento_dominio` (CIT-472) e `provisionamento_liberado` (CIT-481), que enfileiram o provisionamento na Skymail; com ela, `dnsHabilitado`
 * (`CITMAIL_DNS_HABILITADO`) **e** `filas`, `dns_dominio` (CIT-333), que enfileira o DNS e o DKIM do domínio a
 * cada `conta_ativada`. Com `dnsHabilitado`, `email_dns_instrucoes` (`dns_processado`) e
 * `email_dominio_verificado` (`dominio_verificado`) (CIT-75): a condição é só a flag que produz os
 * eventos, porque o publicador marca como publicado o evento sem consumidor (o e-mail se perderia sem
 * linha em `email_envio`); `servicoEmailHabilitado` já é exigida pela config com o DNS, e
 * `dnsVerificacaoHabilitado` é redundante (`dominio_verificado` só nasce com ela). Sem fila própria:
 * independem de `filas` e do painel (sem `painelUrlBase`, o e-mail sai sem link). Com `inadimplenciaHabilitado`
 * (`CITMAIL_INADIMPLENCIA_HABILITADO`) **e** `filas`, `inadimplencia_vencida` (`cobranca_vencida`) e
 * `inadimplencia_paga` (`cobranca_paga`) (CIT-79): a flag exige `WEBHOOK_ASAAS_HABILITADO`, que produz os dois
 * eventos (mesma regra da 75: a condição é a flag que produz os eventos consumidos). Com `inadimplenciaHabilitado`,
 * mesmo sem `filas`, `email_conta_suspensa` (`conta_suspensa`) e `email_conta_reativada` (`conta_reativada`)
 * (CIT-80): sem fila própria e sem depender do painel, pela mesma regra. Com `servicoEmailHabilitado`, mesmo sem
 * `filas`, `email_conta_ativada` (`conta_ativada`) (CIT-227): a flag é a que produz o evento (o job do provisionamento),
 * senão o publicador o marcaria como publicado sem linha em `email_envio`.
 * Com `addonsHabilitado` (`CITMAIL_ADDONS_HABILITADO`) **e** `filas`, `addons_conta` (CIT-76), que registra o estado dos add-ons a cada `conta_ativada`.
 */
export function consumidoresDoAmbiente({
  painelHabilitado, filas, servicoEmailHabilitado = false, dnsHabilitado = false, inadimplenciaHabilitado = false,
  addonsHabilitado = false
}) {
  const comInadimplencia = inadimplenciaHabilitado && Boolean(filas)
  if (!painelHabilitado && !dnsHabilitado && !inadimplenciaHabilitado && !addonsHabilitado && !servicoEmailHabilitado && !filas) return consumidoresPadrao
  return Object.freeze({
    ...consumidoresPadrao,
    ...(painelHabilitado
      ? {
        senha_primeiro_acesso: senhaPrimeiroAcesso,
        email_definicao_senha: emailDefinicaoSenha,
        email_cancelamento_solicitado: emailCancelamentoSolicitado,
        email_cancelamento_data: emailCancelamentoData,
        email_exclusao_solicitada: emailExclusaoSolicitada,
        email_caixa_exclusao_solicitada: emailCaixaExclusaoSolicitada,
        ...(filas
          ? {
            alerta_cancelamento: criarAlertaCancelamento({ filas }),
            alerta_exclusao: criarAlertaExclusao({ filas })
          }
          : {})
      }
      : {}),
    ...(filas
      ? { alerta_exclusao_aprovada: criarAlertaExclusaoAprovada({ filas }), alerta_estorno: criarAlertaEstorno({ filas }) }
      : {}),
    ...(servicoEmailHabilitado ? { email_conta_ativada: emailContaAtivada } : {}),
    ...(servicoEmailHabilitado && filas ? criarConsumidoresProvisionamento({ filas }) : {}),
    ...(servicoEmailHabilitado && dnsHabilitado && filas ? criarConsumidoresDns({ filas }) : {}),
    ...(dnsHabilitado ? { email_dns_instrucoes: emailDnsInstrucoes, email_dominio_verificado: emailDominioVerificado } : {}),
    ...(addonsHabilitado && filas ? criarConsumidoresAddons({ filas }) : {}),
    ...(comInadimplencia ? criarConsumidoresInadimplencia({ filas }) : {}),
    ...(inadimplenciaHabilitado ? { email_conta_suspensa: emailContaSuspensa, email_conta_reativada: emailContaReativada } : {})
  })
}

function invalido(motivo) {
  return new TypeError(`consumidores: ${motivo}`)
}

/**
 * Confere o registro de consumidores e lança TypeError no primeiro problema: nome fora
 * do formato, `eventos` vazio ou com nome fora do vocabulário, `tratar` ausente.
 */
export function validarConsumidores(consumidores) {
  if (typeof consumidores !== 'object' || consumidores === null || Array.isArray(consumidores)) {
    throw invalido('registro inválido')
  }
  for (const [nome, consumidor] of Object.entries(consumidores)) {
    if (!NOME_CONSUMIDOR.test(nome)) throw invalido(`nome inválido: ${nome.slice(0, 64)}`)
    const eventos = consumidor?.eventos
    if (!Array.isArray(eventos) || eventos.length === 0) throw invalido(`${nome}: eventos vazio`)
    if (!eventos.every((evento) => NOMES_EVENTOS.includes(evento))) {
      throw invalido(`${nome}: evento fora da lista`)
    }
    if (typeof consumidor.tratar !== 'function') throw invalido(`${nome}: tratar ausente`)
  }
}

/**
 * Processa um evento para um consumidor, uma vez só: `BEGIN`, lê o evento, grava a
 * marca em `evento_processado` e roda `tratar` no mesmo cliente; `COMMIT`. Marca já
 * gravada → `evento já processado`, sem `tratar`. `eventoId` fora do formato UUID ou
 * evento inexistente → `UnrecoverableError` (o job vai a `failed` sem novas
 * tentativas). Outro erro → `ROLLBACK` (a marca não fica) e relança (nova tentativa).
 * `tratar` não pode engolir erro SQL (try/catch em volta de query) nem emitir
 * `COMMIT`/`ROLLBACK` próprio: a transação é deste processamento; transação abortada
 * no `COMMIT` vira erro recuperável e a fila tenta de novo.
 */
export async function processarEvento({ pool, consumidor, tratar, log }, { eventoId } = {}) {
  if (typeof eventoId !== 'string' || !UUID.test(eventoId)) {
    throw new UnrecoverableError('eventoId inválido')
  }
  const cliente = await pool.connect()
  let erroDoCliente
  try {
    await cliente.query('BEGIN')
    const evento = await buscarEvento(cliente, eventoId)
    if (!evento) throw new UnrecoverableError('evento inexistente')
    let marcado
    try {
      marcado = await marcarProcessado(cliente, consumidor, eventoId)
    } catch (err) {
      // Evento apagado entre o SELECT e o INSERT.
      if (err?.code === '23503') throw new UnrecoverableError('evento inexistente')
      throw err
    }
    if (!marcado) {
      await cliente.query('COMMIT')
      log.info({ eventoId, consumidor }, 'evento já processado')
      return
    }
    await tratar({ cliente, evento, log })
    // Transação abortada (`tratar` engoliu erro SQL): o COMMIT vira ROLLBACK sem lançar.
    const fim = await cliente.query('COMMIT')
    if (fim.command === 'ROLLBACK') throw new Error('transação do consumidor abortada')
  } catch (err) {
    try {
      await cliente.query('ROLLBACK')
    } catch (erroRollback) {
      // Cliente em estado incerto: descartado do pool no release.
      erroDoCliente = erroRollback
    }
    throw err
  } finally {
    cliente.release(erroDoCliente)
  }
}

/**
 * Monta os handlers da fila `jobs`, um por consumidor (`criarWorkers({ handlers })`).
 * Lança na criação se o registro for inválido ou se um consumidor tiver o nome de um
 * handler de `handlersPadrao`.
 */
export function criarHandlersDeConsumidores({ pool, consumidores = consumidoresPadrao }) {
  validarConsumidores(consumidores)
  const handlers = {}
  for (const [consumidor, { tratar }] of Object.entries(consumidores)) {
    if (Object.hasOwn(handlersPadrao, consumidor)) {
      throw invalido(`${consumidor}: nome já usado por outro job`)
    }
    handlers[consumidor] = ({ log }, dados) => processarEvento({ pool, consumidor, tratar, log }, dados)
  }
  return handlers
}
