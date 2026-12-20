// CIT-491: guarda de "módulo principal" das CLIs de `src/cli`. No servidor a release fica em
// `/srv/citmail/releases/<sha>` com o link simbólico `current`; o Node resolve o link em `import.meta.url`,
// mas `process.argv[1]` mantém o caminho com o link. A guarda antiga (`pathToFileURL(process.argv[1])`)
// dava falso e a CLI saía com 0 sem executar (o alerta de falha do backup nunca era enviado).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const API = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(API, 'src');
const HELPER = join(SRC, 'cli', 'principal.js');

const raiz = mkdtempSync(join(tmpdir(), 'cit491-'));
after(() => rmSync(raiz, { recursive: true, force: true }));
const LINK = join(raiz, 'current');
symlinkSync(API, LINK, 'dir');

// Forma antiga do ExecStart= (caminho absoluto via link) e a nova (relativo ao WorkingDirectory=, que é o link).
for (const [forma, argumento, cwd] of [
  ['caminho absoluto via link simbólico', join(LINK, 'src', 'cli', 'alerta-backup.js'), raiz],
  ['caminho relativo com cwd no link simbólico', 'src/cli/alerta-backup.js', LINK],
]) {
  test(`CIT-491: alerta-backup chamado por ${forma} executa`, () => {
    const r = spawnSync(process.execPath, [argumento], {
      env: { PATH: process.env.PATH, HOME: raiz }, cwd, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    const linhas = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(linhas.some((l) => l.msg === 'alerta sem telegram'), `esperava "alerta sem telegram"; saída: ${r.stdout}${r.stderr}`);
  });
}

// Roda o helper num processo filho com o `argv[1]` pedido e o `importMetaUrl` informado.
function principal(argv1, importMetaUrl) {
  const codigo = `const { ehModuloPrincipal } = await import(${JSON.stringify(pathToFileURL(HELPER).href)});
process.argv[1] = ${JSON.stringify(argv1)};
if (process.argv[1] === null) process.argv.length = 1;
process.stdout.write(String(ehModuloPrincipal(${JSON.stringify(importMetaUrl)})));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', codigo], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

const CLI_REAL = join(SRC, 'cli', 'alerta-backup.js');
const URL_REAL = pathToFileURL(CLI_REAL).href;

test('CIT-491: ehModuloPrincipal reconhece argv[1] pelo link simbólico', () => {
  assert.equal(principal(join(LINK, 'src', 'cli', 'alerta-backup.js'), URL_REAL), 'true');
});

test('CIT-491: ehModuloPrincipal reconhece argv[1] pelo caminho real', () => {
  assert.equal(principal(CLI_REAL, URL_REAL), 'true');
});

test('CIT-491: ehModuloPrincipal dá false com importMetaUrl via link e argv[1] de outro arquivo', () => {
  assert.equal(principal(join(SRC, 'cli', 'monitor.js'), pathToFileURL(join(LINK, 'src', 'cli', 'alerta-backup.js')).href), 'false');
});

test('CIT-491: ehModuloPrincipal dá false sem argv[1]', () => {
  assert.equal(principal(null, URL_REAL), 'false');
});

test('CIT-491: ehModuloPrincipal dá false com argv[1] inexistente', () => {
  assert.equal(principal(join(raiz, 'nao-existe.js'), URL_REAL), 'false');
});

const ESTE_ARQUIVO = fileURLToPath(import.meta.url);

function arquivosJs(dir) {
  return readdirSync(dir).flatMap((nome) => {
    if (nome === 'node_modules') return [];
    const caminho = join(dir, nome);
    if (statSync(caminho).isDirectory()) return arquivosJs(caminho);
    return /\.(c|m)?js$/.test(nome) && caminho !== ESTE_ARQUIVO && caminho !== HELPER ? [caminho] : [];
  });
}

// Guarda antiga: `pathToFileURL(process.argv[1])`, ou `argv[1]` comparado a `import.meta.url` na mesma linha
// (ex.: `process.argv[1] === fileURLToPath(import.meta.url)`). Só `ehModuloPrincipal` resolve o link; o próprio
// helper e este teste ficam fora da varredura.
function temGuardaAntiga(fonte) {
  return /pathToFileURL\(\s*process\.argv\[1\]/.test(fonte)
    || fonte.split('\n').some((linha) => /argv\[1\]/.test(linha) && /import\.meta\.url/.test(linha));
}

test('CIT-491: nenhum arquivo de api (fora node_modules) compara argv[1] a import.meta.url sem ehModuloPrincipal', () => {
  const comGuardaAntiga = arquivosJs(API)
    .filter((arquivo) => temGuardaAntiga(readFileSync(arquivo, 'utf8')))
    .map((arquivo) => arquivo.slice(API.length));
  assert.deepEqual(comGuardaAntiga, []);
});
