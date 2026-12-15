// Pedido de exclusão dos dados pessoais pelo painel (CIT-101, ADR 0008): leitura do pedido vivo
// e abertura de um novo. Só registra o pedido: a equipe decide (CLI `exclusao`) e a varredura de
// `anonimizacao-exclusao.js` executa. Sem Asaas nem trava Redis: a transação curta confere os
// bloqueios (D4), grava a solicitação (`cliente_id` lido de `conta_titular`, nunca da sessão), o
// evento `exclusao_dados_solicitada` (só ids e protocolo) e a auditoria `exclusao_solicitada`. O
// índice parcial `solicitacao_exclusao_viva_idx` segura a corrida. O log leva só códigos.
import { registrarEvento } from '../eventos/servico.js'
import { ESTADOS_PAGOS } from '../pedidos/estados.js'
import { gerarSufixoProtocolo, HOJE } from './cancelamento.js'

// Cada comando com até 1,5 s no servidor; espera por trava (inclusive a do índice) em até 1 s.
const STATEMENT_TIMEOUT_MS = 1500
const LOCK_TIMEOUT_MS = 1000

const ESTADOS = [...ESTADOS_PAGOS]
const ESTADOS_EM_ABERTO = ['criando', 'aguardando_pagamento']

// Fim do prazo da anonimização (D3): 30 dias depois do mais recente entre a decisão da equipe e a
// efetivação do cancelamento. `s` é a `solicitacao_exclusao`; mesma regra de `anonimizar_cliente`, que decide.
export const SQL_PRAZO = `(GREATEST(s.decidido_em, (SELECT max(sc.efetivada_em) FROM solicitacao_cancelamento sc
                                                     WHERE sc.cliente_id = s.cliente_id)) + interval '30 days')`

// Pedido vivo da conta (`estado <> 'recusada'`, o mesmo filtro do índice), no formato do GET.
// `solicitado_em` e `prazo` (só com `aprovada`) em ISO (UTC).
async function lerAberta(executor, contaId) {
  const { rows: [linha] } = await executor.query(
    `SELECT s.protocolo, s.estado,
            to_char(s.solicitado_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS solicitado_em,
            to_char(${SQL_PRAZO} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS prazo
       FROM solicitacao_exclusao s
       JOIN conta_titular c ON c.id = s.conta_titular_id AND c.cliente_id = s.cliente_id
      WHERE s.conta_titular_id = $1 AND s.estado <> 'recusada'`,
    [contaId]
  )
  if (!linha) return null
  return {
    aberta: true,
    protocolo: linha.protocolo,
    solicitado_em: linha.solicitado_em,
    estado: linha.estado,
    ...(linha.estado === 'aprovada' ? { prazo: linha.prazo } : {})
  }
}

// Bloqueios da D4, pelo cliente de `conta_titular` (assinatura e pedido do mesmo cliente): assinatura
// não cancelada de pedido pago → serviço ativo; senão, de pedido `criando`/`aguardando_pagamento` →
// pedido em aberto. Pedido `cancelado`, `expirado` ou `falhou_na_criacao` não bloqueia.
const SQL_BLOQUEIOS = `
  SELECT EXISTS (SELECT 1 FROM assinatura a
                   JOIN pedido p ON p.id = a.pedido_id
                  WHERE a.cliente_id = c.cliente_id AND p.cliente_id = c.cliente_id
                    AND a.estado <> 'cancelada' AND p.estado = ANY($2::text[])) AS servico_ativo,
         EXISTS (SELECT 1 FROM assinatura a
                   JOIN pedido p ON p.id = a.pedido_id
                  WHERE a.cliente_id = c.cliente_id AND p.cliente_id = c.cliente_id
                    AND a.estado <> 'cancelada' AND p.estado = ANY($3::text[])) AS pedido_em_aberto
    FROM conta_titular c
   WHERE c.id = $1`

export async function lerBloqueios(executor, contaId) {
  const { rows: [linha] } = await executor.query(SQL_BLOQUEIOS, [contaId, ESTADOS, ESTADOS_EM_ABERTO])
  const servicoAtivo = linha?.servico_ativo === true
  return { servico_ativo: servicoAtivo, pedido_em_aberto: !servicoAtivo && linha?.pedido_em_aberto === true }
}

/**
 * Corpo de `GET /api/painel/exclusao`: o pedido vivo ou `{ aberta: false, servico_ativo,
 * pedido_em_aberto }`. Falha do banco propaga (a rota responde 503).
 */
