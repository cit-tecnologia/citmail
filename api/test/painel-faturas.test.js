// CIT-86: GET /api/painel/faturas (CA1, CA3 e CA4 da API). Login real para o cookie; pedidos e
// assinaturas semeados direto (superusuário); cobranças no stub do Asaas. Dados fictícios.
// Apps extras (prazo curto, sem adaptador, flag desligada, sessões ou limitador fora) usam o
// mesmo pool e as mesmas sessões do app principal.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { construirApp } from '../src/app.js';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { hashDoId } from '../src/painel/sessoes.js';
import { LIMITES } from '../src/limite/limitador.js';
import {
  construirAppTeste, criarCapturaDeLog, criarConfigTeste, criarSessoesTeste, semearContaPainel, semearPedidoPainel,
} from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';

const ORIGEM_PAINEL = 'http://localhost:4200';
const CONFIG = { corsOrigens: [ORIGEM_PAINEL], painelOrigens: [ORIGEM_PAINEL] };
const SENHA = 'Senha-de-teste-123';
const EMAIL_A = 'titular@exemplo.com.br';
const EMAIL_B = 'outro@exemplo.com.br';
const NOME_COOKIE = '__Host-citmail_sessao';
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /;
const ROTA_COBRANCAS = 'GET /subscriptions/{id}/payments';
const URL_FATURA = 'https://www.asaas.com/i/stub1';
const URL_FATURA_2 = 'https://www.asaas.com/i/stub2';
const URL_BOLETO = 'https://www.asaas.com/b/pdf/stub1';
const URL_COMPROVANTE = 'https://www.asaas.com/comprovantes/stub1';
const URL_MALICIOSA = 'https://evil.com/i/x';
const TAG = { tag: '@CIT-86' };
const VAZIA = { faturas: [], ha_mais_antigas: false };

const ASSINATURAS_A = [
  { tipo: 'contas', asaasId: 'sub_stub_c' },
  { tipo: 'dominios', asaasId: 'sub_stub_d' },
];
const FATURAS_A = [
  {
    emissao: '2026-11-10', descricao: 'Domínios, anual', valor_centavos: 7900, vencimento: '2027-01-15',
    estado: 'pendente', pagar_url: URL_FATURA_2,
  },
  {
    emissao: '2026-11-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 12990, vencimento: '2026-12-10',
    estado: 'vencida', pagar_url: URL_FATURA, boleto_url: URL_BOLETO,
  },
  {
    emissao: '2026-10-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 12990, vencimento: '2026-11-10',
    estado: 'paga', pago_em: '2026-11-08', comprovante_url: URL_COMPROVANTE,
  },
];
const CORPO_A = { faturas: FATURAS_A, ha_mais_antigas: false };
// Cobrança com todos os campos, para o mapa de status e os links.
const COMPLETA = {
  value: 129.9, dateCreated: '2026-11-10', dueDate: '2026-12-10', paymentDate: '2026-12-01',
  invoiceUrl: URL_FATURA, bankSlipUrl: URL_BOLETO, transactionReceiptUrl: URL_COMPROVANTE,
};
const BASE = { emissao: '2026-11-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 12990, vencimento: '2026-12-10' };

let ctx;
let stub;
let teste;
let contaA;
let contaB;
let cookieA;
let cookieB;
const extras = [];
const capturas = [];

async function entrar(app, email) {
  const resposta = await app.inject({
    method: 'POST',
    url: '/api/painel/login',
    headers: { origin: ORIGEM_PAINEL },
    payload: { email, senha: SENHA },
  });
  assert.equal(resposta.statusCode, 204);
  return COOKIE.exec(resposta.headers['set-cookie'])[1];
}

function faturas(cookie, { app = teste.app, url = '/api/painel/faturas' } = {}) {
  return app.inject({ method: 'GET', url, ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}) });
}

async function faturasOk(cookie, opcoes) {
  const resposta = await faturas(cookie, opcoes);
  assert.equal(resposta.statusCode, 200, resposta.body);
  return resposta.json();
}

