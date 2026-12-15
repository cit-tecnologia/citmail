// CIT-95: artefatos estáticos do backup (scripts, unidades systemd, timer) e documentação. Leitura textual,
// como em `homologacao-arquivos.test.js`; a validação real (`systemd-analyze verify`) fica no roteiro da VPS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const dirDeploy = fileURLToPath(new URL('../deploy/homologacao/', import.meta.url));
const raizRepo = fileURLToPath(new URL('../../', import.meta.url));

const ler = (caminho) => readFile(caminho, 'utf8');
const lerDeploy = (nome) => ler(`${dirDeploy}${nome}`);

const DIR = '<diretorio-de-backup>';
const SERVICO = 'citmail-homolog-backup.service';
const TIMER = 'citmail-homolog-backup.timer';
const ALERTA = 'citmail-homolog-backup-alerta.service';
const SCRIPTS = ['backup.sh', 'restaurar.sh'];

const semComentarios = (texto) =>
  texto
    .split('\n')
    .map((linha) => linha.trim())
    .filter((linha) => linha && !linha.startsWith('#') && !linha.startsWith(';'));

function secoes(texto) {
  const resultado = {};
  let atual = null;
  for (const linha of semComentarios(texto)) {
    const m = /^\[(\w+)\]$/.exec(linha);
    if (m) {
      atual = m[1];
      resultado[atual] = [];
    } else if (atual) {
      resultado[atual].push(linha);
    }
  }
  return resultado;
}

// Linhas de código do script, com as continuações (`\`) unidas e sem comentários.
function comandos(texto) {
  return semComentarios(texto.replace(/\\\n/g, ' '));
}

const REDIRECIONA = /(?<![0-9&])>(?!&)|</;
const CHAMA_PG = /\b(pg_dump|pg_restore)\b/;

