import { criarClienteSkymail } from './cliente.js'
import { criarOperacoes } from './operacoes.js'
import { criarRegistro } from './registro.js'

export { ErroSkymail } from './erros.js'

/**
 * Adaptador da Skymail (CIT-67), um por processo. Com `config.skymailHabilitado` falso devolve
 * `undefined` (mesmo padrão do adaptador do Asaas em `app.js`). O log de chamadas grava sempre
 * pelo `pool`, nunca pelo client de transação do chamador.
 * @param {object} config config do worker (`carregarConfigWorker`)
 * @param {{ pool?: { query: Function }, fetch?: typeof fetch, relogio?: () => number,
 *   dormir?: (ms: number) => Promise<void>, registrar?: Function, timeoutEntradasPadraoMs?: number }} [dependencias]
 *   `timeoutEntradasPadraoMs`: só nos testes (CIT-333; padrão `TIMEOUT_ENTRADAS_PADRAO_MS`)
 */
export function criarAdaptadorSkymail(config, { pool, fetch, relogio, dormir, registrar, timeoutEntradasPadraoMs } = {}) {
  if (!config?.skymailHabilitado) return undefined
  // Flag ligada sem destino do log é erro de montagem: falha na partida, não a cada chamada.
  if (!registrar && (!pool || !config.skymailLogSegredo)) {
    throw new Error('skymail: pool e CITMAIL_SERVICO_EMAIL_LOG_SEGREDO são obrigatórios com CITMAIL_SERVICO_EMAIL_HABILITADO')
  }
  const cliente = criarClienteSkymail({
    baseUrl: config.skymailBaseUrl,
    usuario: config.skymailUsuario,
    senha: config.skymailSenha,
    chavePrivada: config.skymailChavePrivada,
    timeoutMs: config.skymailTimeoutMs,
    intervaloMs: config.skymailIntervaloMs,
    fetch,
    relogio,
    dormir,
    registrar: registrar ?? criarRegistro({ pool, segredo: config.skymailLogSegredo })
  })
  return criarOperacoes(cliente, { timeoutEntradasPadraoMs })
}
