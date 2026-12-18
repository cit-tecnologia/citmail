// Alerta de falha do backup do banco (CIT-95, CIT-411; ADR 0011): rodado por `OnFailure=` da unidade de
// backup (citmail-homolog-backup.service na homologação, citmail-backup.service na produção). Sem argumentos,
// banco nem Redis; envia direto ao Telegram. Lê só TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, NODE_ENV e
// CITMAIL_BACKUP_UNIDADE (Environment= da unidade de alerta; ausente = homologação; fora da lista fechada,
// recusa) e nunca imprime o token nem o valor recusado.
import { pathToFileURL } from 'node:url'
import { UNIDADE_BACKUP_HOMOLOG, UNIDADES_BACKUP, criarEnvioTelegram } from '../alertas/telegram.js'
import { criarLogger } from '../log.js'

/**
 * @returns {Promise<number>} 0 enviado (ou sem Telegram fora de produção); 1 sem token ou
 *   chat id em produção, ou erro do envio; 2 CITMAIL_BACKUP_UNIDADE fora da lista (nada é enviado).
 */
export async function alertarBackup({ env = process.env, fetch = globalThis.fetch, log = criarLogger() } = {}) {
  const unidade = (env.CITMAIL_BACKUP_UNIDADE ?? '').trim() || UNIDADE_BACKUP_HOMOLOG
  if (!UNIDADES_BACKUP.includes(unidade)) {
    console.error(`CITMAIL_BACKUP_UNIDADE fora da lista: ${UNIDADES_BACKUP.join(', ')}`)
    return 2
  }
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
