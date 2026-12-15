// Acesso às tabelas `cliente`, `pedido`, `pedido_dominio` e `assinatura` (CIT-61).
// `executor` é um Pool ou o Client de uma transação. A posse do fluxo é o valor de
// `criando_desde` em texto (`::text`): o Date do `pg` perde os microssegundos e a
// comparação `criando_desde = $posse` nunca bateria.

// Pedido da chave, com o documento do cliente (comparação do corpo repetido) e se o
// `criando` passou do prazo de retomada.
export async function buscarPedidoPorChave(executor, chave, prazoCriandoMs) {
  const resultado = await executor.query(
    `SELECT p.id, p.estado, p.corpo_hash, p.contato_nome, p.contato_email, p.contato_telefone,
            p.falha_motivo, p.fatura_retida, (p.cupom_id IS NOT NULL) AS com_cupom, c.documento,
            (p.criando_desde < now() - $2 * interval '1 millisecond') AS criacao_vencida
       FROM pedido p JOIN cliente c ON c.id = p.cliente_id
      WHERE p.chave_idempotencia = $1`,
    [chave, prazoCriandoMs]
  )
  return resultado.rows[0] ?? null
}

// O cliente existente não muda (ADR 0014, decisão 4). INSERT e SELECT em comandos separados. Devolve
// `{ id, anonimizado }`. FOR KEY SHARE (CIT-382): espera uma anonimização em curso e lê o resultado dela.
export async function inserirOuBuscarCliente(executor, cliente) {
  await executor.query(
    `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (documento) DO NOTHING`,
    [cliente.tipoPessoa, cliente.documento, cliente.nome, cliente.email, cliente.telefone]
  )
  const resultado = await executor.query(
    'SELECT id, anonimizado_em IS NOT NULL AS anonimizado FROM cliente WHERE documento = $1 FOR KEY SHARE',
    [cliente.documento]
  )
  return resultado.rows[0]
}

// null se a chave já foi usada; senão `{ id, posse }`. O aceite (CIT-62) é gravado aqui
// e só aqui: `aceite_em = now()` é o mesmo instante de `criado_em` e da 1ª posse.
export async function inserirPedido(executor, pedido) {
  const resultado = await executor.query(
    `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, criando_desde, ciclo, itens,
                         total_centavos, versao_tabela_precos, contato_nome, contato_email, contato_telefone, request_id,
                         aceite_em, versao_termos, versao_privacidade, ip_aceite, cupom_id, primeira_fatura_contas_centavos)
     VALUES ($1, $2, $3, 'criando', now(), $4, $5::jsonb, $6, $7, $8, $9, $10, $11, now(), $12, $13, $14::inet, $15, $16)
     ON CONFLICT (chave_idempotencia) DO NOTHING
     RETURNING id, criando_desde::text AS posse`,
    [
      pedido.clienteId, pedido.chave, pedido.corpoHash, pedido.ciclo, pedido.itens, pedido.totalCentavos,
      pedido.versaoTabela, pedido.contatoNome, pedido.contatoEmail, pedido.contatoTelefone, pedido.requestId,
      pedido.versaoTermos, pedido.versaoPrivacidade, pedido.ipAceite,
      pedido.cupomId ?? null, pedido.primeiraFaturaCentavos ?? null
    ]
  )
  return resultado.rows[0] ?? null
}

export async function inserirDominios(executor, pedidoId, dominios) {
  for (const dominio of dominios) {
    await executor.query(
      'INSERT INTO pedido_dominio (pedido_id, nome, tipo, papel) VALUES ($1, $2, $3, $4)',
      [pedidoId, dominio.nome, dominio.tipo, dominio.papel]
    )
  }
}

// Dados para os passos 3 e 4 (criação e retomada): o cliente e o snapshot do pedido.
export async function buscarDadosDoFluxo(executor, pedidoId) {
  const resultado = await executor.query(
    `SELECT p.ciclo, p.itens, p.total_centavos, p.primeira_fatura_contas_centavos, p.contato_nome, p.contato_email,
            c.id AS cliente_id, c.documento, c.nome, c.email, c.telefone, c.asaas_cliente_id, c.asaas_contato_confere
       FROM pedido p JOIN cliente c ON c.id = p.cliente_id
      WHERE p.id = $1`,
    [pedidoId]
  )
  return resultado.rows[0]
}

// Grava o id do Asaas e se o cadastro dele confere com a linha, só se ainda não houver
// um id; senão devolve o gravado por outro pedido. `{ asaasClienteId, contatoConfere }`.
export async function gravarAsaasClienteId(executor, clienteId, asaasClienteId, contatoConfere) {
  const resultado = await executor.query(
    `UPDATE cliente SET asaas_cliente_id = $1, asaas_contato_confere = $3
      WHERE id = $2 AND asaas_cliente_id IS NULL
      RETURNING asaas_cliente_id, asaas_contato_confere`,
    [asaasClienteId, clienteId, contatoConfere]
  )
  const linha = resultado.rows[0] ??
    (await executor.query('SELECT asaas_cliente_id, asaas_contato_confere FROM cliente WHERE id = $1', [clienteId])).rows[0]
  return { asaasClienteId: linha.asaas_cliente_id, contatoConfere: linha.asaas_contato_confere }
}

