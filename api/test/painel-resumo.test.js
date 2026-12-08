// CIT-73: GET /api/painel/resumo (CA1, CA2 e CA4 da API). Login real para o cookie; pedidos,
// domínios e assinaturas semeados direto (superusuário); cobranças no stub do Asaas. Dados
// fictícios. Apps extras (prazo curto, sem adaptador, flag desligada, sessões fora) usam o
// mesmo pool e as mesmas sessões do app principal.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { construirApp } from '../src/app.js';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { hashDoId } from '../src/painel/sessoes.js';
import { CHAVES_ADDON, PLANOS_SKYBOX } from '../src/painel/resumo.js';
import { LIMITES } from '../src/limite/limitador.js';
import { ADDONS } from '../src/precos/tabela.js';
import { criarServicoAssinaturas } from '../src/assinaturas/quantidade.js';
import { criarLogger } from '../src/log.js';
import { calcularOrcamento } from '../src/precos/servico.js';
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
const URL_FATURA = 'https://sandbox.asaas.com/i/stub1';
const TAG = { tag: '@CIT-73' };

const ITENS_A = {
  itens: [
    { tipo: 'conta', chave: '5gb', quantidade: 2 },
    { tipo: 'conta', chave: '25gb', quantidade: 1 },
    { tipo: 'addon', chave: 'talk', quantidade: 3 },
    { tipo: 'addon', chave: 'skybox', plano: '1tb', quantidade: 1 },
  ],
  avulsos: [],
};
const DOMINIOS_A = [
  { nome: 'exemplo-a.com.br', tipo: 'existente', papel: 'principal' },
  { nome: 'novo-a.com.br', tipo: 'novo', papel: 'extra', registroExpiraEm: '2027-11-10' },
];
const ASSINATURAS_A = [
  { tipo: 'contas', asaasId: 'sub_stub_a_contas' },
  { tipo: 'dominios', asaasId: 'sub_stub_a_dominios' },
];
const CONTAS_A = {
  '5gb': { contratadas: 2, em_uso: null },
  '25gb': { contratadas: 1, em_uso: null },
  '50gb': { contratadas: 0, em_uso: null },
};
const ADDONS_A = [{ chave: 'talk', quantidade: 3 }, { chave: 'skybox', plano: '1tb', quantidade: 1 }];
const DOMINIO_A = { principal: 'exemplo-a.com.br', extras: 1, vencimento: null };
const CORPO_A = {
  estado: 'ativa',
  dominio: DOMINIO_A,
  contas: CONTAS_A,
  addons: ADDONS_A,
  fatura: { disponivel: true, valor_centavos: 3200, vencimento: '2026-12-10', status: 'pendente' },
};
const CONTAS_ZERADAS = {
  '5gb': { contratadas: 0, em_uso: null },
  '25gb': { contratadas: 0, em_uso: null },
  '50gb': { contratadas: 0, em_uso: null },
};

let ctx;
let stub;
let teste;
let contaA;
let contaB;
let cookieA;
let cookieB;
let contadorEmails = 0;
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

function resumo(cookie, { app = teste.app, url = '/api/painel/resumo' } = {}) {
  return app.inject({ method: 'GET', url, ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}) });
}

async function resumoOk(cookie, opcoes) {
  const resposta = await resumo(cookie, opcoes);
  assert.equal(resposta.statusCode, 200, resposta.body);
  return resposta.json();
}

// App extra sobre o mesmo pool e as mesmas sessões (o cookie de A vale nele).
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

function avisosDeFatura(captura) {
  return captura.linhas().filter((linha) => linha.msg === 'fatura indisponível');
}

function idsConsultados() {
  return [...new Set(stub.chamadasDe(ROTA_COBRANCAS).map((c) => c.caminho.split('/')[2]))].sort();
}

function semearA(opcoes = {}) {
  return semearPedidoPainel(teste.pool, {
    clienteId: contaA.clienteId, itens: ITENS_A, dominios: DOMINIOS_A, assinaturas: ASSINATURAS_A, ...opcoes,
  });
}

