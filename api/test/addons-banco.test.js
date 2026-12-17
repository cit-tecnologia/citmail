// CIT-76 CA7 (banco): migração `1797000000000_pedido-addon.sql`: up/down/up limpos, guarda do down (P0001),
// UNIQUE, CHECKs, GRANT por coluna e ação `addon_ativado` no CHECK da auditoria igual ao vocabulário.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { ACOES } from '../src/auditoria/vocabulario.js';
import { aplicarMigracoes, criarBancoTemporario, removerBancoTemporario, semearPedidoPainel } from './auxiliares.js';
import { criarBancoWebhook, semearCliente } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-76' };

let banco;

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

async function semearPedido() {
  const clienteId = await semearCliente(banco.admin);
  return (await semearPedidoPainel(banco.admin, { clienteId })).pedidoId;
}

const inserir = (executor, pedidoId, chave = 'grupoEmail', quantidade = 1, estado = 'pendente_manual') => executor.query(
  'INSERT INTO pedido_addon (pedido_id, chave, quantidade, estado) VALUES ($1, $2, $3, $4)', [pedidoId, chave, quantidade, estado],
);

test('CIT-76 CA7: UNIQUE (pedido, chave) e CHECKs de estado, quantidade e chave', TAG, async () => {
  const pedidoId = await semearPedido();
  await inserir(banco.app, pedidoId);
  assert.equal(await codigoDeErro(inserir(banco.app, pedidoId)), '23505');
  assert.equal(await codigoDeErro(inserir(banco.app, pedidoId, 'talk', 1, 'qualquer')), '23514');
  assert.equal(await codigoDeErro(inserir(banco.app, pedidoId, 'talk', 0)), '23514');
  assert.equal(await codigoDeErro(inserir(banco.app, pedidoId, 'a@b', 1)), '23514');
  assert.equal(await codigoDeErro(inserir(banco.app, '00000000-0000-4000-8000-000000000076')), '23503');
});

test('CIT-76 CA7: papel da aplicação só atualiza o estado, não apaga e atualizado_em muda no UPDATE', TAG, async () => {
  const pedidoId = await semearPedido();
  await inserir(banco.app, pedidoId);
  const { rows: [antes] } = await banco.admin.query('SELECT atualizado_em FROM pedido_addon');
  await banco.app.query("UPDATE pedido_addon SET estado = 'ativo'");
  const { rows: [depois] } = await banco.admin.query('SELECT atualizado_em FROM pedido_addon');
  assert.ok(depois.atualizado_em > antes.atualizado_em);
  assert.equal(await codigoDeErro(banco.app.query('UPDATE pedido_addon SET quantidade = 9')), '42501');
  assert.equal(await codigoDeErro(banco.app.query("UPDATE pedido_addon SET chave = 'talk'")), '42501');
  assert.equal(await codigoDeErro(banco.app.query('DELETE FROM pedido_addon')), '42501');
});

test('CIT-76 CA7: o CHECK de ações da auditoria é igual ao vocabulário e inclui addon_ativado', TAG, async () => {
  assert.ok(ACOES.includes('addon_ativado'));
  const { rows: [{ definicao }] } = await banco.admin.query(
    "SELECT pg_get_constraintdef(oid) AS definicao FROM pg_constraint WHERE conname = 'auditoria_acao_check'",
  );
  const doBanco = [...definicao.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort();
  assert.deepEqual(doBanco, [...ACOES].sort());
});

test('CIT-76 CA7: up, down e up limpos; down com linha ou auditoria addon_ativado → P0001', TAG, async () => {
  const { nomeBanco: nome, url: urlTemp } = await criarBancoTemporario();
  try {
    await aplicarMigracoes(urlTemp, 'up');
    const admin = new Pool({ connectionString: urlTemp, max: 2 });
    try {
      const existe = async () => (await admin.query("SELECT to_regclass('pedido_addon') AS t")).rows[0].t !== null;
      assert.equal(await existe(), true);
      await aplicarMigracoes(urlTemp, 'down', 5);
      assert.equal(await existe(), false);
      await aplicarMigracoes(urlTemp, 'up');
      assert.equal(await existe(), true);

      const clienteId = await semearCliente(admin);
      const { pedidoId } = await semearPedidoPainel(admin, { clienteId });
      await inserir(admin, pedidoId);
      await assert.rejects(aplicarMigracoes(urlTemp, 'down', 5), /down recusado/);
      assert.equal(await existe(), true);

      await admin.query('DELETE FROM pedido_addon');
      await admin.query(
        `INSERT INTO auditoria (autor_tipo, autor_id, acao, alvo_tipo, alvo_id, ip, resultado)
         VALUES ('equipe', 'equipe_teste', 'addon_ativado', 'pedido', $1, '127.0.0.1', 'sucesso')`, [pedidoId],
      );
      await assert.rejects(aplicarMigracoes(urlTemp, 'down', 5), /down recusado/);
      assert.equal(await existe(), true);
    } finally {
      await admin.end();
    }
  } finally {
    await removerBancoTemporario(nome);
  }
});
