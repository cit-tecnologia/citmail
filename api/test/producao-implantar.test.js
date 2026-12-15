// CIT-93: executa o bash real de `deploy/producao/implantar.sh` (instalador do dono root) com um
// repositório git local no lugar do GitHub e stubs de `npm`, `runuser`, `chown`, `mv`, `systemctl`
// e `curl` num diretório temporário no PATH. Cada stub anexa "<nome> <argv completo>" a
// `chamadas.log` e imprime `usuario-ficticio` em stdout e stderr, para provar que nada disso chega
// à saída pública. `git` é o real (fetch de um repositório local; a origem do GitHub é bloqueada
// por `url.insteadOf`). Sem rede.
//
// Overrides de ambiente que o instalador deve aceitar só sem SUDO_USER (padrão de `migrar.sh` da
// homologação), todos com o prefixo CITMAIL_PROD_: RAIZ, GIT, ORIGEM, ENV_MIGRACAO, NODE,
// SAUDE_TENTATIVAS, SAUDE_INTERVALO, WORKER_INTERVALO e TRAVA.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync, appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const arquivoInstalador = fileURLToPath(new URL('../deploy/producao/implantar.sh', import.meta.url));
const ANTERIOR = 'b'.repeat(40);
const RELEASE_ESPERADO = ['deploy', 'migrations', 'node_modules', 'package-lock.json', 'package.json', 'src'];

const temporarios = [];
after(() => {
  for (const dir of temporarios) rmSync(dir, { recursive: true, force: true });
});

const BIN_REAL = (nome) => (existsSync(`/usr/bin/${nome}`) ? `/usr/bin/${nome}` : `/bin/${nome}`);
const SCRIPT_STUB = (nome, corpo) => `#!/bin/bash\necho "${nome} $*" >> "$STUB_CHAMADAS"\n${corpo}\n`;

const STUBS = {
  systemctl: SCRIPT_STUB('systemctl', `if [ "$1" = "show" ]; then
  echo usuario-ficticio >&2
  contador="$STUB_CHAMADAS.show"
  n=$(cat "$contador" 2>/dev/null || echo 0)
  echo $((n+1)) > "$contador"
  if [ "$n" = "0" ]; then echo "\${STUB_NRESTARTS_1-0}"; else echo "\${STUB_NRESTARTS_2-0}"; fi
  exit 0
fi
echo usuario-ficticio; echo usuario-ficticio >&2
if [ "$1" = "is-active" ]; then
  echo "\${STUB_IS_ACTIVE:-active}"
  [ "\${STUB_IS_ACTIVE:-active}" = "active" ]
  exit $?
fi
exit "\${STUB_SYSTEMCTL_SAIDA:-0}"`),
  // grava HOME e o cache vistos pelo npm e cria node_modules com permissões frouxas (umask 000):
  // só o chmod -R go-w do instalador deixa o release sem escrita para grupo e outros
  npm: SCRIPT_STUB('npm', `echo "npm-ambiente HOME=$HOME npm_config_cache=$npm_config_cache" >> "$STUB_CHAMADAS"
echo usuario-ficticio; echo usuario-ficticio >&2
if [ "\${STUB_NPM_SAIDA:-0}" != "0" ]; then exit "$STUB_NPM_SAIDA"; fi
dir="$PWD"; anterior=""
for a in "$@"; do
  case "$a" in --prefix=*) dir="\${a#--prefix=}";; esac
  [ "$anterior" = "--prefix" ] && dir="$a"
  anterior="$a"
done
umask 000
mkdir -p "$dir/node_modules/pacote"
echo x > "$dir/node_modules/pacote/index.js"
chmod 666 "$dir/node_modules/pacote/index.js"
chmod 777 "$dir/node_modules/pacote" "$dir/node_modules"
exit 0`),
  // roda o comando seguinte como o usuário de build (exec) e trata a migração do usuário de serviço
  runuser: SCRIPT_STUB('runuser', `args=("$@")
[ "\${args[0]}" = "-u" ] || exit 64
usuario="\${args[1]}"
resto=("\${args[@]:2}")
[ "\${resto[0]}" = "--" ] && resto=("\${resto[@]:1}")
case "$usuario" in
  citmail-build) exec "\${resto[@]}";;
  citmail) echo usuario-ficticio; echo usuario-ficticio >&2; exit "\${STUB_MIGRAR_SAIDA:-0}";;
  *) exit 65;;
esac`),
  chown: SCRIPT_STUB('chown', 'exit 0'),
  pkill: SCRIPT_STUB('pkill', 'exit 0'),
  mv: `#!/bin/bash\necho "mv $*" >> "$STUB_CHAMADAS"\nexec ${BIN_REAL('mv')} "$@"\n`,
  curl: SCRIPT_STUB('curl', `echo usuario-ficticio >&2
if [ "\${STUB_CURL_SAIDA:-0}" != "0" ]; then exit "$STUB_CURL_SAIDA"; fi
if [ -n "\${STUB_CURL_CORPO+x}" ]; then printf '%s' "$STUB_CURL_CORPO"; else printf '%s' '{"status":"ok","banco":"ok","nota":"usuario-ficticio"}'; fi`),
};

