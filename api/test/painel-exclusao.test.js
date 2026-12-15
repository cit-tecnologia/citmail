// CIT-101: GET e POST /api/painel/exclusao (CA1, CA3, CA4, CA6 e CA11 da API). Login real para o cookie;
// pedidos e assinaturas semeados direto (superusuário). Sem Asaas nem trava Redis. Datas relativas ao hoje
// do banco (America/Sao_Paulo). Dados fictícios. Apps extras (flag desligada, limitador, auditoria ou
// gerador trocados) usam o mesmo pool e as mesmas sessões do app principal.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { construirApp } from '../src/app.js';
import { LIMITES } from '../src/limite/limitador.js';
import {
  construirAppTeste, criarCapturaDeLog, criarConfigTeste, criarSessoesTeste, semearContaPainel, semearPedidoPainel,
} from './auxiliares.js';

const ORIGEM_PAINEL = 'http://localhost:4200';
const CONFIG = { corsOrigens: [ORIGEM_PAINEL], painelOrigens: [ORIGEM_PAINEL] };
const SENHA = 'Senha-de-teste-123';
const EMAIL_A = 'titular@exemplo.com.br';
const EMAIL_B = 'empresa@exemplo.com.br';
const NOME_COOKIE = '__Host-citmail_sessao';
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /;
const TAG = { tag: '@CIT-101' };
const REGEX_PROTOCOLO = /^EXC-\d{8}-[0-9A-HJKMNP-TV-Z]{8}$/;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let ctx;
let teste;
let contaA;
let contaB;
let cookieA;
let hojeCompacto;
let auditoriaAntes;
let documentoA;
const extras = [];

async function entrar(app, email) {
  const resposta = await app.inject({
    method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM_PAINEL }, payload: { email, senha: SENHA },
  });
  assert.equal(resposta.statusCode, 204);
  return COOKIE.exec(resposta.headers['set-cookie'])[1];
}

function ler(cookie, { app = teste.app, url = '/api/painel/exclusao' } = {}) {
  return app.inject({ method: 'GET', url, ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}) });
}

function pedir(cookie, corpo = { confirmacao: true }, { app = teste.app, origem = ORIGEM_PAINEL } = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/painel/exclusao',
    headers: origem === null ? {} : { origin: origem },
    payload: corpo,
    ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}),
  });
}

function appExtra({ painel = {}, config = {} } = {}) {
  const captura = criarCapturaDeLog();
  const app = construirApp(criarConfigTeste({ ...CONFIG, ...config }), {
    pool: teste.pool,
    logStream: captura.stream,
    painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava, ...painel },
  });
  extras.push(app);
  return { app, captura };
}

async function solicitacoes() {
  return (await teste.pool.query(
    `SELECT id, conta_titular_id, cliente_id, protocolo, estado, decidido_em, decidido_por
       FROM solicitacao_exclusao ORDER BY solicitado_em, protocolo`,
  )).rows;
}

async function eventos() {
  return (await teste.pool.query("SELECT * FROM evento WHERE nome = 'exclusao_dados_solicitada' ORDER BY ocorrido_em")).rows;
}

async function auditorias() {
  return (await teste.pool.query(
    `SELECT autor_tipo, autor_id, acao, alvo_tipo, alvo_id, resultado, detalhes, detalhes::text AS texto
       FROM auditoria WHERE acao = 'exclusao_solicitada' AND id > $1 ORDER BY id`,
    [auditoriaAntes],
  )).rows;
}

// Nada gravado: nenhuma solicitação, evento nem auditoria.
async function nadaGravado() {
  assert.equal((await solicitacoes()).length, 0, 'solicitações');
  assert.equal((await eventos()).length, 0, 'eventos');
  assert.equal((await auditorias()).length, 0, 'auditorias');
}

async function erro(resposta, status, corpo) {
  assert.equal(resposta.statusCode, status, resposta.body);
  assert.deepStrictEqual(resposta.json(), corpo);
  assert.equal(resposta.headers['cache-control'], 'no-store');
}