async function indisponivel(cookie, opcoes) {
  const resposta = await faturas(cookie, opcoes);
  assert.equal(resposta.statusCode, 503);
  assert.equal(resposta.body, '{"erro":"faturas_indisponiveis"}');
  assert.equal(resposta.headers['cache-control'], 'no-store');
}

function appExtra({ asaas, painel = {}, config = {} } = {}) {
  const captura = criarCapturaDeLog();
  const app = construirApp(criarConfigTeste({ ...CONFIG, ...config }), {
    pool: teste.pool,
    logStream: captura.stream,
    asaas,
    painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava, ...painel },
  });
  extras.push(app);
  capturas.push(captura);
  return { app, captura };
}

function avisos(captura, desde = 0) {
  return captura.linhas().slice(desde).filter((linha) => linha.msg === 'faturas indisponíveis');
}

function idsConsultados() {
  return [...new Set(stub.chamadasDe(ROTA_COBRANCAS).map((c) => c.caminho.split('/')[2]))].sort();
}

function semearA(opcoes = {}) {
  return semearPedidoPainel(teste.pool, { clienteId: contaA.clienteId, assinaturas: ASSINATURAS_A, ...opcoes });
}

function cobrancasA() {
  stub.semearCobranca({
    assinaturaId: 'sub_stub_c', status: 'OVERDUE', value: 129.9, dateCreated: '2026-11-10', dueDate: '2026-12-10',
    invoiceUrl: URL_FATURA, bankSlipUrl: URL_BOLETO,
  });
  stub.semearCobranca({
    assinaturaId: 'sub_stub_c', status: 'RECEIVED', value: 129.9, dateCreated: '2026-10-10', dueDate: '2026-11-10',
    paymentDate: '2026-11-08', transactionReceiptUrl: URL_COMPROVANTE,
  });
  stub.semearCobranca({
    assinaturaId: 'sub_stub_d', status: 'PENDING', value: 79, dateCreated: '2026-11-10', dueDate: '2027-01-15',
    invoiceUrl: URL_FATURA_2,
  });
}

// Só a assinatura `contas` de A, com uma cobrança de cada `extra`.
async function soContasA(...cobrancas) {
  await semearA({ assinaturas: [ASSINATURAS_A[0]] });
  for (const cobranca of cobrancas) stub.semearCobranca({ assinaturaId: 'sub_stub_c', ...COMPLETA, ...cobranca });
}

before(async () => {
  ctx = criarSessoesTeste();
  await ctx.pronta();
  stub = await criarStubAsaas();
  const asaas = criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 2000 });
  teste = await construirAppTeste({
    sobrescritasConfig: CONFIG,
    asaas,
    painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava },
  });
  contaA = await semearContaPainel(teste.pool, { email: EMAIL_A, senha: SENHA });
  contaB = await semearContaPainel(teste.pool, { email: EMAIL_B, senha: SENHA });
  cookieA = await entrar(teste.app, EMAIL_A);
  cookieB = await entrar(teste.app, EMAIL_B);
});

after(async () => {
  for (const app of extras) await app.close();
  await teste?.fechar();
  await ctx?.fechar();
  await stub?.fechar();
});

beforeEach(async () => {
  await ctx.limparLimites();
  stub.limpar();
  await teste.pool.query('DELETE FROM assinatura');
  await teste.pool.query('DELETE FROM pedido_dominio');
  await teste.pool.query('DELETE FROM pedido');
});

// ---------------------------------------------------------------------------
// CA1: lista
// ---------------------------------------------------------------------------

