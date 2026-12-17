// @ts-check
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { enviarCredencialAccess } from './fixtures.js';

// CIT-455: o service token do Cloudflare Access vai só para a origem do site, nunca para terceiros.
/** @param {Array<Record<string, string | string[] | undefined>>} recebidos */
function servidor(recebidos) {
  const srv = http.createServer((req, res) => {
    recebidos.push(req.headers);
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    res.end('ok');
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, origem: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (srv.address()).port}` })));
}

test('cabeçalhos do Access só na origem do site, não em terceiros', { tag: '@CIT-455' }, async ({ browser }) => {
  const doSite = [];
  const deTerceiro = [];
  const site = /** @type {{ srv: http.Server, origem: string }} */ (await servidor(doSite));
  const terceiro = /** @type {{ srv: http.Server, origem: string }} */ (await servidor(deTerceiro));
  // página entregue por route.fulfill não conta como rede local, e o Chrome barraria o fetch ao 127.0.0.1 do "terceiro"
  const context = await browser.newContext({ permissions: ['local-network-access'] });
  try {
    await enviarCredencialAccess(context, site.origem, 'id-ficticio', 'segredo-ficticio');
    const page = await context.newPage();
    await page.goto(`${site.origem}/`);
    await page.evaluate(url => fetch(url, { mode: 'cors' }).then(r => r.text()), `${terceiro.origem}/cep`);
    expect(doSite).toHaveLength(1);
    expect(doSite[0]['cf-access-client-id']).toBe('id-ficticio');
    expect(doSite[0]['cf-access-client-secret']).toBe('segredo-ficticio');
    expect(deTerceiro.length).toBeGreaterThan(0);
    for (const cabecalhos of deTerceiro) {
      expect(cabecalhos['cf-access-client-id']).toBeUndefined();
      expect(cabecalhos['cf-access-client-secret']).toBeUndefined();
    }
  } finally {
    await context.close();
    site.srv.close();
    terceiro.srv.close();
  }
});

test('sem as duas variáveis, nada é enviado', { tag: '@CIT-455' }, async ({ browser }) => {
  const doSite = [];
  const site = /** @type {{ srv: http.Server, origem: string }} */ (await servidor(doSite));
  const context = await browser.newContext();
  try {
    await enviarCredencialAccess(context, site.origem, 'id-ficticio', undefined);
    await enviarCredencialAccess(context, site.origem, undefined, 'segredo-ficticio');
    const page = await context.newPage();
    await page.goto(`${site.origem}/`);
    expect(doSite).toHaveLength(1);
    expect(doSite[0]['cf-access-client-id']).toBeUndefined();
    expect(doSite[0]['cf-access-client-secret']).toBeUndefined();
  } finally {
    await context.close();
    site.srv.close();
  }
});

test('redirecionamento para outra origem não leva a credencial', { tag: '@CIT-455' }, async ({ browser }) => {
  const deTerceiro = [];
  const terceiro = /** @type {{ srv: http.Server, origem: string }} */ (await servidor(deTerceiro));
  const doSite = [];
  const srv = http.createServer((req, res) => {
    doSite.push(req.headers);
    res.writeHead(302, { Location: `${terceiro.origem}/login` });
    res.end();
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  const origem = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (srv.address()).port}`;
  const context = await browser.newContext();
  try {
    await enviarCredencialAccess(context, origem, 'id-ficticio', 'segredo-ficticio');
    const page = await context.newPage();
    await expect(page.goto(`${origem}/`)).rejects.toThrow();
    expect(doSite[0]['cf-access-client-secret']).toBe('segredo-ficticio');
    expect(deTerceiro).toEqual([]);
  } finally {
    await context.close();
    srv.close();
    terceiro.srv.close();
  }
});

// CIT-488: roda o Playwright num processo à parte, com um teste que falha porque o site derruba a conexão, e procura o
// segredo em tudo o que ele grava e imprime (o error-context.md ia para artefato público).
test('conexão derrubada não leva a credencial a test-results nem à saída', { tag: ['@CIT-455', '@CIT-488'] }, async ({}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'não depende do perfil');
  const recebidos = [];
  const srv = http.createServer((req, res) => { recebidos.push(req.headers); res.destroy(); });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
  const pasta = testInfo.outputPath('filho');
  const resultados = join(pasta, 'resultados');
  mkdirSync(pasta, { recursive: true });
  writeFileSync(join(pasta, 'queda.spec.mjs'), `import { test } from ${JSON.stringify(new URL('./fixtures.js', import.meta.url).href)};
test('queda', async ({ page, erros }) => { await page.goto('index.html'); });
`);
  writeFileSync(join(pasta, 'config.mjs'), `export default { testDir: ${JSON.stringify(pasta)}, outputDir: ${JSON.stringify(resultados)}, reporter: 'list', use: { baseURL: 'http://127.0.0.1:${port}/', screenshot: 'only-on-failure' } };
`);
  try {
    const { codigo, saida } = await new Promise(resolve => execFile(
      process.execPath,
      [fileURLToPath(new URL('../node_modules/@playwright/test/cli.js', import.meta.url)), 'test', '--config', join(pasta, 'config.mjs')],
      { env: { ...process.env, CF_ACCESS_CLIENT_ID: 'id-ficticio', CF_ACCESS_CLIENT_SECRET: 'segredo-ficticio' } },
      (erro, stdout, stderr) => resolve({ codigo: erro ? erro.code : 0, saida: stdout + stderr }),
    ));
    expect(codigo, saida).toBe(1);
    expect(recebidos[0]?.['cf-access-client-secret'], 'a credencial foi enviada ao site').toBe('segredo-ficticio');
    const arquivos = readdirSync(resultados, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => join(f.parentPath, f.name));
    expect(arquivos.some(f => f.endsWith('error-context.md')), arquivos.join(', ')).toBe(true);
    for (const valor of ['segredo-ficticio', 'id-ficticio']) {
      expect(saida.includes(valor), `${valor} na saída`).toBe(false);
      expect(arquivos.filter(f => readFileSync(f).includes(valor)), `${valor} em test-results`).toEqual([]);
    }
  } finally {
    srv.close();
  }
});
