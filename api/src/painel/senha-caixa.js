// Troca da senha de uma caixa pelo titular (CIT-82; ADR 0017, item 11): política, posse, chamada à Skymail fora de
// transação e auditoria. A senha só vai ao PUT da Skymail: nunca a log, resposta ou auditoria; o endereço, só como HMAC.
import { senhaIgualAoEmail, senhaNoTamanho } from '../senhas/servico.js'
import { ErroSkymail } from '../skymail/index.js'
import { lerCaixasDoPainel } from './caixas.js'

// Erro do adaptador → resposta. Falha no login da revenda não fala da caixa nem da senha: só o 429 dela é distinto.
// Tipos fora da tabela (credencial, resposta inválida, conflito) são falha do serviço: 502.
function respostaDoErro(erro) {
  if (erro.tipo === 'limite') return { status: 503, corpo: { erro: 'skymail_ocupada' }, esperaMs: erro.esperaMs ?? 0 }
  if (erro.fase !== 'login') {
    if (erro.tipo === 'http_4xx') return { status: 400, corpo: { erro: 'senha_recusada' } }
    if (erro.tipo === 'nao_encontrado') return { status: 409, corpo: { erro: 'caixa_nao_provisionada' } }
  }
  return { status: 502, corpo: { erro: 'skymail_indisponivel', ...(erro.efeitoIncerto ? { incerto: true } : {}) } }
}

/**
 * `POST /api/painel/caixas/senha`: `{ status, corpo, esperaMs? }` (`esperaMs` vira `Retry-After`).
 * `skymail`: fachada só com `trocarSenha`, ou `undefined` com a flag desligada; `hmacDaCaixa(endereco)`: o `caixa_hmac`
 * de `skymail_chamada`; `auditoria(dados)`: falha dela é logada e não muda a resposta.
 */
export async function trocarSenhaDaCaixa({
  banco, skymail, hmacDaCaixa, auditoria, conta, corpo: { endereco, senha }, agora, ip, requestId, log
}) {
  if (!senhaNoTamanho(senha) || senhaIgualAoEmail(senha, endereco.toLowerCase())) {
    return { status: 400, corpo: { erro: 'senha_invalida' } }
  }
  let caixas
  try {
    ({ corpo: { caixas } } = await lerCaixasDoPainel({ banco, conta, agora }))
  } catch (erro) {
    log.error({ codigo: erro.code ?? erro.name }, 'falha ao ler as caixas do painel')
    return { status: 503, corpo: { erro: 'caixas_indisponiveis' } }
  }
  if (!caixas.some((caixa) => caixa.endereco === endereco)) return { status: 404, corpo: { erro: 'caixa_nao_encontrada' } }
  if (!skymail) return { status: 503, corpo: { erro: 'troca_senha_indisponivel' } }

  let falha = null
  try {
    await skymail.trocarSenha({ endereco, senha }, { correlacaoId: requestId, log })
  } catch (erro) {
    if (!(erro instanceof ErroSkymail)) throw erro
    falha = erro
    log.warn({ erroTipo: erro.tipo, fase: erro.fase, incerto: erro.efeitoIncerto }, 'falha ao trocar a senha da caixa')
  }
  try {
    await auditoria({
      autor: { tipo: 'cliente', id: conta.cliente_id },
      acao: 'senha_trocada',
      alvo: { tipo: 'caixa', id: hmacDaCaixa(endereco) },
      resultado: falha ? 'falha' : 'sucesso',
      ...(falha ? { detalhes: { erro_tipo: falha.tipo } } : {}),
      ip,
      requestId
    })
  } catch (erro) {
    log.error({ codigo: erro.code ?? erro.name }, 'falha ao gravar a auditoria da senha da caixa')
  }
  return falha ? respostaDoErro(falha) : { status: 204 }
}
