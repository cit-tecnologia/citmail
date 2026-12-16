// CIT-68 (banco): migração `1796400000000_provisionamento.sql`: grants do papel da aplicação em
// `provisionamento_recurso` e nas colunas novas de `pedido`, vocabulário de `falha_motivo`, CHECK do
// par `provisionamento_incerto_em`/`_recurso`, PK da reserva e guarda do down, contra bancos
// temporários. Dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { aplicarMigracoes, criarBancoTemporario, removerBancoTemporario } from './auxiliares.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-68' };
let banco;
let contador = 0;

before(async () => {
  banco = await criarBancoWebhook();
});

after(() => banco.fechar());

beforeEach(() => banco.limpar());

async function codigoDeErro(promessa) {
  try {
    await promessa;
  } catch (erro) {
    return erro.code;
  }
  return undefined;
}

// HMAC fictício (64 hex) diferente a cada chamada.
function hmac() {
  contador += 1;
  return contador.toString(16).padStart(64, '0');
}

function reservar(executor, pedidoId, { recursoHmac = hmac(), tipo = 'dominio' } = {}) {
  return executor.query(
    'INSERT INTO provisionamento_recurso (recurso_hmac, tipo, pedido_id) VALUES ($1, $2, $3)',
    [recursoHmac, tipo, pedidoId]
  );
}

test('CIT-68: o papel da aplicação reserva o recurso e marca post_enviado_em', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  const recursoHmac = hmac();
  await assert.doesNotReject(reservar(banco.app, pedidoId, { recursoHmac }));
  await assert.doesNotReject(banco.app.query(
    'UPDATE provisionamento_recurso SET post_enviado_em = now() WHERE recurso_hmac = $1', [recursoHmac]
  ));
});

test('CIT-68: o papel da aplicação não insere a reserva com post_enviado_em (42501)', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  assert.equal(await codigoDeErro(banco.app.query(
    `INSERT INTO provisionamento_recurso (recurso_hmac, tipo, pedido_id, post_enviado_em) VALUES ($1, 'dominio', $2, now())`,
    [hmac(), pedidoId]
  )), '42501');
});

test('CIT-68: o papel da aplicação não altera pedido_id, tipo nem criado_em da reserva (42501)', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  const outro = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  const recursoHmac = hmac();
  await reservar(banco.admin, pedidoId, { recursoHmac });
  const atualizar = (atribuicao, valores = []) => banco.app.query(
    `UPDATE provisionamento_recurso SET ${atribuicao} WHERE recurso_hmac = $1`, [recursoHmac, ...valores]
  );
  assert.equal(await codigoDeErro(atualizar('pedido_id = $2', [outro.pedidoId])), '42501');
  assert.equal(await codigoDeErro(atualizar("tipo = 'caixa'")), '42501');
  assert.equal(await codigoDeErro(atualizar('criado_em = now()')), '42501');
  const { rows } = await banco.admin.query('SELECT pedido_id FROM provisionamento_recurso WHERE recurso_hmac = $1', [recursoHmac]);
  assert.equal(rows[0].pedido_id, pedidoId);
});

test('CIT-68: o papel da aplicação não apaga reserva (42501)', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  const recursoHmac = hmac();
  await reservar(banco.admin, pedidoId, { recursoHmac });
  assert.equal(await codigoDeErro(banco.app.query('DELETE FROM provisionamento_recurso WHERE recurso_hmac = $1', [recursoHmac])), '42501');
});

test('CIT-68: o papel da aplicação atualiza as colunas novas de pedido e não as de fora da lista (42501)', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  await assert.doesNotReject(banco.app.query(
    `UPDATE pedido SET provisionamento_tentado_em = now(), provisionamento_incerto_em = now(),
                       provisionamento_incerto_recurso = 'caixa'
      WHERE id = $1`,
    [pedidoId]
  ));
  assert.equal(await codigoDeErro(banco.app.query('UPDATE pedido SET total_centavos = 1 WHERE id = $1', [pedidoId])), '42501');
  assert.equal(await codigoDeErro(banco.app.query("UPDATE pedido SET contato_email = 'x@exemplo.test' WHERE id = $1", [pedidoId])), '42501');
});

