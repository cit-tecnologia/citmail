// Caixas de e-mail do painel (CIT-81): lista do banco local, sem consulta à Skymail (`fonte: 'local'`): os titulares,
// derivados do pedido (`id` nulo), e as caixas adicionais de `caixa_adicional` (CIT-84). Titular: uma caixa por pedido `ativo` do cliente da sessão (`contato@<domínio principal>`, o titular
// criado pelo provisionamento), na ordem de criação, até `TETO_CAIXAS`. O tamanho vem da auditoria `caixa_criada`
// (a cota gravada de fato na Skymail), com `planoDoPedido` como fallback sem auditoria (dado legado) ou com auditoria
// sem `detalhes.plano` válido. O estado é o da conta do titular, relido na mesma consulta. Linha fora do formato é
// descartada, nunca um 500 pelo schema; o descarte volta em `descartes` (`pedidoId` e motivo) para a rota registrar
// no log. `atualizadoEm` é o instante da leitura, não de uma sincronização. Sem endereço no log.
import { ESTADOS_VIVOS, TETO_CAIXAS } from '../caixas/vocabulario.js'
import { LOCAL_TITULAR, normalizarDominio, planoDoPedido, TIPOS_CONTA } from '../provisionamento/job.js'

export { TETO_CAIXAS }
// Criações que falharam nas últimas 24 h (`nao_criada`), além do teto de caixas.
export const TETO_NAO_CRIADAS = 5

const SELECT_CAIXAS = `SELECT p.id AS pedido_id, p.ciclo, d.nome AS dominio, t.estado AS conta_estado, a.plano, a.ocorrido_em, p.itens,
         (SELECT json_object_agg(q.tipo, q.quantidade)
            FROM assinatura_quantidade q
            JOIN assinatura s ON s.id = q.assinatura_id
           WHERE s.pedido_id = p.id AND s.tipo = 'contas') AS quantidades
    FROM pedido p
    JOIN pedido_dominio d ON d.pedido_id = p.id AND d.papel = 'principal'
    LEFT JOIN conta_titular t ON t.cliente_id = p.cliente_id
    LEFT JOIN LATERAL (
      SELECT x.detalhes->>'plano' AS plano, x.ocorrido_em
        FROM auditoria x
       WHERE x.alvo_tipo = 'pedido' AND x.alvo_id = p.id::text AND x.acao = 'caixa_criada' AND x.resultado = 'sucesso'
       ORDER BY x.ocorrido_em, x.id
       LIMIT 1
    ) a ON true
   WHERE p.cliente_id = $1 AND p.estado = 'ativo'
   ORDER BY p.criado_em, p.id
   LIMIT $2`

// Adicionais vivas e, depois, as que falharam há menos de 24 h sem outra viva no mesmo endereço.
const SELECT_ADICIONAIS = `SELECT c.id, c.endereco, c.tamanho, c.estado, c.criada_em, t.estado AS conta_estado, o.codigo, e.codigo AS exclusao_codigo
    FROM caixa_adicional c
    JOIN pedido p ON p.id = c.pedido_id
    LEFT JOIN conta_titular t ON t.cliente_id = c.cliente_id
    LEFT JOIN LATERAL (
      SELECT x.codigo FROM caixa_operacao x WHERE x.caixa_id = c.id AND x.acao = 'criar' ORDER BY x.criado_em DESC LIMIT 1
    ) o ON true
    LEFT JOIN LATERAL (
      SELECT x.codigo FROM caixa_operacao x
       WHERE x.caixa_id = c.id AND x.acao = 'excluir' AND x.estado = 'falhou' AND x.concluida_em > $3::timestamptz - interval '24 hours'
       ORDER BY x.concluida_em DESC LIMIT 1
    ) e ON true
   WHERE c.cliente_id = $1 AND p.estado = 'ativo' AND (
     c.estado = ANY($2::text[])
     OR (c.estado = 'falhou' AND c.encerrada_em > $3::timestamptz - interval '24 hours' AND NOT EXISTS (
       SELECT 1 FROM caixa_adicional v WHERE v.endereco = c.endereco AND v.estado = ANY($2::text[]))))
   ORDER BY (c.estado = 'falhou'), CASE WHEN c.estado = 'falhou' THEN c.encerrada_em END DESC, c.criada_em, c.id`