// ---------------------------------------------------------------------------
// Repositório git local: commit A na main (v1.1.0, v1.0.0, v1.10.0, v0.99.0) e commit B fora da main (v9.9.9)
// ---------------------------------------------------------------------------

const baseGit = realpathSync(mkdtempSync(join(tmpdir(), 'cit93-origem-')));
temporarios.push(baseGit);
const ambienteGit = {
  PATH: process.env.PATH, HOME: baseGit, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
};

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env: ambienteGit, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function escrever(raiz, caminho, conteudo) {
  const destino = join(raiz, caminho);
  mkdirSync(join(destino, '..'), { recursive: true });
  writeFileSync(destino, conteudo);
}

const origem = join(baseGit, 'origem');
mkdirSync(origem);
git(origem, 'init', '-q', '-b', 'main');
escrever(origem, 'api/src/app.js', 'export {};\n');
escrever(origem, 'api/migrations/001_base.sql', '-- up\n');
escrever(origem, 'api/deploy/producao/implantar.sh', readFileSync(arquivoInstalador, 'utf8'));
escrever(origem, 'api/package.json', '{}\n');
escrever(origem, 'api/package-lock.json', '{}\n');
// fora da lista do archive: não podem chegar ao release
escrever(origem, 'api/test/fora.test.js', '// teste\n');
escrever(origem, 'api/README.md', '# api\n');
escrever(origem, 'index.html', '<!doctype html>\n');
git(origem, 'add', '-A');
git(origem, 'commit', '-q', '-m', 'A');
const SHA_A = git(origem, 'rev-parse', 'HEAD');
for (const tag of ['v1.1.0', 'v1.0.0', 'v1.0.9', 'v1.10.0', 'v2.0.0', 'v0.99.0']) git(origem, 'tag', tag);
git(origem, 'checkout', '-q', '-b', 'fora');
escrever(origem, 'api/src/app.js', 'export const fora = true;\n');
git(origem, 'commit', '-q', '-am', 'B');
const SHA_B = git(origem, 'rev-parse', 'HEAD');
git(origem, 'tag', 'v9.9.9');
git(origem, 'checkout', '-q', 'main');

// ---------------------------------------------------------------------------
// Montagem de cada caso
// ---------------------------------------------------------------------------

function montar({ atual = ANTERIOR } = {}) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cit93-')));
  temporarios.push(tmp);
  const raiz = join(tmp, 'raiz');
  const dirReleases = join(raiz, 'releases');
  const bin = join(tmp, 'bin');
  mkdirSync(dirReleases, { recursive: true });
  mkdirSync(bin);
  mkdirSync(join(tmp, 'tmp'));
  for (const [nome, conteudo] of Object.entries(STUBS)) {
    writeFileSync(join(bin, nome), conteudo);
    chmodSync(join(bin, nome), 0o755);
  }
  const chamadas = join(tmp, 'chamadas.log');
  writeFileSync(chamadas, '');

  if (atual) {
    mkdirSync(join(dirReleases, atual), { recursive: true });
    writeFileSync(join(dirReleases, atual, '.implantado-em'), '1\n');
    symlinkSync(join(dirReleases, atual), join(raiz, 'current'));
  }

  const repoGit = join(tmp, 'git');
  git(tmp, 'init', '-q', '--bare', repoGit);
  git(repoGit, 'remote', 'add', 'origin', origem);

  const dirInstalador = join(tmp, 'instalador');
  mkdirSync(dirInstalador);
  const instalador = join(dirInstalador, 'implantar');
  copyFileSync(arquivoInstalador, instalador);
  chmodSync(instalador, 0o755);

  const envMigracao = join(tmp, 'migracao.env');
  writeFileSync(envMigracao, 'DATABASE_URL=postgres://migrador:segredo-ficticio@127.0.0.1/x\n');

  return { tmp, raiz, dirReleases, bin, chamadas, repoGit, instalador, envMigracao };
}

