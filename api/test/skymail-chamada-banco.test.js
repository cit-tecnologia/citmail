// CIT-67, CA2, CA6 e CA7: log de chamadas da Skymail (`skymail_chamada`) no PostgreSQL de teste:
// uma linha por requisição HTTP gravada pelo papel da aplicação, nenhum segredo no banco, no pino
// nem nos erros, e tabela só de inclusão. O adaptador grava pelo pool que conecta como
// `<banco>_aplicacao` (SET ROLE na conexão), como em produção.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Pool } from 'pg';
import { criarLogger } from '../src/log.js';
import { OPERACOES } from '../src/skymail/vocabulario.js';
import { criarBancoTemporario, removerBancoTemporario, aplicarMigracoes, criarCapturaDeLog } from './auxiliares.js';
import { criarStubSkymail } from './stub-skymail.js';
import {
  ACCOUNTTYPE, CHAVE_BASE64, CHAVE_TEXTO, DOMINIO, ENDERECO, JTI_1, SEGREDO_LOG, SEGREDO_LOG_BYTES, SENHA, SENHA_CAIXA, USUARIO,
  contexto, criarAdaptadorDeTeste, criarPoolFalso, erroDe,
} from './skymail-fixtures.js';

const TAG = { tag: '@CIT-67' };
let stub;

before(async () => {
  stub = await criarStubSkymail({ chavePrivada: CHAVE_BASE64 });
});
after(() => stub.fechar());
beforeEach(() => stub.limpar());

async function criarBancoMigrado() {
  const { nomeBanco, url } = await criarBancoTemporario();
  try {
    await aplicarMigracoes(url);
  } catch (erro) {
    await removerBancoTemporario(nomeBanco);
    throw erro;
  }
  const dono = new Pool({ connectionString: url, max: 2 });
  const aplicacao = new Pool({ connectionString: url, max: 2, options: `-c role=${nomeBanco}_aplicacao` });
  return {
    dono,
    aplicacao,
    url,
    papel: `${nomeBanco}_aplicacao`,
    async fechar() {
      await aplicacao.end();
      await dono.end();
      await removerBancoTemporario(nomeBanco);
    },
  };
}

// A gravação pode terminar depois da resposta da operação: espera até haver `total` linhas.
async function esperarLinhas(pool, total) {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await pool.query('SELECT * FROM skymail_chamada ORDER BY id');
    if (rows.length >= total) return rows;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return (await pool.query('SELECT * FROM skymail_chamada ORDER BY id')).rows;
}

const hmacDoEndereco = (endereco) => createHmac('sha256', SEGREDO_LOG_BYTES).update(endereco).digest('hex');

const LINHA_VALIDA = [
  'obterCaixa', 'GET', 'GET /mailbox/{m}', 'caixa', DOMINIO, 'a'.repeat(64), 200, 'sucesso', null, 12, 1, 'req-1',
];
const INSERT_VALIDO = `INSERT INTO skymail_chamada
  (operacao, metodo, rota_modelo, recurso_tipo, recurso_ref, caixa_hmac, http_status, resultado, erro_tipo, duracao_ms, tentativa, correlacao_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`;

// CA2 -----------------------------------------------------------------------------------------

test('CA2: obterCaixa em sessão nova grava 2 linhas, login e operação, com a mesma correlação', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  stub.semearCaixa({ endereco: ENDERECO });
  const { adaptador } = criarAdaptadorDeTeste(stub, { pool: banco.aplicacao });
  await adaptador.obterCaixa({ endereco: ENDERECO }, contexto('req-abc'));

  const [login, leitura, ...resto] = await esperarLinhas(banco.dono, 2);
  assert.equal(resto.length, 0);
  assert.equal(login.operacao, 'login');
  assert.equal(login.recurso_tipo, 'sessao');
  assert.equal(login.recurso_ref, null);
  assert.equal(login.correlacao_id, 'req-abc');
  assert.equal(leitura.operacao, 'obterCaixa');
  assert.equal(leitura.correlacao_id, 'req-abc');
});

test('CA2: a linha da operação traz rota modelo, recurso, HMAC do endereço, status e resultado', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  stub.semearCaixa({ endereco: ENDERECO });
  const { adaptador } = criarAdaptadorDeTeste(stub, { pool: banco.aplicacao });
  await adaptador.obterCaixa({ endereco: 'Caixa-Marcador@Exemplo.COM.br' }, contexto('req-abc'));

  const [, leitura] = await esperarLinhas(banco.dono, 2);
  assert.equal(leitura.metodo, 'GET');
  assert.equal(leitura.rota_modelo, 'GET /mailbox/{m}');
  assert.equal(leitura.recurso_tipo, 'caixa');
  assert.equal(leitura.recurso_ref, DOMINIO);
  assert.match(leitura.caixa_hmac, /^[0-9a-f]{64}$/);
  assert.equal(leitura.caixa_hmac, hmacDoEndereco(ENDERECO));
  assert.equal(leitura.http_status, 200);
  assert.equal(leitura.resultado, 'sucesso');
  assert.equal(leitura.erro_tipo, null);
  assert.equal(leitura.tentativa, 1);
  assert.ok(Number.isInteger(leitura.duracao_ms) && leitura.duracao_ms >= 0);
});

