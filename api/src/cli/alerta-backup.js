// Alerta de falha do backup do banco (CIT-95, CIT-411; ADR 0011): rodado por `OnFailure=` da unidade de
// backup (citmail-homolog-backup.service na homologação, citmail-backup.service na produção). Sem argumentos,
// banco nem Redis; envia direto ao Telegram. Lê só TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, NODE_ENV e
// CITMAIL_BACKUP_UNIDADE (Environment= da unidade de alerta) e nunca imprime o token nem o valor recebido.
// A unidade vem de uma lista fechada. Fora dela, o alerta sai mesmo assim, com `unidade=-`, e um aviso no
// stderr: a falha do backup nunca fica sem aviso por erro de configuração. Ausente ou vazia: `-` em produção
// (NODE_ENV=production, inclusive na homologação publicada, que define a variável na unidade) e a unidade
// da homologação fora de produção.
import { pathToFileURL } from 'node:url'
import { UNIDADE_BACKUP_HOMOLOG, UNIDADES_BACKUP, criarEnvioTelegram } from '../alertas/telegram.js'
import { criarLogger } from '../log.js'

function unidadeDoAmbiente(env) {
  const recebida = (env.CITMAIL_BACKUP_UNIDADE ?? '').trim()
  if (!recebida) return env.NODE_ENV === 'production' ? '-' : UNIDADE_BACKUP_HOMOLOG
  if (UNIDADES_BACKUP.includes(recebida)) return recebida
  console.error(`CITMAIL_BACKUP_UNIDADE fora da lista (${UNIDADES_BACKUP.join(', ')}): alerta enviado com unidade=-`)
  return '-'
}

/**
 * @returns {Promise<number>} 0 enviado (ou sem Telegram fora de produção), inclusive com `unidade=-`; 1 sem
 *   token ou chat id em produção, ou erro do envio.
 */
export async function alertarBackup({ env = process.env, fetch = globalThis.fetch, log = criarLogger() } = {}) {
  const unidade = unidadeDoAmbiente(env)
  const token = (env.TELEGRAM_BOT_TOKEN ?? '').trim() || undefined
  const chatId = (env.TELEGRAM_CHAT_ID ?? '').trim() || undefined
  if (env.NODE_ENV === 'production' && (!token || !chatId)) {
    console.error('TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID obrigatórias em produção')
    return 1
  }
  try {
    await criarEnvioTelegram({ token, chatId, fetch, log })({ tipo: 'backup', unidade })
    return 0
  } catch (erro) {
    console.error(`falha ao alertar: ${erro?.name}`)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await alertarBackup()
}
