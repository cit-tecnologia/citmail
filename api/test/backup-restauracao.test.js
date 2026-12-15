// CIT-95 CA7: restauração testada de ponta a ponta. Cria um banco temporário migrado e semeado, roda o
// `backup.sh` real e restaura com o `restaurar.sh` real num banco novo e vazio. Os binários do PostgreSQL
// rodam na imagem `postgres:17-alpine` por wrappers `docker run --rm -i --network host`; por isso dump,
// conferência e restauração passam sempre por stdin/stdout (sem volume). Sem `skip`: sem docker, falha.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Pool } from 'pg';
import {
  aplicarMigracoes, criarBancoTemporario, removerBancoTemporario, semearContaPainel, semearEnvio,
  semearPedidoPainel, semearSolicitacao, urlAdminTeste,
} from './auxiliares.js';

const dirDeploy = fileURLToPath(new URL('../deploy/homologacao/', import.meta.url));
const BACKUP = `${dirDeploy}backup.sh`;
const RESTAURAR = `${dirDeploy}restaurar.sh`;
const IMAGEM = 'postgres:17-alpine';
const NOME_DUMP = /^citmail-[a-z0-9_]+-\d{4}-\d{2}-\d{2}T\d{6}Z\.dump$/;
const TABELAS = `
  SELECT table_schema, table_name FROM information_schema.tables
   WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
   ORDER BY table_schema, table_name`;

const temporarios = [];
let origem;
let destino;
let poolOrigem;
let poolDestino;
let login; // login de migração, dono do banco e do schema, como na VPS

const chaveTabela = (t) => `${t.table_schema}.${t.table_name}`;

function exigirDocker() {
  const r = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(
    r.status, 0,
    `docker indisponível: o teste de restauração (CIT-95 CA7) precisa de docker e da imagem ${IMAGEM}. ${r.stderr ?? r.error ?? ''}`,
  );
}

// Diretório de outro dispositivo que o de backup (o `SHOW data_directory` do container não existe no host).
function dirDeOutroDispositivo(dirBackup) {
  const alvo = statSync(dirBackup).dev;
  for (const candidato of ['/dev/shm', '/proc']) {
    if (!existsSync(candidato)) continue;
    const dir = candidato === '/dev/shm' ? mkdtempSync(join(candidato, 'cit95-dados-')) : candidato;
    if (candidato === '/dev/shm') temporarios.push(dir);
    if (statSync(dir).dev !== alvo) return dir;
  }
  assert.fail('o diretório de backup (os.tmpdir()) está no mesmo dispositivo de /dev/shm e de /proc: o CA2 do backup.sh barraria o teste');
}

function criarWrappers(dir) {
  const { hostname, port, username, password } = new URL(urlAdminTeste());
  const ambiente = [`-e PGHOST=${hostname}`, `-e PGPORT=${port || 5432}`, `-e PGUSER=${decodeURIComponent(username || 'postgres')}`];
  if (password) ambiente.push(`-e PGPASSWORD='${decodeURIComponent(password)}'`);
  mkdirSync(dir);
  for (const bin of ['pg_dump', 'pg_restore', 'psql']) {
    writeFileSync(
      join(dir, bin),
      `#!/bin/bash\nexec docker run --rm -i --network host ${ambiente.join(' ')} ${IMAGEM} ${bin} "$@"\n`,
    );
    chmodSync(join(dir, bin), 0o755);
  }
}

function rodarScript(script, args, extras) {
  const env = { ...process.env, ...extras };
  delete env.INVOCATION_ID;
  delete env.SUDO_USER;
  const r = spawnSync('env', ['-u', 'INVOCATION_ID', '-u', 'SUDO_USER', 'bash', script, ...args], {
    env, encoding: 'utf8', timeout: 240_000,
  });
  return { codigo: r.status, saida: `${r.stdout}${r.stderr}` };
}

async function contagens(pool) {
  const { rows } = await pool.query(TABELAS);
  const resultado = {};
  for (const t of rows) {
    const { rows: [c] } = await pool.query(`SELECT count(*)::int AS n FROM "${t.table_schema}"."${t.table_name}"`);
    resultado[chaveTabela(t)] = c.n;
  }
  return resultado;
}

