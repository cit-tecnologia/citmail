// Alerta de falha do backup do banco (CIT-95; ADR 0011): rodado por `OnFailure=` da unidade
// citmail-homolog-backup.service. Sem argumentos, banco nem Redis; envia direto ao Telegram.
// Lê só TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID e NODE_ENV e nunca imprime o token.
import { pathToFileURL } from 'node:url'
import { criarEnvioTelegram } from '../alertas/telegram.js'
import { criarLogger } from '../log.js'

/**
 * @returns {Promise<number>} 0 enviado (ou sem Telegram fora de produção); 1 sem token ou
 *   chat id em produção, ou erro do envio.
 */
export async function alertarBackup({ env = process.env, fetch = globalThis.fetch, log = criarLogger() } = {}) {
  const token = (env.TELEGRAM_BOT_TOKEN ?? '').trim() || undefined
  const chatId = (env.TELEGRAM_CHAT_ID ?? '').trim() || undefined
  if (env.NODE_ENV === 'production' && (!token || !chatId)) {
    console.error('TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID obrigatórias em produção')
    return 1
  }
  try {
    await criarEnvioTelegram({ token, chatId, fetch, log })({ tipo: 'backup' })
    return 0
  } catch (erro) {
    console.error(`falha ao alertar: ${erro?.name}`)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await alertarBackup()
}