function ambiente(ctx, extra = {}) {
  return {
    PATH: `${ctx.bin}:/usr/bin:/bin`,
    HOME: ctx.tmp,
    TMPDIR: join(ctx.tmp, 'tmp'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    // qualquer tentativa de falar com o GitHub de verdade cai num caminho inexistente
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'url.file:///inexistente-cit93/.insteadOf',
    GIT_CONFIG_VALUE_0: 'https://github.com/',
    CITMAIL_PROD_RAIZ: ctx.raiz,
    CITMAIL_PROD_GIT: ctx.repoGit,
    CITMAIL_PROD_ORIGEM: origem,
    CITMAIL_PROD_ENV_MIGRACAO: ctx.envMigracao,
    CITMAIL_PROD_TRAVA: join(ctx.tmp, 'trava.lock'),
    CITMAIL_PROD_NODE: process.execPath,
    CITMAIL_PROD_SAUDE_TENTATIVAS: '3',
    CITMAIL_PROD_SAUDE_INTERVALO: '0',
    CITMAIL_PROD_WORKER_INTERVALO: '0',
    STUB_CHAMADAS: ctx.chamadas,
    ...extra,
  };
}

// o chamador (ssh) pode ter umask frouxa: o release não pode herdá-la
function implantar(ctx, { args = ['v1.1.0', SHA_A], env = {}, instalador = ctx.instalador } = {}) {
  return spawnSync('sh', ['-c', 'umask 002; exec "$@"', 'sh', 'bash', instalador, ...args], {
    env: ambiente(ctx, env), encoding: 'utf8', timeout: 60000,
  });
}

const log = (ctx) => readFileSync(ctx.chamadas, 'utf8').split('\n').filter(Boolean);
const alvoCurrent = (ctx) => realpathSync(join(ctx.raiz, 'current'));
const caminhoRelease = (ctx, sha) => realpathSync(join(ctx.dirReleases, sha));
const comandos = (linhas, nome) => linhas.filter((l) => l === nome || l.startsWith(`${nome} `));
const SEM_EFEITO = (ctx) => {
  const linhas = log(ctx);
  assert.deepEqual(comandos(linhas, 'systemctl'), [], 'systemctl não deveria rodar');
  assert.deepEqual(comandos(linhas, 'npm'), [], 'npm não deveria rodar');
  assert.deepEqual(comandos(linhas, 'runuser'), [], 'runuser não deveria rodar');
};
const escapar = (texto) => texto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------------------
// Caminho feliz
// ---------------------------------------------------------------------------

test('CIT-93 CA2: caminho feliz na ordem das etapas, com current em releases/<sha>', () => {
  const ctx = montar();
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const etapas = r.stdout.split('\n').filter((l) => l.startsWith('etapa: ')).map((l) => l.slice('etapa: '.length));
  const ordem = ['argumentos', 'fetch', 'conferência', 'archive', 'deriva', 'npm ci', 'permissões', 'migração', 'troca de current', 'restart', 'health', 'worker', 'marcador'];
  let posicao = -1;
  for (const nome of ordem) {
    const achada = etapas.findIndex((e, i) => i > posicao && e.startsWith(nome));
    assert.ok(achada !== -1, `faltou, na ordem, a etapa "${nome}" em:\n${etapas.join('\n')}`);
    posicao = achada;
  }
  assert.match(r.stdout, /^resultado: 0$/m);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, SHA_A));
});

