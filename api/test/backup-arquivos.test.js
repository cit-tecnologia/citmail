// CIT-95, CIT-411: artefatos estáticos do backup (scripts compartilhados em `deploy/comum/`, unidades systemd
// e timers da homologação e da produção) e documentação. Leitura textual, como em `homologacao-arquivos.test.js`;
// a validação real (`systemd-analyze verify`) fica no roteiro da VPS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const dirDeploy = fileURLToPath(new URL('../deploy/homologacao/', import.meta.url));
const dirComum = fileURLToPath(new URL('../deploy/comum/', import.meta.url));
const dirProducao = fileURLToPath(new URL('../deploy/producao/', import.meta.url));
const raizRepo = fileURLToPath(new URL('../../', import.meta.url));

const ler = (caminho) => readFile(caminho, 'utf8');
const lerDeploy = (nome) => ler(`${dirDeploy}${nome}`);
const lerComum = (nome) => ler(`${dirComum}${nome}`);
const lerProducao = (nome) => ler(`${dirProducao}${nome}`);

const DIR = '<diretorio-de-backup>';
const SERVICO = 'citmail-homolog-backup.service';
const TIMER = 'citmail-homolog-backup.timer';
const ALERTA = 'citmail-homolog-backup-alerta.service';
const SCRIPTS = ['backup.sh', 'restaurar.sh'];
const SERVICO_PROD = 'citmail-backup.service';
const TIMER_PROD = 'citmail-backup.timer';
const ALERTA_PROD = 'citmail-backup-alerta.service';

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
    const texto = await lerComum(nome);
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
  const linhas = comandos(await lerComum('backup.sh'));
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
    const texto = await lerComum(nome);
    const linhas = comandos(texto);
    assert.ok(linhas.includes('set -euo pipefail'), `${nome}: sem set -euo pipefail`);
    assert.ok(linhas.includes('umask 077'), `${nome}: sem umask 077`);
    assert.doesNotMatch(texto, /^\s*set\s+-[a-z]*x/m, `${nome}: usa set -x`);
    assert.doesNotMatch(texto, /^\s*(source|\.)\s/m, `${nome}: usa source`);
    assert.match(texto, /SUDO_USER/, `${nome}: overrides de teste devem ser ignorados sob SUDO_USER`);
  }
});

test('CIT-95 CA1: backup.sh lê o dump inteiro e exige pgmigrations na lista antes do mv', async () => {
  const linhas = comandos(await lerComum('backup.sh'));
  const lista = linhas.findIndex((l) => /pg_restore/.test(l) && /--list/.test(l));
  const exige = linhas.findIndex((l) => /grep -q .*TABLE DATA public pgmigrations/.test(l));
  const leitura = linhas.findIndex((l, i) => i > lista && /pg_restore/.test(l) && !/--list/.test(l));
  const mover = linhas.findIndex((l) => /^mv\b/.test(l));
  assert.ok(exige > lista, 'sem a exigência de pgmigrations depois do --list');
  assert.ok(leitura > exige, 'sem a leitura inteira do dump');
  assert.ok(mover > leitura, 'mv deve vir depois da leitura inteira');
});

test('CIT-95 CA3: retenção mantém os mais recentes (CITMAIL_BACKUP_MINIMO, padrão 7) e backup.sh recusa diretório que seja link simbólico', async () => {
  const texto = await lerComum('backup.sh');
  assert.match(texto, /\[ "\$i" -lt "\$minimo" \]/);
  assert.match(texto, /minimo="\$\{CITMAIL_BACKUP_MINIMO:-7\}"/);
  assert.match(texto, /\[ -L "\$dir" \]/);
  assert.match(texto, /rm -f -- "\$dir"\/citmail-"\$banco"-\*\.dump\.parcial/);
});

test('CIT-95 CA6: restaurar.sh roda como o login de migração, sem superusuário, sem senha na linha de comando e com grants', async () => {
  const texto = await lerComum('restaurar.sh');
  const restore = comandos(texto).find((l) => /pg_restore/.test(l) && /--dbname/.test(l));
  assert.match(restore, /-U "\$usuario"/);
  assert.match(restore, /--no-owner/);
  assert.doesNotMatch(restore, /--no-acl|-x\b/, 'sem --no-acl: os GRANT precisam voltar');
  assert.doesNotMatch(texto, /PGPASSWORD|--password|-W\b/);
  assert.match(texto, /postgres\|template0\|template1/);
  assert.match(texto, /exit 6/);
});

