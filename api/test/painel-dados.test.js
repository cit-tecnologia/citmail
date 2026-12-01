// CIT-87: GET e POST /api/painel/dados (CA1-CA4, CA6 e CA7 da API). Login real para o cookie;
// cliente ajustado direto no banco (superusuário); cadastro do Asaas no stub. Dados fictícios.
// Apps extras (prazo curto, sem adaptador, flag desligada, trava, limitador ou auditoria
// trocados) usam o mesmo pool e as mesmas sessões do app principal.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { construirApp } from '../src/app.js';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { LIMITES } from '../src/painel/limitador.js';
import { construirAppTeste, criarCapturaDeLog, criarConfigTeste, criarSessoesTeste, semearContaPainel } from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';

const ORIGEM_PAINEL = 'http://localhost:4200';
const CONFIG = { corsOrigens: [ORIGEM_PAINEL], painelOrigens: [ORIGEM_PAINEL] };
const SENHA = 'Senha-de-teste-123';
const EMAIL_A = 'titular@exemplo.com.br';
const EMAIL_B = 'empresa@exemplo.com.br';
const NOME_COOKIE = '__Host-citmail_sessao';
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /;
const TAG = { tag: '@CIT-87' };
const GET_ID = 'GET /customers/{id}';
const PUT_ID = 'PUT /customers/{id}';
const CPF_A = '12345678909';
const CNPJ_B = '11222333000181';
const NOVO = { nome: '  Maria Souza  Lima ', telefone: '(11) 98765-4321' };
const CORPO_NOVO = {
  nome: 'Maria Souza Lima', telefone: '11987654321', email: EMAIL_A, documento: '***.456.789-**', tipo_pessoa: 'fisica',
};
const CORPO_A = { ...CORPO_NOVO, nome: 'Maria da Silva', telefone: '1133334444' };
const T_CURTO = 200;

let ctx;
let stub;
let teste;
let contaA;
let contaB;
let cookieA;
let cookieB;
const extras = [];

async function entrar(app, email) {
  const resposta = await app.inject({
    method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM_PAINEL }, payload: { email, senha: SENHA },
  });
  assert.equal(resposta.statusCode, 204);
  return COOKIE.exec(resposta.headers['set-cookie'])[1];
}

function ler(cookie, { app = teste.app, url = '/api/painel/dados' } = {}) {
  return app.inject({ method: 'GET', url, ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}) });
}

function salvar(cookie, corpo, { app = teste.app, origem = ORIGEM_PAINEL } = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/painel/dados',
    headers: origem === null ? {} : { origin: origem },
    payload: corpo,
    ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}),
  });
}

function appExtra({ asaas = adaptador(), painel = {}, config = {} } = {}) {
  const captura = criarCapturaDeLog();
  const app = construirApp(criarConfigTeste({ ...CONFIG, ...config }), {
    pool: teste.pool,
    logStream: captura.stream,
    asaas,
    painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava, ...painel },
  });
  extras.push(app);
  return { app, captura };
}

function adaptador() {
  return criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 2000 });
}

async function clienteA() {
  const { rows } = await teste.pool.query(
    'SELECT nome, telefone, asaas_contato_confere FROM cliente WHERE id = $1', [contaA.clienteId],
  );
  return rows[0];
}

const INTACTO_A = { nome: 'Maria da Silva', telefone: '1133334444', asaas_contato_confere: true };

async function auditorias() {
  const { rows } = await teste.pool.query(
    `SELECT autor_tipo, autor_id, acao, alvo_tipo, alvo_id, resultado, detalhes, detalhes::text AS texto
       FROM auditoria WHERE acao = 'cadastro_alterado' ORDER BY id`,
  );
  return rows;
}

const chaveTrava = (clienteId = contaA.clienteId) => `${ctx.prefixo}:trava:dados:${clienteId}`;

async function semTrava(clienteId) {
  assert.equal(await ctx.redis.exists(chaveTrava(clienteId)), 0, 'a trava foi liberada');
}

