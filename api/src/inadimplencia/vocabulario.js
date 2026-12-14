// Vocabulário da suspensão e da reativação por inadimplência (CIT-79). `CODIGOS_FALHA` e
// `MOTIVOS_RESOLUCAO` são as listas dos CHECKs da migração `inadimplencia` (mudou aqui, muda lá, numa nova
// migração); `CODIGOS_FALHA` também é a lista do alerta `inadimplencia` (`alertas/telegram.js`).

export const JOB_INADIMPLENCIA = 'ajustar_inadimplencia'

export const CODIGOS_FALHA = Object.freeze([
  'caixa_inexistente', 'config_invalida', 'resposta_invalida', 'recusado', 'dados_invalidos', 'esgotado'
])

export const MOTIVOS_RESOLUCAO = Object.freeze([
  'paga', 'removida', 'assinatura_cancelada', 'conta_cancelada', 'pedido_inativo'
])

// Caixas do titular por conta (uma por pedido `ativo` com domínio principal) e pendências relidas no Asaas por execução.
export const MAX_CAIXAS = 5
export const MAX_PENDENCIAS = 10
// Varredura: grupo prioritário (novas em atraso, marcas e suspensas com pendência resolvida) e rodízio das suspensas.
export const LIMITE_VARREDURA = 50
export const LIMITE_REVISAO_SUSPENSAS = 10
// Janela da revisão das suspensas e de "tudo relido": 24 h.
export const REVISAO_SUSPENSAS_MS = 86400000

export const TOLERANCIA_PADRAO_DIAS = 10
export const INTERVALO_PADRAO_MS = 3600000

export const FUSO = 'America/Sao_Paulo'
export const STATUS_PAGO = Object.freeze(['CONFIRMED', 'RECEIVED', 'RECEIVED_IN_CASH'])
export const STATUS_VENCIDO = 'OVERDUE'
export const STATUS_REMOVIDO = 'DELETED'