test('CIT-86 CA1: lista exata das faturas de A, por vencimento decrescente, com no-store', TAG, async () => {
  await semearA();
  cobrancasA();
  const resposta = await faturas(cookieA);
  assert.equal(resposta.statusCode, 200);
  assert.equal(resposta.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(resposta.json(), CORPO_A);
  assert.deepEqual(idsConsultados(), ['sub_stub_c', 'sub_stub_d']);
  assert.deepEqual(stub.chamadasDe(ROTA_COBRANCAS).map((c) => c.query), [{ limit: '100' }, { limit: '100' }]);
  assert.doesNotMatch(resposta.body, /sub_stub_|pay_stub_|subscription/);
});

for (const [status, esperado] of [
  ['CONFIRMED', { ...BASE, estado: 'paga', pago_em: '2026-12-01', comprovante_url: URL_COMPROVANTE }],
  ['RECEIVED_IN_CASH', { ...BASE, estado: 'paga', pago_em: '2026-12-01', comprovante_url: URL_COMPROVANTE }],
  ['DUNNING_RECEIVED', { ...BASE, estado: 'paga', pago_em: '2026-12-01' }],
  ['PENDING', { ...BASE, estado: 'pendente', pagar_url: URL_FATURA, boleto_url: URL_BOLETO }],
  ['OVERDUE', { ...BASE, estado: 'vencida', pagar_url: URL_FATURA, boleto_url: URL_BOLETO }],
  ['REFUNDED', { ...BASE, estado: 'estornada' }],
  ['REFUND_REQUESTED', { ...BASE, estado: 'em_processamento' }],
  ['REFUND_IN_PROGRESS', { ...BASE, estado: 'em_processamento' }],
  ['CHARGEBACK_REQUESTED', { ...BASE, estado: 'em_processamento' }],
  ['DUNNING_REQUESTED', { ...BASE, estado: 'em_processamento' }],
  ['AWAITING_RISK_ANALYSIS', { ...BASE, estado: 'em_processamento' }],
  ['XYZ_NOVO', { ...BASE, estado: 'em_processamento' }],
]) {
  test(`CIT-86 CA1: status ${status} → ${esperado.estado}, só com os links do estado`, TAG, async () => {
    await soContasA({ status });
    assert.deepStrictEqual(await faturasOk(cookieA), { faturas: [esperado], ha_mais_antigas: false });
  });
}

test('CIT-86 CA1: cobrança removida (deleted) não aparece', TAG, async () => {
  await soContasA({ status: 'PENDING', deleted: true }, { status: 'REFUNDED', dueDate: '2026-10-10' });
  assert.deepStrictEqual(await faturasOk(cookieA), {
    faturas: [{ ...BASE, vencimento: '2026-10-10', estado: 'estornada' }], ha_mais_antigas: false,
  });
});

test('CIT-86 CA1: histórico com assinaturas cancelada e cancelamento_solicitado; contas anual', TAG, async () => {
  await semearA({
    assinaturas: [
      { tipo: 'contas', asaasId: 'sub_stub_c', estado: 'cancelada', ciclo: 'anual' },
      { tipo: 'dominios', asaasId: 'sub_stub_d', estado: 'cancelamento_solicitado' },
    ],
  });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', ...COMPLETA, status: 'RECEIVED', dueDate: '2026-01-10' });
  stub.semearCobranca({ assinaturaId: 'sub_stub_d', ...COMPLETA, status: 'RECEIVED', dueDate: '2026-02-10' });
  assert.deepStrictEqual((await faturasOk(cookieA)).faturas.map((f) => [f.descricao, f.vencimento]), [
    ['Domínios, anual', '2026-02-10'],
    ['Contas de e-mail, anual', '2026-01-10'],
  ]);
});

test('CIT-86 CA1: hasMore numa assinatura → ha_mais_antigas; mesmo vencimento → id decrescente, estável', TAG, async () => {
  await semearA();
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', id: 'pay_stub_a', ...COMPLETA, status: 'REFUNDED' });
  stub.semearCobranca({ assinaturaId: 'sub_stub_d', id: 'pay_stub_c', ...COMPLETA, status: 'RECEIVED' });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', id: 'pay_stub_b', ...COMPLETA, status: 'PENDING' });
  stub.definirTemMais('sub_stub_d', true);
  const ordem = (corpo) => corpo.faturas.map((f) => f.estado);
  const primeira = await faturasOk(cookieA);
  assert.equal(primeira.ha_mais_antigas, true);
  assert.deepEqual(ordem(primeira), ['paga', 'pendente', 'estornada']);

  stub.definir(ROTA_COBRANCAS, ({ caminho }) => (caminho.includes('sub_stub_d') ? { atrasoMs: 100 } : undefined));
  assert.deepEqual(ordem(await faturasOk(cookieA)), ['paga', 'pendente', 'estornada']);
});

test('CIT-86 CA1: sem cobrança ({ data: [] }) → lista vazia; sem assinatura → o mesmo, 0 chamadas', TAG, async () => {
  assert.deepStrictEqual(await faturasOk(cookieA), VAZIA);
  assert.equal(stub.chamadas.length, 0);

  await semearA();
  assert.deepStrictEqual(await faturasOk(cookieA), VAZIA);
  assert.equal(stub.chamadas.length, 2);
});

async function semearAssinaturas(quantidade) {
  for (let n = 1; n <= quantidade; n++) {
    await semearPedidoPainel(teste.pool, {
      clienteId: contaA.clienteId,
      criadoEm: `2026-01-${String(n).padStart(2, '0')}T00:00:00Z`,
      assinaturas: [{ tipo: 'contas', asaasId: `sub_stub_t${n}` }],
    });
  }
}

test('CIT-86 CA1: mais de 8 assinaturas → 200 com excesso, 0 chamadas, log excesso_assinaturas', TAG, async () => {
  await semearAssinaturas(9);
  const antes = teste.captura.linhas().length;
  assert.deepStrictEqual(await faturasOk(cookieA), { ...VAZIA, excesso: true });
  assert.equal(stub.chamadas.length, 0);
  const linhas = avisos(teste.captura, antes);
  assert.deepEqual(linhas.map((l) => [l.level, l.codigo]), [[40, 'excesso_assinaturas']]);
});

test('CIT-86 CA1: 8 assinaturas → 8 chamadas, sem excesso', TAG, async () => {
  await semearAssinaturas(8);
  assert.deepStrictEqual(await faturasOk(cookieA), VAZIA);
  assert.equal(stub.chamadasDe(ROTA_COBRANCAS).length, 8);
});

test('CIT-86 CA1: 500 numa assinatura → 503 faturas_indisponiveis (tudo ou nada), log http_5xx', TAG, async () => {
  await semearA();
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, ({ caminho }) => (caminho.includes('sub_stub_d') ? { status: 500 } : undefined));
  const antes = teste.captura.linhas().length;
  await indisponivel(cookieA);
  assert.deepEqual(avisos(teste.captura, antes).map((l) => [l.level, l.codigo]), [[40, 'http_5xx']]);
});