test('CIT-93 CA2: o release só tem src, migrations, deploy, package.json, package-lock.json e node_modules (git archive)', () => {
  const ctx = montar();
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const itens = readdirSync(join(ctx.dirReleases, SHA_A)).filter((n) => !n.startsWith('.')).sort();
  assert.deepEqual(itens, RELEASE_ESPERADO);
  assert.ok(existsSync(join(ctx.dirReleases, SHA_A, 'deploy', 'producao', 'implantar.sh')));
  assert.ok(existsSync(join(ctx.dirReleases, SHA_A, '.implantado-em')));
});

for (const tag of ['v1.10.0', 'v2.0.0']) {
  test(`CIT-93 CA2: aceita ${tag} (acima do piso v1.1.0, comparado como número)`, () => {
    const ctx = montar();
    const r = implantar(ctx, { args: [tag, SHA_A] });
    assert.equal(r.status, 0, r.stderr);
  });
}

test('CIT-93 CA2: republicação do mesmo sha reaproveita o release existente e sai com 0, sem podar', () => {
  const ctx = montar();
  const primeira = implantar(ctx);
  assert.equal(primeira.status, 0, primeira.stderr);
  const release = join(ctx.dirReleases, SHA_A);
  writeFileSync(join(release, 'sentinela'), 'x');
  const segunda = implantar(ctx);
  assert.equal(segunda.status, 0, segunda.stderr);
  assert.ok(existsSync(join(release, 'sentinela')), 'o release existente deveria ser reaproveitado, não remontado');
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, SHA_A));
  assert.deepEqual(readdirSync(ctx.dirReleases).sort(), [ANTERIOR, SHA_A].sort());
  assert.ok(!readdirSync(ctx.dirReleases).some((n) => n.startsWith('.preparo-')));
});

test('CIT-93 CA2: release existente que não é pasta sai com 1 (não com 2) e current fica intacto', () => {
  const ctx = montar();
  writeFileSync(join(ctx.dirReleases, SHA_A), 'arquivo no lugar do release');
  const r = implantar(ctx);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /release existente inválido/);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
  assert.deepEqual(comandos(log(ctx), 'systemctl'), []);
});

test('CIT-93 CA2: poda mantém os 5 mais recentes, o atual e o anterior; remove .preparo-* órfão e release sem marcador, sem tocar em pasta alheia', () => {
  const ctx = montar();
  const antigos = ['c', 'd', 'e', 'f', 'a1', 'a2'].map((c, i) => [c.padEnd(40, c[0]).slice(0, 40), (i + 1) * 10]);
  for (const [sha, marcador] of antigos) {
    mkdirSync(join(ctx.dirReleases, sha));
    writeFileSync(join(ctx.dirReleases, sha, '.implantado-em'), `${marcador}\n`);
  }
  const semMarcador = '9'.repeat(40);
  mkdirSync(join(ctx.dirReleases, semMarcador));
  mkdirSync(join(ctx.dirReleases, '.preparo-orfao-1'));
  mkdirSync(join(ctx.dirReleases, 'pasta-alheia'));
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const restantes = readdirSync(ctx.dirReleases).sort();
  // marcadores: novo (agora) > 60 > 50 > 40 > 30 mantidos; 20 e 10 podados; o anterior (marcador 1) fica
  const esperados = [SHA_A, ANTERIOR, 'pasta-alheia', ...antigos.slice(2).map(([sha]) => sha)].sort();
  assert.deepEqual(restantes, esperados);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, SHA_A));
});

test('CIT-93 CA2: processos do citmail-build são encerrados (pkill por usuário) antes do chown -R root:root', () => {
  const ctx = montar();
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const linhas = log(ctx);
  const iNpm = linhas.findIndex((l) => l === 'npm ci --omit=dev --ignore-scripts');
  const iPkill = linhas.findIndex((l) => l === 'pkill -KILL -u citmail-build');
  const iChown = linhas.findIndex((l) => /^chown -R root:root /.test(l));
  assert.ok(iPkill !== -1, `faltou pkill -KILL -u citmail-build:\n${linhas.join('\n')}`);
  assert.ok(iPkill > iNpm && iPkill < iChown, 'o pkill deve ficar entre o npm ci e o chown -R root:root');
});

