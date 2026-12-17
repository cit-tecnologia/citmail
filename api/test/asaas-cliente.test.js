// CIT-61, CA16 e CA17: adaptador `criarClienteAsaas` contra o stub HTTP local
// (`stub-asaas.js`), sem rede externa.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { centavosParaReais, criarClienteAsaas, ErroAsaas, lerRetryAfterMs, METODO_ATUALIZAR_ASSINATURA } from '../src/asaas/cliente.js';
import { criarStubAsaas, MARCADOR_CORPO } from './stub-asaas.js';

const CHAVE = 'CHAVE-FICTICIA-ASAAS';
let stub;

before(async () => {
  stub = await criarStubAsaas();
});
after(() => stub.fechar());
beforeEach(() => stub.limpar());

function adaptador(opcoes = {}) {
  return criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: CHAVE, timeoutMs: 1000, ...opcoes });
}

async function erroDe(promessa) {
  try {
    await promessa;
  } catch (erro) {
    return erro;
  }
  assert.fail('a chamada deveria rejeitar');
}

test('CA16: toda chamada leva access_token, User-Agent e Content-Type', async () => {
  await adaptador().buscarClientePorDocumento('52998224725');
  const [chamada] = stub.chamadas;
  assert.equal(chamada.cabecalhos.access_token, CHAVE);
  assert.equal(chamada.cabecalhos['user-agent'], 'citmail-api');
  assert.equal(chamada.cabecalhos['content-type'], 'application/json');
});

test('CA16: buscarClientePorDocumento consulta pelo cpfCnpj e devolve id, nome e e-mail', async () => {
  stub.semearCliente({ id: 'cus_existente', documento: '52998224725', nome: 'Fulana de Teste', email: 'fulana@exemplo.test' });
  assert.deepEqual(await adaptador().buscarClientePorDocumento('52998224725'), {
    id: 'cus_existente',
    nome: 'Fulana de Teste',
    email: 'fulana@exemplo.test'
  });
  assert.deepEqual(stub.chamadas[0].query, { cpfCnpj: '52998224725' });
});

test('CA16: buscarClientePorDocumento devolve nome e e-mail null quando o Asaas não os traz', async () => {
  stub.semearCliente({ id: 'cus_sem_dados', documento: '52998224725' });
  assert.deepEqual(await adaptador().buscarClientePorDocumento('52998224725'), { id: 'cus_sem_dados', nome: null, email: null });
});

test('CA16: buscarClientePorDocumento devolve null quando o Asaas não tem o cliente', async () => {
  assert.equal(await adaptador().buscarClientePorDocumento('52998224725'), null);
});

test('CA16: buscarClientePorDocumento ignora cliente removido (deleted: true) e usa o próximo', async () => {
  stub.semearCliente({ id: 'cus_removido', documento: '52998224725', deleted: true });
  assert.equal(await adaptador().buscarClientePorDocumento('52998224725'), null);
  stub.semearCliente({ id: 'cus_vivo', documento: '52998224725' });
  assert.equal((await adaptador().buscarClientePorDocumento('52998224725')).id, 'cus_vivo');
});

test('CA16: listarAssinaturasPorReferencia ignora assinatura removida (deleted: true)', async () => {
  stub.semearAssinatura({ id: 'sub_removida', externalReference: 'pedido:p1:contas', deleted: true });
  assert.deepEqual(await adaptador().listarAssinaturasPorReferencia('pedido:p1:contas'), []);
  stub.semearAssinatura({ id: 'sub_viva', externalReference: 'pedido:p1:contas' });
  assert.deepEqual(await adaptador().listarAssinaturasPorReferencia('pedido:p1:contas'), ['sub_viva']);
  assert.deepEqual(stub.chamadas[1].query, { externalReference: 'pedido:p1:contas' });
});

test('CA16: listarAssinaturasPorReferencia devolve todas as ativas, da mais antiga para a mais nova', async () => {
  stub.semearAssinatura({ id: 'sub_nova', externalReference: 'pedido:p1:contas', dateCreated: '2026-02-01' });
  stub.semearAssinatura({ id: 'sub_velha', externalReference: 'pedido:p1:contas', dateCreated: '2026-01-01' });
  stub.semearAssinatura({ id: 'sub_removida', externalReference: 'pedido:p1:contas', dateCreated: '2025-01-01', deleted: true });
  stub.semearAssinatura({ id: 'sub_outra', externalReference: 'pedido:p2:contas', dateCreated: '2025-06-01' });
  assert.deepEqual(await adaptador().listarAssinaturasPorReferencia('pedido:p1:contas'), ['sub_velha', 'sub_nova']);
});

test('CA16: listarAssinaturasPorReferencia desempata a mesma dateCreated pelo id crescente', async () => {
  stub.semearAssinatura({ id: 'sub_b', externalReference: 'pedido:p1:contas', dateCreated: '2026-01-01' });
  stub.semearAssinatura({ id: 'sub_a', externalReference: 'pedido:p1:contas', dateCreated: '2026-01-01' });
  assert.deepEqual(await adaptador().listarAssinaturasPorReferencia('pedido:p1:contas'), ['sub_a', 'sub_b']);
});

test('CA16: criarCliente com telefone de 11 dígitos envia mobilePhone e notificationDisabled', async () => {
  const id = await adaptador().criarCliente({
    nome: 'Fulana de Teste',
    email: 'fulana@exemplo.test',
    telefone: '11999990000',
    documento: '52998224725',
    referencia: 'cliente:c1'
  });
  assert.match(id, /^cus_stub_/);
  assert.deepEqual(stub.chamadas[0].corpo, {
    name: 'Fulana de Teste',
    cpfCnpj: '52998224725',
    email: 'fulana@exemplo.test',
    mobilePhone: '11999990000',
    externalReference: 'cliente:c1',
    notificationDisabled: true
  });
});

test('CA16: criarCliente com telefone de 10 dígitos envia phone, não mobilePhone', async () => {
  await adaptador().criarCliente({
    nome: 'Fulana de Teste',
    email: 'fulana@exemplo.test',
    telefone: '1133330000',
    documento: '52998224725',
    referencia: 'cliente:c1'
  });
  const { corpo } = stub.chamadas[0];
  assert.equal(corpo.phone, '1133330000');
  assert.equal('mobilePhone' in corpo, false);
});

test('CA16: criarAssinatura envia UNDEFINED, value em reais, description igual ao externalReference', async () => {
  await adaptador().criarAssinatura({
    cliente: 'cus_1',
    valorCentavos: 7250,
    vencimento: '2026-12-03',
    ciclo: 'MONTHLY',
    referencia: 'pedido:p1:contas'
  });
  assert.deepEqual(stub.chamadas[0].corpo, {
    customer: 'cus_1',
    billingType: 'UNDEFINED',
    value: 72.5,
    nextDueDate: '2026-12-03',
    cycle: 'MONTHLY',
    description: 'pedido:p1:contas',
    externalReference: 'pedido:p1:contas'
  });
});

