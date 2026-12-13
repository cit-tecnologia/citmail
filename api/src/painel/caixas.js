// Caixas de e-mail do painel (CIT-81): lista derivada do banco local, sem tabela própria nem consulta à Skymail
// (`fonte: 'local'`). Uma caixa por pedido `ativo` do cliente da sessão (`contato@<domínio principal>`, o titular
// criado pelo provisionamento), na ordem de criação, até `TETO_CAIXAS`. O tamanho vem da auditoria `caixa_criada`
// (a cota gravada de fato na Skymail), com `planoDoPedido` como fallback sem auditoria (dado legado) ou com auditoria
// sem `detalhes.plano` válido. O estado é o da conta do titular, relido na mesma consulta. Linha fora do formato é
// descartada, nunca um 500 pelo schema; o descarte volta em `descartes` (`pedidoId` e motivo) para a rota registrar
// no log. `atualizadoEm` é o instante da leitura, não de uma sincronização. Sem endereço no log.
import { LOCAL_TITULAR, normalizarDominio, planoDoPedido, TIPOS_CONTA } from '../provisionamento/job.js'

export const TETO_CAIXAS = 20

const SELECT_CAIXAS = `SELECT p.id AS pedido_id, d.nome AS dominio, t.estado AS conta_estado, a.plano, a.ocorrido_em, p.itens,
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

/** `GET /api/painel/caixas`: `{ corpo, descartes: [{ pedidoId, motivo }] }`. `agora`: ms. */
export async function lerCaixasDoPainel({ banco, conta, agora }) {
  const { rows } = await banco.query(SELECT_CAIXAS, [conta.cliente_id, TETO_CAIXAS])
  const caixas = []
  const descartes = []
  for (const linha of rows) {
    const { caixa, motivo } = caixaDa(linha)
    if (caixa) caixas.push(caixa)
    else descartes.push({ pedidoId: String(linha.pedido_id), motivo })
  }
  return { corpo: { fonte: 'local', atualizadoEm: new Date(agora).toISOString(), caixas }, descartes }
}
