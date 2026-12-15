// CIT-100 (banco): tabela `cupom` e colunas `cupom_id` / `primeira_fatura_contas_centavos` do pedido
// (migração `1797200000000_cupom.sql`) e `buscarSituacaoCupom` (D2, D3), contra um banco temporário migrado.
// A consulta roda com o papel `<banco>_aplicacao` (só SELECT em `cupom`). Códigos fictícios.
// Contrato assumido: `buscarSituacaoCupom(executor, codigoNormalizado, { travar })` devolve
// `{ cupom: { id, codigo, tipo, valor } }` ou `{ motivo: 'inexistente' | 'expirado' | 'esgotado' }`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { criarBancoTemporario, removerBancoTemporario, aplicarMigracoes } from './auxiliares.js';
import { buscarSituacaoCupom } from '../src/precos/cupom.js';

const TAG = { tag: '@CIT-100' };

let banco;
let admin;
let app;
let contador = 0;

before(async () => {
  const { nomeBanco, url } = await criarBancoTemporario();
  try {
    await aplicarMigracoes(url);
  } catch (erro) {
    await removerBancoTemporario(nomeBanco);
    throw erro;
  }
  banco = { nomeBanco, url };
  admin = new Pool({ connectionString: url, max: 3 });
  app = new Pool({ connectionString: url, max: 3, options: `-c role=${nomeBanco}_aplicacao` });
});

after(async () => {
  await app.end();
  await admin.end();
  await removerBancoTemporario(banco.nomeBanco);
});

async function codigoDeErro(promessa) {
  try {
    await promessa;
  } catch (erro) {
    return erro.code;
  }
  return undefined;
}

function proximo() {
  contador += 1;
  return contador;
}

async function inserirCupom({ codigo, tipo = 'percentual', valor = 30, validoAte = null, limite = null, ativo = true } = {}) {
  const cod = codigo ?? `TESTE-${String(proximo()).padStart(4, '0')}`;
  const { rows } = await admin.query(
    `INSERT INTO cupom (codigo, tipo, valor, valido_ate, limite_usos, ativo)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, codigo`,
    [cod, tipo, valor, validoAte, limite, ativo]
  );
  return rows[0];
}

async function inserirCliente() {
  const { rows } = await admin.query(
    `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
     VALUES ('fisica', $1, 'Fulana de Teste', 'fulana@exemplo.test', '11999990000') RETURNING id`,
    [String(30000000000 + proximo())]
  );
  return rows[0].id;
}

// Pedido com cupom (ou sem); estado e `criando_desde` combinam.
async function inserirPedido({ cupomId = null, primeira = null, estado = 'aguardando_pagamento', dias = 0 } = {}) {
  const clienteId = await inserirCliente();
  const { rows } = await admin.query(
    `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, criando_desde, falha_motivo, ciclo, itens,
                         total_centavos, versao_tabela_precos, contato_nome, contato_email, contato_telefone,
                         aceite_em, versao_termos, versao_privacidade, ip_aceite, cupom_id, primeira_fatura_contas_centavos, criado_em)
     VALUES ($1, $2, repeat('a', 64), $3, CASE WHEN $3 = 'criando' THEN now() END,
             CASE WHEN $3 = 'falhou_na_criacao' THEN 'motivo_ficticio' END, 'mensal', '{}'::jsonb, 2000, '2026-12-15.1',
             'Fulana de Teste', 'fulana@exemplo.test', '11999990000', now(), '0.1', 'p1', '127.0.0.1', $4, $5, now() - $6 * interval '1 day')
     RETURNING id`,
    [clienteId, randomUUID(), estado, cupomId, primeira, dias]
  );
  return rows[0].id;
}

const situacao = (codigo, opcoes) => buscarSituacaoCupom(app, codigo, opcoes);

// ---------------------------------------------------------------------------
// CA2: motivos
// ---------------------------------------------------------------------------

test('CA2: código que não existe responde motivo inexistente', TAG, async () => {
  assert.deepEqual(await situacao('NAOEXISTE'), { motivo: 'inexistente' });
});

test('CA2: cupom inativo responde motivo inexistente', TAG, async () => {
  const { codigo } = await inserirCupom({ ativo: false });
  assert.deepEqual(await situacao(codigo), { motivo: 'inexistente' });
});

test('CA2: cupom com valido_ate no passado responde motivo expirado', TAG, async () => {
  const { codigo } = await inserirCupom({ validoAte: new Date(Date.now() - 60_000) });
  assert.deepEqual(await situacao(codigo), { motivo: 'expirado' });
});

