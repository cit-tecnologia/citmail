// CIT-88: GET e POST /api/painel/cancelamento (CA1-CA3, CA5 e CA6 da API). Login real para o
// cookie; pedidos e assinaturas semeados direto (superusuário); cobranças e assinaturas no stub
// do Asaas. Datas relativas ao hoje do banco (America/Sao_Paulo). Dados fictícios. Apps extras
// (prazo curto, sem adaptador, flag desligada, limitador, auditoria ou gerador trocados) usam o
// mesmo pool e as mesmas sessões do app principal.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { construirApp } from '../src/app.js';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { registrarAuditoria } from '../src/auditoria/servico.js';
import { LIMITES } from '../src/limite/limitador.js';
import {
  construirAppTeste, criarCapturaDeLog, criarConfigTeste, criarSessoesTeste, semearContaPainel, semearPedidoPainel,
} from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';

const ORIGEM_PAINEL = 'http://localhost:4200';
const CONFIG = { corsOrigens: [ORIGEM_PAINEL], painelOrigens: [ORIGEM_PAINEL] };
const SENHA = 'Senha-de-teste-123';
const EMAIL_A = 'titular@exemplo.com.br';
const EMAIL_B = 'empresa@exemplo.com.br';
const NOME_COOKIE = '__Host-citmail_sessao';
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /;
const TAG = { tag: '@CIT-88' };
const TAG289 = { tag: '@CIT-289' };
const COBRANCAS = 'GET /subscriptions/{id}/payments';
const ASSINATURA = 'GET /subscriptions/{id}';
const COMENTARIO = 'Comentario-ficticio-do-titular';
const T_CURTO = 200;

let ctx;
let stub;
let teste;
let contaA;
let contaB;
let cookieA;
let cookieB;
let hojeCompacto;
let auditoriaAntes;
const dias = new Map();
const extras = [];

// `AAAA-MM-DD` de hoje (do banco) + n dias.
const dia = (n) => dias.get(n);

async function entrar(app, email) {
  const resposta = await app.inject({
    method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM_PAINEL }, payload: { email, senha: SENHA },
  });
  assert.equal(resposta.statusCode, 204);
  return COOKIE.exec(resposta.headers['set-cookie'])[1];
}

function ler(cookie, { app = teste.app, url = '/api/painel/cancelamento' } = {}) {
  return app.inject({ method: 'GET', url, ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}) });
}

function solicitar(cookie, corpo, { app = teste.app, origem = ORIGEM_PAINEL } = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/painel/cancelamento',
    headers: origem === null ? {} : { origin: origem },
    payload: corpo,
    ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}),
  });
}

function adaptador() {
  return criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 2000 });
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

// Pedido `ativo` de A com contas (cobrança PENDING em hoje + 10) e domínios (sem cobrança em
// aberto, `nextDueDate` em hoje + 350).
async function semearServicoA({ dominios = true } = {}) {
  await semearPedidoPainel(teste.pool, {
    clienteId: contaA.clienteId,
    assinaturas: [
      { tipo: 'contas', asaasId: 'sub_stub_contas' },
      ...(dominios ? [{ tipo: 'dominios', asaasId: 'sub_stub_dominios' }] : []),
    ],
  });
  stub.semearCobranca({ assinaturaId: 'sub_stub_contas', status: 'PENDING', value: 32, dateCreated: dia(0), dueDate: dia(10) });
  if (dominios) {
    stub.semearAssinatura({ id: 'sub_stub_dominios', externalReference: 'pedido:a', nextDueDate: dia(350) });
    stub.semearCobranca({ assinaturaId: 'sub_stub_dominios', status: 'RECEIVED', value: 79, dateCreated: dia(-15), dueDate: dia(-15) });
  }
}

const chaveTrava = (escopo = 'cancelamento', clienteId = contaA.clienteId) => `${ctx.prefixo}:trava:${escopo}:${clienteId}`;

async function semTrava() {
  assert.equal(await ctx.redis.exists(chaveTrava()), 0, 'a trava foi liberada');
}

async function solicitacoes() {
  return (await teste.pool.query(
    `SELECT id, conta_titular_id, cliente_id, protocolo, motivo, comentario, estado, to_char(encerra_em, 'YYYY-MM-DD') AS encerra_em
       FROM solicitacao_cancelamento ORDER BY solicitado_em`,
  )).rows;
}

async function assinaturas(clienteId = contaA.clienteId) {
  return (await teste.pool.query(
    `SELECT id, tipo, estado, solicitacao_cancelamento_id, to_char(encerra_em, 'YYYY-MM-DD') AS encerra_em
       FROM assinatura WHERE cliente_id = $1 ORDER BY tipo`,
    [clienteId],
  )).rows;
}

async function eventos() {
  return (await teste.pool.query("SELECT * FROM evento WHERE nome = 'cancelamento_solicitado' ORDER BY ocorrido_em")).rows;
}

async function auditorias() {
  return (await teste.pool.query(
    `SELECT autor_tipo, autor_id, acao, alvo_tipo, alvo_id, resultado, detalhes, detalhes::text AS texto
       FROM auditoria WHERE acao = 'cancelamento_solicitado' AND id > $1 ORDER BY id`,
    [auditoriaAntes],
  )).rows;
}

// Nada gravado: nenhuma solicitação, evento nem auditoria; assinaturas de A em `ativa`.
async function nadaGravado() {
  assert.equal((await solicitacoes()).length, 0, 'solicitações');
  assert.equal((await eventos()).length, 0, 'eventos');
  assert.equal((await auditorias()).length, 0, 'auditorias');
  for (const assinatura of await assinaturas()) assert.equal(assinatura.estado, 'ativa', assinatura.tipo);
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
  const { rows } = await teste.pool.query(
    `SELECT n, to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date + n, 'YYYY-MM-DD') AS data
       FROM unnest(ARRAY[-20, -15, 0, 9, 10, 29, 30, 39, 40, 349, 350]) AS n`,
  );
  for (const { n, data } of rows) dias.set(n, data);
  hojeCompacto = dia(0).replaceAll('-', '');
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
  await teste.pool.query('DELETE FROM assinatura');
  await teste.pool.query('DELETE FROM pedido_dominio');
  await teste.pool.query('DELETE FROM pedido');
  await teste.pool.query('DELETE FROM solicitacao_cancelamento');
  await teste.pool.query('DELETE FROM evento');
  auditoriaAntes = (await teste.pool.query('SELECT COALESCE(max(id), 0) AS id FROM auditoria')).rows[0].id;
});

