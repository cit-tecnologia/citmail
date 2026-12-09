// CIT-87: trava por cliente dos dados cadastrais do painel (`criarTrava`) no Redis de teste.
// Chave `<prefixo>:trava:dados:<clienteId>` (fora de `limite:*`), `SET NX PX` com token e
// liberação só com o token de quem adquiriu. Dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { criarSessoesTeste } from './auxiliares.js';

const TAG = { tag: '@CIT-87' };
const CLIENTE = '00000000-0000-4000-8000-000000000087';

let ctx;

before(async () => {
  ctx = criarSessoesTeste();
  await ctx.pronta();
});

after(async () => {
  await ctx?.fechar();
});

beforeEach(async () => {
  await ctx.limparTravas();
});

const chave = () => `${ctx.prefixo}:trava:dados:${CLIENTE}`;

test('CIT-87: adquirir grava a chave com o token e o TTL pedido, fora de limite:*', TAG, async () => {
  assert.equal(ctx.trava.pronto(), true);
  const token = await ctx.trava.adquirir(CLIENTE, 13000);
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.equal(await ctx.redis.get(chave()), token);
  const pttl = await ctx.redis.pttl(chave());
  assert.ok(pttl > 12000 && pttl <= 13000, `pttl ${pttl}`);
  assert.deepEqual(await ctx.redis.keys(`${ctx.prefixo}:limite:*`), []);
});

test('CIT-87: trava ocupada → null, sem trocar o valor nem o TTL; outro cliente tem a própria', TAG, async () => {
  const token = await ctx.trava.adquirir(CLIENTE, 13000);
  assert.equal(await ctx.trava.adquirir(CLIENTE, 60000), null);
  assert.equal(await ctx.redis.get(chave()), token);
  assert.ok((await ctx.redis.pttl(chave())) <= 13000);
  assert.notEqual(await ctx.trava.adquirir(`${CLIENTE}-b`, 1000), null);
});

test('CIT-87: liberar com o token certo apaga a chave e libera nova aquisição', TAG, async () => {
  const token = await ctx.trava.adquirir(CLIENTE, 13000);
  assert.equal(await ctx.trava.liberar(CLIENTE, token), true);
  assert.equal(await ctx.redis.exists(chave()), 0);
  assert.notEqual(await ctx.trava.adquirir(CLIENTE, 13000), null);
});

test('CIT-87: liberar com token alheio não apaga a chave', TAG, async () => {
  const token = await ctx.trava.adquirir(CLIENTE, 13000);
  assert.equal(await ctx.trava.liberar(CLIENTE, 'f'.repeat(32)), false);
  assert.equal(await ctx.redis.get(chave()), token);
});

test('CIT-87: a trava vence pelo TTL e outra aquisição entra; o token velho não apaga a nova', TAG, async () => {
  const velho = await ctx.trava.adquirir(CLIENTE, 50);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(await ctx.redis.exists(chave()), 0);
  const novo = await ctx.trava.adquirir(CLIENTE, 13000);
  assert.notEqual(novo, null);
  assert.equal(await ctx.trava.liberar(CLIENTE, velho), false);
  assert.equal(await ctx.redis.get(chave()), novo);
});

test('CIT-87: Redis fora → pronto() falso e adquirir rejeita', TAG, async (t) => {
  const fora = criarSessoesTeste({ url: 'redis://127.0.0.1:1' });
  t.after(() => fora.fechar());
  assert.equal(fora.trava.pronto(), false);
  await assert.rejects(fora.trava.adquirir(CLIENTE, 1000));
});

// CIT-88: escopo por chamada (`dados`, o padrão, e `cancelamento`), independentes.
const TAG_88 = { tag: '@CIT-88' };
const chaveCancelamento = () => `${ctx.prefixo}:trava:cancelamento:${CLIENTE}`;

test('CIT-88: escopo cancelamento grava a própria chave; dados e cancelamento não se bloqueiam', TAG_88, async () => {
  const dados = await ctx.trava.adquirir(CLIENTE, 13000);
  const cancelamento = await ctx.trava.adquirir(CLIENTE, 30000, 'cancelamento');
  assert.match(cancelamento, /^[0-9a-f]{32}$/);
  assert.equal(await ctx.redis.get(chave()), dados);
  assert.equal(await ctx.redis.get(chaveCancelamento()), cancelamento);
  const pttl = await ctx.redis.pttl(chaveCancelamento());
  assert.ok(pttl > 29000 && pttl <= 30000, `pttl ${pttl}`);
  assert.equal(await ctx.trava.adquirir(CLIENTE, 30000, 'cancelamento'), null);
  assert.equal(await ctx.trava.liberar(CLIENTE, cancelamento), false, 'o token do cancelamento não libera a de dados');
  assert.equal(await ctx.trava.liberar(CLIENTE, cancelamento, 'cancelamento'), true);
  assert.equal(await ctx.redis.exists(chaveCancelamento()), 0);
  assert.equal(await ctx.redis.get(chave()), dados);
});

test('CIT-88: escopo desconhecido → TypeError, sem gravar chave', TAG_88, async () => {
  await assert.rejects(ctx.trava.adquirir(CLIENTE, 1000, 'outro'), TypeError);
  await assert.rejects(ctx.trava.liberar(CLIENTE, 'f'.repeat(32), 'outro'), TypeError);
  assert.deepEqual(await ctx.redis.keys(`${ctx.prefixo}:trava:*`), []);
});

// CIT-291 CA7: escopo `expiracao`, com o id do pedido no lugar do cliente.
const TAG_291 = { tag: '@CIT-291' };
const chaveExpiracao = () => `${ctx.prefixo}:trava:expiracao:${CLIENTE}`;

test('CIT-291 CA7: escopo expiracao grava a própria chave, independente de dados e cancelamento', TAG_291, async () => {
  const dados = await ctx.trava.adquirir(CLIENTE, 13000);
  const cancelamento = await ctx.trava.adquirir(CLIENTE, 30000, 'cancelamento');
  const expiracao = await ctx.trava.adquirir(CLIENTE, 60000, 'expiracao');
  assert.match(expiracao, /^[0-9a-f]{32}$/);
  assert.equal(await ctx.redis.get(chaveExpiracao()), expiracao);
  assert.equal(await ctx.redis.get(chave()), dados);
  assert.equal(await ctx.redis.get(chaveCancelamento()), cancelamento);
  assert.equal(await ctx.trava.adquirir(CLIENTE, 60000, 'expiracao'), null);
});

test('CIT-291 CA7: o token da expiração só libera a trava da expiração', TAG_291, async () => {
  const expiracao = await ctx.trava.adquirir(CLIENTE, 60000, 'expiracao');
  assert.equal(await ctx.trava.liberar(CLIENTE, expiracao), false);
  assert.equal(await ctx.trava.liberar(CLIENTE, expiracao, 'expiracao'), true);
  assert.equal(await ctx.redis.exists(chaveExpiracao()), 0);
});

test('CIT-291 CA7: escopo desconhecido continua recusado com TypeError', TAG_291, async () => {
  await assert.rejects(ctx.trava.adquirir(CLIENTE, 1000, 'x'), TypeError);
  assert.deepEqual(await ctx.redis.keys(`${ctx.prefixo}:trava:*`), []);
});