test('CIT-86 CA1: atraso maior que o prazo → 503, sem esperar as chamadas pendentes, log timeout', TAG, async () => {
  const { app, captura } = appExtra({
    asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 20000 }),
    painel: { faturaTimeoutMs: 200 },
  });
  await semearA();
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, { atrasoMs: 3000 });
  const inicio = Date.now();
  await indisponivel(cookieA, { app });
  assert.ok(Date.now() - inicio < 2500, 'o prazo de 200 ms aborta as chamadas');
  assert.deepEqual(avisos(captura).map((l) => l.codigo), ['timeout']);
});

for (const [rotulo, cobranca] of [
  ['valor em texto', { value: '129.90' }],
  ['vencimento fora do formato', { dueDate: '10/12/2026' }],
]) {
  test(`CIT-86 CA1: ${rotulo} → 503, log resposta_invalida`, TAG, async () => {
    await soContasA({ status: 'PENDING', ...cobranca });
    const antes = teste.captura.linhas().length;
    await indisponivel(cookieA);
    assert.deepEqual(avisos(teste.captura, antes).map((l) => l.codigo), ['resposta_invalida']);
  });
}

test('CIT-86 CA1: app sem adaptador → 503, log sem_adaptador', TAG, async () => {
  const { app, captura } = appExtra();
  await semearA();
  await indisponivel(cookieA, { app });
  assert.deepEqual(avisos(captura).map((l) => l.codigo), ['sem_adaptador']);
  assert.equal(stub.chamadas.length, 0);
});

// ---------------------------------------------------------------------------
// CA3: boleto, comprovante e URLs recusadas
// ---------------------------------------------------------------------------

