// Erros e classificação do job `ajustar_inadimplencia` (CIT-79), no molde de `provisionamento/erros.js`: cada
// erro vira repetível ou não e, ao parar, um código de `inadimplencia_conta.falha_codigo`. Nenhum erro leva
// domínio, endereço ou texto da Skymail ou do Asaas: só o código.
import { ErroAsaas } from '../asaas/cliente.js'
import { ErroSkymail } from '../skymail/erros.js'

/** Falha definitiva decidida pelo job (código de `CODIGOS_FALHA`). */
export class FalhaInadimplencia extends Error {
  constructor(codigo) {
    super(`inadimplencia: ${codigo}`)
    this.name = 'FalhaInadimplencia'
    this.code = codigo
    this.codigo = codigo
  }
}

/**
 * Adiamento sem efeito novo (repetível): `trava_ocupada` (outro job da conta em curso; não alerta),
 * `aguardando_incerto` (menos de 30 s desde um efeito incerto), `prazo` (orçamento de tempo da trava
 * esgotado antes da chamada) ou `limite` (429 do Asaas sem espera possível). Na última tentativa, `esgotado`.
 */
export class InadimplenciaAdiada extends Error {
  constructor(codigo) {
    super(`inadimplencia adiada: ${codigo}`)
    this.name = 'InadimplenciaAdiada'
    this.code = codigo
  }
}

/**
 * Tabela de erros do plano (P4). Devolve `{ repetivel, codigo, incerto }`: `codigo` é o `falha_codigo` gravado
 * ao parar (`esgotado` para os repetíveis); `incerto` pede `incerto_em` antes de relançar. O 429 e o 404 do
 * Asaas são tratados na releitura e não chegam aqui como 429/404.
 */
export function classificarErro(erro) {
  if (erro instanceof FalhaInadimplencia) return { repetivel: false, codigo: erro.codigo, incerto: false }
  if (erro instanceof InadimplenciaAdiada) return { repetivel: true, codigo: 'esgotado', incerto: false }
  if (erro instanceof ErroAsaas) {
    if (erro.tipo === 'http_4xx') {
      if (erro.status === 401) return { repetivel: false, codigo: 'config_invalida', incerto: false }
      if (erro.status === 429) return { repetivel: true, codigo: 'esgotado', incerto: false }
      return { repetivel: false, codigo: 'recusado', incerto: false }
    }
    if (erro.tipo === 'resposta_invalida') return { repetivel: false, codigo: 'resposta_invalida', incerto: false }
    return { repetivel: true, codigo: 'esgotado', incerto: false }
  }
  if (!(erro instanceof ErroSkymail)) return { repetivel: true, codigo: 'esgotado', incerto: false }
  const incerto = erro.efeitoIncerto === true
  switch (erro.tipo) {
    case 'timeout':
    case 'rede':
    case 'http_5xx':
    case 'limite':
      return { repetivel: true, codigo: 'esgotado', incerto }
    case 'resposta_invalida':
      // Num PUT (efeito incerto) é repetível depois dos 30 s; sem efeito incerto, definitiva.
      return incerto ? { repetivel: true, codigo: 'esgotado', incerto } : { repetivel: false, codigo: 'resposta_invalida', incerto: false }
    case 'nao_autorizado':
      return { repetivel: false, codigo: 'config_invalida', incerto: false }
    case 'nao_encontrado':
      return { repetivel: false, codigo: 'caixa_inexistente', incerto: false }
    case 'conflito':
      if (erro.repetivel) return { repetivel: true, codigo: 'esgotado', incerto }
      return { repetivel: false, codigo: 'recusado', incerto: false }
    case 'http_4xx':
    case 'recusado':
      return { repetivel: false, codigo: 'recusado', incerto: false }
    case 'invalido':
      return { repetivel: false, codigo: 'dados_invalidos', incerto: false }
    default:
      return { repetivel: erro.repetivel === true, codigo: erro.repetivel === true ? 'esgotado' : 'recusado', incerto }
  }
}