// Pedido do cliente A com uma assinatura de contas no `estadoAssinatura`.
async function semearPedido({ estado, assinatura = 'ativa', conta = contaA, asaasId = `sub_stub_${Math.random().toString(36).slice(2, 10)}` }) {
  // `falhou_na_criacao` exige `falha_motivo` (CHECK do pedido): semeia em outro estado e ajusta.
  const falhou = estado === 'falhou_na_criacao';
  const semeado = await semearPedidoPainel(teste.pool, {
    clienteId: conta.clienteId, estado: falhou ? 'aguardando_pagamento' : estado, assinaturas: [{ tipo: 'contas', asaasId, estado: assinatura }],
  });
  if (falhou) await teste.pool.query("UPDATE pedido SET estado = 'falhou_na_criacao', falha_motivo = 'falha_ficticia' WHERE id = $1", [semeado.pedidoId]);
  return semeado;
}

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Espera o INSERT do POST ficar bloqueado no índice (a outra transação ainda não confirmou).
async function esperarInsertBloqueado() {
  for (let n = 0; n < 100; n++) {
    const { rows } = await teste.pool.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO solicitacao_exclusao%'`,
    );
    if (rows.length > 0) return true;
    await esperar(20);
  }
  return false;
}

before(async () => {
  ctx = criarSessoesTeste();
  await ctx.pronta();
  teste = await construirAppTeste({
    sobrescritasConfig: CONFIG,
    painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava },
  });
  // Antes do `ready`: guarda as opções (schemas) das duas rotas, para conferir que as respostas são fechadas.
  teste.rotas = {};
  teste.app.addHook('onRoute', (rota) => {
    if (rota.url === '/api/painel/exclusao') for (const metodo of [rota.method].flat()) if (metodo !== 'HEAD') teste.rotas[metodo] = rota;
  });
  const { rows: [{ hoje }] } = await teste.pool.query(
    "SELECT to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYYMMDD') AS hoje",
  );
  hojeCompacto = hoje;
  contaA = await semearContaPainel(teste.pool, { email: EMAIL_A, senha: SENHA });
  contaB = await semearContaPainel(teste.pool, { email: EMAIL_B, senha: SENHA });
  documentoA = (await teste.pool.query('SELECT documento FROM cliente WHERE id = $1', [contaA.clienteId])).rows[0].documento;
  cookieA = await entrar(teste.app, EMAIL_A);
});

after(async () => {
  for (const app of extras) await app.close();
  await teste?.fechar();
  await ctx?.fechar();
});

beforeEach(async () => {
  await ctx.limparLimites();
  await teste.pool.query('DELETE FROM assinatura');
  await teste.pool.query('DELETE FROM pedido_dominio');
  await teste.pool.query('DELETE FROM pedido');
  await teste.pool.query('DELETE FROM solicitacao_cancelamento');
  await teste.pool.query('DELETE FROM solicitacao_exclusao');
  await teste.pool.query('DELETE FROM evento');
  await teste.pool.query("UPDATE conta_titular SET estado = 'ativa', suspensa_em = NULL, motivo_suspensao = NULL");
  auditoriaAntes = (await teste.pool.query('SELECT COALESCE(max(id), 0) AS id FROM auditoria')).rows[0].id;
});

// ---------------------------------------------------------------------------
// CA1: pedido com confirmação registra protocolo
// ---------------------------------------------------------------------------

test('CIT-101 CA1: POST { confirmacao: true } → 201 exato; 1 solicitação, 1 evento e 1 auditoria na mesma transação', TAG, async () => {
  const desde = teste.captura.linhas().length;
  const resposta = await pedir(cookieA);
  assert.equal(resposta.statusCode, 201, resposta.body);
  assert.equal(resposta.headers['cache-control'], 'no-store');
  const corpo = resposta.json();
  assert.match(corpo.protocolo, REGEX_PROTOCOLO);
  assert.equal(corpo.protocolo.slice(4, 12), hojeCompacto);
  assert.match(corpo.solicitado_em, ISO_MS);
  assert.deepStrictEqual(corpo, { protocolo: corpo.protocolo, solicitado_em: corpo.solicitado_em });

  const [solicitacao, ...outras] = await solicitacoes();
  assert.equal(outras.length, 0);
  assert.deepStrictEqual({ ...solicitacao, id: undefined }, {
    id: undefined, conta_titular_id: contaA.contaId, cliente_id: contaA.clienteId, protocolo: corpo.protocolo,
    estado: 'aberta', decidido_em: null, decidido_por: null,
  });

  const [evento, ...maisEventos] = await eventos();
  assert.equal(maisEventos.length, 0);
  assert.equal(evento.agregado_tipo, 'conta_titular');
  assert.equal(evento.agregado_id, contaA.contaId);
  assert.equal(evento.chave_idempotencia, `exclusao_dados_solicitada-${corpo.protocolo}`);
  assert.deepStrictEqual(evento.payload, { contaId: contaA.contaId, solicitacaoId: solicitacao.id, protocolo: corpo.protocolo });

  const [linha, ...maisLinhas] = await auditorias();
  assert.equal(maisLinhas.length, 0);
  const { texto, ...semTexto } = linha;
  assert.deepStrictEqual(semTexto, {
    autor_tipo: 'cliente', autor_id: contaA.contaId, acao: 'exclusao_solicitada', alvo_tipo: 'conta',
    alvo_id: contaA.contaId, resultado: 'sucesso', detalhes: { protocolo: corpo.protocolo },
  });

  const tudo = [JSON.stringify(evento.payload), texto, resposta.body, teste.captura.linhas().slice(desde).map((l) => JSON.stringify(l)).join('\n')].join('\n');
  for (const proibido of [EMAIL_A, documentoA, 'Titular Ficticio', '11999990000']) assert.ok(!tudo.includes(proibido), proibido);
});