test('CA2: 404 grava falha com erro_tipo nao_encontrado', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  const { adaptador } = criarAdaptadorDeTeste(stub, { pool: banco.aplicacao });
  await adaptador.obterCaixa({ endereco: ENDERECO }, contexto('req-404')).catch(() => {});

  const [, leitura] = await esperarLinhas(banco.dono, 2);
  assert.equal(leitura.http_status, 404);
  assert.equal(leitura.resultado, 'falha');
  assert.equal(leitura.erro_tipo, 'nao_encontrado');
});

test('CA2: timeout grava http_status nulo e erro_tipo timeout', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  stub.definir('GET /mailbox/{m}', { semResposta: true });
  const { adaptador } = criarAdaptadorDeTeste(stub, { pool: banco.aplicacao });
  await adaptador.obterCaixa({ endereco: ENDERECO }, contexto('req-timeout')).catch(() => {});

  const [, leitura] = await esperarLinhas(banco.dono, 2);
  assert.equal(leitura.http_status, null);
  assert.equal(leitura.resultado, 'falha');
  assert.equal(leitura.erro_tipo, 'timeout');
});

test('CA2: cada tentativa após 429 grava uma linha', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  stub.semearCaixa({ endereco: ENDERECO });
  stub.definir('GET /mailbox/{m}', ({ n }) => (n === 1 ? { status: 429, limiteReset: 1 } : undefined));
  const { adaptador } = criarAdaptadorDeTeste(stub, { pool: banco.aplicacao });
  await adaptador.obterCaixa({ endereco: ENDERECO }, contexto('req-429'));

  const linhas = await esperarLinhas(banco.dono, 3);
  assert.deepEqual(linhas.map((l) => l.http_status), [200, 429, 200]);
  assert.deepEqual(linhas.slice(1).map((l) => l.tentativa), [1, 2]);
});

test('CA2: correlacaoId com 200 caracteres grava a linha com 128', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  stub.semearCaixa({ endereco: ENDERECO });
  const { adaptador } = criarAdaptadorDeTeste(stub, { pool: banco.aplicacao });
  await adaptador.obterCaixa({ endereco: ENDERECO }, contexto('c'.repeat(200)));
  const linhas = await esperarLinhas(banco.dono, 2);
  assert.equal(linhas.length, 2);
  for (const linha of linhas) assert.equal(linha.correlacao_id, 'c'.repeat(128));
});

// CA6 -----------------------------------------------------------------------------------------

test('CA6: nenhum segredo no log, no pino nem nos erros', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'debug', stream: captura.stream });
  const { adaptador } = criarAdaptadorDeTeste(stub, { pool: banco.aplicacao });
  const mensagens = [];

  await adaptador.criarCaixa({ endereco: ENDERECO, senha: SENHA_CAIXA, accounttype: ACCOUNTTYPE }, contexto('req-6', log));
  await adaptador.trocarSenha({ endereco: ENDERECO, senha: SENHA_CAIXA }, contexto('req-6', log));
  mensagens.push((await erroDe(adaptador.obterCaixa({ endereco: 'sem-arroba' }, contexto('req-6', log)))).message);
  stub.definir('GET /mailbox/{m}', { status: 500 });
  mensagens.push((await erroDe(adaptador.obterCaixa({ endereco: ENDERECO }, contexto('req-6', log)))).message);

  // Falha de gravação: o `log.error` também não pode carregar segredo.
  const comFalha = criarAdaptadorDeTeste(stub, { pool: criarPoolFalso({ falhar: true }) });
  stub.definir('GET /mailbox/{m}', undefined);
  await comFalha.adaptador.obterCaixa({ endereco: ENDERECO }, contexto('req-6', log)).catch((erro) => mensagens.push(erro.message));

  const jwt = stub.chamadas.find((c) => c.cabecalhos.authorization)?.cabecalhos.authorization.replace(/^bearer /i, '');
  assert.ok(jwt, 'o stub deveria ter recebido um JWT');
  const linhas = await esperarLinhas(banco.dono, 4);
  const tabela = JSON.stringify((await banco.dono.query('SELECT row_to_json(c) AS linha FROM skymail_chamada c')).rows);
  const texto = [tabela, captura.texto(), ...mensagens].join('\n');
  assert.ok(linhas.length >= 4);
  const segredos = {
    usuario: USUARIO, senha: SENHA, 'chave (texto)': CHAVE_TEXTO, 'chave (base64)': CHAVE_BASE64, jti: JTI_1, jwt,
    'senha da caixa': SENHA_CAIXA, endereco: 'caixa-marcador', 'segredo do log': SEGREDO_LOG, 'segredo do log (decodificado)': SEGREDO_LOG_BYTES.toString(),
  };
  for (const [nome, valor] of Object.entries(segredos)) assert.ok(!texto.includes(valor), `vazou ${nome}`);
});

