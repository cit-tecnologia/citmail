// CIT-81 CA5: GET /api/painel/caixas. Login real para o cookie; pedidos, domínios, auditoria e quantidades
// semeados direto (superusuário). Lista derivada do banco local (uma caixa por pedido `ativo`). Dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { lerCaixasDoPainel } from '../src/painel/caixas.js';
import { LIMITES } from '../src/limite/limitador.js';
import { construirAppTeste, criarSessoesTeste, semearContaPainel, semearPedidoPainel } from './auxiliares.js';

const ORIGEM_PAINEL = 'http://localhost:4200';
const CONFIG = { corsOrigens: [ORIGEM_PAINEL], painelOrigens: [ORIGEM_PAINEL] };
const SENHA = 'Senha-de-teste-123';
const NOME_COOKIE = '__Host-citmail_sessao';
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /;
const TAG = { tag: '@CIT-81' };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let ctx;
let teste;
let contadorContas = 0;
let contadorAssinaturas = 0;

async function contaComSessao({ estado } = {}) {
  const email = `caixas${contadorContas++}@exemplo.com.br`;
  const conta = await semearContaPainel(teste.pool, { email, senha: SENHA });
  const resposta = await teste.app.inject({
    method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM_PAINEL }, payload: { email, senha: SENHA },
  });
  assert.equal(resposta.statusCode, 204, resposta.body);
  if (estado) await teste.pool.query('UPDATE conta_titular SET estado = $2 WHERE id = $1', [conta.contaId, estado]);
  return { ...conta, cookie: COOKIE.exec(resposta.headers['set-cookie'])[1] };
}

const caixas = (cookie, url = '/api/painel/caixas') => teste.app.inject({
  method: 'GET', url, ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}),
});

async function caixasOk(cookie) {
  const resposta = await caixas(cookie);
  assert.equal(resposta.statusCode, 200, resposta.body);
  return resposta.json();
}

function itensConta(chave, quantidade = 1) {
  return { itens: [{ tipo: 'conta', chave, quantidade }], avulsos: [] };
}

async function pedidoAtivo(clienteId, { dominio, itens = itensConta('5gb'), estado = 'ativo', criadoEm = null } = {}) {
  const { pedidoId, assinaturaIds } = await semearPedidoPainel(teste.pool, {
    clienteId, estado, itens, criadoEm,
    dominios: [{ nome: dominio, tipo: 'existente', papel: 'principal' }],
    assinaturas: [{ tipo: 'contas', asaasId: `sub_stub_caixas${contadorAssinaturas++}` }],
  });
  return { pedidoId, assinaturaId: assinaturaIds.contas };
}

async function auditarCaixa(pedidoId, plano) {
  const { rows: [linha] } = await teste.pool.query(
    `INSERT INTO auditoria (autor_tipo, acao, alvo_tipo, alvo_id, resultado, detalhes)
     VALUES ('sistema', 'caixa_criada', 'pedido', $1, 'sucesso', $2::jsonb) RETURNING ocorrido_em`,
    [pedidoId, JSON.stringify({ plano })],
  );
  return linha.ocorrido_em.toISOString();
}

before(async () => {
  ctx = criarSessoesTeste();
  await ctx.pronta();
  teste = await construirAppTeste({
    sobrescritasConfig: CONFIG,
    painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava },
  });
});

after(async () => {
  await teste?.fechar();
  await ctx?.fechar();
});

beforeEach(async () => {
  await ctx.limparLimites();
  await teste.pool.query('TRUNCATE assinatura_alteracao, assinatura_quantidade');
  await teste.pool.query('DELETE FROM assinatura');
  await teste.pool.query('DELETE FROM pedido_dominio');
  await teste.pool.query('DELETE FROM pedido');
});

test('CIT-81 CA5: pedido ativo → 200 com 1 caixa e o tamanho da auditoria, que não muda com a quantidade', TAG, async () => {
  const { cookie, clienteId } = await contaComSessao();
  const { pedidoId, assinaturaId } = await pedidoAtivo(clienteId, { dominio: 'exemplo.com.br', itens: itensConta('5gb') });
  const criadaEm = await auditarCaixa(pedidoId, '25gb');

  const resposta = await caixas(cookie);
  assert.equal(resposta.statusCode, 200, resposta.body);
  assert.equal(resposta.headers['cache-control'], 'no-store');
  const corpo = resposta.json();
  assert.match(corpo.atualizadoEm, ISO);
  assert.deepStrictEqual(corpo, {
    fonte: 'local',
    atualizadoEm: corpo.atualizadoEm,
    caixas: [{ id: null, endereco: 'contato@exemplo.com.br', tamanho: '25gb', estado: 'ativa', criadaEm }],
  });

  await teste.pool.query(
    "INSERT INTO assinatura_quantidade (assinatura_id, tipo, quantidade) VALUES ($1, '50gb', 3)", [assinaturaId],
  );
  assert.equal((await caixasOk(cookie)).caixas[0].tamanho, '25gb');
});

