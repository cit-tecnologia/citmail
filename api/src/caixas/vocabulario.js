// Vocabulário das caixas adicionais e das operações de caixa (CIT-84, criar; CIT-85, excluir). Os estados são os dos CHECKs da migração
// `caixa-adicional` (mudou aqui, muda lá, numa nova migração).

export const JOB_CAIXA_OPERACAO = 'caixa_operacao'

// Caixas que ocupam conta paga e endereço.
export const ESTADOS_VIVOS = Object.freeze(['criando', 'ativa', 'excluindo'])

// Teto de caixas por conta (titulares e adicionais de pedido `ativo`). `MAX_CAIXAS` da inadimplência é este valor: toda caixa que o
// painel cria precisa caber na suspensão.
export const TETO_CAIXAS = 20

// Nomes recusados na criação, do serviço de e-mail ou da administração do domínio. A mesma lista está em `assets/painel.js`.
export const LOCAIS_RESERVADOS = Object.freeze(['admin', 'administrator', 'postmaster', 'hostmaster', 'webmaster', 'abuse'])

// `codigo` de uma operação de criar em `falhou` (vai ao painel, em `motivo`).
export const MOTIVOS_FALHA = Object.freeze([
  'caixa_existente', 'sem_licenca', 'valor_mudou', 'conta_indisponivel', 'cobranca_recusada', 'servico_recusou',
  'servico_indisponivel', 'assinatura_encerrada', 'cobranca_sem_caixa'
])

// Por que a exclusão é recusada (CIT-85): `motivo` do 422 `exclusao_bloqueada` e `bloqueio` da prévia.
export const BLOQUEIOS_EXCLUSAO = Object.freeze([
  'minimo_do_tipo', 'limite_de_addons', 'cobranca_em_ajuste', 'cancelamento_solicitado', 'exclusao_indisponivel'
])

// `codigo` de uma operação de excluir em `falhou`: a caixa continua existindo (vai ao painel, em `exclusaoFalhou`).
export const MOTIVOS_FALHA_EXCLUSAO = Object.freeze([
  ...BLOQUEIOS_EXCLUSAO, 'valor_mudou', 'cobranca_divergente', 'posse_divergente', 'servico_recusou', 'servico_indisponivel'
])

// Códigos só da operação ainda aberta (log, alerta e `codigo`). Na exclusão, `cobranca_sem_caixa` e `posse_divergente`
// também saem com ela aberta.
export const CODIGOS_ABERTOS = Object.freeze([
  'cobranca_pendente', 'cobranca_indisponivel', 'cobranca_divergente', 'caixa_na_lixeira', 'caixa_sem_leitura',
  'skymail_indisponivel', 'trava_ocupada', 'aguardando_incerto', 'prazo', 'erro_interno'
])

export const CODIGOS_ALERTA = Object.freeze([...new Set([...MOTIVOS_FALHA, ...MOTIVOS_FALHA_EXCLUSAO, ...CODIGOS_ABERTOS])])
