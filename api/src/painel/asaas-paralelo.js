// Consultas ao Asaas em paralelo, uma por assinatura, do painel (CIT-73 resumo, CIT-86
// faturas): tudo ou nada. Sem adaptador → `sem_adaptador`; mais ids que o `teto` →
// `excesso_assinaturas`, sem chamada nenhuma. Prazo comum (`timeoutMs`) e abort na 1ª
// falha: as chamadas pendentes não continuam. Quem chama loga só o código.

/**
 * `consultar(id, { signal })` é a chamada do adaptador (null sem adaptador). Devolve
 * `{ resultados }` (na ordem de `ids`) ou `{ codigo }` (`sem_adaptador`,
 * `excesso_assinaturas`, o `tipo` do `ErroAsaas` ou o nome do erro).
 */
export async function consultarEmParalelo({ ids, consultar, teto, timeoutMs }) {
  if (!consultar) return { codigo: 'sem_adaptador' }
  if (ids.length > teto) return { codigo: 'excesso_assinaturas' }

  const controlador = new AbortController()
  const prazo = setTimeout(() => controlador.abort(), timeoutMs)
  try {
    const resultados = await Promise.all(ids.map((id) =>
      consultar(id, { signal: controlador.signal }).catch((erro) => {
        controlador.abort()
        throw erro
      })
    ))
    return { resultados }
  } catch (erro) {
    return { codigo: erro?.tipo ?? erro?.name ?? 'desconhecido' }
  } finally {
    clearTimeout(prazo)
  }
}
