// CIT-57: executa o bash real de `deploy/homologacao/implantar.sh` e `migrar.sh` com stubs de
// `sudo`, `systemctl`, `npm` e `curl` num diretório temporário no PATH. Cada stub anexa
// "<nome> <argv completo>" a `chamadas.log` e imprime `usuario-ficticio` em stdout e stderr, para
// provar que nada disso chega à saída pública. Sem rede.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync, appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dirDeploy = fileURLToPath(new URL('../deploy/homologacao/', import.meta.url));
const NOVO = 'a'.repeat(40);
const ANTERIOR = 'b'.repeat(40);
const RUN = '123';
const WRAPPER_REAL = '/usr/local/lib/citmail-homolog/migrar';

const temporarios = [];
after(() => {
  for (const dir of temporarios) rmSync(dir, { recursive: true, force: true });
});

const SCRIPT_STUB = (nome, corpo) => `#!/bin/bash\necho "${nome} $*" >> "$STUB_CHAMADAS"\n${corpo}\n`;

const BIN_REAL = (nome) => (existsSync(`/usr/bin/${nome}`) ? `/usr/bin/${nome}` : `/bin/${nome}`);

const STUBS = {
  // registra o argv inteiro e despacha pelo basename do comando (sem emular SUDO_USER)
  sudo: `#!/bin/bash
echo "sudo $*" >> "$STUB_CHAMADAS"
args=("$@")
i=0
while [ "$i" -lt "\${#args[@]}" ]; do
  case "\${args[$i]}" in
    -n) i=$((i+1));;
    -u) i=$((i+2));;
    *) break;;
  esac
done
cmd="\${args[$i]}"
rest=("\${args[@]:$((i+1))}")
case "$(basename "$cmd")" in
  systemctl) exec systemctl "\${rest[@]}";;
  *) exec bash "$cmd" "\${rest[@]}";;
esac
`,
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
  npm: SCRIPT_STUB('npm', 'echo "umask $(umask)" >> "$STUB_CHAMADAS"\necho usuario-ficticio; echo usuario-ficticio >&2\nexit "${STUB_NPM_SAIDA:-0}"'),
  // mv e ln só registram a chamada e delegam ao binário real (prova da troca atômica do symlink)
  mv: `#!/bin/bash\necho "mv $*" >> "$STUB_CHAMADAS"\nexec ${BIN_REAL('mv')} "$@"\n`,
  ln: `#!/bin/bash\necho "ln $*" >> "$STUB_CHAMADAS"\nexec ${BIN_REAL('ln')} "$@"\n`,
  curl: SCRIPT_STUB('curl', `echo usuario-ficticio >&2
if [ "\${STUB_CURL_SAIDA:-0}" != "0" ]; then exit "$STUB_CURL_SAIDA"; fi
if [ -n "\${STUB_CURL_CORPO+x}" ]; then printf '%s' "$STUB_CURL_CORPO"; else printf '%s' '{"status":"ok","banco":"ok","nota":"usuario-ficticio"}'; fi`),
};

const MIGRADOR_FALSO = `const fs = require('fs');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_CHAMADAS, 'node-pg-migrate ' + argv.join(' ') + '\\n');
fs.writeFileSync(process.env.STUB_MIGRAR_DESTINO, JSON.stringify({ argv, databaseUrl: process.env.DATABASE_URL }));
console.log('usuario-ficticio');
console.error('usuario-ficticio');
process.exit(Number(process.env.STUB_MIGRAR_SAIDA || 0));
`;

// diretórios 700 e arquivos 600: o que o script precisa corrigir para o usuário de serviço ler o release
function restringir(dir) {
  for (const entrada of readdirSync(dir, { withFileTypes: true })) {
    const caminho = join(dir, entrada.name);
    if (entrada.isDirectory()) restringir(caminho);
    else chmodSync(caminho, 0o600);
  }
  chmodSync(dir, 0o700);
}

