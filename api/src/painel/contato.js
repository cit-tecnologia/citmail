// Nome e telefone do titular alterados pelo painel (CIT-87). Só do painel: o pedido tem a
// própria normalização (`pedidos/servico.js`) e não importa este módulo.

// Letras, marcas, dígitos, espaço e `.,'&/()-` (emoji e símbolo ficam de fora).
const NOME_PERMITIDO = /^[\p{L}\p{M}\p{N} .,'&/()-]+$/u
// Invisíveis que passam como letra ou marca (CGJ e preenchimentos do hangul): recusados.
const INVISIVEIS = /[\u034F\u115F\u1160\u3164\uFFA0]/u
const LETRA = /\p{L}/u
const TELEFONE = /^[0-9]{10,11}$/
// Máscara aceita no telefone: espaços, parênteses, hífen e ponto. Letra ou outro símbolo fica
// e a validação recusa.
const MASCARA_TELEFONE = /[\s().-]/g

// NFC, sem espaços nas pontas e com os espaços internos colapsados em um.
export function normalizarNome(nome) {
  return nome.normalize('NFC').trim().replace(/\s+/g, ' ')
}

// Só os dígitos: `(11) 98765-4321` → `11987654321`.
export function normalizarTelefone(telefone) {
  return telefone.replace(MASCARA_TELEFONE, '')
}

// Nome novo: 2 a 100 caracteres (`char_length` do banco), pelo menos 2 palavras com letra,
// só os caracteres permitidos e nenhum invisível. O nome igual ao gravado não passa por aqui.
export function nomeNovoValido(nome) {
  const tamanho = [...nome].length
  return tamanho >= 2 && tamanho <= 100 && nome.split(' ').filter((palavra) => LETRA.test(palavra)).length >= 2 &&
    NOME_PERMITIDO.test(nome) && !INVISIVEIS.test(nome)
}

export function telefoneValido(telefone) {
  return TELEFONE.test(telefone)
}
