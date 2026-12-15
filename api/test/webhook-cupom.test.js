// CIT-100 CA6 (D6): o webhook aceita o valor da 1ª fatura de contas (`pedido.primeira_fatura_contas_centavos`) só
// antes do 1º pagamento processado da assinatura; fatura posterior com esse valor é `valor_divergente` com alerta.
// Mesmo molde de `webhook-processamento.test.js`: `criarHandlerWebhook` contra banco temporário migrado (papel da
// aplicação), stub HTTP do Asaas e filas falsas. Pedido do Cenário M: cheio 2000, 1ª fatura com cupom 1646. Só dados fictícios.
// Contrato assumido: `buscarValoresDaAssinatura(executor, assinaturaId, pagamentoId)` devolve também
// `primeira_fatura_contas_centavos` (null sem cupom) e `tem_pagamento_anterior` (outro pagamento, que não
// `pagamentoId`, já processado como pago na mesma assinatura do Asaas).
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { criarHandlerWebhook } from '../src/asaas/webhook-processamento.js';
import { buscarValoresDaAssinatura } from '../src/asaas/webhook-repositorio.js';
import { criarLogger } from '../src/log.js';
import { criarCapturaDeLog } from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';
import {
  criarBancoWebhook, criarFilasFalsas, leituraDoBruto, semearBruto, semearPagamentoNoStub, semearPedido,
} from './webhook-fixtures.js';

const TAG = { tag: '@CIT-100' };
const PROCESSADO = 'processado';
const DIVERGENTE = ['divergente', 'valor_divergente'];

let banco;
let stub;
let filas;
let handler;
let log;
let cupomId;
let sequencia = 0;

before(async () => {
  banco = await criarBancoWebhook();
  stub = await criarStubAsaas();
  log = criarLogger({ level: 'silent', stream: criarCapturaDeLog().stream });
  const { rows } = await banco.admin.query(
    "INSERT INTO cupom (codigo, tipo, valor) VALUES ('PROMO30', 'percentual', 30) RETURNING id"
  );
  cupomId = rows[0].id;
});

after(async () => {
  await stub.fechar();
  await banco.fechar();
});

beforeEach(async () => {
  stub.limpar();
  await banco.limpar();
  filas = criarFilasFalsas();
  handler = criarHandlerWebhook({
    pool: banco.app,
    asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA', timeoutMs: 1000 }),
    filas,
    log,
  });
});

/** Pedido do Cenário M: assinatura de contas em 2000 e, com `cupom`, 1ª fatura de 1646. */
async function pedidoComCupom({ cupom = true, estado = 'aguardando_pagamento', assinaturas, dominios } = {}) {
  const pedido = await semearPedido(banco.admin, { estado, assinaturas: assinaturas ?? { contas: 'sub_contas_1' }, dominios });
  await banco.admin.query('UPDATE pedido SET total_centavos = 2000 WHERE id = $1', [pedido.pedidoId]);
  if (cupom) {
    await banco.admin.query(
      'UPDATE pedido SET cupom_id = $2, primeira_fatura_contas_centavos = 1646 WHERE id = $1', [pedido.pedidoId, cupomId]
    );
  }
  await banco.admin.query("UPDATE assinatura SET valor_centavos = 2000 WHERE pedido_id = $1 AND tipo = 'contas'", [pedido.pedidoId]);
  return pedido;
}

/** Pagamento `reais` na assinatura de contas, com id novo; devolve `[situacao, codigo]` do bruto e o id do bruto. */
async function pagar(pedido, reais, { pagamentoId } = {}) {
  sequencia += 1;
  const id = pagamentoId ?? `pay_cit100_${sequencia}`;
  const referencia = `pedido:${pedido.pedidoId}:contas`;
  semearPagamentoNoStub(stub, { id, value: reais, externalReference: referencia });
  const brutoId = await semearBruto(banco.admin, { pagamentoId: id, referenciaExterna: referencia, valorCentavos: Math.round(reais * 100) });
  await handler({ log }, { brutoId, requestId: 'req-teste' });
  const bruto = await leituraDoBruto(banco.admin, brutoId);
  return { resultado: [bruto.situacao, bruto.codigo], brutoId };
}