export async function temPosse(executor, pedidoId, posse) {
  const resultado = await executor.query(
    `SELECT 1 FROM pedido WHERE id = $1 AND estado = 'criando' AND criando_desde = $2::timestamptz`,
    [pedidoId, posse]
  )
  return resultado.rows.length > 0
}

// false = posse perdida para uma retomada (nenhum `token_hash` gravado: a retomada grava o seu).
export async function concluirPedido(executor, pedidoId, posse, faturaRetida, tokenHash) {
  const resultado = await executor.query(
    `UPDATE pedido SET estado = 'aguardando_pagamento', criando_desde = NULL, fatura_retida = $3, token_hash = $4
      WHERE id = $1 AND estado = 'criando' AND criando_desde = $2::timestamptz`,
    [pedidoId, posse, faturaRetida, tokenHash]
  )
  return resultado.rowCount > 0
}

// Reenvio pela mesma chave (ADR 0016): o token novo substitui o anterior num único UPDATE,
// e o 201 é montado do retorno (estado e token coerentes). null se o pedido ainda está em
// `criando` ou falhou.
export async function rotacionarToken(executor, pedidoId, tokenHash) {
  const resultado = await executor.query(
    `UPDATE pedido SET token_hash = $2
      WHERE id = $1 AND estado NOT IN ('criando', 'falhou_na_criacao')
      RETURNING estado, fatura_retida`,
    [pedidoId, tokenHash]
  )
  return resultado.rows[0] ?? null
}

// Consulta do status (ADR 0016): só o necessário para a lista branca da resposta.
// null se nenhum pedido tem o hash.
export async function buscarStatusPorToken(executor, tokenHash) {
  const resultado = await executor.query(
    `SELECT p.estado, p.fatura_retida, (p.dominio_pago_em IS NULL) AS dominio_em_aberto,
            EXISTS (SELECT 1 FROM pedido_dominio d WHERE d.pedido_id = p.id AND d.tipo = 'novo') AS dominio_novo,
            (SELECT a.url_primeira_fatura FROM assinatura a WHERE a.pedido_id = p.id AND a.tipo = 'contas') AS url_contas,
            (SELECT a.url_primeira_fatura FROM assinatura a WHERE a.pedido_id = p.id AND a.tipo = 'dominios') AS url_dominios
       FROM pedido p
      WHERE p.token_hash = $1`,
    [tokenHash]
  )
  return resultado.rows[0] ?? null
}

export async function marcarFalha(executor, pedidoId, posse, motivo) {
  const resultado = await executor.query(
    `UPDATE pedido SET estado = 'falhou_na_criacao', falha_motivo = $3, criando_desde = NULL
      WHERE id = $1 AND estado = 'criando' AND criando_desde = $2::timestamptz`,
    [pedidoId, posse, motivo]
  )
  return resultado.rowCount > 0
}

// Pedidos com cupom presos em `criando` além do prazo (varredura `criacao-abandonada`, CIT-100).
export async function buscarCriacoesAbandonadas(executor, prazoMs, lote) {
  const resultado = await executor.query(
    `SELECT id FROM pedido
      WHERE estado = 'criando' AND cupom_id IS NOT NULL AND criando_desde < now() - $1 * interval '1 millisecond'
      ORDER BY criando_desde, id
      LIMIT $2`,
    [prazoMs, lote]
  )
  return resultado.rows.map(({ id }) => id)
}

// Posse atômica da retomada: só um UPDATE pega a linha; null se outro já pegou.
export async function retomarPedido(executor, pedidoId, prazoCriandoMs) {
  const resultado = await executor.query(
    `UPDATE pedido SET criando_desde = clock_timestamp()
      WHERE id = $1 AND estado = 'criando' AND criando_desde < now() - $2 * interval '1 millisecond'
      RETURNING criando_desde::text AS posse`,
    [pedidoId, prazoCriandoMs]
  )
  return resultado.rows[0]?.posse ?? null
}

export async function inserirAssinatura(executor, assinatura) {
  await executor.query(
    `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, asaas_assinatura_id, url_primeira_fatura,
                             cobranca_com_cupom_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      assinatura.pedidoId, assinatura.clienteId, assinatura.tipo, assinatura.ciclo, assinatura.valorCentavos,
      assinatura.asaasAssinaturaId, assinatura.url, assinatura.cobrancaComCupomId ?? null
    ]
  )
}

export async function buscarFaturas(executor, pedidoId) {
  const resultado = await executor.query(
    'SELECT tipo, url_primeira_fatura AS url FROM assinatura WHERE pedido_id = $1 ORDER BY tipo',
    [pedidoId]
  )
  return resultado.rows
}
