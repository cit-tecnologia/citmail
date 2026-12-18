// CLI do monitor de disponibilidade (CIT-96, ADR 0011). Roda no Actions com `node` puro, sem `npm ci`:
// por isso importa só módulos `node:`, o envio do Telegram e o núcleo do monitor (nada de `log.js`, `config.js`
// nem pacote do `node_modules`).
//
// Variáveis: MONITOR_ALVOS (nomes separados por vírgula, de lista fechada), MONITOR_SIMULAR_ALVO (vazio ou um
// dos alvos habilitados; troca o caminho dele por um que responde 404), TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
// MONITOR_DIRETORIO_ESTADO (padrão `estado-monitor`) e GITHUB_STEP_SUMMARY.
// Saída: 0 todos no ar, 1 algum fora do ar, 2 configuração inválida.
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { criarEnvioTelegram } from '../alertas/telegram.js'
import { calcularDisponibilidade, executarMonitor } from '../monitor/disponibilidade.js'

// URLs fixas no código: nunca URL livre vinda do ambiente.
const ORIGENS = {
  'api-homologacao': 'https://api-homolog.citmail.com.br',
  'landing-homologacao': 'https://homolog.citmail.com.br',
  'api-producao': 'https://api.citmail.com.br',
  'landing-producao': 'https://citmail.com.br'
}
const CAMINHOS = { api: '/api/health', landing: '/' }
const CAMINHOS_SIMULADOS = { api: '/api/inexistente-cit96', landing: '/inexistente-cit96' }

const montarAlvo = (nome, origens) => {
  const [tipo, ambiente] = nome.split('-')
  const origem = origens[nome]
  return { nome, tipo, ambiente, url: origem + CAMINHOS[tipo], urlSimulada: origem + CAMINHOS_SIMULADOS[tipo] }
}

// Logger mínimo no stderr, em JSON, com a forma `warn(campos, mensagem)` que `criarEnvioTelegram` usa.
const criarLog = (stderr) => {
  const escrever = (nivel) => (campos, mensagem) => stderr.write(`${JSON.stringify({ nivel, msg: mensagem, ...campos })}\n`)
  return { info: escrever('info'), warn: escrever('warn') }
}

async function lerJson(caminho, padrao) {
  try {
    return JSON.parse(await readFile(caminho, 'utf8'))
  } catch (err) {
    if (err?.code === 'ENOENT') return padrao
    throw err
  }
}

async function lerHistorico(diretorio) {
  let arquivos
  try {
    arquivos = (await readdir(diretorio)).filter((nome) => nome.endsWith('.jsonl')).sort()
  } catch (err) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
  const registros = []
  for (const arquivo of arquivos) {
    for (const linha of (await readFile(join(diretorio, arquivo), 'utf8')).split('\n')) {
      if (linha.trim()) registros.push(JSON.parse(linha))
    }
  }
  return registros
}

export async function principal({
  env = process.env, fetch = globalThis.fetch, fetchTelegram = fetch, diretorioEstado = env.MONITOR_DIRETORIO_ESTADO || 'estado-monitor',
  agora = () => new Date(), intervaloMs = 30000, origens = ORIGENS, stderr = process.stderr
} = {}) {
  const log = criarLog(stderr)
  const nomes = (env.MONITOR_ALVOS ?? '').split(',').map((n) => n.trim()).filter(Boolean)
  const simular = (env.MONITOR_SIMULAR_ALVO ?? '').trim()
  if (nomes.length === 0 || nomes.some((n) => !Object.hasOwn(ORIGENS, n)) || new Set(nomes).size !== nomes.length) {
    log.warn({}, 'MONITOR_ALVOS inválido: use nomes da lista fechada, sem repetição')
    return 2
  }
  if (simular && !nomes.includes(simular)) {
    log.warn({}, 'MONITOR_SIMULAR_ALVO inválido: use um dos alvos habilitados')
    return 2
  }

  const enviarAlerta = criarEnvioTelegram({ token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, fetch: fetchTelegram, log })
  const arquivoEstado = join(diretorioEstado, 'estado.json')
  const estado = await lerJson(arquivoEstado, { incidentes: {} })
  const resultado = await executarMonitor({
    alvos: nomes.map((nome) => montarAlvo(nome, origens)), fetch, enviarAlerta, estado, agora, intervaloMs, simular: simular || null
  })

  // Só há escrita (e, no workflow, commit) quando há transição aplicada.
  const aplicadas = resultado.transicoes.filter((t) => !t.alertaFalhou)
  if (aplicadas.length > 0) {
    await mkdir(join(diretorioEstado, 'historico'), { recursive: true })
    for (const t of aplicadas) {
      await appendFile(join(diretorioEstado, 'historico', `${t.em.slice(0, 7)}.jsonl`), `${JSON.stringify(t)}\n`)
    }
    await writeFile(arquivoEstado, `${JSON.stringify(resultado.estado, null, 2)}\n`)
  }
  for (const t of resultado.transicoes.filter((x) => x.alertaFalhou)) {
    log.warn({ alvo: t.alvo, evento: t.evento }, 'alerta de disponibilidade não enviado; a próxima execução tenta de novo')
  }

  if (env.GITHUB_STEP_SUMMARY) {
    const agoraData = new Date(agora())
    const historico = await lerHistorico(join(diretorioEstado, 'historico'))
    const mes = agoraData.toISOString().slice(0, 7)
    const linhas = ['## Monitoramento de disponibilidade', '']
    for (const r of resultado.resultados) {
      linhas.push(`- ${r.alvo}: ${r.ok ? 'no ar' : `fora do ar (${r.codigo})`}`)
    }
    linhas.push('', `Percentual do mês (${mes}, conferência interna; o oficial é o do painel externo):`, '',
      '| Alvo | Disponibilidade |', '|---|---|')
    for (const r of resultado.resultados) {
      linhas.push(`| ${r.alvo} | ${calcularDisponibilidade(historico, { mes, agora: agoraData, alvo: r.alvo })} |`)
    }
    await appendFile(env.GITHUB_STEP_SUMMARY, `${linhas.join('\n')}\n`)
  }
  return resultado.resultados.some((r) => !r.ok) ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await principal()
}