/** Pagamento já processado da assinatura (o que o webhook gravaria): prova de que a 1ª cobrança foi paga. */
async function semearPagamentoProcessado(pagamentoId = 'pay_anterior', assinaturaId = 'sub_contas_1') {
  const brutoId = await semearBruto(banco.admin, { pagamentoId, assinaturaId, valorCentavos: 1646 });
  await banco.admin.query(
    "UPDATE asaas_webhook_evento SET situacao = 'processado', processado_em = now(), codigo = 'cobranca_paga' WHERE id = $1", [brutoId]
  );
}

async function alteracaoAplicada(pedido) {
  await banco.admin.query(
    `INSERT INTO assinatura_alteracao (assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos,
                                       versao_tabela, autor_tipo, autor_id, estado, criado_em, concluida_em)
     VALUES ($1, '5gb', 2, 3, 2000, 2850, 'v', 'sistema', $2, 'aplicada', now() - interval '1 day', now() - interval '1 day')`,
    [pedido.assinaturaContasId, randomUUID()]
  );
}

function alertaDivergente(brutoId, pedidoId) {
  return { name: 'webhook', data: { tipo: 'webhook', codigo: 'valor_divergente', brutoId, pedidoId }, opts: { jobId: `alerta-wh-${brutoId}` } };
}

// ---------------------------------------------------------------------------
// CA6: os 5 casos do passo 4
// ---------------------------------------------------------------------------

