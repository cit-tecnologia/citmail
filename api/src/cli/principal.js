// Guarda de "módulo principal" das CLIs (CIT-491). No servidor a release fica em `releases/<sha>` com o link
// simbólico `current`: o Node resolve o link em `import.meta.url`, mas `process.argv[1]` mantém o caminho com
// o link. Por isso compara os caminhos reais dos dois lados. Só módulos `node:` (o monitor roda sem `npm ci`).
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * @param {string} importMetaUrl `import.meta.url` do módulo que pergunta.
 * @returns {boolean} true se o processo foi iniciado com esse arquivo; false sem `argv[1]` ou com caminho inexistente.
 */
export function ehModuloPrincipal(importMetaUrl) {
  try {
    if (!process.argv[1]) return false
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(importMetaUrl))
  } catch {
    return false
  }
}