function cobrancasA({ contas = ['PENDING', 32, '2026-12-10'], dominios = ['PENDING', 79, '2027-11-10'] } = {}) {
  stub.semearCobranca({ assinaturaId: 'sub_stub_a_contas', status: contas[0], value: contas[1], dueDate: contas[2] });
  stub.semearCobranca({ assinaturaId: 'sub_stub_a_dominios', status: dominios[0], value: dominios[1], dueDate: dominios[2] });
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
  // CIT-83: quantidades e alterações da assinatura saem antes dela.
  await teste.pool.query('TRUNCATE assinatura_alteracao, assinatura_quantidade');
  await teste.pool.query('DELETE FROM assinatura');
  await teste.pool.query('DELETE FROM pedido_dominio');
  await teste.pool.query('DELETE FROM pedido');
});

// ---------------------------------------------------------------------------
// CA1: resumo
// ---------------------------------------------------------------------------

test('CIT-73 CA1: cliente ativo vê domínio, contas, add-ons e a próxima fatura, com no-store', TAG, async () => {
  await semearA();
  cobrancasA();
  const resposta = await resumo(cookieA);
  assert.equal(resposta.statusCode, 200);
  assert.equal(resposta.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(resposta.json(), CORPO_A);
  assert.deepEqual(idsConsultados(), ['sub_stub_a_contas', 'sub_stub_a_dominios']);
  assert.deepEqual(stub.chamadasDe(ROTA_COBRANCAS).map((c) => c.query.status).sort(), ['OVERDUE', 'OVERDUE', 'PENDING', 'PENDING']);
});

test('CIT-73 CA1: empate (mesma data e status) soma os valores, na ordem que for das respostas', TAG, async () => {
  await semearA();
  cobrancasA({ dominios: ['PENDING', 79, '2026-12-10'] });
  const esperada = { disponivel: true, valor_centavos: 11100, vencimento: '2026-12-10', status: 'pendente' };
  assert.deepStrictEqual((await resumoOk(cookieA)).fatura, esperada);

  stub.definir(ROTA_COBRANCAS, ({ caminho }) => (caminho.includes('sub_stub_a_contas') ? { atrasoMs: 150 } : undefined));
  assert.deepStrictEqual((await resumoOk(cookieA)).fatura, esperada);
});

test('CIT-73 CA1: vencida tem prioridade sobre pendente; só RECEIVED → disponível sem valores', TAG, async () => {
  await semearA();
  cobrancasA({ dominios: ['OVERDUE', 79, '2026-11-20'] });
  assert.deepStrictEqual((await resumoOk(cookieA)).fatura, {
    disponivel: true, valor_centavos: 7900, vencimento: '2026-11-20', status: 'vencida',
  });

  stub.limpar();
  cobrancasA({ contas: ['RECEIVED', 32, '2026-11-10'], dominios: ['RECEIVED', 79, '2026-11-10'] });
  assert.deepStrictEqual((await resumoOk(cookieA)).fatura, { disponivel: true });
});

test('CIT-73 CA1: vários pedidos somam contas, o principal é o do mais antigo e os itens não duplicam', TAG, async () => {
  await semearA({ criadoEm: '2026-01-01T00:00:00Z' });
  await semearPedidoPainel(teste.pool, {
    clienteId: contaA.clienteId,
    criadoEm: '2026-02-01T00:00:00Z',
    itens: { itens: [{ tipo: 'conta', chave: '50gb', quantidade: 1 }], avulsos: [] },
    dominios: [{ nome: 'exemplo-c.com.br', tipo: 'existente', papel: 'principal' }],
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_a2_contas' }],
  });
  // Não pago: a assinatura `contas` nasce ativa antes do pagamento, e mesmo assim não soma.
  await semearPedidoPainel(teste.pool, {
    clienteId: contaA.clienteId,
    estado: 'aguardando_pagamento',
    criadoEm: '2025-12-01T00:00:00Z',
    itens: { itens: [{ tipo: 'conta', chave: '5gb', quantidade: 7 }], avulsos: [] },
    dominios: [{ nome: 'nao-pago.com.br', tipo: 'novo', papel: 'principal' }],
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_a3_contas' }],
  });
  cobrancasA();
  const corpo = await resumoOk(cookieA);
  assert.deepStrictEqual(corpo.contas, { ...CONTAS_A, '50gb': { contratadas: 1, em_uso: null } });
  assert.deepStrictEqual(corpo.dominio, { principal: 'exemplo-a.com.br', extras: 2, vencimento: null });
  assert.deepStrictEqual(corpo.addons, ADDONS_A);
  assert.equal(corpo.estado, 'ativa');
  assert.deepEqual(idsConsultados(), ['sub_stub_a2_contas', 'sub_stub_a_contas', 'sub_stub_a_dominios']);
});

test('CIT-73 CA1: 500 numa assinatura → fatura indisponível (tudo ou nada), resto igual, log http_5xx', TAG, async () => {
  await semearA();
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, ({ caminho }) => (caminho.includes('sub_stub_a_dominios') ? { status: 500 } : undefined));
  const antes = avisosDeFatura(teste.captura).length;
  assert.deepStrictEqual(await resumoOk(cookieA), { ...CORPO_A, fatura: { disponivel: false } });
  const avisos = avisosDeFatura(teste.captura).slice(antes);
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].level, 40);
  assert.equal(avisos[0].codigo, 'http_5xx');
});

