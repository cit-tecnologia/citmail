// Dados cadastrais do titular no painel (CIT-87, ADR 0008; E5-H9): leitura e alteração do
// nome e do telefone do cliente da conta da sessão (`cliente_id` do banco). E-mail (o da
// conta) e documento (mascarado, ADR 0013 item 8) só para leitura. A alteração confere o
// cadastro no Asaas e o atualiza antes do banco, sem transação aberta durante o Asaas
// (ADR 0014, decisão 5): leitura curta → trava por cliente no Redis → GET e PUT no Asaas
// com prazo único → transação curta com compare-and-set e auditoria. Log só com códigos.
import { ErroAsaas } from '../asaas/cliente.js'
import { nomeNovoValido, normalizarNome, normalizarTelefone, telefoneValido } from './contato.js'

export const DADOS_TIMEOUT_MS = 8000
// Folga da trava sobre o prazo do Asaas: cobre a transação curta do fim.
const FOLGA_TRAVA_MS = 5000
// Prazo de cada comando da transação curta, menor que a folga da trava.
const STATEMENT_TIMEOUT_MS = 3000

/**
 * CPF: `***.456.789-**` (só os 6 dígitos do meio). CNPJ (numérico ou alfanumérico) inteiro e
 * formatado: `11.222.333/0001-81`.
 */
export function mascararDocumento(documento) {
  if (documento.length === 11) return `***.${documento.slice(3, 6)}.${documento.slice(6, 9)}-**`
  return `${documento.slice(0, 2)}.${documento.slice(2, 5)}.${documento.slice(5, 8)}/${documento.slice(8, 12)}-${documento.slice(12)}`
}

function corpoDados(cliente, email) {
  return {
    nome: cliente.nome,
    telefone: cliente.telefone,
    email,
    documento: mascararDocumento(cliente.documento),
    tipo_pessoa: cliente.tipo_pessoa
  }
}

async function lerCliente(banco, clienteId) {
  const { rows } = await banco.query(
    `SELECT id, nome, telefone, documento, tipo_pessoa, asaas_cliente_id, asaas_contato_confere, anonimizado_em
       FROM cliente WHERE id = $1`,
    [clienteId]
  )
  if (!rows[0]) throw new Error('cliente da conta ausente')
  return rows[0]
}

/** Corpo de `GET /api/painel/dados`. Falha do banco propaga (a rota responde 503). */
export async function lerDados({ banco, conta }) {
  return corpoDados(await lerCliente(banco, conta.cliente_id), conta.email)
}

// Desfecho da alteração: `{ status, corpo }`; o log (só códigos) fica aqui.
const resposta = (status, corpo) => ({ status, corpo })
const emConferencia = () => resposta(409, { erro: 'cadastro_em_conferencia' })
const emAlteracao = () => resposta(409, { erro: 'cadastro_em_alteracao' })
const asaasIndisponivel = () => resposta(503, { erro: 'asaas_indisponivel' })
const dadosIndisponiveis = () => resposta(503, { erro: 'dados_indisponiveis' })

// Conferência do cadastro do Asaas: só o que este sistema criou (`cliente:<id>`), com as
// notificações desligadas e não removido. Divergente ou 404 → 409; o resto → 503.
async function conferirNoAsaas({ asaas, cliente, signal, log }) {
  let achado
  try {
    achado = await asaas.buscarClientePorId(cliente.asaas_cliente_id, { signal })
  } catch (erro) {
    if (erro instanceof ErroAsaas && erro.tipo === 'nao_encontrado') {
      log.warn({ codigo: 'cliente_asaas_ausente' }, 'cadastro do asaas em conferência')
      return emConferencia()
    }
    log.warn({ codigo: 'asaas_indisponivel', tipo: erro?.tipo ?? erro?.name, statusAsaas: erro?.status }, 'asaas indisponível nos dados')
    return asaasIndisponivel()
  }
  if (achado.externalReference !== `cliente:${cliente.id}` || achado.notificationDisabled !== true || achado.deleted === true) {
    log.warn({ codigo: 'cadastro_asaas_divergente' }, 'cadastro do asaas em conferência')
    return emConferencia()
  }
  return null
}

async function atualizarNoAsaas({ asaas, cliente, novo, signal, log }) {
  try {
    await asaas.atualizarContatoCliente(cliente.asaas_cliente_id, novo, { signal })
    return null
  } catch (erro) {
    if (erro instanceof ErroAsaas && erro.status === 400) {
      log.info({ codigo: 'telefone_recusado_asaas', statusAsaas: 400 }, 'asaas recusou o contato')
      return resposta(400, { erro: 'dados_invalidos', campos: ['telefone'] })
    }
    log.warn({ codigo: 'asaas_indisponivel', tipo: erro?.tipo ?? erro?.name, statusAsaas: erro?.status }, 'asaas indisponível nos dados')
    return asaasIndisponivel()
  }
}