test('CIT-95 CA2, CIT-411: backup.sh compara dispositivos e só aceita o mesmo disco com CITMAIL_BACKUP_MESMO_DISCO=permitido', async () => {
  const texto = await lerComum('backup.sh');
  assert.match(texto, /stat -c %d/);
  assert.match(texto, /SHOW data_directory/);
  assert.match(texto, /backup no mesmo disco do banco/);
  assert.match(texto, /\[ "\$mesmo_disco" != permitido \]/);
  assert.doesNotMatch(texto, /CITMAIL_BACKUP_(PULAR|SKIP|IGNORAR|SEM)[A-Z_]*/);
});

test('CIT-411: noclobber (set -C) só em volta do redirecionamento do pg_dump para o .parcial', async () => {
  const linhas = comandos(await lerComum('backup.sh'));
  const dump = linhas.findIndex((l) => /pg_dump/.test(l) && /-Fc/.test(l));
  assert.equal(linhas[dump - 1], 'set -C');
  assert.equal(linhas[dump + 1], 'set +C');
  assert.equal(linhas.filter((l) => /^set [-+]C$/.test(l)).length, 2);
});

test('CIT-411: backup.sh confere o espaço livre antes do pg_dump e documenta o código 7', async () => {
  const texto = await lerComum('backup.sh');
  const linhas = comandos(texto);
  const espaco = linhas.findIndex((l) => /df --output=avail -B1/.test(l));
  const dump = linhas.findIndex((l) => /pg_dump/.test(l) && /-Fc/.test(l));
  assert.ok(espaco >= 0 && espaco < dump, 'df antes do pg_dump');
  assert.match(texto, /exit 7/);
  assert.match(texto, /7 espaço livre insuficiente/);
});