test('CIT-93 CA2: trava de execução simultânea: com a trava ocupada sai com 10, sem efeito algum e com mensagem clara', async () => {
  const ctx = montar();
  const trava = join(ctx.tmp, 'trava.lock');
  const segurando = spawn('flock', ['-x', trava, 'sleep', '30'], { stdio: 'ignore', detached: true });
  try {
    const inicio = Date.now();
    while (spawnSync('flock', ['-n', trava, 'true']).status === 0) {
      assert.ok(Date.now() - inicio < 10000, 'o flock do teste não pegou a trava');
      await new Promise((resolver) => setTimeout(resolver, 50));
    }
    const r = implantar(ctx);
    assert.equal(r.status, 10, r.stderr);
    assert.match(r.stderr, /implantação em curso/);
    assert.equal(readFileSync(ctx.chamadas, 'utf8'), '');
    assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
    assert.ok(!existsSync(join(ctx.raiz, 'implantacoes')), 'nem o log da execução barrada deve ser criado');
  } finally {
    process.kill(-segurando.pid, 'SIGKILL');
  }
  // solta a trava: a próxima execução passa
  const inicio = Date.now();
  while (spawnSync('flock', ['-n', trava, 'true']).status !== 0 && Date.now() - inicio < 5000) {
    await new Promise((resolver) => setTimeout(resolver, 50));
  }
  const livre = implantar(ctx);
  assert.equal(livre.status, 0, livre.stderr);
});

test('CIT-93 CA2: npm ci roda como citmail-build, depois do chown -R citmail-build, com HOME e cache numa pasta temporária fora de /root e da raiz', () => {
  const ctx = montar();
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const linhas = log(ctx);
  const iChown = linhas.findIndex((l) => /^chown -R citmail-build\b/.test(l));
  const iRunuser = linhas.findIndex((l) => /^runuser -u citmail-build\b/.test(l));
  assert.ok(iChown !== -1, `faltou chown -R citmail-build:\n${linhas.join('\n')}`);
  assert.ok(iRunuser > iChown, 'o chown -R citmail-build deve vir antes do runuser do npm ci');
  assert.ok(linhas.slice(iRunuser).some((l) => l === 'npm ci --omit=dev --ignore-scripts'), `faltou npm ci --omit=dev --ignore-scripts:\n${linhas.join('\n')}`);

  const ambienteNpm = linhas.map((l) => /^npm-ambiente HOME=(.*) npm_config_cache=(.*)$/.exec(l)).find(Boolean);
  assert.ok(ambienteNpm, 'o stub do npm deveria ter registrado HOME e npm_config_cache');
  const [, home, cache] = ambienteNpm;
  assert.ok(home && cache, 'HOME e npm_config_cache não podem ser vazios');
  assert.ok(cache.startsWith(`${home}/`), `o cache (${cache}) deve ficar sob o HOME (${home})`);
  assert.notEqual(home, ctx.tmp, 'HOME não pode ser o do chamador');
  assert.ok(!home.startsWith('/root'), 'HOME não pode ficar em /root');
  assert.ok(!home.startsWith(ctx.raiz), 'HOME não pode ficar na raiz do deploy');
  // a pasta temporária é entregue ao usuário de build antes do npm e removida no fim
  const iHome = linhas.findIndex((l) => /^chown\s+(-\S+\s+)*citmail-build\b/.test(l) && l.includes(home));
  assert.ok(iHome !== -1 && iHome < iRunuser, 'a pasta temporária deve ser entregue ao citmail-build antes do npm ci');
  assert.ok(!existsSync(home), 'a pasta temporária do build deve ser removida no fim');
});

test('CIT-93 CA2: chown -R root:root vem antes de mover o release para releases/<sha>', () => {
  const ctx = montar();
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const linhas = log(ctx);
  const iChown = linhas.findIndex((l) => /^chown -R root:root /.test(l));
  const iMv = linhas.findIndex((l) => /^mv .*releases\/[0-9a-f]{40}$/.test(l) && l.endsWith(`releases/${SHA_A}`));
  assert.ok(iChown !== -1, `faltou chown -R root:root:\n${linhas.join('\n')}`);
  assert.ok(iMv > iChown, 'o chown -R root:root deve vir antes do mv para releases/<sha>');
});

