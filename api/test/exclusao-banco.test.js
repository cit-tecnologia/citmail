// CIT-101 CA7 (banco): migração `1796800000000_solicitacao-exclusao.sql`: GRANT por coluna em `solicitacao_exclusao`,
// CHECKs, trigger de transição (só `aberta → recusada`), índice parcial, ações novas no CHECK da auditoria e guarda do
// down, contra bancos temporários. Dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { ACOES } from '../src/auditoria/vocabulario.js';
import { aplicarMigracoes, criarBancoTemporario, removerBancoTemporario } from './auxiliares.js';
import { criarBancoWebhook, semearCliente } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-101' };
const PROTOCOLO = 'EXC-20261214-0A1B2C3D';
const PROTOCOLO_2 = 'EXC-20261214-7K3M9QX2';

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

let contas = 0;

async function semearConta(admin) {
  const clienteId = await semearCliente(admin);
  const email = contas++ === 0 ? 'titular@exemplo.com.br' : `titular${contas}@exemplo.com.br`;
  const { rows } = await admin.query(
    "INSERT INTO conta_titular (cliente_id, email, estado) VALUES ($1, $2, 'ativa') RETURNING id",
    [clienteId, email],
  );
  return { clienteId, contaId: rows[0].id };
}

// Como a rota: `cliente_id` lido de `conta_titular`, nunca da sessão.
async function solicitar(executor, contaId, protocolo = PROTOCOLO) {
  const { rows } = await executor.query(
    `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo)
     SELECT id, cliente_id, $2 FROM conta_titular WHERE id = $1 RETURNING id`,
    [contaId, protocolo],
  );
  return rows[0].id;
}

const recusar = (executor, id) => executor.query(
  "UPDATE solicitacao_exclusao SET estado = 'recusada', decidido_em = now(), decidido_por = 'operador.cit' WHERE id = $1",
  [id],
);

test('CIT-101 CA7: o papel da aplicação insere conta, cliente e protocolo; a linha nasce aberta e sem decisão', TAG, async () => {
  const { clienteId, contaId } = await semearConta(banco.admin);
  const id = await solicitar(banco.app, contaId);
  const { rows: [linha] } = await banco.admin.query('SELECT * FROM solicitacao_exclusao WHERE id = $1', [id]);
  assert.equal(linha.conta_titular_id, contaId);
  assert.equal(linha.cliente_id, clienteId);
  assert.equal(linha.protocolo, PROTOCOLO);
  assert.equal(linha.estado, 'aberta');
  assert.equal(linha.decidido_em, null);
  assert.equal(linha.decidido_por, null);
  assert.ok(linha.solicitado_em instanceof Date);
});

test('CIT-101 CA7: papel da aplicação sem DELETE e sem UPDATE de conta, cliente, protocolo e solicitado_em (42501)', TAG, async () => {
  const { contaId } = await semearConta(banco.admin);
  const outra = await semearConta(banco.admin);
  const id = await solicitar(banco.app, contaId);
  assert.equal(await codigoDeErro(banco.app.query('DELETE FROM solicitacao_exclusao WHERE id = $1', [id])), '42501');
  for (const [atribuicao, parametro] of [
    ['conta_titular_id = $2', outra.contaId],
    ['cliente_id = $2', outra.clienteId],
    ['protocolo = $2', PROTOCOLO_2],
    ['solicitado_em = $2::timestamptz', '2026-12-01T03:00:00.000Z'],
  ]) {
    assert.equal(await codigoDeErro(banco.app.query(
      `UPDATE solicitacao_exclusao SET ${atribuicao} WHERE id = $1`, [id, parametro],
    )), '42501', atribuicao);
  }
  assert.equal(await codigoDeErro(banco.app.query(
    "INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, estado) VALUES ($1, $2, $3, 'recusada')",
    [outra.contaId, outra.clienteId, PROTOCOLO_2],
  )), '42501', 'INSERT de estado');
});

