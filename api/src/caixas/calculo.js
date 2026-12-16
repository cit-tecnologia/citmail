// Quantidade de contas e valor ao criar (CIT-84, regra 2) e ao excluir uma caixa (CIT-85): a mesma conta na prévia, na rota e no job. "Caixas
// do tipo" são o titular, se for desse tamanho, mais as adicionais `criando`, `ativa` e `excluindo`, sem a da própria
// operação. `de = para` é licença a nomear: a conta já é paga e a cobrança não muda. Só banco, sem Asaas nem Skymail.
import { avaliar, lerEstado, quantidadesAtuais, retratoDoPedido } from '../assinaturas/quantidade.js'
import { lerTitulares } from '../painel/caixas.js'
import { calcularOrcamento, cascataCentavos } from '../precos/servico.js'
import { LOCAL_TITULAR } from '../provisionamento/job.js'
import { CONTAS, LIMITES } from '../precos/tabela.js'
import { ESTADOS_VIVOS, TETO_CAIXAS } from './vocabulario.js'

export function calcularQuantidadeAlvo({ tipo, caixasDoTipo, pagas }) {
  return Math.max(caixasDoTipo + 1, pagas, LIMITES.minimoPorTipo[tipo])
}

const valorDoCiclo = (ciclo, contas, addons) => calcularOrcamento({ ciclo, contas, addons }).totais.recorrente_ciclo_centavos

/** Prévia pura. `contas`: quantidades pagas por tipo; valores em centavos do ciclo, os do `PUT` da assinatura. */
export function montarPrevia({ ciclo, contas, addons = {}, tipo, caixasDoTipo }) {
  const de = contas[tipo] ?? 0
  const para = calcularQuantidadeAlvo({ tipo, caixasDoTipo, pagas: de })
  return {
    de,
    para,
    mudaValor: para !== de,
    valorAtualCentavos: valorDoCiclo(ciclo, contas, addons),
    valorNovoCentavos: valorDoCiclo(ciclo, { ...contas, [tipo]: para }, addons),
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

// Recusa de `avaliar` → motivo do bloqueio da exclusão.
function bloqueioDa({ corpo }) {
  if (corpo.erro === 'cancelamento_solicitado') return 'cancelamento_solicitado'
  if (corpo.erro !== 'dados_invalidos') return 'exclusao_indisponivel'
  return corpo.campos.some((campo) => campo.startsWith('contas')) ? 'minimo_do_tipo' : 'limite_de_addons'
}

/**
 * Avalia a exclusão da caixa adicional `caixaId` do cliente (CIT-85, regras 1 e 2): `{ recusa }` (404, a caixa não é dele ou
 * já saiu), `{ bloqueio, caixa }` ou `{ caixa, pedidoId, assinaturaId, asaasAssinaturaId, ciclo, previa }`. `para` é sempre
 * uma conta paga a menos. `operacao` (`{ id }`): a do job, que espera a caixa já em `excluindo`. `divergente`: há mais
 * caixas do tipo do que contas pagas (erro anterior, para a equipe).
 */
export async function avaliarExclusao(executor, { clienteId, caixaId, operacao = null }) {
  const { rows: [caixa] } = await executor.query(
    `SELECT c.id, c.endereco, c.tamanho, c.estado, c.pedido_id FROM caixa_adicional c JOIN pedido p ON p.id = c.pedido_id
      WHERE c.id = $1 AND c.cliente_id = $2 AND p.cliente_id = $2 AND c.estado = ANY($3::text[])`,
    [caixaId, clienteId, ESTADOS_VIVOS]
  )
  if (!caixa) return recusar(404, 'caixa_nao_encontrada')
  const bloquear = (bloqueio, extra) => ({ bloqueio, caixa, ...extra })
  const { rows: [linha] } = await executor.query(
    `SELECT (SELECT a.id FROM assinatura a WHERE a.pedido_id = $2 AND a.cliente_id = $1 AND a.tipo = 'contas') AS assinatura_id,
            EXISTS (SELECT 1 FROM caixa_operacao o WHERE o.cliente_id = $1 AND o.estado NOT IN ('concluida', 'falhou')
                       AND o.id IS DISTINCT FROM $3::uuid) AS operacao_aberta,
            (SELECT count(*)::int FROM caixa_adicional c WHERE c.pedido_id = $2 AND c.estado = ANY($5::text[])
                AND c.tamanho = $6 AND c.id <> $4) AS do_tipo`,
    [clienteId, caixa.pedido_id, operacao?.id ?? null, caixa.id, ESTADOS_VIVOS, caixa.tamanho]
  )
  if (linha.operacao_aberta) return bloquear('cobranca_em_ajuste')
  if (caixa.estado !== (operacao ? 'excluindo' : 'ativa')) return bloquear('exclusao_indisponivel')
  const titular = (await lerTitulares(executor, clienteId)).find((t) => t.pedidoId === caixa.pedido_id)
  const doPedido = titular?.caixa && caixa.endereco.endsWith(`@${titular.dominio}`) && !caixa.endereco.startsWith(`${LOCAL_TITULAR}@`)
  const estado = linha.assinatura_id ? await lerEstado(executor, linha.assinatura_id, clienteId) : null
  if (!doPedido || !estado) return bloquear('exclusao_indisponivel')
  if (estado.pendente) return bloquear('cobranca_em_ajuste')

  const retrato = retratoDoPedido(estado.itens)
  const contas = quantidadesAtuais(estado, retrato)
  const de = contas[caixa.tamanho]
  const para = de - 1
  const { recusa } = avaliar(estado, { tipo: caixa.tamanho, quantidade: para, quantidadeEsperada: de })
  if (recusa && para >= 0) return bloquear(bloqueioDa(recusa))
  if (para < linha.do_tipo + (titular.caixa.tamanho === caixa.tamanho ? 1 : 0)) {
    return bloquear('exclusao_indisponivel', { divergente: true })
  }
  return {
    caixa,
    pedidoId: caixa.pedido_id,
    assinaturaId: estado.id,
    asaasAssinaturaId: estado.asaas_assinatura_id,
    ciclo: estado.pedido_ciclo,
    previa: {
      de,
      para,
      mudaValor: true,
      valorAtualCentavos: valorDoCiclo(estado.pedido_ciclo, contas, retrato.addons),
      valorNovoCentavos: valorDoCiclo(estado.pedido_ciclo, { ...contas, [caixa.tamanho]: para }, retrato.addons)
    }
  }
}