test('CIT-73 CA1: atraso maior que o prazo → fatura indisponível, sem esperar as chamadas pendentes', TAG, async () => {
  const { app, captura } = appExtra({
    asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 20000 }),
    painel: { faturaTimeoutMs: 200 },
  });
  await semearA();
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, { atrasoMs: 3000 });
  const inicio = Date.now();
  assert.deepStrictEqual(await resumoOk(cookieA, { app }), { ...CORPO_A, fatura: { disponivel: false } });
  assert.ok(Date.now() - inicio < 2500, 'o prazo de 200 ms aborta as chamadas');
  const avisos = avisosDeFatura(captura);
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].codigo, 'timeout');
  assert.equal(stub.chamadasDe(ROTA_COBRANCAS).length, 4);
});

test('CIT-73 CA1: app sem adaptador → fatura indisponível, log sem_adaptador', TAG, async () => {
  const { app, captura } = appExtra();
  await semearA();
  assert.deepStrictEqual(await resumoOk(cookieA, { app }), { ...CORPO_A, fatura: { disponivel: false } });
  assert.deepEqual(avisosDeFatura(captura).map((l) => l.codigo), ['sem_adaptador']);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-73 CA1: mais de 4 assinaturas → fatura indisponível, 0 chamadas, log excesso_assinaturas', TAG, async () => {
  for (const n of [1, 2, 3]) {
    await semearPedidoPainel(teste.pool, {
      clienteId: contaA.clienteId,
      criadoEm: `2026-0${n}-01T00:00:00Z`,
      itens: ITENS_A,
      dominios: [{ nome: `exemplo-${n}.com.br`, tipo: 'existente', papel: 'principal' }],
      assinaturas: [{ tipo: 'contas', asaasId: `sub_stub_t${n}_contas` }, { tipo: 'dominios', asaasId: `sub_stub_t${n}_dominios` }],
    });
  }
  const antes = avisosDeFatura(teste.captura).length;
  const corpo = await resumoOk(cookieA);
  assert.deepStrictEqual(corpo.fatura, { disponivel: false });
  assert.equal(corpo.contas['5gb'].contratadas, 6);
  assert.equal(stub.chamadas.length, 0);
  assert.deepEqual(avisosDeFatura(teste.captura).slice(antes).map((l) => l.codigo), ['excesso_assinaturas']);
});