function popularRelease(dir, { migrador = true } = {}) {
  mkdirSync(join(dir, 'deploy'), { recursive: true });
  cpSync(dirDeploy, join(dir, 'deploy', 'homologacao'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{}\n');
  if (migrador) {
    const bin = join(dir, 'node_modules', 'node-pg-migrate', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'node-pg-migrate.js'), MIGRADOR_FALSO);
  }
  restringir(dir);
}

function montar({ atual, releases = [], existentes = [], envio = NOVO, comEnvio = true, wrapperAlterado = false } = {}) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cit57-')));
  temporarios.push(tmp);
  const raiz = join(tmp, 'raiz');
  const dirReleases = join(raiz, 'releases');
  const bin = join(tmp, 'bin');
  mkdirSync(dirReleases, { recursive: true });
  mkdirSync(bin);
  for (const [nome, conteudo] of Object.entries(STUBS)) {
    writeFileSync(join(bin, nome), conteudo);
    chmodSync(join(bin, nome), 0o755);
  }
  const chamadas = join(tmp, 'chamadas.log');
  writeFileSync(chamadas, '');

  if (comEnvio) popularRelease(join(dirReleases, `.envio-${envio}-${RUN}`));
  for (const sha of existentes) popularRelease(join(dirReleases, sha));
  for (const { sha, marcador, semMigrador } of releases) {
    const dir = join(dirReleases, sha);
    mkdirSync(dir, { recursive: true });
    if (!semMigrador) popularRelease(dir);
    if (marcador !== undefined) writeFileSync(join(dir, '.implantado-em'), `${marcador}\n`);
  }
  if (atual) {
    if (!existsSync(join(dirReleases, atual))) popularRelease(join(dirReleases, atual));
    symlinkSync(join(dirReleases, atual), join(raiz, 'current'));
  }

  const dirWrapper = join(tmp, 'wrapper');
  mkdirSync(dirWrapper);
  const migrar = join(dirWrapper, 'migrar');
  copyFileSync(join(dirDeploy, 'migrar.sh'), migrar);
  chmodSync(migrar, 0o755);
  if (wrapperAlterado) appendFileSync(migrar, '#\n');

  const envMigracao = join(tmp, 'migracao.env');
  writeFileSync(envMigracao, 'DATABASE_URL=postgres://migrador:segredo-ficticio@127.0.0.1/x\n');

  return {
    tmp, raiz, dirReleases, bin, chamadas, migrar, envMigracao,
    destinoMigracao: join(tmp, 'migracao-saida.json'),
    envio: join(dirReleases, `.envio-${envio}-${RUN}`),
  };
}

function ambiente(ctx, extra = {}) {
  return {
    PATH: `${ctx.bin}:/usr/bin:/bin`,
    HOME: ctx.tmp,
    CITMAIL_HOMOLOG_RAIZ: ctx.raiz,
    CITMAIL_HOMOLOG_MIGRAR: ctx.migrar,
    CITMAIL_HOMOLOG_ENV_MIGRACAO: ctx.envMigracao,
    CITMAIL_HOMOLOG_NODE: process.execPath,
    CITMAIL_HOMOLOG_SAUDE_TENTATIVAS: '3',
    CITMAIL_HOMOLOG_SAUDE_INTERVALO: '0',
    CITMAIL_HOMOLOG_WORKER_INTERVALO: '0',
    STUB_CHAMADAS: ctx.chamadas,
    STUB_MIGRAR_DESTINO: ctx.destinoMigracao,
    ...extra,
  };
}

function implantar(ctx, { sha = NOVO, runId = RUN, env = {} } = {}) {
  const script = join(ctx.envio, 'deploy', 'homologacao', 'implantar.sh');
  // o chamador (ssh no servidor) pode ter umask 077: o script não pode propagá-la ao release
  return spawnSync('sh', ['-c', 'umask 077; exec "$@"', 'sh', 'bash', script, sha, runId], {
    env: ambiente(ctx, env), encoding: 'utf8', timeout: 60000,
  });
}

const log = (ctx) => readFileSync(ctx.chamadas, 'utf8').split('\n').filter(Boolean);
const alvoDe = (caminho) => realpathSync(caminho);
const alvoCurrent = (ctx) => alvoDe(join(ctx.raiz, 'current'));
const caminhoRelease = (ctx, sha) => realpathSync(join(ctx.dirReleases, sha));
const SEM_SYSTEMCTL = (linhas) => linhas.filter((l) => l.startsWith('systemctl') || /^sudo .*systemctl/.test(l));