test('CA16: urlPrimeiraFatura devolve a invoiceUrl https da 1ª cobrança', async () => {
  stub.semearAssinatura({ id: 'sub_1', externalReference: 'pedido:p1:contas' });
  const url = await adaptador().urlPrimeiraFatura('sub_1');
  assert.match(url, /^https:\/\/stub\.test\/f\/\d+$/);
});

test('CA16: urlPrimeiraFatura devolve null com lista vazia', async () => {
  stub.definir('GET /subscriptions/{id}/payments', { corpo: { data: [] } });
  assert.equal(await adaptador().urlPrimeiraFatura('sub_1'), null);
});

test('CA16: urlPrimeiraFatura devolve null quando a invoiceUrl é http://', async () => {
  stub.definir('GET /subscriptions/{id}/payments', { corpo: { data: [{ invoiceUrl: 'http://stub.test/f/1' }] } });
  assert.equal(await adaptador().urlPrimeiraFatura('sub_1'), null);
});

test('CA16: removerAssinatura chama DELETE /subscriptions/{id}', async () => {
  stub.semearAssinatura({ id: 'sub_1', externalReference: 'pedido:p1:contas' });
  await adaptador().removerAssinatura('sub_1');
  assert.deepEqual(stub.rotulos(), ['DELETE /subscriptions/{id}']);
  assert.equal(stub.chamadas[0].caminho, '/subscriptions/sub_1');
  assert.deepEqual(stub.assinaturasVivas(), []);
});

test('CA16: resposta 302 vira ErroAsaas de tipo rede (redirect: error)', async () => {
  stub.definir('GET /customers', { redirecionarPara: 'http://127.0.0.1:9/outro' });
  const erro = await erroDe(adaptador().buscarClientePorDocumento('52998224725'));
  assert.ok(erro instanceof ErroAsaas);
  assert.equal(erro.tipo, 'rede');
  assert.equal(stub.chamadas.length, 1);
});

test('CA16: servidor sem resposta vira ErroAsaas de tipo timeout no prazo da chamada', async () => {
  stub.definir('GET /customers', { semResposta: true });
  const inicio = Date.now();
  const erro = await erroDe(adaptador({ timeoutMs: 300 }).buscarClientePorDocumento('52998224725'));
  assert.equal(erro.tipo, 'timeout');
  assert.ok(Date.now() - inicio < 2000);
});

test('CA16: o signal do chamador aborta a chamada como timeout, mesmo com timeout próprio longo', async () => {
  stub.definir('GET /customers', { semResposta: true });
  const erro = await erroDe(
    adaptador({ timeoutMs: 20000 }).buscarClientePorDocumento('52998224725', { signal: AbortSignal.timeout(200) })
  );
  assert.equal(erro.tipo, 'timeout');
});

test('CA16: conexão recusada vira ErroAsaas de tipo rede', async () => {
  const erro = await erroDe(adaptador({ baseUrl: 'http://127.0.0.1:1' }).buscarClientePorDocumento('52998224725'));
  assert.equal(erro.tipo, 'rede');
});

for (const [status, tipo] of [[400, 'http_4xx'], [401, 'http_4xx'], [500, 'http_5xx'], [503, 'http_5xx']]) {
  test(`CA16: resposta ${status} vira ErroAsaas ${tipo} com o status, sem o corpo na mensagem`, async () => {
    stub.definir('POST /customers', { status });
    const erro = await erroDe(adaptador().criarCliente({
      nome: 'Fulana de Teste', email: 'fulana@exemplo.test', telefone: '11999990000', documento: '52998224725', referencia: 'cliente:c1'
    }));
    assert.equal(erro.tipo, tipo);
    assert.equal(erro.status, status);
    assert.ok(!erro.message.includes(MARCADOR_CORPO));
    assert.ok(!JSON.stringify(erro).includes(MARCADOR_CORPO));
    assert.ok(!String(erro.stack).includes(MARCADOR_CORPO));
  });
}

for (const idInvalido of ['id com espaço', 'a/b', '', 'x'.repeat(65), 42, null]) {
  test(`CA16: id ${JSON.stringify(idInvalido)} na resposta vira ErroAsaas resposta_invalida`, async () => {
    stub.definir('POST /subscriptions', { corpo: { id: idInvalido } });
    const erro = await erroDe(adaptador().criarAssinatura({
      cliente: 'cus_1', valorCentavos: 100, vencimento: '2026-12-03', ciclo: 'MONTHLY', referencia: 'pedido:p1:contas'
    }));
    assert.equal(erro.tipo, 'resposta_invalida');
  });
}

test('CA16: lista sem o campo data vira ErroAsaas resposta_invalida', async () => {
  stub.definir('GET /customers', { corpo: { semData: true } });
  const erro = await erroDe(adaptador().buscarClientePorDocumento('52998224725'));
  assert.equal(erro.tipo, 'resposta_invalida');
});

test('CA16: corpo que não é JSON vira ErroAsaas resposta_invalida', async () => {
  const servidor = await criarServidorTexto('isto não é json');
  try {
    const erro = await erroDe(adaptador({ baseUrl: servidor.baseUrl }).buscarClientePorDocumento('52998224725'));
    assert.equal(erro.tipo, 'resposta_invalida');
  } finally {
    await servidor.fechar();
  }
});

test('CA16: removerAssinatura recusa id fora do padrão sem chamar o Asaas', async () => {
  const erro = await erroDe(adaptador().removerAssinatura('../customers'));
  assert.equal(erro.tipo, 'resposta_invalida');
  assert.equal(stub.chamadas.length, 0);
});

test('CA17: Math.round(centavosParaReais(c) * 100) === c para 0 a 10000', () => {
  for (let c = 0; c <= 10000; c++) {
    assert.equal(Math.round(centavosParaReais(c) * 100), c, `c = ${c}`);
  }
});

test('CA17: centavosParaReais é exato em reais decimais numa amostra até 2.000.000', () => {
  for (let c = 0; c <= 2000000; c += 997) {
    assert.equal(Math.round(centavosParaReais(c) * 100), c, `c = ${c}`);
    assert.equal(Number(centavosParaReais(c).toFixed(2)), centavosParaReais(c), `c = ${c}`);
  }
});

test('CA17: centavosParaReais(7250) é 72.5 e (15800) é 158', () => {
  assert.equal(centavosParaReais(7250), 72.5);
  assert.equal(centavosParaReais(15800), 158);
});