// ---------------------------------------------------------------------------
// CA1: protocolo, data e evento
// ---------------------------------------------------------------------------

test('CIT-88 CA1/CA3/CA5: POST preco → 201 exato; solicitação, assinaturas, evento, auditoria; GET, resumo e faturas depois', TAG, async () => {
  await semearServicoA();
  const desde = teste.captura.linhas().length;
  const resposta = await solicitar(cookieA, { motivo: 'preco' });
  assert.equal(resposta.statusCode, 201, resposta.body);
  assert.equal(resposta.headers['cache-control'], 'no-store');
  const corpo = resposta.json();
  assert.match(corpo.protocolo, /^CAN-\d{8}-[0-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(corpo.protocolo.slice(4, 12), hojeCompacto);
  assert.deepStrictEqual(corpo, { protocolo: corpo.protocolo, encerra_em: dia(9), dominios_encerra_em: dia(349) });
  assert.deepEqual(stub.rotulos().filter((r) => r === ASSINATURA), [ASSINATURA], 'só os domínios vão à 2ª rodada');
  assert.equal(stub.chamadasDe(ASSINATURA)[0].caminho, '/subscriptions/sub_stub_dominios');
  await semTrava();

  const [solicitacao, ...outras] = await solicitacoes();
  assert.equal(outras.length, 0);
  assert.deepStrictEqual({ ...solicitacao, id: undefined }, {
    id: undefined, conta_titular_id: contaA.contaId, cliente_id: contaA.clienteId, protocolo: corpo.protocolo,
    motivo: 'preco', comentario: null, estado: 'aberta', encerra_em: dia(9),
  });
  const [contas, dominios] = await assinaturas();
  assert.deepStrictEqual({ ...contas, id: undefined }, {
    id: undefined, tipo: 'contas', estado: 'cancelamento_solicitado', solicitacao_cancelamento_id: solicitacao.id, encerra_em: dia(9),
  });
  assert.deepStrictEqual({ ...dominios, id: undefined }, {
    id: undefined, tipo: 'dominios', estado: 'cancelamento_solicitado', solicitacao_cancelamento_id: solicitacao.id, encerra_em: dia(349),
  });

  const [evento, ...maisEventos] = await eventos();
  assert.equal(maisEventos.length, 0);
  assert.equal(evento.agregado_tipo, 'conta_titular');
  assert.equal(evento.agregado_id, contaA.contaId);
  assert.equal(evento.chave_idempotencia, `cancelamento_solicitado-${corpo.protocolo}`);
  assert.deepStrictEqual(evento.payload, {
    contaId: contaA.contaId,
    solicitacaoId: solicitacao.id,
    assinaturaIds: [contas.id, dominios.id].sort(),
    protocolo: corpo.protocolo,
    encerraEm: dia(9),
    dominiosEncerraEm: dia(349),
  });

  const [linha, ...maisLinhas] = await auditorias();
  assert.equal(maisLinhas.length, 0);
  const { texto, ...semTexto } = linha;
  assert.deepStrictEqual(semTexto, {
    autor_tipo: 'cliente', autor_id: contaA.contaId, acao: 'cancelamento_solicitado', alvo_tipo: 'conta',
    alvo_id: contaA.contaId, resultado: 'sucesso', detalhes: { protocolo: corpo.protocolo, motivo: 'preco' },
  });
  assert.ok(!texto.includes(EMAIL_A));

  const log = teste.captura.linhas().slice(desde).map((l) => JSON.stringify(l)).join('\n');
  for (const proibido of [EMAIL_A, 'sub_stub_']) assert.ok(!log.includes(proibido), proibido);

  // CA2: o GET mostra a aberta.
  const lida = await ler(cookieA);
  assert.equal(lida.statusCode, 200);
  assert.equal(lida.headers['cache-control'], 'no-store');
  const aberta = lida.json();
  assert.match(aberta.solicitado_em, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepStrictEqual(aberta, {
    aberta: true, protocolo: corpo.protocolo, solicitado_em: aberta.solicitado_em, encerra_em: dia(9),
    dominios_encerra_em: dia(349), motivo: 'preco',
  });

  // CA5: o resumo continua `ativa`, com a próxima fatura; as faturas das duas assinaturas.
  const resumo = (await teste.app.inject({ method: 'GET', url: '/api/painel/resumo', cookies: { [NOME_COOKIE]: cookieA } })).json();
  assert.equal(resumo.estado, 'ativa');
  assert.deepStrictEqual(resumo.fatura, { disponivel: true, valor_centavos: 3200, vencimento: dia(10), status: 'pendente' });
  const faturas = (await teste.app.inject({ method: 'GET', url: '/api/painel/faturas', cookies: { [NOME_COOKIE]: cookieA } })).json();
  assert.deepEqual(faturas.faturas.map((f) => [f.descricao, f.vencimento]).sort(), [
    ['Contas de e-mail, mensal', dia(10)], ['Domínios, anual', dia(-15)],
  ].sort());

  // CA2: o 2º POST → 409 com o corpo do GET, sem Asaas.
  stub.limpar();
  const segundo = await solicitar(cookieA, { motivo: 'outro', comentario: COMENTARIO });
  await erro(segundo, 409, { erro: 'cancelamento_ja_solicitado', ...aberta });
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await solicitacoes()).length, 1);
});

test('CIT-88 CA1: cobrança OVERDUE antiga → encerra hoje; sem domínios → sem dominios_encerra_em na resposta e no payload', TAG, async () => {
  await semearPedidoPainel(teste.pool, { clienteId: contaA.clienteId, assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_contas' }] });
  stub.semearCobranca({ assinaturaId: 'sub_stub_contas', status: 'OVERDUE', value: 32, dueDate: dia(-20) });
  stub.semearCobranca({ assinaturaId: 'sub_stub_contas', status: 'PENDING', value: 32, dueDate: dia(10) });
  const resposta = await solicitar(cookieA, { motivo: 'insatisfacao' });
  assert.equal(resposta.statusCode, 201, resposta.body);
  const corpo = resposta.json();
  assert.deepStrictEqual(corpo, { protocolo: corpo.protocolo, encerra_em: dia(0) });
  assert.equal(stub.chamadasDe(ASSINATURA).length, 0);
  const [evento] = await eventos();
  assert.ok(!Object.hasOwn(evento.payload, 'dominiosEncerraEm'));
  assert.equal(evento.payload.encerraEm, dia(0));
  const lida = (await ler(cookieA)).json();
  assert.ok(!Object.hasOwn(lida, 'dominios_encerra_em'));
});

test('CIT-88 CA1: só nextDueDate (hoje + 30) → hoje + 29', TAG, async () => {
  await semearPedidoPainel(teste.pool, { clienteId: contaA.clienteId, assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_contas' }] });
  stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:a', nextDueDate: dia(30) });
  const resposta = await solicitar(cookieA, { motivo: 'outro_provedor' });
  assert.equal(resposta.statusCode, 201, resposta.body);
  assert.equal(resposta.json().encerra_em, dia(29));
});

test('CIT-88 CA1: duas assinaturas de contas (hoje + 10 e hoje + 40) → a maior, hoje + 39', TAG, async () => {
  await semearPedidoPainel(teste.pool, { clienteId: contaA.clienteId, assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_c1' }] });
  await semearPedidoPainel(teste.pool, { clienteId: contaA.clienteId, assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_c2' }] });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c1', status: 'PENDING', value: 32, dueDate: dia(10) });
  stub.semearCobranca({ assinaturaId: 'sub_stub_c2', status: 'PENDING', value: 32, dueDate: dia(40) });
  const resposta = await solicitar(cookieA, { motivo: 'encerrou_atividade' });
  assert.equal(resposta.statusCode, 201, resposta.body);
  assert.equal(resposta.json().encerra_em, dia(39));
  assert.deepEqual((await assinaturas()).map((a) => a.encerra_em).sort(), [dia(9), dia(39)]);
});

test('CIT-88 CA1: outro sem comentário ou só com espaços → 400 campos [comentario]; com comentário → 201, gravado aparado e fora de log, evento e auditoria', TAG, async () => {
  await semearServicoA();
  for (const corpo of [{ motivo: 'outro' }, { motivo: 'outro', comentario: '   ' }, { motivo: 'outro', comentario: '' }]) {
    await erro(await solicitar(cookieA, corpo), 400, { erro: 'dados_invalidos', campos: ['comentario'] });
  }
  assert.equal(stub.chamadas.length, 0);
  await nadaGravado();

  const desde = teste.captura.linhas().length;
  const resposta = await solicitar(cookieA, { motivo: 'outro', comentario: `  ${COMENTARIO}\nlinha 2  ` });
  assert.equal(resposta.statusCode, 201, resposta.body);
  const [solicitacao] = await solicitacoes();
  assert.equal(solicitacao.comentario, `${COMENTARIO}\nlinha 2`);
  const [evento] = await eventos();
  const [linha] = await auditorias();
  assert.deepStrictEqual(linha.detalhes, { protocolo: solicitacao.protocolo, motivo: 'outro' });
  const texto = [
    JSON.stringify(evento.payload), linha.texto, resposta.body, (await ler(cookieA)).body,
    teste.captura.linhas().slice(desde).map((l) => JSON.stringify(l)).join('\n'),
  ].join('\n');
  for (const proibido of [COMENTARIO, EMAIL_A, 'sub_stub_']) assert.ok(!texto.includes(proibido), proibido);
});

test('CIT-88 CA1: motivo fora do enum, comentário com 501 caracteres, com caractere de controle ou campo a mais → 400 do schema', TAG, async () => {
  await semearServicoA();
  for (const corpo of [
    { motivo: 'barato' },
    {},
    { motivo: 'preco', comentario: 'a'.repeat(501) },
    { motivo: 'preco', comentario: 'sino\u0007' },
    { motivo: 'preco', comentario: 'texto\r\nquebra' },
    { motivo: 'preco', conta: contaB.contaId },
    { motivo: 'preco', comentario: 5 },
  ]) {
    const resposta = await solicitar(cookieA, corpo);
    assert.equal(resposta.statusCode, 400, JSON.stringify(corpo));
    assert.equal(resposta.json().erro, 'validacao');
  }
  assert.equal(stub.chamadas.length, 0);
  await nadaGravado();
  assert.equal((await solicitar(cookieA, { motivo: 'preco', comentario: 'a'.repeat(500) })).statusCode, 201);
});

test('CIT-88 CA1: gerador que repete um protocolo existente → 503 cancelamento_indisponivel, nada gravado', TAG, async () => {
  await semearServicoA();
  const repetido = `CAN-${hojeCompacto}-AAAAAAAA`;
  await teste.pool.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
     VALUES ($1, $2, $3, 'preco', current_date)`,
    [contaB.contaId, contaB.clienteId, repetido],
  );
  const { app } = appExtra({ painel: { gerarSufixoProtocolo: () => 'AAAAAAAA' } });
  await erro(await solicitar(cookieA, { motivo: 'preco' }, { app }), 503, { erro: 'cancelamento_indisponivel' });
  assert.deepEqual((await solicitacoes()).map((s) => s.conta_titular_id), [contaB.contaId]);
  assert.equal((await eventos()).length, 0);
  assert.equal((await auditorias()).length, 0);
  for (const assinatura of await assinaturas()) assert.equal(assinatura.estado, 'ativa');
  await semTrava();
});

test('CIT-88 CA1: banco recusa assinatura em cancelamento_solicitado sem solicitação ou com solicitação de outro cliente', TAG, async () => {
  await semearServicoA({ dominios: false });
  const [contas] = await assinaturas();
  const codigo = async (promessa) => promessa.then(() => null, (e) => e.code);
  assert.equal(await codigo(teste.pool.query(
    "UPDATE assinatura SET estado = 'cancelamento_solicitado' WHERE id = $1", [contas.id],
  )), '23514');
  const { rows: [deB] } = await teste.pool.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
     VALUES ($1, $2, 'CAN-20261201-BBBBBBBB', 'preco', current_date) RETURNING id`,
    [contaB.contaId, contaB.clienteId],
  );
  assert.equal(await codigo(teste.pool.query(
    "UPDATE assinatura SET estado = 'cancelamento_solicitado', solicitacao_cancelamento_id = $2, encerra_em = current_date WHERE id = $1",
    [contas.id, deB.id],
  )), '23503');
  assert.equal(await codigo(teste.pool.query(
    'UPDATE assinatura SET solicitacao_cancelamento_id = $2, encerra_em = current_date WHERE id = $1', [contas.id, deB.id],
  )), '23514', 'ativa não aponta para solicitação');
});

// ---------------------------------------------------------------------------
// CIT-289 CA1: o registro não depende do Asaas (substitui os 503 `asaas_indisponivel` da CIT-88)
// ---------------------------------------------------------------------------

const PROTOCOLO_289 = /^CAN-\d{8}-[0-9A-HJKMNP-TV-Z]{8}$/;

// 201 `{ protocolo, data_pendente: true }`; solicitação e assinaturas sem data; 1 auditoria; 1 evento com
// `dataPendente: true` e sem `encerraEm`; trava liberada; nenhum 503.
async function registradoSemData(resposta, { assinaturasEsperadas = 2 } = {}) {
  assert.equal(resposta.statusCode, 201, resposta.body);
  assert.equal(resposta.headers['cache-control'], 'no-store');
  const corpo = resposta.json();
  assert.match(corpo.protocolo, PROTOCOLO_289);
  assert.deepStrictEqual(corpo, { protocolo: corpo.protocolo, data_pendente: true });
  assert.ok(!Object.hasOwn(corpo, 'encerra_em'));
  const [solicitacao, ...outras] = await solicitacoes();
  assert.equal(outras.length, 0);
  assert.equal(solicitacao.encerra_em, null);
  assert.equal(solicitacao.estado, 'aberta');
  assert.equal(solicitacao.protocolo, corpo.protocolo);
  const todas = await assinaturas();
  assert.equal(todas.length, assinaturasEsperadas);
  for (const assinatura of todas) {
    assert.equal(assinatura.estado, 'cancelamento_solicitado', assinatura.tipo);
    assert.equal(assinatura.solicitacao_cancelamento_id, solicitacao.id, assinatura.tipo);
    assert.equal(assinatura.encerra_em, null, assinatura.tipo);
  }
  assert.equal((await auditorias()).length, 1);
  const [evento, ...maisEventos] = await eventos();
  assert.equal(maisEventos.length, 0);
  assert.equal(evento.payload.dataPendente, true);
  assert.ok(!Object.hasOwn(evento.payload, 'encerraEm'));
  assert.ok(!Object.hasOwn(evento.payload, 'dominiosEncerraEm'));
  assert.equal(evento.payload.protocolo, corpo.protocolo);
  await semTrava();
  return { corpo, solicitacao };
}

test('CIT-289 CA1: app sem adaptador do Asaas → 201 data_pendente, registrado sem data, sem chamada ao Asaas', TAG289, async () => {
  await semearServicoA();
  const { app } = appExtra({ asaas: null });
  await registradoSemData(await solicitar(cookieA, { motivo: 'preco' }, { app }));
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-289 CA1: sem adaptador e trava de cancelamento ocupada → 409 cancelamento_em_andamento, nada gravado', TAG289, async () => {
  await semearServicoA();
  await ctx.redis.set(chaveTrava(), 'token-alheio', 'PX', 30000);
  const { app } = appExtra({ asaas: null });
  await erro(await solicitar(cookieA, { motivo: 'preco' }, { app }), 409, { erro: 'cancelamento_em_andamento' });
  await nadaGravado();
  assert.equal(await ctx.redis.get(chaveTrava()), 'token-alheio');
});

for (const [rotulo, preparar] of [
  ['500 em proximaCobranca', () => stub.definir(COBRANCAS, { status: 500 })],
  ['404 em GET /subscriptions/{id}', () => stub.definir(ASSINATURA, { status: 404 })],
  ['deleted: true em GET /subscriptions/{id}', () => stub.definir(ASSINATURA, {
    status: 200, corpo: { id: 'sub_stub_dominios', status: 'ACTIVE', nextDueDate: '2027-01-10', deleted: true },
  })],
  ['status INACTIVE em GET /subscriptions/{id}', () => stub.definir(ASSINATURA, {
    status: 200, corpo: { id: 'sub_stub_dominios', status: 'INACTIVE', nextDueDate: '2027-01-10' },
  })],
]) {
  test(`CIT-289 CA1: ${rotulo} → 201 data_pendente, registrado sem data, trava liberada, log sem corpo do Asaas`, TAG289, async () => {
    await semearServicoA();
    preparar();
    const desde = teste.captura.linhas().length;
    await registradoSemData(await solicitar(cookieA, { motivo: 'preco' }));
    const log = teste.captura.linhas().slice(desde).map((l) => JSON.stringify(l)).join('\n');
    assert.ok(!log.includes('CORPO-DO-STUB'));
    assert.ok(!log.includes('"codigo":"asaas_indisponivel"'), 'sem o 503 antigo');
  });
}

test('CIT-289 CA1: Asaas que passa do prazo da 1ª rodada → 201 data_pendente, registrado sem data', TAG289, async () => {
  await semearServicoA();
  stub.definir(COBRANCAS, { atrasoMs: T_CURTO * 2 });
  const { app } = appExtra({ painel: { cancelamentoTimeoutMs: T_CURTO } });
  await registradoSemData(await solicitar(cookieA, { motivo: 'preco' }, { app }));
  await esperar(T_CURTO * 2);
});

test('CIT-289 CA1: Asaas que passa do prazo da 2ª rodada → 201 data_pendente, registrado sem data', TAG289, async () => {
  await semearServicoA();
  stub.definir(ASSINATURA, { atrasoMs: T_CURTO * 3 });
  const { app } = appExtra({ painel: { cancelamentoTimeoutMs: T_CURTO } });
  await registradoSemData(await solicitar(cookieA, { motivo: 'preco' }, { app }));
  await esperar(T_CURTO * 3);
});

test('CIT-289 CA1: adaptador que ignora o abort e volta depois do prazo → 201 data_pendente, sem a 2ª rodada', TAG289, async () => {
  await semearServicoA();
  let segunda = 0;
  const asaas = {
    async proximaCobranca() {
      await esperar(T_CURTO + 50);
      return [];
    },
    async consultarAssinatura() {
      segunda += 1;
      return { proximoVencimento: dia(30) };
    },
  };
  const { app } = appExtra({ asaas, painel: { cancelamentoTimeoutMs: T_CURTO } });
  await registradoSemData(await solicitar(cookieA, { motivo: 'preco' }, { app }));
  assert.equal(segunda, 0);
});

test('CIT-289 CA1: 9 assinaturas elegíveis (acima do teto de 8) → 201 data_pendente, as 9 em cancelamento_solicitado sem data', TAG289, async () => {
  for (let n = 0; n < 5; n++) {
    await semearPedidoPainel(teste.pool, {
      clienteId: contaA.clienteId,
      assinaturas: [
        { tipo: 'contas', asaasId: `sub_stub_c${n}` },
        ...(n < 4 ? [{ tipo: 'dominios', asaasId: `sub_stub_d${n}` }] : []),
      ],
    });
  }
  assert.equal((await assinaturas()).length, 9);
  await registradoSemData(await solicitar(cookieA, { motivo: 'preco' }), { assinaturasEsperadas: 9 });
});

test('CIT-289 CA1: nenhum POST devolve 503 asaas_indisponivel, com ou sem adaptador', TAG289, async () => {
  await semearServicoA();
  stub.definir(COBRANCAS, { status: 500 });
  const resposta = await solicitar(cookieA, { motivo: 'preco' });
  assert.notEqual(resposta.statusCode, 503, resposta.body);
  assert.ok(!resposta.body.includes('asaas_indisponivel'));
});

// ---------------------------------------------------------------------------
// CIT-289 CA4 (API): GET da solicitação aberta sem data
// ---------------------------------------------------------------------------

test('CIT-289 CA4: GET de aberta sem data → 200 com data_pendente: true e sem a chave encerra_em nem dominios_encerra_em; o 409 leva o mesmo corpo', TAG289, async () => {
  await semearServicoA();
  const { app } = appExtra({ asaas: null });
  const { corpo } = await registradoSemData(await solicitar(cookieA, { motivo: 'preco' }, { app }));

  const lida = await ler(cookieA);
  assert.equal(lida.statusCode, 200, lida.body);
  assert.equal(lida.headers['cache-control'], 'no-store');
  const aberta = lida.json();
  assert.ok(!Object.hasOwn(aberta, 'encerra_em'), 'sem encerra_em (nem null)');
  assert.ok(!Object.hasOwn(aberta, 'dominios_encerra_em'), 'sem dominios_encerra_em (nem null)');
  assert.deepStrictEqual(aberta, {
    aberta: true, protocolo: corpo.protocolo, solicitado_em: aberta.solicitado_em, motivo: 'preco', data_pendente: true,
  });
  assert.match(aberta.solicitado_em, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  const segundo = await solicitar(cookieA, { motivo: 'outro', comentario: COMENTARIO }, { app });
  await erro(segundo, 409, { erro: 'cancelamento_ja_solicitado', ...aberta });
  assert.equal((await solicitacoes()).length, 1);
  assert.ok(!segundo.body.includes(COMENTARIO));
});

test('CIT-289 CA4: depois de gravar a data, o GET volta a trazer encerra_em e não traz data_pendente', TAG289, async () => {
  await semearServicoA({ dominios: false });
  const { app } = appExtra({ asaas: null });
  await registradoSemData(await solicitar(cookieA, { motivo: 'preco' }, { app }), { assinaturasEsperadas: 1 });
  await teste.pool.query("UPDATE solicitacao_cancelamento SET encerra_em = (now() AT TIME ZONE 'America/Sao_Paulo')::date + 9");
  await teste.pool.query("UPDATE assinatura SET encerra_em = (now() AT TIME ZONE 'America/Sao_Paulo')::date + 9 WHERE estado = 'cancelamento_solicitado'");
  const aberta = (await ler(cookieA)).json();
  assert.equal(aberta.aberta, true);
  assert.equal(aberta.encerra_em, dia(9));
  assert.ok(!Object.hasOwn(aberta, 'data_pendente'));
});

test('CIT-289 CA6: com o Asaas ok e até 8 assinaturas o 201 segue com encerra_em e sem data_pendente', TAG289, async () => {
  await semearServicoA();
  const resposta = await solicitar(cookieA, { motivo: 'preco' });
  assert.equal(resposta.statusCode, 201, resposta.body);
  const corpo = resposta.json();
  assert.deepStrictEqual(corpo, { protocolo: corpo.protocolo, encerra_em: dia(9), dominios_encerra_em: dia(349) });
  assert.ok(!Object.hasOwn(corpo, 'data_pendente'));
  const [evento] = await eventos();
  assert.ok(!Object.hasOwn(evento.payload, 'dataPendente'));
  assert.equal(evento.payload.encerraEm, dia(9));
});

// ---------------------------------------------------------------------------
// CA2: solicitação aberta
// ---------------------------------------------------------------------------

test('CIT-88 CA2: sem solicitação → GET { aberta: false }', TAG, async () => {
  const resposta = await ler(cookieA);
  assert.equal(resposta.statusCode, 200);
  assert.equal(resposta.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(resposta.json(), { aberta: false });
});

test('CIT-88 CA2: dois POSTs simultâneos → um 201 e um 409; 1 solicitação, 1 evento, 1 auditoria', TAG, async () => {
  await semearServicoA();
  stub.definir(COBRANCAS, { atrasoMs: 150 });
  const respostas = await Promise.all([solicitar(cookieA, { motivo: 'preco' }), solicitar(cookieA, { motivo: 'preco' })]);
  const status = respostas.map((r) => r.statusCode).sort();
  assert.deepEqual(status, [201, 409]);
  const recusada = respostas.find((r) => r.statusCode === 409).json();
  assert.ok(['cancelamento_em_andamento', 'cancelamento_ja_solicitado'].includes(recusada.erro), recusada.erro);
  assert.equal((await solicitacoes()).length, 1);
  assert.equal((await eventos()).length, 1);
  assert.equal((await auditorias()).length, 1);
  await semTrava();
});

test('CIT-88 CA2: trava de cancelamento pré-gravada → 409 cancelamento_em_andamento, sem Asaas', TAG, async () => {
  await semearServicoA();
  await ctx.redis.set(chaveTrava(), 'token-alheio', 'PX', 30000);
  await erro(await solicitar(cookieA, { motivo: 'preco' }), 409, { erro: 'cancelamento_em_andamento' });
  assert.equal(stub.chamadas.length, 0);
  await nadaGravado();
  assert.equal(await ctx.redis.get(chaveTrava()), 'token-alheio');
});

test('CIT-88 CA2: escopos separados: a trava dados não bloqueia o cancelamento, nem a de cancelamento bloqueia POST /dados', TAG, async () => {
  await semearServicoA();
  await ctx.redis.set(chaveTrava('dados'), 'token-dados', 'PX', 30000);
  assert.equal((await solicitar(cookieA, { motivo: 'preco' })).statusCode, 201);
  assert.equal(await ctx.redis.get(chaveTrava('dados')), 'token-dados');

  await ctx.redis.del(chaveTrava('dados'));
  await ctx.redis.set(chaveTrava('cancelamento', contaB.clienteId), 'token-cancelamento', 'PX', 30000);
  await teste.pool.query(
    "UPDATE cliente SET asaas_cliente_id = 'cus_stub_b', asaas_contato_confere = true WHERE id = $1", [contaB.clienteId],
  );
  const { rows: [b] } = await teste.pool.query('SELECT documento, nome FROM cliente WHERE id = $1', [contaB.clienteId]);
  stub.semearCliente({
    id: 'cus_stub_b', documento: b.documento, nome: b.nome, email: EMAIL_B,
    externalReference: `cliente:${contaB.clienteId}`, notificationDisabled: true,
  });
  const dados = await teste.app.inject({
    method: 'POST', url: '/api/painel/dados', headers: { origin: ORIGEM_PAINEL },
    payload: { nome: 'Empresa Ficticia Ltda', telefone: '(11) 98765-4321' }, cookies: { [NOME_COOKIE]: cookieB },
  });
  assert.equal(dados.statusCode, 200, dados.body);
  assert.equal(await ctx.redis.get(chaveTrava('cancelamento', contaB.clienteId)), 'token-cancelamento');
});

test('CIT-88 CA2: corrida pelo índice (INSERT sem commit noutra conexão) → 409 cancelamento_ja_solicitado com a existente (ou 503 pelo lock_timeout), assinaturas intactas', TAG, async () => {
  await semearServicoA();
  stub.definir(COBRANCAS, { atrasoMs: 100 });
  const outra = await teste.pool.connect();
  try {
    await outra.query('BEGIN');
    await outra.query(
      `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
       VALUES ($1, $2, 'CAN-20261201-CCCCCCCC', 'preco', current_date)`,
      [contaA.contaId, contaA.clienteId],
    );
    const desde = teste.captura.linhas().length;
    const pendente = solicitar(cookieA, { motivo: 'preco' });
    // O POST espera no índice (dentro do `lock_timeout` de 1 s): só então a outra confirma.
    let esperando = false;
    for (let n = 0; n < 100 && !esperando; n++) {
      const { rows } = await teste.pool.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO solicitacao_cancelamento%'`,
      );
      esperando = rows.length > 0;
      if (!esperando) await esperar(20);
    }
    assert.ok(esperando, 'o INSERT do POST esperou no índice');
    await outra.query('COMMIT');
    const resposta = await pendente;
    const codigos = teste.captura.linhas().slice(desde).map((l) => l.codigo);
    if (resposta.statusCode === 503) {
      // Commit depois do `lock_timeout` (máquina lenta): aceito só com o 55P03 no log, nunca com o 23505.
      assert.deepStrictEqual(resposta.json(), { erro: 'cancelamento_indisponivel' });
      assert.ok(codigos.includes('55P03'), JSON.stringify(codigos));
    } else {
      assert.equal(resposta.statusCode, 409, resposta.body);
      const corpo = resposta.json();
      assert.equal(corpo.erro, 'cancelamento_ja_solicitado');
      assert.equal(corpo.protocolo, 'CAN-20261201-CCCCCCCC');
      assert.equal(corpo.aberta, true);
      assert.ok(codigos.includes('solicitacao_concorrente'), JSON.stringify(codigos));
    }
  } finally {
    outra.release();
  }
  assert.equal((await solicitacoes()).length, 1);
  assert.equal((await eventos()).length, 0);
  for (const assinatura of await assinaturas()) assert.equal(assinatura.estado, 'ativa');
  await semTrava();
});

test('CIT-88 CA2: assinatura alterada entre o SELECT e o UPDATE da transação → rowCount diferente, 409 cancelamento_em_andamento, nada gravado', TAG, async () => {
  await semearServicoA();
  let alterou = false;
  // Pool que, antes do INSERT da solicitação, cancela uma assinatura por fora (já depois do SELECT).
  const pool = {
    query: (...argumentos) => teste.pool.query(...argumentos),
    async connect() {
      const conexao = await teste.pool.connect();
      const query = conexao.query;
      const release = conexao.release;
      conexao.query = async function (texto, ...resto) {
        if (!alterou && typeof texto === 'string' && texto.includes('INSERT INTO solicitacao_cancelamento')) {
          alterou = true;
          await teste.pool.query("UPDATE assinatura SET estado = 'cancelada' WHERE asaas_assinatura_id = 'sub_stub_dominios'");
        }
        return query.call(conexao, texto, ...resto);
      };
      conexao.release = function (...argumentos) {
        conexao.query = query;
        conexao.release = release;
        return release.apply(conexao, argumentos);
      };
      return conexao;
    },
  };
  const captura = criarCapturaDeLog();
  const app = construirApp(criarConfigTeste(CONFIG), {
    pool,
    logStream: captura.stream,
    asaas: adaptador(),
    painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava },
  });
  extras.push(app);
  await erro(await solicitar(cookieA, { motivo: 'preco' }, { app }), 409, { erro: 'cancelamento_em_andamento' });
  assert.equal(alterou, true);
  assert.ok(captura.linhas().some((l) => l.codigo === 'cas_sem_linha'));
  assert.equal((await solicitacoes()).length, 0);
  assert.equal((await eventos()).length, 0);
  assert.equal((await auditorias()).length, 0);
  assert.deepEqual((await assinaturas()).map((a) => [a.tipo, a.estado, a.solicitacao_cancelamento_id]), [
    ['contas', 'ativa', null], ['dominios', 'cancelada', null],
  ]);
  await semTrava();
});

test('CIT-88 CA2: assinatura alterada por fora durante o Asaas → 409 cancelamento_em_andamento, log cas_sem_linha, nada gravado', TAG, async () => {
  await semearServicoA();
  stub.definir(COBRANCAS, { atrasoMs: 150 });
  const desde = teste.captura.linhas().length;
  const pendente = solicitar(cookieA, { motivo: 'preco' });
  await stub.esperarChamada(COBRANCAS);
  await teste.pool.query("UPDATE assinatura SET estado = 'cancelada' WHERE asaas_assinatura_id = 'sub_stub_dominios'");
  await erro(await pendente, 409, { erro: 'cancelamento_em_andamento' });
  assert.ok(teste.captura.linhas().slice(desde).some((l) => l.codigo === 'cas_sem_linha'));
  assert.equal((await solicitacoes()).length, 0);
  assert.equal((await eventos()).length, 0);
  assert.equal((await auditorias()).length, 0);
  await semTrava();
});

test('CIT-88 CA2: nenhuma transação fica aberta durante as consultas ao Asaas', TAG, async () => {
  await semearServicoA();
  stub.definir(COBRANCAS, { atrasoMs: 150 });
  stub.definir(ASSINATURA, { atrasoMs: 150 });
  const pendente = solicitar(cookieA, { motivo: 'preco' });
  for (const rotulo of [COBRANCAS, ASSINATURA]) {
    await stub.esperarChamada(rotulo);
    const { rows } = await teste.pool.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'",
    );
    assert.equal(rows[0].n, 0, `transação aberta durante ${rotulo}`);
  }
  assert.equal((await pendente).statusCode, 201);
});

test('CIT-88 CA2: só pedido aguardando_pagamento → 409 sem_servico_ativo, sem Asaas nem trava', TAG, async () => {
  await semearPedidoPainel(teste.pool, {
    clienteId: contaA.clienteId, estado: 'aguardando_pagamento', assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_contas' }],
  });
  await erro(await solicitar(cookieA, { motivo: 'preco' }), 409, { erro: 'sem_servico_ativo' });
  assert.equal(stub.chamadas.length, 0);
  await nadaGravado();
});

// ---------------------------------------------------------------------------
// CA3: auditoria na transação
// ---------------------------------------------------------------------------

test('CIT-88 CA3: auditoria que lança → 503 cancelamento_indisponivel, nada gravado; a auditoria recebe o cliente da transação', TAG, async () => {
  await semearServicoA();
  const registro = [];
  const { app } = appExtra({
    painel: {
      auditoriaTransacional: async (executor, dados) => {
        registro.push({ executor, dados });
        throw new Error('falha injetada na auditoria');
      },
    },
  });
  await erro(await solicitar(cookieA, { motivo: 'preco' }, { app }), 503, { erro: 'cancelamento_indisponivel' });
  assert.equal(registro.length, 1);
  assert.notEqual(registro[0].executor, teste.pool);
  assert.equal(registro[0].dados.acao, 'cancelamento_solicitado');
  await nadaGravado();
  await semTrava();
});

test('CIT-88 CA3: a auditoria real recusa comentario em detalhes', TAG, async () => {
  await assert.rejects(registrarAuditoria(teste.pool, {
    autor: { tipo: 'cliente', id: contaA.contaId }, acao: 'cancelamento_solicitado', alvo: { tipo: 'conta', id: contaA.contaId },
    resultado: 'sucesso', ip: '127.0.0.1', requestId: 'req-ficticio', detalhes: { comentario: COMENTARIO },
  }), TypeError);
});

// ---------------------------------------------------------------------------
// CA6: regressão e segurança
// ---------------------------------------------------------------------------

test('CIT-88 CA6: sem Origin ou com Origin estranho → 403 origem_recusada antes do corpo', TAG, async () => {
  await semearServicoA();
  for (const origem of [null, 'https://outra-origem.example', 'http://127.0.0.1:4200']) {
    await erro(await solicitar(cookieA, { motivo: 'preco' }, { origem }), 403, { erro: 'origem_recusada' });
    await erro(await solicitar(cookieA, { campo: 'qualquer' }, { origem }), 403, { erro: 'origem_recusada' });
  }
  assert.equal(stub.chamadas.length, 0);
  await nadaGravado();
});

test('CIT-88 CA6: sem cookie → 401 no GET e no POST; flag desligada → 404; ?conta= no GET → 400', TAG, async () => {
  await erro(await ler(null), 401, { erro: 'sem_sessao' });
  await erro(await solicitar(null, { motivo: 'preco' }), 401, { erro: 'sem_sessao' });
  const { app } = appExtra({ config: { painelHabilitado: false } });
  assert.equal((await ler(cookieA, { app })).statusCode, 404);
  assert.equal((await solicitar(cookieA, { motivo: 'preco' }, { app })).statusCode, 404);
  assert.equal((await ler(cookieA, { url: `/api/painel/cancelamento?conta=${contaB.contaId}` })).statusCode, 400);
});

test('CIT-88 CA6: limite exato por conta (5 por janela); o 6º é 429 com Retry-After, sem banco nem Asaas', TAG, async (t) => {
  assert.equal(LIMITES.cancelamento.conta, 5);
  for (let n = 1; n <= LIMITES.cancelamento.conta; n++) {
    assert.equal((await solicitar(cookieA, { motivo: 'preco' })).statusCode, 409, `envio ${n}`);
  }
  await semearServicoA();
  let consultas = 0;
  const original = teste.pool.query;
  teste.pool.query = function (texto, ...resto) {
    if (typeof texto === 'string' && texto.includes('solicitacao_cancelamento')) consultas += 1;
    return original.call(this, texto, ...resto);
  };
  t.after(() => { teste.pool.query = original; });
  const excedida = await solicitar(cookieA, { motivo: 'preco' });
  assert.equal(excedida.statusCode, 429);
  const corpo = excedida.json();
  assert.equal(corpo.erro, 'muitas_tentativas');
  assert.equal(excedida.headers['retry-after'], String(corpo.esperaSegundos));
  assert.equal(stub.chamadas.length, 0);
  assert.equal(consultas, 0);
  await semTrava();
});

test('CIT-88 CA6: limitador que lança → 503 sessao_indisponivel, sem Asaas', TAG, async () => {
  await semearServicoA();
  const { app } = appExtra({
    painel: {
      limitador: {
        ...ctx.limitador,
        async consumir() { throw Object.assign(new Error('falha injetada'), { code: 'FALHA_INJETADA' }); },
      },
    },
  });
  await erro(await solicitar(cookieA, { motivo: 'preco' }, { app }), 503, { erro: 'sessao_indisponivel' });
  assert.equal(stub.chamadas.length, 0);
  await nadaGravado();
});

test('CIT-88 CA6: a conta B não vê nem cancela as assinaturas da conta A', TAG, async () => {
  await semearServicoA();
  assert.equal((await solicitar(cookieA, { motivo: 'preco' })).statusCode, 201);
  assert.deepStrictEqual((await ler(cookieB)).json(), { aberta: false });
  stub.limpar();
  await erro(await solicitar(cookieB, { motivo: 'preco' }), 409, { erro: 'sem_servico_ativo' });
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await solicitacoes()).length, 1);
});

// ---------------------------------------------------------------------------
// CIT-290 CA10: painel depois da efetivação automática (estados gravados pela varredura)
// ---------------------------------------------------------------------------

const TAG290 = { tag: '@CIT-290' };

test('CIT-290 CA10: no dia coberto (Asaas já encerrado, assinatura ainda cancelamento_solicitado) o GET segue aberta: true com a data', TAG290, async () => {
  await semearServicoA({ dominios: false });
  assert.equal((await solicitar(cookieA, { motivo: 'preco' })).statusCode, 201);
  await teste.pool.query(
    "UPDATE assinatura SET asaas_encerrada_em = now(), asaas_encerramento = 'data_fim' WHERE estado = 'cancelamento_solicitado'",
  );
  const aberta = (await ler(cookieA)).json();
  assert.equal(aberta.aberta, true);
  assert.equal(aberta.encerra_em, dia(9));
});

test('CIT-290 CA10: depois de efetivar (assinatura cancelada, pedido cancelado, solicitação efetivada) → GET { aberta: false } e POST 409 sem_servico_ativo', TAG290, async () => {
  await semearServicoA({ dominios: false });
  assert.equal((await solicitar(cookieA, { motivo: 'preco' })).statusCode, 201);
  await teste.pool.query("UPDATE assinatura SET estado = 'cancelada', asaas_encerrada_em = now(), asaas_encerramento = 'data_fim'");
  await teste.pool.query("UPDATE pedido SET estado = 'cancelado'");
  await teste.pool.query("UPDATE solicitacao_cancelamento SET estado = 'efetivada', efetivada_em = now()");
  const lida = await ler(cookieA);
  assert.equal(lida.statusCode, 200, lida.body);
  assert.deepStrictEqual(lida.json(), { aberta: false });
  await erro(await solicitar(cookieA, { motivo: 'preco' }), 409, { erro: 'sem_servico_ativo' });
});

test('CIT-290 CA10: contas efetivadas e domínios ainda pendentes → o GET segue aberta: true', TAG290, async () => {
  await semearServicoA();
  assert.equal((await solicitar(cookieA, { motivo: 'preco' })).statusCode, 201);
  await teste.pool.query("UPDATE assinatura SET estado = 'cancelada' WHERE tipo = 'contas'");
  assert.equal((await ler(cookieA)).json().aberta, true);
});
