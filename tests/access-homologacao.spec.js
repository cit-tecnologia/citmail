// @ts-check
import http from 'node:http';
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
  const context = await browser.newContext();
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