test('CA2: cupom com valido_ate no futuro e sem limite devolve o cupom', TAG, async () => {
  const { id, codigo } = await inserirCupom({ validoAte: new Date(Date.now() + 3_600_000), tipo: 'fixo', valor: 500 });
  assert.deepEqual(await situacao(codigo), { cupom: { id, codigo, tipo: 'fixo', valor: 500 } });
});

test('CA2: cupom de limite 1 já usado por um pedido responde motivo esgotado', TAG, async () => {
  const { id, codigo } = await inserirCupom({ limite: 1 });
  await inserirPedido({ cupomId: id, primeira: 1646 });
  assert.deepEqual(await situacao(codigo), { motivo: 'esgotado' });
});

test('CA2: cupom de limite 2 com 1 uso ainda devolve o cupom', TAG, async () => {
  const { id, codigo } = await inserirCupom({ limite: 2 });
  await inserirPedido({ cupomId: id, primeira: 1646 });
  assert.equal((await situacao(codigo)).cupom?.id, id);
});

for (const estado of ['falhou_na_criacao', 'expirado']) {
  test(`CA2: pedido ${estado} não conta como uso do cupom`, TAG, async () => {
    const { id, codigo } = await inserirCupom({ limite: 1 });
    await inserirPedido({ cupomId: id, primeira: 1646, estado });
    assert.equal((await situacao(codigo)).cupom?.id, id);
  });
}

for (const estado of ['criando', 'aguardando_pagamento', 'pago', 'ativo', 'cancelado']) {
  test(`CA2: pedido ${estado} conta como uso do cupom`, TAG, async () => {
    const { id, codigo } = await inserirCupom({ limite: 1 });
    await inserirPedido({ cupomId: id, primeira: 1646, estado });
    assert.deepEqual(await situacao(codigo), { motivo: 'esgotado' });
  });
}

test('uso: aguardando_pagamento há mais de 7 dias não segura o uso; há 6 dias, ou já pago, segura', TAG, async () => {
  for (const [estado, dias, esperado] of [
    ['aguardando_pagamento', 8, undefined], ['aguardando_pagamento', 6, 'esgotado'], ['pago', 8, 'esgotado'], ['criando', 8, 'esgotado'],
  ]) {
    const { id, codigo } = await inserirCupom({ limite: 1 });
    await inserirPedido({ cupomId: id, primeira: 1646, estado, dias });
    assert.equal((await situacao(codigo)).motivo, esperado, `${estado} há ${dias} dias`);
  }
});

test('uso por cliente: com documento, o 2º uso do mesmo cliente é nao_permitido; outro documento passa', TAG, async () => {
  const { id, codigo } = await inserirCupom();
  for (const [estado, motivo] of [['falhou_na_criacao', undefined], ['expirado', undefined], ['cancelado', 'nao_permitido']]) {
    const pedidoId = await inserirPedido({ cupomId: id, primeira: 1646, estado });
    const { rows: [{ documento }] } = await admin.query(
      'SELECT c.documento FROM cliente c JOIN pedido p ON p.cliente_id = c.id WHERE p.id = $1', [pedidoId]
    );
    assert.equal((await situacao(codigo, { documento })).motivo, motivo, estado);
  }
  assert.equal((await situacao(codigo, { documento: '39999999999' })).cupom?.id, id);
});

test('CA3: a trava é tomada também no cupom sem limite de usos', TAG, async () => {
  const { codigo } = await inserirCupom();
  const cliente = await app.connect();
  try {
    await cliente.query('BEGIN');
    await buscarSituacaoCupom(cliente, codigo, { travar: true });
    const { rows } = await cliente.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()");
    assert.equal(rows[0].n, 1);
  } finally {
    await cliente.query('ROLLBACK');
    cliente.release();
  }
});

