// Vocabulário fechado de `skymail_chamada.operacao` (CIT-67): as operações do adaptador mais
// `login`; `consultarLicenca` e o recurso `licenca` vieram com a CIT-68. É o mesmo CHECK das
// migrações `skymail-chamada` e `provisionamento`: mudou aqui, muda lá (nova migração).

export const OPERACOES = Object.freeze([
  'login', 'obterDominio', 'criarDominio', 'consultarPropriedade', 'criarPropriedade', 'obterCaixa',
  'obterCaixaExcluida', 'criarCaixa', 'trocarSenha', 'suspenderCaixa', 'reativarCaixa', 'excluirCaixa',
  'consultarLicenca'
])

export const RECURSOS = Object.freeze(['sessao', 'dominio', 'caixa', 'licenca'])
