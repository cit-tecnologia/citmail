// CIT-95 CA6, CIT-411: CLI `src/cli/alerta-backup.js` (unidade `OnFailure=` do backup). Roda o processo real com um
// pré-carregamento (`--import`) que troca `globalThis.fetch` por um stub que grava a chamada num arquivo e
// responde com o status pedido (`STUB_FETCH_STATUS`) ou falha de rede (`STUB_FETCH_REDE`). Sem rede,
// sem banco, sem Redis. Só token e chat id fictícios.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli/alerta-backup.js', import.meta.url));
const TOKEN = 'TOKEN-FICTICIO-BACKUP';
const CHAT = 'CHAT-FICTICIO-BACKUP';
const TEXTO = 'Backup do banco falhou: unidade=citmail-homolog-backup.service';
const TEXTO_SEM_UNIDADE = 'Backup do banco falhou: unidade=-';

const raiz = mkdtempSync(join(tmpdir(), 'cit95-alerta-'));
after(() => rmSync(raiz, { recursive: true, force: true }));

const PRELOAD = join(raiz, 'fetch-falso.mjs');
writeFileSync(PRELOAD, `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url, opcoes = {}) => {
  appendFileSync(process.env.STUB_FETCH_LOG, JSON.stringify({ url: String(url), metodo: opcoes.method, corpo: opcoes.body }) + '\\n');
  if (process.env.STUB_FETCH_REDE) throw Object.assign(new Error('falha de rede com ' + String(url)), { name: 'TypeError' });
  const status = Number(process.env.STUB_FETCH_STATUS ?? 200);
  return new Response(null, { status });
};
`);

let contador = 0;

function rodar(env = {}) {
  const log = join(raiz, `fetch-${contador++}.log`);
  const ambiente = {
    PATH: process.env.PATH,
    HOME: raiz,
    STUB_FETCH_LOG: log,
    ...env,
  };
  for (const [chave, valor] of Object.entries(ambiente)) if (valor === undefined) delete ambiente[chave];
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(PRELOAD).href, CLI], {
    env: ambiente, encoding: 'utf8', timeout: 30_000,
  });
  const chamadas = existsSync(log)
    ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return { codigo: r.status, saida: `${r.stdout}${r.stderr}`, chamadas };
}

const COM_CANAL = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT };

test('CIT-95 CA6: envia ao Telegram o texto exato e o chat id, sem host, caminho nem banco', () => {
  const r = rodar({ ...COM_CANAL, NODE_ENV: 'production', CITMAIL_BACKUP_UNIDADE: 'citmail-homolog-backup.service' });
  assert.equal(r.codigo, 0, r.saida);
  assert.equal(r.chamadas.length, 1);
  assert.equal(r.chamadas[0].metodo, 'POST');
  assert.deepEqual(JSON.parse(r.chamadas[0].corpo), { chat_id: CHAT, text: TEXTO });
});

test('CIT-95 CA6: sai com 0 quando o Telegram responde 200', () => {
  assert.equal(rodar({ ...COM_CANAL, STUB_FETCH_STATUS: '200' }).codigo, 0);
});

test('CIT-95 CA6: sai com 1 quando o Telegram responde 500', () => {
  const r = rodar({ ...COM_CANAL, STUB_FETCH_STATUS: '500' });
  assert.equal(r.codigo, 1, r.saida);
  assert.equal(r.chamadas.length, 1);
});

test('CIT-95 CA6: sai com 1 em erro de rede', () => {
  const r = rodar({ ...COM_CANAL, STUB_FETCH_REDE: '1' });
  assert.equal(r.codigo, 1, r.saida);
});

test('CIT-95 CA6: em produção, sem token sai com 1 e não envia nada', () => {
  const r = rodar({ TELEGRAM_CHAT_ID: CHAT, NODE_ENV: 'production' });
  assert.equal(r.codigo, 1, r.saida);
  assert.equal(r.chamadas.length, 0);
});

test('CIT-95 CA6: em produção, sem chat id sai com 1 e não envia nada', () => {
  const r = rodar({ TELEGRAM_BOT_TOKEN: TOKEN, NODE_ENV: 'production' });
  assert.equal(r.codigo, 1, r.saida);
  assert.equal(r.chamadas.length, 0);
  assert.ok(!r.saida.includes(TOKEN));
});

test('CIT-95 CA6: fora de produção, sem token sai com 0, registra "alerta sem telegram" e não envia', () => {
  const r = rodar({ NODE_ENV: 'development' });
  assert.equal(r.codigo, 0, r.saida);
  assert.equal(r.chamadas.length, 0);
  assert.ok(r.saida.includes('alerta sem telegram'), r.saida);
});

