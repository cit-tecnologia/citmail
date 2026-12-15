// Troca da senha de uma caixa pelo titular (CIT-82; ADR 0017, item 11): política, senha do painel, posse, trava por
// conta, chamada à Skymail fora de transação e auditoria. A senha da caixa só vai ao PUT da Skymail e a do painel, só à
// verificação: nunca a log, resposta ou auditoria; o endereço, só como HMAC.
import { buscarContaParaLogin } from '../contas/repositorio.js'
import { senhaIgualAoEmail, senhaNoTamanho } from '../senhas/servico.js'
import { ErroSkymail, PRAZO_TROCA_SENHA_MS } from '../skymail/index.js'
import { lerCaixasDoPainel } from './caixas.js'
import { HASH_FALSO } from './senha.js'

// Prazo da Skymail e folga para as duas auditorias.
const TRAVA_MS = PRAZO_TROCA_SENHA_MS + 10_000

const resposta = (status, erro) => ({ status, corpo: { erro } })

// Erro do adaptador → resposta. Falha no login da revenda não fala da caixa nem da senha: só o 429 dela é distinto.
// Só 400 e 422 falam da senha. Os demais (outro 4xx, credencial, resposta inválida, conflito) são falha do serviço: 502.
function respostaDoErro(erro) {
  if (erro.tipo === 'limite') return { ...resposta(503, 'skymail_ocupada'), esperaMs: erro.esperaMs ?? 0 }
  if (erro.fase !== 'login') {
    if (erro.status === 400 || erro.status === 422) return resposta(400, 'senha_recusada')
    if (erro.tipo === 'nao_encontrado') return resposta(409, 'caixa_nao_provisionada')
  }
  return { status: 502, corpo: { erro: 'skymail_indisponivel', ...(erro.efeitoIncerto ? { incerto: true } : {}) } }
}

/**
 * `POST /api/painel/caixas/senha`: `{ status, corpo, esperaMs? }` (`esperaMs` vira `Retry-After`).
 * `skymail`: fachada só com `trocarSenha`, ou `undefined` com a flag desligada; `hmacDaCaixa(endereco)`: o `caixa_hmac`
 * de `skymail_chamada`; `verificarSenha(hash, senha)`; `consumirFalha()`: reserva a vaga da tentativa da senha do painel
 * (null: a resposta já saiu, e o retorno aqui é `{}`); `zerarFalhas()`: apaga a contagem no acerto.
 * `auditoria(dados)`: sem a da intenção, nada é enviado; a falha da do resultado é logada e não muda a resposta.
 */
export async function trocarSenhaDaCaixa({
  banco, skymail, hmacDaCaixa, auditoria, trava, verificarSenha, consumirFalha, zerarFalhas, conta,
  corpo: { endereco, senha, senhaAtual }, agora, ip, requestId, log
}) {
  if (!senhaNoTamanho(senha) || senhaIgualAoEmail(senha, endereco.toLowerCase())) return resposta(400, 'senha_invalida')
  if (!skymail) return resposta(503, 'troca_senha_indisponivel')

  if (!(await consumirFalha())) return {}
  let contaComHash
  try {
    contaComHash = await buscarContaParaLogin(banco, conta.email)
  } catch (erro) {
    log.error({ codigo: erro.code ?? erro.name }, 'falha ao ler a conta na troca da senha da caixa')
    return resposta(503, 'sessao_indisponivel')
  }
  const daSessao = contaComHash?.id === conta.id && typeof contaComHash.senha_hash === 'string'
  const confere = await verificarSenha(daSessao ? contaComHash.senha_hash : HASH_FALSO, senhaAtual)
  if (!daSessao || !confere) {
    log.warn({ contaId: conta.id }, 'senha do painel recusada na troca da senha da caixa')
    return resposta(403, 'reautenticacao')
  }
  try {
    await zerarFalhas()
  } catch (erro) {
    log.warn({ codigo: erro.code ?? erro.name }, 'falha ao limpar o limite de tentativas')
  }

  let caixas
  try {
    ({ corpo: { caixas } } = await lerCaixasDoPainel({ banco, conta, agora }))
  } catch (erro) {
    log.error({ codigo: erro.code ?? erro.name }, 'falha ao ler as caixas do painel')
    return resposta(503, 'caixas_indisponiveis')
  }
  const caixa = caixas.find((item) => item.endereco === endereco)
  if (!caixa) {
    log.warn({ contaId: conta.id }, 'troca de senha pedida para caixa fora da conta')
    return resposta(404, 'caixa_nao_encontrada')
  }
  if (caixa.estado !== undefined && caixa.estado !== 'ativa') return resposta(409, 'caixa_nao_ativa')

  // Uma troca por conta por vez.
  let token
  try {
    token = await trava.adquirir(conta.id, TRAVA_MS, 'senha_caixa')
  } catch (erro) {
    log.error({ codigo: erro.code ?? erro.name }, 'falha na trava da senha da caixa')
    return resposta(503, 'sessao_indisponivel')
  }
  if (!token) return resposta(409, 'troca_em_andamento')
  try {
    return await trocarSobTrava({ skymail, auditoria, alvoId: hmacDaCaixa(endereco), conta, endereco, senha, ip, requestId, log })
  } finally {
    try {
      await trava.liberar(conta.id, token, 'senha_caixa')
    } catch (erro) {
      // A trava vence sozinha pelo TTL.
      log.warn({ codigo: erro.code ?? erro.name }, 'falha ao liberar a trava da senha da caixa')
    }
  }
}

async function trocarSobTrava({ skymail, auditoria, alvoId, conta, endereco, senha, ip, requestId, log }) {
  const auditar = (resultado, detalhes) => auditoria({
    autor: { tipo: 'cliente', id: conta.cliente_id },
    acao: 'senha_trocada',
    alvo: { tipo: 'caixa', id: alvoId },
    resultado,
    ...(detalhes ? { detalhes } : {}),
    ip,
    requestId
  })

  // Intenção antes do PUT: sem uma linha de resultado com o mesmo `request_id`, a troca é incerta. Vai como `falha`
  // porque a trilha só aceita `sucesso` ou `falha` e ainda não há troca confirmada.
  try {
    await auditar('falha', { etapa: 'intencao', incerto: true })
  } catch (erro) {
    log.error({ codigo: erro.code ?? erro.name }, 'falha ao gravar a intenção da troca da senha da caixa')
    return resposta(503, 'troca_senha_indisponivel')
  }

  let falha = null
  try {
    await skymail.trocarSenha({ endereco, senha }, { correlacaoId: requestId, log })
  } catch (erro) {
    if (!(erro instanceof ErroSkymail)) throw erro
    falha = erro
    log.warn({ erroTipo: erro.tipo, fase: erro.fase, incerto: erro.efeitoIncerto }, 'falha ao trocar a senha da caixa')
  }
  try {
    if (falha) await auditar('falha', { erro_tipo: falha.tipo, ...(falha.efeitoIncerto ? { incerto: true } : {}) })
    else await auditar('sucesso')
  } catch (erro) {
    log.error({ codigo: erro.code ?? erro.name }, 'falha ao gravar a auditoria da senha da caixa')
  }
  return falha ? respostaDoErro(falha) : { status: 204 }
}