test('CIT-57 CA2: caminho feliz na ordem', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const linhas = log(ctx);
  const esperadas = [
    /^npm ci --omit=dev --ignore-scripts$/,
    new RegExp(`^sudo -n -u citmail-homolog ${ctx.migrar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} ${NOVO}$`),
    /^node-pg-migrate up -m migrations$/,
    /^sudo -n \/usr\/bin\/systemctl restart citmail-homolog-api\.service$/,
    /^sudo -n \/usr\/bin\/systemctl restart citmail-homolog-worker\.service$/,
    /^curl .*http:\/\/127\.0\.0\.1:3100\/api\/health/,
    /^systemctl is-active citmail-homolog-worker\.service$/,
    /^systemctl is-active citmail-homolog-worker\.service$/,
  ];
  let posicao = -1;
  for (const esperada of esperadas) {
    const achada = linhas.findIndex((linha, i) => i > posicao && esperada.test(linha));
    assert.ok(achada !== -1, `faltou, na ordem, ${esperada} em:\n${linhas.join('\n')}`);
    posicao = achada;
  }
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, NOVO));
  assert.ok(!existsSync(ctx.envio), 'o envio deveria ter sido movido');
  assert.ok(existsSync(join(ctx.dirReleases, NOVO, '.implantado-em')));
});

test('CIT-57 CA2: primeiro deploy sem current cria current e não poda', () => {
  const ctx = montar({ releases: [{ sha: 'c'.repeat(40) }] });
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, NOVO));
  assert.ok(existsSync(join(ctx.dirReleases, 'c'.repeat(40))));
});

test('CIT-57 CA2: mesmo sha já em current só reinicia e verifica', () => {
  const ctx = montar({ atual: NOVO });
  mkdirSync(join(ctx.dirReleases, NOVO, 'node_modules'), { recursive: true });
  writeFileSync(join(ctx.dirReleases, NOVO, 'node_modules', 'marcador'), 'x');
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const linhas = log(ctx);
  assert.ok(!linhas.some((l) => l.startsWith('npm')));
  assert.ok(!linhas.some((l) => l.startsWith('node-pg-migrate')));
  assert.ok(!linhas.some((l) => l.includes(ctx.migrar)));
  assert.equal(linhas.filter((l) => /^sudo -n \/usr\/bin\/systemctl restart citmail-homolog-(api|worker)\.service$/.test(l)).length, 2);
  assert.ok(linhas.some((l) => /^curl .*127\.0\.0\.1:3100\/api\/health/.test(l)));
  assert.ok(linhas.some((l) => l.startsWith('systemctl is-active')));
  assert.ok(existsSync(join(ctx.dirReleases, NOVO, 'node_modules', 'marcador')));
  assert.ok(!existsSync(ctx.envio));
});

test('CIT-57 CA2: mesmo sha já em current grava o marcador .implantado-em', () => {
  const ctx = montar({ atual: NOVO });
  assert.ok(!existsSync(join(ctx.dirReleases, NOVO, '.implantado-em')));
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(join(ctx.dirReleases, NOVO, '.implantado-em'), 'utf8'), /^\d+\n$/);
});

test('CIT-57 CA2: sha antigo já existente fora de current roda npm ci e migração no release existente, sem mv', () => {
  const ctx = montar({ atual: ANTERIOR, existentes: [NOVO] });
  writeFileSync(join(ctx.dirReleases, NOVO, 'marca-existente'), 'x');
  writeFileSync(join(ctx.envio, 'marca-envio'), 'x');
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const linhas = log(ctx);
  assert.ok(linhas.some((l) => l === 'npm ci --omit=dev --ignore-scripts'));
  assert.ok(linhas.some((l) => l === 'node-pg-migrate up -m migrations'));
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, NOVO));
  assert.ok(existsSync(join(ctx.dirReleases, NOVO, 'marca-existente')));
  assert.ok(!existsSync(join(ctx.dirReleases, NOVO, 'marca-envio')));
  assert.ok(!existsSync(ctx.envio));
});

test('CIT-57 CA2: migração falha, sai com 5, current intacto e nenhum systemctl', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx, { env: { STUB_MIGRAR_SAIDA: '1' } });
  assert.equal(r.status, 5);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
  assert.deepEqual(SEM_SYSTEMCTL(log(ctx)), []);
});

test('CIT-57 CA2: wrapper diferente do release sai com 3 sem migrar nem reiniciar', () => {
  const ctx = montar({ atual: ANTERIOR, wrapperAlterado: true });
  const r = implantar(ctx);
  assert.equal(r.status, 3);
  const linhas = log(ctx);
  assert.ok(!linhas.some((l) => l.startsWith('node-pg-migrate')));
  assert.deepEqual(SEM_SYSTEMCTL(linhas), []);
});

