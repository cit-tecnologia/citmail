// Envio avulso de e-mail de teste (CIT-405): `npm run email-teste -- <destinatário>`. Usa o
// transporte e a validação do worker (`carregarConfigWorker`), com as variáveis do ambiente
// (`SMTP_*`, `EMAIL_*`), para conferir o SMTP de produção sem ligar o painel. A senha não vai
// na linha de comando: vem do ambiente (`--env-file`). Saída 0 enviado, 1 uso, configuração
// inválida, transporte desligado ou falha. Nunca imprime senha, host nem endereço; o erro sai
// só pelo `code` ou pelo status SMTP.
import { pathToFileURL } from 'node:url'
import { carregarConfigWorker } from '../config.js'
import { criarTransporte } from '../email/transporte.js'

const USO = 'uso: npm run email-teste -- <destinatário>\n'
const DESTINATARIO = /^[^\s@<>,;]+@[^\s@<>,;]+$/

/**
 * @returns {Promise<number>} 0 enviado; 1 uso, destinatário inválido, transporte desligado ou falha.
 */
export async function enviarTeste({ transporte, config, destinatario, saida = process.stdout, erro = process.stderr }) {
  if (!destinatario || !DESTINATARIO.test(destinatario)) {
    saida.write(USO)
    return 1
  }
  if (!transporte.ligado) {
    erro.write('transporte desligado: defina EMAIL_TRANSPORTE=smtp\n')
    return 1
  }
  try {
    const info = await transporte.enviar({
      from: config.emailRemetente,
      to: destinatario,
      subject: 'CITMail: teste de envio SMTP',
      text: 'Teste de envio do transporte SMTP do CITMail. Nenhuma ação é necessária.'
    })
    saida.write(`enviado: aceito por ${info?.accepted?.length ?? 0} destinatário(s)\n`)
    return 0
  } catch (falha) {
    const status = Number.isInteger(falha?.responseCode) ? ` (SMTP ${falha.responseCode})` : ''
    erro.write(`falha no envio: ${falha?.code ?? falha?.name}${status}\n`)
    return 1
  }
}

async function main() {
  let config
  try {
    config = carregarConfigWorker()
  } catch (falha) {
    console.error(`Configuração inválida: ${falha.message}`)
    return 1
  }
  const transporte = criarTransporte(config)
  try {
    return await enviarTeste({ transporte, config, destinatario: process.argv[2] })
  } finally {
    transporte.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
