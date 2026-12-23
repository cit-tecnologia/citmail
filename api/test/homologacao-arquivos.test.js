// CIT-57: artefatos de deploy da homologação (unidades systemd, Caddyfile, modelos de env, sudoers,
// scripts) e documentação. Leitura textual, como em `retencao.test.js`; a validação real
// (`systemd-analyze`, `caddy validate`, `visudo -cf`) fica no roteiro da VPS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { carregarConfig, carregarConfigWorker } from '../src/config.js';

const dirDeploy = fileURLToPath(new URL('../deploy/homologacao/', import.meta.url));
const raizRepo = fileURLToPath(new URL('../../', import.meta.url));

const ler = (caminho) => readFile(caminho, 'utf8');
const lerDeploy = (nome) => ler(`${dirDeploy}${nome}`);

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

function lerEnv(texto) {
  const env = {};
  for (const linha of semComentarios(texto)) {
    const i = linha.indexOf('=');
    if (i === -1) continue;
    env[linha.slice(0, i)] = linha.slice(i + 1);
  }
  return env;
}

const UNIDADES = [
  { nome: 'API', arquivo: 'citmail-homolog-api.service', script: 'servidor.js', timeout: '30' },
  { nome: 'worker', arquivo: 'citmail-homolog-worker.service', script: 'worker.js', timeout: '120' },
];

for (const { nome, arquivo, script, timeout } of UNIDADES) {
  test(`CIT-57 CA6: unidade do ${nome}`, async () => {
    const s = secoes(await lerDeploy(arquivo));
    for (const esperada of [
      'After=network.target postgresql.service redis-server.service',
      'Wants=postgresql.service redis-server.service',
    ]) {
      assert.ok(s.Unit?.includes(esperada), `[Unit] sem ${esperada}`);
    }
    for (const esperada of [
      'User=citmail-homolog',
      'WorkingDirectory=/srv/citmail-homolog/current',
      `ExecStart=/usr/bin/node /srv/citmail-homolog/current/src/${script}`,
      'EnvironmentFile=/etc/citmail-homolog/app.env',
      'Restart=on-failure',
      'NoNewPrivileges=true',
      'ProtectSystem=strict',
      'ProtectHome=true',
      'PrivateTmp=true',
      'InaccessiblePaths=-/etc/citmail-homolog/migracao.env',
      'LogNamespace=citmail-homolog',
      `TimeoutStopSec=${timeout}`,
    ]) {
      assert.ok(s.Service?.includes(esperada), `[Service] sem ${esperada}`);
    }
    assert.ok(s.Install?.includes('WantedBy=multi-user.target'));
  });
}

test('CIT-57 CA6: ExecStart sem npm nem shell', async () => {
  for (const { arquivo } of UNIDADES) {
    const exec = semComentarios(await lerDeploy(arquivo)).filter((linha) => linha.startsWith('ExecStart'));
    assert.ok(exec.length >= 1);
    for (const linha of exec) {
      assert.ok(!linha.includes('npm'));
      assert.ok(!linha.includes('sh -c'));
      assert.ok(!linha.includes('bash'));
    }
  }
});

