// CIT-102 (banco): migração `1796900000000_cobranca-aviso.sql`: grants por coluna do papel da aplicação em
// `cobranca_aviso` e `assinatura.faturas_varridas_em`, CHECK do id da cobrança e guarda do down (P0001 com linhas),
// contra bancos temporários. Dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { aplicarMigracoes, criarBancoTemporario, removerBancoTemporario } from './auxiliares.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-102' };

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

async function semearAssinatura(admin) {
  const pedido = await semearPedido(admin, { estado: 'ativo', assinaturas: { contas: `sub_cit102_banco` } });
  return pedido.assinaturaContasId;
}

const avisar = (executor, assinaturaId, id = 'pay_banco1') => executor.query(
  "INSERT INTO cobranca_aviso (cobranca_asaas_id, assinatura_id, vencimento) VALUES ($1, $2, '2027-01-10')",
  [id, assinaturaId],
);

test('CIT-102 migração: o papel da aplicação lê e insere em cobranca_aviso com as 3 colunas', TAG, async () => {
  const assinaturaId = await semearAssinatura(banco.admin);
  await assert.doesNotReject(avisar(banco.app, assinaturaId));
  const { rows } = await banco.app.query('SELECT cobranca_asaas_id, criado_em, lembrete_solicitado_em FROM cobranca_aviso');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].lembrete_solicitado_em, null);
});

test('CIT-102 migração: o papel da aplicação não insere criado_em nem lembrete_solicitado_em (42501)', TAG, async () => {
  const assinaturaId = await semearAssinatura(banco.admin);
  assert.equal(await codigoDeErro(banco.app.query(
    "INSERT INTO cobranca_aviso (cobranca_asaas_id, assinatura_id, vencimento, criado_em) VALUES ('pay_x1', $1, '2027-01-10', now())",
    [assinaturaId],
  )), '42501');
  assert.equal(await codigoDeErro(banco.app.query(
    "INSERT INTO cobranca_aviso (cobranca_asaas_id, assinatura_id, vencimento, lembrete_solicitado_em) VALUES ('pay_x2', $1, '2027-01-10', now())",
    [assinaturaId],
  )), '42501');
});

test('CIT-102 migração: o papel da aplicação atualiza só lembrete_solicitado_em e nunca apaga (42501)', TAG, async () => {
  const assinaturaId = await semearAssinatura(banco.admin);
  await avisar(banco.admin, assinaturaId);
  await assert.doesNotReject(banco.app.query('UPDATE cobranca_aviso SET lembrete_solicitado_em = now()'));
  assert.equal(await codigoDeErro(banco.app.query("UPDATE cobranca_aviso SET vencimento = '2027-02-10'")), '42501');
  assert.equal(await codigoDeErro(banco.app.query("UPDATE cobranca_aviso SET assinatura_id = assinatura_id")), '42501');
  assert.equal(await codigoDeErro(banco.app.query('DELETE FROM cobranca_aviso')), '42501');
});

test('CIT-102 migração: o papel da aplicação atualiza faturas_varridas_em e não outras colunas da assinatura sem grant', TAG, async () => {
  const assinaturaId = await semearAssinatura(banco.admin);
  await assert.doesNotReject(banco.app.query('UPDATE assinatura SET faturas_varridas_em = now() WHERE id = $1', [assinaturaId]));
  assert.equal(await codigoDeErro(banco.app.query("UPDATE assinatura SET tipo = 'dominios' WHERE id = $1", [assinaturaId])), '42501');
});

test('CIT-102 migração: o id da cobrança fora do formato é recusado pelo CHECK (23514) e o repetido pela chave (23505)', TAG, async () => {
  const assinaturaId = await semearAssinatura(banco.admin);
  assert.equal(await codigoDeErro(avisar(banco.admin, assinaturaId, 'pay-com-hifen')), '23514');
  await avisar(banco.admin, assinaturaId);
  assert.equal(await codigoDeErro(avisar(banco.admin, assinaturaId)), '23505');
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

const temTabela = async (pool) => (await pool.query(
  "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'cobranca_aviso'",
)).rows[0].n === 1;
const temColuna = async (pool) => (await pool.query(
  "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'assinatura' AND column_name = 'faturas_varridas_em'",
)).rows[0].n === 1;

test('CIT-102 migração: o down com linhas em cobranca_aviso é recusado (P0001) e tabela e coluna continuam', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    const assinaturaId = await semearAssinatura(pool);
    await avisar(pool, assinaturaId);
    await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => {
      assert.match(erro.message, /cobranca_aviso com registros: down recusado/);
      assert.equal(erro.code, 'P0001');
      return true;
    });
    assert.ok(await temTabela(pool));
    assert.ok(await temColuna(pool));
  });
});

test('CIT-102 migração: o down limpo remove tabela e coluna e o up seguinte as recria', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    await aplicarMigracoes(url, 'down', 1);
    assert.equal(await temTabela(pool), false);
    assert.equal(await temColuna(pool), false);
    await aplicarMigracoes(url, 'up', 1);
    assert.ok(await temTabela(pool));
    assert.ok(await temColuna(pool));
  });
});
