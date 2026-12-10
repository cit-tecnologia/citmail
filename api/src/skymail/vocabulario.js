// Vocabulário fechado de `skymail_chamada.operacao` (CIT-67): as 11 operações do adaptador
// mais `login`. É o mesmo CHECK da migração `skymail-chamada`: mudou aqui, muda lá (nova migração).

export const OPERACOES = Object.freeze([
  'login', 'obterDominio', 'criarDominio', 'consultarPropriedade', 'criarPropriedade', 'obterCaixa',
  'obterCaixaExcluida', 'criarCaixa', 'trocarSenha', 'suspenderCaixa', 'reativarCaixa', 'excluirCaixa'
])

export const RECURSOS = Object.freeze(['sessao', 'dominio', 'caixa'])