test('CIT-81 CA5: sem auditoria → tamanho por planoDoPedido e criadaEm null', TAG, async () => {
  const { cookie, clienteId } = await contaComSessao();
  await pedidoAtivo(clienteId, { dominio: 'legado.com.br', itens: itensConta('50gb', 2) });
  assert.deepStrictEqual((await caixasOk(cookie)).caixas, [
    { id: null, endereco: 'contato@legado.com.br', tamanho: '50gb', estado: 'ativa', criadaEm: null },
  ]);
});

test('CIT-81 CA5: 2 pedidos ativos → 2 caixas na ordem de criação; pedido não ativo fica fora', TAG, async () => {
  const { cookie, clienteId } = await contaComSessao();
  const b = await pedidoAtivo(clienteId, { dominio: 'b.com.br', criadoEm: '2026-02-01T00:00:00Z' });
  const a = await pedidoAtivo(clienteId, { dominio: 'a.com.br', criadoEm: '2026-01-01T00:00:00Z' });
  await pedidoAtivo(clienteId, { dominio: 'pago.com.br', estado: 'pago', criadoEm: '2025-12-01T00:00:00Z' });
  await auditarCaixa(b.pedidoId, '5gb');
  await auditarCaixa(a.pedidoId, '50gb');
  const lista = (await caixasOk(cookie)).caixas;
  assert.deepEqual(lista.map((c) => [c.endereco, c.tamanho]), [['contato@a.com.br', '50gb'], ['contato@b.com.br', '5gb']]);
});

test('CIT-81 CA5: domínio com maiúsculas e ponto final → endereço normalizado', TAG, async () => {
  const { cookie, clienteId } = await contaComSessao();
  await pedidoAtivo(clienteId, { dominio: 'Exemplo-Maiusculo.COM.BR.' });
  assert.equal((await caixasOk(cookie)).caixas[0].endereco, 'contato@exemplo-maiusculo.com.br');
});

test('CIT-81 CA5: auditoria sem detalhes.plano válido → tamanho por planoDoPedido, criadaEm da auditoria', TAG, async () => {
  const { cookie, clienteId } = await contaComSessao();
  const semPlano = await pedidoAtivo(clienteId, { dominio: 'sem-plano.com.br', itens: itensConta('25gb'), criadoEm: '2026-01-01T00:00:00Z' });
  const invalido = await pedidoAtivo(clienteId, { dominio: 'plano-invalido.com.br', itens: itensConta('50gb'), criadoEm: '2026-02-01T00:00:00Z' });
  const criadaSemPlano = await auditarCaixa(semPlano.pedidoId, undefined);
  const criadaInvalido = await auditarCaixa(invalido.pedidoId, '2gb');
  assert.deepStrictEqual((await caixasOk(cookie)).caixas, [
    { id: null, endereco: 'contato@sem-plano.com.br', tamanho: '25gb', estado: 'ativa', criadaEm: criadaSemPlano },
    { id: null, endereco: 'contato@plano-invalido.com.br', tamanho: '50gb', estado: 'ativa', criadaEm: criadaInvalido },
  ]);
});

test('CIT-81 CA5: plano inválido na auditoria e no pedido → linha descartada, sem 500, com warn sem o endereço', TAG, async () => {
  const { cookie, clienteId } = await contaComSessao();
  const invalido = await pedidoAtivo(clienteId, { dominio: 'descartado-do-log.com.br', itens: itensConta('2gb'), criadoEm: '2026-01-01T00:00:00Z' });
  const valido = await pedidoAtivo(clienteId, { dominio: 'valido.com.br', criadoEm: '2026-02-01T00:00:00Z' });
  await auditarCaixa(invalido.pedidoId, '2gb');
  await auditarCaixa(valido.pedidoId, '25gb');
  const antes = teste.captura.linhas().length;

  assert.deepEqual((await caixasOk(cookie)).caixas.map((c) => c.endereco), ['contato@valido.com.br']);

  const avisos = teste.captura.linhas().slice(antes).filter((l) => l.motivo === 'caixa_descartada');
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].level, 40);
  assert.equal(avisos[0].pedidoId, String(invalido.pedidoId));
  assert.equal(avisos[0].causa, 'plano_invalido');
  assert.ok(!teste.captura.texto().includes('descartado-do-log.com.br'), 'nenhum log com o domínio ou o endereço');
});

test('CIT-81 CA5: query → 400; sem sessão → 401; conta cancelada → 401', TAG, async () => {
  const { cookie, clienteId } = await contaComSessao();
  await pedidoAtivo(clienteId, { dominio: 'exemplo.com.br' });
  assert.equal((await caixas(cookie, '/api/painel/caixas?clienteId=x')).statusCode, 400);
  assert.equal((await caixas()).statusCode, 401);
  const cancelada = await contaComSessao({ estado: 'cancelada' });
  await pedidoAtivo(cancelada.clienteId, { dominio: 'cancelada.com.br' });
  const resposta = await caixas(cancelada.cookie);
  assert.equal(resposta.statusCode, 401);
  assert.ok(!resposta.body.includes('cancelada.com.br'));
});

