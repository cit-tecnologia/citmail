// CIT-79 CA1 (banco): migração `1796700000000_inadimplencia.sql`: GRANT por coluna em `conta_titular` e nas tabelas
// novas, CHECK de um sentido da suspensão, vocabulários e guarda do down, contra bancos temporários. Dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { aplicarMigracoes, criarBancoTemporario, removerBancoTemporario } from './auxiliares.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-79' };
const T = '2026-11-30T03:00:00.000Z';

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

async function semearConta(admin, { estado = 'ativa' } = {}) {
  const { pedidoId, clienteId, assinaturaContasId } = await semearPedido(admin, { estado: 'ativo' });
  const { rows } = await admin.query(
    "INSERT INTO conta_titular (cliente_id, email, estado) VALUES ($1, 'titular@exemplo-cliente.test', $2) RETURNING id",
    [clienteId, estado],
  );
  return { pedidoId, clienteId, assinaturaId: assinaturaContasId, contaId: rows[0].id };
}

async function semearPendencia(executor, { assinaturaId, contaId, cobranca = 'pay_venc_0001' }) {
  const { rows } = await executor.query(
    `INSERT INTO inadimplencia_cobranca (cobranca_asaas_id, assinatura_id, conta_titular_id, tipo, vencimento)
     VALUES ($1, $2, $3, 'contas', '2026-11-20') RETURNING id`,
    [cobranca, assinaturaId, contaId],
  );
  return rows[0].id;
}

test('CIT-79 CA1: o papel da aplicação grava suspensa_em e motivo_suspensao, mas não email (42501)', TAG, async () => {
  const { contaId } = await semearConta(banco.admin);
  await assert.doesNotReject(banco.app.query(
    "UPDATE conta_titular SET estado = 'suspensa', suspensa_em = $2::timestamptz, motivo_suspensao = 'inadimplencia' WHERE id = $1",
    [contaId, T],
  ));
  assert.equal(await codigoDeErro(banco.app.query(
    "UPDATE conta_titular SET email = 'outro@exemplo-cliente.test' WHERE id = $1", [contaId],
  )), '42501');
  await assert.doesNotReject(banco.app.query(
    "UPDATE conta_titular SET estado = 'ativa', suspensa_em = NULL, motivo_suspensao = NULL WHERE id = $1", [contaId],
  ), 'voltar a ativa zerando as duas colunas no mesmo UPDATE');
});

test('CIT-79 CA1: CHECK de um sentido: data ou motivo fora de suspensa → 23514; suspensa sem data aceita', TAG, async () => {
  const { contaId } = await semearConta(banco.admin);
  assert.equal(await codigoDeErro(banco.app.query(
    'UPDATE conta_titular SET suspensa_em = $2::timestamptz WHERE id = $1', [contaId, T],
  )), '23514');
  assert.equal(await codigoDeErro(banco.app.query(
    "UPDATE conta_titular SET motivo_suspensao = 'inadimplencia' WHERE id = $1", [contaId],
  )), '23514');
  await assert.doesNotReject(banco.app.query("UPDATE conta_titular SET estado = 'suspensa' WHERE id = $1", [contaId]));
  await banco.app.query(
    "UPDATE conta_titular SET suspensa_em = $2::timestamptz, motivo_suspensao = 'inadimplencia' WHERE id = $1", [contaId, T],
  );
  assert.equal(await codigoDeErro(banco.app.query("UPDATE conta_titular SET estado = 'ativa' WHERE id = $1", [contaId])), '23514');
});

test('CIT-79 CA1: inadimplencia_cobranca: INSERT de 5 colunas e UPDATE de situacao aceitos; cobranca_asaas_id não (42501)', TAG, async () => {
  const conta = await semearConta(banco.admin);
  const id = await semearPendencia(banco.app, conta);
  await assert.doesNotReject(banco.app.query(
    `UPDATE inadimplencia_cobranca SET situacao = 'quitada', motivo_resolucao = 'paga', resolvida_em = $2::timestamptz,
            conferida_em = $2::timestamptz, vencimento = '2026-11-21' WHERE id = $1`,
    [id, T],
  ));
  assert.equal(await codigoDeErro(banco.app.query(
    "UPDATE inadimplencia_cobranca SET cobranca_asaas_id = 'pay_outra' WHERE id = $1", [id],
  )), '42501');
  assert.equal(await codigoDeErro(banco.app.query('DELETE FROM inadimplencia_cobranca WHERE id = $1', [id])), '42501');
  assert.equal(await codigoDeErro(semearPendencia(banco.app, conta)), '23505', 'cobranca_asaas_id duplicado');
});