// Ambiente do restaurar.sh: binários nos wrappers do docker, URL do servidor sem usuário e o login de migração em
// PGUSER (trust no banco de teste; na VPS, a senha vem de PGPASSFILE, nunca da linha de comando).
function ambienteRestauracao(extras = {}) {
  const url = new URL(origem.url);
  url.username = '';
  url.password = '';
  return {
    PATH: `${wrappers}:${process.env.PATH}`,
    CITMAIL_BACKUP_PG_BIN: wrappers,
    CITMAIL_BACKUP_URL: url.toString(),
    PGUSER: login,
    ...extras,
  };
}

const PROPRIETARIOS = `
  SELECT n.nspname AS esquema, c.relname AS nome, c.relkind::text AS tipo, pg_get_userbyid(c.relowner) AS dono
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
   UNION ALL
  SELECT n.nspname, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', 'f', pg_get_userbyid(p.proowner)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
   ORDER BY 1, 2, 3`;
const GRANTS = `
  SELECT n.nspname AS esquema, c.relname AS nome, NULL AS coluna, c.relacl::text AS acl
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND c.relacl IS NOT NULL
   UNION ALL
  SELECT n.nspname, c.relname, a.attname, a.attacl::text
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND a.attacl IS NOT NULL
   UNION ALL
  SELECT n.nspname, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', NULL, p.proacl::text
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.proacl IS NOT NULL
   ORDER BY 1, 2, 3`;
const GATILHOS = `
  SELECT c.relname AS tabela, t.tgname AS gatilho, pg_get_triggerdef(t.oid) AS definicao
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE NOT t.tgisinternal AND n.nspname NOT IN ('pg_catalog', 'information_schema')
   ORDER BY 1, 2`;

let arquivo;
let duracaoMs;
let raiz;
let dirBackup;
let wrappers;

before(async () => {
  exigirDocker();
  raiz = mkdtempSync(join(tmpdir(), 'cit95-restauracao-'));
  temporarios.push(raiz);
  dirBackup = join(raiz, 'backups');
  mkdirSync(dirBackup, { mode: 0o700 });
  chmodSync(dirBackup, 0o700);
  wrappers = join(raiz, 'bin');
  criarWrappers(wrappers);

  origem = await criarBancoTemporario();
  // Como na VPS (roteiro, item 6): login de migração dono do banco, sem superusuário nem CREATEROLE, e o papel
  // `<banco>_aplicacao` criado antes da 1ª migração, com os grants que as migrações concedem a ele.
  login = `${origem.nomeBanco}_migr`;
  const admin = new Client({ connectionString: urlAdminTeste() });
  await admin.connect();
  try {
    await admin.query(`CREATE ROLE "${login}" LOGIN`);
    await admin.query(`CREATE ROLE "${origem.nomeBanco}_aplicacao" NOLOGIN`);
    await admin.query(`ALTER DATABASE "${origem.nomeBanco}" OWNER TO "${login}"`);
  } finally {
    await admin.end();
  }
  const urlMigracao = new URL(origem.url);
  urlMigracao.username = login;
  await aplicarMigracoes(urlMigracao.toString());
  poolOrigem = new Pool({ connectionString: origem.url });
  const { clienteId, contaId } = await semearContaPainel(poolOrigem, { email: 'titular-restauracao@exemplo.com.br', senha: 'Senha-Ficticia-1' });
  await semearContaPainel(poolOrigem, { email: 'segunda-restauracao@exemplo.com.br', senha: 'Senha-Ficticia-2' });
  await semearPedidoPainel(poolOrigem, {
    clienteId,
    dominios: [{ nome: 'exemplo-restauracao.com.br' }],
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_ficticia_restauracao' }],
  });
  const solicitacaoId = await semearSolicitacao(poolOrigem, { contaId });
  await semearEnvio(poolOrigem, { solicitacaoId });
});

after(async () => {
  // O destino sai antes da origem: os grants do destino referenciam os papéis `<origem>_aplicacao`/`_retencao`,
  // que `removerBancoTemporario(origem)` derruba.
  await poolDestino?.end().catch(() => {});
  await poolOrigem?.end().catch(() => {});
  if (destino) await removerBancoTemporario(destino.nomeBanco);
  if (origem) await removerBancoTemporario(origem.nomeBanco);
  if (login) {
    const admin = new Client({ connectionString: urlAdminTeste() });
    await admin.connect();
    try {
      await admin.query(`DROP ROLE IF EXISTS "${login}"`);
    } finally {
      await admin.end();
    }
  }
  for (const dir of temporarios) rmSync(dir, { recursive: true, force: true });
});

