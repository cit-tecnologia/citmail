// CIT-95: executa o bash real de `deploy/homologacao/backup.sh` com stubs de `pg_dump`, `pg_restore` e
// `psql` num diretório temporário (CITMAIL_BACKUP_PG_BIN e no PATH). Os stubs registram o argv em
// `chamadas.log`. Sem rede e sem banco: o dump falso é o texto "DUMP-FICTICIO". A URL de conexão carrega
// um marcador (`SEGREDO-FICTICIO`) que nunca pode aparecer na saída. Roda sempre com
// `env -u INVOCATION_ID -u SUDO_USER`, como manda o plano.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../deploy/homologacao/backup.sh', import.meta.url));
const BANCO = 'banco_teste';
const MARCADOR_URL = 'SEGREDO-FICTICIO';
const URL_FICTICIA = `postgres://usuario-ficticio:${MARCADOR_URL}@127.0.0.1:1/${BANCO}`;
const NOME_DUMP = /^citmail-[a-z0-9_]+-\d{4}-\d{2}-\d{2}T\d{6}Z\.dump$/;
const DIA_MS = 86_400_000;

const temporarios = [];
after(() => {
  for (const dir of temporarios) rmSync(dir, { recursive: true, force: true });
});

const STUBS = {
  pg_dump: `#!/bin/bash
echo "pg_dump $*" >> "$STUB_CHAMADAS"
echo "DUMP-FICTICIO"
if [ -n "\${STUB_DUMP_FALHA:-}" ]; then echo "erro-ficticio" >&2; exit 1; fi
exit 0
`,
  pg_restore: `#!/bin/bash
echo "pg_restore $*" >> "$STUB_CHAMADAS"
cat > /dev/null
if [ -n "\${STUB_LIST_FALHA:-}" ]; then echo "erro-ficticio" >&2; exit 1; fi
exit 0
`,
  psql: `#!/bin/bash
echo "psql $*" >> "$STUB_CHAMADAS"
echo "\${STUB_DATA_DIR:-/proc}"
exit 0
`,
};

function criarCenario() {
  const raiz = mkdtempSync(join(tmpdir(), 'cit95-backup-'));
  temporarios.push(raiz);
  const bin = join(raiz, 'bin');
  mkdirSync(bin);
  for (const [nome, corpo] of Object.entries(STUBS)) {
    writeFileSync(join(bin, nome), corpo);
    chmodSync(join(bin, nome), 0o755);
  }
  const dir = join(raiz, 'backups');
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  return { raiz, bin, dir, chamadas: join(raiz, 'chamadas.log') };
}

// Diretório de outro dispositivo que o do backup: `/proc` existe em todo Linux e tem `st_dev` próprio.
const OUTRO_DISPOSITIVO = '/proc';

function rodar(cenario, extras = {}) {
  const env = {
    PATH: `${cenario.bin}:${process.env.PATH}`,
    HOME: cenario.raiz,
    CITMAIL_BACKUP_BANCO: BANCO,
    CITMAIL_BACKUP_DIR: cenario.dir,
    CITMAIL_BACKUP_PG_BIN: cenario.bin,
    CITMAIL_BACKUP_URL: URL_FICTICIA,
    CITMAIL_BACKUP_DATA_DIR: OUTRO_DISPOSITIVO,
    STUB_CHAMADAS: cenario.chamadas,
    ...extras,
  };
  for (const [chave, valor] of Object.entries(env)) if (valor === undefined) delete env[chave];
  const r = spawnSync('env', ['-u', 'INVOCATION_ID', '-u', 'SUDO_USER', 'bash', SCRIPT], {
    env, encoding: 'utf8', timeout: 30_000,
  });
  return { codigo: r.status, saida: `${r.stdout}${r.stderr}`, stdout: r.stdout, stderr: r.stderr };
}

const listar = (dir) => readdirSync(dir).sort();
const dumps = (dir) => listar(dir).filter((n) => NOME_DUMP.test(n));

function dataNome(diasAtras) {
  return new Date(Date.now() - diasAtras * DIA_MS).toISOString().slice(0, 10);
}

function semear(dir, nome) {
  writeFileSync(join(dir, nome), 'ANTIGO-FICTICIO');
  chmodSync(join(dir, nome), 0o600);
}

const nomeAntigo = (dias, banco = BANCO) => `citmail-${banco}-${dataNome(dias)}T020000Z.dump`;

