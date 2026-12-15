// Autor `equipe` da auditoria nas CLIs da equipe (`npm run dominio`, CIT-77; `npm run exclusao`,
// CIT-101). Origem CLI no servidor: a auditoria exige IP para autor `equipe`.
export const IP_CLI = '127.0.0.1'

export function autorEquipe(operador) {
  return { tipo: 'equipe', id: operador }
}