test('CIT-57 CA7: Caddyfile do proxy de homologação', async () => {
  const linhas = semComentarios(await lerDeploy('Caddyfile'));
  assert.ok(linhas.includes('apihomol.citmail.com.br {'));
  assert.ok(linhas.some((l) => /^reverse_proxy 127\.0\.0\.1:3100( \{)?$/.test(l)));
  assert.ok(linhas.includes('header_up X-Forwarded-For {remote_host}'));
  assert.ok(!linhas.some((linha) => /^log\b/.test(linha)), 'o proxy não deve ter diretiva log');
  assert.ok(!linhas.some((linha) => linha.includes('tls internal')));
  assert.ok(!linhas.some((linha) => linha.includes('*')));
});

test('CIT-57 CA7: porta 3100 coincide entre Caddyfile, modelo de env e health do script', async () => {
  const caddy = await lerDeploy('Caddyfile');
  assert.match(caddy, /127\.0\.0\.1:3100\b/);
  assert.equal(lerEnv(await lerDeploy('app.env.modelo')).PORT, '3100');
  assert.ok((await lerDeploy('implantar.sh')).includes('127.0.0.1:3100/api/health'));
});

test('CIT-57 CA10: flags e origens exatas no modelo da API', async () => {
  const env = lerEnv(await lerDeploy('app.env.modelo'));
  const exatos = {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: '3100',
    CORS_ORIGENS: 'https://novo.citmail.com.br',
    PAINEL_ORIGENS: 'https://novo.citmail.com.br',
    PEDIDOS_HABILITADO: 'false',
    PAINEL_HABILITADO: 'false',
    WEBHOOK_ASAAS_HABILITADO: 'false',
    EXPIRACAO_HABILITADA: 'false',
    CITMAIL_SERVICO_EMAIL_HABILITADO: 'false',
    EMAIL_TRANSPORTE: 'desligado',
  };
  for (const [chave, valor] of Object.entries(exatos)) {
    assert.equal(env[chave], valor, chave);
  }
  assert.ok('DATABASE_URL' in env);
  assert.equal(env.REDIS_URL, '<redis-url-homolog>');
  assert.equal(env.TELEGRAM_BOT_TOKEN, '<telegram-bot-token-homolog>');
  assert.equal(env.TELEGRAM_CHAT_ID, '<telegram-chat-id-homolog>');
});

test('CIT-57 CA10: modelo carrega em carregarConfig e carregarConfigWorker', async () => {
  const env = lerEnv(await lerDeploy('app.env.modelo'));
  const ficticios = {
    DATABASE_URL: 'postgres://app:x@127.0.0.1:5432/citmail_homolog',
    REDIS_URL: 'redis://:x@127.0.0.1:6379/0',
    TELEGRAM_BOT_TOKEN: `${'1'.repeat(10)}:${'f'.repeat(35)}`,
    TELEGRAM_CHAT_ID: '-100123',
  };
  for (const [chave, valor] of Object.entries(env)) {
    if (/^<.*>$/.test(valor)) env[chave] = ficticios[chave] ?? 'f'.repeat(64);
  }
  let config;
  assert.doesNotThrow(() => {
    config = carregarConfig(env);
  });
  assert.doesNotThrow(() => carregarConfigWorker(env));
  assert.equal(config.nodeEnv, 'production');
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3100);
});

test('CIT-57 CA4: modelos de env só com placeholders nas chaves sensíveis', async () => {
  for (const nome of ['app.env.modelo', 'migracao.env.modelo']) {
    const env = lerEnv(await lerDeploy(nome));
    for (const [chave, valor] of Object.entries(env)) {
      if (/SENHA|SEGREDO|KEY|TOKEN|CHAT_ID|DATABASE_URL|REDIS_URL/.test(chave)) {
        assert.match(valor, /^<[^<>]+>$/, `${nome}: ${chave} deve ser placeholder`);
      }
    }
  }
});

test('CIT-57 CA10: migracao.env.modelo só com DATABASE_URL', async () => {
  const env = lerEnv(await lerDeploy('migracao.env.modelo'));
  assert.deepEqual(Object.keys(env), ['DATABASE_URL']);
});

test('CIT-57 CA4: scripts sem set -x, eco de env ou source; migrar.sh com --env-file obrigatório', async () => {
  for (const nome of ['implantar.sh', 'migrar.sh']) {
    const texto = semComentarios(await lerDeploy(nome)).join('\n');
    assert.doesNotMatch(texto, /\bset -[a-z]*x/, nome);
    assert.doesNotMatch(texto, /printenv/, nome);
    assert.doesNotMatch(texto, /cat .*\.env/, nome);
    assert.doesNotMatch(texto, /^\s*(source|\.)\s/m, nome);
  }
  const migrar = await lerDeploy('migrar.sh');
  assert.ok(migrar.includes('--env-file=/etc/citmail-homolog/migracao.env'));
  assert.ok(!migrar.includes('--env-file-if-exists'));
});

test('CIT-57 CA11: sudoers com exatamente as 3 linhas permitidas', async () => {
  const linhas = semComentarios(await lerDeploy('sudoers.modelo'));
  const esperadas = [
    '<usuario-de-deploy> ALL=(root) NOPASSWD: /usr/bin/systemctl restart citmail-homolog-api.service',
    '<usuario-de-deploy> ALL=(root) NOPASSWD: /usr/bin/systemctl restart citmail-homolog-worker.service',
    '<usuario-de-deploy> ALL=(citmail-homolog) NOPASSWD: /usr/local/lib/citmail-homolog/migrar',
  ];
  assert.deepEqual([...linhas].sort(), [...esperadas].sort());
  for (const linha of linhas) {
    assert.doesNotMatch(linha, / ALL$/);
    assert.ok(!linha.includes('NOPASSWD: ALL'));
    assert.ok(!linha.includes('*'));
    assert.ok(!linha.includes('/bin/sh'));
    assert.ok(!linha.includes('/bin/bash'));
    assert.ok(!/\bstatus\b/.test(linha));
  }
});