test('CIT-95 CA1: caminho feliz grava um único dump com data UTC no nome e sai com 0', () => {
  const c = criarCenario();
  const r = rodar(c);
  assert.equal(r.codigo, 0, r.saida);
  const nomes = listar(c.dir);
  assert.equal(nomes.length, 1, nomes.join(','));
  assert.match(nomes[0], NOME_DUMP);
  assert.ok(nomes[0].startsWith(`citmail-${BANCO}-${dataNome(0)}T`), nomes[0]);
  assert.equal(readFileSync(join(c.dir, nomes[0]), 'utf8').trim(), 'DUMP-FICTICIO');
});

test('CIT-95 CA1: a saída registra o nome do arquivo e não a URL de conexão', () => {
  const c = criarCenario();
  const r = rodar(c);
  assert.equal(r.codigo, 0, r.saida);
  assert.ok(r.saida.includes(dumps(c.dir)[0]), 'saída sem o nome do dump');
  assert.ok(!r.saida.includes(MARCADOR_URL), 'a URL de conexão vazou na saída');
  assert.ok(!r.saida.includes('usuario-ficticio'));
});

test('CIT-95 CA1: o pg_dump é chamado em formato custom e a conferência usa pg_restore --list', () => {
  const c = criarCenario();
  assert.equal(rodar(c).codigo, 0);
  const chamadas = readFileSync(c.chamadas, 'utf8').split('\n').filter(Boolean);
  assert.ok(chamadas.some((l) => l.startsWith('pg_dump') && /-Fc|--format=c/.test(l)), chamadas.join('\n'));
  assert.ok(chamadas.some((l) => l.startsWith('pg_restore') && l.includes('--list')), chamadas.join('\n'));
});

test('CIT-95 CA1: quando o pg_dump falha, sai com código diferente de 0 e não deixa .parcial nem .dump novo', () => {
  const c = criarCenario();
  const r = rodar(c, { STUB_DUMP_FALHA: '1' });
  assert.notEqual(r.codigo, 0);
  assert.deepEqual(listar(c.dir), []);
});

test('CIT-95 CA1: quando o pg_restore --list falha, sai com código diferente de 0 e não deixa .parcial nem .dump novo', () => {
  const c = criarCenario();
  const r = rodar(c, { STUB_LIST_FALHA: '1' });
  assert.notEqual(r.codigo, 0);
  assert.deepEqual(listar(c.dir), []);
});

test('CIT-95 CA2: no mesmo dispositivo do banco sai com 3, avisa e não cria nada', () => {
  const c = criarCenario();
  const r = rodar(c, { CITMAIL_BACKUP_DATA_DIR: c.dir });
  assert.equal(r.codigo, 3, r.saida);
  assert.ok(r.saida.includes('backup no mesmo disco do banco'), r.saida);
  assert.deepEqual(listar(c.dir), []);
});

test('CIT-95 CA2: no mesmo dispositivo nenhum backup antigo é apagado', () => {
  const c = criarCenario();
  const velho = nomeAntigo(40);
  semear(c.dir, velho);
  const r = rodar(c, { CITMAIL_BACKUP_DATA_DIR: c.dir });
  assert.equal(r.codigo, 3, r.saida);
  assert.deepEqual(listar(c.dir), [velho]);
});

test('CIT-95 CA3: apaga só os dumps do banco com data anterior a 30 dias e mantém os demais', () => {
  const c = criarCenario();
  const removidos = [31, 32, 40].map((d) => nomeAntigo(d));
  const mantidos = [1, 2, 15, 29].map((d) => nomeAntigo(d));
  const estranhos = ['outro-arquivo.txt', nomeAntigo(60, 'outrobanco'), nomeAntigo(60, `${BANCO}_2`)];
  for (const nome of [...removidos, ...mantidos, ...estranhos]) semear(c.dir, nome);
  const r = rodar(c);
  assert.equal(r.codigo, 0, r.saida);
  const depois = listar(c.dir);
  for (const nome of removidos) assert.ok(!depois.includes(nome), `deveria ter apagado ${nome}`);
  for (const nome of [...mantidos, ...estranhos]) assert.ok(depois.includes(nome), `deveria manter ${nome}`);
  assert.equal(dumps(c.dir).filter((n) => n.startsWith(`citmail-${BANCO}-${dataNome(0)}T`)).length, 1);
});

