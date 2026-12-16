// Prévia e pedido de criação de uma caixa adicional pelo painel (CIT-84). A API só calcula e grava `caixa_adicional` e
// `caixa_operacao` numa transação curta; quem cobra e cria é o worker (`operacao.js`). Fila fora: o laço do worker acha a
// operação pelo banco. Endereço nunca vai a log nem à fila.
import { comPrazo } from '../fila/prazo.js'
import { LOCAL_TITULAR } from '../provisionamento/job.js'
import { reautenticar } from '../painel/reautenticacao.js'
import { LIMITES } from '../precos/tabela.js'
import { avaliarCriacao, precosUnitarios } from './calculo.js'
import { opcoesDoJob } from './laco.js'
import { JOB_CAIXA_OPERACAO, LOCAIS_RESERVADOS } from './vocabulario.js'

// O mesmo padrão está em `assets/painel.js`.
export const LOCAL_CAIXA = /^(?!.*\.\.)[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/
const STATEMENT_TIMEOUT_MS = 1500
const LOCK_TIMEOUT_MS = 1000

const resposta = (status, corpo) => ({ status, corpo })
const indisponivel = () => resposta(503, { erro: 'caixas_indisponiveis' })

function corpoDaPrevia(tamanho, { ciclo, previa }) {
  return { acao: 'criar', tamanho, ciclo, ...previa, minimo: LIMITES.minimoPorTipo[tamanho] }
}

/** Dados do formulário no `GET /caixas`: `{ dominio, ciclo, precos }` do único pedido ativo, ou null. */
export function dadosDeCriacao(titulares) {
  const [titular] = titulares
  if (titulares.length !== 1 || !titular.caixa) return null
  return { dominio: titular.dominio, ciclo: titular.ciclo, precos: precosUnitarios(titular.ciclo) }
}

/** `GET /api/painel/caixas/previa?acao=criar&tamanho=` → `{ status, corpo }`. */
export async function preverCriacao({ banco, conta, tamanho, log }) {
  try {
    const avaliacao = await avaliarCriacao(banco, { clienteId: conta.cliente_id, tipo: tamanho })
    return avaliacao.recusa ?? resposta(200, corpoDaPrevia(tamanho, avaliacao))
  } catch (erro) {
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha na prévia da caixa')
    return indisponivel()
  }
}

/**
 * `POST /api/painel/caixas` → `{ status, corpo }`, ou `{}` com a resposta já enviada. `conta`, `ip` e `requestId`: só da
 * sessão e do request. `verificarSenha`, `consumirFalha` e `zerarFalhas`: ver `reautenticar`.
 */
export async function solicitarCriacao({
  banco, filas, conta, corpo: { local, tamanho, valorEsperado, senhaAtual }, verificarSenha, consumirFalha, zerarFalhas,
  ip, requestId, log
}) {
  if (!LOCAL_CAIXA.test(local)) return resposta(400, { erro: 'dados_invalidos', campos: ['local'] })
  if (LOCAIS_RESERVADOS.includes(local)) return resposta(400, { erro: 'nome_reservado' })
  if (local === LOCAL_TITULAR) return resposta(409, { erro: 'caixa_existente' })
  const recusaDaSenha = await reautenticar({
    banco, conta, senhaAtual, verificarSenha, consumirFalha, zerarFalhas, log, acao: 'na criação da caixa'
  })
  if (recusaDaSenha) return recusaDaSenha
  let conexao
  let erroDaConexao
  let operacaoId
  try {
    conexao = await banco.connect()
    const recusar = async (recusa) => {
      await conexao.query('ROLLBACK')
      return recusa
    }
    await conexao.query('BEGIN')
    await conexao.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
    const avaliacao = await avaliarCriacao(conexao, { clienteId: conta.cliente_id, tipo: tamanho })
    if (avaliacao.recusa) return await recusar(avaliacao.recusa)
    const { previa, pedidoId, assinaturaId, dominio } = avaliacao
    // Endereço em uso antes de `valor_mudou`: o cliente corrige o nome uma vez só.
    const { rows: [caixa] } = await conexao.query(
      `INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING RETURNING id`,
      [conta.cliente_id, pedidoId, `${local}@${dominio}`, tamanho]
    )
    if (!caixa) return await recusar(resposta(409, { erro: 'caixa_existente' }))
    if (previa.valorNovoCentavos !== valorEsperado) {
      return await recusar(resposta(409, { erro: 'valor_mudou', previa: corpoDaPrevia(tamanho, avaliacao) }))
    }
    const { rows: [operacao] } = await conexao.query(
      `INSERT INTO caixa_operacao (cliente_id, pedido_id, assinatura_id, caixa_id, acao, tipo, de, para,
                                   valor_esperado_centavos, autor_id, ip, request_id)
       VALUES ($1, $2, $3, $4, 'criar', $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [conta.cliente_id, pedidoId, assinaturaId, caixa.id, tamanho, previa.de, previa.para, valorEsperado,
        conta.id, ip, requestId]
    )
    const fim = await conexao.query('COMMIT')
    if (fim.command === 'ROLLBACK') throw new Error('transação da caixa abortada')
    operacaoId = operacao.id
  } catch (erro) {
    if (conexao) {
      try {
        await conexao.query('ROLLBACK')
      } catch (erroRollback) {
        erroDaConexao = erroRollback
      }
    }
    // Corrida entre dois pedidos do mesmo cliente: o índice da operação aberta deixa só um.
    if (erro?.code === '23505' && erro.constraint === 'caixa_operacao_aberta_idx') {
      return resposta(409, { erro: 'operacao_em_andamento' })
    }
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao gravar a criação da caixa')
    return indisponivel()
  } finally {
    conexao?.release(erroDaConexao)
  }
  try {
    await comPrazo(filas.jobs.add(JOB_CAIXA_OPERACAO, { operacaoId }, opcoesDoJob(operacaoId)))
  } catch (erro) {
    log.warn({ erro: erro?.name, operacaoId }, 'operação de caixa não enfileirada; o laço do worker a retoma')
  }
  return resposta(202, { estado: 'criando' })
}
