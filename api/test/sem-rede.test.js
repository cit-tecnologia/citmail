// CIT-74 CA2 (guarda): com `--import ./test/sem-rede.js`, as 6 formas de consulta DNS falham com
// `ERR_REDE_BLOQUEADA`, sem sair da máquina; `lookup` do loopback e o Postgres em 127.0.0.1 seguem funcionando.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns, { lookup } from 'node:dns';
import { resolveMx } from 'node:dns/promises';
import { Client } from 'pg';
import { urlAdminTeste } from './auxiliares.js';

const TAG = { tag: '@CIT-74' };
const NOME = 'exemplo.com.br';
const comCallback = (fn) => new Promise((resolve, reject) => fn((erro, valor) => (erro ? reject(erro) : resolve(valor))));
const bloqueado = (erro) => erro?.code === 'ERR_REDE_BLOQUEADA';

const FORMAS = {
  "new dns.Resolver().resolve(nome, 'MX', cb)": () => comCallback((cb) => new dns.Resolver().resolve(NOME, 'MX', cb)),
  'dns.promises.resolveTxt': () => dns.promises.resolveTxt(NOME),
  'dns.resolve4 (callback)': () => comCallback((cb) => dns.resolve4(NOME, cb)),
  'new dns.promises.Resolver().resolveMx': () => new dns.promises.Resolver().resolveMx(NOME),
  "import { lookup } from 'node:dns'": () => comCallback((cb) => lookup(NOME, cb)),
  "import { resolveMx } from 'node:dns/promises'": () => resolveMx(NOME),
};

for (const [forma, consultar] of Object.entries(FORMAS)) {
  test(`CIT-74 CA2: sem-rede bloqueia ${forma}`, TAG, async () => {
    const inicio = Date.now();
    await assert.rejects(consultar(), bloqueado);
    assert.ok(Date.now() - inicio < 1000);
  });
}

test('CIT-74 CA2: sem-rede libera o lookup de localhost e o Postgres no loopback', TAG, async () => {
  const endereco = await comCallback((cb) => dns.lookup('localhost', cb));
  assert.ok(['127.0.0.1', '::1'].includes(endereco));
  assert.ok(['127.0.0.1', '::1'].includes((await dns.promises.lookup('localhost')).address));
  const cliente = new Client({ connectionString: urlAdminTeste() });
  await cliente.connect();
  try {
    assert.equal((await cliente.query('SELECT 1 AS um')).rows[0].um, 1);
  } finally {
    await cliente.end();
  }
});
