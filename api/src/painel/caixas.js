// Caixas de e-mail do painel (CIT-81): lista derivada do banco local, sem tabela própria nem consulta à Skymail
// (`fonte: 'local'`). Uma caixa por pedido `ativo` do cliente da sessão (`contato@<domínio principal>`, o titular
// criado pelo provisionamento), na ordem de criação, até `TETO_CAIXAS`. O tamanho vem da auditoria `caixa_criada`
// (a cota gravada de fato na Skymail), com `planoDoPedido` só como fallback sem auditoria (dado legado). O estado é
// o da conta do titular, relido na mesma consulta. Linha fora do formato é descartada, nunca um 500 pelo schema.
// `atualizadoEm` é o instante da leitura, não de uma sincronização. Sem endereço no log.
import { LOCAL_TITULAR, normalizarDominio, planoDoPedido, TIPOS_CONTA } from '../provisionamento/job.js'

export const TETO_CAIXAS = 20

const SELECT_CAIXAS = `SELECT d.nome AS dominio, t.estado AS conta_estado, a.plano, a.ocorrido_em, p.itens,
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

function caixaDa(linha) {
  if (typeof linha.dominio !== 'string') return null
  const dominio = normalizarDominio(linha.dominio)
  if (dominio.length === 0 || /[\s@]/.test(dominio)) return null
  let tamanho
  if (linha.ocorrido_em) {
    tamanho = linha.plano
  } else {
    tamanho = planoDoPedido({ quantidades: linha.quantidades, itens: linha.itens })?.plano
  }
  if (!TIPOS_CONTA.includes(tamanho)) return null
  return {
    endereco: `${LOCAL_TITULAR}@${dominio}`,
    tamanho,
    estado: linha.conta_estado === 'suspensa' ? 'suspensa' : 'ativa',
    criadaEm: linha.ocorrido_em ? linha.ocorrido_em.toISOString() : null
  }
}

/** Corpo de `GET /api/painel/caixas`. `agora`: ms. */
export async function lerCaixasDoPainel({ banco, conta, agora }) {
  const { rows } = await banco.query(SELECT_CAIXAS, [conta.cliente_id, TETO_CAIXAS])
  return {
    fonte: 'local',
    atualizadoEm: new Date(agora).toISOString(),
    caixas: rows.map(caixaDa).filter(Boolean)
  }
}