test('CIT-95 CA7: o backup.sh real gera o dump do banco migrado e semeado', () => {
  const dados = dirDeOutroDispositivo(dirBackup);
  const r = rodarScript(BACKUP, [], {
    PATH: `${wrappers}:${process.env.PATH}`,
    CITMAIL_BACKUP_BANCO: origem.nomeBanco,
    CITMAIL_BACKUP_DIR: dirBackup,
    CITMAIL_BACKUP_PG_BIN: wrappers,
    CITMAIL_BACKUP_URL: origem.url,
    CITMAIL_BACKUP_DATA_DIR: dados,
  });
  assert.equal(r.codigo, 0, r.saida);
  const nomes = readdirSync(dirBackup);
  assert.equal(nomes.length, 1, nomes.join(','));
  assert.match(nomes[0], NOME_DUMP);
  assert.ok(nomes[0].startsWith(`citmail-${origem.nomeBanco}-`), nomes[0]);
  assert.ok(statSync(join(dirBackup, nomes[0])).size > 0);
  arquivo = join(dirBackup, nomes[0]);
});

test('CIT-95 CA7: o restaurar.sh real restaura o dump num banco novo e vazio', async (t) => {
  assert.ok(arquivo, 'depende do dump gerado no teste anterior');
  destino = { nomeBanco: `${origem.nomeBanco}_restaurado` };
  const admin = new Client({ connectionString: urlAdminTeste() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${destino.nomeBanco}" OWNER "${login}"`);
  } finally {
    await admin.end();
  }
  const inicio = Date.now();
  const r = rodarScript(RESTAURAR, [arquivo, destino.nomeBanco], {
    ...ambienteRestauracao(),
  });
  duracaoMs = Date.now() - inicio;
  t.diagnostic(`restauração concluída em ${(duracaoMs / 1000).toFixed(1)} s`);
  console.log(`CIT-95 CA7: restauração concluída em ${(duracaoMs / 1000).toFixed(1)} s`);
  assert.equal(r.codigo, 0, r.saida);
  const url = new URL(origem.url);
  url.pathname = `/${destino.nomeBanco}`;
  poolDestino = new Pool({ connectionString: url.toString() });
});

test('CIT-95 CA7: origem e destino têm o mesmo conjunto de tabelas, com pgmigrations', async () => {
  assert.ok(poolDestino, 'depende da restauração do teste anterior');
  const daOrigem = (await poolOrigem.query(TABELAS)).rows.map(chaveTabela);
  const doDestino = (await poolDestino.query(TABELAS)).rows.map(chaveTabela);
  assert.ok(daOrigem.includes('public.pgmigrations'));
  assert.ok(daOrigem.length > 5, `esperava várias tabelas, vieram ${daOrigem.length}`);
  assert.deepEqual(doDestino, daOrigem);
});

test('CIT-95 CA7: cada tabela tem o mesmo count(*) na origem e no destino', async () => {
  assert.ok(poolDestino, 'depende da restauração do teste anterior');
  const daOrigem = await contagens(poolOrigem);
  const doDestino = await contagens(poolDestino);
  assert.deepEqual(doDestino, daOrigem);
});

test('CIT-95 CA7: ao menos 5 tabelas de domínio restauradas têm dados', async () => {
  assert.ok(poolDestino, 'depende da restauração do teste anterior');
  const doDestino = await contagens(poolDestino);
  const comDados = Object.entries(doDestino).filter(([nome, n]) => n > 0 && nome !== 'public.pgmigrations');
  assert.ok(comDados.length >= 5, `só ${comDados.length} tabelas de domínio com dados: ${comDados.map(([n]) => n).join(', ')}`);
});

test('CIT-95 CA7: o restaurar.sh recusa destino que já tem tabelas (código 5) e não altera nada', async () => {
  assert.ok(poolDestino && arquivo, 'depende da restauração anterior');
  const antes = await contagens(poolDestino);
  const r = rodarScript(RESTAURAR, [arquivo, destino.nomeBanco], {
    ...ambienteRestauracao(),
  });
  assert.equal(r.codigo, 5, r.saida);
  assert.deepEqual(await contagens(poolDestino), antes);
});

test('CIT-95 CA7: o restaurar.sh recusa nome de banco fora de ^[a-z0-9_]{1,53}$', () => {
  assert.ok(arquivo, 'depende do dump gerado');
  const r = rodarScript(RESTAURAR, [arquivo, 'Banco-Invalido;drop'], {
    ...ambienteRestauracao(),
  });
  assert.notEqual(r.codigo, 0, r.saida);
});

test('CIT-95 CA7: o restaurar.sh recusa arquivo fora do padrão de nome', () => {
  const r = rodarScript(RESTAURAR, [join(raiz, 'qualquer-coisa.sql'), 'banco_inexistente_ficticio'], {
    ...ambienteRestauracao(),
  });
  assert.notEqual(r.codigo, 0, r.saida);
});

test('CIT-95 CA7: os donos de tabelas, sequências e funções são os mesmos na origem e no destino (o login de migração)', async () => {
  assert.ok(poolDestino, 'depende da restauração do teste anterior');
  const daOrigem = (await poolOrigem.query(PROPRIETARIOS)).rows;
  const doDestino = (await poolDestino.query(PROPRIETARIOS)).rows;
  assert.ok(daOrigem.length > 5);
  assert.ok(daOrigem.every((l) => l.dono === login), 'a origem deveria ter tudo do login de migração');
  assert.deepEqual(doDestino, daOrigem);
});

test('CIT-95 CA7: os grants (tabela, coluna e função) são os mesmos na origem e no destino e incluem o papel da aplicação', async () => {
  assert.ok(poolDestino, 'depende da restauração do teste anterior');
  const daOrigem = (await poolOrigem.query(GRANTS)).rows;
  const doDestino = (await poolDestino.query(GRANTS)).rows;
  assert.ok(daOrigem.some((l) => l.acl.includes(`${origem.nomeBanco}_aplicacao=`)), 'a origem deveria ter grants ao papel da aplicação');
  assert.deepEqual(doDestino, daOrigem);
});

test('CIT-95 CA7: os gatilhos são os mesmos na origem e no destino', async () => {
  assert.ok(poolDestino, 'depende da restauração do teste anterior');
  const daOrigem = (await poolOrigem.query(GATILHOS)).rows;
  const doDestino = (await poolDestino.query(GATILHOS)).rows;
  assert.ok(daOrigem.length > 0, 'a origem deveria ter gatilhos (auditoria)');
  assert.deepEqual(doDestino, daOrigem);
});

for (const banco of ['postgres', 'template0', 'template1']) {
  test(`CIT-95 CA7: o restaurar.sh recusa o banco de destino ${banco} (código 2) antes de conectar`, () => {
    const dump = join(raiz, `citmail-${origem.nomeBanco}-2026-01-01T000000Z.dump`);
    writeFileSync(dump, 'ficticio');
    const r = rodarScript(RESTAURAR, [dump, banco], ambienteRestauracao());
    assert.equal(r.codigo, 2, r.saida);
  });
}

test('CIT-95 CA7: o restaurar.sh sem PGUSER sai com 2', () => {
  assert.ok(arquivo, 'depende do dump gerado');
  const r = rodarScript(RESTAURAR, [arquivo, 'banco_ficticio'], ambienteRestauracao({ PGUSER: '' }));
  assert.equal(r.codigo, 2, r.saida);
});

test('CIT-95 CA7: o restaurar.sh recusa rodar como superusuário (código 6) e não restaura nada', async () => {
  assert.ok(arquivo, 'depende do dump gerado');
  const nome = `${origem.nomeBanco}_super`;
  const admin = new Client({ connectionString: urlAdminTeste() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${nome}"`);
    try {
      const r = rodarScript(RESTAURAR, [arquivo, nome], ambienteRestauracao({ PGUSER: 'postgres' }));
      assert.equal(r.codigo, 6, r.saida);
      const url = new URL(origem.url);
      url.pathname = `/${nome}`;
      const pool = new Pool({ connectionString: url.toString() });
      try {
        const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
        assert.equal(n, 0);
      } finally {
        await pool.end();
      }
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS "${nome}"`);
    }
  } finally {
    await admin.end();
  }
});