test('CIT-86 CA3: boleto_url só com bankSlipUrl; comprovante_url só na paga', TAG, async () => {
  await soContasA(
    { status: 'PENDING', bankSlipUrl: undefined, dueDate: '2026-12-20' },
    { status: 'RECEIVED', transactionReceiptUrl: undefined, dueDate: '2026-12-10' },
  );
  assert.deepStrictEqual((await faturasOk(cookieA)).faturas, [
    { ...BASE, vencimento: '2026-12-20', estado: 'pendente', pagar_url: URL_FATURA },
    { ...BASE, estado: 'paga', pago_em: '2026-12-01' },
  ]);
});

for (const [rotulo, url] of [
  ['de outro host', URL_MALICIOSA],
  ['com porta', 'https://www.asaas.com:8443/i/x'],
  ['http:', 'http://www.asaas.com/i/x'],
]) {
  test(`CIT-86 CA3: URL ${rotulo} → chave omitida`, TAG, async () => {
    await soContasA(
      { status: 'OVERDUE', invoiceUrl: url, bankSlipUrl: url, dueDate: '2026-12-20' },
      { status: 'RECEIVED', transactionReceiptUrl: url },
    );
    const resposta = await faturas(cookieA);
    assert.equal(resposta.statusCode, 200);
    assert.deepStrictEqual(resposta.json().faturas, [
      { ...BASE, vencimento: '2026-12-20', estado: 'vencida' },
      { ...BASE, estado: 'paga', pago_em: '2026-12-01' },
    ]);
    assert.ok(!resposta.body.includes('evil.com') && !resposta.body.includes('/i/x'));
  });
}

// ---------------------------------------------------------------------------
// CA4: isolamento
// ---------------------------------------------------------------------------

async function semearB() {
  await semearPedidoPainel(teste.pool, {
    clienteId: contaB.clienteId,
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_b_c' }],
  });
  stub.semearCobranca({ assinaturaId: 'sub_stub_b_c', ...COMPLETA, status: 'OVERDUE', value: 999, dueDate: '2026-01-05' });
}

test('CIT-86 CA4: a sessão de A só lista e só consulta as faturas de A (e a de B, as de B)', TAG, async () => {
  await semearA();
  await semearB();
  cobrancasA();
  assert.deepStrictEqual(await faturasOk(cookieA), CORPO_A);
  assert.deepEqual(idsConsultados(), ['sub_stub_c', 'sub_stub_d']);

  stub.chamadas.length = 0;
  const corpoB = await faturasOk(cookieB);
  assert.deepEqual(corpoB.faturas.map((f) => f.valor_centavos), [99900]);
  assert.deepEqual(idsConsultados(), ['sub_stub_b_c']);
});

test('CIT-86 CA4: assinatura de B no pedido de A não é consultada', TAG, async () => {
  const { pedidoId } = await semearA({ assinaturas: [ASSINATURAS_A[0]] });
  await teste.pool.query(
    `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, asaas_assinatura_id)
     VALUES ($1, $2, 'dominios', 'anual', 7900, 'sub_stub_b_cruzada')`,
    [pedidoId, contaB.clienteId],
  );
  stub.semearCobranca({ assinaturaId: 'sub_stub_b_cruzada', ...COMPLETA, status: 'OVERDUE' });
  assert.deepStrictEqual(await faturasOk(cookieA), VAZIA);
  assert.deepEqual(idsConsultados(), ['sub_stub_c']);
});

test('CIT-86 CA4: item com subscription de B, null ou ausente na resposta de A é descartado', TAG, async () => {
  await soContasA(
    { status: 'OVERDUE', subscription: 'sub_stub_b_c' },
    { status: 'OVERDUE', subscription: null },
    { status: 'OVERDUE', subscription: undefined },
    { status: 'REFUNDED' },
  );
  assert.deepStrictEqual(await faturasOk(cookieA), { faturas: [{ ...BASE, estado: 'estornada' }], ha_mais_antigas: false });
});

test('CIT-86 CA4: pedido de A com fatura retida → assinaturas não consultadas', TAG, async () => {
  await semearA({ faturaRetida: true });
  cobrancasA();
  assert.deepStrictEqual(await faturasOk(cookieA), VAZIA);
  assert.equal(stub.chamadas.length, 0);
});