for (const [nome, env] of [
  ['sucesso', { STUB_FETCH_STATUS: '200' }],
  ['status 500', { STUB_FETCH_STATUS: '500' }],
  ['erro de rede', { STUB_FETCH_REDE: '1' }],
]) {
  test(`CIT-95 CA6: a saída não contém o token nem a URL do Telegram (${nome})`, () => {
    const r = rodar({ ...COM_CANAL, NODE_ENV: 'production', ...env });
    assert.ok(!r.saida.includes(TOKEN), r.saida);
    assert.ok(!r.saida.includes('api.telegram.org'), r.saida);
  });
}

test('CIT-95 CA6: ignora argumentos (a unidade é constante)', () => {
  const log = join(raiz, 'fetch-argumentos.log');
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(PRELOAD).href, CLI, 'outra.service'], {
    env: { PATH: process.env.PATH, HOME: raiz, STUB_FETCH_LOG: log, ...COM_CANAL }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.deepEqual(JSON.parse(JSON.parse(readFileSync(log, 'utf8').trim()).corpo), { chat_id: CHAT, text: TEXTO });
});

// CIT-411: a unidade de alerta da produção define CITMAIL_BACKUP_UNIDADE; a CLI aceita só a lista fechada.
test('CIT-411: com CITMAIL_BACKUP_UNIDADE=citmail-backup.service, o texto leva a unidade de produção', () => {
  const r = rodar({ ...COM_CANAL, NODE_ENV: 'production', CITMAIL_BACKUP_UNIDADE: 'citmail-backup.service' });
  assert.equal(r.codigo, 0, r.saida);
  assert.equal(r.chamadas.length, 1);
  assert.deepEqual(JSON.parse(r.chamadas[0].corpo), {
    chat_id: CHAT, text: 'Backup do banco falhou: unidade=citmail-backup.service',
  });
});

for (const [nome, valor] of [['ausente', undefined], ['vazia', ''], ['só espaços', '   '], ['da homologação', 'citmail-homolog-backup.service']]) {
  test(`CIT-411: fora de produção, com CITMAIL_BACKUP_UNIDADE ${nome}, o texto é o da homologação (igual a antes)`, () => {
    const r = rodar({ ...COM_CANAL, CITMAIL_BACKUP_UNIDADE: valor });
    assert.equal(r.codigo, 0, r.saida);
    assert.deepEqual(JSON.parse(r.chamadas[0].corpo), { chat_id: CHAT, text: TEXTO });
  });
}

for (const [nome, valor] of [['ausente', undefined], ['vazia', ''], ['só espaços', '   ']]) {
  test(`CIT-411: em produção, com CITMAIL_BACKUP_UNIDADE ${nome}, envia com unidade=- (não presume a homologação)`, () => {
    const r = rodar({ ...COM_CANAL, NODE_ENV: 'production', CITMAIL_BACKUP_UNIDADE: valor });
    assert.equal(r.codigo, 0, r.saida);
    assert.equal(r.chamadas.length, 1);
    assert.deepEqual(JSON.parse(r.chamadas[0].corpo), { chat_id: CHAT, text: TEXTO_SEM_UNIDADE });
  });
}

for (const valor of ['outra.service', 'citmail-backup', 'citmail-backup.service extra', 'CITMAIL-BACKUP.SERVICE']) {
  test(`CIT-411: CITMAIL_BACKUP_UNIDADE ${JSON.stringify(valor)} fora da lista envia com unidade=-, avisa no stderr sem ecoar o valor e sai com 0`, () => {
    const r = rodar({ ...COM_CANAL, NODE_ENV: 'production', CITMAIL_BACKUP_UNIDADE: valor });
    assert.equal(r.codigo, 0, r.saida);
    assert.equal(r.chamadas.length, 1);
    assert.deepEqual(JSON.parse(r.chamadas[0].corpo), { chat_id: CHAT, text: TEXTO_SEM_UNIDADE });
    assert.ok(r.saida.includes('CITMAIL_BACKUP_UNIDADE fora da lista'), r.saida);
    // a mensagem cita a lista aceita; fora dela, o valor recebido não aparece
    const semLista = r.saida.replaceAll('citmail-homolog-backup.service', '').replaceAll('citmail-backup.service', '');
    assert.ok(!semLista.includes(valor), r.saida);
    assert.ok(!r.saida.includes(TOKEN), r.saida);
  });
}

test('CIT-411: unidade fora da lista com o Telegram respondendo 500 sai com 1 (a nova tentativa da unidade continua valendo)', () => {
  const r = rodar({ ...COM_CANAL, NODE_ENV: 'production', CITMAIL_BACKUP_UNIDADE: 'outra.service', STUB_FETCH_STATUS: '500' });
  assert.equal(r.codigo, 1, r.saida);
  assert.equal(r.chamadas.length, 1);
});