test('CIT-411: backup.sh só abre o dump ao grupo (chmod 640) depois da leitura inteira e logo antes do mv', async () => {
  const linhas = comandos(await lerComum('backup.sh'));
  const leitura = linhas.findIndex((l) => /pg_restore"? -f \/dev\/null/.test(l));
  const chmod = linhas.findIndex((l) => /^chmod 640 "\$parcial"$/.test(l));
  const mover = linhas.findIndex((l) => /^mv\b/.test(l));
  assert.ok(leitura >= 0 && chmod > leitura, 'chmod 640 deve vir depois da leitura inteira');
  assert.ok(mover > chmod, 'mv deve vir depois do chmod 640');
  assert.equal(linhas.filter((l) => /\bchmod\b/.test(l)).length, 1, 'um único chmod no script');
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
    'WorkingDirectory=/srv/citmail-homolog/current',
    'ExecStart=/usr/bin/node src/cli/alerta-backup.js',
    'EnvironmentFile=/etc/citmail-homolog/alerta.env',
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

test('CIT-490: o alerta da homologação lê só o alerta.env, com o app.env inacessível', async () => {
  const s = secoes(await lerDeploy(ALERTA));
  const arquivos = s.Service.filter((l) => l.startsWith('EnvironmentFile='));
  assert.deepEqual(arquivos, ['EnvironmentFile=/etc/citmail-homolog/alerta.env']);
  const valor = s.Service.filter((l) => l.startsWith('InaccessiblePaths='))
    .map((l) => l.slice('InaccessiblePaths='.length)).join(' ').split(/\s+/);
  for (const caminho of ['-/etc/citmail-homolog/app.env', '-/etc/citmail-homolog/migracao.env', `-${DIR}`]) {
    assert.ok(valor.includes(caminho), `InaccessiblePaths sem ${caminho}`);
  }
});

test('CIT-95 CA5: o placeholder do diretório de backup coincide nas três unidades', async () => {
  const servico = await lerDeploy(SERVICO);
  const alerta = await lerDeploy(ALERTA);
  const cantos = (texto) => new Set(texto.match(/<[a-z-]+>/g) ?? []);
  assert.ok(cantos(servico).has(DIR));
  assert.ok(cantos(alerta).has(DIR));
  assert.deepEqual([...cantos(servico)].filter((p) => p !== '<banco>').sort(), [DIR]);
});

test('CIT-411: a unidade de backup da homologação continua sem as configurações novas (diário, 700, 7 mínimos, sem piso de espaço)', async () => {
  const servico = await lerDeploy(SERVICO);
  assert.doesNotMatch(servico, /CITMAIL_BACKUP_(MESMO_DISCO|GRUPO|MINIMO|LIVRE_MB)/);
});

test('CIT-411: o alerta da homologação fixa a própria unidade (com NODE_ENV=production, sem ela sairia unidade=-)', async () => {
  const s = secoes(await lerDeploy(ALERTA));
  assert.ok(s.Service.includes('Environment=CITMAIL_BACKUP_UNIDADE=citmail-homolog-backup.service'));
});

test('CIT-411: os scripts de backup ficam só em deploy/comum (não há cópia em deploy/homologacao nem em deploy/producao)', async () => {
  for (const dir of [dirDeploy, dirProducao]) {
    const nomes = await readdir(dir);
    for (const nome of SCRIPTS) assert.ok(!nomes.includes(nome), `${dir}${nome} deveria estar em deploy/comum`);
  }
});

test('CIT-411: serviço de backup da produção com o endurecimento da homologação e as configurações do disco único', async () => {
  const s = secoes(await lerProducao(SERVICO_PROD));
  for (const esperada of [
    'Type=oneshot',
    'User=postgres',
    'Group=postgres',
    'UMask=0077',
    'ExecStart=/usr/local/lib/citmail/backup',
    'Environment=CITMAIL_BACKUP_BANCO=<banco>',
    `Environment=CITMAIL_BACKUP_DIR=${DIR}`,
    'Environment=CITMAIL_BACKUP_MESMO_DISCO=permitido',
    'Environment=CITMAIL_BACKUP_GRUPO=citmail-backup',
    'Environment=CITMAIL_BACKUP_MINIMO=28',
    'Environment=CITMAIL_BACKUP_LIVRE_MB=5120',
    'ProtectKernelTunables=true',
    'ProtectKernelModules=true',
    'ProtectControlGroups=true',
    'ProtectProc=invisible',
    'RestrictNamespaces=true',
    'RestrictSUIDSGID=true',
    'LockPersonality=true',
    'MemoryDenyWriteExecute=true',
    'SystemCallArchitectures=native',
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
    'LogNamespace=citmail',
  ]) {
    assert.ok(s.Service?.includes(esperada), `[Service] da produção sem ${esperada}`);
  }
  assert.ok(s.Unit?.includes(`OnFailure=${ALERTA_PROD}`), '[Unit] sem OnFailure= da produção');
  assert.ok(s.Unit?.includes('After=postgresql.service'));
  // o mesmo endurecimento da homologação, linha a linha, fora o que muda por ambiente
  const daHomolog = secoes(await lerDeploy(SERVICO)).Service
    .filter((l) => !/^(ExecStart|LogNamespace)=/.test(l));
  for (const linha of daHomolog) assert.ok(s.Service.includes(linha), `produção sem ${linha}`);
  const exec = s.Service.find((l) => l.startsWith('ExecStart='));
  assert.doesNotMatch(exec, /npm|\bsh\b|bash/);
});

test('CIT-411: timer da produção a cada 6 h de São Paulo, persistente e com até 10 min de atraso', async () => {
  const s = secoes(await lerProducao(TIMER_PROD));
  for (const esperada of ['OnCalendar=*-*-* 00/6:00:00 America/Sao_Paulo', 'Persistent=true', 'RandomizedDelaySec=10min']) {
    assert.ok(s.Timer?.includes(esperada), `timer sem ${esperada}`);
  }
  assert.equal(s.Timer.filter((l) => l.startsWith('OnCalendar=')).length, 1);
  assert.ok(s.Install?.includes('WantedBy=timers.target'));
});

test('CIT-411: alerta da produção roda a CLI como citmail, com a unidade de produção, sem ler backups nem migracao.env', async () => {
  const s = secoes(await lerProducao(ALERTA_PROD));
  for (const esperada of [
    'Type=oneshot',
    'User=citmail',
    'Group=citmail',
    'WorkingDirectory=/srv/citmail/current',
    'EnvironmentFile=/etc/citmail/alerta.env',
    'Environment=CITMAIL_BACKUP_UNIDADE=citmail-backup.service',
    'ExecStart=/usr/bin/node src/cli/alerta-backup.js',
    'Restart=on-failure',
    'RestartSec=30',
    'TimeoutStartSec=2min',
    'NoNewPrivileges=true',
    'ProtectSystem=strict',
    'ProtectHome=true',
    'PrivateTmp=true',
    'LogNamespace=citmail',
  ]) {
    assert.ok(s.Service?.includes(esperada), `alerta da produção sem ${esperada}`);
  }
  for (const esperada of ['After=network-online.target', 'Wants=network-online.target', 'StartLimitIntervalSec=10min', 'StartLimitBurst=5']) {
    assert.ok(s.Unit?.includes(esperada), `[Unit] do alerta da produção sem ${esperada}`);
  }
  const valor = s.Service.filter((l) => l.startsWith('InaccessiblePaths='))
    .map((l) => l.slice('InaccessiblePaths='.length)).join(' ').split(/\s+/);
  assert.ok(valor.includes(`-${DIR}`), `InaccessiblePaths sem -${DIR}`);
  assert.ok(valor.includes('-/etc/citmail/migracao.env'), 'InaccessiblePaths sem migracao.env');
});

test('CIT-490: o alerta da produção lê só o alerta.env, com o app.env inacessível', async () => {
  const s = secoes(await lerProducao(ALERTA_PROD));
  const arquivos = s.Service.filter((l) => l.startsWith('EnvironmentFile='));
  assert.deepEqual(arquivos, ['EnvironmentFile=/etc/citmail/alerta.env']);
  const valor = s.Service.filter((l) => l.startsWith('InaccessiblePaths='))
    .map((l) => l.slice('InaccessiblePaths='.length)).join(' ').split(/\s+/);
  for (const caminho of ['-/etc/citmail/app.env', '-/etc/citmail/migracao.env', `-${DIR}`]) {
    assert.ok(valor.includes(caminho), `InaccessiblePaths sem ${caminho}`);
  }
});

test('CIT-411: o placeholder do diretório coincide em Environment=, ReadWritePaths= e InaccessiblePaths= da produção', async () => {
  const servico = secoes(await lerProducao(SERVICO_PROD)).Service;
  const alerta = secoes(await lerProducao(ALERTA_PROD)).Service;
  const valorDe = (linhas, prefixo) => linhas.filter((l) => l.startsWith(prefixo)).map((l) => l.slice(prefixo.length));
  const dirs = new Set([
    ...valorDe(servico, 'Environment=CITMAIL_BACKUP_DIR='),
    ...valorDe(servico, 'ReadWritePaths='),
    ...valorDe(alerta, 'InaccessiblePaths=').flatMap((v) => v.split(/\s+/)).filter((v) => !v.includes('/etc/'))
      .map((v) => v.replace(/^-/, '')),
  ]);
  assert.deepEqual([...dirs], [DIR]);
  const cantos = (texto) => new Set(semComentarios(texto).join('\n').match(/<[a-z-]+>/g) ?? []);
  assert.deepEqual([...cantos(await lerProducao(SERVICO_PROD))].sort(), ['<banco>', DIR].sort());
  assert.deepEqual([...cantos(await lerProducao(ALERTA_PROD))], [DIR]);
  assert.deepEqual([...cantos(await lerProducao(TIMER_PROD))], []);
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
  const script = await lerComum('restaurar.sh');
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
  const alvos = [
    DOC, `${raizRepo}docs/producao-api.md`,
    ...SCRIPTS.map((n) => `${dirComum}${n}`),
    ...[SERVICO, TIMER, ALERTA].map((n) => `${dirDeploy}${n}`),
    ...[SERVICO_PROD, TIMER_PROD, ALERTA_PROD].map((n) => `${dirProducao}${n}`),
  ];
  for (const alvo of alvos) {
    assert.doesNotMatch(await ler(alvo), ipReal, alvo);
  }
});