async function erro(resposta, status, corpo) {
  assert.equal(resposta.statusCode, status, resposta.body);
  assert.deepStrictEqual(resposta.json(), corpo);
  assert.equal(resposta.headers['cache-control'], 'no-store');
}

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  ctx = criarSessoesTeste();
  await ctx.pronta();
  stub = await criarStubAsaas();
  teste = await construirAppTeste({
    sobrescritasConfig: CONFIG,
    asaas: adaptador(),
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
  await ctx.limparTravas();
  stub.limpar();
  await teste.pool.query(
    `UPDATE cliente SET nome = 'Maria da Silva', telefone = '1133334444', documento = $2, tipo_pessoa = 'fisica',
            email = $3, asaas_cliente_id = 'cus_stub_1', asaas_contato_confere = true, anonimizado_em = NULL
      WHERE id = $1`,
    [contaA.clienteId, CPF_A, EMAIL_A],
  );
  await teste.pool.query(
    `UPDATE cliente SET nome = 'Empresa Ficticia Ltda', telefone = '1144445555', documento = $2, tipo_pessoa = 'juridica',
            asaas_cliente_id = 'cus_stub_2', asaas_contato_confere = true, anonimizado_em = NULL
      WHERE id = $1`,
    [contaB.clienteId, CNPJ_B],
  );
  stub.semearCliente({
    id: 'cus_stub_1', documento: CPF_A, nome: 'Maria da Silva', email: EMAIL_A,
    externalReference: `cliente:${contaA.clienteId}`, notificationDisabled: true,
  });
  stub.semearCliente({
    id: 'cus_stub_2', documento: CNPJ_B, nome: 'Empresa Ficticia Ltda', email: EMAIL_B,
    externalReference: `cliente:${contaB.clienteId}`, notificationDisabled: true,
  });
});

// ---------------------------------------------------------------------------
// CA1: nome e telefone atualizados
// ---------------------------------------------------------------------------