test('CIT-101 CA1: o cliente da solicitação é o de conta_titular da sessão, não o de outra conta', TAG, async () => {
  const resposta = await pedir(cookieA, { confirmacao: true });
  assert.equal(resposta.statusCode, 201, resposta.body);
  const { rows: [{ cliente_id: clienteDaConta }] } = await teste.pool.query('SELECT cliente_id FROM conta_titular WHERE id = $1', [contaA.contaId]);
  const [solicitacao] = await solicitacoes();
  assert.equal(solicitacao.cliente_id, clienteDaConta);
  assert.notEqual(solicitacao.cliente_id, contaB.clienteId);
});

test('CIT-101 CA1: corpo sem confirmacao, com false, texto, campo a mais ou conta alheia → 400, 0 linhas', TAG, async () => {
  const corpos = [
    {}, { confirmacao: false }, { confirmacao: 'true' }, { confirmacao: 1 }, { confirmacao: true, extra: 1 },
    { confirmacao: true, contaId: contaB.contaId },
  ];
  for (const corpo of corpos) {
    const resposta = await pedir(cookieA, corpo);
    assert.equal(resposta.statusCode, 400, JSON.stringify(corpo));
    assert.equal(resposta.headers['cache-control'], 'no-store');
  }
  await nadaGravado();
});

test('CIT-101 CA1: auditoria que lança → 503 exclusao_indisponivel, nada gravado; a auditoria recebe o cliente da transação', TAG, async () => {
  const registro = [];
  const { app } = appExtra({
    painel: {
      auditoriaTransacional: async (executor, dados) => {
        registro.push({ executor, dados });
        throw new Error('falha injetada na auditoria');
      },
    },
  });
  await erro(await pedir(cookieA, { confirmacao: true }, { app }), 503, { erro: 'exclusao_indisponivel' });
  assert.equal(registro.length, 1);
  assert.notEqual(registro[0].executor, teste.pool);
  assert.equal(registro[0].dados.acao, 'exclusao_solicitada');
  await nadaGravado();
});

test('CIT-101 CA1: gerador que repete um protocolo existente → 503 exclusao_indisponivel, nada gravado para a conta', TAG, async () => {
  const repetido = `EXC-${hojeCompacto}-AAAAAAAA`;
  await teste.pool.query(
    'INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo) VALUES ($1, $2, $3)',
    [contaB.contaId, contaB.clienteId, repetido],
  );
  const { app } = appExtra({ painel: { gerarSufixoProtocolo: () => 'AAAAAAAA' } });
  await erro(await pedir(cookieA, { confirmacao: true }, { app }), 503, { erro: 'exclusao_indisponivel' });
  assert.deepEqual((await solicitacoes()).map((s) => s.conta_titular_id), [contaB.contaId]);
  assert.equal((await eventos()).length, 0);
  assert.equal((await auditorias()).length, 0);
});

// ---------------------------------------------------------------------------
// CA3: serviço ativo ou pedido em aberto bloqueia
// ---------------------------------------------------------------------------