// Servidor mínimo que responde 200 com um texto fixo (corpo inválido).
async function criarServidorTexto(texto) {
  const { createServer } = await import('node:http');
  const servidor = createServer((_request, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(texto);
  });
  await new Promise((resolve) => servidor.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${servidor.address().port}`,
    async fechar() {
      servidor.closeAllConnections();
      await new Promise((resolve) => servidor.close(resolve));
    }
  };
}

// CIT-64: conferência do pagamento do webhook (`buscarPagamento`).
const PAGAMENTO = {
  id: 'pay_1', subscription: 'sub_1', status: 'RECEIVED', value: 49.9, dueDate: '2026-12-10', externalReference: 'pedido:p1:contas'
};

test('CA9: buscarPagamento consulta GET /payments/{id} e devolve id, subscription, status, value em reais, dueDate e externalReference', async () => {
  stub.semearPagamento(PAGAMENTO);
  const pagamento = await adaptador().buscarPagamento('pay_1');
  // CIT-80: `invoiceUrl` ausente → null.
  assert.deepEqual(pagamento, { ...PAGAMENTO, invoiceUrl: null });
  assert.equal(Math.round(pagamento.value * 100), 4990);
  assert.deepEqual(stub.rotulos(), ['GET /payments/{id}']);
  assert.equal(stub.chamadas[0].caminho, '/payments/pay_1');
  assert.equal(stub.chamadas[0].cabecalhos.access_token, CHAVE);
});

test('CA9: buscarPagamento devolve null nos campos opcionais ausentes (subscription, dueDate, externalReference)', async () => {
  stub.semearPagamento({ id: 'pay_1', status: 'PENDING', value: 10 });
  assert.deepEqual(await adaptador().buscarPagamento('pay_1'), {
    id: 'pay_1', subscription: null, status: 'PENDING', value: 10, dueDate: null, externalReference: null, invoiceUrl: null
  });
});

test('CA9: buscarPagamento com 404 vira ErroAsaas nao_encontrado, sem o corpo na mensagem', async () => {
  const erro = await erroDe(adaptador().buscarPagamento('pay_inexistente'));
  assert.equal(erro.tipo, 'nao_encontrado');
  assert.equal(erro.status, 404);
  assert.ok(!JSON.stringify(erro).includes(MARCADOR_CORPO));
  assert.ok(!erro.message.includes(MARCADOR_CORPO));
});

test('CA9: buscarPagamento com 500 vira ErroAsaas http_5xx (o handler tenta de novo)', async () => {
  stub.definir('GET /payments/{id}', { status: 500 });
  const erro = await erroDe(adaptador().buscarPagamento('pay_1'));
  assert.equal(erro.tipo, 'http_5xx');
});

const PAGAMENTOS_INVALIDOS = [
  ['sem id', { ...PAGAMENTO, id: undefined }],
  ['id fora do padrão', { ...PAGAMENTO, id: 'id com espaço' }],
  ['subscription fora do padrão', { ...PAGAMENTO, subscription: 'a/b' }],
  ['status em minúsculas', { ...PAGAMENTO, status: 'received' }],
  ['sem status', { ...PAGAMENTO, status: undefined }],
  ['value em texto', { ...PAGAMENTO, value: '49.90' }],
  ['value negativo', { ...PAGAMENTO, value: -1 }],
  ['dueDate fora do formato', { ...PAGAMENTO, dueDate: '10/12/2026' }],
  ['externalReference que não é texto', { ...PAGAMENTO, externalReference: 42 }]
];

for (const [rotulo, corpo] of PAGAMENTOS_INVALIDOS) {
  test(`CA9: buscarPagamento com ${rotulo} na resposta vira ErroAsaas resposta_invalida`, async () => {
    stub.definir('GET /payments/{id}', { status: 200, corpo });
    const erro = await erroDe(adaptador().buscarPagamento('pay_1'));
    assert.equal(erro.tipo, 'resposta_invalida');
  });
}

test('CA9: buscarPagamento recusa id fora do padrão sem chamar o Asaas', async () => {
  const erro = await erroDe(adaptador().buscarPagamento('../customers'));
  assert.equal(erro.tipo, 'resposta_invalida');
  assert.deepEqual(stub.rotulos(), []);
});

test('CA9: buscarPagamento com id diferente do consultado na resposta vira ErroAsaas resposta_invalida', async () => {
  stub.definir('GET /payments/{id}', { status: 200, corpo: { ...PAGAMENTO, id: 'pay_outro' } });
  const erro = await erroDe(adaptador().buscarPagamento('pay_1'));
  assert.equal(erro.tipo, 'resposta_invalida');
});

// CIT-73: próxima cobrança do painel (GET /subscriptions/{id}/payments?status=...).
const ROTA_COBRANCAS = 'GET /subscriptions/{id}/payments';

test('CIT-73: proximaCobranca consulta OVERDUE e PENDING e devolve só as em aberto, em centavos', async () => {
  stub.semearCobranca({ assinaturaId: 'sub_stub_1', status: 'PENDING', value: 32, dueDate: '2026-12-10' });
  stub.semearCobranca({ assinaturaId: 'sub_stub_1', status: 'OVERDUE', value: 79.9, dueDate: '2026-11-20' });
  stub.semearCobranca({ assinaturaId: 'sub_stub_1', status: 'RECEIVED', value: 10, dueDate: '2026-10-10' });
  stub.semearCobranca({ assinaturaId: 'sub_stub_1', status: 'PENDING', value: 5, dueDate: '2026-12-01', deleted: true });
  stub.semearCobranca({ assinaturaId: 'sub_stub_2', status: 'PENDING', value: 1, dueDate: '2026-12-01' });
  const cobrancas = await adaptador().proximaCobranca('sub_stub_1');
  assert.deepEqual(cobrancas, [
    { valorCentavos: 7990, vencimento: '2026-11-20', status: 'OVERDUE' },
    { valorCentavos: 3200, vencimento: '2026-12-10', status: 'PENDING' }
  ]);
  assert.deepEqual(stub.chamadasDe(ROTA_COBRANCAS).map((c) => [c.caminho, c.query.status]).sort(), [
    ['/subscriptions/sub_stub_1/payments', 'OVERDUE'],
    ['/subscriptions/sub_stub_1/payments', 'PENDING']
  ]);
});

test('CIT-73: proximaCobranca filtra também no cliente quando o Asaas ignora o status (P9) e não expõe a invoiceUrl', async () => {
  stub.definir(ROTA_COBRANCAS, {
    corpo: {
      data: [
        { status: 'PENDING', value: 32, dueDate: '2026-12-10', invoiceUrl: 'https://sandbox.asaas.com/i/stub1' },
        { status: 'RECEIVED', value: 32, dueDate: '2026-11-10' },
        { invoiceUrl: 'https://sandbox.asaas.com/i/stub2' }
      ]
    }
  });
  assert.deepEqual(await adaptador().proximaCobranca('sub_stub_1'), [
    { valorCentavos: 3200, vencimento: '2026-12-10', status: 'PENDING' }
  ]);
});

test('CIT-73: proximaCobranca sem cobrança em aberto devolve lista vazia', async () => {
  assert.deepEqual(await adaptador().proximaCobranca('sub_stub_1'), []);
});

for (const [rotulo, cobranca] of [
  ['valor em texto', { status: 'PENDING', value: '32.00', dueDate: '2026-12-10' }],
  ['valor negativo', { status: 'PENDING', value: -1, dueDate: '2026-12-10' }],
  ['sem valor', { status: 'OVERDUE', dueDate: '2026-12-10' }],
  ['data fora do formato', { status: 'PENDING', value: 32, dueDate: '10/12/2026' }],
  ['sem data', { status: 'OVERDUE', value: 32 }]
]) {
  test(`CIT-73: proximaCobranca com ${rotulo} vira ErroAsaas resposta_invalida`, async () => {
    stub.definir(ROTA_COBRANCAS, { corpo: { data: [cobranca] } });
    const erro = await erroDe(adaptador().proximaCobranca('sub_stub_1'));
    assert.equal(erro.tipo, 'resposta_invalida');
  });
}

test('CIT-73: proximaCobranca recusa id fora do padrão sem chamar o Asaas', async () => {
  const erro = await erroDe(adaptador().proximaCobranca('../customers'));
  assert.equal(erro.tipo, 'resposta_invalida');
  assert.deepEqual(stub.rotulos(), []);
});

test('CIT-73: proximaCobranca é abortada pelo signal do chamador (timeout)', async () => {
  stub.definir(ROTA_COBRANCAS, { semResposta: true });
  const controlador = new AbortController();
  const promessa = adaptador({ timeoutMs: 20000 }).proximaCobranca('sub_stub_1', { signal: controlador.signal });
  await stub.esperarChamada(ROTA_COBRANCAS, 2);
  controlador.abort();
  const erro = await erroDe(promessa);
  assert.equal(erro.tipo, 'timeout');
});

test('CIT-73: proximaCobranca com 500 vira ErroAsaas http_5xx', async () => {
  stub.definir(ROTA_COBRANCAS, { status: 500 });
  const erro = await erroDe(adaptador().proximaCobranca('sub_stub_1'));
  assert.equal(erro.tipo, 'http_5xx');
});

// CIT-86: faturas da assinatura (GET /subscriptions/{id}/payments?limit=100).
const COBRANCA_COMPLETA = {
  status: 'RECEIVED',
  value: 129.9,
  dateCreated: '2026-10-10',
  dueDate: '2026-11-10',
  paymentDate: '2026-11-08',
  invoiceUrl: 'https://www.asaas.com/i/stub1',
  bankSlipUrl: 'https://www.asaas.com/b/pdf/stub1',
  transactionReceiptUrl: 'https://www.asaas.com/comprovantes/stub1'
};

test('CIT-86: listarFaturas pede limit=100 e devolve as cobranças validadas, sem as removidas, com temMais', async () => {
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', id: 'pay_stub_1', ...COBRANCA_COMPLETA });
  stub.semearCobranca({
    assinaturaId: 'sub_stub_c', id: 'pay_stub_2', status: 'PENDING', value: 79, dateCreated: '2026-11-10', dueDate: '2027-01-15'
  });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', id: 'pay_stub_3', ...COBRANCA_COMPLETA, deleted: true });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', id: 'pay_stub_4', ...COBRANCA_COMPLETA, subscription: null });
  stub.semearCobranca({ assinaturaId: 'sub_stub_outra', id: 'pay_stub_5', ...COBRANCA_COMPLETA });
  stub.definirTemMais('sub_stub_c', true);
  assert.deepStrictEqual(await adaptador().listarFaturas('sub_stub_c'), {
    itens: [
      {
        id: 'pay_stub_1', subscription: 'sub_stub_c', status: 'RECEIVED', valorCentavos: 12990, emissao: '2026-10-10',
        vencimento: '2026-11-10', pagoEm: '2026-11-08', invoiceUrl: 'https://www.asaas.com/i/stub1',
        bankSlipUrl: 'https://www.asaas.com/b/pdf/stub1', transactionReceiptUrl: 'https://www.asaas.com/comprovantes/stub1'
      },
      {
        id: 'pay_stub_2', subscription: 'sub_stub_c', status: 'PENDING', valorCentavos: 7900, emissao: '2026-11-10',
        vencimento: '2027-01-15', pagoEm: null, invoiceUrl: null, bankSlipUrl: null, transactionReceiptUrl: null
      },
      {
        id: 'pay_stub_4', subscription: null, status: 'RECEIVED', valorCentavos: 12990, emissao: '2026-10-10',
        vencimento: '2026-11-10', pagoEm: '2026-11-08', invoiceUrl: 'https://www.asaas.com/i/stub1',
        bankSlipUrl: 'https://www.asaas.com/b/pdf/stub1', transactionReceiptUrl: 'https://www.asaas.com/comprovantes/stub1'
      }
    ],
    temMais: true
  });
  const [chamada] = stub.chamadasDe(ROTA_COBRANCAS);
  assert.equal(chamada.caminho, '/subscriptions/sub_stub_c/payments');
  assert.deepEqual(chamada.query, { limit: '100' });
});

test('CIT-86: listarFaturas sem cobrança devolve lista vazia; hasMore ausente vale false', async () => {
  assert.deepStrictEqual(await adaptador().listarFaturas('sub_stub_c'), { itens: [], temMais: false });
  stub.definir(ROTA_COBRANCAS, { corpo: { data: [] } });
  assert.deepStrictEqual(await adaptador().listarFaturas('sub_stub_c'), { itens: [], temMais: false });
});

test('CIT-86: listarFaturas troca por null as URLs que não são https', async () => {
  stub.definir(ROTA_COBRANCAS, {
    corpo: {
      data: [{
        ...COBRANCA_COMPLETA, id: 'pay_stub_1', subscription: 'sub_stub_c',
        invoiceUrl: 'http://www.asaas.com/i/stub1', bankSlipUrl: 'javascript:alert(1)', transactionReceiptUrl: 42
      }]
    }
  });
  const { itens: [item] } = await adaptador().listarFaturas('sub_stub_c');
  assert.equal(item.invoiceUrl, null);
  assert.equal(item.bankSlipUrl, null);
  assert.equal(item.transactionReceiptUrl, null);
});

for (const [rotulo, mudanca] of [
  ['valor em texto', { value: '129.90' }],
  ['valor negativo', { value: -1 }],
  ['valor nulo', { value: null }],
  ['vencimento fora do formato', { dueDate: '10/12/2026' }],
  ['sem vencimento', { dueDate: undefined }],
  ['emissão com hora', { dateCreated: '2026-10-10 10:00:00' }],
  ['sem emissão', { dateCreated: undefined }],
  ['pagamento fora do formato', { paymentDate: '08/11/2026' }],
  ['status fora do padrão', { status: 'received' }],
  ['sem status', { status: undefined }],
  ['id fora do padrão', { id: '../x' }],
  ['subscription fora do padrão', { subscription: 'sub/../x' }]
]) {
  test(`CIT-86: listarFaturas com ${rotulo} vira ErroAsaas resposta_invalida`, async () => {
    stub.definir(ROTA_COBRANCAS, { corpo: { data: [{ ...COBRANCA_COMPLETA, id: 'pay_stub_1', subscription: 'sub_stub_c', ...mudanca }] } });
    const erro = await erroDe(adaptador().listarFaturas('sub_stub_c'));
    assert.equal(erro.tipo, 'resposta_invalida');
  });
}

for (const [rotulo, corpo] of [
  ['hasMore em texto', { data: [], hasMore: 'true' }],
  ['sem data', { hasMore: false }],
  ['item nulo', { data: [null] }]
]) {
  test(`CIT-86: listarFaturas com ${rotulo} vira ErroAsaas resposta_invalida`, async () => {
    stub.definir(ROTA_COBRANCAS, { corpo });
    const erro = await erroDe(adaptador().listarFaturas('sub_stub_c'));
    assert.equal(erro.tipo, 'resposta_invalida');
  });
}

test('CIT-86: listarFaturas recusa id fora do padrão sem chamar o Asaas', async () => {
  const erro = await erroDe(adaptador().listarFaturas('../customers'));
  assert.equal(erro.tipo, 'resposta_invalida');
  assert.deepEqual(stub.rotulos(), []);
});

test('CIT-86: listarFaturas é abortada pelo signal do chamador', async () => {
  stub.definir(ROTA_COBRANCAS, { semResposta: true });
  const controlador = new AbortController();
  const promessa = adaptador({ timeoutMs: 20000 }).listarFaturas('sub_stub_c', { signal: controlador.signal });
  await stub.esperarChamada(ROTA_COBRANCAS);
  controlador.abort();
  const erro = await erroDe(promessa);
  assert.equal(erro.tipo, 'timeout');
});

test('CIT-86: listarFaturas com 404 vira ErroAsaas http_4xx, sem o corpo do Asaas', async () => {
  stub.definir(ROTA_COBRANCAS, { status: 404 });
  const erro = await erroDe(adaptador().listarFaturas('sub_stub_c'));
  assert.equal(erro.tipo, 'http_4xx');
  assert.ok(!erro.message.includes(MARCADOR_CORPO));
});

// ---------------------------------------------------------------------------
// CIT-87: leitura e atualização do cliente por id (painel, dados cadastrais; P11).
// ---------------------------------------------------------------------------

const TAG_87 = { tag: '@CIT-87' };

test('CIT-87: buscarClientePorId chama GET /customers/{id} e devolve só id, externalReference, notificationDisabled e deleted', TAG_87, async () => {
  stub.semearCliente({
    id: 'cus_stub_1', documento: '12345678909', nome: 'Maria da Silva', email: 'titular@exemplo.com.br',
    externalReference: 'cliente:abc', notificationDisabled: true,
  });
  assert.deepEqual(await adaptador().buscarClientePorId('cus_stub_1'), {
    id: 'cus_stub_1', externalReference: 'cliente:abc', notificationDisabled: true, deleted: false,
  });
  assert.deepEqual(stub.rotulos(), ['GET /customers/{id}']);
  assert.equal(stub.chamadas[0].caminho, '/customers/cus_stub_1');
});

test('CIT-87: buscarClientePorId com campos ausentes devolve externalReference null e notificationDisabled false; removido sai com deleted true', TAG_87, async () => {
  stub.semearCliente({ id: 'cus_sem_campos', documento: '12345678909' });
  stub.semearCliente({ id: 'cus_removido', documento: '52998224725', deleted: true, notificationDisabled: true });
  assert.deepEqual(await adaptador().buscarClientePorId('cus_sem_campos'), {
    id: 'cus_sem_campos', externalReference: null, notificationDisabled: false, deleted: false,
  });
  assert.equal((await adaptador().buscarClientePorId('cus_removido')).deleted, true);
});

test('CIT-87: buscarClientePorId com 404 vira nao_encontrado; outro id ou tipo fora do formato, resposta_invalida', TAG_87, async () => {
  let erro = await erroDe(adaptador().buscarClientePorId('cus_inexistente'));
  assert.ok(erro instanceof ErroAsaas);
  assert.equal(erro.tipo, 'nao_encontrado');
  assert.equal(erro.status, 404);
  assert.ok(!erro.message.includes(MARCADOR_CORPO));

  stub.definir('GET /customers/{id}', { status: 200, corpo: { id: 'cus_outro', externalReference: 'cliente:abc' } });
  erro = await erroDe(adaptador().buscarClientePorId('cus_stub_1'));
  assert.equal(erro.tipo, 'resposta_invalida');

  stub.definir('GET /customers/{id}', { status: 200, corpo: { id: 'cus_stub_1', externalReference: 42 } });
  erro = await erroDe(adaptador().buscarClientePorId('cus_stub_1'));
  assert.equal(erro.tipo, 'resposta_invalida');
});

test('CIT-87: buscarClientePorId recusa id fora do padrão sem chamar o Asaas', TAG_87, async () => {
  const erro = await erroDe(adaptador().buscarClientePorId('../payments'));
  assert.equal(erro.tipo, 'resposta_invalida');
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-87: atualizarContatoCliente com 11 dígitos envia PUT com name, mobilePhone e phone vazio, sem cpfCnpj nem e-mail', TAG_87, async () => {
  stub.semearCliente({ id: 'cus_stub_1', documento: '12345678909', nome: 'Maria da Silva' });
  await adaptador().atualizarContatoCliente('cus_stub_1', { nome: 'Maria Souza Lima', telefone: '11987654321' });
  assert.deepEqual(stub.rotulos(), ['PUT /customers/{id}']);
  assert.deepEqual(stub.chamadas[0].corpo, { name: 'Maria Souza Lima', mobilePhone: '11987654321', phone: '' });
  assert.equal(stub.cliente('cus_stub_1').name, 'Maria Souza Lima');
});

test('CIT-87: atualizarContatoCliente com 10 dígitos envia phone e mobilePhone vazio', TAG_87, async () => {
  stub.semearCliente({ id: 'cus_stub_1', documento: '12345678909' });
  await adaptador().atualizarContatoCliente('cus_stub_1', { nome: 'Maria da Silva', telefone: '1133334444' });
  assert.deepEqual(stub.chamadas[0].corpo, { name: 'Maria da Silva', mobilePhone: '', phone: '1133334444' });
});

test('CIT-87: atualizarContatoCliente com 400 vira http_4xx 400 sem o corpo do Asaas; 404 vira http_4xx 404', TAG_87, async () => {
  stub.semearCliente({ id: 'cus_stub_1', documento: '12345678909' });
  stub.definir('PUT /customers/{id}', { status: 400 });
  let erro = await erroDe(adaptador().atualizarContatoCliente('cus_stub_1', { nome: 'Maria da Silva', telefone: '1133334444' }));
  assert.equal(erro.tipo, 'http_4xx');
  assert.equal(erro.status, 400);
  assert.ok(!erro.message.includes(MARCADOR_CORPO));
  stub.definir('PUT /customers/{id}', undefined);
  erro = await erroDe(adaptador().atualizarContatoCliente('cus_inexistente', { nome: 'Maria da Silva', telefone: '1133334444' }));
  assert.equal(erro.status, 404);
});

test('CIT-87: atualizarContatoCliente com resposta de outro id vira resposta_invalida', TAG_87, async () => {
  stub.definir('PUT /customers/{id}', { status: 200, corpo: { id: 'cus_outro' } });
  const erro = await erroDe(adaptador().atualizarContatoCliente('cus_stub_1', { nome: 'Maria da Silva', telefone: '1133334444' }));
  assert.equal(erro.tipo, 'resposta_invalida');
});

test('CIT-87: o signal do chamador aborta buscarClientePorId e atualizarContatoCliente como timeout', TAG_87, async () => {
  stub.definir('GET /customers/{id}', { semResposta: true });
  stub.definir('PUT /customers/{id}', { semResposta: true });
  const a = adaptador({ timeoutMs: 5000 });
  let erro = await erroDe(a.buscarClientePorId('cus_stub_1', { signal: AbortSignal.timeout(50) }));
  assert.equal(erro.tipo, 'timeout');
  erro = await erroDe(a.atualizarContatoCliente('cus_stub_1', { nome: 'Maria da Silva', telefone: '1133334444' }, { signal: AbortSignal.timeout(50) }));
  assert.equal(erro.tipo, 'timeout');
});

// ---------------------------------------------------------------------------
// CIT-88: consultarAssinatura (GET /subscriptions/{id}; premissa P12)
// ---------------------------------------------------------------------------

const TAG_88 = { tag: '@CIT-88' };

test('CIT-88: consultarAssinatura devolve o nextDueDate da assinatura ativa', TAG_88, async () => {
  stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:x', nextDueDate: '2027-01-10', value: 32 });
  assert.deepStrictEqual(
    await adaptador().consultarAssinatura('sub_stub_contas'),
    { proximoVencimento: '2027-01-10', valorCentavos: 3200 },
  );
  assert.deepEqual(stub.rotulos(), ['GET /subscriptions/{id}']);
  assert.equal(stub.chamadas[0].caminho, '/subscriptions/sub_stub_contas');
});

test('CIT-88: consultarAssinatura com deleted: true ou status diferente de ACTIVE → assinatura_inativa', TAG_88, async () => {
  stub.semearAssinatura({ id: 'sub_stub_removida', externalReference: 'pedido:x', nextDueDate: '2027-01-10', deleted: true });
  stub.semearAssinatura({ id: 'sub_stub_inativa', externalReference: 'pedido:x', nextDueDate: '2027-01-10', status: 'INACTIVE' });
  for (const id of ['sub_stub_removida', 'sub_stub_inativa']) {
    const erro = await erroDe(adaptador().consultarAssinatura(id));
    assert.ok(erro instanceof ErroAsaas);
    assert.equal(erro.tipo, 'assinatura_inativa', id);
  }
});

test('CIT-88: consultarAssinatura com data fora do formato, sem data ou outro id → resposta_invalida; 404 → http_4xx', TAG_88, async () => {
  stub.semearAssinatura({ id: 'sub_stub_sem_data', externalReference: 'pedido:x' });
  stub.semearAssinatura({ id: 'sub_stub_data_ruim', externalReference: 'pedido:x', nextDueDate: '10/01/2027' });
  for (const id of ['sub_stub_sem_data', 'sub_stub_data_ruim']) {
    assert.equal((await erroDe(adaptador().consultarAssinatura(id))).tipo, 'resposta_invalida', id);
  }
  stub.definir('GET /subscriptions/{id}', { status: 200, corpo: { id: 'sub_outra', status: 'ACTIVE', nextDueDate: '2027-01-10' } });
  assert.equal((await erroDe(adaptador().consultarAssinatura('sub_stub_sem_data'))).tipo, 'resposta_invalida');
  stub.definir('GET /subscriptions/{id}', undefined);
  const erro = await erroDe(adaptador().consultarAssinatura('sub_inexistente'));
  assert.equal(erro.tipo, 'http_4xx');
  assert.equal(erro.status, 404);
  assert.ok(!erro.message.includes(MARCADOR_CORPO));
});

test('CIT-88: consultarAssinatura recusa id fora do padrão sem chamar o Asaas; o signal aborta como timeout', TAG_88, async () => {
  assert.equal((await erroDe(adaptador().consultarAssinatura('../x'))).tipo, 'resposta_invalida');
  assert.equal(stub.chamadas.length, 0);
  stub.definir('GET /subscriptions/{id}', { semResposta: true });
  const erro = await erroDe(adaptador({ timeoutMs: 5000 }).consultarAssinatura('sub_stub_1', { signal: AbortSignal.timeout(50) }));
  assert.equal(erro.tipo, 'timeout');
});

// ---------------------------------------------------------------------------
// CIT-83: atualizarValorAssinatura (PUT /subscriptions/{id}) e o valor no
// consultarAssinatura (premissa P13)
// ---------------------------------------------------------------------------

const TAG_83 = { tag: '@CIT-83' };

test('CIT-83 CA4: atualizarValorAssinatura usa o verbo da constante, corpo { value, updatePendingPayments: false } e devolve o próximo vencimento', TAG_83, async () => {
  assert.equal(METODO_ATUALIZAR_ASSINATURA, 'PUT');
  stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:x', nextDueDate: '2027-01-10', value: 40 });
  assert.deepStrictEqual(
    await adaptador().atualizarValorAssinatura('sub_stub_contas', 4750),
    { proximoVencimento: '2027-01-10' },
  );
  const [chamada] = stub.chamadasDe('PUT /subscriptions/{id}');
  assert.equal(chamada.metodo, 'PUT');
  assert.equal(chamada.caminho, '/subscriptions/sub_stub_contas');
  assert.deepStrictEqual(chamada.corpo, { value: 47.5, updatePendingPayments: false });
  assert.equal(stub.assinatura('sub_stub_contas').value, 47.5);
});

test('CIT-83 CA4: atualizarValorAssinatura com id ou value diferente, ou nextDueDate fora do formato → resposta_invalida', TAG_83, async () => {
  for (const corpo of [
    { id: 'sub_outra', value: 47.5, nextDueDate: '2027-01-10' },
    { id: 'sub_stub_contas', value: 40, nextDueDate: '2027-01-10' },
    { id: 'sub_stub_contas', value: '47.5', nextDueDate: '2027-01-10' },
    { id: 'sub_stub_contas', value: 47.5, nextDueDate: '10/01/2027' },
    { id: 'sub_stub_contas', value: 47.5 },
  ]) {
    stub.definir('PUT /subscriptions/{id}', { status: 200, corpo });
    assert.equal((await erroDe(adaptador().atualizarValorAssinatura('sub_stub_contas', 4750))).tipo, 'resposta_invalida', JSON.stringify(corpo));
  }
  stub.definir('PUT /subscriptions/{id}', { status: 400 });
  const erro = await erroDe(adaptador().atualizarValorAssinatura('sub_stub_contas', 4750));
  assert.equal(erro.tipo, 'http_4xx');
  assert.equal(erro.status, 400);
  assert.ok(!erro.message.includes(MARCADOR_CORPO));
  const chamadas = stub.chamadas.length;
  assert.equal((await erroDe(adaptador().atualizarValorAssinatura('../x', 4750))).tipo, 'resposta_invalida');
  assert.equal(stub.chamadas.length, chamadas, 'id fora do padrão não chama o Asaas');
});

test('CIT-83 CA4: consultarAssinatura com value inválido (texto, negativo, ausente) → resposta_invalida', TAG_83, async () => {
  for (const value of ['32', -1, null]) {
    stub.limpar();
    stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:x', nextDueDate: '2027-01-10', value });
    assert.equal((await erroDe(adaptador().consultarAssinatura('sub_stub_contas'))).tipo, 'resposta_invalida', String(value));
  }
});

// ---------------------------------------------------------------------------
// CIT-290: removerCobranca, encerrarAssinatura e lerAssinatura (efetivação do cancelamento)
// ---------------------------------------------------------------------------

const TAG_290 = { tag: '@CIT-290' };

test('CIT-290: removerCobranca chama DELETE /payments/{id} e devolve jaRemovida false quando o Asaas confirma deleted: true', TAG_290, async () => {
  stub.semearCobranca({ id: 'pay_ficticio_1', assinaturaId: 'sub_stub_contas', status: 'PENDING', value: 32, dueDate: '2027-01-10' });
  assert.deepStrictEqual(await adaptador().removerCobranca('pay_ficticio_1'), { jaRemovida: false });
  assert.deepEqual(stub.rotulos(), ['DELETE /payments/{id}']);
  assert.equal(stub.chamadas[0].caminho, '/payments/pay_ficticio_1');
  assert.deepEqual(stub.cobrancasRemovidas(), ['pay_ficticio_1']);
});

test('CIT-290: removerCobranca com 404 → jaRemovida true, sem erro', TAG_290, async () => {
  assert.deepStrictEqual(await adaptador().removerCobranca('pay_ficticio_inexistente'), { jaRemovida: true });
});

test('CIT-290: removerCobranca com 200 sem deleted: true → resposta_invalida; 400 e 500 → http_4xx e http_5xx com o status, sem o corpo', TAG_290, async () => {
  stub.definir('DELETE /payments/{id}', { status: 200, corpo: { id: 'pay_ficticio_1' } });
  assert.equal((await erroDe(adaptador().removerCobranca('pay_ficticio_1'))).tipo, 'resposta_invalida');
  stub.definir('DELETE /payments/{id}', { status: 400 });
  const recusa = await erroDe(adaptador().removerCobranca('pay_ficticio_1'));
  assert.ok(recusa instanceof ErroAsaas);
  assert.equal(recusa.tipo, 'http_4xx');
  assert.equal(recusa.status, 400);
  assert.ok(!recusa.message.includes(MARCADOR_CORPO));
  stub.definir('DELETE /payments/{id}', { status: 500 });
  assert.equal((await erroDe(adaptador().removerCobranca('pay_ficticio_1'))).tipo, 'http_5xx');
});

test('CIT-290: removerCobranca recusa id fora do padrão sem chamar o Asaas', TAG_290, async () => {
  await erroDe(adaptador().removerCobranca('../customers'));
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-290: encerrarAssinatura usa o verbo da constante com corpo { endDate } e o stub guarda a data', TAG_290, async () => {
  stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:x', nextDueDate: '2027-01-10' });
  await adaptador().encerrarAssinatura('sub_stub_contas', '2027-01-09');
  const [chamada] = stub.chamadasDe('PUT /subscriptions/{id}');
  assert.equal(chamada.metodo, METODO_ATUALIZAR_ASSINATURA);
  assert.equal(chamada.caminho, '/subscriptions/sub_stub_contas');
  assert.deepStrictEqual(chamada.corpo, { endDate: '2027-01-09' });
  assert.equal(stub.assinatura('sub_stub_contas').endDate, '2027-01-09');
});

test('CIT-290: encerrarAssinatura com resposta de outro id → resposta_invalida; 400 → http_4xx com o status 400', TAG_290, async () => {
  stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:x' });
  stub.definir('PUT /subscriptions/{id}', { status: 200, corpo: { id: 'sub_outra' } });
  assert.equal((await erroDe(adaptador().encerrarAssinatura('sub_stub_contas', '2027-01-09'))).tipo, 'resposta_invalida');
  stub.definir('PUT /subscriptions/{id}', { status: 400 });
  const erro = await erroDe(adaptador().encerrarAssinatura('sub_stub_contas', '2027-01-09'));
  assert.equal(erro.tipo, 'http_4xx');
  assert.equal(erro.status, 400);
  assert.ok(!erro.message.includes(MARCADOR_CORPO));
});

test('CIT-290: lerAssinatura com 404 → removida: true', TAG_290, async () => {
  assert.deepStrictEqual(
    await adaptador().lerAssinatura('sub_ficticia_inexistente'),
    { removida: true, status: null, dataFim: null, referencia: null },
  );
});

test('CIT-290: lerAssinatura com deleted: true → removida: true', TAG_290, async () => {
  stub.semearAssinatura({ id: 'sub_stub_removida', externalReference: 'pedido:x', deleted: true });
  assert.equal((await adaptador().lerAssinatura('sub_stub_removida')).removida, true);
});

test('CIT-290: lerAssinatura devolve status e dataFim do endDate; sem endDate → dataFim null', TAG_290, async () => {
  stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:x', nextDueDate: '2027-01-10' });
  assert.deepStrictEqual(await adaptador().lerAssinatura('sub_stub_contas'), { removida: false, status: 'ACTIVE', dataFim: null, referencia: 'pedido:x' });
  stub.definirEndDate('sub_stub_contas', '2027-01-09');
  assert.deepStrictEqual(await adaptador().lerAssinatura('sub_stub_contas'), { removida: false, status: 'ACTIVE', dataFim: '2027-01-09', referencia: 'pedido:x' });
});

test('CIT-488: lerAssinatura devolve a referência em texto, ou null sem ela; outro tipo → resposta_invalida', { tag: '@CIT-488' }, async () => {
  const responder = (extra) => stub.definir('GET /subscriptions/{id}', { status: 200, corpo: { id: 'sub_stub_contas', status: 'ACTIVE', ...extra } });
  responder({ externalReference: 'outra-empresa-1' });
  assert.equal((await adaptador().lerAssinatura('sub_stub_contas')).referencia, 'outra-empresa-1');
  for (const extra of [{}, { externalReference: null }]) {
    responder(extra);
    assert.equal((await adaptador().lerAssinatura('sub_stub_contas')).referencia, null);
  }
  for (const externalReference of [123, true, {}]) {
    responder({ externalReference });
    assert.equal((await erroDe(adaptador().lerAssinatura('sub_stub_contas'))).tipo, 'resposta_invalida');
  }
});

test('CIT-290: lerAssinatura com id diferente ou endDate fora do formato → resposta_invalida; 500 → http_5xx', TAG_290, async () => {
  stub.definir('GET /subscriptions/{id}', { status: 200, corpo: { id: 'sub_outra', status: 'ACTIVE' } });
  assert.equal((await erroDe(adaptador().lerAssinatura('sub_stub_contas'))).tipo, 'resposta_invalida');
  stub.definir('GET /subscriptions/{id}', { status: 200, corpo: { id: 'sub_stub_contas', status: 'ACTIVE', endDate: '09/01/2027' } });
  assert.equal((await erroDe(adaptador().lerAssinatura('sub_stub_contas'))).tipo, 'resposta_invalida');
  stub.definir('GET /subscriptions/{id}', { status: 500 });
  assert.equal((await erroDe(adaptador().lerAssinatura('sub_stub_contas'))).tipo, 'http_5xx');
});

test('CIT-290: removerAssinatura marca a assinatura como removida no stub: GET por id devolve deleted: true e a listagem de cobranças responde 404', TAG_290, async () => {
  stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:x' });
  await adaptador().removerAssinatura('sub_stub_contas');
  assert.equal((await adaptador().lerAssinatura('sub_stub_contas')).removida, true);
  const erro = await erroDe(adaptador().listarFaturas('sub_stub_contas'));
  assert.equal(erro.status, 404);
});

// ---------------------------------------------------------------------------
// CIT-291: removerAssinatura com 404 tratado como já removida (expiração do pedido)
// ---------------------------------------------------------------------------

const TAG_291 = { tag: '@CIT-291' };

test('CIT-291: removerAssinatura com 200 devolve jaRemovida false', TAG_291, async () => {
  stub.semearAssinatura({ id: 'sub_ficticio_1', externalReference: 'pedido:p1:contas' });
  assert.deepStrictEqual(await adaptador().removerAssinatura('sub_ficticio_1'), { jaRemovida: false });
});

test('CIT-291: removerAssinatura com 404 devolve jaRemovida true, sem erro', TAG_291, async () => {
  stub.definir('DELETE /subscriptions/{id}', { status: 404 });
  assert.deepStrictEqual(await adaptador().removerAssinatura('sub_ficticio_1'), { jaRemovida: true });
});

test('CIT-291: removerAssinatura com 400 e 503 continua lançando http_4xx e http_5xx', TAG_291, async () => {
  stub.definir('DELETE /subscriptions/{id}', { status: 400 });
  assert.equal((await erroDe(adaptador().removerAssinatura('sub_ficticio_1'))).tipo, 'http_4xx');
  stub.definir('DELETE /subscriptions/{id}', { status: 503 });
  assert.equal((await erroDe(adaptador().removerAssinatura('sub_ficticio_1'))).tipo, 'http_5xx');
});

// CIT-79 CA13(g): o 429 traz `retryAfterMs` do `Retry-After`; os demais 4xx não leem cabeçalho.
const TAG_79 = { tag: '@CIT-79' };

async function criarServidorStatus(status, cabecalhos = {}) {
  const { createServer } = await import('node:http');
  const servidor = createServer((_request, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...cabecalhos });
    res.end('{}');
  });
  await new Promise((resolve) => servidor.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${servidor.address().port}`,
    async fechar() {
      servidor.closeAllConnections();
      await new Promise((resolve) => servidor.close(resolve));
    }
  };
}