// Devolve `{ caixa }` ou `{ motivo }` (linha descartada).
function caixaDa(linha) {
  if (typeof linha.dominio !== 'string') return { motivo: 'dominio_invalido' }
  const dominio = normalizarDominio(linha.dominio)
  if (dominio.length === 0 || /[\s@]/.test(dominio)) return { motivo: 'dominio_invalido' }
  const tamanho = TIPOS_CONTA.includes(linha.plano)
    ? linha.plano
    : planoDoPedido({ quantidades: linha.quantidades, itens: linha.itens })?.plano
  if (!TIPOS_CONTA.includes(tamanho)) return { motivo: 'plano_invalido' }
  return {
    caixa: {
      id: null,
      endereco: `${LOCAL_TITULAR}@${dominio}`,
      tamanho,
      // A rota só chega aqui com conta `ativa` (`exigirSessao` dá 403 `conta_suspensa` à suspensa por
      // inadimplência e 401 às demais `suspensa` e à `cancelada`, ADR 0018); o estado `suspensa` fica para quem
      // chamar `lerCaixasDoPainel` direto.
      estado: linha.conta_estado === 'suspensa' ? 'suspensa' : 'ativa',
      criadaEm: linha.ocorrido_em ? linha.ocorrido_em.toISOString() : null
    }
  }
}

function adicionalDa(linha) {
  const caixa = {
    id: linha.id,
    endereco: linha.endereco,
    tamanho: linha.tamanho,
    estado: linha.estado === 'falhou' ? 'nao_criada' : linha.estado,
    criadaEm: linha.criada_em.toISOString()
  }
  if (caixa.estado === 'ativa' && linha.conta_estado === 'suspensa') caixa.estado = 'suspensa'
  if (caixa.estado === 'nao_criada') caixa.motivo = linha.codigo
  // CIT-85: a exclusão pedida há menos de 24 h não aconteceu.
  if (caixa.estado === 'ativa' && linha.exclusao_codigo) caixa.exclusaoFalhou = linha.exclusao_codigo
  return caixa
}

/** Titular de cada pedido `ativo` do cliente: `[{ pedidoId, dominio, ciclo, caixa?, motivo? }]` (`motivo`: descartado). */
export async function lerTitulares(executor, clienteId) {
  const { rows } = await executor.query(SELECT_CAIXAS, [clienteId, TETO_CAIXAS])
  return rows.map((linha) => {
    const { caixa, motivo } = caixaDa(linha)
    return {
      pedidoId: String(linha.pedido_id), dominio: caixa ? normalizarDominio(linha.dominio) : null, ciclo: linha.ciclo, caixa, motivo
    }
  })
}

/**
 * `GET /api/painel/caixas`: `{ corpo, descartes: [{ pedidoId, motivo }], titulares }`. `agora`: ms. Titulares, adicionais
 * (juntos, até `TETO_CAIXAS`) e as não criadas das últimas 24 h (até `TETO_NAO_CRIADAS`). `cobrancaEmAjuste` (CIT-85): há
 * caixa já excluída com a redução da cobrança em andamento.
 */
export async function lerCaixasDoPainel({ banco, conta, agora }) {
  const titulares = await lerTitulares(banco, conta.cliente_id)
  const { rows } = await banco.query(SELECT_ADICIONAIS, [conta.cliente_id, ESTADOS_VIVOS, new Date(agora).toISOString()])
  const { rows: [{ em_ajuste: emAjuste }] } = await banco.query(
    `SELECT EXISTS (SELECT 1 FROM caixa_operacao WHERE cliente_id = $1 AND estado = 'cobranca_pendente') AS em_ajuste`,
    [conta.cliente_id]
  )
  const adicionais = rows.map(adicionalDa)
  const vivas = [
    ...titulares.filter((t) => t.caixa).map((t) => t.caixa), ...adicionais.filter((c) => c.estado !== 'nao_criada')
  ].slice(0, TETO_CAIXAS)
  const naoCriadas = adicionais.filter((c) => c.estado === 'nao_criada').slice(0, TETO_NAO_CRIADAS)
  return {
    corpo: {
      fonte: 'local',
      atualizadoEm: new Date(agora).toISOString(),
      caixas: [...vivas, ...naoCriadas],
      ...(emAjuste ? { cobrancaEmAjuste: true } : {})
    },
    descartes: titulares.filter((t) => !t.caixa).map(({ pedidoId, motivo }) => ({ pedidoId, motivo })),
    titulares
  }
}