const ARGUMENTOS_INVALIDOS = [
  ['sha curto', 'abc', RUN, true],
  ['sha em maiúsculas', 'A'.repeat(40), RUN, true],
  ['sha com injeção', `${'a'.repeat(40)};id`, RUN, true],
  ['run_id com injeção', NOVO, '1;id', true],
  ['envio inexistente', NOVO, RUN, false],
];
for (const [rotulo, sha, runId, comEnvio] of ARGUMENTOS_INVALIDOS) {
  test(`CIT-57 CA2: argumento inválido sai com 2 sem rodar comando (${rotulo})`, () => {
    const ctx = montar({ atual: ANTERIOR, comEnvio });
    // o script de um envio válido é usado só para localizar o arquivo; sem envio, usa a cópia do repositório
    const script = comEnvio ? join(ctx.envio, 'deploy', 'homologacao', 'implantar.sh') : join(dirDeploy, 'implantar.sh');
    const r = spawnSync('bash', [script, sha, runId], { env: ambiente(ctx), encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 2, r.stderr);
    assert.equal(readFileSync(ctx.chamadas, 'utf8'), '');
    assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, ANTERIOR));
  });
}

test('CIT-57 CA2: npm ci falha e sai com 4', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx, { env: { STUB_NPM_SAIDA: '1' } });
  assert.equal(r.status, 4);
  assert.deepEqual(SEM_SYSTEMCTL(log(ctx)), []);
});

test('CIT-57 CA2: restart falha, sai com 6 com current já trocado e Rollback no stderr', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx, { env: { STUB_SYSTEMCTL_SAIDA: '1' } });
  assert.equal(r.status, 6);
  assert.match(r.stderr, /Rollback/);
  assert.equal(alvoCurrent(ctx), caminhoRelease(ctx, NOVO));
});

test('CIT-57 CA2: toda chamada a sudo usa -n e casa com uma linha do sudoers.modelo', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);

  const sudoers = readFileSync(join(dirDeploy, 'sudoers.modelo'), 'utf8')
    .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((linha) => {
      const m = /^<usuario-de-deploy>\s+ALL=\((\S+)\)\s+NOPASSWD:\s+(\S+)(?:\s+(.*))?$/.exec(linha);
      assert.ok(m, `linha de sudoers fora do formato esperado: ${linha}`);
      return { alvo: m[1], comando: m[2], argumentos: m[3], usos: 0 };
    });

  const chamadasSudo = log(ctx).filter((l) => l.startsWith('sudo '));
  assert.ok(chamadasSudo.length >= 3);
  for (const linha of chamadasSudo) {
    const tokens = linha.split(' ').slice(1);
    assert.equal(tokens[0], '-n', `sudo sem -n: ${linha}`);
    let i = 1;
    let alvo = 'root';
    if (tokens[i] === '-u') {
      alvo = tokens[i + 1];
      i += 2;
    }
    let comando = tokens[i];
    const argumentos = tokens.slice(i + 1);
    if (comando === ctx.migrar) comando = WRAPPER_REAL;
    const regra = sudoers.find((s) => {
      if (s.alvo !== alvo || s.comando !== comando) return false;
      // sem argumentos na regra, o sudoers aceita qualquer argumento (o sha do wrapper)
      return s.argumentos === undefined || s.argumentos === argumentos.join(' ');
    });
    assert.ok(regra, `chamada sem regra no sudoers.modelo: ${linha}`);
    regra.usos += 1;
  }
  for (const regra of sudoers) {
    assert.ok(regra.usos > 0, `regra do sudoers nunca usada: ${regra.comando} ${regra.argumentos ?? ''}`);
  }
});