test('CIT-73 CA1: itens fora do formato (chave desconhecida, quantidade em texto) são ignorados', TAG, async () => {
  await semearA({
    itens: {
      itens: [
        ...ITENS_A.itens,
        { tipo: 'addon', chave: 'desconhecido', quantidade: 1 },
        { tipo: 'conta', chave: '50gb', quantidade: '2' },
        { tipo: 'addon', chave: 'skybox', plano: '9tb', quantidade: 1 },
        { tipo: 'addon', chave: 'backup90', quantidade: 0 },
        null,
      ],
      avulsos: [],
    },
  });
  cobrancasA();
  assert.deepStrictEqual(await resumoOk(cookieA), CORPO_A);
});

test('CIT-73 CA1: os enums de add-on e de plano do schema cobrem a tabela de preços', TAG, () => {
  assert.deepEqual([...CHAVES_ADDON].sort(), Object.keys(ADDONS).sort());
  assert.deepEqual([...PLANOS_SKYBOX].sort(), Object.keys(ADDONS.skybox).sort());
});

// ---------------------------------------------------------------------------
// CA2: estado em destaque
// ---------------------------------------------------------------------------

for (const estado of ['pago', 'falha_no_provisionamento', 'aguardando_registro_de_dominio']) {
  test(`CIT-73 CA2: pedido em ${estado} → em_ativacao`, TAG, async () => {
    await semearA({
      estado,
      dominios: [{ nome: 'exemplo-a.com.br', tipo: 'novo', papel: 'principal', registroExpiraEm: '2027-11-10' }],
    });
    const corpo = await resumoOk(cookieA);
    assert.equal(corpo.estado, 'em_ativacao');
    assert.deepStrictEqual(corpo.dominio, { principal: 'exemplo-a.com.br', extras: 0, vencimento: '2027-11-10' });
  });
}

for (const [rotulo, opcoes, comUrl] of [
  ['com a URL do Asaas → fatura_dominio_url', { url: URL_FATURA }, true],
  ['com fatura retida → sem fatura_dominio_url', { url: URL_FATURA, faturaRetida: true }, false],
  ['com URL de outro host → sem fatura_dominio_url', { url: 'https://outro.exemplo.com.br/i/stub1' }, false],
]) {
  test(`CIT-73 CA2: aguardando_pagamento_do_dominio ${rotulo}`, TAG, async () => {
    await semearA({
      estado: 'aguardando_pagamento_do_dominio',
      faturaRetida: opcoes.faturaRetida ?? false,
      assinaturas: [ASSINATURAS_A[0], { ...ASSINATURAS_A[1], url: opcoes.url }],
    });
    const corpo = await resumoOk(cookieA);
    assert.equal(corpo.estado, 'dominio_pendente');
    assert.deepStrictEqual(corpo.dominio, comUrl ? { ...DOMINIO_A, fatura_dominio_url: URL_FATURA } : DOMINIO_A);
  });
}

for (const [rotulo, semear] of [
  ['sem pedido', async () => {}],
  ['só pedido cancelado', () => semearA({ estado: 'cancelado' })],
  ['só pedido aguardando_pagamento', () => semearA({ estado: 'aguardando_pagamento' })],
]) {
  test(`CIT-73 CA2: ${rotulo} → sem_servico, sem chamar o Asaas`, TAG, async () => {
    await semear();
    cobrancasA();
    assert.deepStrictEqual(await resumoOk(cookieA), {
      estado: 'sem_servico', dominio: null, contas: CONTAS_ZERADAS, addons: [], fatura: { disponivel: true },
    });
    assert.equal(stub.chamadas.length, 0);
  });
}

// CIT-88 CA5: com cancelamento solicitado, o serviço segue até o fim do ciclo pago.
test('CIT-88 CA5: assinatura contas em cancelamento_solicitado → ativa, contas somadas e a próxima fatura', { tag: '@CIT-88' }, async () => {
  await semearA({
    assinaturas: [{ ...ASSINATURAS_A[0], estado: 'cancelamento_solicitado' }, ASSINATURAS_A[1]],
  });
  cobrancasA();
  assert.deepStrictEqual(await resumoOk(cookieA), CORPO_A);
  assert.deepEqual(idsConsultados(), ['sub_stub_a_contas', 'sub_stub_a_dominios']);
});