const BLOQUEIOS_SERVICO = [
  ['pedido pago com assinatura ativa', [{ estado: 'pago', assinatura: 'ativa' }]],
  ['pedido ativo com assinatura em cancelamento_solicitado', [{ estado: 'ativo', assinatura: 'cancelamento_solicitado' }]],
  ['pedido aguardando_registro_de_dominio com assinatura ativa', [{ estado: 'aguardando_registro_de_dominio', assinatura: 'ativa' }]],
  ['pedido falha_no_provisionamento com assinatura ativa', [{ estado: 'falha_no_provisionamento', assinatura: 'ativa' }]],
  ['pedido cancelado (assinatura cancelada) mais pedido pago ativo', [
    { estado: 'cancelado', assinatura: 'cancelada' }, { estado: 'pago', assinatura: 'ativa' },
  ]],
  ['pedido pago e pedido aguardando pagamento: o serviço ativo vence', [
    { estado: 'aguardando_pagamento', assinatura: 'ativa' }, { estado: 'pago', assinatura: 'ativa' },
  ]],
];

for (const [nome, pedidos] of BLOQUEIOS_SERVICO) {
  test(`CIT-101 CA3: ${nome} → GET servico_ativo e POST 409 servico_ativo, nada gravado`, TAG, async () => {
    for (const pedido of pedidos) await semearPedido(pedido);
    assert.deepStrictEqual((await ler(cookieA)).json(), { aberta: false, servico_ativo: true, pedido_em_aberto: false });
    await erro(await pedir(cookieA), 409, { erro: 'servico_ativo' });
    await nadaGravado();
  });
}

for (const estado of ['aguardando_pagamento', 'criando']) {
  test(`CIT-101 CA3: pedido ${estado} com assinatura ativa → GET pedido_em_aberto e POST 409 pedido_em_aberto, nada gravado`, TAG, async () => {
    await semearPedido({ estado });
    assert.deepStrictEqual((await ler(cookieA)).json(), { aberta: false, servico_ativo: false, pedido_em_aberto: true });
    await erro(await pedir(cookieA), 409, { erro: 'pedido_em_aberto' });
    await nadaGravado();
  });
}

const LIBERAM = [
  ['pedido expirado com assinatura ativa', { estado: 'expirado', assinatura: 'ativa' }],
  ['pedido cancelado com assinatura ativa', { estado: 'cancelado', assinatura: 'ativa' }],
  ['pedido falhou_na_criacao com assinatura ativa', { estado: 'falhou_na_criacao', assinatura: 'ativa' }],
  ['pedido ativo com assinatura só cancelada', { estado: 'ativo', assinatura: 'cancelada' }],
];

for (const [nome, pedido] of LIBERAM) {
  test(`CIT-101 CA3: ${nome} não bloqueia → GET sem bloqueio e POST 201`, TAG, async () => {
    await semearPedido(pedido);
    assert.deepStrictEqual((await ler(cookieA)).json(), { aberta: false, servico_ativo: false, pedido_em_aberto: false });
    assert.equal((await pedir(cookieA)).statusCode, 201);
    assert.equal((await solicitacoes()).length, 1);
  });
}

test('CIT-101 CA3: conta sem assinatura nenhuma → GET sem bloqueio e POST 201', TAG, async () => {
  assert.deepStrictEqual((await ler(cookieA)).json(), { aberta: false, servico_ativo: false, pedido_em_aberto: false });
  assert.equal((await pedir(cookieA)).statusCode, 201);
});

test('CIT-101 CA3: o serviço ativo de outro cliente não bloqueia a conta A', TAG, async () => {
  await semearPedido({ estado: 'ativo', assinatura: 'ativa', conta: contaB });
  assert.deepStrictEqual((await ler(cookieA)).json(), { aberta: false, servico_ativo: false, pedido_em_aberto: false });
  assert.equal((await pedir(cookieA)).statusCode, 201);
});

test('CIT-101 CA3: assinatura do cliente A presa a um pedido pago do cliente B não bloqueia A (JOIN exige o mesmo cliente)', TAG, async () => {
  // O banco pode recusar o cruzamento; se aceitar, a consulta não pode contá-lo como serviço ativo de A.
  await semearPedidoPainel(teste.pool, {
    clienteId: contaB.clienteId, estado: 'ativo', assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_cruzada', clienteId: contaA.clienteId }],
  }).catch(() => {});
  assert.deepStrictEqual((await ler(cookieA)).json(), { aberta: false, servico_ativo: false, pedido_em_aberto: false });
  assert.equal((await pedir(cookieA)).statusCode, 201);
});

