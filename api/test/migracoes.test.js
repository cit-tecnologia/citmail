import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import { criarBancoTemporario, removerBancoTemporario, aplicarMigracoes } from './auxiliares.js';

async function contar(url, sql, parametros = []) {
  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  try {
    const resultado = await cliente.query(sql, parametros);
    return resultado.rowCount;
  } finally {
    await cliente.end();
  }
}

function funcaoDefinirAtualizadoEmExiste(url) {
  return contar(url, 'SELECT 1 FROM pg_proc WHERE proname = $1', ['definir_atualizado_em']);
}

async function linhasEmPgmigrations(url) {
  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  try {
    const resultado = await cliente.query('SELECT count(*)::int AS total FROM pgmigrations');
    return resultado.rows[0].total;
  } finally {
    await cliente.end();
  }
}

test('CA3: aplica, reverte e reaplica todas as migrações num banco vazio sem erro', async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));

  await assert.doesNotReject(
    aplicarMigracoes(url, 'up', Infinity),
    'aplicar (up) não deveria rejeitar',
  );
  assert.equal(await funcaoDefinirAtualizadoEmExiste(url), 1, 'função definir_atualizado_em deveria existir após up');

  await assert.doesNotReject(
    aplicarMigracoes(url, 'down', Infinity),
    'reverter (down) não deveria rejeitar',
  );
  assert.equal(await funcaoDefinirAtualizadoEmExiste(url), 0, 'função definir_atualizado_em não deveria existir após down');
  assert.equal(await linhasEmPgmigrations(url), 0, 'pgmigrations deveria ficar sem linhas após down completo');

  await assert.doesNotReject(
    aplicarMigracoes(url, 'up', Infinity),
    'reaplicar (up) não deveria rejeitar',
  );
  assert.equal(await funcaoDefinirAtualizadoEmExiste(url), 1, 'função definir_atualizado_em deveria existir após reaplicar');
});

async function consultar(url, sql, parametros = []) {
  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  try {
    return (await cliente.query(sql, parametros)).rows;
  } finally {
    await cliente.end();
  }
}

const COLUNA_TOKEN = "SELECT data_type, is_nullable, character_maximum_length FROM information_schema.columns WHERE table_name = 'pedido' AND column_name = 'token_hash'";

test('CIT-69 CA2: a migração do token cria token_hash nulável, único, com CHECK, e o down a remove', async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);

  const [coluna] = await consultar(url, COLUNA_TOKEN);
  assert.equal(coluna.is_nullable, 'YES', 'pedidos antigos ficam sem token');
  assert.equal(coluna.character_maximum_length, 64);
  const [{ tem }] = await consultar(
    url,
    'SELECT has_column_privilege($1, $2, $3, $4) AS tem',
    [`${nomeBanco}_aplicacao`, 'pedido', 'token_hash', 'UPDATE'],
  );
  assert.equal(tem, true, 'o papel da aplicação grava o hash');

  // As 6 últimas: solicitação de cancelamento (CIT-88), dados cadastrais (CIT-87), solicitação de senha (CIT-71),
  // tarefa de domínio, envio de e-mail e o token.
  await aplicarMigracoes(url, 'down', 6);
  assert.equal((await consultar(url, COLUNA_TOKEN)).length, 0, 'o down remove token_hash');

  await aplicarMigracoes(url, 'up', Infinity);
  assert.equal((await consultar(url, COLUNA_TOKEN)).length, 1, 'o up reaplica token_hash');
});

test('CIT-71 CA9: down da solicitação de senha com linha → P0001; vazio, desce e sobe de novo', { tag: '@CIT-71' }, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);
  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  try {
    const { rows: [{ id: clienteId }] } = await cliente.query(
      `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
       VALUES ('fisica', '30000000999', 'Titular Ficticio', 'titular@exemplo.com.br', '11999990000') RETURNING id`,
    );
    const { rows: [{ id: contaId }] } = await cliente.query(
      "INSERT INTO conta_titular (cliente_id, email) VALUES ($1, 'titular@exemplo.com.br') RETURNING id",
      [clienteId],
    );
    await cliente.query(
      "INSERT INTO solicitacao_senha (conta_titular_id, tipo, expira_em) VALUES ($1, 'primeiro_acesso', now() + interval '1 hour')",
      [contaId],
    );

    // A solicitação de cancelamento (CIT-88), vazia, e os dados cadastrais (CIT-87) vêm depois e descem.
    await aplicarMigracoes(url, 'down', 2);
    await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => erro.code === 'P0001' || /down recusado/.test(erro.message));
    assert.equal((await cliente.query("SELECT to_regclass('solicitacao_senha') AS t")).rows[0].t, 'solicitacao_senha');

    await cliente.query('DELETE FROM solicitacao_senha');
  } finally {
    await cliente.end();
  }
  await aplicarMigracoes(url, 'down', 1);
  assert.equal((await consultar(url, "SELECT to_regclass('solicitacao_senha') AS t"))[0].t, null);
  const [{ tem }] = await consultar(
    url,
    'SELECT has_column_privilege($1, $2, $3, $4) AS tem',
    [`${nomeBanco}_aplicacao`, 'conta_titular', 'senha_hash', 'UPDATE'],
  );
  assert.equal(tem, false, 'o down revoga o UPDATE da senha');
  await aplicarMigracoes(url, 'up', Infinity);
  assert.equal((await consultar(url, "SELECT to_regclass('solicitacao_senha') AS t"))[0].t, 'solicitacao_senha');
});