test('CIT-73 CA2: conta passada a suspensa com sessão aberta → 401 sem_sessao', TAG, async () => {
  const email = `suspensa-${contadorEmails++}@exemplo.com.br`;
  const conta = await semearContaPainel(teste.pool, { email, senha: SENHA });
  const cookie = await entrar(teste.app, email);
  assert.equal((await resumo(cookie)).statusCode, 200);
  await teste.pool.query("UPDATE conta_titular SET estado = 'suspensa' WHERE id = $1", [conta.contaId]);
  const resposta = await resumo(cookie);
  assert.equal(resposta.statusCode, 401);
  assert.equal(resposta.body, '{"erro":"sem_sessao"}');
});

// ---------------------------------------------------------------------------
// CA4: isolamento
// ---------------------------------------------------------------------------

async function semearB() {
  await semearPedidoPainel(teste.pool, {
    clienteId: contaB.clienteId,
    criadoEm: '2025-06-01T00:00:00Z',
    itens: { itens: [{ tipo: 'conta', chave: '50gb', quantidade: 4 }, { tipo: 'addon', chave: 'backup365', quantidade: 1 }], avulsos: [] },
    dominios: [{ nome: 'exemplo-b.com.br', tipo: 'existente', papel: 'principal' }],
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_b_contas' }, { tipo: 'dominios', asaasId: 'sub_stub_b_dominios' }],
  });
  stub.semearCobranca({ assinaturaId: 'sub_stub_b_contas', status: 'OVERDUE', value: 999, dueDate: '2026-01-05' });
}

test('CIT-73 CA4: a sessão de A só vê e só consulta os dados de A (e a de B, os de B)', TAG, async () => {
  await semearA();
  await semearB();
  cobrancasA();
  assert.deepStrictEqual(await resumoOk(cookieA), CORPO_A);
  assert.deepEqual(idsConsultados(), ['sub_stub_a_contas', 'sub_stub_a_dominios']);

  stub.chamadas.length = 0;
  assert.deepStrictEqual(await resumoOk(cookieB), {
    estado: 'ativa',
    dominio: { principal: 'exemplo-b.com.br', extras: 0, vencimento: null },
    contas: { ...CONTAS_ZERADAS, '50gb': { contratadas: 4, em_uso: null } },
    addons: [{ chave: 'backup365', quantidade: 1 }],
    fatura: { disponivel: true, valor_centavos: 99900, vencimento: '2026-01-05', status: 'vencida' },
  });
  assert.deepEqual(idsConsultados(), ['sub_stub_b_contas', 'sub_stub_b_dominios']);
});

test('CIT-73 CA4: assinatura de B no pedido de A não aparece nem é consultada', TAG, async () => {
  const { pedidoId } = await semearA({ assinaturas: [ASSINATURAS_A[0]] });
  await teste.pool.query(
    `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, asaas_assinatura_id, url_primeira_fatura)
     VALUES ($1, $2, 'dominios', 'anual', 7900, 'sub_stub_b_cruzada', $3)`,
    [pedidoId, contaB.clienteId, URL_FATURA],
  );
  cobrancasA();
  stub.semearCobranca({ assinaturaId: 'sub_stub_b_cruzada', status: 'OVERDUE', value: 999, dueDate: '2026-01-05' });
  assert.deepStrictEqual(await resumoOk(cookieA), CORPO_A);
  assert.deepEqual(idsConsultados(), ['sub_stub_a_contas']);
});