test('CIT-57 CA2: migrar.sh carrega o env sem source e preserva o valor literal', () => {
  const ctx = montar({ comEnvio: false, existentes: [NOVO] });
  const valor = "postgres://migrador:s$e`g'redo-ficticio@127.0.0.1/x";
  writeFileSync(ctx.envMigracao, `DATABASE_URL=${valor}\n`);
  const r = spawnSync('bash', [join(dirDeploy, 'migrar.sh'), NOVO], { env: ambiente(ctx), encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const saida = JSON.parse(readFileSync(ctx.destinoMigracao, 'utf8'));
  assert.equal(saida.databaseUrl, valor);
  assert.deepEqual(saida.argv, ['up', '-m', 'migrations']);
});

test('CIT-57 CA2: migrar.sh ignora os overrides quando SUDO_USER está definido', () => {
  const ctx = montar({ comEnvio: false, existentes: [NOVO] });
  const r = spawnSync('bash', [join(dirDeploy, 'migrar.sh'), NOVO], {
    env: ambiente(ctx, { SUDO_USER: 'deploy' }), encoding: 'utf8', timeout: 60000,
  });
  assert.notEqual(r.status, 0);
  assert.ok(!existsSync(ctx.destinoMigracao), 'a migração falsa não deveria ter sido chamada');
});

test('CIT-57 CA5: health sem banco ok esgota as tentativas e sai com 7', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx, { env: { STUB_CURL_CORPO: '{"status":"indisponivel","banco":"indisponivel"}' } });
  assert.equal(r.status, 7);
  assert.equal(log(ctx).filter((l) => l.startsWith('curl ')).length, 3);
  assert.match(r.stderr, /Rollback/);
});

test('CIT-57 CA5: curl falhando com saída 7 também esgota e sai com 7', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx, { env: { STUB_CURL_SAIDA: '7' } });
  assert.equal(r.status, 7);
  assert.equal(log(ctx).filter((l) => l.startsWith('curl ')).length, 3);
});

test('CIT-57 CA5: worker failed depois do health sai com 8 e cita Rollback', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx, { env: { STUB_IS_ACTIVE: 'failed' } });
  assert.equal(r.status, 8);
  assert.match(r.stderr, /Rollback/);
});

function conferirSaidaPublica(r) {
  const publico = `${r.stdout}${r.stderr}`;
  assert.ok(!publico.includes('usuario-ficticio'), `vazou saída da VPS:\n${publico}`);
  assert.ok(!publico.includes('segredo-ficticio'), `vazou segredo:\n${publico}`);
  for (const linha of publico.split('\n').filter((l) => l.trim())) {
    assert.match(linha, /^(etapa|resultado): /, `linha fora do formato público: ${linha}`);
  }
}

test('CIT-57 CA4: saída pública do caminho feliz só tem etapa e resultado, e o log fica em 600', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  conferirSaidaPublica(r);
  const arquivoLog = join(ctx.raiz, 'implantacoes', `${NOVO}-${RUN}.log`);
  assert.ok(existsSync(arquivoLog));
  assert.equal(statSync(arquivoLog).mode & 0o777, 0o600);
  assert.ok(readFileSync(arquivoLog, 'utf8').includes('usuario-ficticio'));
});

test('CIT-57 CA4: saída pública da migração que falha só tem etapa e resultado', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx, { env: { STUB_MIGRAR_SAIDA: '1' } });
  assert.equal(r.status, 5);
  conferirSaidaPublica(r);
});

test('CIT-57 D3: poda mantém os 5 mais recentes pelo marcador, o anterior e o release sem marcador', () => {
  const sha = (c) => c.repeat(40);
  const releases = ['1', '2', '3', '4', '5', '6', '7'].map((c) => ({ sha: sha(c), marcador: Number(c) }));
  releases.push({ sha: sha('c') });
  const ctx = montar({ atual: sha('1'), releases });
  const velho = join(ctx.dirReleases, `.envio-${sha('d')}-99`);
  mkdirSync(velho);
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const esperados = [NOVO, sha('7'), sha('6'), sha('5'), sha('4'), sha('1'), sha('c')].sort();
  assert.deepEqual(readdirSync(ctx.dirReleases).sort(), esperados);
});

test('CIT-57 CA4: npm roda com umask 0022 mesmo com o chamador em 077, e release, marcador, implantacoes e log ficam com as permissões certas', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(log(ctx).includes('umask 0022'), `umask do npm:\n${log(ctx).join('\n')}`);
  const modo = (caminho) => statSync(caminho).mode & 0o777;
  assert.equal(modo(join(ctx.dirReleases, NOVO)), 0o755);
  assert.equal(modo(join(ctx.dirReleases, NOVO, 'package.json')), 0o644);
  assert.equal(modo(join(ctx.dirReleases, NOVO, 'deploy', 'homologacao')), 0o755);
  assert.equal(modo(join(ctx.dirReleases, NOVO, 'deploy', 'homologacao', 'migrar.sh')), 0o644);
  assert.equal(modo(join(ctx.dirReleases, NOVO, '.implantado-em')), 0o644);
  assert.equal(modo(join(ctx.raiz, 'implantacoes')), 0o700);
  assert.equal(modo(join(ctx.raiz, 'implantacoes', `${NOVO}-${RUN}.log`)), 0o600);
});

