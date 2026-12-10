// Ponto de entrada da PoC Skymail (CIT-48). A redação é instalada antes de
// carregar qualquer outro módulo: os demais entram por import dinâmico, depois
// de `instalar()`. Uso: node --env-file=<arquivo 600> api/poc/skymail/poc.js <subcomando>
import { instalar } from './redacao.js'

instalar()

const { executar } = await import('./comandos.js')

try {
  process.exitCode = await executar(process.argv.slice(2))
} catch (erro) {
  process.stderr.write(`${erro.name}: ${erro.message}\n`)
  process.exitCode = erro.name === 'ErroDeTrava' ? 2 : 1
}
