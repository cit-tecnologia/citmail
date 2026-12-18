// Erros e classificação do provisionamento (CIT-68): cada erro do job vira repetível ou não e, ao
// parar, um código de `falha_motivo` (vocabulário fechado da migração `provisionamento`). Nenhum
// erro leva domínio, endereço, senha ou texto da Skymail: só o código.
import { ErroSkymail } from '../skymail/erros.js'

// Mesma lista do CHECK `pedido_falha_provisionamento_check` e de `CODIGOS_PROVISIONAMENTO` do alerta.
export const MOTIVOS = Object.freeze([
  'sem_licenca', 'conflito_dominio', 'conflito_caixa', 'resposta_invalida', 'recusado', 'dados_invalidos',
  'esgotado', 'config_invalida'
])

/** Falha definitiva decidida pelo job (sem licença, recurso de outro dono, dados do pedido). */
export class FalhaProvisionamento extends Error {
  constructor(codigo) {
    super(`provisionamento: ${codigo}`)
    this.name = 'FalhaProvisionamento'
    this.code = codigo
    this.codigo = codigo
  }
}

/**
 * Adiamento sem efeito (repetível): `trava_ocupada` (outro job do pedido em curso),
 * `trava_licenca_ocupada` (outra consulta de licença do mesmo `accounttype` em curso),
 * `aguardando_incerto` (menos de 30 s desde um efeito incerto), `prazo` (orçamento de tempo da
 * trava esgotado antes da chamada) ou `estorno_pendente` (webhook de estorno ou contestação ainda não
 * processado, CIT-481). Todos seguem a regra da última tentativa (`esgotado` com alerta).
 */
export class ProvisionamentoAdiado extends Error {
  constructor(codigo) {
    super(`provisionamento adiado: ${codigo}`)
    this.name = 'ProvisionamentoAdiado'
    this.code = codigo
  }
}

/** Pedido retido por estorno ou contestação no meio do job (CIT-481): o job termina sem falha nem nova tentativa. */
export class ProvisionamentoRetido extends Error {
  constructor() {
    super('provisionamento: pedido retido')
    this.name = 'ProvisionamentoRetido'
  }
}

/**
 * Tabela de erros do plano (P3). `etapa`: `dominio`, `licenca` ou `caixa`, a do passo em que o erro
 * saiu. Devolve `{ repetivel, motivo, incerto }`: `motivo` é o `falha_motivo` gravado ao parar
 * (`esgotado` para os repetíveis); `incerto` pede `provisionamento_incerto_em` antes de relançar.
 */
export function classificarErro(erro, etapa) {
  if (erro instanceof FalhaProvisionamento) return { repetivel: false, motivo: erro.codigo, incerto: false }
  if (!(erro instanceof ErroSkymail)) return { repetivel: true, motivo: 'esgotado', incerto: false }
  const incerto = erro.efeitoIncerto === true
  switch (erro.tipo) {
    case 'timeout':
    case 'rede':
    case 'http_5xx':
    case 'limite':
      return { repetivel: true, motivo: 'esgotado', incerto }
    case 'conflito':
      if (erro.repetivel) return { repetivel: true, motivo: 'esgotado', incerto }
      return { repetivel: false, motivo: etapa === 'dominio' ? 'conflito_dominio' : 'conflito_caixa', incerto: false }
    case 'resposta_invalida':
      // Num POST (efeito incerto) é tratada como repetível depois dos 30 s; num GET, definitiva.
      return incerto ? { repetivel: true, motivo: 'esgotado', incerto } : { repetivel: false, motivo: 'resposta_invalida', incerto: false }
    case 'nao_autorizado':
      return { repetivel: false, motivo: 'config_invalida', incerto: false }
    case 'nao_encontrado':
      // Produto inexistente na consulta de licença: `accounttype` errado na config.
      return { repetivel: false, motivo: etapa === 'licenca' ? 'config_invalida' : 'recusado', incerto: false }
    case 'http_4xx':
    case 'recusado':
      return { repetivel: false, motivo: 'recusado', incerto: false }
    case 'invalido':
      return { repetivel: false, motivo: 'dados_invalidos', incerto: false }
    default:
      return { repetivel: erro.repetivel === true, motivo: erro.repetivel === true ? 'esgotado' : 'recusado', incerto }
  }
}