for (const estado of ['aguardando_pagamento', 'criando', 'falhou_na_criacao']) {
  test(`CIT-86 CA4: pedido de A em ${estado} → 0 chamadas`, TAG, async () => {
    const { pedidoId } = await semearA({ estado: estado === 'falhou_na_criacao' ? 'ativo' : estado });
    if (estado === 'falhou_na_criacao') {
      await teste.pool.query(
        "UPDATE pedido SET estado = 'falhou_na_criacao', falha_motivo = 'falha_ficticia' WHERE id = $1", [pedidoId],
      );
    }
    cobrancasA();
    assert.deepStrictEqual(await faturasOk(cookieA), VAZIA);
    assert.equal(stub.chamadas.length, 0);
  });
}

test('CIT-86 CA4: pedido de A cancelado → faturas aparecem sem link nenhum', TAG, async () => {
  await semearA({ estado: 'cancelado', assinaturas: [ASSINATURAS_A[0]] });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', ...COMPLETA, status: 'PENDING', dueDate: '2026-12-20' });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', ...COMPLETA, status: 'RECEIVED' });
  assert.deepStrictEqual((await faturasOk(cookieA)).faturas, [
    { ...BASE, vencimento: '2026-12-20', estado: 'pendente' },
    { ...BASE, estado: 'paga', pago_em: '2026-12-01' },
  ]);
});

test('CIT-86 CA4: assinatura cancelada → faturas aparecem sem link nenhum, mesmo pendente', TAG, async () => {
  await semearA({ assinaturas: [{ ...ASSINATURAS_A[0], estado: 'cancelada' }] });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', ...COMPLETA, status: 'PENDING', dueDate: '2026-12-20' });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', ...COMPLETA, status: 'RECEIVED' });
  assert.deepStrictEqual((await faturasOk(cookieA)).faturas, [
    { ...BASE, vencimento: '2026-12-20', estado: 'pendente' },
    { ...BASE, estado: 'paga', pago_em: '2026-12-01' },
  ]);
});

test('CIT-86 CA1: app sem adaptador e mais de 8 assinaturas → excesso vem antes de sem_adaptador', TAG, async () => {
  const { app, captura } = appExtra();
  await semearAssinaturas(9);
  assert.deepStrictEqual(await faturasOk(cookieA, { app }), { ...VAZIA, excesso: true });
  assert.deepEqual(avisos(captura).map((l) => l.codigo), ['excesso_assinaturas']);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-86 CA4: query recusada (400), rota com id (404), sem cookie ou cookie inválido (401)', TAG, async () => {
  await semearA();
  cobrancasA();
  const comQuery = await faturas(cookieA, { url: `/api/painel/faturas?cliente=${contaB.clienteId}` });
  assert.equal(comQuery.statusCode, 400);
  const comId = await faturas(cookieA, { url: `/api/painel/faturas/${contaB.clienteId}` });
  assert.equal(comId.statusCode, 404);
  for (const cookie of [undefined, 'cookie-fora-do-formato', 'A'.repeat(43)]) {
    const resposta = await faturas(cookie);
    assert.equal(resposta.statusCode, 401);
    assert.equal(resposta.body, '{"erro":"sem_sessao"}');
  }
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-86 CA4: clienteId de B gravado à mão na sessão de A não muda nada (vem do banco)', TAG, async () => {
  await semearA();
  await semearB();
  cobrancasA();
  const cookie = await entrar(teste.app, EMAIL_A);
  const chave = `${ctx.prefixo}:sessao:${hashDoId(cookie)}`;
  const dados = JSON.parse(await ctx.redis.get(chave));
  await ctx.redis.set(chave, JSON.stringify({ ...dados, clienteId: contaB.clienteId }), 'KEEPTTL');
  assert.deepStrictEqual(await faturasOk(cookie), CORPO_A);
  assert.deepEqual(idsConsultados(), ['sub_stub_c', 'sub_stub_d']);
});