test('CIT-93 CA2: release 755, legível e sem escrita para grupo e outros, mesmo com umask 002 e npm criando 666/777', () => {
  const ctx = montar();
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const release = join(ctx.dirReleases, SHA_A);
  assert.equal(lstatSync(release).mode & 0o777, 0o755);
  const percorrer = (dir) => {
    for (const entrada of readdirSync(dir, { withFileTypes: true })) {
      const caminho = join(dir, entrada.name);
      if (entrada.isSymbolicLink()) continue;
      const modo = lstatSync(caminho).mode;
      assert.equal(modo & 0o022, 0, `${caminho} com escrita para grupo ou outros (${(modo & 0o777).toString(8)})`);
      assert.notEqual(modo & 0o004, 0, `${caminho} sem leitura para outros`);
      if (entrada.isDirectory()) percorrer(caminho);
    }
  };
  percorrer(release);
  assert.ok(existsSync(join(release, 'node_modules', 'pacote', 'index.js')), 'o stub do npm deveria ter criado node_modules');
});

test('CIT-93 CA2: migra como citmail com --env-file, antes de trocar current, e reinicia API e worker depois', () => {
  const ctx = montar();
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const linhas = log(ctx);
  const esperadas = [
    /^runuser -u citmail-build\b/,
    new RegExp(`^runuser -u citmail (?:-- )?\\S+ --env-file=${escapar(ctx.envMigracao)}\\b.* up -m migrations$`),
    /^systemctl restart citmail-api\.service$/,
    /^systemctl restart citmail-worker\.service$/,
    /^curl .*http:\/\/127\.0\.0\.1:3200\/api\/health/,
    /^systemctl show -p NRestarts --value citmail-worker\.service$/,
    /^systemctl is-active citmail-worker\.service$/,
  ];
  let posicao = -1;
  for (const esperada of esperadas) {
    const achada = linhas.findIndex((linha, i) => i > posicao && esperada.test(linha));
    assert.ok(achada !== -1, `faltou, na ordem, ${esperada} em:\n${linhas.join('\n')}`);
    posicao = achada;
  }
  assert.ok(!linhas.some((l) => /^sudo\b/.test(l)), 'o instalador roda como root: sem sudo');
});

// ---------------------------------------------------------------------------
// Conferência da tag, do sha e da main (código 3)
// ---------------------------------------------------------------------------

test('CIT-93 CA2: tag v9.9.9 de commit fora da main sai com 3, sem systemctl, e current intacto', () => {
  const ctx = montar();
  const r = implantar(ctx, { args: ['v9.9.9', SHA_B] });
  assert.equal(r.status, 3, r.stderr);
  SEM_EFEITO(ctx);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
  assert.ok(!existsSync(join(ctx.dirReleases, SHA_B)));
});

test('CIT-93 CA2: tag que resolve para outro commit que o sha informado sai com 3', () => {
  const ctx = montar();
  const r = implantar(ctx, { args: ['v1.1.0', SHA_B] });
  assert.equal(r.status, 3, r.stderr);
  SEM_EFEITO(ctx);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
});

test('CIT-93 CA2: tag inexistente no repositório sai com 3', () => {
  const ctx = montar();
  const r = implantar(ctx, { args: ['v1.5.0', SHA_A] });
  assert.equal(r.status, 3, r.stderr);
  SEM_EFEITO(ctx);
});

for (const tag of ['v1.0.0', 'v1.0.9', 'v0.99.0']) {
  test(`CIT-93 CA2: tag ${tag} abaixo do piso v1.1.0 sai com 3, mesmo sendo da main`, () => {
    const ctx = montar();
    const r = implantar(ctx, { args: [tag, SHA_A] });
    assert.equal(r.status, 3, r.stderr);
    SEM_EFEITO(ctx);
    assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
  });
}

// ---------------------------------------------------------------------------
// Deriva (código 9)
// ---------------------------------------------------------------------------