describe('CA6: valor da 1ª fatura com cupom no webhook', TAG, () => {
  test('CA6: 1646 numa assinatura de contas sem pagamento processado anterior é aceito, sem alerta', async () => {
    const pedido = await pedidoComCupom();
    const { resultado } = await pagar(pedido, 16.46);
    assert.equal(resultado[0], PROCESSADO);
    assert.deepEqual(filas.estado.alertas, []);
    assert.equal((await banco.admin.query('SELECT estado FROM pedido WHERE id = $1', [pedido.pedidoId])).rows[0].estado, 'pago');
  });

  test('CA6: 2000 (o valor cheio) é aceito sempre, antes e depois do 1º pagamento', async () => {
    const pedido = await pedidoComCupom();
    assert.equal((await pagar(pedido, 20)).resultado[0], PROCESSADO);
    await semearPagamentoProcessado();
    assert.equal((await pagar(pedido, 20)).resultado[0], PROCESSADO);
    assert.deepEqual(filas.estado.alertas, []);
  });

  test('CA6: 1646 depois de um pagamento processado da mesma assinatura sai valor_divergente, com alerta', async () => {
    const pedido = await pedidoComCupom({ estado: 'ativo' });
    await semearPagamentoProcessado();
    const { resultado, brutoId } = await pagar(pedido, 16.46);
    assert.deepEqual(resultado, DIVERGENTE);
    assert.deepEqual(filas.estado.alertas, [alertaDivergente(brutoId, pedido.pedidoId)]);
  });

  test('CA6: 1646 depois de um pagamento processado, também com alteração aplicada, sai valor_divergente com alerta', async () => {
    const pedido = await pedidoComCupom({ estado: 'ativo' });
    await semearPagamentoProcessado();
    await alteracaoAplicada(pedido);
    const { resultado, brutoId } = await pagar(pedido, 16.46);
    assert.deepEqual(resultado, DIVERGENTE);
    assert.deepEqual(filas.estado.alertas, [alertaDivergente(brutoId, pedido.pedidoId)]);
  });

  test('CA6: 1500 (outro valor qualquer) sai valor_divergente mesmo antes do 1º pagamento', async () => {
    const pedido = await pedidoComCupom();
    const { resultado, brutoId } = await pagar(pedido, 15);
    assert.deepEqual(resultado, DIVERGENTE);
    assert.deepEqual(filas.estado.alertas, [alertaDivergente(brutoId, pedido.pedidoId)]);
  });

  test('CA6: na assinatura de domínios, 1646 é recusado (o cupom só vale nas contas)', async () => {
    const pedido = await pedidoComCupom({
      assinaturas: { contas: 'sub_contas_1', dominios: 'sub_dom_1' },
      dominios: [{ nome: 'exemplo-novo.com.br', tipo: 'novo', papel: 'principal' }],
    });
    const referencia = `pedido:${pedido.pedidoId}:dominios`;
    semearPagamentoNoStub(stub, { id: 'pay_dom_1', subscription: 'sub_dom_1', status: 'CONFIRMED', value: 16.46, externalReference: referencia });
    const brutoId = await semearBruto(banco.admin, {
      evento: 'PAYMENT_CONFIRMED', pagamentoId: 'pay_dom_1', assinaturaId: 'sub_dom_1', status: 'CONFIRMED',
      valorCentavos: 1646, referenciaExterna: referencia,
    });
    await handler({ log }, { brutoId });
    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], DIVERGENTE);
  });

  test('CA6: pedido sem cupom: 1646 sai valor_divergente (só vale o valor com cupom gravado no pedido)', async () => {
    const pedido = await pedidoComCupom({ cupom: false });
    assert.deepEqual((await pagar(pedido, 16.46)).resultado, DIVERGENTE);
  });

  test('CA6: o reenvio do mesmo pagamento de 1646 não vira valor_divergente (o evento do próprio pagamento não conta como anterior)', async () => {
    const pedido = await pedidoComCupom();
    assert.equal((await pagar(pedido, 16.46, { pagamentoId: 'pay_reenvio' })).resultado[0], PROCESSADO);
    const repeticao = await pagar(pedido, 16.46, { pagamentoId: 'pay_reenvio' });
    assert.notDeepEqual(repeticao.resultado, DIVERGENTE);
    assert.deepEqual(filas.estado.alertas, []);
  });

  test('CA6: um evento anterior de outra assinatura não impede o 1646 desta', async () => {
    const pedido = await pedidoComCupom();
    await semearPagamentoProcessado('pay_de_outra', 'sub_outra_assinatura');
    assert.equal((await pagar(pedido, 16.46)).resultado[0], PROCESSADO);
  });

  test('CA6: um evento anterior ainda não processado (pendente) não conta como pagamento anterior', async () => {
    const pedido = await pedidoComCupom();
    await semearBruto(banco.admin, { pagamentoId: 'pay_pendente', valorCentavos: 1646 });
    assert.equal((await pagar(pedido, 16.46)).resultado[0], PROCESSADO);
  });
});

// ---------------------------------------------------------------------------
// CA6: a consulta
// ---------------------------------------------------------------------------

describe('CA6: buscarValoresDaAssinatura com cupom', TAG, () => {
  test('CA6: devolve a 1ª fatura gravada no pedido e tem_pagamento_anterior false sem pagamento processado', async () => {
    const pedido = await pedidoComCupom();
    const valores = await buscarValoresDaAssinatura(banco.app, pedido.assinaturaContasId, 'pay_qualquer');
    assert.equal(valores.primeira_fatura_contas_centavos, 1646);
    assert.equal(valores.tem_pagamento_anterior, false);
  });

  test('CA6: tem_pagamento_anterior é true com outro pagamento processado e false quando o único é o próprio pagamento', async () => {
    const pedido = await pedidoComCupom();
    await semearPagamentoProcessado('pay_anterior');
    assert.equal((await buscarValoresDaAssinatura(banco.app, pedido.assinaturaContasId, 'pay_novo')).tem_pagamento_anterior, true);
    assert.equal((await buscarValoresDaAssinatura(banco.app, pedido.assinaturaContasId, 'pay_anterior')).tem_pagamento_anterior, false);
  });

  test('CA6: sem cupom a 1ª fatura vem null', async () => {
    const pedido = await pedidoComCupom({ cupom: false });
    const valores = await buscarValoresDaAssinatura(banco.app, pedido.assinaturaContasId, 'pay_qualquer');
    assert.equal(valores.primeira_fatura_contas_centavos, null);
  });
});
