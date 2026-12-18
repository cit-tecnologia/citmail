// CIT-95, CIT-411: executa o bash real de `deploy/comum/backup.sh` com stubs de `pg_dump`, `pg_restore` e
// `psql` num diretório temporário (CITMAIL_BACKUP_PG_BIN e no PATH). Os stubs registram o argv em
// `chamadas.log`. Sem rede e sem banco: o dump falso é o texto "DUMP-FICTICIO". A URL de conexão carrega
// um marcador (`SEGREDO-FICTICIO`) que nunca pode aparecer na saída. Roda sempre com
// `env -u INVOCATION_ID -u SUDO_USER`, como manda o plano.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../deploy/comum/backup.sh', import.meta.url));
const BANCO = 'banco_teste';
const MARCADOR_URL = 'SEGREDO-FICTICIO';
const URL_FICTICIA = `postgres://usuario-ficticio:${MARCADOR_URL}@127.0.0.1:1/${BANCO}`;
const NOME_DUMP = /^citmail-[a-z0-9_]+-\d{4}-\d{2}-\d{2}T\d{6}Z\.dump$/;
const DIA_MS = 86_400_000;

const temporarios = [];
after(() => {
  for (const dir of temporarios) rmSync(dir, { recursive: true, force: true });
});

const DATE_REAL = existsSync('/usr/bin/date') ? '/usr/bin/date' : '/bin/date';
const DF_REAL = existsSync('/usr/bin/df') ? '/usr/bin/df' : '/bin/df';