test('CIT-79 CA1: vocabulários e coerências de inadimplencia_cobranca e inadimplencia_conta (23514)', TAG, async () => {
  const conta = await semearConta(banco.admin);
  const id = await semearPendencia(banco.app, conta);
  const pendencia = (atribuicao) => banco.app.query(`UPDATE inadimplencia_cobranca SET ${atribuicao} WHERE id = $1`, [id]);
  assert.equal(await codigoDeErro(pendencia("situacao = 'paga', motivo_resolucao = 'paga', resolvida_em = now()")), '23514');
  assert.equal(await codigoDeErro(pendencia("situacao = 'quitada', motivo_resolucao = 'estornada', resolvida_em = now()")), '23514');
  assert.equal(await codigoDeErro(pendencia("situacao = 'quitada', motivo_resolucao = 'paga'")), '23514', 'quitada sem resolvida_em');
  assert.equal(await codigoDeErro(pendencia("situacao = 'quitada', resolvida_em = now()")), '23514', 'quitada sem motivo');
  assert.equal(await codigoDeErro(banco.app.query(
    `INSERT INTO inadimplencia_cobranca (cobranca_asaas_id, assinatura_id, conta_titular_id, tipo, vencimento)
     VALUES ('pay-com-hifen', $1, $2, 'contas', '2026-11-20')`, [conta.assinaturaId, conta.contaId],
  )), '23514');
  for (const motivo of ['paga', 'removida', 'assinatura_cancelada', 'conta_cancelada', 'pedido_inativo']) {
    await assert.doesNotReject(pendencia(`situacao = 'descartada', motivo_resolucao = '${motivo}', resolvida_em = now()`), motivo);
  }

  await banco.app.query('INSERT INTO inadimplencia_conta (conta_titular_id) VALUES ($1)', [conta.contaId]);
  const marca = (atribuicao) => banco.app.query(`UPDATE inadimplencia_conta SET ${atribuicao} WHERE conta_titular_id = $1`, [conta.contaId]);
  assert.equal(await codigoDeErro(marca("caixa_alvo = 'disabled'")), '23514', 'caixa_alvo sem put_enviado_em');
  assert.equal(await codigoDeErro(marca("caixa_alvo = 'blocked', put_enviado_em = now()")), '23514');
  assert.equal(await codigoDeErro(marca("falha_codigo = 'sem_licenca', falha_em = now()")), '23514');
  assert.equal(await codigoDeErro(marca("falha_codigo = 'esgotado'")), '23514', 'falha_codigo sem falha_em');
  for (const codigo of ['caixa_inexistente', 'config_invalida', 'resposta_invalida', 'recusado', 'dados_invalidos', 'esgotado']) {
    await assert.doesNotReject(marca(`falha_codigo = '${codigo}', falha_em = now()`), codigo);
  }
  await assert.doesNotReject(marca(
    "cobranca_suspensao = 'pay_venc_0001', caixa_alvo = 'active', put_enviado_em = now(), incerto_em = now(), tentada_em = now(), conferida_em = now()",
  ));
  assert.equal(await codigoDeErro(banco.app.query(
    'UPDATE inadimplencia_conta SET conta_titular_id = conta_titular_id WHERE conta_titular_id = $1', [conta.contaId],
  )), '42501');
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

const tabelasNovas = async (pool) => (await pool.query(
  "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name IN ('inadimplencia_cobranca', 'inadimplencia_conta')",
)).rows[0].n;
const temCheck = async (pool) => (await pool.query(
  "SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'conta_titular_suspensao_coerente'",
)).rows[0].n === 1;

async function downRecusado(url) {
  await assert.rejects(aplicarMigracoes(url, 'down', 2), (erro) => {
    assert.match(erro.message, /inadimplencia: down recusado/);
    assert.equal(erro.code, 'P0001');
    return true;
  });
}

test('CIT-79 CA1: o down é recusado (P0001) com pendência, com estado da conta ou com suspensa_em preenchido', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    const conta = await semearConta(pool);
    const id = await semearPendencia(pool, conta);
    await downRecusado(url);
    await pool.query('DELETE FROM inadimplencia_cobranca WHERE id = $1', [id]);

    await pool.query('INSERT INTO inadimplencia_conta (conta_titular_id) VALUES ($1)', [conta.contaId]);
    await downRecusado(url);
    await pool.query('DELETE FROM inadimplencia_conta');

    await pool.query(
      "UPDATE conta_titular SET estado = 'suspensa', suspensa_em = $2::timestamptz, motivo_suspensao = 'inadimplencia' WHERE id = $1",
      [conta.contaId, T],
    );
    await downRecusado(url);
    assert.equal(await tabelasNovas(pool), 2);
    assert.ok(await temCheck(pool));
  });
});

test('CIT-79 CA1: o down limpo remove tabelas e CHECK, o da 74 continua funcionando e o up recria', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    await semearConta(pool, { estado: 'suspensa' });
    await aplicarMigracoes(url, 'down', 2);
    assert.equal(await tabelasNovas(pool), 0);
    assert.equal(await temCheck(pool), false);
    await assert.doesNotReject(aplicarMigracoes(url, 'down', 1), 'down da dns-verificacao (CIT-74)');
    await aplicarMigracoes(url, 'up', 2);
    assert.equal(await tabelasNovas(pool), 2);
    assert.ok(await temCheck(pool));
  });
});