test('migração: o down é recusado (P0001) com pedido que usou cupom e passa sem ele', TAG, async () => {
  const temporario = await criarBancoTemporario();
  const pool = new Pool({ connectionString: temporario.url, max: 1 });
  try {
    await aplicarMigracoes(temporario.url);
    const { rows: [cupom] } = await pool.query("INSERT INTO cupom (codigo, tipo, valor) VALUES ('TESTE-DOWN', 'fixo', 500) RETURNING id");
    const { rows: [cliente] } = await pool.query(
      `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
       VALUES ('fisica', '30000000000', 'Fulana de Teste', 'fulana@exemplo.test', '11999990000') RETURNING id`
    );
    await pool.query(
      `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, ciclo, itens, total_centavos, versao_tabela_precos,
                           contato_nome, contato_email, contato_telefone, aceite_em, versao_termos, versao_privacidade, ip_aceite,
                           cupom_id, primeira_fatura_contas_centavos)
       VALUES ($1, $2, repeat('a', 64), 'pago', 'mensal', '{}'::jsonb, 2000, 'v', 'Fulana de Teste', 'fulana@exemplo.test',
               '11999990000', now(), '0.1', 'p1', '127.0.0.1', $3, 1646)`,
      [cliente.id, randomUUID(), cupom.id]
    );
    await assert.rejects(aplicarMigracoes(temporario.url, 'down', 1), (erro) => erro.code === 'P0001' || /down recusado/.test(erro.message));
    assert.equal((await pool.query("SELECT to_regclass('cupom')::text AS t")).rows[0].t, 'cupom');
    await pool.query('DELETE FROM pedido');
    await aplicarMigracoes(temporario.url, 'down', 1);
    const { rows } = await pool.query(
      `SELECT to_regclass('cupom')::text AS t,
              (SELECT count(*)::int FROM information_schema.columns
                WHERE column_name IN ('cupom_id', 'primeira_fatura_contas_centavos', 'cobranca_com_cupom_id')) AS colunas`
    );
    assert.deepEqual(rows[0], { t: null, colunas: 0 });
  } finally {
    await pool.end();
    await removerBancoTemporario(temporario.nomeBanco);
  }
});

test('CA2: o expirado vale antes do esgotado quando os dois ocorrem', TAG, async () => {
  const { id, codigo } = await inserirCupom({ limite: 1, validoAte: new Date(Date.now() - 60_000) });
  await inserirPedido({ cupomId: id, primeira: 1646 });
  assert.deepEqual(await situacao(codigo), { motivo: 'expirado' });
});

// ---------------------------------------------------------------------------
// D3: a trava consultiva não exige privilégio de escrita
// ---------------------------------------------------------------------------

test('CA3: com travar, dentro de uma transação, o papel da aplicação consulta sem UPDATE em cupom e a trava cai no COMMIT', TAG, async () => {
  const { id, codigo } = await inserirCupom({ limite: 1 });
  const cliente = await app.connect();
  try {
    await cliente.query('BEGIN');
    assert.equal((await buscarSituacaoCupom(cliente, codigo, { travar: true })).cupom?.id, id);
    const { rows } = await admin.query(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"
    );
    assert.ok(rows[0].n >= 1, 'a trava consultiva fica tomada durante a transação');
    await cliente.query('COMMIT');
  } finally {
    cliente.release();
  }
  const { rows } = await admin.query(
    "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"
  );
  assert.equal(rows[0].n, 0, 'a trava é liberada no COMMIT');
});

test('CA3: a 2ª transação com travar espera a 1ª terminar e vê o uso já gravado (esgotado)', TAG, async () => {
  const { id, codigo } = await inserirCupom({ limite: 1 });
  const a = await app.connect();
  const b = await app.connect();
  try {
    await a.query('BEGIN');
    assert.equal((await buscarSituacaoCupom(a, codigo, { travar: true })).cupom?.id, id);
    await b.query('BEGIN');
    const segunda = buscarSituacaoCupom(b, codigo, { travar: true });
    let terminou = false;
    segunda.then(() => { terminou = true; });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(terminou, false, 'a 2ª consulta espera a trava');
    // a 1ª grava o pedido com o cupom e confirma
    const clienteId = await inserirCliente();
    await a.query(
      `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, criando_desde, ciclo, itens, total_centavos,
                           versao_tabela_precos, contato_nome, contato_email, contato_telefone, aceite_em, versao_termos,
                           versao_privacidade, ip_aceite, cupom_id, primeira_fatura_contas_centavos)
       VALUES ($1, $2, repeat('a', 64), 'criando', now(), 'mensal', '{}'::jsonb, 2000, '2026-12-15.1', 'Fulana de Teste',
               'fulana@exemplo.test', '11999990000', now(), '0.1', 'p1', '127.0.0.1', $3, 1646)`,
      [clienteId, randomUUID(), id]
    );
    await a.query('COMMIT');
    assert.deepEqual(await segunda, { motivo: 'esgotado' });
    await b.query('ROLLBACK');
  } finally {
    a.release();
    b.release();
  }
});

// ---------------------------------------------------------------------------
// D2: CHECKs e privilégios
// ---------------------------------------------------------------------------

test('CA0: código fora de ^[A-Z0-9_-]{8,32}$ é recusado pelo CHECK (23514)', TAG, async () => {
  for (const codigo of ['minusculo', 'CURTO-7', 'A'.repeat(33), 'COM ESPACO']) {
    assert.equal(await codigoDeErro(inserirCupom({ codigo })), '23514', codigo);
  }
});

