// CIT-100 CA6 (D6): o webhook aceita o valor da 1ª fatura de contas (`pedido.primeira_fatura_contas_centavos`) só
// na cobrança que nasceu com ele; outra fatura com esse valor é `valor_divergente` com alerta.
// Mesmo molde de `webhook-processamento.test.js`: `criarHandlerWebhook` contra banco temporário migrado (papel da
// aplicação), stub HTTP do Asaas e filas falsas. Pedido do Cenário M: cheio 2000, 1ª fatura com cupom 1646. Só dados fictícios.
// O valor com cupom só vale na cobrança gravada na criação (`assinatura.cobranca_com_cupom_id`), em qualquer ordem.
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { criarHandlerWebhook } from '../src/asaas/webhook-processamento.js';
import { buscarSituacaoCupom } from '../src/precos/cupom.js';
import { criarLogger } from '../src/log.js';
import { criarCapturaDeLog } from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';
import {
  criarBancoWebhook, criarFilasFalsas, eventosPublicados, leituraDoBruto, semearBruto, semearPagamentoNoStub, semearPedido,
} from './webhook-fixtures.js';

const TAG = { tag: '@CIT-100' };
const COM_CUPOM = 'pay_com_cupom';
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
    "INSERT INTO cupom (codigo, tipo, valor) VALUES ('PROMO030', 'percentual', 30) RETURNING id"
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
  await banco.admin.query(
    "UPDATE assinatura SET valor_centavos = 2000, cobranca_com_cupom_id = $2 WHERE pedido_id = $1 AND tipo = 'contas'",
    [pedido.pedidoId, cupom ? COM_CUPOM : null]
  );
  return pedido;
}

