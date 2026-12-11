// Erro único do adaptador da Skymail (CIT-67). Nunca leva o corpo da resposta (nem na
// mensagem nem em propriedades): só o tipo, o status HTTP e as duas flags de repetição.
//
// - `repetivel`: a fila pode tentar de novo (timeout, rede, limite e 5xx). Vale também para os
//   POST de criação, porque a operação consulta antes de criar. A tradução em
//   `UnrecoverableError` é do chamador (#68).
// - `efeitoIncerto`: o pedido pode ter sido aplicado (timeout, rede após o envio, 5xx ou
//   resposta inválida em POST/PUT/DELETE). False em 429 e em erro antes do envio.
// - `repetivel` sai do tipo; a opção `repetivel` só o sobrepõe em caso pontual (409 num POST de
//   criação seguido de 404 na consulta: criação possivelmente assíncrona, ADR 0017).

const REPETIVEIS = new Set(['timeout', 'rede', 'limite', 'http_5xx'])

export const TIPOS = Object.freeze([
  'timeout', 'rede', 'nao_autorizado', 'limite', 'nao_encontrado', 'conflito', 'http_4xx', 'http_5xx',
  'resposta_invalida', 'recusado', 'invalido'
])

export class ErroSkymail extends Error {
  /**
   * @param {string} tipo um de `TIPOS`
   * @param {{ status?: number | null, efeitoIncerto?: boolean, repetivel?: boolean }} [opcoes]
   */
  constructor(tipo, { status = null, efeitoIncerto = false, repetivel = REPETIVEIS.has(tipo) } = {}) {
    super(`skymail: ${tipo}`)
    this.name = 'ErroSkymail'
    this.tipo = tipo
    this.code = tipo
    this.status = status
    this.repetivel = repetivel
    this.efeitoIncerto = efeitoIncerto
  }
}
