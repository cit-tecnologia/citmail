// Senha do painel pedida de novo numa ação sensível da sessão: troca da senha de uma caixa (CIT-82), criação
// (CIT-84) e exclusão de caixa (CIT-85). As três dividem a mesma contagem de falhas (`LIMITES.senhaCaixaReautenticacao`).
import { buscarContaParaLogin } from '../contas/repositorio.js'
import { HASH_FALSO } from './senha.js'

/**
 * null com a senha certa; senão, a recusa `{ status, corpo }`. `verificarSenha(hash, senha)`; `consumirFalha()`: reserva a
 * vaga da tentativa (null: a resposta já saiu, e o retorno aqui é `{}`); `zerarFalhas()`: apaga a contagem no acerto.
 * `acao`: o fim das mensagens de log.
 */
export async function reautenticar({ banco, conta, senhaAtual, verificarSenha, consumirFalha, zerarFalhas, log, acao }) {
  if (!(await consumirFalha())) return {}
  let contaComHash
  try {
    contaComHash = await buscarContaParaLogin(banco, conta.email)
  } catch (erro) {
    log.error({ codigo: erro.code ?? erro.name }, `falha ao ler a conta ${acao}`)
    return { status: 503, corpo: { erro: 'sessao_indisponivel' } }
  }
  const daSessao = contaComHash?.id === conta.id && typeof contaComHash.senha_hash === 'string'
  const confere = await verificarSenha(daSessao ? contaComHash.senha_hash : HASH_FALSO, senhaAtual)
  if (!daSessao || !confere) {
    log.warn({ contaId: conta.id }, `senha do painel recusada ${acao}`)
    return { status: 403, corpo: { erro: 'reautenticacao' } }
  }
  try {
    await zerarFalhas()
  } catch (erro) {
    log.warn({ codigo: erro.code ?? erro.name }, 'falha ao limpar o limite de tentativas')
  }
  return null
}
