// Prévia e pedido de exclusão de uma caixa adicional pelo painel (CIT-85). Como na criação, a API só avalia e grava numa
// transação curta; quem apaga e reduz a cobrança é o worker (`operacao.js`). O endereço nunca vai a log nem à fila.
import { registrarEvento } from '../eventos/servico.js'
import { comPrazo } from '../fila/prazo.js'
import { reautenticar } from '../painel/reautenticacao.js'
import { LIMITES } from '../precos/tabela.js'
import { emTransacao } from '../provisionamento/job.js'
import { avaliarExclusao } from './calculo.js'
import { opcoesDoJob } from './laco.js'
import { JOB_CAIXA_OPERACAO } from './vocabulario.js'

const STATEMENT_TIMEOUT_MS = 1500
const LOCK_TIMEOUT_MS = 1000

const resposta = (status, corpo) => ({ status, corpo })
const indisponivel = () => resposta(503, { erro: 'caixas_indisponiveis' })

function corpoDaPrevia({ caixa: { tamanho }, ciclo, previa, bloqueio }) {
  const comum = { acao: 'excluir', tamanho, minimo: LIMITES.minimoPorTipo[tamanho] }
  return bloqueio ? { ...comum, bloqueio } : { ...comum, ciclo, ...previa }
}

const corpoDoBloqueio = (avaliacao) => ({ erro: 'exclusao_bloqueada', motivo: avaliacao.bloqueio, minimo: corpoDaPrevia(avaliacao).minimo })

// Mais caixas do que contas pagas é erro anterior, que só a equipe resolve: um alerta por conta e por dia (`jobId`).
async function avisarDivergencia(avaliacao, { conta, filas, log }) {
  if (!avaliacao?.divergente) return
  log.error({ contaId: conta.id, codigo: 'contas_divergentes' }, 'conta com mais caixas do que contas pagas')
  try {
    await comPrazo(filas.alertas.add('contas_divergentes', { tipo: 'contas_divergentes', contaId: conta.id },
      { jobId: `alerta-contas_divergentes-${conta.id}-${new Date().toISOString().slice(0, 10)}` }))
  } catch (erro) {
    log.error({ erro: erro?.name, contaId: conta.id }, 'alerta de contas divergentes não enfileirado')
  }
}

/** `GET /api/painel/caixas/previa?acao=excluir&caixa=` → `{ status, corpo }`: os valores ou `bloqueio`. */
export async function preverExclusao({ banco, filas, conta, caixaId, log }) {
  try {
    const avaliacao = await avaliarExclusao(banco, { clienteId: conta.cliente_id, caixaId })
    await avisarDivergencia(avaliacao, { conta, filas, log })
    return avaliacao.recusa ?? resposta(200, corpoDaPrevia(avaliacao))
  } catch (erro) {
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha na prévia da exclusão da caixa')
    return indisponivel()
  }
}

// Desfaz a transação e leva a resposta.
class Recusa extends Error {
  constructor(saida) {
    super('exclusão recusada')
    this.saida = saida
  }
}

/**
 * `POST /api/painel/caixas/:id/exclusao` → `{ status, corpo }`, ou `{}` com a resposta já enviada. `conta`, `ip` e
 * `requestId`: só da sessão e do request. `verificarSenha`, `consumirFalha` e `zerarFalhas`: ver `reautenticar`.
 */
export async function solicitarExclusaoDeCaixa({
  banco, filas, conta, caixaId, corpo: { confirmacao, valorEsperado, senhaAtual }, verificarSenha, consumirFalha,
  zerarFalhas, ip, requestId, log
}) {
  const recusaDaSenha = await reautenticar({
    banco, conta, senhaAtual, verificarSenha, consumirFalha, zerarFalhas, log, acao: 'na exclusão da caixa'
  })
  if (recusaDaSenha) return recusaDaSenha
  let operacaoId
  let avaliacao
  try {
    operacaoId = await emTransacao(banco, async (cliente) => {
      await cliente.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
      avaliacao = await avaliarExclusao(cliente, { clienteId: conta.cliente_id, caixaId })
      if (avaliacao.recusa) throw new Recusa(avaliacao.recusa)
      const { caixa, pedidoId, assinaturaId, previa, bloqueio } = avaliacao
      if (confirmacao.trim().toLowerCase() !== caixa.endereco) throw new Recusa(resposta(400, { erro: 'confirmacao_invalida' }))
      if (bloqueio) throw new Recusa(resposta(422, corpoDoBloqueio(avaliacao)))
      if (previa.valorNovoCentavos !== valorEsperado) {
        throw new Recusa(resposta(409, { erro: 'valor_mudou', previa: corpoDaPrevia(avaliacao) }))
      }
      const emAjuste = new Recusa(resposta(422, corpoDoBloqueio({ caixa, bloqueio: 'cobranca_em_ajuste' })))
      const { rowCount } = await cliente.query(
        `UPDATE caixa_adicional SET estado = 'excluindo' WHERE id = $1 AND cliente_id = $2 AND estado = 'ativa'`,
        [caixa.id, conta.cliente_id]
      )
      if (rowCount !== 1) throw emAjuste
      // Corrida entre dois pedidos do mesmo cliente: o índice da operação aberta deixa só um.
      const { rows: [operacao] } = await cliente.query(
        `INSERT INTO caixa_operacao (cliente_id, pedido_id, assinatura_id, caixa_id, acao, tipo, de, para,
                                     valor_esperado_centavos, autor_id, ip, request_id)
         VALUES ($1, $2, $3, $4, 'excluir', $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT DO NOTHING RETURNING id`,
        [conta.cliente_id, pedidoId, assinaturaId, caixa.id, caixa.tamanho, previa.de, previa.para, valorEsperado,
          conta.id, ip, requestId]
      )
      if (!operacao) throw emAjuste
      // O e-mail ao titular (`email_caixa_exclusao_solicitada`) sai deste evento.
      await registrarEvento(cliente, {
        nome: 'caixa_exclusao_solicitada',
        agregado: { tipo: 'conta_titular', id: conta.id },
        chaveIdempotencia: `caixa_exclusao_solicitada-${operacao.id}`,
        payload: { contaId: conta.id, operacaoId: operacao.id },
        requestId
      })
      return operacao.id
    })
  } catch (erro) {
    if (erro instanceof Recusa) {
      await avisarDivergencia(avaliacao, { conta, filas, log })
      return erro.saida
    }
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao gravar a exclusão da caixa')
    return indisponivel()
  }
  try {
    await comPrazo(filas.jobs.add(JOB_CAIXA_OPERACAO, { operacaoId }, opcoesDoJob(operacaoId)))
  } catch (erro) {
    log.warn({ erro: erro?.name, operacaoId }, 'operação de caixa não enfileirada; o laço do worker a retoma')
  }
  return resposta(202, { estado: 'excluindo' })
}