/** Espera o handler passar da 1ª conferência e parar numa trava do banco. */
async function esperarTrava() {
  for (let i = 0; ; i += 1) {
    const { rows } = await banco.admin.query(
      "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
    );
    if (rows.length > 0) return;
    assert.ok(i < 200, 'o handler deveria esperar a trava do pedido');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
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

function alertaDe(codigo, brutoId, pedidoId) {
  return { name: 'webhook', data: { tipo: 'webhook', codigo, brutoId, pedidoId }, opts: { jobId: `alerta-wh-${brutoId}` } };
}
const alertaDivergente = (brutoId, pedidoId) => alertaDe('valor_divergente', brutoId, pedidoId);

// ---------------------------------------------------------------------------
// CA6: os 5 casos do passo 4
// ---------------------------------------------------------------------------

describe('CA6: valor da 1ª fatura com cupom no webhook', TAG, () => {
  test('CA6: 1646 na cobrança gravada é aceito, sem alerta', async () => {
    const pedido = await pedidoComCupom();
    const { resultado } = await pagar(pedido, 16.46, { pagamentoId: COM_CUPOM });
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

  test('CA6: 1646 noutra cobrança, depois de um pagamento processado, sai valor_divergente, com alerta', async () => {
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

  test('CIT-84: depois de criar uma caixa (2000 → 2850), 2850 é aceito e 1646 só na cobrança gravada', async () => {
    const pedido = await pedidoComCupom({ estado: 'ativo' });
    await alteracaoAplicada(pedido);
    await banco.admin.query('UPDATE assinatura SET valor_centavos = 2850 WHERE id = $1', [pedido.assinaturaContasId]);
    assert.notEqual((await pagar(pedido, 28.5)).resultado[0], 'divergente');
    assert.notEqual((await pagar(pedido, 16.46, { pagamentoId: COM_CUPOM })).resultado[0], 'divergente');
    assert.deepEqual((await pagar(pedido, 16.46)).resultado, ['divergente', 'valor_divergente']);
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
    assert.equal((await pagar(pedido, 16.46, { pagamentoId: COM_CUPOM })).resultado[0], PROCESSADO);
    const repeticao = await pagar(pedido, 16.46, { pagamentoId: COM_CUPOM });
    assert.notDeepEqual(repeticao.resultado, DIVERGENTE);
    assert.deepEqual(filas.estado.alertas, []);
  });

  test('CA6: 1646 noutra cobrança sai valor_divergente mesmo sem nenhum pagamento anterior', async () => {
    const pedido = await pedidoComCupom();
    assert.deepEqual((await pagar(pedido, 16.46)).resultado, DIVERGENTE);
  });

  test('CA6: a 2ª cobrança (2000) paga antes da 1ª não impede o 1646 da cobrança com cupom', async () => {
    const pedido = await pedidoComCupom();
    assert.equal((await pagar(pedido, 20)).resultado[0], PROCESSADO);
    assert.equal((await pagar(pedido, 16.46, { pagamentoId: COM_CUPOM })).resultado[0], PROCESSADO);
    assert.deepEqual(filas.estado.alertas, []);
  });

  test('CA6: outro valor na cobrança com cupom (1500) sai valor_divergente', async () => {
    const pedido = await pedidoComCupom();
    assert.deepEqual((await pagar(pedido, 15, { pagamentoId: COM_CUPOM })).resultado, DIVERGENTE);
  });

  test('CA6: dois pagamentos de 1646 ao mesmo tempo: só o da cobrança gravada é processado', async () => {
    const pedido = await pedidoComCupom();
    const [certo, outro] = await Promise.all([
      pagar(pedido, 16.46, { pagamentoId: COM_CUPOM }), pagar(pedido, 16.46, { pagamentoId: 'pay_simultaneo' }),
    ]);
    assert.equal(certo.resultado[0], PROCESSADO);
    assert.deepEqual(outro.resultado, DIVERGENTE);
    assert.deepEqual(filas.estado.alertas, [alertaDivergente(outro.brutoId, pedido.pedidoId)]);
  });

  test('CA6: o valor é conferido de novo sob a trava do pedido: mudança entre a 1ª conferência e a trava sai valor_divergente', async () => {
    const pedido = await pedidoComCupom();
    const trava = await banco.admin.connect();
    let pagamento;
    try {
      await trava.query('BEGIN');
      await trava.query('SELECT 1 FROM pedido WHERE id = $1 FOR UPDATE', [pedido.pedidoId]);
      pagamento = pagar(pedido, 16.46, { pagamentoId: COM_CUPOM });
      await esperarTrava();
      await trava.query("UPDATE assinatura SET cobranca_com_cupom_id = 'pay_trocada' WHERE id = $1", [pedido.assinaturaContasId]);
      await trava.query('COMMIT');
    } finally {
      trava.release();
    }
    const { resultado, brutoId } = await pagamento;
    assert.deepEqual(resultado, DIVERGENTE);
    assert.deepEqual(filas.estado.alertas, [alertaDivergente(brutoId, pedido.pedidoId)]);
    assert.equal((await banco.admin.query('SELECT estado FROM pedido WHERE id = $1', [pedido.pedidoId])).rows[0].estado, 'aguardando_pagamento');
  });
});

// CIT-382 com CIT-100: a guarda do cliente anonimizado vem antes da reconferência do valor com cupom.
describe('CIT-100 e CIT-382: cupom de cliente anonimizado', TAG, () => {
  // Titular com exclusão aprovada há 31 dias; `anonimizar_cliente` fica por conta do teste.
  async function aprovarExclusao(pedido) {
    const { rows: [conta] } = await banco.admin.query(
      "INSERT INTO conta_titular (cliente_id, email, estado) VALUES ($1, 'titular@exemplo.test', 'ativa') RETURNING id", [pedido.clienteId]
    );
    const { rows: [solicitacao] } = await banco.admin.query(
      `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, estado, decidido_em, decidido_por)
       VALUES ($1, $2, 'EXC-20261215-0A1B2C3D', 'aprovada', now() - interval '31 days', 'operador') RETURNING id`,
      [conta.id, pedido.clienteId]
    );
    return solicitacao.id;
  }
  const anonimizar = async (executor, id) =>
    (await executor.query('SELECT public.anonimizar_cliente($1) AS r', [id])).rows[0].r;

  async function semAtivacao(pedido, { resultado, brutoId }) {
    assert.deepEqual(resultado, ['ignorado', 'pagamento_apos_anonimizacao']);
    assert.deepEqual(filas.estado.alertas, [alertaDe('pagamento_apos_anonimizacao', brutoId, pedido.pedidoId)]);
    assert.deepEqual(await eventosPublicados(banco.admin), [], 'nem conta, nem e-mail, nem provisionamento');
    const { rows } = await banco.admin.query(
      'SELECT p.estado, t.estado AS conta FROM pedido p JOIN conta_titular t ON t.cliente_id = p.cliente_id WHERE p.id = $1', [pedido.pedidoId]
    );
    assert.deepEqual(rows, [{ estado: 'aguardando_pagamento', conta: 'cancelada' }]);
  }

  test('o pagamento com cupom fica ignorado, com alerta de estorno e sem ativar a conta', async () => {
    const pedido = await pedidoComCupom();
    assert.equal(await anonimizar(banco.app, await aprovarExclusao(pedido)), 'executada');
    await semAtivacao(pedido, await pagar(pedido, 16.46, { pagamentoId: COM_CUPOM }));
  });

  test('anonimização e mudança da cobrança durante a espera da trava: vale a guarda do anonimizado, não valor_divergente', async () => {
    const pedido = await pedidoComCupom();
    const solicitacaoId = await aprovarExclusao(pedido);
    const trava = await banco.admin.connect();
    let pagamento;
    try {
      await trava.query('BEGIN');
      assert.equal(await anonimizar(trava, solicitacaoId), 'executada');
      await trava.query("UPDATE assinatura SET cobranca_com_cupom_id = 'pay_trocada' WHERE id = $1", [pedido.assinaturaContasId]);
      pagamento = pagar(pedido, 16.46, { pagamentoId: COM_CUPOM });
      await esperarTrava();
      await trava.query('COMMIT');
    } finally {
      await trava.query('ROLLBACK');
      trava.release();
    }
    await semAtivacao(pedido, await pagamento);
  });

  test('depois da anonimização, o cupom usado continua contando para o limite e para o uso por cliente', async () => {
    const { rows: [cupom] } = await banco.admin.query(
      "INSERT INTO cupom (codigo, tipo, valor, limite_usos) VALUES ('LIMITE-UM', 'percentual', 30, 1) RETURNING id"
    );
    const pedido = await pedidoComCupom({ estado: 'cancelado' });
    await banco.admin.query('UPDATE pedido SET cupom_id = $2 WHERE id = $1', [pedido.pedidoId, cupom.id]);
    assert.equal(await anonimizar(banco.app, await aprovarExclusao(pedido)), 'executada');
    assert.deepEqual(await buscarSituacaoCupom(banco.app, 'LIMITE-UM'), { motivo: 'esgotado' });
    await banco.admin.query('UPDATE cupom SET limite_usos = NULL WHERE id = $1', [cupom.id]);
    const { rows: [{ documento }] } = await banco.admin.query('SELECT documento FROM cliente WHERE id = $1', [pedido.clienteId]);
    assert.deepEqual(await buscarSituacaoCupom(banco.app, 'LIMITE-UM', { documento }), { motivo: 'nao_permitido' });
  });
});