test('CA0: código repetido é recusado pela UNIQUE (23505)', TAG, async () => {
  const { codigo } = await inserirCupom();
  assert.equal(await codigoDeErro(inserirCupom({ codigo })), '23505');
});

test('CA1: percentual de 0, 91 ou 100 é recusado pelo CHECK (23514); 1 e 90 passam', TAG, async () => {
  for (const valor of [0, 91, 100]) {
    assert.equal(await codigoDeErro(inserirCupom({ tipo: 'percentual', valor })), '23514', String(valor));
  }
  await inserirCupom({ tipo: 'percentual', valor: 1 });
  await inserirCupom({ tipo: 'percentual', valor: 90 });
});

test('CA1: tipo fora de percentual e fixo, valor ≤ 0 e limite_usos ≤ 0 são recusados (23514)', TAG, async () => {
  assert.equal(await codigoDeErro(inserirCupom({ tipo: 'brinde' })), '23514');
  assert.equal(await codigoDeErro(inserirCupom({ tipo: 'fixo', valor: 0 })), '23514');
  assert.equal(await codigoDeErro(inserirCupom({ limite: 0 })), '23514');
});

test('CA3: primeira_fatura_contas_centavos abaixo de 500 é recusada pelo CHECK (23514)', TAG, async () => {
  const { id } = await inserirCupom();
  assert.equal(await codigoDeErro(inserirPedido({ cupomId: id, primeira: 499 })), '23514');
});

test('CA3: cupom_id sem primeira fatura, e primeira fatura sem cupom_id, são recusados (23514)', TAG, async () => {
  const { id } = await inserirCupom();
  assert.equal(await codigoDeErro(inserirPedido({ cupomId: id, primeira: null })), '23514');
  assert.equal(await codigoDeErro(inserirPedido({ cupomId: null, primeira: 1646 })), '23514');
});

test('CA3: cupom_id de cupom que não existe é recusado pela FK (23503)', TAG, async () => {
  assert.equal(await codigoDeErro(inserirPedido({ cupomId: randomUUID(), primeira: 1646 })), '23503');
});

async function privilegioDeColuna(tabela, coluna, tipo) {
  const { rows } = await admin.query('SELECT has_column_privilege($1, $2, $3, $4) AS ok', [
    `${banco.nomeBanco}_aplicacao`, tabela, coluna, tipo,
  ]);
  return rows[0].ok;
}

async function privilegioDeTabela(tabela, tipo) {
  const { rows } = await admin.query('SELECT has_table_privilege($1, $2, $3) AS ok', [
    `${banco.nomeBanco}_aplicacao`, tabela, tipo,
  ]);
  return rows[0].ok;
}

test('CA3: o papel <banco>_aplicacao só tem SELECT em cupom (sem INSERT, UPDATE nem DELETE)', TAG, async () => {
  assert.equal(await privilegioDeTabela('cupom', 'SELECT'), true);
  for (const tipo of ['INSERT', 'UPDATE', 'DELETE']) {
    assert.equal(await privilegioDeTabela('cupom', tipo), false, tipo);
  }
});

test('CA3: o papel <banco>_aplicacao insere as 2 colunas novas do pedido, mas não as atualiza', TAG, async () => {
  for (const coluna of ['cupom_id', 'primeira_fatura_contas_centavos']) {
    assert.equal(await privilegioDeColuna('pedido', coluna, 'SELECT'), true, `SELECT ${coluna}`);
    assert.equal(await privilegioDeColuna('pedido', coluna, 'INSERT'), true, `INSERT ${coluna}`);
    assert.equal(await privilegioDeColuna('pedido', coluna, 'UPDATE'), false, `UPDATE ${coluna}`);
  }
});

test('CA3: o papel <banco>_aplicacao não consegue cadastrar cupom (42501)', TAG, async () => {
  assert.equal(
    await codigoDeErro(app.query("INSERT INTO cupom (codigo, tipo, valor) VALUES ('INVASOR1', 'fixo', 500)")),
    '42501'
  );
});

test('CA0: a migração não cadastra nenhum cupom (repositório público)', TAG, async () => {
  const { nomeBanco, url } = await criarBancoTemporario();
  try {
    await aplicarMigracoes(url);
    const pool = new Pool({ connectionString: url, max: 1 });
    try {
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM cupom');
      assert.equal(rows[0].n, 0);
    } finally {
      await pool.end();
    }
  } finally {
    await removerBancoTemporario(nomeBanco);
  }
});