test('CIT-93 CA2: instalador diferente do implantar.sh da tag sai com 9, sem npm, migração nem systemctl, e current intacto', () => {
  const ctx = montar();
  appendFileSync(ctx.instalador, '# deriva\n');
  const r = implantar(ctx);
  assert.equal(r.status, 9, r.stderr);
  SEM_EFEITO(ctx);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
  assert.ok(!existsSync(join(ctx.dirReleases, SHA_A)));
  assert.match(r.stderr, /^resultado: 9 /m);
});

// ---------------------------------------------------------------------------
// Argumentos inválidos (código 2): nenhum comando roda
// ---------------------------------------------------------------------------

const ARGUMENTOS_INVALIDOS = [
  ['tag sem v', ['1.2.3', SHA_A]],
  ['tag incompleta', ['v1.2', SHA_A]],
  ['maior com 10 dígitos', ['v1234567890.1.0', SHA_A]],
  ['menor com 10 dígitos', ['v1.1234567890.0', SHA_A]],
  ['patch com 10 dígitos', ['v1.1.1234567890', SHA_A]],
  ['sha com 39 caracteres', ['v1.1.0', SHA_A.slice(0, 39)]],
  ['sha em maiúsculas', ['v1.1.0', SHA_A.toUpperCase()]],
  ['tag com injeção', ['v1.2.3;id', SHA_A]],
  ['sha com injeção', ['v1.1.0', `${SHA_A.slice(0, 39)};`]],
  ['três argumentos', ['v1.1.0', SHA_A, 'extra']],
  ['um argumento', ['v1.1.0']],
  ['nenhum argumento', []],
];
for (const [rotulo, args] of ARGUMENTOS_INVALIDOS) {
  test(`CIT-93 CA2: argumento inválido sai com 2 sem rodar comando (${rotulo})`, () => {
    const ctx = montar();
    const r = implantar(ctx, { args });
    assert.equal(r.status, 2, r.stderr);
    assert.equal(readFileSync(ctx.chamadas, 'utf8'), '');
    assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
    assert.deepEqual(readdirSync(ctx.dirReleases), [ANTERIOR]);
  });
}

// ---------------------------------------------------------------------------
// Falhas por etapa (códigos 4 a 8)
// ---------------------------------------------------------------------------

test('CIT-93 CA2: npm ci falha e sai com 4, sem systemctl e com current intacto', () => {
  const ctx = montar();
  const r = implantar(ctx, { env: { STUB_NPM_SAIDA: '1' } });
  assert.equal(r.status, 4, r.stderr);
  assert.deepEqual(comandos(log(ctx), 'systemctl'), []);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
});

test('CIT-93 CA2: migração falha e sai com 5, com current intacto e nenhum systemctl', () => {
  const ctx = montar();
  const r = implantar(ctx, { env: { STUB_MIGRAR_SAIDA: '1' } });
  assert.equal(r.status, 5, r.stderr);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
  assert.deepEqual(comandos(log(ctx), 'systemctl'), []);
});

test('CIT-93 CA2: restart falha, sai com 6 com current já trocado e Rollback no stderr', () => {
  const ctx = montar();
  const r = implantar(ctx, { env: { STUB_SYSTEMCTL_SAIDA: '1' } });
  assert.equal(r.status, 6, r.stderr);
  assert.match(r.stderr, /Rollback/);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, SHA_A));
});

test('CIT-93 CA2: health sem banco ok esgota as tentativas e sai com 7', () => {
  const ctx = montar();
  const r = implantar(ctx, { env: { STUB_CURL_CORPO: '{"status":"indisponivel","banco":"indisponivel"}' } });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(comandos(log(ctx), 'curl').length, 3);
  assert.match(r.stderr, /Rollback/);
});

test('CIT-93 CA2: worker failed depois do health sai com 8 e cita Rollback', () => {
  const ctx = montar();
  const r = implantar(ctx, { env: { STUB_IS_ACTIVE: 'failed' } });
  assert.equal(r.status, 8, r.stderr);
  assert.match(r.stderr, /Rollback/);
});