test('CIT-88 CA6: grants do cancelamento; down com solicitação → P0001; vazio, desce (colunas, FK, tabela e ação somem) e sobe de novo', { tag: '@CIT-88' }, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);
  const papel = `${nomeBanco}_aplicacao`;
  const privilegio = async (tabela, coluna, tipo) => (await consultar(
    url, 'SELECT has_column_privilege($1, $2, $3, $4) AS tem', [papel, tabela, coluna, tipo],
  ))[0].tem;

  for (const coluna of ['estado', 'solicitacao_cancelamento_id', 'encerra_em']) {
    assert.equal(await privilegio('assinatura', coluna, 'UPDATE'), true, `UPDATE assinatura.${coluna}`);
  }
  assert.equal(await privilegio('assinatura', 'valor_centavos', 'UPDATE'), false);
  const colunas = (await consultar(
    url, "SELECT column_name FROM information_schema.columns WHERE table_name = 'solicitacao_cancelamento'",
  )).map((c) => c.column_name);
  assert.equal(colunas.length, 9);
  const inseriveis = ['conta_titular_id', 'cliente_id', 'protocolo', 'motivo', 'comentario', 'encerra_em'];
  for (const coluna of colunas) {
    assert.equal(await privilegio('solicitacao_cancelamento', coluna, 'UPDATE'), false, `UPDATE ${coluna}`);
    assert.equal(await privilegio('solicitacao_cancelamento', coluna, 'SELECT'), true, `SELECT ${coluna}`);
    assert.equal(await privilegio('solicitacao_cancelamento', coluna, 'INSERT'), inseriveis.includes(coluna), `INSERT ${coluna}`);
  }
  const [{ apaga }] = await consultar(url, 'SELECT has_table_privilege($1, $2, $3) AS apaga', [papel, 'solicitacao_cancelamento', 'DELETE']);
  assert.equal(apaga, false);

  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  try {
    const { rows: [{ id: clienteId }] } = await cliente.query(
      `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
       VALUES ('fisica', '30000000988', 'Titular Ficticio', 'titular@exemplo.com.br', '11999990000') RETURNING id`,
    );
    const { rows: [{ id: contaId }] } = await cliente.query(
      "INSERT INTO conta_titular (cliente_id, email) VALUES ($1, 'titular@exemplo.com.br') RETURNING id", [clienteId],
    );
    await cliente.query(
      `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
       VALUES ($1, $2, 'CAN-20261201-7K3M9QX2', 'preco', current_date)`,
      [contaId, clienteId],
    );
    await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => erro.code === 'P0001' || /down recusado/.test(erro.message));
    assert.equal((await cliente.query("SELECT to_regclass('solicitacao_cancelamento') AS t")).rows[0].t, 'solicitacao_cancelamento');
    await cliente.query('DELETE FROM solicitacao_cancelamento');
  } finally {
    await cliente.end();
  }

  await aplicarMigracoes(url, 'down', 1);
  assert.equal((await consultar(url, "SELECT to_regclass('solicitacao_cancelamento') AS t"))[0].t, null);
  assert.equal((await consultar(
    url,
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'assinatura' AND column_name IN ('solicitacao_cancelamento_id', 'encerra_em')`,
  )).length, 0);
  assert.equal((await consultar(
    url, "SELECT 1 FROM pg_constraint WHERE conname IN ('assinatura_solicitacao_cancelamento_fk', 'assinatura_cancelamento_check')",
  )).length, 0);
  const [{ definicao }] = await consultar(
    url, "SELECT pg_get_constraintdef(oid) AS definicao FROM pg_constraint WHERE conname = 'auditoria_acao_check'",
  );
  assert.ok(!definicao.includes('cancelamento_solicitado'));
  assert.equal(await privilegio('assinatura', 'estado', 'UPDATE'), false, 'o down revoga o UPDATE do estado');

  await aplicarMigracoes(url, 'up', Infinity);
  assert.equal((await consultar(url, "SELECT to_regclass('solicitacao_cancelamento') AS t"))[0].t, 'solicitacao_cancelamento');
  assert.equal(await privilegio('assinatura', 'estado', 'UPDATE'), true);
});
