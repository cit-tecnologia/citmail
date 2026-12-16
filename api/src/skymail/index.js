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

// Prazo total da troca de senha pela API (CIT-82): fila, login e PUT.
export const PRAZO_TROCA_SENHA_MS = 15_000

/**
 * Fachada da Skymail para a API (CIT-82; ADR 0017, item 11): só `trocarSenha`. O adaptador inteiro fica no fecho e
 * nunca chega à rota. Sem repetição em 429 e com prazo total de até `PRAZO_TROCA_SENHA_MS`. Flag desligada: `undefined`.
 * @param {object} config config da API (`carregarConfig`)
 * @param {object} dependencias as de `criarAdaptadorSkymail` e `prazoMs` (testes; nunca acima do padrão)
 */
export function criarFachadaTrocaSenha(config, { prazoMs = PRAZO_TROCA_SENHA_MS, ...dependencias } = {}) {
  const adaptador = criarAdaptadorSkymail(config, dependencias)
  if (!adaptador) return undefined
  const prazo = Math.min(prazoMs, PRAZO_TROCA_SENHA_MS)
  return Object.freeze({
    trocarSenha: ({ endereco, senha }, contexto) =>
      adaptador.trocarSenha({ endereco, senha }, contexto, { repetir: false, sinal: AbortSignal.timeout(prazo), prazoMs: prazo })
  })
}
