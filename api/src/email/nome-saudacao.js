// Nome do titular na saudação dos e-mails (CIT-227): o `contato_nome` vem do formulário, e quem digita um endereço
// (`https://...`, `www.x.com.br`, `x.com.br`) ali veria um link clicável em alguns leitores. Nesse caso a saudação usa
// "cliente". Nomes com ponto, como "J. Silva" e "Ana P. Souza", ficam como estão. Também tira os caracteres de formato
// Unicode (`\p{Cf}`), antes do escape de `html`/`texto`.
const PARECE_ENDERECO = /:\/\/|www\.|(^|\s)\S*[^\s.]\.[a-z]{2,}$/i

export function nomeNaSaudacao(valor) {
  const nome = valor === null || valor === undefined ? '' : String(valor).replace(/\p{Cf}/gu, '')
  return PARECE_ENDERECO.test(nome.trim()) ? 'cliente' : nome
}
