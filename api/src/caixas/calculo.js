// Quantidade de contas e valor ao criar uma caixa (CIT-84, regra 2): a mesma conta na prévia, na rota e no job. "Caixas
// do tipo" são o titular, se for desse tamanho, mais as adicionais `criando`, `ativa` e `excluindo`, sem a da própria
// operação. `de = para` é licença a nomear: a conta já é paga e a cobrança não muda. Só banco, sem Asaas nem Skymail.
import { avaliar, lerEstado, quantidadesAtuais, retratoDoPedido } from '../assinaturas/quantidade.js'
import { lerTitulares } from '../painel/caixas.js'
import { calcularOrcamento, cascataCentavos } from '../precos/servico.js'
import { CONTAS, LIMITES } from '../precos/tabela.js'
import { ESTADOS_VIVOS, TETO_CAIXAS } from './vocabulario.js'

export function calcularQuantidadeAlvo({ tipo, caixasDoTipo, pagas }) {
  return Math.max(caixasDoTipo + 1, pagas, LIMITES.minimoPorTipo[tipo])
}

/** Prévia pura. `contas`: quantidades pagas por tipo; valores em centavos do ciclo, os do `PUT` da assinatura. */
export function montarPrevia({ ciclo, contas, addons = {}, tipo, caixasDoTipo }) {
  const de = contas[tipo] ?? 0
  const para = calcularQuantidadeAlvo({ tipo, caixasDoTipo, pagas: de })
  const valor = (quantidades) => calcularOrcamento({ ciclo, contas: quantidades, addons }).totais.recorrente_ciclo_centavos
  return {
    de,
    para,
    mudaValor: para !== de,
    valorAtualCentavos: valor(contas),
    valorNovoCentavos: valor({ ...contas, [tipo]: para }),
    minimoAplicado: para > Math.max(caixasDoTipo + 1, de)
  }
}

/** Preço unitário mensal de cada tamanho no ciclo (no anual, com os 20%; sem o desconto de volume). */
export function precosUnitarios(ciclo) {
  return Object.fromEntries(Object.entries(CONTAS).map(([tipo, atual]) =>
    [tipo, cascataCentavos(atual, 1, { conta: true, anual: ciclo === 'anual' }).unit_cobrado_centavos]))
}

const recusar = (status, erro) => ({ recusa: { status, corpo: { erro } } })

/**
 * Avalia a criação de uma caixa de `tipo` para o cliente: `{ recusa: { status, corpo } }` ou `{ pedidoId, assinaturaId,
 * dominio, ciclo, previa }`. `operacao` (`{ id, caixa_id }`): a do job, que não conta a si mesma.
 */
export async function avaliarCriacao(executor, { clienteId, tipo, operacao = null }) {
  const titulares = await lerTitulares(executor, clienteId)
  if (titulares.length > 1) return recusar(409, 'mais_de_um_pedido')
  const [titular] = titulares
  if (!titular?.caixa) return recusar(409, 'cobranca_bloqueada')
  const { rows: [linha] } = await executor.query(
    `SELECT (SELECT a.id FROM assinatura a WHERE a.pedido_id = $2 AND a.cliente_id = $1 AND a.tipo = 'contas') AS assinatura_id,
            EXISTS (SELECT 1 FROM caixa_operacao o WHERE o.cliente_id = $1 AND o.estado NOT IN ('concluida', 'falhou')
                       AND o.id IS DISTINCT FROM $3::uuid) AS operacao_aberta,
            (SELECT count(*)::int FROM caixa_adicional c JOIN pedido p ON p.id = c.pedido_id
              WHERE c.cliente_id = $1 AND p.estado = 'ativo' AND c.estado = ANY($5::text[])
                AND c.id IS DISTINCT FROM $4::uuid) AS total,
            (SELECT count(*)::int FROM caixa_adicional c WHERE c.pedido_id = $2 AND c.estado = ANY($5::text[])
                AND c.tamanho = $6 AND c.id IS DISTINCT FROM $4::uuid) AS do_tipo`,
    [clienteId, titular.pedidoId, operacao?.id ?? null, operacao?.caixa_id ?? null, ESTADOS_VIVOS, tipo]
  )
  if (linha.operacao_aberta) return recusar(409, 'operacao_em_andamento')
  const estado = linha.assinatura_id ? await lerEstado(executor, linha.assinatura_id, clienteId) : null
  if (!estado) return recusar(409, 'cobranca_bloqueada')
  if (estado.pendente) return recusar(409, 'operacao_em_andamento')
  if (titulares.length + linha.total >= TETO_CAIXAS) return recusar(422, 'limite_de_caixas')

  const retrato = retratoDoPedido(estado.itens)
  const contas = quantidadesAtuais(estado, retrato)
  const caixasDoTipo = linha.do_tipo + (titular.caixa.tamanho === tipo ? 1 : 0)
  const para = calcularQuantidadeAlvo({ tipo, caixasDoTipo, pagas: contas[tipo] })
  if (para > LIMITES.contasPorTipo) return recusar(422, 'limite_de_caixas')
  // As recusas da própria cobrança; 200 é `de = para` com tudo em ordem.
  const { recusa } = avaliar(estado, { tipo, quantidade: para, quantidadeEsperada: contas[tipo] })
  if (recusa && recusa.status !== 200) return recusar(409, 'cobranca_bloqueada')
  return {
    pedidoId: titular.pedidoId,
    assinaturaId: estado.id,
    dominio: titular.dominio,
    ciclo: estado.pedido_ciclo,
    previa: montarPrevia({ ciclo: estado.pedido_ciclo, contas, addons: retrato.addons, tipo, caixasDoTipo })
  }
}
