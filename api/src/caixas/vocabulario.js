// Vocabulário das caixas adicionais e das operações de caixa (CIT-84). Os estados são os dos CHECKs da migração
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

// Códigos só da operação ainda aberta (log, alerta e `codigo`).
export const CODIGOS_ABERTOS = Object.freeze([
  'cobranca_pendente', 'cobranca_indisponivel', 'cobranca_divergente', 'caixa_na_lixeira', 'caixa_sem_leitura',
  'skymail_indisponivel', 'trava_ocupada', 'aguardando_incerto', 'prazo', 'erro_interno'
])

export const CODIGOS_ALERTA = Object.freeze([...MOTIVOS_FALHA, ...CODIGOS_ABERTOS])