// Compare-and-set: só grava se a linha ainda tem os valores lidos, segue conferida e não foi
// anonimizada, com o mesmo cliente do Asaas. 0 linhas → 409 sem auditoria. Falha do banco ou da auditoria → 503.
async function gravar({ banco, auditoria, cliente, novo, campos, conta, ip, requestId, log }) {
  let conexao
  let erroDaConexao
  try {
    conexao = await banco.connect()
    await conexao.query('BEGIN')
    // Abaixo da folga da trava: a transação termina antes de a trava vencer.
    await conexao.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`)
    const { rowCount } = await conexao.query(
      `UPDATE cliente SET nome = $2, telefone = $3
        WHERE id = $1 AND nome = $4 AND telefone = $5 AND asaas_cliente_id = $6
          AND asaas_contato_confere AND anonimizado_em IS NULL
        RETURNING id`,
      [cliente.id, novo.nome, novo.telefone, cliente.nome, cliente.telefone, cliente.asaas_cliente_id]
    )
    if (rowCount !== 1) {
      await conexao.query('ROLLBACK')
      log.warn({ codigo: 'cas_sem_linha' }, 'cadastro alterado durante a alteração')
      return emAlteracao()
    }
    await auditoria(conexao, {
      autor: { tipo: 'cliente', id: conta.id },
      acao: 'cadastro_alterado',
      alvo: { tipo: 'cliente', id: cliente.id },
      resultado: 'sucesso',
      ip,
      requestId,
      detalhes: { campos }
    })
    await conexao.query('COMMIT')
    return null
  } catch (erro) {
    if (conexao) {
      try {
        await conexao.query('ROLLBACK')
      } catch (erroRollback) {
        // Conexão em estado incerto: descartada do pool no release.
        erroDaConexao = erroRollback
      }
    }
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao gravar os dados cadastrais')
    return dadosIndisponiveis()
  } finally {
    conexao?.release(erroDaConexao)
  }
}

/**
 * Alteração de `POST /api/painel/dados`. `conta` é a da sessão; `corpo` já passou pelo
 * schema (`{ nome, telefone }`). Devolve `{ status, corpo }`. `auditoria(executor, dados)` é
 * chamada com a conexão da transação. A trava é liberada em todo desfecho que a adquiriu.
 */
// Leitura e decisão sobre o cliente lido: anonimizado ou sem conferência → 409; nome igual ao
// gravado depois de normalizar (o gravado pode não estar em NFC) fica como está e não é
// validado; inválido → 400. Devolve `{ recusa }` ou `{ cliente, novo, campos }`.
async function avaliar({ banco, conta, corpo, log }) {
  let cliente
  try {
    cliente = await lerCliente(banco, conta.cliente_id)
  } catch (erro) {
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao ler os dados cadastrais')
    return { recusa: dadosIndisponiveis() }
  }
  if (cliente.anonimizado_em) return { recusa: resposta(409, { erro: 'cadastro_anonimizado' }) }
  if (!cliente.asaas_contato_confere || !cliente.asaas_cliente_id) {
    log.info({ codigo: 'cadastro_nao_conferido' }, 'cadastro do asaas em conferência')
    return { recusa: emConferencia() }
  }

  const nome = normalizarNome(corpo.nome)
  const nomeMudou = nome !== normalizarNome(cliente.nome)
  const novo = { nome: nomeMudou ? nome : cliente.nome, telefone: normalizarTelefone(corpo.telefone) }
  const campos = []
  if (nomeMudou) campos.push('nome')
  if (novo.telefone !== cliente.telefone) campos.push('telefone')
  const invalidos = []
  if (nomeMudou && !nomeNovoValido(novo.nome)) invalidos.push('nome')
  if (!telefoneValido(novo.telefone)) invalidos.push('telefone')
  if (invalidos.length > 0) return { recusa: resposta(400, { erro: 'dados_invalidos', campos: invalidos }) }
  if (campos.length === 0) return { recusa: resposta(200, corpoDados(cliente, conta.email)) }
  return { cliente, novo, campos }
}

/**
 * Alteração de `POST /api/painel/dados`. `conta` é a da sessão; `corpo` já passou pelo
 * schema (`{ nome, telefone }`). Devolve `{ status, corpo }`. `auditoria(executor, dados)` é
 * chamada com a conexão da transação. O cliente é lido antes da trava (respostas rápidas sem
 * Redis) e relido depois dela, antes do Asaas. A trava é liberada em todo desfecho que a adquiriu.
 */
export async function alterarDados({ banco, asaas, trava, auditoria, conta, corpo, ip, requestId, log, timeoutMs }) {
  const previa = await avaliar({ banco, conta, corpo, log })
  if (previa.recusa) return previa.recusa
  if (!asaas) {
    log.warn({ codigo: 'sem_adaptador' }, 'asaas indisponível nos dados')
    return asaasIndisponivel()
  }

  if (!trava?.pronto()) return resposta(503, { erro: 'sessao_indisponivel' })
  let token
  try {
    token = await trava.adquirir(previa.cliente.id, timeoutMs + FOLGA_TRAVA_MS)
  } catch (erro) {
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha na trava dos dados cadastrais')
    return resposta(503, { erro: 'sessao_indisponivel' })
  }
  if (!token) return emAlteracao()

  try {
    // Relida sob a trava: outra alteração pode ter terminado entre a 1ª leitura e a aquisição.
    const atual = await avaliar({ banco, conta, corpo, log })
    if (atual.recusa) return atual.recusa
    const { cliente, novo, campos } = atual
    const signal = AbortSignal.timeout(timeoutMs)
    const recusa = await conferirNoAsaas({ asaas, cliente, signal, log }) ??
      await atualizarNoAsaas({ asaas, cliente, novo, signal, log }) ??
      await gravar({ banco, auditoria, cliente, novo, campos, conta, ip, requestId, log })
    if (recusa) return recusa
    return resposta(200, corpoDados({ ...cliente, ...novo }, conta.email))
  } finally {
    try {
      await trava.liberar(previa.cliente.id, token)
    } catch (erro) {
      // A trava vence sozinha pelo TTL.
      log.warn({ codigo: erro?.code ?? erro?.name }, 'falha ao liberar a trava dos dados cadastrais')
    }
  }
}