const TERMOS_ROTEIRO = [
  'servidor web atual',
  'PostgreSQL 17',
  'appendonly yes',
  'maxmemory-policy noeviction',
  '_aplicacao',
  '53 bytes',
  'journald@citmail-homolog.conf',
  'visudo -cf',
  'chmod 600',
  'apihomol.citmail.com.br',
  'API_HOMOLOG_HABILITADA',
  'sudo -l -U',
  'Telegram',
  'x-forwarded-for-teste',
  '## Rollback',
  'Primeiro deploy',
  'Timeout',
  'migrar:reverter',
  'implantacoes/',
  'equivale a ler os segredos',
];

test('CIT-57 CA8: roteiro com os itens obrigatórios', async () => {
  const roteiro = await ler(`${raizRepo}docs/homologacao-api.md`);
  for (const termo of TERMOS_ROTEIRO) {
    assert.ok(roteiro.includes(termo), `o roteiro deveria conter "${termo}"`);
  }
});

test('CIT-57 CA8: docs e deploy sem IP real', async () => {
  const ipReal = /\b(?!127\.0\.0\.1|0\.0\.0\.0|203\.0\.113\.)\d{1,3}(\.\d{1,3}){3}\b/;
  const alvos = [`${raizRepo}docs/homologacao-api.md`];
  for (const nome of await readdir(dirDeploy)) alvos.push(`${dirDeploy}${nome}`);
  for (const alvo of alvos) {
    assert.doesNotMatch(await ler(alvo), ipReal, alvo);
  }
});

test('CIT-57 CA9: E2-H5 aplicada, ADRs 0006 e 0007 revisados e CHANGELOG atualizado', async () => {
  const readme = (await ler(`${raizRepo}docs/adr/README.md`)).split('\n');
  for (const prefixo of ['| E2-H5 | 1', '| E2-H5 | 3']) {
    const linha = readme.find((l) => l.startsWith(prefixo));
    assert.ok(linha, `linha ${prefixo} ausente`);
    assert.ok(linha.includes('Aplicado'), `${prefixo} deve estar Aplicado`);
    assert.ok(linha.includes('CIT-57'), `${prefixo} deve citar CIT-57`);
  }
  const adr0006 = await ler(`${raizRepo}docs/adr/0006-execucao-na-vps-proxy-e-backup.md`);
  assert.ok(adr0006.includes('CIT-57'));
  assert.ok(adr0006.includes('equivale a ler os segredos'));
  const arquivo0007 = (await readdir(`${raizRepo}docs/adr`)).find((nome) => nome.startsWith('0007-'));
  assert.ok(arquivo0007);
  assert.ok((await ler(`${raizRepo}docs/adr/${arquivo0007}`)).includes('CIT-57'));
  assert.ok((await ler(`${raizRepo}CHANGELOG.md`)).includes('CIT-57'));
});

test('CIT-57 CA9: README da API com a seção Homologação', async () => {
  const readme = await ler(`${raizRepo}api/README.md`);
  assert.match(readme, /^#+\s+Homologação/m);
});

test('CIT-490: o roteiro cria o alerta.env 600 root:root e copia só as três variáveis do app.env', async () => {
  const doc = await ler(`${raizRepo}docs/homologacao-api.md`);
  assert.ok(doc.includes('sudo install -m 600 -o root -g root /dev/null /etc/citmail-homolog/alerta.env'), 'sem o install 600 root:root do alerta.env');
  assert.ok(doc.includes("sudo grep -E '^(TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|NODE_ENV)=' /etc/citmail-homolog/app.env"), 'sem a cópia das três variáveis');
});

test('CIT-490: a unidade de alerta da homologação não torna o próprio alerta.env inacessível', async () => {
  const s = secoes(await lerDeploy('citmail-homolog-backup-alerta.service'));
  const itens = s.Service.filter((l) => l.startsWith('InaccessiblePaths='))
    .flatMap((l) => l.slice('InaccessiblePaths='.length).split(/\s+/));
  assert.ok(itens.length > 0, 'sem InaccessiblePaths=');
  for (const item of itens) assert.ok(!item.endsWith('/alerta.env'), `InaccessiblePaths com ${item}`);
});