// CA7 -----------------------------------------------------------------------------------------

test('CA7: o papel da aplicação insere e lê as linhas', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  await banco.aplicacao.query(INSERT_VALIDO, LINHA_VALIDA);
  const { rows } = await banco.aplicacao.query('SELECT count(*)::int AS total FROM skymail_chamada');
  assert.equal(rows[0].total, 1);
});

for (const sql of ["UPDATE skymail_chamada SET resultado = 'falha'", 'DELETE FROM skymail_chamada', 'TRUNCATE skymail_chamada']) {
  test(`CA7: ${sql.split(' ')[0]} falha com P0001 até para o dono e a linha segue igual`, TAG, async (t) => {
    const banco = await criarBancoMigrado();
    t.after(() => banco.fechar());
    await banco.aplicacao.query(INSERT_VALIDO, LINHA_VALIDA);
    const [original] = (await banco.dono.query('SELECT * FROM skymail_chamada')).rows;
    await assert.rejects(banco.dono.query(sql), { code: 'P0001' });
    assert.deepStrictEqual((await banco.dono.query('SELECT * FROM skymail_chamada')).rows, [original]);
  });
}

for (const coluna of ['id', 'ocorrido_em']) {
  test(`CA7: INSERT da aplicação com a coluna ${coluna} falha com 42501`, TAG, async (t) => {
    const banco = await criarBancoMigrado();
    t.after(() => banco.fechar());
    const valor = coluna === 'id' ? '1' : 'now()';
    await assert.rejects(
      banco.aplicacao.query(`INSERT INTO skymail_chamada (${coluna}, operacao, metodo, rota_modelo, recurso_tipo, resultado, duracao_ms, tentativa, correlacao_id)
        OVERRIDING SYSTEM VALUE VALUES (${valor}, 'login', 'POST', 'POST /auth/login', 'sessao', 'sucesso', 1, 1, 'req')`),
      { code: '42501' },
    );
  });
}

test('CA7: o papel da aplicação tem SELECT e não tem UPDATE, DELETE nem TRUNCATE', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  const esperado = { SELECT: true, UPDATE: false, DELETE: false, TRUNCATE: false };
  for (const [privilegio, valor] of Object.entries(esperado)) {
    const { rows } = await banco.dono.query('SELECT has_table_privilege($1, $2, $3) AS tem', [banco.papel, 'skymail_chamada', privilegio]);
    assert.equal(rows[0].tem, valor, privilegio);
  }
});

test('CA7: operacao fora do vocabulário viola o CHECK (23514)', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  await assert.rejects(banco.aplicacao.query(INSERT_VALIDO, ['compra', ...LINHA_VALIDA.slice(1)]), { code: '23514' });
});

test('CA7: o vocabulário de vocabulario.js é igual à lista do CHECK de operacao', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  const { rows } = await banco.dono.query(
    `SELECT pg_get_constraintdef(oid) AS definicao FROM pg_constraint
      WHERE conrelid = 'skymail_chamada'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%operacao%'`,
  );
  assert.equal(rows.length, 1);
  const doBanco = [...rows[0].definicao.matchAll(/'([A-Za-z]+)'::text/g)].map((m) => m[1]).sort();
  assert.deepEqual(doBanco, [...OPERACOES].sort());
  assert.equal(OPERACOES.length, 17);
  assert.ok(OPERACOES.includes('login'));
});

test('CA7: o down recusa quando a tabela tem linhas e a tabela segue intacta', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  await banco.aplicacao.query(INSERT_VALIDO, LINHA_VALIDA);
  // `down 3`: as migrações `dns-dominio` (CIT-333) e `provisionamento` (CIT-68), sem dado delas, saem antes da testada.
  await assert.rejects(aplicarMigracoes(banco.url, 'down', 10), /skymail_chamada/);
  const { rows } = await banco.dono.query('SELECT count(*)::int AS total FROM skymail_chamada');
  assert.equal(rows[0].total, 1);
});

test('CA7: o down com a tabela vazia remove a tabela', TAG, async (t) => {
  const banco = await criarBancoMigrado();
  t.after(() => banco.fechar());
  await aplicarMigracoes(banco.url, 'down', 10);
  const { rows } = await banco.dono.query("SELECT to_regclass('public.skymail_chamada') IS NULL AS sem_tabela");
  assert.equal(rows[0].sem_tabela, true);
});