test('CIT-73 CA4: pedido de B com assinatura contas gravada com o cliente de A não soma para A', TAG, async () => {
  await semearA();
  await semearPedidoPainel(teste.pool, {
    clienteId: contaB.clienteId,
    criadoEm: '2025-06-01T00:00:00Z',
    itens: { itens: [{ tipo: 'conta', chave: '50gb', quantidade: 4 }], avulsos: [] },
    dominios: [{ nome: 'exemplo-b.com.br', tipo: 'existente', papel: 'principal' }],
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_b_trocada', clienteId: contaA.clienteId }],
  });
  cobrancasA();
  stub.semearCobranca({ assinaturaId: 'sub_stub_b_trocada', status: 'OVERDUE', value: 999, dueDate: '2026-01-05' });
  assert.deepStrictEqual(await resumoOk(cookieA), CORPO_A);
  assert.deepEqual(idsConsultados(), ['sub_stub_a_contas', 'sub_stub_a_dominios']);
});

test('CIT-73 CA4: query recusada (400), sem cookie ou cookie inválido (401), rota com id (404)', TAG, async () => {
  await semearA();
  await semearB();
  const comQuery = await resumo(cookieA, { url: `/api/painel/resumo?cliente=${contaB.clienteId}` });
  assert.equal(comQuery.statusCode, 400);
  assert.doesNotMatch(comQuery.body, /exemplo-/);

  const semCookie = await resumo();
  assert.equal(semCookie.statusCode, 401);
  assert.equal(semCookie.body, '{"erro":"sem_sessao"}');
  assert.equal((await resumo('cookie-fora-do-formato')).statusCode, 401);
  assert.equal((await resumo('A'.repeat(43))).statusCode, 401);

  const comId = await resumo(cookieA, { url: `/api/painel/resumo/${contaB.clienteId}` });
  assert.equal(comId.statusCode, 404);
  assert.doesNotMatch(comId.body, /exemplo-/);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-73 CA4: clienteId de B gravado à mão na sessão de A não muda nada (vem do banco)', TAG, async () => {
  await semearA();
  await semearB();
  cobrancasA();
  const cookie = await entrar(teste.app, EMAIL_A);
  const chave = `${ctx.prefixo}:sessao:${hashDoId(cookie)}`;
  const dados = JSON.parse(await ctx.redis.get(chave));
  assert.equal(dados.clienteId, contaA.clienteId);
  await ctx.redis.set(chave, JSON.stringify({ ...dados, clienteId: contaB.clienteId }), 'KEEPTTL');
  assert.deepStrictEqual(await resumoOk(cookie), CORPO_A);
  assert.deepEqual(idsConsultados(), ['sub_stub_a_contas', 'sub_stub_a_dominios']);
});

test('CIT-73 CA4: flag desligada → 404; sessões fora → 503 sessao_indisponivel', TAG, async () => {
  const desligado = appExtra({ config: { painelHabilitado: false } });
  assert.equal((await resumo(cookieA, { app: desligado.app })).statusCode, 404);

  const semRedis = appExtra({ painel: { sessoes: { ...ctx.sessoes, pronto: () => false } } });
  const resposta = await resumo(cookieA, { app: semRedis.app });
  assert.equal(resposta.statusCode, 503);
  assert.equal(resposta.body, '{"erro":"sessao_indisponivel"}');
  assert.equal(resposta.headers['cache-control'], 'no-store');
});

test('CIT-73 CA4: falha do banco na montagem → 503 resumo_indisponivel, log só com o código', TAG, async (t) => {
  await semearA();
  const original = teste.pool.query;
  teste.pool.query = function (texto, ...resto) {
    if (typeof texto === 'string' && texto.includes('FROM pedido p')) {
      return Promise.reject(Object.assign(new Error('falha injetada exemplo-a.com.br'), { code: 'XX000' }));
    }
    return original.call(this, texto, ...resto);
  };
  t.after(() => { teste.pool.query = original; });
  const resposta = await resumo(cookieA);
  assert.equal(resposta.statusCode, 503);
  assert.equal(resposta.body, '{"erro":"resumo_indisponivel"}');
  const erro = teste.captura.linhas().filter((l) => l.msg === 'falha ao montar o resumo do painel').at(-1);
  assert.equal(erro.level, 50);
  assert.equal(erro.codigo, 'XX000');
});