test('CIT-86 CA4: flag desligada → 404; sessões ou limitador fora → 503 sessao_indisponivel', TAG, async () => {
  await semearA();
  const desligado = appExtra({ config: { painelHabilitado: false } });
  assert.equal((await faturas(cookieA, { app: desligado.app })).statusCode, 404);

  for (const painel of [
    { sessoes: { ...ctx.sessoes, pronto: () => false } },
    { limitador: { ...ctx.limitador, pronto: () => false } },
  ]) {
    const { app } = appExtra({ painel });
    const resposta = await faturas(cookieA, { app });
    assert.equal(resposta.statusCode, 503);
    assert.equal(resposta.body, '{"erro":"sessao_indisponivel"}');
    assert.equal(resposta.headers['cache-control'], 'no-store');
  }
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-86 CA4: limite exato por conta (15 por janela); a 16ª é 429 sem banco nem Asaas', TAG, async (t) => {
  assert.equal(LIMITES.faturas.conta, 15);
  await semearA();
  for (let n = 1; n <= LIMITES.faturas.conta; n++) {
    assert.equal((await faturas(cookieA)).statusCode, 200, `carga ${n}`);
  }
  const chamadasAntes = stub.chamadas.length;
  assert.equal(chamadasAntes, LIMITES.faturas.conta * 2);
  let consultas = 0;
  const original = teste.pool.query;
  teste.pool.query = function (texto, ...resto) {
    if (typeof texto === 'string' && texto.includes('FROM assinatura a')) consultas += 1;
    return original.call(this, texto, ...resto);
  };
  t.after(() => { teste.pool.query = original; });
  const antes = teste.captura.linhas().length;
  const excedida = await faturas(cookieA);
  assert.equal(excedida.statusCode, 429);
  assert.equal(excedida.headers['cache-control'], 'no-store');
  const corpo = excedida.json();
  assert.equal(corpo.erro, 'muitas_tentativas');
  assert.equal(excedida.headers['retry-after'], String(corpo.esperaSegundos));
  assert.equal(stub.chamadas.length, chamadasAntes, 'o 429 não consulta o Asaas');
  assert.equal(consultas, 0, 'o 429 não consulta o banco');
  const aviso = teste.captura.linhas().slice(antes).find((l) => l.msg === 'limite de tentativas excedido');
  assert.equal(aviso.rota, 'faturas');
  assert.equal(aviso.tipo, 'conta');
  assert.equal((await faturas(cookieB)).statusCode, 200, 'a conta B tem a própria vaga');
});

test('CIT-86 CA4: limitador que lança → 503 sessao_indisponivel, sem banco nem Asaas', TAG, async () => {
  const { app } = appExtra({
    painel: {
      limitador: {
        ...ctx.limitador,
        async consumir() { throw Object.assign(new Error('falha injetada'), { code: 'FALHA_INJETADA' }); },
      },
    },
  });
  await semearA();
  const resposta = await faturas(cookieA, { app });
  assert.equal(resposta.statusCode, 503);
  assert.equal(resposta.body, '{"erro":"sessao_indisponivel"}');
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-86 CA4: falha do banco → 503 faturas_indisponiveis, log error só com o código', TAG, async (t) => {
  await semearA();
  const original = teste.pool.query;
  teste.pool.query = function (texto, ...resto) {
    if (typeof texto === 'string' && texto.includes('FROM assinatura a')) {
      return Promise.reject(Object.assign(new Error('falha injetada sub_stub_c'), { code: 'XX000' }));
    }
    return original.call(this, texto, ...resto);
  };
  t.after(() => { teste.pool.query = original; });
  await indisponivel(cookieA);
  const erro = teste.captura.linhas().filter((l) => l.msg === 'falha ao listar as faturas do painel').at(-1);
  assert.equal(erro.level, 50);
  assert.equal(erro.codigo, 'XX000');
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-86 CA4: nenhum log tem id ou URL do Asaas, e-mail ou valor', TAG, async () => {
  await semearA();
  cobrancasA();
  await faturasOk(cookieA);
  stub.definir(ROTA_COBRANCAS, ({ caminho }) => (caminho.includes('sub_stub_d') ? { status: 500 } : undefined));
  await indisponivel(cookieA);
  const texto = [teste.captura, ...capturas].map((c) => c.texto()).join('');
  for (const proibido of ['sub_stub_', 'pay_stub_', 'asaas.com', 'evil.com', EMAIL_A, EMAIL_B, 'valor']) {
    assert.ok(!texto.includes(proibido), proibido);
  }
  assert.doesNotMatch(texto, /(^|[^0-9.])(12990|7900|129\.9)([^0-9]|$)/);
});