// ---------------------------------------------------------------------------
// CA4: um pedido aberto por conta
// ---------------------------------------------------------------------------

test('CIT-101 CA4: sem pedido → GET sem aberta; depois do POST → GET aberta com protocolo, data e estado', TAG, async () => {
  const vazio = await ler(cookieA);
  assert.equal(vazio.statusCode, 200);
  assert.equal(vazio.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(vazio.json(), { aberta: false, servico_ativo: false, pedido_em_aberto: false });

  const criada = (await pedir(cookieA)).json();
  const lida = await ler(cookieA);
  assert.equal(lida.statusCode, 200);
  assert.equal(lida.headers['cache-control'], 'no-store');
  assert.match(lida.json().solicitado_em, ISO_MS);
  assert.deepStrictEqual(lida.json(), { aberta: true, protocolo: criada.protocolo, solicitado_em: criada.solicitado_em, estado: 'aberta' });
});

test('CIT-101 CA4: 2º POST → 409 exclusao_ja_solicitada com o corpo do GET; 1 solicitação, 1 evento, 1 auditoria', TAG, async () => {
  const criada = (await pedir(cookieA)).json();
  const aberta = (await ler(cookieA)).json();
  await erro(await pedir(cookieA), 409, { erro: 'exclusao_ja_solicitada', ...aberta });
  assert.equal(aberta.protocolo, criada.protocolo);
  assert.equal((await solicitacoes()).length, 1);
  assert.equal((await eventos()).length, 1);
  assert.equal((await auditorias()).length, 1);
});

test('CIT-101 CA4: dois POSTs simultâneos → um 201 e um 409 exclusao_ja_solicitada; 1 solicitação, 1 evento, 1 auditoria', TAG, async () => {
  const respostas = await Promise.all([pedir(cookieA), pedir(cookieA)]);
  assert.deepEqual(respostas.map((r) => r.statusCode).sort(), [201, 409]);
  const recusada = respostas.find((r) => r.statusCode === 409).json();
  assert.equal(recusada.erro, 'exclusao_ja_solicitada');
  assert.equal((await solicitacoes()).length, 1);
  assert.equal((await eventos()).length, 1);
  assert.equal((await auditorias()).length, 1);
});

test('CIT-101 CA4: corrida controlada (outra transação segura o COMMIT por ~200 ms) → 409 com o corpo da existente, 1 linha', TAG, async () => {
  const outra = await teste.pool.connect();
  let resposta;
  try {
    await outra.query('BEGIN');
    await outra.query(
      "INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo) VALUES ($1, $2, 'EXC-20261201-CCCCCCCC')",
      [contaA.contaId, contaA.clienteId],
    );
    const pendente = pedir(cookieA);
    assert.ok(await esperarInsertBloqueado(), 'o INSERT do POST esperou no índice');
    await esperar(200);
    await outra.query('COMMIT');
    resposta = await pendente;
  } finally {
    outra.release();
  }
  assert.equal(resposta.statusCode, 409, resposta.body);
  const corpo = resposta.json();
  assert.equal(corpo.erro, 'exclusao_ja_solicitada');
  assert.equal(corpo.protocolo, 'EXC-20261201-CCCCCCCC');
  assert.equal(corpo.aberta, true);
  assert.equal(corpo.estado, 'aberta');
  assert.equal(resposta.headers['cache-control'], 'no-store');
  assert.equal((await solicitacoes()).length, 1);
  assert.equal((await eventos()).length, 0);
  assert.equal((await auditorias()).length, 0);
});

test('CIT-101 CA4: outra transação segura o COMMIT por mais que o lock_timeout → 503 exclusao_indisponivel, sem gravar', TAG, async () => {
  const outra = await teste.pool.connect();
  let resposta;
  try {
    await outra.query('BEGIN');
    await outra.query(
      "INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo) VALUES ($1, $2, 'EXC-20261201-DDDDDDDD')",
      [contaA.contaId, contaA.clienteId],
    );
    resposta = await pedir(cookieA);
    await outra.query('ROLLBACK');
  } finally {
    outra.release();
  }
  await erro(resposta, 503, { erro: 'exclusao_indisponivel' });
  assert.equal((await solicitacoes()).length, 0);
  assert.equal((await eventos()).length, 0);
  assert.equal((await auditorias()).length, 0);
});

test('CIT-101 CA4: depois de recusada, o GET volta a "sem pedido" e um novo POST é aceito (201)', TAG, async () => {
  await teste.pool.query(
    `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, estado, decidido_em, decidido_por)
     VALUES ($1, $2, 'EXC-20261201-EEEEEEEE', 'recusada', now(), 'equipe_teste')`,
    [contaA.contaId, contaA.clienteId],
  );
  assert.deepStrictEqual((await ler(cookieA)).json(), { aberta: false, servico_ativo: false, pedido_em_aberto: false });
  const nova = await pedir(cookieA);
  assert.equal(nova.statusCode, 201, nova.body);
  assert.notEqual(nova.json().protocolo, 'EXC-20261201-EEEEEEEE');
  assert.deepEqual((await solicitacoes()).map((s) => s.estado).sort(), ['aberta', 'recusada']);
});

test('CIT-101 CA4: o pedido aberto da conta B não aparece nem bloqueia a conta A', TAG, async () => {
  await teste.pool.query(
    'INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo) VALUES ($1, $2, $3)',
    [contaB.contaId, contaB.clienteId, 'EXC-20261201-FFFFFFFF'],
  );
  assert.deepStrictEqual((await ler(cookieA)).json(), { aberta: false, servico_ativo: false, pedido_em_aberto: false });
  assert.equal((await pedir(cookieA)).statusCode, 201);
  assert.equal((await solicitacoes()).length, 2);
});

// ---------------------------------------------------------------------------
// CA6: conta suspensa não pede pelo painel
// ---------------------------------------------------------------------------

test('CIT-101 CA6: conta suspensa por inadimplência → GET e POST 403 conta_suspensa, 0 linhas', TAG, async () => {
  await teste.pool.query(
    "UPDATE conta_titular SET estado = 'suspensa', suspensa_em = now(), motivo_suspensao = 'inadimplencia' WHERE id = $1",
    [contaA.contaId],
  );
  await erro(await ler(cookieA), 403, { erro: 'conta_suspensa' });
  await erro(await pedir(cookieA), 403, { erro: 'conta_suspensa' });
  await nadaGravado();
});

// ---------------------------------------------------------------------------
// CA11: regressão e segurança
// ---------------------------------------------------------------------------

test('CIT-101 CA11: sem Origin ou com Origin estranho → 403 origem_recusada antes do corpo, nada gravado', TAG, async () => {
  for (const origem of [null, 'https://outra-origem.example', 'http://127.0.0.1:4200']) {
    await erro(await pedir(cookieA, { confirmacao: true }, { origem }), 403, { erro: 'origem_recusada' });
    await erro(await pedir(cookieA, { campo: 'qualquer' }, { origem }), 403, { erro: 'origem_recusada' });
  }
  await nadaGravado();
});

test('CIT-101 CA11: sem cookie → 401 no GET e no POST; flag do painel desligada → 404; ?x= no GET → 400', TAG, async () => {
  await erro(await ler(null), 401, { erro: 'sem_sessao' });
  await erro(await pedir(null), 401, { erro: 'sem_sessao' });
  const { app } = appExtra({ config: { painelHabilitado: false } });
  assert.equal((await ler(cookieA, { app })).statusCode, 404);
  assert.equal((await pedir(cookieA, { confirmacao: true }, { app })).statusCode, 404);
  assert.equal((await ler(cookieA, { url: '/api/painel/exclusao?x=1' })).statusCode, 400);
  await nadaGravado();
});

test('CIT-101 CA11: limite exato por conta (5 por janela); o 6º POST é 429 com Retry-After, sem consultar solicitacao_exclusao', TAG, async (t) => {
  assert.equal(LIMITES.exclusao.conta, 5);
  assert.equal((await pedir(cookieA)).statusCode, 201);
  for (let n = 2; n <= LIMITES.exclusao.conta; n++) {
    assert.equal((await pedir(cookieA)).statusCode, 409, `envio ${n}`);
  }
  let consultas = 0;
  const original = teste.pool.query;
  teste.pool.query = function (texto, ...resto) {
    if (typeof texto === 'string' && texto.includes('solicitacao_exclusao')) consultas += 1;
    return original.call(this, texto, ...resto);
  };
  t.after(() => { teste.pool.query = original; });
  const excedida = await pedir(cookieA);
  assert.equal(excedida.statusCode, 429);
  const corpo = excedida.json();
  assert.equal(corpo.erro, 'muitas_tentativas');
  assert.equal(excedida.headers['retry-after'], String(corpo.esperaSegundos));
  assert.equal(consultas, 0);
});

test('CIT-101 CA11: limitador que lança → 503 sessao_indisponivel, nada gravado', TAG, async () => {
  const { app } = appExtra({
    painel: {
      limitador: {
        ...ctx.limitador,
        async consumir() { throw Object.assign(new Error('falha injetada'), { code: 'FALHA_INJETADA' }); },
      },
    },
  });
  await erro(await pedir(cookieA, { confirmacao: true }, { app }), 503, { erro: 'sessao_indisponivel' });
  await nadaGravado();
});

test('CIT-101 CA11: as duas rotas declaram respostas fechadas (additionalProperties: false) para todos os status', TAG, async () => {
  const fechado = (schema) => {
    if (!schema) return false;
    const alternativas = schema.oneOf ?? schema.anyOf;
    if (alternativas) return alternativas.every(fechado);
    return schema.type === 'object' && schema.additionalProperties === false;
  };
  const esperados = { GET: [200, 401, 403, 503], POST: [201, 400, 401, 403, 409, 429, 503] };
  for (const [metodo, status] of Object.entries(esperados)) {
    const rota = teste.rotas[metodo];
    assert.ok(rota, `${metodo} /api/painel/exclusao registrada`);
    for (const codigo of status) {
      assert.ok(fechado(rota.schema?.response?.[codigo]), `${metodo} ${codigo} fechado`);
    }
  }
  const corpo = teste.rotas.POST.schema.body;
  assert.equal(corpo.additionalProperties, false);
  assert.ok(corpo.required.includes('confirmacao'));
  assert.deepStrictEqual(teste.rotas.GET.schema.querystring.additionalProperties, false);
});

test('CIT-101 CA11: o log da rota (sucesso, 409 e 503) não leva e-mail, nome nem documento', TAG, async () => {
  const desde = teste.captura.linhas().length;
  await pedir(cookieA);
  await pedir(cookieA);
  const { app, captura } = appExtra({ painel: { auditoriaTransacional: async () => { throw new Error(`${EMAIL_A} Titular Ficticio`); } } });
  await teste.pool.query('DELETE FROM solicitacao_exclusao');
  await pedir(cookieA, { confirmacao: true }, { app });
  const log = [...teste.captura.linhas().slice(desde), ...captura.linhas()].map((l) => JSON.stringify(l)).join('\n');
  for (const proibido of [EMAIL_A, documentoA, 'Titular Ficticio', '11999990000']) assert.ok(!log.includes(proibido), proibido);
});

// ---------------------------------------------------------------------------
// CIT-382 CA6: pedido aprovado no GET e no 409
// ---------------------------------------------------------------------------

test('CIT-382 CA6: aprovada → GET com estado aprovada e prazo = decisão ou efetivação do cancelamento (a mais recente) + 30 dias; POST 409 com o mesmo corpo', { tag: '@CIT-382' }, async () => {
  await teste.pool.query(
    `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, solicitado_em, estado, decidido_em, decidido_por)
     VALUES ($1, $2, 'EXC-20261201-EEEEEEEE', '2026-12-01T12:00:00Z', 'aprovada', '2026-12-05T12:00:00Z', 'operador')`,
    [contaA.contaId, contaA.clienteId],
  );
  const corpo = {
    aberta: true, protocolo: 'EXC-20261201-EEEEEEEE', solicitado_em: '2026-12-01T12:00:00.000Z', estado: 'aprovada',
    prazo: '2027-01-04T12:00:00.000Z',
  };
  const leitura = await ler(cookieA);
  assert.equal(leitura.statusCode, 200, leitura.body);
  assert.deepStrictEqual(leitura.json(), corpo);
  await erro(await pedir(cookieA), 409, { erro: 'exclusao_ja_solicitada', ...corpo });

  await teste.pool.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em, estado, efetivada_em)
     VALUES ($1, $2, 'CAN-20261201-EEEEEEEE', 'preco', '2026-12-10', 'efetivada', '2026-12-11T12:00:00Z')`,
    [contaA.contaId, contaA.clienteId],
  );
  assert.equal((await ler(cookieA)).json().prazo, '2027-01-10T12:00:00.000Z');
});