// ---------------------------------------------------------------------------
// Limite por conta (revisão de segurança): 60 cargas por janela, 429 sem banco nem Asaas.
// ---------------------------------------------------------------------------

test('CIT-73: limite exato por conta (60 por janela); acima dele, 429 sem chamar o Asaas e sem afetar outra conta', TAG, async () => {
  assert.equal(LIMITES.resumo.conta, 60);
  await semearA();
  for (let n = 1; n <= LIMITES.resumo.conta; n++) {
    assert.equal((await resumo(cookieA)).statusCode, 200, `carga ${n}`);
  }
  const chamadasAntes = stub.chamadas.length;
  assert.equal(chamadasAntes, LIMITES.resumo.conta * 4);
  const antes = teste.captura.linhas().length;
  const excedida = await resumo(cookieA);
  assert.equal(excedida.statusCode, 429);
  assert.equal(excedida.headers['cache-control'], 'no-store');
  const corpo = excedida.json();
  assert.deepEqual(Object.keys(corpo).sort(), ['erro', 'esperaSegundos']);
  assert.equal(corpo.erro, 'muitas_tentativas');
  assert.ok(Number.isInteger(corpo.esperaSegundos) && corpo.esperaSegundos >= 1 && corpo.esperaSegundos <= 900);
  assert.equal(excedida.headers['retry-after'], String(corpo.esperaSegundos));
  assert.equal(stub.chamadas.length, chamadasAntes, 'o 429 não consulta o Asaas');
  const aviso = teste.captura.linhas().slice(antes).find((l) => l.msg === 'limite de tentativas excedido');
  assert.equal(aviso.level, 40);
  assert.equal(aviso.rota, 'resumo');
  assert.equal(aviso.tipo, 'conta');

  const chaves = await ctx.redis.keys(`${ctx.prefixo}:limite:resumo:conta:*`);
  assert.equal(chaves.length, 1);
  assert.match(chaves[0], /:conta:[0-9a-f]{64}$/);
  assert.ok(!chaves[0].includes(contaA.contaId));

  assert.equal((await resumo(cookieB)).statusCode, 200, 'a conta B tem a própria vaga');
});

test('CIT-73: limitador fora → 503 sessao_indisponivel, sem banco nem Asaas', TAG, async () => {
  const { app } = appExtra({
    painel: {
      limitador: {
        ...ctx.limitador,
        async consumir() { throw Object.assign(new Error('falha injetada'), { code: 'FALHA_INJETADA' }); },
      },
    },
  });
  await semearA();
  const resposta = await resumo(cookieA, { app });
  assert.equal(resposta.statusCode, 503);
  assert.equal(resposta.body, '{"erro":"sessao_indisponivel"}');
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-73 CA4: nenhum log tem domínio, e-mail nem id de assinatura do Asaas', TAG, async () => {
  await semearA();
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, ({ caminho }) => (caminho.includes('sub_stub_a_dominios') ? { status: 500 } : undefined));
  await resumoOk(cookieA);
  const texto = [teste.captura, ...capturas].map((c) => c.texto()).join('');
  for (const proibido of ['exemplo-a.com.br', 'novo-a.com.br', 'exemplo-b.com.br', EMAIL_A, EMAIL_B, 'sub_stub_']) {
    assert.ok(!texto.includes(proibido), proibido);
  }
});

// ---------------------------------------------------------------------------
// CIT-83 CA8: contas pelas quantidades atuais da assinatura
// ---------------------------------------------------------------------------