// ---------------------------------------------------------------------------
// CIT-290 CA10: depois da efetivação do cancelamento (assinatura removida ou encerrada no Asaas)
// ---------------------------------------------------------------------------

const TAG_290 = { tag: '@CIT-290' };
const so404De = (id) => ({ caminho }) => (caminho.includes(id) ? { status: 404 } : undefined);

test('CIT-290 CA10: assinatura cancelada com cobrança vencida → fatura sem pagar_url, boleto_url nem comprovante_url', TAG_290, async () => {
  await semearA({ assinaturas: [{ ...ASSINATURAS_A[0], estado: 'cancelada' }] });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c', ...COMPLETA, status: 'OVERDUE', dueDate: '2026-12-10' });
  const { faturas: lista } = await faturasOk(cookieA);
  assert.deepStrictEqual(lista, [{ ...BASE, estado: 'vencida' }]);
  for (const campo of ['pagar_url', 'boleto_url', 'comprovante_url']) assert.ok(!Object.hasOwn(lista[0], campo), campo);
});

test('CIT-290 CA10: assinatura cancelada com 404 no Asaas → 200 com as faturas das demais, não 503', TAG_290, async () => {
  await semearA({ assinaturas: [{ ...ASSINATURAS_A[0], estado: 'cancelada' }, ASSINATURAS_A[1]] });
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, so404De('sub_stub_c'));
  const { faturas: lista } = await faturasOk(cookieA);
  assert.deepStrictEqual(lista.map((f) => [f.descricao, f.estado]), [['Domínios, anual', 'pendente']]);
});

test('CIT-290 CA10: assinatura removida pelo plano B ainda em cancelamento_solicitado, com 404 → 200 com as faturas das demais', TAG_290, async () => {
  await semearA({ assinaturas: [{ ...ASSINATURAS_A[0], estado: 'cancelamento_solicitado' }, ASSINATURAS_A[1]] });
  await teste.pool.query(
    "UPDATE assinatura SET asaas_encerrada_em = now(), asaas_encerramento = 'removida' WHERE asaas_assinatura_id = 'sub_stub_c'",
  );
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, so404De('sub_stub_c'));
  const { faturas: lista } = await faturasOk(cookieA);
  assert.deepStrictEqual(lista.map((f) => [f.descricao, f.estado]), [['Domínios, anual', 'pendente']]);
});

test('CIT-290 CA10: assinatura cancelamento_solicitado encerrada por endDate (data_fim) com 404 → 503, só a removida é tolerada', TAG_290, async () => {
  await semearA({ assinaturas: [{ ...ASSINATURAS_A[0], estado: 'cancelamento_solicitado' }, ASSINATURAS_A[1]] });
  await teste.pool.query(
    "UPDATE assinatura SET asaas_encerrada_em = now(), asaas_encerramento = 'data_fim' WHERE asaas_assinatura_id = 'sub_stub_c'",
  );
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, so404De('sub_stub_c'));
  await indisponivel(cookieA);
});

test('CIT-290 CA10: assinatura ativa com 404 → 503 faturas_indisponiveis como antes', TAG_290, async () => {
  await semearA();
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, so404De('sub_stub_c'));
  await indisponivel(cookieA);
});

test('CIT-290 CA10: pedido cancelado com a assinatura em 404 → 200 (tolerado) sem as faturas dela', TAG_290, async () => {
  await semearA({ estado: 'cancelado', assinaturas: [{ ...ASSINATURAS_A[0], estado: 'cancelada' }] });
  stub.definir(ROTA_COBRANCAS, so404De('sub_stub_c'));
  assert.deepStrictEqual(await faturasOk(cookieA), VAZIA);
});