test('CIT-93 CA2: NRestarts do worker crescendo durante a verificação sai com 8', () => {
  const ctx = montar();
  const r = implantar(ctx, { env: { STUB_NRESTARTS_1: '2', STUB_NRESTARTS_2: '3' } });
  assert.equal(r.status, 8, r.stderr);
});

test('CIT-93 CA2: NRestarts já maior que 0 na leitura antes sai com 8, mesmo estável', () => {
  const ctx = montar();
  const r = implantar(ctx, { env: { STUB_NRESTARTS_1: '2', STUB_NRESTARTS_2: '2' } });
  assert.equal(r.status, 8, r.stderr);
  assert.match(r.stderr, /Rollback/);
});

test('CIT-93 CA2: NRestarts 0 estável com worker active passa', () => {
  const ctx = montar();
  const r = implantar(ctx, { env: { STUB_NRESTARTS_1: '0', STUB_NRESTARTS_2: '0' } });
  assert.equal(r.status, 0, r.stderr);
});

// ---------------------------------------------------------------------------
// SUDO_USER e saída pública
// ---------------------------------------------------------------------------

test('CIT-93 CA2: com SUDO_USER os overrides CITMAIL_PROD_* são ignorados e a raiz de teste fica intocada', () => {
  const ctx = montar();
  const r = implantar(ctx, { env: { SUDO_USER: 'x' } });
  assert.notEqual(r.status, 0, 'sem os overrides o instalador não acha /var/lib/citmail/git nem /srv/citmail');
  SEM_EFEITO(ctx);
  assert.deepEqual(readdirSync(ctx.dirReleases), [ANTERIOR]);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
  assert.ok(!existsSync(join(ctx.raiz, 'implantacoes')));
});

function conferirSaidaPublica(r) {
  const publico = `${r.stdout}${r.stderr}`;
  assert.ok(!publico.includes('usuario-ficticio'), `vazou saída da VPS:\n${publico}`);
  assert.ok(!publico.includes('segredo-ficticio'), `vazou segredo:\n${publico}`);
  for (const linha of publico.split('\n').filter((l) => l.trim())) {
    assert.match(linha, /^(etapa|resultado): /, `linha fora do formato público: ${linha}`);
  }
}

test('CIT-93 CA2: saída pública do caminho feliz só tem linhas etapa: e resultado:', () => {
  const ctx = montar();
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  conferirSaidaPublica(r);
});

test('CIT-93 CA2: saída pública da migração que falha só tem etapa e resultado', () => {
  const ctx = montar();
  const r = implantar(ctx, { env: { STUB_MIGRAR_SAIDA: '1' } });
  assert.equal(r.status, 5);
  conferirSaidaPublica(r);
});

test('CIT-93 CA2: saída pública da tag fora da main (git real) só tem etapa e resultado', () => {
  const ctx = montar();
  const r = implantar(ctx, { args: ['v9.9.9', SHA_B] });
  assert.equal(r.status, 3);
  conferirSaidaPublica(r);
});

// ---------------------------------------------------------------------------
// Texto do instalador (caminhos e origem fixos, sem atalhos)
// ---------------------------------------------------------------------------

test('CIT-93 CA2: instalador com origem fixa, git archive, caminhos fixos e sem atalhos inseguros', () => {
  const texto = readFileSync(arquivoInstalador, 'utf8');
  const codigo = texto.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.ok(codigo.includes('https://github.com/cit-tecnologia/citmail.git'));
  assert.ok(codigo.includes('/var/lib/citmail/git'));
  assert.ok(codigo.includes('/etc/citmail/migracao.env'));
  assert.ok(codigo.includes('127.0.0.1:3200/api/health'));
  assert.ok(codigo.includes('git archive'));
  assert.doesNotMatch(codigo, /git (clone|checkout|worktree)\b|\brsync\b|\bcp -[a-zA-Z]*r/);
  assert.doesNotMatch(codigo, /\beval\b|\bset -[a-z]*x/);
  assert.ok(codigo.includes('--ignore-scripts'));
  assert.ok(codigo.includes('merge-base --is-ancestor'));
  assert.match(codigo, /flock -n 9/);
  assert.match(codigo, /chmod -R go-w/);
});
