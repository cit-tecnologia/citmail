// Vocabulário fechado de `skymail_chamada.operacao` (CIT-67): as operações do adaptador mais
// `login`; `consultarLicenca` e o recurso `licenca` vieram com a CIT-68; as 4 de DNS e DKIM, com a
// CIT-333. É o mesmo CHECK das migrações `skymail-chamada`, `provisionamento` e `dns-dominio`: mudou
// aqui, muda lá (nova migração).

export const OPERACOES = Object.freeze([
  'login', 'obterDominio', 'criarDominio', 'consultarPropriedade', 'criarPropriedade', 'obterCaixa',
  'obterCaixaExcluida', 'criarCaixa', 'trocarSenha', 'suspenderCaixa', 'reativarCaixa', 'excluirCaixa',
  'consultarLicenca', 'consultarEntradasDns', 'criarEntradasPadrao', 'consultarDkim', 'configurarDkim'
])

export const RECURSOS = Object.freeze(['sessao', 'dominio', 'caixa', 'licenca'])

// Seletor fixo do DKIM (CIT-333): constante, não é dado do cliente; o CA12 confirma o valor.
export const SELETOR_DKIM = 'skymail'