for (const [cabecalhos, esperado, caso] of [
  [{ 'Retry-After': '5' }, 5000, 'segundos inteiros'],
  [{}, undefined, 'sem cabeçalho'],
  [{ 'Retry-After': 'abc' }, undefined, 'valor inválido'],
]) {
  test(`CIT-79 CA13(g): 429 com Retry-After (${caso}) → http_4xx 429 com retryAfterMs ${esperado}`, TAG_79, async () => {
    const servidor = await criarServidorStatus(429, cabecalhos);
    try {
      const erro = await erroDe(adaptador({ baseUrl: servidor.baseUrl }).buscarPagamento('pay_000000000001'));
      assert.ok(erro instanceof ErroAsaas);
      assert.equal(erro.tipo, 'http_4xx');
      assert.equal(erro.status, 429);
      assert.equal(erro.retryAfterMs, esperado);
    } finally {
      await servidor.fechar();
    }
  });
}

test('CIT-79 CA13(g): 403 com Retry-After não lê o cabeçalho', TAG_79, async () => {
  const servidor = await criarServidorStatus(403, { 'Retry-After': '5' });
  try {
    const erro = await erroDe(adaptador({ baseUrl: servidor.baseUrl }).buscarPagamento('pay_000000000001'));
    assert.deepEqual([erro.tipo, erro.status, erro.retryAfterMs], ['http_4xx', 403, undefined]);
  } finally {
    await servidor.fechar();
  }
});

test('CIT-79 CA13(g): lerRetryAfterMs aceita data HTTP (relativa ao agora) e recusa o resto', TAG_79, () => {
  const agora = Date.parse('2026-11-30T03:00:00Z');
  assert.equal(lerRetryAfterMs('Mon, 30 Nov 2026 03:00:07 GMT', agora), 7000);
  assert.equal(lerRetryAfterMs('Mon, 30 Nov 2026 02:59:00 GMT', agora), 0);
  assert.equal(lerRetryAfterMs('2026-11-30', agora), undefined);
  assert.equal(lerRetryAfterMs('', agora), undefined);
  assert.equal(lerRetryAfterMs(undefined, agora), undefined);
  assert.equal(new ErroAsaas('http_4xx', 400).retryAfterMs, undefined);
});