// O trigger (BEFORE UPDATE) recusa antes do CHECK qualquer UPDATE que não seja `aberta → recusada`; os CHECKs de
// estado e de coerência da decisão são conferidos pelo INSERT do dono (sem grant para o papel da aplicação).
test('CIT-101 CA7: estado fora do vocabulário (inclusive aprovada), aberta com decisão e protocolo inválido → 23514', TAG, async () => {
  const { clienteId, contaId } = await semearConta(banco.admin);
  const inserir = (estado, decididoEm, decididoPor, protocolo = PROTOCOLO) => banco.admin.query(
    `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, estado, decidido_em, decidido_por)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $6)`,
    [contaId, clienteId, protocolo, estado, decididoEm, decididoPor],
  );
  const T = '2026-12-14T15:00:00.000Z';
  for (const estado of ['aprovada', 'executada', 'efetivada']) {
    assert.equal(await codigoDeErro(inserir(estado, T, 'operador')), '23514', estado);
  }
  assert.equal(await codigoDeErro(inserir('aberta', T, null)), '23514', 'aberta com decidido_em');
  assert.equal(await codigoDeErro(inserir('aberta', null, 'operador')), '23514', 'aberta com decidido_por');
  assert.equal(await codigoDeErro(inserir('recusada', null, null)), '23514', 'recusada sem decisão');
  assert.equal(await codigoDeErro(inserir('recusada', T, null)), '23514', 'recusada sem decidido_por');
  assert.equal(await codigoDeErro(inserir('recusada', T, 'op@exemplo.com.br')), '23514', 'decidido_por com @');
  for (const protocolo of ['CAN-20261214-0A1B2C3D', 'EXC-20261214-0A1B2C3I', 'EXC-2026121-0A1B2C3D']) {
    assert.equal(await codigoDeErro(solicitar(banco.app, contaId, protocolo)), '23514', protocolo);
  }
  await assert.doesNotReject(inserir('recusada', T, 'operador.cit'), 'recusada coerente');

  const id = await solicitar(banco.app, contaId, PROTOCOLO_2);
  assert.equal(await codigoDeErro(banco.app.query(
    "UPDATE solicitacao_exclusao SET estado = 'aprovada', decidido_em = now(), decidido_por = 'operador' WHERE id = $1", [id],
  )), 'P0001', 'aberta → aprovada pelo papel da aplicação: o trigger recusa');
  assert.equal(await codigoDeErro(banco.app.query(
    'UPDATE solicitacao_exclusao SET decidido_em = now() WHERE id = $1', [id],
  )), 'P0001', 'decisão sem mudar o estado');
  assert.equal(await codigoDeErro(banco.app.query(
    "UPDATE solicitacao_exclusao SET estado = 'recusada' WHERE id = $1", [id],
  )), '23514', 'aberta → recusada sem decisão: passa o trigger e para no CHECK');
});

test('CIT-101 CA7: aberta → recusada aceita; recusada → aberta e mudar a decisão de recusada → P0001 (trigger)', TAG, async () => {
  const { contaId } = await semearConta(banco.admin);
  const id = await solicitar(banco.app, contaId);
  await assert.doesNotReject(recusar(banco.app, id));
  assert.equal(await codigoDeErro(banco.app.query(
    "UPDATE solicitacao_exclusao SET estado = 'aberta', decidido_em = NULL, decidido_por = NULL WHERE estado = 'recusada'",
  )), 'P0001');
  assert.equal(await codigoDeErro(banco.app.query(
    "UPDATE solicitacao_exclusao SET decidido_por = 'outro' WHERE estado = 'recusada'",
  )), 'P0001');
  assert.equal(await codigoDeErro(banco.app.query(
    "UPDATE solicitacao_exclusao SET decidido_em = now() WHERE estado = 'recusada'",
  )), 'P0001');
  assert.equal(await codigoDeErro(banco.app.query(
    "UPDATE solicitacao_exclusao SET estado = 'recusada' WHERE estado = 'recusada'",
  )), 'P0001', 'recusada → recusada');
});