test('CIT-83 CA8: sem linha em assinatura_quantidade, o retrato; depois de 5 GB 4 → 5, contratadas 5 e add-ons iguais', { tag: '@CIT-83' }, async () => {
  const itens = { ...ITENS_A, itens: ITENS_A.itens.map((item) => (item.chave === '5gb' ? { ...item, quantidade: 4 } : item)) };
  const orcamento = calcularOrcamento({
    ciclo: 'mensal', contas: { '5gb': 4, '25gb': 1 }, addons: { talk: 3, skybox: { plano: '1tb', quantidade: 1 } },
  });
  const valor = orcamento.totais.recorrente_ciclo_centavos;
  const { assinaturaIds } = await semearA({
    itens,
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_a_contas', valorCentavos: valor }, ASSINATURAS_A[1]],
  });
  stub.semearAssinatura({ id: 'sub_stub_a_contas', externalReference: 'pedido:a', nextDueDate: '2027-01-10', value: valor / 100 });

  const antes = await resumoOk(cookieA);
  assert.deepStrictEqual(antes.contas, { ...CONTAS_A, '5gb': { contratadas: 4, em_uso: null } });

  const servico = criarServicoAssinaturas({
    banco: teste.pool,
    asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 2000 }),
    trava: ctx.trava,
    filas: { alertas: { add: async () => {} } },
    log: criarLogger({ level: 'silent', stream: criarCapturaDeLog().stream }),
  });
  const alteracao = await servico.alterarQuantidadeContas({
    clienteId: contaA.clienteId, assinaturaId: assinaturaIds.contas, tipo: '5gb', quantidade: 5, quantidadeEsperada: 4,
    autor: { tipo: 'cliente', id: contaA.contaId }, ip: '127.0.0.1',
  });
  assert.equal(alteracao.status, 200, JSON.stringify(alteracao.corpo));

  const depois = await resumoOk(cookieA);
  assert.deepStrictEqual(depois.contas, { ...CONTAS_A, '5gb': { contratadas: 5, em_uso: null } });
  assert.deepStrictEqual(depois.addons, ADDONS_A);
});

// ---------------------------------------------------------------------------
// CIT-290 CA10: assinatura removida do Asaas pelo plano B da efetivação do cancelamento
// ---------------------------------------------------------------------------

const TAG_290 = { tag: '@CIT-290' };
const FATURA_DOMINIOS = { disponivel: true, valor_centavos: 7900, vencimento: '2027-11-10', status: 'pendente' };
const so404De = (id) => ({ caminho }) => (caminho.includes(id) ? { status: 404 } : undefined);

async function semearContasSolicitada(encerramento) {
  await semearA({ assinaturas: [{ ...ASSINATURAS_A[0], estado: 'cancelamento_solicitado' }, ASSINATURAS_A[1]] });
  if (encerramento) {
    await teste.pool.query(
      'UPDATE assinatura SET asaas_encerrada_em = now(), asaas_encerramento = $1 WHERE asaas_assinatura_id = $2',
      [encerramento, 'sub_stub_a_contas'],
    );
  }
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, so404De('sub_stub_a_contas'));
}

test('CIT-290 CA10: assinatura removida (asaas_encerramento removida) com 404 → sem próxima cobrança dela; a fatura segue disponível pelas demais', TAG_290, async () => {
  await semearContasSolicitada('removida');
  const corpo = await resumoOk(cookieA);
  assert.deepStrictEqual(corpo.fatura, FATURA_DOMINIOS);
  assert.equal(corpo.estado, 'ativa');
});

test('CIT-290 CA10: assinatura em cancelamento_solicitado encerrada por data_fim com 404 → fatura indisponível (404 só é tolerado na removida)', TAG_290, async () => {
  await semearContasSolicitada('data_fim');
  assert.deepStrictEqual((await resumoOk(cookieA)).fatura, { disponivel: false });
});

test('CIT-290 CA10: assinatura ativa com 404 → fatura indisponível como antes', TAG_290, async () => {
  await semearA();
  cobrancasA();
  stub.definir(ROTA_COBRANCAS, so404De('sub_stub_a_contas'));
  assert.deepStrictEqual((await resumoOk(cookieA)).fatura, { disponivel: false });
});
