// Registro dos modelos de e-mail (ADR 0010; CIT-65), versionados no repositório.
// Cada modelo: `{ versao, carregar(cliente, refs, { log, painelUrlBase, webmailUrl?, asaas?, asaasBaseUrl?,
// ultimaTentativa }) → { destinatario,
// variaveis, tokenHash? } | { semEnvio: '<CODIGO>' } | null, assunto(v), html(v), texto(v),
// aposEnviar? }`. `carregar` lê do banco, no momento do envio, o destinatário e as variáveis
// a partir de `refs` (só ids); `log` (do job) serve para o motivo, em código, de devolver
// `null` ou `semEnvio`. `aposEnviar(cliente, refs, { tokenHash, log })` (opcional, CIT-72)
// roda depois do registro do envio. `html` devolve o resultado do
// tagged template `html` (escape automático); `assunto` e `texto` passam por `limparLinha`.
// O nome do modelo é a chave do registro (sem hífen; mesmo formato do CHECK da tabela).
import { caixaExclusaoSolicitada } from './caixa-exclusao.js'
import { cancelamentoDataCalculada, cancelamentoSolicitado } from './cancelamento.js'
import { compraConfirmada } from './compra-confirmada.js'
import { contaAtivada } from './conta-ativada.js'
import { dnsInstrucoes, dominioVerificado } from './dns.js'
import { exclusaoSolicitada } from './exclusao.js'
import { faturaNova } from './fatura.js'
import { contaReativada, contaSuspensa } from './inadimplencia.js'
import { senhaPrimeiroAcesso, senhaRedefinicao } from './senha.js'
import { testeExemplo } from './teste-exemplo.js'

const NOME_MODELO = /^[a-z][a-z0-9_]{0,47}$/

/**
 * Modelos de produção: `compra_confirmada` (CIT-66), os links de senha
 * `senha_primeiro_acesso` e `senha_redefinicao` (CIT-72), `cancelamento_solicitado`
 * (CIT-89), `cancelamento_data_calculada` (CIT-289) e os de DNS `dns_instrucoes` e
 * `dominio_verificado` (CIT-75) e os de inadimplência `conta_suspensa` e `conta_reativada`
 * (CIT-80), `exclusao_solicitada` (CIT-101), `conta_ativada` (CIT-227), `fatura_nova` (CIT-102) e
 * `caixa_exclusao_solicitada` (CIT-85).
 */
export const modelosPadrao = Object.freeze({
  compra_confirmada: compraConfirmada,
  senha_primeiro_acesso: senhaPrimeiroAcesso,
  senha_redefinicao: senhaRedefinicao,
  cancelamento_solicitado: cancelamentoSolicitado,
  cancelamento_data_calculada: cancelamentoDataCalculada,
  dns_instrucoes: dnsInstrucoes,
  dominio_verificado: dominioVerificado,
  conta_suspensa: contaSuspensa,
  conta_reativada: contaReativada,
  exclusao_solicitada: exclusaoSolicitada,
  conta_ativada: contaAtivada,
  fatura_nova: faturaNova,
  caixa_exclusao_solicitada: caixaExclusaoSolicitada
})

/** Modelos fora de produção: os de produção e o `teste_exemplo` (como o `jobExemplo`). */
export const modelosForaDeProducao = Object.freeze({ ...modelosPadrao, teste_exemplo: testeExemplo })

// `nodeEnv` ausente conta como produção (falha fechada, como em config.js).
export function modelosDoAmbiente(nodeEnv) {
  return (nodeEnv || 'production') === 'production' ? modelosPadrao : modelosForaDeProducao
}

function invalido(motivo) {
  return new TypeError(`modelos: ${motivo}`)
}

/**
 * Confere o registro e lança TypeError no primeiro problema: nome fora do formato,
 * `versao` que não é inteiro ≥ 1, `carregar`, `assunto`, `html` ou `texto` ausente,
 * `aposEnviar` presente que não é função.
 */
export function validarModelos(modelos) {
  if (typeof modelos !== 'object' || modelos === null || Array.isArray(modelos)) {
    throw invalido('registro inválido')
  }
  for (const [nome, modelo] of Object.entries(modelos)) {
    if (!NOME_MODELO.test(nome)) throw invalido(`nome inválido: ${nome.slice(0, 64)}`)
    if (!Number.isInteger(modelo?.versao) || modelo.versao < 1) throw invalido(`${nome}: versao inválida`)
    for (const funcao of ['carregar', 'assunto', 'html', 'texto']) {
      if (typeof modelo[funcao] !== 'function') throw invalido(`${nome}: ${funcao} ausente`)
    }
    if (modelo.aposEnviar !== undefined && typeof modelo.aposEnviar !== 'function') {
      throw invalido(`${nome}: aposEnviar inválido`)
    }
  }
}

validarModelos(modelosForaDeProducao)