test('CIT-81 CA5: B nunca vê a caixa de A', TAG, async () => {
  const a = await contaComSessao();
  const b = await contaComSessao();
  const { pedidoId } = await pedidoAtivo(a.clienteId, { dominio: 'dono-a.com.br' });
  await auditarCaixa(pedidoId, '25gb');
  assert.equal((await caixasOk(a.cookie)).caixas.length, 1);
  const resposta = await caixas(b.cookie);
  assert.equal(resposta.statusCode, 200);
  assert.deepEqual(resposta.json().caixas, []);
  assert.ok(!resposta.body.includes('dono-a.com.br'));
});

test('CIT-81 CA5: sem pedido ativo → caixas vazia', TAG, async () => {
  const { cookie, clienteId } = await contaComSessao();
  await pedidoAtivo(clienteId, { dominio: 'provisionando.com.br', estado: 'pago' });
  const corpo = await caixasOk(cookie);
  assert.equal(corpo.fonte, 'local');
  assert.deepEqual(corpo.caixas, []);
});

test('CIT-81 CA5: banco fora → 503 caixas_indisponiveis; log sem o endereço', TAG, async (t) => {
  const { cookie, clienteId } = await contaComSessao();
  await pedidoAtivo(clienteId, { dominio: 'segredo-do-log.com.br' });
  assert.equal((await caixasOk(cookie)).caixas.length, 1);
  const original = teste.pool.query;
  teste.pool.query = function (texto, ...resto) {
    if (typeof texto === 'string' && texto.includes('FROM auditoria x')) {
      return Promise.reject(Object.assign(new Error('banco fora'), { code: '57014' }));
    }
    return original.call(this, texto, ...resto);
  };
  t.after(() => { teste.pool.query = original; });
  const antes = teste.captura.linhas().length;

  const resposta = await caixas(cookie);

  assert.equal(resposta.statusCode, 503);
  assert.equal(resposta.body, '{"erro":"caixas_indisponiveis"}');
  const linhas = teste.captura.linhas().slice(antes);
  const erro = linhas.find((l) => l.msg === 'falha ao ler as caixas do painel');
  assert.equal(erro.codigo, '57014');
  assert.ok(!teste.captura.texto().includes('segredo-do-log.com.br'), 'nenhum log com o domínio ou o endereço');
});

test('CIT-81 CA5: limite por conta (LIMITES.caixas) → 429 com Retry-After, sem banco; a outra conta segue', TAG, async (t) => {
  const { cookie, clienteId } = await contaComSessao();
  const outra = await contaComSessao();
  await pedidoAtivo(clienteId, { dominio: 'exemplo.com.br' });
  assert.equal(LIMITES.caixas.conta, 120);
  for (let n = 1; n <= LIMITES.caixas.conta; n += 1) assert.equal((await caixas(cookie)).statusCode, 200, `leitura ${n}`);
  let consultas = 0;
  const original = teste.pool.query;
  teste.pool.query = function (texto, ...resto) {
    if (typeof texto === 'string' && texto.includes('FROM auditoria x')) consultas += 1;
    return original.call(this, texto, ...resto);
  };
  t.after(() => { teste.pool.query = original; });

  const excedida = await caixas(cookie);

  assert.equal(excedida.statusCode, 429);
  assert.equal(excedida.json().erro, 'muitas_tentativas');
  assert.equal(excedida.headers['retry-after'], String(excedida.json().esperaSegundos));
  assert.equal(consultas, 0, 'o 429 não consulta o banco');
  assert.equal((await caixas(outra.cookie)).statusCode, 200);
});

test('CIT-81 CA5: lerCaixasDoPainel com conta suspensa → estado suspensa', TAG, async () => {
  const conta = await semearContaPainel(teste.pool, { email: `suspensa${contadorContas++}@exemplo.com.br`, senha: SENHA, estado: 'suspensa' });
  const { pedidoId } = await pedidoAtivo(conta.clienteId, { dominio: 'suspensa.com.br' });
  await auditarCaixa(pedidoId, '5gb');
  const agora = Date.parse('2026-12-10T12:00:00Z');
  const { corpo, descartes } = await lerCaixasDoPainel({ banco: teste.pool, conta: { id: conta.contaId, cliente_id: conta.clienteId }, agora });
  assert.deepEqual(descartes, []);
  assert.equal(corpo.atualizadoEm, '2026-12-10T12:00:00.000Z');
  assert.deepEqual(corpo.caixas.map((c) => [c.endereco, c.estado]), [['contato@suspensa.com.br', 'suspensa']]);
});
