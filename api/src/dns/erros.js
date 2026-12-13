// Erros e classificação do job de DNS e DKIM (CIT-333): cada erro vira repetível ou não e, ao parar, um
// código de `dns_falha_motivo` (vocabulário fechado da migração `dns-dominio`). Nenhum erro leva domínio,
// registro DNS ou texto da Skymail: só o código.
import { ErroSkymail } from '../skymail/erros.js'

// Mesma lista do CHECK de `pedido_dominio.dns_falha_motivo` e de `CODIGOS_DNS` do alerta (que soma
// `dns_divergente`).
export const MOTIVOS_DNS = Object.freeze([
  'resposta_invalida', 'recusado', 'dados_invalidos', 'esgotado', 'config_invalida', 'inelegivel'
])

/** Falha definitiva decidida pelo job (hoje só `inelegivel`: pedido ativo sem a reserva do domínio). */
export class FalhaDns extends Error {
  constructor(codigo) {
    super(`dns: ${codigo}`)
    this.name = 'FalhaDns'
    this.code = codigo
    this.codigo = codigo
  }
}

/**
 * Adiamento sem efeito (repetível): `trava_ocupada` (outro job do pedido em curso), `aguardando_incerto`
 * (menos de 30 s desde um efeito incerto) ou `prazo` (orçamento de tempo da trava esgotado antes da
 * chamada). Todos seguem a regra da última tentativa (`esgotado` com alerta, se o CAS gravar).
 */
export class DnsAdiado extends Error {
  constructor(codigo) {
    super(`dns adiado: ${codigo}`)
    this.name = 'DnsAdiado'
    this.code = codigo
  }
}

/**
 * Tabela de erros do plano (P3). Devolve `{ repetivel, motivo, incerto }`: `motivo` é o
 * `dns_falha_motivo` gravado ao parar (`esgotado` para os repetíveis); `incerto` pede `dns_incerto_em`
 * antes de relançar (só erro com `efeitoIncerto`, que o transporte só marca em POST).
 */
export function classificarErroDns(erro) {
  if (erro instanceof FalhaDns) return { repetivel: false, motivo: erro.codigo, incerto: false }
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
      return { repetivel: false, motivo: 'recusado', incerto: false }
    case 'resposta_invalida':
      // Num POST (efeito incerto) é repetível depois dos 30 s; num GET, definitiva.
      return incerto ? { repetivel: true, motivo: 'esgotado', incerto } : { repetivel: false, motivo: 'resposta_invalida', incerto: false }
    case 'nao_autorizado':
      return { repetivel: false, motivo: 'config_invalida', incerto: false }
    case 'http_4xx':
    case 'recusado':
    case 'nao_encontrado':
      return { repetivel: false, motivo: 'recusado', incerto: false }
    case 'invalido':
      return { repetivel: false, motivo: 'dados_invalidos', incerto: false }
    default:
      return { repetivel: erro.repetivel === true, motivo: erro.repetivel === true ? 'esgotado' : 'recusado', incerto }
  }
}