test('CIT-95 CA3: a retenção usa a data do nome e não o mtime', () => {
  const c = criarCenario();
  const recenteNoNome = nomeAntigo(5);
  const antigoNoNome = nomeAntigo(45);
  semear(c.dir, recenteNoNome);
  semear(c.dir, antigoNoNome);
  const velha = new Date(Date.now() - 90 * DIA_MS);
  const nova = new Date();
  // mtimes trocados de propósito: recente no nome com mtime velho, antigo no nome com mtime novo
  for (const [nome, quando] of [[recenteNoNome, velha], [antigoNoNome, nova]]) {
    spawnSync('touch', ['-d', quando.toISOString(), join(c.dir, nome)]);
  }
  const r = rodar(c);
  assert.equal(r.codigo, 0, r.saida);
  assert.ok(existsSync(join(c.dir, recenteNoNome)));
  assert.ok(!existsSync(join(c.dir, antigoNoNome)));
});

test('CIT-95 CA3: quando o dump falha, nenhum arquivo semeado é apagado', () => {
  const c = criarCenario();
  const semeados = [31, 32, 40, 1].map((d) => nomeAntigo(d));
  for (const nome of semeados) semear(c.dir, nome);
  const r = rodar(c, { STUB_DUMP_FALHA: '1' });
  assert.notEqual(r.codigo, 0);
  assert.deepEqual(listar(c.dir), [...semeados].sort());
});

test('CIT-95 CA3: quando a conferência --list falha, nenhum arquivo semeado é apagado', () => {
  const c = criarCenario();
  const semeados = [31, 40, 1].map((d) => nomeAntigo(d));
  for (const nome of semeados) semear(c.dir, nome);
  const r = rodar(c, { STUB_LIST_FALHA: '1' });
  assert.notEqual(r.codigo, 0);
  assert.deepEqual(listar(c.dir), [...semeados].sort());
});

test('CIT-95 CA4: o dump sai com modo 600', () => {
  const c = criarCenario();
  assert.equal(rodar(c).codigo, 0);
  const [nome] = dumps(c.dir);
  assert.equal(statSync(join(c.dir, nome)).mode & 0o777, 0o600);
});

test('CIT-95 CA4: diretório de backup com modo 755 sai com 4 e não cria nada', () => {
  const c = criarCenario();
  chmodSync(c.dir, 0o755);
  const r = rodar(c);
  assert.equal(r.codigo, 4, r.saida);
  assert.deepEqual(listar(c.dir), []);
});

test('CIT-95 CA4: diretório de backup inexistente sai com código diferente de 0', () => {
  const c = criarCenario();
  const r = rodar(c, { CITMAIL_BACKUP_DIR: join(c.raiz, 'nao-existe') });
  assert.notEqual(r.codigo, 0);
  assert.equal(existsSync(join(c.raiz, 'nao-existe')), false);
});

for (const [nome, extras] of [
  ['banco vazio', { CITMAIL_BACKUP_BANCO: '' }],
  ['banco ainda com placeholder', { CITMAIL_BACKUP_BANCO: '<banco>' }],
  ['banco ausente', { CITMAIL_BACKUP_BANCO: undefined }],
  ['diretório vazio', { CITMAIL_BACKUP_DIR: '' }],
  ['diretório ainda com placeholder', { CITMAIL_BACKUP_DIR: '<diretorio-de-backup>' }],
  ['diretório ausente', { CITMAIL_BACKUP_DIR: undefined }],
]) {
  test(`CIT-95 CA5: ${nome} sai com 2 e não chama o pg_dump`, () => {
    const c = criarCenario();
    const r = rodar(c, extras);
    assert.equal(r.codigo, 2, r.saida);
    assert.deepEqual(listar(c.dir), []);
    const chamadas = existsSync(c.chamadas) ? readFileSync(c.chamadas, 'utf8') : '';
    assert.ok(!chamadas.includes('pg_dump'), chamadas);
  });
}

test('CIT-95 CA5: o nome do banco vem só da variável (outro banco, outro nome de arquivo)', () => {
  const c = criarCenario();
  assert.equal(rodar(c, { CITMAIL_BACKUP_BANCO: 'outro_banco_9' }).codigo, 0);
  assert.ok(dumps(c.dir)[0].startsWith('citmail-outro_banco_9-'));
});