test('CIT-68: falha_motivo fora do vocabulário em falha_no_provisionamento é recusado (23514)', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  assert.equal(await codigoDeErro(banco.app.query(
    "UPDATE pedido SET estado = 'falha_no_provisionamento', falha_motivo = 'texto livre da Skymail' WHERE id = $1", [pedidoId]
  )), '23514');
  for (const motivo of ['sem_licenca', 'conflito_dominio', 'conflito_caixa', 'resposta_invalida', 'recusado',
    'dados_invalidos', 'esgotado', 'config_invalida']) {
    await assert.doesNotReject(banco.app.query(
      "UPDATE pedido SET estado = 'falha_no_provisionamento', falha_motivo = $2 WHERE id = $1", [pedidoId, motivo]
    ), motivo);
  }
});

test('CIT-68: provisionamento_incerto_em e _recurso só existem juntos e o recurso é dominio ou caixa (23514)', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  const atualizar = (atribuicao) => banco.admin.query(`UPDATE pedido SET ${atribuicao} WHERE id = $1`, [pedidoId]);
  assert.equal(await codigoDeErro(atualizar('provisionamento_incerto_em = now()')), '23514');
  assert.equal(await codigoDeErro(atualizar("provisionamento_incerto_recurso = 'dominio'")), '23514');
  assert.equal(await codigoDeErro(atualizar("provisionamento_incerto_em = now(), provisionamento_incerto_recurso = 'licenca'")), '23514');
  await assert.doesNotReject(atualizar("provisionamento_incerto_em = now(), provisionamento_incerto_recurso = 'dominio'"));
  await assert.doesNotReject(atualizar('provisionamento_incerto_em = NULL, provisionamento_incerto_recurso = NULL'));
});

test('CIT-68: recurso já reservado é recusado pela PK (23505), mesmo para outro pedido', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  const outro = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  const recursoHmac = hmac();
  await reservar(banco.app, pedidoId, { recursoHmac });
  assert.equal(await codigoDeErro(reservar(banco.app, outro.pedidoId, { recursoHmac, tipo: 'caixa' })), '23505');
});

test('CIT-68: recurso_hmac fora de 64 hex minúsculos e tipo fora da lista são recusados (23514)', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago', assinaturas: {} });
  assert.equal(await codigoDeErro(reservar(banco.admin, pedidoId, { recursoHmac: 'A'.repeat(64) })), '23514');
  assert.equal(await codigoDeErro(reservar(banco.admin, pedidoId, { tipo: 'licenca' })), '23514');
});

async function comBancoMigrado(corpo) {
  const { nomeBanco, url } = await criarBancoTemporario();
  try {
    await aplicarMigracoes(url);
    const pool = new Pool({ connectionString: url, max: 2 });
    try {
      await corpo(url, pool);
    } finally {
      await pool.end();
    }
  } finally {
    await removerBancoTemporario(nomeBanco);
  }
}

const tabelaReserva = async (pool) => (await pool.query("SELECT to_regclass('provisionamento_recurso') AS t")).rows[0].t;

test('CIT-68: o down com reserva gravada é recusado (P0001) e a tabela continua', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    const { pedidoId } = await semearPedido(pool, { estado: 'pago', assinaturas: {} });
    await reservar(pool, pedidoId);
    await assert.rejects(aplicarMigracoes(url, 'down', 10), (erro) => {
      assert.match(erro.message, /provisionamento: down recusado/);
      assert.equal(erro.code, 'P0001');
      return true;
    });
    assert.notEqual(await tabelaReserva(pool), null);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM provisionamento_recurso')).rows[0].n, 1);
  });
});

test('CIT-68: o down com coluna nova de pedido preenchida é recusado (P0001)', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    const { pedidoId } = await semearPedido(pool, { estado: 'pago', assinaturas: {} });
    await pool.query('UPDATE pedido SET provisionamento_tentado_em = now() WHERE id = $1', [pedidoId]);
    await assert.rejects(aplicarMigracoes(url, 'down', 10), (erro) => erro.code === 'P0001');
    assert.notEqual(await tabelaReserva(pool), null);
  });
});

test('CIT-68: o down com as tabelas limpas remove a reserva e as colunas, e o up seguinte as recria', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    await semearPedido(pool, { estado: 'pago', assinaturas: {} });
    await aplicarMigracoes(url, 'down', 10);
    assert.equal(await tabelaReserva(pool), null);
    const colunas = async () => (await pool.query(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'pedido' AND column_name LIKE 'provisionamento_%'"
    )).rows[0].n;
    assert.equal(await colunas(), 0);
    await aplicarMigracoes(url, 'up', 1);
    assert.notEqual(await tabelaReserva(pool), null);
    assert.equal(await colunas(), 3);
  });
});