test('CIT-101 CA7: uma solicitação viva por conta (23505); depois de recusada, novo pedido é aceito', TAG, async () => {
  const { contaId } = await semearConta(banco.admin);
  const id = await solicitar(banco.app, contaId);
  assert.equal(await codigoDeErro(solicitar(banco.app, contaId, PROTOCOLO_2)), '23505');
  await recusar(banco.app, id);
  await assert.doesNotReject(solicitar(banco.app, contaId, PROTOCOLO_2));
  const outra = await semearConta(banco.admin);
  assert.equal(await codigoDeErro(solicitar(banco.app, outra.contaId, PROTOCOLO)), '23505', 'protocolo duplicado');
});

test('CIT-101 CA7: o CHECK da auditoria lista as 19 ações de vocabulario.js e recusa ação fora dele (23514)', TAG, async () => {
  const { rows: [{ definicao }] } = await banco.admin.query(
    "SELECT pg_get_constraintdef(oid) AS definicao FROM pg_constraint WHERE conname = 'auditoria_acao_check'",
  );
  const doBanco = [...definicao.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
  assert.equal(ACOES.length, 19);
  assert.deepEqual(doBanco, [...ACOES].sort());
  const inserir = (acao) => banco.admin.query(
    `INSERT INTO auditoria (autor_tipo, autor_id, acao, alvo_tipo, alvo_id, resultado, ip, detalhes)
     VALUES ('cliente', '1', $1, 'conta', '1', 'sucesso', '127.0.0.1', '{}'::jsonb)`,
    [acao],
  );
  await assert.doesNotReject(inserir('exclusao_solicitada'));
  assert.equal(await codigoDeErro(inserir('exclusao_aprovada')), '23514');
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
  "SELECT to_regclass('solicitacao_exclusao') IS NOT NULL AS tem",
)).rows[0].tem;
const temFuncao = async (pool) => (await pool.query(
  "SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'solicitacao_exclusao_transicao'",
)).rows[0].n === 1;
const definicaoAcoes = async (pool) => (await pool.query(
  "SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'auditoria_acao_check'",
)).rows[0].d;

async function downRecusado(url) {
  await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => {
    assert.match(erro.message, /solicitações de exclusão com registros: down recusado/);
    assert.equal(erro.code, 'P0001');
    return true;
  });
}

const INSERT_AUDITORIA = `INSERT INTO auditoria (autor_tipo, autor_id, acao, alvo_tipo, alvo_id, resultado, ip, detalhes)
  VALUES ('equipe', 'operador', $1, 'conta', '1', 'sucesso', '127.0.0.1', '{}'::jsonb)`;

// A auditoria não aceita DELETE: cada ação nova recusa o down num banco próprio.
test('CIT-101 CA7: o down é recusado (P0001) com solicitação e, depois de apagá-la, com auditoria exclusao_solicitada', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    const { contaId } = await semearConta(pool);
    await solicitar(pool, contaId);
    await downRecusado(url);
    assert.ok(await temTabela(pool));
    await pool.query('DELETE FROM solicitacao_exclusao');

    await pool.query(INSERT_AUDITORIA, ['exclusao_solicitada']);
    await downRecusado(url);
    assert.ok(await temTabela(pool));
  });
});

test('CIT-101 CA7: o down é recusado (P0001) com auditoria exclusao_recusada', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    await pool.query(INSERT_AUDITORIA, ['exclusao_recusada']);
    await downRecusado(url);
    assert.ok(await temTabela(pool));
  });
});

test('CIT-101 CA7: up/down/up: o down limpo remove tabela e função e restaura as 17 ações; o up recria', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    await aplicarMigracoes(url, 'down', 1);
    assert.equal(await temTabela(pool), false);
    assert.equal(await temFuncao(pool), false);
    const acoes = await definicaoAcoes(pool);
    assert.ok(!acoes.includes("'exclusao_solicitada'") && !acoes.includes("'exclusao_recusada'"));
    assert.ok(acoes.includes("'pedido_expirado'"), 'as ações anteriores continuam aceitas');
    assert.equal(await codigoDeErro(pool.query(INSERT_AUDITORIA, ['exclusao_solicitada'])), '23514');

    await aplicarMigracoes(url, 'up', 1);
    assert.ok(await temTabela(pool));
    assert.ok(await temFuncao(pool));
    assert.equal(await codigoDeErro(pool.query(INSERT_AUDITORIA, ['exclusao_recusada'])), undefined);
  });
});