const STUBS = {
  // Dump falso: índice com a tabela de migrações, dados e marca de fim. STUB_DUMP_CORTADO corta antes da marca
  // (passa no --list, mas não na leitura inteira); STUB_DUMP_SEM_MIGRACOES simula banco vazio.
  // Os stubs registram também o modo e o gid do .parcial (stdout do pg_dump, stdin do pg_restore): CIT-411.
  pg_dump: `#!/bin/bash
echo "pg_dump $*" >> "$STUB_CHAMADAS"
echo "modo-parcial pg_dump $(stat -L -c '%a %g' /proc/$$/fd/1)" >> "$STUB_CHAMADAS"
# STUB_DUMP_CHGRP: troca o grupo do .parcial (simula diretório sem setgid efetivo).
if [ -n "\${STUB_DUMP_CHGRP:-}" ]; then chgrp "$STUB_DUMP_CHGRP" /proc/$$/fd/1; fi
echo "PGDMP"
if [ -z "\${STUB_DUMP_SEM_MIGRACOES:-}" ]; then echo "TABLE DATA public pgmigrations"; fi
echo "TABLE DATA public cliente"
if [ -z "\${STUB_DUMP_CORTADO:-}" ]; then echo "FIM-DUMP"; fi
if [ -n "\${STUB_DUMP_FALHA:-}" ]; then echo "erro-ficticio" >&2; exit 1; fi
exit 0
`,
  pg_restore: `#!/bin/bash
echo "pg_restore $*" >> "$STUB_CHAMADAS"
echo "modo-parcial pg_restore $(stat -L -c '%a %g' /proc/$$/fd/0)" >> "$STUB_CHAMADAS"
conteudo="$(cat)"
if [ "$1" = "--list" ]; then
  if [ -n "\${STUB_LIST_FALHA:-}" ]; then echo "erro-ficticio" >&2; exit 1; fi
  grep 'TABLE DATA' <<< "$conteudo" || true
  exit 0
fi
if ! grep -q 'FIM-DUMP' <<< "$conteudo"; then echo "dump truncado" >&2; exit 1; fi
exit 0
`,
  psql: `#!/bin/bash
echo "psql $*" >> "$STUB_CHAMADAS"
echo "\${STUB_DATA_DIR:-/proc}"
exit 0
`,
  // Espaço livre falso (bytes, ou texto qualquer) em STUB_DF_LIVRE; sem ele, o df real (CIT-411).
  df: `#!/bin/bash
if [ -z "\${STUB_DF_LIVRE+x}" ]; then exec ${DF_REAL} "$@"; fi
echo "     Avail"
echo "$STUB_DF_LIVRE"
exit 0
`,
  // Relógio adiantado em STUB_DATE_MAIS_DIAS dias (nome do arquivo e corte da retenção).
  date: `#!/bin/bash
real=${DATE_REAL}
if [ -z "\${STUB_DATE_MAIS_DIAS:-}" ]; then exec $real "$@"; fi
base="$($real -u -d "+$STUB_DATE_MAIS_DIAS days" +%Y-%m-%dT%H:%M:%SZ)"
args=(); achou=
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-d" ]; then achou=1; args+=(-d "$base $2"); shift 2; else args+=("$1"); shift; fi
done
if [ -z "$achou" ]; then args=(-d "$base" "\${args[@]}"); fi
exec $real "\${args[@]}"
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
// Dumps recentes (1 a 8 dias, fora `fora`) que ocupam os 7 lugares protegidos da retenção.
const RECENTES = [1, 2, 3, 4, 6, 7, 8, 9];

test('CIT-95 CA1: caminho feliz grava um único dump com data UTC no nome e sai com 0', () => {
  const c = criarCenario();
  const r = rodar(c);
  assert.equal(r.codigo, 0, r.saida);
  const nomes = listar(c.dir);
  assert.equal(nomes.length, 1, nomes.join(','));
  assert.match(nomes[0], NOME_DUMP);
  assert.ok(nomes[0].startsWith(`citmail-${BANCO}-${dataNome(0)}T`), nomes[0]);
  assert.match(readFileSync(join(c.dir, nomes[0]), 'utf8'), /FIM-DUMP/);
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
  const mantidos = [...RECENTES, 15, 29].map((d) => nomeAntigo(d));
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
  for (const d of RECENTES) semear(c.dir, nomeAntigo(d));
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

test('CIT-95 CA1: dump cortado ao meio (passa no --list, falha na leitura inteira) sai com código diferente de 0 e não deixa arquivo', () => {
  const c = criarCenario();
  const velho = nomeAntigo(40);
  semear(c.dir, velho);
  const r = rodar(c, { STUB_DUMP_CORTADO: '1' });
  assert.notEqual(r.codigo, 0, r.saida);
  assert.deepEqual(listar(c.dir), [velho]);
  const chamadas = readFileSync(c.chamadas, 'utf8').split('\n').filter(Boolean);
  assert.ok(chamadas.some((l) => l.startsWith('pg_restore') && !l.includes('--list')), 'sem a leitura inteira do dump');
});

test('CIT-95 CA1: banco vazio (dump sem pgmigrations) sai com 6, não deixa arquivo e não apaga nada', () => {
  const c = criarCenario();
  const semeados = [31, 40].map((d) => nomeAntigo(d));
  for (const nome of semeados) semear(c.dir, nome);
  const r = rodar(c, { STUB_DUMP_SEM_MIGRACOES: '1' });
  assert.equal(r.codigo, 6, r.saida);
  assert.deepEqual(listar(c.dir), [...semeados].sort());
});

test('CIT-95 CA3: com poucos dumps, todos ficam mesmo muito antigos (os 7 mais recentes são protegidos)', () => {
  const c = criarCenario();
  const antigos = [40, 60, 90, 120].map((d) => nomeAntigo(d));
  for (const nome of antigos) semear(c.dir, nome);
  const r = rodar(c);
  assert.equal(r.codigo, 0, r.saida);
  for (const nome of antigos) assert.ok(existsSync(join(c.dir, nome)), `deveria manter ${nome}`);
  assert.equal(dumps(c.dir).length, antigos.length + 1);
});

test('CIT-95 CA3: com o relógio adiantado, o diretório não é esvaziado: os 7 mais recentes ficam', () => {
  const c = criarCenario();
  const semeados = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => nomeAntigo(d));
  for (const nome of semeados) semear(c.dir, nome);
  const r = rodar(c, { STUB_DATE_MAIS_DIAS: '200' });
  assert.equal(r.codigo, 0, r.saida);
  const depois = dumps(c.dir);
  assert.equal(depois.length, 7, depois.join(','));
  // o novo (200 dias à frente) e os 6 semeados mais novos ficam; os 3 mais velhos saem
  for (const nome of semeados.slice(0, 6)) assert.ok(depois.includes(nome), `deveria manter ${nome}`);
  for (const nome of semeados.slice(6)) assert.ok(!depois.includes(nome), `deveria apagar ${nome}`);
});

test('CIT-95 CA1: apaga no início os .parcial deste banco e deixa .dump e .parcial de outro banco', () => {
  const c = criarCenario();
  const parcialDoBanco = `${nomeAntigo(3)}.parcial`;
  const parcialAlheio = `${nomeAntigo(3, 'outrobanco')}.parcial`;
  const dump = nomeAntigo(2);
  for (const nome of [parcialDoBanco, parcialAlheio, dump]) semear(c.dir, nome);
  const r = rodar(c);
  assert.equal(r.codigo, 0, r.saida);
  const depois = listar(c.dir);
  assert.ok(!depois.includes(parcialDoBanco));
  assert.ok(depois.includes(parcialAlheio));
  assert.ok(depois.includes(dump));
});

test('CIT-95 CA1: o .parcial antigo sai mesmo quando o dump novo falha, e nenhum .dump é apagado', () => {
  const c = criarCenario();
  const parcialDoBanco = `${nomeAntigo(3)}.parcial`;
  const dump = nomeAntigo(40);
  for (const nome of [parcialDoBanco, dump]) semear(c.dir, nome);
  const r = rodar(c, { STUB_DUMP_FALHA: '1' });
  assert.notEqual(r.codigo, 0);
  assert.deepEqual(listar(c.dir), [dump]);
});

test('CIT-95 CA4: diretório de backup que é link simbólico sai com 4 e não cria nada no destino do link', () => {
  const c = criarCenario();
  const alvo = join(c.raiz, 'alvo');
  mkdirSync(alvo, { mode: 0o700 });
  chmodSync(alvo, 0o700);
  const link = join(c.raiz, 'link-backups');
  symlinkSync(alvo, link);
  const r = rodar(c, { CITMAIL_BACKUP_DIR: link });
  assert.equal(r.codigo, 4, r.saida);
  assert.deepEqual(listar(alvo), []);
});

test('CIT-95 CA2: sem o override, usa o SHOW data_directory do psql e passa quando o disco é outro', () => {
  const c = criarCenario();
  const r = rodar(c, { CITMAIL_BACKUP_DATA_DIR: undefined, STUB_DATA_DIR: OUTRO_DISPOSITIVO });
  assert.equal(r.codigo, 0, r.saida);
  const chamadas = readFileSync(c.chamadas, 'utf8');
  assert.match(chamadas, /psql .*SHOW data_directory/);
  assert.equal(dumps(c.dir).length, 1);
});

test('CIT-95 CA2: sem o override, o data_directory do psql no mesmo dispositivo sai com 3 e não cria nada', () => {
  const c = criarCenario();
  const r = rodar(c, { CITMAIL_BACKUP_DATA_DIR: undefined, STUB_DATA_DIR: c.dir });
  assert.equal(r.codigo, 3, r.saida);
  assert.deepEqual(listar(c.dir), []);
});

// ---------------------------------------------------------------------------
// CIT-411: mesmo disco permitido, grupo só de leitura e mínimo da retenção (Environment= da unidade)
// ---------------------------------------------------------------------------

// Grupo real sem sudo: o primário de quem roda os testes; o diretório 2750 é criado com ele.
const GRUPO = spawnSync('id', ['-gn'], { encoding: 'utf8' }).stdout.trim();
const GID = process.getgid();
const COM_GRUPO = { CITMAIL_BACKUP_GRUPO: GRUPO };
const PRODUCAO = { CITMAIL_BACKUP_MESMO_DISCO: 'permitido', CITMAIL_BACKUP_GRUPO: GRUPO, CITMAIL_BACKUP_MINIMO: '28' };

function cenarioComGrupo() {
  const c = criarCenario();
  chmodSync(c.dir, 0o2750);
  assert.equal(statSync(c.dir).mode & 0o7777, 0o2750, 'o sistema de arquivos não guardou o setgid do diretório');
  return c;
}

const modosParcial = (c) => readFileSync(c.chamadas, 'utf8').split('\n').filter((l) => l.startsWith('modo-parcial '));
const chamouPgDump = (c) => existsSync(c.chamadas) && readFileSync(c.chamadas, 'utf8').includes('pg_dump');

test('CIT-411: o grupo de quem roda os testes serve como CITMAIL_BACKUP_GRUPO', () => {
  assert.match(GRUPO, /^[a-z_][a-z0-9_-]{0,31}$/, `grupo primário "${GRUPO}" fora do formato aceito pelo script`);
  assert.notEqual(GID, 0, 'os testes não rodam como root');
});

test('CIT-411: no mesmo disco, com CITMAIL_BACKUP_MESMO_DISCO=permitido, grava o dump e registra a permissão no log', () => {
  const c = criarCenario();
  const r = rodar(c, { CITMAIL_BACKUP_DATA_DIR: c.dir, CITMAIL_BACKUP_MESMO_DISCO: 'permitido' });
  assert.equal(r.codigo, 0, r.saida);
  assert.ok(r.stdout.includes('backup no mesmo disco do banco: permitido por CITMAIL_BACKUP_MESMO_DISCO'), r.saida);
  assert.equal(dumps(c.dir).length, 1);
});

test('CIT-411: no mesmo disco, sem CITMAIL_BACKUP_MESMO_DISCO, continua saindo com 3', () => {
  const c = criarCenario();
  const r = rodar(c, { CITMAIL_BACKUP_DATA_DIR: c.dir, CITMAIL_BACKUP_MESMO_DISCO: undefined });
  assert.equal(r.codigo, 3, r.saida);
  assert.deepEqual(listar(c.dir), []);
});

test('CIT-411: em outro disco, CITMAIL_BACKUP_MESMO_DISCO=permitido não escreve a linha de permissão', () => {
  const c = criarCenario();
  const r = rodar(c, { CITMAIL_BACKUP_MESMO_DISCO: 'permitido' });
  assert.equal(r.codigo, 0, r.saida);
  assert.ok(!r.saida.includes('permitido por'), r.saida);
});

for (const [nome, extras] of [
  ['CITMAIL_BACKUP_MESMO_DISCO=sim', { CITMAIL_BACKUP_MESMO_DISCO: 'sim' }],
  ['CITMAIL_BACKUP_MESMO_DISCO=PERMITIDO', { CITMAIL_BACKUP_MESMO_DISCO: 'PERMITIDO' }],
  ['CITMAIL_BACKUP_MESMO_DISCO=1', { CITMAIL_BACKUP_MESMO_DISCO: '1' }],
  ['CITMAIL_BACKUP_GRUPO com maiúscula', { CITMAIL_BACKUP_GRUPO: 'Citmail-backup' }],
  ['CITMAIL_BACKUP_GRUPO com placeholder', { CITMAIL_BACKUP_GRUPO: '<grupo>' }],
  ['CITMAIL_BACKUP_GRUPO com espaço', { CITMAIL_BACKUP_GRUPO: 'citmail backup' }],
  ['CITMAIL_BACKUP_GRUPO começando com dígito', { CITMAIL_BACKUP_GRUPO: '1citmail' }],
  ['CITMAIL_BACKUP_GRUPO com 33 caracteres', { CITMAIL_BACKUP_GRUPO: 'g'.repeat(33) }],
  ['CITMAIL_BACKUP_GRUPO inexistente', { CITMAIL_BACKUP_GRUPO: 'grupo-inexistente-cit411' }],
  ['CITMAIL_BACKUP_MINIMO=0', { CITMAIL_BACKUP_MINIMO: '0' }],
  ['CITMAIL_BACKUP_MINIMO=1001', { CITMAIL_BACKUP_MINIMO: '1001' }],
  ['CITMAIL_BACKUP_MINIMO=-1', { CITMAIL_BACKUP_MINIMO: '-1' }],
  ['CITMAIL_BACKUP_MINIMO=07', { CITMAIL_BACKUP_MINIMO: '07' }],
  ['CITMAIL_BACKUP_MINIMO=abc', { CITMAIL_BACKUP_MINIMO: 'abc' }],
  ['CITMAIL_BACKUP_MINIMO com espaço', { CITMAIL_BACKUP_MINIMO: '7 ' }],
  ['CITMAIL_BACKUP_LIVRE_MB=-1', { CITMAIL_BACKUP_LIVRE_MB: '-1' }],
  ['CITMAIL_BACKUP_LIVRE_MB=1000001', { CITMAIL_BACKUP_LIVRE_MB: '1000001' }],
  ['CITMAIL_BACKUP_LIVRE_MB=01', { CITMAIL_BACKUP_LIVRE_MB: '01' }],
  ['CITMAIL_BACKUP_LIVRE_MB=abc', { CITMAIL_BACKUP_LIVRE_MB: 'abc' }],
  ['CITMAIL_BACKUP_LIVRE_MB=5G', { CITMAIL_BACKUP_LIVRE_MB: '5G' }],
]) {
  test(`CIT-411: ${nome} sai com 2 e não chama o pg_dump`, () => {
    const c = cenarioComGrupo();
    const r = rodar(c, extras);
    assert.equal(r.codigo, 2, r.saida);
    assert.deepEqual(listar(c.dir), []);
    assert.ok(!chamouPgDump(c));
  });
}

test('CIT-411: com CITMAIL_BACKUP_GRUPO, o dump final fica 640 com o grupo e o .parcial nunca é legível pelo grupo', () => {
  const c = cenarioComGrupo();
  const r = rodar(c, COM_GRUPO);
  assert.equal(r.codigo, 0, r.saida);
  const [nome] = dumps(c.dir);
  assert.ok(nome, listar(c.dir).join(','));
  const st = statSync(join(c.dir, nome));
  assert.equal(st.mode & 0o777, 0o640);
  assert.equal(st.gid, GID);
  assert.deepEqual(listar(c.dir), [nome], 'sobrou .parcial');
  // dump, --list e leitura inteira: o .parcial sempre 600, com o grupo do setgid
  const modos = modosParcial(c);
  assert.equal(modos.length, 3, modos.join('\n'));
  for (const linha of modos) assert.match(linha, new RegExp(` 600 ${GID}$`), linha);
});

test('CIT-411: com CITMAIL_BACKUP_GRUPO e o dump falhando, nada fica no diretório', () => {
  const c = cenarioComGrupo();
  const r = rodar(c, { ...COM_GRUPO, STUB_DUMP_FALHA: '1' });
  assert.notEqual(r.codigo, 0);
  assert.deepEqual(listar(c.dir), []);
});

for (const [nome, modo] of [['700', 0o700], ['750 sem setgid', 0o750], ['2770', 0o2770], ['2755', 0o2755]]) {
  test(`CIT-411: com CITMAIL_BACKUP_GRUPO, diretório com modo ${nome} sai com 4 e não cria nada`, () => {
    const c = criarCenario();
    chmodSync(c.dir, modo);
    const r = rodar(c, COM_GRUPO);
    assert.equal(r.codigo, 4, r.saida);
    assert.deepEqual(listar(c.dir), []);
    assert.ok(!chamouPgDump(c));
  });
}

test('CIT-411: com CITMAIL_BACKUP_GRUPO de outro grupo que o do diretório 2750, sai com 4', () => {
  const c = cenarioComGrupo();
  const r = rodar(c, { CITMAIL_BACKUP_GRUPO: 'root' });
  assert.equal(r.codigo, 4, r.saida);
  assert.deepEqual(listar(c.dir), []);
});

test('CIT-411: sem CITMAIL_BACKUP_GRUPO (homologação), diretório 2750 continua saindo com 4', () => {
  const c = cenarioComGrupo();
  const r = rodar(c);
  assert.equal(r.codigo, 4, r.saida);
  assert.deepEqual(listar(c.dir), []);
});

test('CIT-411: sem as variáveis novas (homologação), dump 600, sem linha de mesmo disco, e os 7 mais recentes ficam', () => {
  const c = criarCenario();
  const antigos = [40, 50, 60, 70, 80, 90, 100, 110].map((d) => nomeAntigo(d));
  for (const nome of antigos) semear(c.dir, nome);
  const r = rodar(c, { CITMAIL_BACKUP_MESMO_DISCO: undefined, CITMAIL_BACKUP_GRUPO: undefined, CITMAIL_BACKUP_MINIMO: undefined });
  assert.equal(r.codigo, 0, r.saida);
  assert.ok(!r.saida.includes('permitido'), r.saida);
  const depois = dumps(c.dir);
  assert.equal(depois.length, 7, depois.join(','));
  for (const nome of antigos.slice(0, 6)) assert.ok(depois.includes(nome), `deveria manter ${nome}`);
  const novo = depois.find((n) => !antigos.includes(n));
  assert.equal(statSync(join(c.dir, novo)).mode & 0o777, 0o600);
});

test('CIT-411: CITMAIL_BACKUP_MINIMO=3 protege só os 3 mais recentes da retenção de 30 dias', () => {
  const c = criarCenario();
  const antigos = [40, 50, 60, 70, 80].map((d) => nomeAntigo(d));
  for (const nome of antigos) semear(c.dir, nome);
  const r = rodar(c, { CITMAIL_BACKUP_MINIMO: '3' });
  assert.equal(r.codigo, 0, r.saida);
  const depois = dumps(c.dir);
  assert.equal(depois.length, 3, depois.join(','));
  for (const nome of antigos.slice(0, 2)) assert.ok(depois.includes(nome), `deveria manter ${nome}`);
  for (const nome of antigos.slice(2)) assert.ok(!depois.includes(nome), `deveria apagar ${nome}`);
});

test('CIT-411: CITMAIL_BACKUP_MINIMO=28 mantém 28 dumps mesmo antigos e não toca nos de menos de 30 dias', () => {
  const c = criarCenario();
  const recentes = [1, 2, 3].map((d) => nomeAntigo(d));
  const antigos = Array.from({ length: 30 }, (_, i) => nomeAntigo(31 + i));
  for (const nome of [...recentes, ...antigos]) semear(c.dir, nome);
  const r = rodar(c, { CITMAIL_BACKUP_MINIMO: '28' });
  assert.equal(r.codigo, 0, r.saida);
  const depois = dumps(c.dir);
  assert.equal(depois.length, 28, depois.length);
  for (const nome of recentes) assert.ok(depois.includes(nome), `deveria manter ${nome}`);
  for (const nome of antigos.slice(0, 24)) assert.ok(depois.includes(nome), `deveria manter ${nome}`);
  for (const nome of antigos.slice(24)) assert.ok(!depois.includes(nome), `deveria apagar ${nome}`);
});

test('CIT-411: com a configuração da produção (mesmo disco, grupo, mínimo 28), grava o dump 640 no disco do banco', () => {
  const c = cenarioComGrupo();
  const r = rodar(c, { ...PRODUCAO, CITMAIL_BACKUP_DATA_DIR: c.dir });
  assert.equal(r.codigo, 0, r.saida);
  assert.ok(r.stdout.includes('permitido por CITMAIL_BACKUP_MESMO_DISCO'), r.saida);
  const [nome] = dumps(c.dir);
  assert.equal(statSync(join(c.dir, nome)).mode & 0o777, 0o640);
  assert.ok(!r.saida.includes(MARCADOR_URL));
});

// ---------------------------------------------------------------------------
// CIT-411: espaço livre antes do dump (código 7)
// ---------------------------------------------------------------------------

function semearTamanho(dir, nome, bytes) {
  writeFileSync(join(dir, nome), 'x'.repeat(bytes));
  chmodSync(join(dir, nome), 0o600);
}

test('CIT-411: sem CITMAIL_BACKUP_LIVRE_MB e sem dump anterior, não exige espaço (homologação igual)', () => {
  const c = criarCenario();
  const r = rodar(c, { STUB_DF_LIVRE: '0' });
  assert.equal(r.codigo, 0, r.saida);
  assert.equal(dumps(c.dir).length, 1);
});

test('CIT-411: CITMAIL_BACKUP_LIVRE_MB=1 com 1 byte a menos que 1 MiB sai com 7, sem chamar o pg_dump nem apagar nada', () => {
  const c = criarCenario();
  const velho = nomeAntigo(40);
  semear(c.dir, velho);
  const r = rodar(c, { CITMAIL_BACKUP_LIVRE_MB: '1', STUB_DF_LIVRE: String(1048576 - 1) });
  assert.equal(r.codigo, 7, r.saida);
  assert.match(r.saida, /espaço livre insuficiente/);
  assert.deepEqual(listar(c.dir), [velho]);
  assert.ok(!chamouPgDump(c));
});

test('CIT-411: CITMAIL_BACKUP_LIVRE_MB=1 com exatamente 1 MiB livre grava o dump', () => {
  const c = criarCenario();
  const r = rodar(c, { CITMAIL_BACKUP_LIVRE_MB: '1', STUB_DF_LIVRE: '1048576' });
  assert.equal(r.codigo, 0, r.saida);
  assert.equal(dumps(c.dir).length, 1);
});

test('CIT-411: exige o dobro do dump mais recente deste banco, mesmo com CITMAIL_BACKUP_LIVRE_MB=0', () => {
  const c = criarCenario();
  semearTamanho(c.dir, nomeAntigo(1), 1000);
  semearTamanho(c.dir, nomeAntigo(2), 5000); // mais velho e maior: não conta
  semearTamanho(c.dir, `citmail-outrobanco-${dataNome(0)}T000000Z.dump`, 9000); // outro banco: não conta
  const falta = rodar(c, { STUB_DF_LIVRE: '1999' });
  assert.equal(falta.codigo, 7, falta.saida);
  assert.match(falta.saida, /livre=1999 exigido=2000 bytes/);
  const basta = rodar(c, { STUB_DF_LIVRE: '2000' });
  assert.equal(basta.codigo, 0, basta.saida);
});

test('CIT-411: vale o maior entre o dobro do dump mais recente e CITMAIL_BACKUP_LIVRE_MB', () => {
  const c = criarCenario();
  semearTamanho(c.dir, nomeAntigo(1), 1000);
  const r = rodar(c, { CITMAIL_BACKUP_LIVRE_MB: '1', STUB_DF_LIVRE: '2000' });
  assert.equal(r.codigo, 7, r.saida);
  assert.match(r.saida, /exigido=1048576 bytes/);
});

test('CIT-411: saída do df que não é número sai com 7', () => {
  const c = criarCenario();
  const r = rodar(c, { STUB_DF_LIVRE: 'indisponivel' });
  assert.equal(r.codigo, 7, r.saida);
  assert.deepEqual(listar(c.dir), []);
});

// ---------------------------------------------------------------------------
// CIT-411: herança do grupo pelo setgid, com um grupo suplementar de quem roda os testes
// ---------------------------------------------------------------------------

// Grupo suplementar (diferente do primário) com nome no formato aceito: o arquivo só nasce com ele se o
// setgid do diretório funcionar, porque o processo cria arquivos com o grupo primário.
const SUPLEMENTAR = (() => {
  for (const gid of process.getgroups()) {
    if (gid === GID) continue;
    const r = spawnSync('getent', ['group', String(gid)], { encoding: 'utf8' });
    const nome = r.status === 0 ? r.stdout.split(':')[0] : '';
    if (/^[a-z_][a-z0-9_-]{0,31}$/.test(nome)) return { gid, nome };
  }
  return null;
})();
const MOTIVO_SEM_SUPLEMENTAR = 'quem roda os testes não tem grupo suplementar com nome válido: a herança pelo setgid só se prova com um grupo diferente do primário (sem sudo)';

function cenarioSuplementar() {
  const c = criarCenario();
  spawnSync('chgrp', [String(SUPLEMENTAR.gid), c.dir]);
  chmodSync(c.dir, 0o2750);
  const st = statSync(c.dir);
  assert.equal(st.gid, SUPLEMENTAR.gid, 'chgrp do diretório para o grupo suplementar falhou');
  assert.equal(st.mode & 0o7777, 0o2750);
  return c;
}

test('CIT-411: com grupo suplementar, o dump herda o grupo do diretório pelo setgid (640) e o .parcial fica 600 com esse grupo', (t) => {
  if (!SUPLEMENTAR) return t.skip(MOTIVO_SEM_SUPLEMENTAR);
  const c = cenarioSuplementar();
  const r = rodar(c, { CITMAIL_BACKUP_GRUPO: SUPLEMENTAR.nome });
  assert.equal(r.codigo, 0, r.saida);
  const [nome] = dumps(c.dir);
  const st = statSync(join(c.dir, nome));
  assert.equal(st.gid, SUPLEMENTAR.gid, 'o dump não herdou o grupo do diretório');
  assert.notEqual(st.gid, GID);
  assert.equal(st.mode & 0o777, 0o640);
  const modos = modosParcial(c);
  assert.equal(modos.length, 3, modos.join('\n'));
  for (const linha of modos) assert.match(linha, new RegExp(` 600 ${SUPLEMENTAR.gid}$`), linha);
});

test('CIT-411: dump que nasce sem o grupo configurado sai com 4 e não deixa arquivo', (t) => {
  if (!SUPLEMENTAR) return t.skip(MOTIVO_SEM_SUPLEMENTAR);
  const c = cenarioSuplementar();
  const r = rodar(c, { CITMAIL_BACKUP_GRUPO: SUPLEMENTAR.nome, STUB_DUMP_CHGRP: String(GID) });
  assert.equal(r.codigo, 4, r.saida);
  assert.match(r.saida, /dump sem o grupo de CITMAIL_BACKUP_GRUPO/);
  assert.deepEqual(listar(c.dir), []);
});