test('CIT-57 CA5: NRestarts do worker crescendo durante a verificação sai com 8', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx, { env: { STUB_NRESTARTS_1: '2', STUB_NRESTARTS_2: '3' } });
  assert.equal(r.status, 8);
  assert.match(r.stderr, /Rollback/);
});

test('CIT-57 CA5: NRestarts estável com worker active passa', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx, { env: { STUB_NRESTARTS_1: '2', STUB_NRESTARTS_2: '2' } });
  assert.equal(r.status, 0, r.stderr);
  const linhas = log(ctx);
  assert.equal(linhas.filter((l) => l.startsWith('systemctl show -p NRestarts --value citmail-homolog-worker.service')).length, 2);
});

test('CIT-57 CA5: NRestarts ilegível sai com 8', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx, { env: { STUB_NRESTARTS_1: 'indisponivel' } });
  assert.equal(r.status, 8);
});

test('CIT-57 CA2: troca de current é atômica, com link temporário e mv -T', () => {
  const ctx = montar({ atual: ANTERIOR });
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  const linhas = log(ctx);
  const temporario = join(ctx.raiz, `.current-${RUN}`);
  const iLn = linhas.indexOf(`ln -sfn releases/${NOVO} ${temporario}`);
  const iMv = linhas.indexOf(`mv -T ${temporario} ${join(ctx.raiz, 'current')}`);
  assert.ok(iLn !== -1, `faltou o link temporário:\n${linhas.join('\n')}`);
  assert.ok(iMv > iLn, 'faltou o mv -T do link temporário sobre current');
  assert.ok(!linhas.some((l) => l.startsWith('ln ') && l.endsWith(` ${join(ctx.raiz, 'current')}`)), 'ln direto em current');
  assert.ok(!existsSync(temporario));
});

test('CIT-57 CA2: envios órfãos de outras execuções são removidos no caso atual', () => {
  const ctx = montar({ atual: NOVO });
  const orfao = join(ctx.dirReleases, `.envio-${'d'.repeat(40)}-99`);
  mkdirSync(orfao);
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(orfao));
  assert.ok(!existsSync(ctx.envio));
});

test('CIT-57 CA2: envios órfãos são removidos também no primeiro deploy', () => {
  const ctx = montar();
  const orfao = join(ctx.dirReleases, `.envio-${'d'.repeat(40)}-99`);
  mkdirSync(orfao);
  const r = implantar(ctx);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(orfao));
});

test('CIT-57 CA2: envio desta execução é mantido quando a implantação falha', () => {
  const ctx = montar({ atual: ANTERIOR, existentes: [NOVO] });
  const r = implantar(ctx, { env: { STUB_MIGRAR_SAIDA: '1' } });
  assert.equal(r.status, 5);
  assert.ok(existsSync(ctx.envio));
});

test('CIT-57 CA2: migrar.sh com uso inválido sai com 2 sem chamar a migração', () => {
  const ctx = montar({ comEnvio: false, existentes: [NOVO] });
  for (const args of [[], ['abc'], [NOVO, 'extra'], ['A'.repeat(40)]]) {
    const r = spawnSync('bash', [join(dirDeploy, 'migrar.sh'), ...args], { env: ambiente(ctx), encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 2, `args ${JSON.stringify(args)}: ${r.stderr}`);
  }
  assert.ok(!existsSync(ctx.destinoMigracao));
});

for (const [rotulo, opcoes] of [['release existente', { atual: ANTERIOR, existentes: [NOVO] }], ['mesmo sha em current', { atual: NOVO }]]) {
  test(`CIT-57 CA4: diretório do release fica 755 antes do npm ci (${rotulo})`, () => {
    const ctx = montar(opcoes);
    assert.equal(statSync(join(ctx.dirReleases, NOVO)).mode & 0o777, 0o700);
    const r = implantar(ctx);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(statSync(join(ctx.dirReleases, NOVO)).mode & 0o777, 0o755);
  });
}
