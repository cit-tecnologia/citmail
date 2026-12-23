// CIT-93: artefatos de deploy de produção (unidades systemd, Caddyfile, modelos de env, sudoers),
// separação de segredos entre ambientes, CORS com o modelo carregado e documentação. Leitura
// textual, como em `homologacao-arquivos.test.js`; a validação real (`systemd-analyze`,
// `caddy validate`, `visudo -cf`) fica no roteiro da VPS. Sem rede.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { carregarConfig, carregarConfigWorker } from '../src/config.js';
import { construirAppTeste } from './auxiliares.js';

const dirDeploy = fileURLToPath(new URL('../deploy/producao/', import.meta.url));
const dirHomolog = fileURLToPath(new URL('../deploy/homologacao/', import.meta.url));
const raizRepo = fileURLToPath(new URL('../../', import.meta.url));
const ORIGEM_PRODUCAO = 'https://citmail.com.br';
const ORIGEM_HOMOLOG = 'https://novo.citmail.com.br';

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

// trecho de um documento markdown: do título exato até o próximo título de nível igual ou menor
function trecho(texto, titulo) {
  const linhas = texto.split('\n');
  const inicio = linhas.findIndex((l) => l.trim() === titulo);
  assert.ok(inicio !== -1, `o documento deveria ter o título "${titulo}"`);
  const nivel = /^#+/.exec(titulo)[0].length;
  let fim = linhas.length;
  for (let i = inicio + 1; i < linhas.length; i += 1) {
    const m = /^(#+)\s/.exec(linhas[i]);
    if (m && m[1].length <= nivel) {
      fim = i;
      break;
    }
  }
  return linhas.slice(inicio + 1, fim).join('\n');
}

const nomesDeploy = async (dir) => (await readdir(dir)).filter((nome) => !nome.startsWith('.'));

// ---------------------------------------------------------------------------
// CA3: CORS só para a origem de produção, a partir do modelo carregado
// ---------------------------------------------------------------------------

test('CIT-93 CA3: modelo tem CORS_ORIGENS e PAINEL_ORIGENS só com a origem de produção', async () => {
  const env = lerEnv(await lerDeploy('app.env.modelo'));
  assert.equal(env.CORS_ORIGENS, ORIGEM_PRODUCAO);
  assert.equal(env.PAINEL_ORIGENS, ORIGEM_PRODUCAO);
});

// substitui os placeholders por valores fictícios aceitos pela config (sem injeção de constantes)
async function envFicticio() {
  const env = lerEnv(await lerDeploy('app.env.modelo'));
  const ficticios = {
    DATABASE_URL: 'postgres://app:x@127.0.0.1:5432/citmail',
    REDIS_URL: 'redis://:x@127.0.0.1:6379/0',
    TELEGRAM_BOT_TOKEN: `${'1'.repeat(10)}:${'f'.repeat(35)}`,
    TELEGRAM_CHAT_ID: '-100123',
  };
  for (const [chave, valor] of Object.entries(env)) {
    if (/^<.*>$/.test(valor)) env[chave] = ficticios[chave] ?? 'f'.repeat(64);
  }
  return env;
}

test('CIT-93 CA3: carregarConfig do modelo dá corsOrigens e painelOrigens só com a origem de produção', async () => {
  const config = carregarConfig(await envFicticio());
  assert.deepEqual(config.corsOrigens, [ORIGEM_PRODUCAO]);
  assert.deepEqual(config.painelOrigens, [ORIGEM_PRODUCAO]);
});

async function appComModelo(t) {
  const config = carregarConfig(await envFicticio());
  const { app, fechar } = await construirAppTeste({
    comBanco: false,
    sobrescritasConfig: { corsOrigens: config.corsOrigens, painelOrigens: config.painelOrigens },
  });
  t.after(fechar);
  return app;
}

test('CIT-93 CA3: GET /api/health com a origem de produção traz allow-origin exato e vary Origin, sem credenciais', async (t) => {
  const app = await appComModelo(t);
  const resposta = await app.inject({ method: 'GET', url: '/api/health', headers: { origin: ORIGEM_PRODUCAO } });
  assert.equal(resposta.headers['access-control-allow-origin'], ORIGEM_PRODUCAO);
  assert.match(resposta.headers.vary ?? '', /Origin/);
  assert.equal(resposta.headers['access-control-allow-credentials'], undefined);
});

for (const origem of [ORIGEM_HOMOLOG, 'http://localhost:4200', 'https://evil.example']) {
  test(`CIT-93 CA3: GET /api/health com a origem ${origem} não traz allow-origin`, async (t) => {
    const app = await appComModelo(t);
    const resposta = await app.inject({ method: 'GET', url: '/api/health', headers: { origin: origem } });
    assert.equal(resposta.headers['access-control-allow-origin'], undefined);
  });
}

const preflight = (app, origem) => app.inject({
  method: 'OPTIONS',
  url: '/api/painel/dados',
  headers: { origin: origem, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
});

test('CIT-93 CA3: preflight de /api/painel/dados com a origem de produção → 204 com allow-credentials', async (t) => {
  const app = await appComModelo(t);
  const resposta = await preflight(app, ORIGEM_PRODUCAO);
  assert.equal(resposta.statusCode, 204);
  assert.equal(resposta.headers['access-control-allow-origin'], ORIGEM_PRODUCAO);
  assert.equal(resposta.headers['access-control-allow-credentials'], 'true');
});

test('CIT-93 CA3: preflight de /api/painel/dados com a origem de homologação não traz allow-origin', async (t) => {
  const app = await appComModelo(t);
  const resposta = await preflight(app, ORIGEM_HOMOLOG);
  assert.equal(resposta.headers['access-control-allow-origin'], undefined);
  assert.equal(resposta.headers['access-control-allow-credentials'], undefined);
});

// ---------------------------------------------------------------------------
// CA4: segredos de produção nunca chegam à homologação; dia 18 sem segredo de pagamento
// ---------------------------------------------------------------------------

test('CIT-93 CA4: chaves sensíveis ativas dos modelos de produção só têm placeholder <...-producao>', async () => {
  for (const nome of ['app.env.modelo', 'migracao.env.modelo']) {
    const env = lerEnv(await lerDeploy(nome));
    const sensiveis = Object.entries(env).filter(([chave]) => /SENHA|SEGREDO|KEY|TOKEN|CHAT_ID|DATABASE_URL|REDIS_URL|PASSWORD|PRIVATE/.test(chave));
    assert.ok(sensiveis.length > 0, `${nome}: esperadas chaves sensíveis`);
    for (const [chave, valor] of sensiveis) {
      assert.match(valor, /^<[^<>]+-producao>$/, `${nome}: ${chave} deve ser placeholder -producao`);
    }
  }
});

test('CIT-93 CA4: pedidos, webhook, painel e Skymail ficam desligados no modelo do dia 18', async () => {
  const env = lerEnv(await lerDeploy('app.env.modelo'));
  for (const chave of ['PEDIDOS_HABILITADO', 'WEBHOOK_ASAAS_HABILITADO', 'PAINEL_HABILITADO', 'CITMAIL_SERVICO_EMAIL_HABILITADO']) {
    assert.equal(env[chave], 'false', chave);
  }
});

test('CIT-93 CA4: TERMOS_MINUTA_ACEITA não aparece no modelo, nem comentada', async () => {
  for (const nome of await nomesDeploy(dirDeploy)) {
    assert.ok(!(await lerDeploy(nome)).includes('TERMOS_MINUTA_ACEITA'), nome);
  }
});

test('CIT-93 CA4: nenhuma chave do Asaas ou da Skymail está ativa no modelo', async () => {
  const env = lerEnv(await lerDeploy('app.env.modelo'));
  for (const chave of Object.keys(env)) {
    assert.doesNotMatch(chave, /^(ASAAS_|CITMAIL_ADMIN_|CITMAIL_PRIVATE_KEY|CITMAIL_SERVICO_EMAIL_(?!HABILITADO$))/, `chave ativa: ${chave}`);
  }
});

test('CIT-93 CA4: as chaves do go-live aparecem só comentadas, com a base do Asaas de produção', async () => {
  const texto = await lerDeploy('app.env.modelo');
  const linhas = texto.split('\n').map((l) => l.trim());
  assert.ok(linhas.includes('# ASAAS_BASE_URL=https://api.asaas.com/v3'));
  for (const chave of ['ASAAS_API_KEY', 'ASAAS_WEBHOOK_TOKEN', 'CITMAIL_ADMIN_USERNAME', 'CITMAIL_ADMIN_PASSWORD', 'CITMAIL_PRIVATE_KEY']) {
    assert.ok(linhas.some((l) => l.startsWith('#') && l.includes(`${chave}=`)), `${chave} deveria estar comentada no bloco do go-live`);
  }
});

test('CIT-93 CA4: nenhum arquivo de api/deploy/homologacao contém api.asaas.com/ nem -producao>', async () => {
  for (const nome of await nomesDeploy(dirHomolog)) {
    const texto = await ler(`${dirHomolog}${nome}`);
    assert.ok(!texto.includes('api.asaas.com/'), `${nome} contém api.asaas.com/`);
    assert.ok(!texto.includes('-producao>'), `${nome} contém -producao>`);
  }
});

test('CIT-93 CA4: nenhuma linha não comentada de api/deploy/producao cita homolog', async () => {
  const nomes = await nomesDeploy(dirDeploy);
  assert.ok(nomes.length >= 6, `esperados os arquivos de deploy de produção, achados: ${nomes.join(', ')}`);
  for (const nome of nomes) {
    for (const linha of semComentarios(await lerDeploy(nome))) {
      assert.doesNotMatch(linha, /homolog/i, `${nome}: ${linha}`);
    }
  }
});

test('CIT-93 CA4: os workflows não citam o ambiente do outro', async () => {
  const homolog = await ler(`${raizRepo}.github/workflows/publicar-homologacao.yml`);
  const producao = await ler(`${raizRepo}.github/workflows/publicar-producao.yml`);
  assert.ok(!homolog.includes('producao'));
  assert.ok(!producao.includes('homologacao'));
  assert.ok(!producao.includes('apihomol'));
});

const SEGREDOS = [
  'ASAAS_API_KEY', 'ASAAS_WEBHOOK_TOKEN', 'CITMAIL_ADMIN_USERNAME', 'CITMAIL_ADMIN_PASSWORD',
  'CITMAIL_PRIVATE_KEY', 'CITMAIL_SERVICO_EMAIL_LOG_SEGREDO', 'SMTP_SENHA', 'PAINEL_LIMITE_SEGREDO',
  'DATABASE_URL', 'REDIS_URL', 'TELEGRAM_BOT_TOKEN', 'SSH_HOST', 'USER_PASSWORD', 'SSH_KNOWN_HOSTS',
];

test('CIT-93 CA4: docs/producao-api.md tem o Checklist de segredos com os 14 segredos, cada um ligado a uma história', async () => {
  const doc = await ler(`${raizRepo}docs/producao-api.md`);
  const secao = trecho(doc, '## Checklist de segredos');
  const linhasSecao = secao.split('\n');
  for (const nome of SEGREDOS) {
    const citadas = linhasSecao.filter((l) => l.includes(nome));
    assert.ok(citadas.length > 0, `${nome} ausente do checklist`);
    assert.ok(citadas.some((l) => /CIT-\d+|#\d+/.test(l)), `${nome} sem a história que o liga (CIT-NN ou #NN) na mesma linha`);
  }
  // os dois DATABASE_URL (app e migração)
  assert.ok(linhasSecao.filter((l) => l.includes('DATABASE_URL')).length >= 2, 'esperados os DATABASE_URL da app e da migração');
});

// ---------------------------------------------------------------------------
// CA5: arquivos de deploy coerentes e endurecidos
// ---------------------------------------------------------------------------

const UNIDADES = [
  { nome: 'API', arquivo: 'citmail-api.service', script: 'servidor.js', timeout: '30' },
  { nome: 'worker', arquivo: 'citmail-worker.service', script: 'worker.js', timeout: '120' },
];

for (const { nome, arquivo, script, timeout } of UNIDADES) {
  test(`CIT-93 CA5: unidade do ${nome}`, async () => {
    const s = secoes(await lerDeploy(arquivo));
    for (const esperada of [
      'User=citmail',
      `ExecStart=/usr/bin/node /srv/citmail/current/src/${script}`,
      'EnvironmentFile=/etc/citmail/app.env',
      'NoNewPrivileges=true',
      'ProtectSystem=strict',
      'ProtectHome=true',
      'PrivateTmp=true',
      'PrivateDevices=true',
      'ProtectKernelTunables=true',
      'ProtectKernelModules=true',
      'ProtectControlGroups=true',
      'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX',
      'CapabilityBoundingSet=',
      'RestrictSUIDSGID=true',
      'InaccessiblePaths=-/etc/citmail/migracao.env',
      'LogNamespace=citmail',
      `TimeoutStopSec=${timeout}`,
    ]) {
      assert.ok(s.Service?.includes(esperada), `[Service] sem ${esperada}`);
    }
    assert.ok(s.Install?.includes('WantedBy=multi-user.target'));
  });
}

test('CIT-93 CA5: ExecStart das unidades sem npm nem shell', async () => {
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

test('CIT-93 CA5: Caddyfile com o bloco api.citmail.com.br, proxy local e import csp_api (mais o do site, CIT-404)', async () => {
  const linhas = semComentarios(await lerDeploy('Caddyfile'));
  assert.ok(linhas.includes('api.citmail.com.br {'));
  assert.ok(linhas.some((l) => /^reverse_proxy 127\.0\.0\.1:3200( \{)?$/.test(l)));
  assert.ok(linhas.includes('import csp_api'));
});

// blocos de nível zero do Caddyfile: endereço → linhas do corpo (sem recuo); linha solta no nível zero reprova
async function blocosDoCaddyfile() {
  const blocos = new Map();
  let atual = null;
  let nivel = 0;
  for (const linha of semComentarios(await lerDeploy('Caddyfile'))) {
    if (nivel === 0) {
      assert.ok(linha.endsWith(' {'), `linha fora de bloco: ${linha}`);
      atual = linha.slice(0, -2);
      assert.ok(!blocos.has(atual), `bloco repetido: ${atual}`);
      blocos.set(atual, []);
      nivel = 1;
      continue;
    }
    if (linha === '}') nivel -= 1;
    else if (linha.endsWith(' {')) nivel += 1;
    if (nivel > 0) blocos.get(atual).push(linha);
  }
  assert.equal(nivel, 0, 'chaves sem fechamento');
  return blocos;
}

const BLOCO_STAGING = 'http://staging.citmail.com.br:8088';

test('CIT-488 C4: os blocos são só staging, api, apex e www, e cada header_up fica no seu bloco', async () => {
  const blocos = await blocosDoCaddyfile();
  assert.deepEqual([...blocos.keys()], [BLOCO_STAGING, 'api.citmail.com.br', 'citmail.com.br', 'www.citmail.com.br']);
  const cabecalhos = Object.fromEntries([...blocos].map(([nome, linhas]) => [nome, linhas.filter((l) => l.startsWith('header_up'))]));
  assert.deepEqual(cabecalhos, {
    [BLOCO_STAGING]: ['header_up X-Forwarded-For {http.request.header.Cf-Connecting-Ip}'],
    'api.citmail.com.br': ['header_up X-Forwarded-For {remote_host}'],
    'citmail.com.br': [],
    'www.citmail.com.br': [],
  });
});

test('CIT-488 C2: o bloco de staging só escuta no loopback e entrega API e site na mesma origem', async () => {
  assert.deepEqual((await blocosDoCaddyfile()).get(BLOCO_STAGING), [
    'bind 127.0.0.1',
    'import csp_site https://staging.citmail.com.br',
    'handle /api/* {',
    'reverse_proxy 127.0.0.1:3200 {',
    'header_up X-Forwarded-For {http.request.header.Cf-Connecting-Ip}',
    '}',
    '}',
    'handle {',
    'root * /var/www/citmail.com.br',
    'file_server',
    '}',
  ]);
});

test('CIT-488 C3: a API pública só atende health e webhook; o resto é 404', async () => {
  assert.deepEqual((await blocosDoCaddyfile()).get('api.citmail.com.br'), [
    'import csp_api',
    '@publico path /api/health /api/asaas/webhook',
    'handle @publico {',
    'reverse_proxy 127.0.0.1:3200 {',
    'header_up X-Forwarded-For {remote_host}',
    '}',
    '}',
    'handle {',
    'respond 404',
    '}',
  ]);
});

test('CIT-488 C2: apex e www têm, cada um, o aviso "SÓ NA VIRADA" no comentário acima do bloco', async () => {
  const linhas = (await lerDeploy('Caddyfile')).split('\n');
  for (const nome of ['citmail.com.br', 'www.citmail.com.br']) {
    let i = linhas.indexOf(`${nome} {`) - 1;
    const comentario = [];
    for (; linhas[i]?.startsWith('#'); i -= 1) comentario.push(linhas[i]);
    assert.ok(comentario.some((l) => l.startsWith('# SÓ NA VIRADA:')), nome);
  }
});

test('CIT-93 CA5: Caddyfile sem declaração de snippet, import de arquivo, log nem tls internal', async () => {
  const linhas = semComentarios(await lerDeploy('Caddyfile'));
  assert.ok(!linhas.some((l) => /^\(.+\)\s*\{/.test(l)), 'declaração de snippet');
  assert.ok(!linhas.some((l) => /^import\s+\S*[/.]/.test(l)), 'import de arquivo');
  assert.ok(!linhas.some((l) => /^log\b/.test(l)), 'o proxy não deve ter diretiva log');
  assert.ok(!linhas.some((l) => l.includes('tls internal')));
  assert.ok(!linhas.some((l) => l.includes('*') && !l.startsWith('root * ') && l !== 'handle /api/* {'), 'curinga fora do matcher do root e do /api de staging');
});

test('CIT-93 CA5: porta 3200 coincide entre Caddyfile, modelo de env e health do instalador', async () => {
  assert.match(await lerDeploy('Caddyfile'), /127\.0\.0\.1:3200\b/);
  assert.equal(lerEnv(await lerDeploy('app.env.modelo')).PORT, '3200');
  assert.ok((await lerDeploy('implantar.sh')).includes('127.0.0.1:3200/api/health'));
});

test('CIT-93 CA5: sudoers.modelo com uma única linha, que libera só o instalador como root', async () => {
  const linhas = semComentarios(await lerDeploy('sudoers.modelo'));
  assert.deepEqual(linhas, ['<usuario-de-deploy-producao> ALL=(root) NOPASSWD: /usr/local/lib/citmail/implantar']);
  assert.ok(!linhas[0].includes('*'));
});

test('CIT-93 CA5: o modelo, com valores fictícios, carrega em carregarConfig e carregarConfigWorker', async () => {
  const env = await envFicticio();
  let config;
  assert.doesNotThrow(() => {
    config = carregarConfig(env);
  });
  assert.doesNotThrow(() => carregarConfigWorker(env));
  assert.equal(config.nodeEnv, 'production');
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3200);
});

test('CIT-93 CA5: modelo de migração só com DATABASE_URL', async () => {
  assert.deepEqual(Object.keys(lerEnv(await lerDeploy('migracao.env.modelo'))), ['DATABASE_URL']);
});

test('CIT-93 CA5: instalador sem set -x, eval, printenv, source nem cat de .env', async () => {
  const texto = semComentarios(await lerDeploy('implantar.sh')).join('\n');
  assert.doesNotMatch(texto, /\bset -[a-z]*x/);
  assert.doesNotMatch(texto, /\beval\b/);
  assert.doesNotMatch(texto, /printenv/);
  assert.doesNotMatch(texto, /cat .*\.env/);
  assert.doesNotMatch(texto, /^\s*(source|\.)\s/m);
});

test('CIT-93 CA5: documentos e arquivos de deploy de produção sem IP real', async () => {
  const ipReal = /\b(?!127\.0\.0\.1|0\.0\.0\.0|203\.0\.113\.)\d{1,3}(\.\d{1,3}){3}\b/;
  const alvos = [`${raizRepo}docs/producao-api.md`];
  for (const nome of await nomesDeploy(dirDeploy)) alvos.push(`${dirDeploy}${nome}`);
  for (const alvo of alvos) {
    assert.doesNotMatch(await ler(alvo), ipReal, alvo);
  }
});

// ---------------------------------------------------------------------------
// CA6: roteiro e registro
// ---------------------------------------------------------------------------

const TITULOS_ROTEIRO = [
  '## Desenho',
  '## Release para a main',
  '## Roteiro da VPS',
  '### Checklist dos itens [roteiro]',
  '## Checklist de segredos',
  '## Runbook',
  '## Rollback',
];

test('CIT-93 CA6: docs/producao-api.md tem as seções obrigatórias', async () => {
  const linhas = (await ler(`${raizRepo}docs/producao-api.md`)).split('\n').map((l) => l.trim());
  for (const titulo of TITULOS_ROTEIRO) {
    assert.ok(linhas.includes(titulo), `faltou o título "${titulo}"`);
  }
});

const TERMOS_ROTEIRO = [
  'release/1.1.0',
  'v1.1.0',
  'dig +short',
  'git ls-remote',
  'citmail-build',
  'visudo -cf',
  'systemd-analyze verify',
  'caddy validate',
  'API_PRODUCAO_HABILITADA',
  'api.citmail.com.br',
  'reinstalar',
];

test('CIT-93 CA6: roteiro com os itens do pré-mortem, do instalador e do runbook', async () => {
  const doc = await ler(`${raizRepo}docs/producao-api.md`);
  for (const termo of TERMOS_ROTEIRO) {
    assert.ok(doc.includes(termo), `o roteiro deveria conter "${termo}"`);
  }
});

test('CIT-93 CA6: ADR 0006, CHANGELOG e README da API citam a CIT-93', async () => {
  const adr = await ler(`${raizRepo}docs/adr/0006-execucao-na-vps-proxy-e-backup.md`);
  assert.ok(adr.includes('CIT-93'));
  assert.match(adr, /desenho A/i);
  assert.match(adr, /desenho B/i);
  assert.ok((await ler(`${raizRepo}CHANGELOG.md`)).includes('CIT-93'));
  const readme = await ler(`${raizRepo}api/README.md`);
  assert.match(readme, /^#+\s+Produção/m);
  assert.ok(readme.includes('CIT-93'));
});

test('CIT-404 CA4: bloco do site com csp_site, root e file_server; www redireciona para o apex sem repetir cabeçalhos', async () => {
  const linhas = semComentarios(await lerDeploy('Caddyfile'));
  assert.ok(linhas.includes('import csp_site https://api.citmail.com.br'));
  assert.ok(linhas.includes('root * /var/www/citmail.com.br'));
  assert.ok(linhas.includes('file_server'));
  assert.ok(linhas.includes('redir https://citmail.com.br{uri} permanent'));
  assert.ok(!linhas.some((l) => /^header\b|Strict-Transport|nosniff|Referrer-Policy/i.test(l)), 'cabeçalhos vêm do csp_site (CIT-98)');
});

// ---------------------------------------------------------------------------
// CIT-99 CA5: bloco de go-live do modelo, descomentado, com valores fictícios
// ---------------------------------------------------------------------------

const TERMOS_FINAIS = { termosMinuta: false, privacidadeProvisoria: false };

const chave = Buffer.from('chave-ficticia').toString('base64');
async function envGoLive() {
  const texto = await lerDeploy('app.env.modelo');
  const inicio = texto.indexOf('# go-live (#99)');
  assert.ok(inicio !== -1, 'bloco de go-live ausente do modelo');
  const bloco = texto.slice(inicio).replace(/^# (?=[A-Z][A-Z0-9_]*=)/gm, '');
  const ficticios = {
    ASAAS_API_KEY: 'chave-ficticia',
    CITMAIL_PRIVATE_KEY: chave,
    CITMAIL_SERVICO_EMAIL_CLIENT_ID: '1',
    CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB: '5',
    CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_25GB: '25',
    CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_50GB: '50',
    CITMAIL_WEBMAIL_URL: 'https://webmail.exemplo.test/',
    SMTP_HOST: 'smtp.exemplo.test',
  };
  const goLive = lerEnv(bloco);
  for (const [chave, valor] of Object.entries(goLive)) {
    if (/^<.*>$/.test(valor)) goLive[chave] = ficticios[chave] ?? 'f'.repeat(64);
  }
  return { ...(await envFicticio()), ...goLive };
}

test('CIT-99 CA5: com o bloco de go-live, a API carrega com os termos finais e liga venda, webhook e painel', async () => {
  const config = carregarConfig(await envGoLive(), TERMOS_FINAIS);
  assert.equal(config.nodeEnv, 'production');
  for (const chave of ['pedidosHabilitado', 'webhookAsaasHabilitado', 'painelHabilitado', 'skymailHabilitado']) {
    assert.equal(config[chave], true, chave);
  }
  assert.equal(config.aceiteLiberado, false);
});

test('CIT-99 CA5: com o bloco de go-live, o worker carrega e liga expiração, add-ons, Skymail e painel', async () => {
  const config = carregarConfigWorker(await envGoLive());
  for (const chave of ['webhookAsaasHabilitado', 'painelHabilitado', 'skymailHabilitado', 'expiracaoHabilitada', 'addonsHabilitado']) {
    assert.equal(config[chave], true, chave);
  }
  assert.equal(config.emailTransporte, 'smtp');
  assert.equal(config.painelUrlBase, 'https://citmail.com.br/');
});

test('CIT-99 CA5: com termos em minuta ou política provisória, a venda continua recusada em produção', async () => {
  const env = await envGoLive();
  for (const injecao of [{ ...TERMOS_FINAIS, termosMinuta: true }, { ...TERMOS_FINAIS, privacidadeProvisoria: true }]) {
    assert.throws(() => carregarConfig(env, injecao), /PEDIDOS_HABILITADO recusada em produção/);
  }
});

test('CIT-99 CA5: no modelo do dia 18, as flags fora dele ficam desligadas por padrão', async () => {
  const config = carregarConfigWorker(await envFicticio());
  for (const chave of ['avisoFaturaHabilitado', 'addonsHabilitado', 'expiracaoHabilitada', 'inadimplenciaHabilitado', 'dnsHabilitado']) {
    assert.equal(config[chave], false, chave);
  }
});

test('CIT-490: o roteiro cria o alerta.env 600 root:root e copia só as três variáveis do app.env', async () => {
  const doc = await ler(`${raizRepo}docs/producao-api.md`);
  assert.ok(doc.includes('sudo install -m 600 -o root -g root /dev/null /etc/citmail/alerta.env'), 'sem o install 600 root:root do alerta.env');
  assert.ok(doc.includes("sudo grep -E '^(TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|NODE_ENV)=' /etc/citmail/app.env"), 'sem a cópia das três variáveis');
});

test('CIT-490: a unidade de alerta da produção não torna o próprio alerta.env inacessível', async () => {
  const s = secoes(await lerDeploy('citmail-backup-alerta.service'));
  const itens = s.Service.filter((l) => l.startsWith('InaccessiblePaths='))
    .flatMap((l) => l.slice('InaccessiblePaths='.length).split(/\s+/));
  assert.ok(itens.length > 0, 'sem InaccessiblePaths=');
  for (const item of itens) assert.ok(!item.endsWith('/alerta.env'), `InaccessiblePaths com ${item}`);
});