test('CIT-87 CA1/CA4: POST válido → 200 exato; GET e PUT no Asaas, banco, GET seguinte e uma auditoria sem dado pessoal', TAG, async () => {
  const desde = teste.captura.linhas().length;
  const resposta = await salvar(cookieA, NOVO);
  assert.equal(resposta.statusCode, 200, resposta.body);
  assert.equal(resposta.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(resposta.json(), CORPO_NOVO);

  assert.deepEqual(stub.rotulos(), [GET_ID, PUT_ID]);
  assert.equal(stub.chamadas[1].caminho, '/customers/cus_stub_1');
  assert.deepStrictEqual(stub.chamadas[1].corpo, { name: 'Maria Souza Lima', mobilePhone: '11987654321', phone: '' });
  assert.deepEqual(await clienteA(), { nome: 'Maria Souza Lima', telefone: '11987654321', asaas_contato_confere: true });
  await semTrava();

  const seguinte = await ler(cookieA);
  assert.equal(seguinte.statusCode, 200);
  assert.deepStrictEqual(seguinte.json(), CORPO_NOVO);

  const linhas = await auditorias();
  assert.equal(linhas.length, 1);
  const { texto, ...linha } = linhas[0];
  assert.deepStrictEqual(linha, {
    autor_tipo: 'cliente', autor_id: contaA.contaId, acao: 'cadastro_alterado', alvo_tipo: 'cliente',
    alvo_id: contaA.clienteId, resultado: 'sucesso', detalhes: { campos: ['nome', 'telefone'] },
  });
  for (const proibido of ['Maria', '98765', 'cus_stub_1', EMAIL_A]) assert.ok(!texto.includes(proibido), proibido);

  const log = teste.captura.linhas().slice(desde).map((l) => JSON.stringify(l)).join('\n');
  for (const proibido of ['Maria', '98765', '33334444', EMAIL_A, CPF_A, 'cus_stub_']) assert.ok(!log.includes(proibido), proibido);
});

test('CIT-87 CA1/CA4: telefone de 10 dígitos vai em phone com mobilePhone vazio; só o telefone na auditoria', TAG, async () => {
  const resposta = await salvar(cookieA, { nome: 'Maria da Silva', telefone: '(11) 2222-3333' });
  assert.equal(resposta.statusCode, 200, resposta.body);
  assert.deepStrictEqual(resposta.json(), { ...CORPO_A, telefone: '1122223333' });
  assert.deepStrictEqual(stub.chamadasDe(PUT_ID)[0].corpo, { name: 'Maria da Silva', mobilePhone: '', phone: '1122223333' });
  const linhas = await auditorias();
  assert.deepStrictEqual(linhas.at(-1).detalhes, { campos: ['telefone'] });
});

test('CIT-87 CA1: valores iguais depois de normalizar → 200 sem Asaas, auditoria nem trava', TAG, async () => {
  let aquisicoes = 0;
  const { app } = appExtra({
    painel: { trava: { ...ctx.trava, adquirir: async (...args) => { aquisicoes += 1; return ctx.trava.adquirir(...args); } } },
  });
  const antes = (await auditorias()).length;
  const resposta = await salvar(cookieA, { nome: '  Maria   da Silva ', telefone: '(11) 3333-4444' }, { app });
  assert.equal(resposta.statusCode, 200, resposta.body);
  assert.deepStrictEqual(resposta.json(), CORPO_A);
  assert.equal(stub.chamadas.length, 0);
  assert.equal(aquisicoes, 0);
  assert.equal((await auditorias()).length, antes);
});

test('CIT-87 CA1: nome antigo de 1 palavra com só o telefone trocado → 200', TAG, async () => {
  await teste.pool.query("UPDATE cliente SET nome = 'Maria' WHERE id = $1", [contaA.clienteId]);
  const resposta = await salvar(cookieA, { nome: 'Maria', telefone: '11987654321' });
  assert.equal(resposta.statusCode, 200, resposta.body);
  assert.equal(resposta.json().nome, 'Maria');
  assert.deepStrictEqual(stub.chamadasDe(PUT_ID)[0].corpo, { name: 'Maria', mobilePhone: '11987654321', phone: '' });
});

test('CIT-87 CA1: nome novo inválido → 400 campos nome, sem Asaas; caractere invisível → 400 do schema', TAG, async () => {
  const invisiveis = ['\u034F', '\u115F', '\u1160', '\u3164', '\uFFA0'].map((c) => `Maria Si${c}lva`);
  for (const nome of ['Maria', 'M', `Maria ${'a'.repeat(95)}`, 'Maria 😀 Silva', 'Maria # Silva', 'Maria -', 'Maria 12', ...invisiveis]) {
    await ctx.limparLimites();
    await erro(await salvar(cookieA, { nome, telefone: '1133334444' }), 400, { erro: 'dados_invalidos', campos: ['nome'] });
  }
  const invisivel = await salvar(cookieA, { nome: 'Maria​Silva Lima', telefone: '1133334444' });
  assert.equal(invisivel.statusCode, 400);
  assert.equal(invisivel.json().erro, 'validacao');
  assert.equal(typeof invisivel.json().campos[0].campo, 'string', 'o 400 do schema mantém { campo, mensagem }');
  await erro(
    await salvar(cookieA, { nome: 'Maria', telefone: '1234' }), 400, { erro: 'dados_invalidos', campos: ['nome', 'telefone'] },
  );
  assert.equal(stub.chamadas.length, 0);
  assert.deepEqual(await clienteA(), INTACTO_A);
});

test('CIT-87 CA1/CA4: nome gravado fora de NFC (1 palavra) com só o telefone trocado → 200, nome não regravado e auditoria só do telefone', TAG, async () => {
  const nfd = 'Jose\u0301';
  await teste.pool.query('UPDATE cliente SET nome = $2 WHERE id = $1', [contaA.clienteId, nfd]);
  const resposta = await salvar(cookieA, { nome: nfd.normalize('NFC'), telefone: '11987654321' });
  assert.equal(resposta.statusCode, 200, resposta.body);
  assert.equal(resposta.json().nome, nfd);
  assert.deepStrictEqual(stub.chamadasDe(PUT_ID)[0].corpo, { name: nfd, mobilePhone: '11987654321', phone: '' });
  const { rows: [linha] } = await teste.pool.query('SELECT nome FROM cliente WHERE id = $1', [contaA.clienteId]);
  assert.equal(linha.nome, nfd, 'o nome gravado não muda');
  assert.deepStrictEqual((await auditorias()).at(-1).detalhes, { campos: ['telefone'] });
});

test('CIT-87 CA1: nome com 100 caracteres passa; com 101, não', TAG, async () => {
  const cem = `Maria ${'a'.repeat(94)}`;
  assert.equal(cem.length, 100);
  assert.equal((await salvar(cookieA, { nome: cem, telefone: '1133334444' })).statusCode, 200);
  await erro(await salvar(cookieA, { nome: `${cem}a`, telefone: '1133334444' }), 400, { erro: 'dados_invalidos', campos: ['nome'] });
});

test('CIT-87 CA1/CA3: PJ altera para "CIT Tecnologia Ltda." → 200 com o CNPJ inteiro formatado', TAG, async () => {
  const resposta = await salvar(cookieB, { nome: 'CIT Tecnologia Ltda.', telefone: '1144445555' });
  assert.equal(resposta.statusCode, 200, resposta.body);
  assert.deepStrictEqual(resposta.json(), {
    nome: 'CIT Tecnologia Ltda.', telefone: '1144445555', email: EMAIL_B, documento: '11.222.333/0001-81', tipo_pessoa: 'juridica',
  });
  assert.equal(stub.chamadas[1].caminho, '/customers/cus_stub_2');
});

test('CIT-87 CA1: Asaas com 500 no GET ou no PUT, atraso acima do prazo e app sem adaptador → 503 asaas_indisponivel, nada muda', TAG, async () => {
  const antes = (await auditorias()).length;
  const curto = appExtra({ painel: { dadosTimeoutMs: T_CURTO } }).app;
  const semAdaptador = appExtra({ asaas: null }).app;
  const cenarios = [
    [() => stub.definir(GET_ID, { status: 500 }), teste.app],
    [() => stub.definir(PUT_ID, { status: 500 }), teste.app],
    [() => stub.definir(GET_ID, { atrasoMs: T_CURTO * 2 }), curto],
    [() => stub.definir(PUT_ID, { atrasoMs: T_CURTO * 2 }), curto],
    [() => {}, semAdaptador],
  ];
  for (const [preparar, app] of cenarios) {
    stub.limpar();
    stub.semearCliente({
      id: 'cus_stub_1', documento: CPF_A, externalReference: `cliente:${contaA.clienteId}`, notificationDisabled: true,
    });
    preparar();
    await erro(await salvar(cookieA, NOVO, { app }), 503, { erro: 'asaas_indisponivel' });
    assert.deepEqual(await clienteA(), INTACTO_A);
    await semTrava();
    // O PUT atrasado chega ao Asaas depois do 503 (estado divergente aceito, ADR 0014).
    await esperar(T_CURTO * 2);
  }
  assert.equal((await auditorias()).length, antes);
});

// ---------------------------------------------------------------------------
// CA2: telefone inválido
// ---------------------------------------------------------------------------

test('CIT-87 CA2: telefone inválido → 400 campos telefone, sem Asaas, banco intacto e sem auditoria', TAG, async () => {
  const antes = (await auditorias()).length;
  for (const telefone of ['1234', '(11) 1234-567', '123456789012', '11 9876-54321a']) {
    await erro(await salvar(cookieA, { nome: 'Maria da Silva', telefone }), 400, { erro: 'dados_invalidos', campos: ['telefone'] });
  }
  assert.equal(stub.chamadas.length, 0);
  assert.deepEqual(await clienteA(), INTACTO_A);
  assert.equal((await auditorias()).length, antes);
});

test('CIT-87 CA2: 400 do Asaas no PUT → 400 campos telefone, banco intacto, sem auditoria e trava liberada', TAG, async () => {
  const antes = (await auditorias()).length;
  stub.definir(PUT_ID, { status: 400 });
  await erro(await salvar(cookieA, NOVO), 400, { erro: 'dados_invalidos', campos: ['telefone'] });
  assert.deepEqual(stub.rotulos(), [GET_ID, PUT_ID]);
  assert.deepEqual(await clienteA(), INTACTO_A);
  assert.equal((await auditorias()).length, antes);
  await semTrava();
});

test('CIT-87 CA2: corpo com email ou documento, sem nome ou sem telefone → 400 sem Asaas', TAG, async () => {
  for (const corpo of [
    { ...NOVO, email: 'outro@exemplo.com.br' },
    { ...NOVO, documento: '52998224725' },
    { telefone: NOVO.telefone },
    { nome: NOVO.nome },
    { nome: '', telefone: NOVO.telefone },
  ]) {
    const resposta = await salvar(cookieA, corpo);
    assert.equal(resposta.statusCode, 400, JSON.stringify(corpo));
    assert.equal(resposta.json().erro, 'validacao');
  }
  assert.equal(stub.chamadas.length, 0);
  assert.deepEqual(await clienteA(), INTACTO_A);
});

// ---------------------------------------------------------------------------
// CA3: e-mail e documento só leitura
// ---------------------------------------------------------------------------

test('CIT-87 CA3: GET devolve o corpo exato, com o e-mail da conta e o CPF mascarado, sem o documento inteiro', TAG, async () => {
  await teste.pool.query("UPDATE cliente SET email = 'cobranca@exemplo.com.br' WHERE id = $1", [contaA.clienteId]);
  const resposta = await ler(cookieA);
  assert.equal(resposta.statusCode, 200);
  assert.equal(resposta.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(resposta.json(), CORPO_A);
  assert.ok(!resposta.body.includes(CPF_A));
  assert.ok(!resposta.body.includes('cobranca@'));
  assert.equal(stub.chamadas.length, 0);

  const pj = await ler(cookieB);
  assert.deepStrictEqual(pj.json(), {
    nome: 'Empresa Ficticia Ltda', telefone: '1144445555', email: EMAIL_B, documento: '11.222.333/0001-81', tipo_pessoa: 'juridica',
  });
});

test('CIT-87 CA3: GET com falha do banco → 503 dados_indisponiveis', TAG, async () => {
  const pool = {
    query: (texto, ...resto) => (String(texto).includes('FROM cliente')
      ? Promise.reject(Object.assign(new Error('falha injetada'), { code: 'FALHA_INJETADA' }))
      : teste.pool.query(texto, ...resto)),
  };
  const captura = criarCapturaDeLog();
  const app = construirApp(criarConfigTeste(CONFIG), {
    pool, logStream: captura.stream, asaas: adaptador(),
    painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava },
  });
  extras.push(app);
  await erro(await ler(cookieA, { app }), 503, { erro: 'dados_indisponiveis' });
  await erro(await salvar(cookieA, NOVO, { app }), 503, { erro: 'dados_indisponiveis' });
  assert.equal(stub.chamadas.length, 0);
});

// ---------------------------------------------------------------------------
// CA4: auditoria transacional
// ---------------------------------------------------------------------------

test('CIT-87 CA4: auditoria que falha → 503 dados_indisponiveis e cliente intacto; chamada com o cliente da transação', TAG, async () => {
  const registro = [];
  const { app } = appExtra({
    painel: {
      async auditoriaTransacional(executor, dados) {
        registro.push({ executor, dados });
        throw new Error('falha');
      },
    },
  });
  await erro(await salvar(cookieA, NOVO, { app }), 503, { erro: 'dados_indisponiveis' });
  assert.deepEqual(await clienteA(), INTACTO_A);
  assert.equal(registro.length, 1);
  assert.notEqual(registro[0].executor, teste.pool);
  assert.equal(typeof registro[0].executor.release, 'function');
  assert.deepStrictEqual(registro[0].dados.detalhes, { campos: ['nome', 'telefone'] });
  assert.deepStrictEqual(registro[0].dados.autor, { tipo: 'cliente', id: contaA.contaId });
  assert.deepStrictEqual(registro[0].dados.alvo, { tipo: 'cliente', id: contaA.clienteId });
  await semTrava();
});

// ---------------------------------------------------------------------------
// CA6: cadastro do Asaas e concorrência
// ---------------------------------------------------------------------------

test('CIT-87 CA6: cadastro do Asaas sem a nossa referência, com notificações, removido ou 404 → 409 em conferência, sem PUT', TAG, async () => {
  const cenarios = [
    { documento: CPF_A, notificationDisabled: true },
    { documento: CPF_A, externalReference: 'cliente:outro', notificationDisabled: true },
    { documento: CPF_A, externalReference: `cliente:${contaA.clienteId}`, notificationDisabled: false },
    { documento: CPF_A, externalReference: `cliente:${contaA.clienteId}` },
    { documento: CPF_A, externalReference: `cliente:${contaA.clienteId}`, notificationDisabled: true, deleted: true },
    null,
  ];
  for (const cadastro of cenarios) {
    stub.limpar();
    if (cadastro) stub.semearCliente({ id: 'cus_stub_1', ...cadastro });
    const desde = teste.captura.linhas().length;
    await erro(await salvar(cookieA, NOVO), 409, { erro: 'cadastro_em_conferencia' });
    assert.deepEqual(stub.rotulos(), [GET_ID], JSON.stringify(cadastro));
    assert.deepEqual(await clienteA(), INTACTO_A);
    await semTrava();
    const codigos = teste.captura.linhas().slice(desde).map((l) => l.codigo).filter(Boolean);
    assert.deepEqual(codigos, [cadastro ? 'cadastro_asaas_divergente' : 'cliente_asaas_ausente']);
  }
});

test('CIT-87 CA6: confere falso ou sem cliente do Asaas → 409 em conferência; anonimizado → 409 anonimizado; sem chamadas', TAG, async () => {
  for (const [sql, esperado] of [
    ['UPDATE cliente SET asaas_contato_confere = false WHERE id = $1', 'cadastro_em_conferencia'],
    ['UPDATE cliente SET asaas_cliente_id = NULL WHERE id = $1', 'cadastro_em_conferencia'],
    ['UPDATE cliente SET anonimizado_em = now() WHERE id = $1', 'cadastro_anonimizado'],
  ]) {
    await teste.pool.query(
      "UPDATE cliente SET asaas_contato_confere = true, asaas_cliente_id = 'cus_stub_1', anonimizado_em = NULL WHERE id = $1",
      [contaA.clienteId],
    );
    const { rows: [antes] } = await teste.pool.query('SELECT asaas_contato_confere FROM cliente WHERE id = $1', [contaA.clienteId]);
    await teste.pool.query(sql, [contaA.clienteId]);
    const { rows: [depois] } = await teste.pool.query('SELECT asaas_contato_confere FROM cliente WHERE id = $1', [contaA.clienteId]);
    await erro(await salvar(cookieA, NOVO), 409, { erro: esperado });
    const { rows: [final] } = await teste.pool.query(
      'SELECT nome, telefone, asaas_contato_confere FROM cliente WHERE id = $1', [contaA.clienteId],
    );
    assert.equal(antes.asaas_contato_confere, true);
    assert.deepEqual(final, { nome: 'Maria da Silva', telefone: '1133334444', asaas_contato_confere: depois.asaas_contato_confere });
  }
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-87 CA6: trava pré-gravada → 409 em alteração, sem chamadas, e a trava alheia fica', TAG, async () => {
  await ctx.redis.set(chaveTrava(), 'token-alheio', 'PX', 60000);
  await erro(await salvar(cookieA, NOVO), 409, { erro: 'cadastro_em_alteracao' });
  assert.equal(stub.chamadas.length, 0);
  assert.equal(await ctx.redis.get(chaveTrava()), 'token-alheio');
  assert.deepEqual(await clienteA(), INTACTO_A);
});

test('CIT-87 CA6: 2 POSTs simultâneos → um 200 e um 409 em alteração, com 1 PUT; nenhuma transação aberta durante o Asaas', TAG, async () => {
  stub.definir(PUT_ID, { atrasoMs: 300 });
  const primeiro = salvar(cookieA, NOVO);
  await stub.esperarChamada(PUT_ID);
  const { rows: [{ abertas }] } = await teste.pool.query(
    `SELECT count(*)::int AS abertas FROM pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
  );
  assert.equal(abertas, 0, 'sem transação aberta enquanto o Asaas responde');
  const segundo = await salvar(cookieA, { nome: 'Maria Souza Lima', telefone: '1122223333' });
  const respostas = [await primeiro, segundo].map((r) => r.statusCode).sort();
  assert.deepEqual(respostas, [200, 409]);
  assert.deepStrictEqual(segundo.json(), { erro: 'cadastro_em_alteracao' });
  assert.equal(stub.chamadasDe(PUT_ID).length, 1);
  await semTrava();
});

for (const [descricao, sql] of [
  ['telefone alterado', "UPDATE cliente SET telefone = '1155556666' WHERE id = $1"],
  ['conferência desligada', 'UPDATE cliente SET asaas_contato_confere = false WHERE id = $1'],
  ['cliente do Asaas trocado', "UPDATE cliente SET asaas_cliente_id = 'cus_stub_9' WHERE id = $1"],
]) {
  test(`CIT-87 CA6: ${descricao} durante o PUT → compare-and-set sem linha, 409 em alteração, sem auditoria`, TAG, async () => {
    const antes = (await auditorias()).length;
    stub.definir(PUT_ID, { atrasoMs: 300 });
    const desde = teste.captura.linhas().length;
    const pendente = salvar(cookieA, NOVO);
    await stub.esperarChamada(PUT_ID);
    await teste.pool.query(sql, [contaA.clienteId]);
    await erro(await pendente, 409, { erro: 'cadastro_em_alteracao' });
    const { rows: [linha] } = await teste.pool.query('SELECT nome FROM cliente WHERE id = $1', [contaA.clienteId]);
    assert.equal(linha.nome, 'Maria da Silva');
    assert.equal((await auditorias()).length, antes);
    const aviso = teste.captura.linhas().slice(desde).find((l) => l.codigo === 'cas_sem_linha');
    assert.ok(aviso, 'log com cas_sem_linha');
    const texto = JSON.stringify(aviso);
    for (const proibido of ['Maria', '98765', '5555', EMAIL_A, CPF_A, 'cus_stub_']) assert.ok(!texto.includes(proibido), proibido);
    await semTrava();
  });
}

test('CIT-87 CA6: duas requisições sequenciais iguais do mesmo titular → a 2ª é 200 sem Asaas nem auditoria', TAG, async () => {
  assert.equal((await salvar(cookieA, NOVO)).statusCode, 200);
  const antes = (await auditorias()).length;
  stub.limpar();
  const segunda = await salvar(cookieA, NOVO);
  assert.equal(segunda.statusCode, 200, segunda.body);
  assert.deepStrictEqual(segunda.json(), CORPO_NOVO);
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await auditorias()).length, antes);
});

test('CIT-87 CA6: o cliente é relido depois da trava; mudança entre a 1ª leitura e a trava vale antes do Asaas', TAG, async () => {
  const antes = (await auditorias()).length;
  for (const [sql, status, corpo] of [
    // Outra alteração terminou com os mesmos valores: nada a fazer.
    ["UPDATE cliente SET nome = 'Maria Souza Lima', telefone = '11987654321' WHERE id = $1", 200, CORPO_NOVO],
    ['UPDATE cliente SET anonimizado_em = now() WHERE id = $1', 409, { erro: 'cadastro_anonimizado' }],
    ['UPDATE cliente SET asaas_contato_confere = false WHERE id = $1', 409, { erro: 'cadastro_em_conferencia' }],
  ]) {
    await teste.pool.query(
      `UPDATE cliente SET nome = 'Maria da Silva', telefone = '1133334444', asaas_contato_confere = true, anonimizado_em = NULL
        WHERE id = $1`, [contaA.clienteId],
    );
    const trava = {
      ...ctx.trava,
      async adquirir(...args) {
        await teste.pool.query(sql, [contaA.clienteId]);
        return ctx.trava.adquirir(...args);
      },
    };
    const { app } = appExtra({ painel: { trava } });
    await erro(await salvar(cookieA, NOVO, { app }), status, corpo);
    assert.equal(stub.chamadas.length, 0, sql);
    await semTrava();
  }
  assert.equal((await auditorias()).length, antes);
});

test('CIT-87 CA6: resposta tardia do PUT → 503; o reenvio sem atraso converge com 200, banco e 1 auditoria', TAG, async () => {
  const antes = (await auditorias()).length;
  const { app } = appExtra({ painel: { dadosTimeoutMs: T_CURTO } });
  stub.definir(PUT_ID, { atrasoMs: T_CURTO * 2 });
  await erro(await salvar(cookieA, NOVO, { app }), 503, { erro: 'asaas_indisponivel' });
  assert.deepEqual(await clienteA(), INTACTO_A);
  await semTrava();
  await esperar(T_CURTO * 2);
  stub.definir(PUT_ID, {});
  const reenvio = await salvar(cookieA, NOVO, { app });
  assert.equal(reenvio.statusCode, 200, reenvio.body);
  assert.deepStrictEqual(reenvio.json(), CORPO_NOVO);
  assert.deepEqual(await clienteA(), { nome: 'Maria Souza Lima', telefone: '11987654321', asaas_contato_confere: true });
  assert.equal((await auditorias()).length, antes + 1);
});

test('CIT-87 CA6: trava fora (pronto falso) ou Redis com erro → 503 sessao_indisponivel, sem chamadas', TAG, async () => {
  for (const trava of [
    { ...ctx.trava, pronto: () => false },
    { ...ctx.trava, adquirir: async () => { throw Object.assign(new Error('falha injetada'), { code: 'FALHA_INJETADA' }); } },
  ]) {
    const { app } = appExtra({ painel: { trava } });
    await erro(await salvar(cookieA, NOVO, { app }), 503, { erro: 'sessao_indisponivel' });
  }
  assert.equal(stub.chamadas.length, 0);
  assert.deepEqual(await clienteA(), INTACTO_A);
});

// ---------------------------------------------------------------------------
// CA7: segurança e regressão
// ---------------------------------------------------------------------------

test('CIT-87 CA7: sem Origin ou com Origin estranho → 403 origem_recusada antes do corpo', TAG, async () => {
  for (const origem of [null, 'https://outra-origem.example', 'http://127.0.0.1:4200']) {
    await erro(await salvar(cookieA, NOVO, { origem }), 403, { erro: 'origem_recusada' });
    await erro(await salvar(cookieA, { campo: 'qualquer' }, { origem }), 403, { erro: 'origem_recusada' });
  }
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-87 CA7: sem cookie → 401 no GET e no POST; flag desligada → 404', TAG, async () => {
  await erro(await ler(null), 401, { erro: 'sem_sessao' });
  await erro(await salvar(null, NOVO), 401, { erro: 'sem_sessao' });
  const { app } = appExtra({ config: { painelHabilitado: false } });
  assert.equal((await ler(cookieA, { app })).statusCode, 404);
  assert.equal((await salvar(cookieA, NOVO, { app })).statusCode, 404);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-87 CA7: ?cliente= no GET → 400', TAG, async () => {
  const resposta = await ler(cookieA, { url: `/api/painel/dados?cliente=${contaB.clienteId}` });
  assert.equal(resposta.statusCode, 400);
});

test('CIT-87 CA7: limite exato por conta (10 por janela); o 11º é 429 com Retry-After, sem banco nem Asaas', TAG, async (t) => {
  assert.equal(LIMITES.dados.conta, 10);
  for (let n = 1; n <= LIMITES.dados.conta; n++) {
    assert.equal((await salvar(cookieA, { nome: 'Maria da Silva', telefone: '1133334444' })).statusCode, 200, `envio ${n}`);
  }
  let consultas = 0;
  const original = teste.pool.query;
  teste.pool.query = function (texto, ...resto) {
    if (typeof texto === 'string' && texto.includes('FROM cliente')) consultas += 1;
    return original.call(this, texto, ...resto);
  };
  t.after(() => { teste.pool.query = original; });
  const excedida = await salvar(cookieA, NOVO);
  assert.equal(excedida.statusCode, 429);
  const corpo = excedida.json();
  assert.equal(corpo.erro, 'muitas_tentativas');
  assert.equal(excedida.headers['retry-after'], String(corpo.esperaSegundos));
  assert.equal(stub.chamadas.length, 0);
  assert.equal(consultas, 0);
  assert.equal(await ctx.redis.exists(chaveTrava()), 0);
  assert.equal((await salvar(cookieB, { nome: 'Empresa Ficticia Ltda', telefone: '1144445555' })).statusCode, 200, 'a conta B tem a própria vaga');
});

test('CIT-87 CA7: limitador que lança → 503 sessao_indisponivel, sem Asaas', TAG, async () => {
  const { app } = appExtra({
    painel: {
      limitador: {
        ...ctx.limitador,
        async consumir() { throw Object.assign(new Error('falha injetada'), { code: 'FALHA_INJETADA' }); },
      },
    },
  });
  await erro(await salvar(cookieA, NOVO, { app }), 503, { erro: 'sessao_indisponivel' });
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-87 CA7: a conta B altera só o próprio cliente, nunca o de A', TAG, async () => {
  const resposta = await salvar(cookieB, { nome: 'Outra Empresa Ltda', telefone: '11912345678' });
  assert.equal(resposta.statusCode, 200, resposta.body);
  assert.deepEqual(stub.chamadas.map((c) => c.caminho), ['/customers/cus_stub_2', '/customers/cus_stub_2']);
  assert.deepEqual(await clienteA(), INTACTO_A);
  assert.deepStrictEqual((await ler(cookieA)).json(), CORPO_A);
});