test('CIT-95 CA1: pg_dump e pg_restore só por redirecionamento (stdin/stdout), sem -f nem arquivo posicional', async () => {
  for (const nome of SCRIPTS) {
    const texto = await lerDeploy(nome);
    const chamadas = comandos(texto).filter(
      (linha) => CHAMA_PG.test(linha) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(linha) && !/^(echo|printf|command|\[|if \[)/.test(linha),
    );
    assert.ok(chamadas.length > 0, `${nome} deveria chamar pg_dump ou pg_restore`);
    for (const linha of chamadas) {
      assert.match(linha, REDIRECIONA, `${nome}: chamada sem redirecionamento: ${linha}`);
      // `-f /dev/null` é a saída descartada da leitura inteira; qualquer outro -f/--file seria o arquivo como argumento
      assert.doesNotMatch(linha, /(^|\s)(-f|--file)(\s+|=)(?!\/dev\/null)\S/, `${nome}: usa -f/--file: ${linha}`);
      // fora os redirecionamentos (`> "$parcial"`, `< "$arquivo"`), o arquivo não aparece como argumento
      const semRedirecao = linha.replace(/(?<![0-9&])\d*[<>]+\s*\S+/g, '');
      assert.doesNotMatch(semRedirecao, /\$\{?(arquivo|parcial|destino)\b|\.(dump|parcial)\b/i, `${nome}: arquivo posicional: ${linha}`);
    }
  }
});

test('CIT-95 CA1: backup.sh roda pg_dump e confere com pg_restore --list antes do mv', async () => {
  const linhas = comandos(await lerDeploy('backup.sh'));
  const dump = linhas.findIndex((l) => /pg_dump/.test(l) && /-Fc/.test(l));
  const lista = linhas.findIndex((l) => /pg_restore/.test(l) && /--list/.test(l));
  const mover = linhas.findIndex((l) => /^mv\b/.test(l) || /\bmv\s/.test(l));
  assert.ok(dump >= 0, 'sem pg_dump -Fc');
  assert.ok(lista > dump, '--list deve vir depois do dump');
  assert.ok(mover > lista, 'mv deve vir depois da conferência');
  assert.ok(linhas.some((l) => /^sync\b/.test(l)), 'sem sync antes do mv');
  assert.ok(linhas.some((l) => /^trap\b/.test(l)), 'sem trap para remover o parcial');
});

test('CIT-95 CA4/CA5: scripts com set -euo pipefail, umask 077, sem set -x nem source', async () => {
  for (const nome of SCRIPTS) {
    const texto = await lerDeploy(nome);
    const linhas = comandos(texto);
    assert.ok(linhas.includes('set -euo pipefail'), `${nome}: sem set -euo pipefail`);
    assert.ok(linhas.includes('umask 077'), `${nome}: sem umask 077`);
    assert.doesNotMatch(texto, /^\s*set\s+-[a-z]*x/m, `${nome}: usa set -x`);
    assert.doesNotMatch(texto, /^\s*(source|\.)\s/m, `${nome}: usa source`);
    assert.match(texto, /SUDO_USER/, `${nome}: overrides de teste devem ser ignorados sob SUDO_USER`);
  }
});

test('CIT-95 CA1: backup.sh lê o dump inteiro e exige pgmigrations na lista antes do mv', async () => {
  const linhas = comandos(await lerDeploy('backup.sh'));
  const lista = linhas.findIndex((l) => /pg_restore/.test(l) && /--list/.test(l));
  const exige = linhas.findIndex((l) => /grep -q .*TABLE DATA public pgmigrations/.test(l));
  const leitura = linhas.findIndex((l, i) => i > lista && /pg_restore/.test(l) && !/--list/.test(l));
  const mover = linhas.findIndex((l) => /^mv\b/.test(l));
  assert.ok(exige > lista, 'sem a exigência de pgmigrations depois do --list');
  assert.ok(leitura > exige, 'sem a leitura inteira do dump');
  assert.ok(mover > leitura, 'mv deve vir depois da leitura inteira');
});

test('CIT-95 CA3: retenção mantém os 7 mais recentes e backup.sh recusa diretório que seja link simbólico', async () => {
  const texto = await lerDeploy('backup.sh');
  assert.match(texto, /\[ "\$i" -lt 7 \]/);
  assert.match(texto, /\[ -L "\$dir" \]/);
  assert.match(texto, /rm -f -- "\$dir"\/citmail-"\$banco"-\*\.dump\.parcial/);
});

test('CIT-95 CA6: restaurar.sh roda como o login de migração, sem superusuário, sem senha na linha de comando e com grants', async () => {
  const texto = await lerDeploy('restaurar.sh');
  const restore = comandos(texto).find((l) => /pg_restore/.test(l) && /--dbname/.test(l));
  assert.match(restore, /-U "\$usuario"/);
  assert.match(restore, /--no-owner/);
  assert.doesNotMatch(restore, /--no-acl|-x\b/, 'sem --no-acl: os GRANT precisam voltar');
  assert.doesNotMatch(texto, /PGPASSWORD|--password|-W\b/);
  assert.match(texto, /postgres\|template0\|template1/);
  assert.match(texto, /exit 6/);
});

test('CIT-95 CA2: backup.sh compara dispositivos e não oferece como pular a checagem', async () => {
  const texto = await lerDeploy('backup.sh');
  assert.match(texto, /stat -c %d/);
  assert.match(texto, /SHOW data_directory/);
  assert.match(texto, /backup no mesmo disco do banco/);
  assert.doesNotMatch(texto, /CITMAIL_BACKUP_(PULAR|SKIP|IGNORAR|SEM)[A-Z_]*/);
});

test('CIT-95 CA4/CA5: serviço de backup com as diretivas e os placeholders do plano', async () => {
  const s = secoes(await lerDeploy(SERVICO));
  for (const esperada of [
    'Type=oneshot',
    'User=postgres',
    'UMask=0077',
    'ExecStart=/usr/local/lib/citmail-homolog/backup',
    'Environment=CITMAIL_BACKUP_BANCO=<banco>',
    `Environment=CITMAIL_BACKUP_DIR=${DIR}`,
    'NoNewPrivileges=true',
    'ProtectSystem=strict',
    'ProtectHome=true',
    'PrivateTmp=true',
    'PrivateDevices=true',
    'PrivateNetwork=true',
    'RestrictAddressFamilies=AF_UNIX',
    'CapabilityBoundingSet=',
    `ReadWritePaths=${DIR}`,
    'TimeoutStartSec=30min',
    'LogNamespace=citmail-homolog',
    `OnFailure=${ALERTA}`,
  ]) {
    assert.ok(s.Service?.includes(esperada) || s.Unit?.includes(esperada), `unidade sem ${esperada}`);
  }
  const exec = s.Service.find((l) => l.startsWith('ExecStart='));
  assert.doesNotMatch(exec, /npm|\bsh\b|bash/, 'ExecStart sem shell nem npm intermediário');
});

test('CIT-95 CA6: OnFailure= fica na seção [Unit] do serviço de backup', async () => {
  const s = secoes(await lerDeploy(SERVICO));
  assert.ok(s.Unit?.includes(`OnFailure=${ALERTA}`), '[Unit] sem OnFailure=');
});

test('CIT-95 CA5: timer diário às 03:30 de São Paulo, persistente e com atraso aleatório', async () => {
  const s = secoes(await lerDeploy(TIMER));
  for (const esperada of [
    'OnCalendar=*-*-* 03:30:00 America/Sao_Paulo',
    'Persistent=true',
    'RandomizedDelaySec=15min',
  ]) {
    assert.ok(s.Timer?.includes(esperada), `timer sem ${esperada}`);
  }
  assert.ok(s.Install?.includes('WantedBy=timers.target'), 'timer sem WantedBy=timers.target');
});

test('CIT-95 CA6: unidade de alerta roda a CLI como citmail-homolog sem ler backups nem migracao.env', async () => {
  const s = secoes(await lerDeploy(ALERTA));
  for (const esperada of [
    'User=citmail-homolog',
    'ExecStart=/usr/bin/node /srv/citmail-homolog/current/src/cli/alerta-backup.js',
    'EnvironmentFile=/etc/citmail-homolog/app.env',
    'Restart=on-failure',
    'RestartSec=30',
  ]) {
    assert.ok(s.Service?.includes(esperada), `alerta sem ${esperada}`);
  }
  for (const esperada of ['After=network-online.target', 'Wants=network-online.target', 'StartLimitIntervalSec=10min', 'StartLimitBurst=5']) {
    assert.ok(s.Unit?.includes(esperada), `[Unit] do alerta sem ${esperada}`);
  }
  const inacessiveis = s.Service.filter((l) => l.startsWith('InaccessiblePaths='));
  assert.ok(inacessiveis.length > 0, 'sem InaccessiblePaths=');
  const valor = inacessiveis.map((l) => l.slice('InaccessiblePaths='.length)).join(' ');
  // o hífen é obrigatório: sem ele, volume não montado derruba o alerta com 226/NAMESPACE
  assert.ok(valor.split(/\s+/).includes(`-${DIR}`), `InaccessiblePaths sem -${DIR}`);
  assert.ok(valor.split(/\s+/).includes('-/etc/citmail-homolog/migracao.env'), 'InaccessiblePaths sem migracao.env');
});

test('CIT-95 CA5: o placeholder do diretório de backup coincide nas três unidades', async () => {
  const servico = await lerDeploy(SERVICO);
  const alerta = await lerDeploy(ALERTA);
  const cantos = (texto) => new Set(texto.match(/<[a-z-]+>/g) ?? []);
  assert.ok(cantos(servico).has(DIR));
  assert.ok(cantos(alerta).has(DIR));
  assert.deepEqual([...cantos(servico)].filter((p) => p !== '<banco>').sort(), [DIR]);
});

const DOC = `${raizRepo}docs/homologacao-api.md`;

test('CIT-95 CA8: roteiro tem a seção "Backup e restauração" com os passos exigidos', async () => {
  const doc = await ler(DOC);
  assert.match(doc, /^#{1,4} Backup e restauração\s*$/m);
  const secao = doc.slice(doc.search(/^#{1,4} Backup e restauração\s*$/m));
  for (const termo of [
    '<banco>_quebrado_',
    'createdb',
    'citmail-homolog-api',
    'citmail-homolog-worker',
    'information_schema.tables',
    'RTO',
    '4 h',
    'descartável',
    'mais recente',
    '_aplicacao',
    'sudo -u postgres',
    'citmail-homolog-backup.timer',
    'PGPASSFILE',
    'a senha nunca vai na linha de comando',
    'migrar',
    'readlink',
    'dropdb <banco>_quebrado_',
    'citmail-<banco>-*.dump',
    'systemctl list-timers',
    'journalctl --namespace=citmail-homolog',
    'Timer desligado',
    'EXC-AAAAMMDD-XXXXXXXX',
    'fora do banco',
    'Pendência',
    'npm run exclusao -- listar',
  ]) {
    assert.ok(secao.toLowerCase().includes(termo.toLowerCase()), `a seção deveria conter "${termo}"`);
  }
});

test('CIT-95 CA8: a assinatura de restaurar.sh no roteiro é a do script (arquivo, banco, código 5)', async () => {
  const script = await lerDeploy('restaurar.sh');
  assert.match(script, /\$\{?1\b/);
  assert.match(script, /\$\{?2\b/);
  assert.match(script, /\^\[a-z0-9_\]\{1,53\}\$/);
  assert.match(script, /--exit-on-error/);
  assert.match(script, /--single-transaction/);
  assert.match(script, /exit 5\b/);
  assert.match(script, /uso: restaurar <arquivo.*> <banco>/);
  assert.match(await ler(DOC), /citmail-homolog\/restaurar <[a-z-]+>\/<arquivo> <banco>/);
});

test('CIT-95 CA8: checklist (itens Backup) tem os itens da instalação na VPS', async () => {
  const doc = await ler(DOC);
  const itens = doc.split('\n').filter((l) => /^- \[[ x]\] Backup/.test(l));
  const texto = itens.join('\n');
  for (const termo of [
    'lsblk',
    'PKNAME',
    'disco físico distinto',
    'systemctl enable --now citmail-homolog-backup.timer',
    'systemctl start citmail-homolog-backup.service',
    'chmod 755',
    'systemd-analyze verify',
  ]) {
    assert.ok(texto.includes(termo), `checklist de backup sem "${termo}"`);
  }
  assert.match(texto, /ensaio de restaura/i);
});

test('CIT-95 CA8: ADRs 0006 e 0011, README dos ADRs e CHANGELOG têm a revisão CIT-95', async () => {
  const adr0006 = await ler(`${raizRepo}docs/adr/0006-execucao-na-vps-proxy-e-backup.md`);
  assert.ok(adr0006.includes('CIT-95'));
  assert.match(adr0006, /age/);
  assert.match(adr0006, /#93/);
  const adr0011 = await ler(`${raizRepo}docs/adr/0011-alertas-da-equipe.md`);
  assert.ok(adr0011.includes('CIT-95'));
  assert.ok(adr0011.includes('alerta-backup.js'));
  assert.ok(adr0011.includes('OnFailure'));
  const readme = (await ler(`${raizRepo}docs/adr/README.md`)).split('\n');
  const linha = readme.find((l) => l.includes('Provedor do backup'));
  assert.ok(linha, 'linha do provedor do backup ausente');
  assert.ok(linha.includes('CIT-95'), 'a linha do provedor do backup deve citar CIT-95');
  assert.ok((await ler(`${raizRepo}CHANGELOG.md`)).includes('CIT-95'));
});

test('CIT-95 CA8: docs e arquivos de backup sem IP real', async () => {
  const ipReal = /\b(?!127\.0\.0\.1|0\.0\.0\.0|203\.0\.113\.)\d{1,3}(\.\d{1,3}){3}\b/;
  const alvos = [DOC, ...[...SCRIPTS, SERVICO, TIMER, ALERTA].map((n) => `${dirDeploy}${n}`)];
  for (const alvo of alvos) {
    assert.doesNotMatch(await ler(alvo), ipReal, alvo);
  }
});