export async function lerExclusao({ banco, conta }) {
  return (await lerAberta(banco, conta.id)) ?? { aberta: false, ...(await lerBloqueios(banco, conta.id)) }
}

const resposta = (status, corpo) => ({ status, corpo })
const jaSolicitada = (aberta) => resposta(409, { erro: 'exclusao_ja_solicitada', ...aberta })
const indisponivel = () => resposta(503, { erro: 'exclusao_indisponivel' })

/**
 * Pedido de `POST /api/painel/exclusao`. `conta` é a da sessão; o corpo já passou pelo schema
 * (`{ confirmacao: true }`). Devolve `{ status, corpo }`. `auditoria(executor, dados)` é chamada
 * com a conexão da transação; `gerarSufixo()` dá o sufixo do protocolo `EXC-AAAAMMDD-XXXXXXXX`.
 * 23505 no índice do pedido vivo → ROLLBACK e releitura na mesma conexão → 409 com o corpo do GET;
 * conexão incerta, outro 23505, 55P03 (`lock_timeout` à espera do índice) ou qualquer outra falha
 * → 503 `exclusao_indisponivel`.
 */
export async function solicitarExclusao({ banco, auditoria, conta, ip, requestId, log, gerarSufixo = gerarSufixoProtocolo }) {
  let conexao
  let erroDaConexao
  try {
    conexao = await banco.connect()
    await conexao.query('BEGIN')
    await conexao.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`)
    const aberta = await lerAberta(conexao, conta.id)
    if (aberta) {
      await conexao.query('ROLLBACK')
      return jaSolicitada(aberta)
    }
    const bloqueios = await lerBloqueios(conexao, conta.id)
    if (bloqueios.servico_ativo || bloqueios.pedido_em_aberto) {
      await conexao.query('ROLLBACK')
      return resposta(409, { erro: bloqueios.servico_ativo ? 'servico_ativo' : 'pedido_em_aberto' })
    }

    const { rows: [solicitacao] } = await conexao.query(
      `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo)
       SELECT c.id, c.cliente_id, 'EXC-' || to_char(${HOJE}, 'YYYYMMDD') || '-' || $2::text
         FROM conta_titular c
        WHERE c.id = $1
       RETURNING id, protocolo,
                 to_char(solicitado_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS solicitado_em`,
      [conta.id, gerarSufixo()]
    )
    if (!solicitacao) {
      await conexao.query('ROLLBACK')
      log.warn({ codigo: 'conta_inexistente' }, 'conta ausente no pedido de exclusão')
      return indisponivel()
    }
    await registrarEvento(conexao, {
      nome: 'exclusao_dados_solicitada',
      agregado: { tipo: 'conta_titular', id: conta.id },
      chaveIdempotencia: `exclusao_dados_solicitada-${solicitacao.protocolo}`,
      payload: { contaId: conta.id, solicitacaoId: solicitacao.id, protocolo: solicitacao.protocolo },
      requestId
    })
    await auditoria(conexao, {
      autor: { tipo: 'cliente', id: conta.id },
      acao: 'exclusao_solicitada',
      alvo: { tipo: 'conta', id: conta.id },
      resultado: 'sucesso',
      ip,
      requestId,
      detalhes: { protocolo: solicitacao.protocolo }
    })
    await conexao.query('COMMIT')
    return resposta(201, { protocolo: solicitacao.protocolo, solicitado_em: solicitacao.solicitado_em })
  } catch (erro) {
    if (conexao) {
      try {
        await conexao.query('ROLLBACK')
      } catch (erroRollback) {
        // Conexão em estado incerto: descartada do pool no release.
        erroDaConexao = erroRollback
      }
    }
    // Corrida pelo índice parcial (outro pedido vivo confirmado antes): 409 com o existente, relido
    // na mesma conexão (o pool não segura duas por requisição).
    if (erro?.code === '23505' && erro.constraint === 'solicitacao_exclusao_viva_idx' && !erroDaConexao) {
      log.warn({ codigo: 'solicitacao_concorrente' }, 'pedido de exclusão concorrente')
      try {
        const aberta = await lerAberta(conexao, conta.id)
        if (aberta) return jaSolicitada(aberta)
      } catch (erroLeitura) {
        log.error({ codigo: erroLeitura?.code ?? erroLeitura?.name }, 'falha ao ler o pedido de exclusão')
      }
      return indisponivel()
    }
    log.error({ codigo: erro?.code ?? erro?.name }, 'falha ao gravar o pedido de exclusão')
    return indisponivel()
  } finally {
    conexao?.release(erroDaConexao)
  }
}
