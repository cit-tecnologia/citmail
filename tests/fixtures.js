// @ts-check
import { test as base, expect } from '@playwright/test';

/**
 * Fixture `erros`: coleta erros de JS, falhas de requisição e respostas 4xx/5xx
 * da própria origem durante o teste e falha no teardown se houver algum.
 * Recursos de terceiros (Google Fonts, ViaCEP) ficam de fora para os testes não dependerem de rede externa;
 * APIs externas usadas em fluxos devem ser mockadas com page.route.
 */
/**
 * CIT-455: a homologação fica atrás do Cloudflare Access. Com CF_ACCESS_CLIENT_ID e CF_ACCESS_CLIENT_SECRET
 * (service token, só no smoke do workflow), os cabeçalhos vão apenas às requisições da origem do site:
 * `extraHTTPHeaders` os mandaria também a terceiros (ViaCEP etc.). Sem as duas variáveis, não faz nada.
 * @param {import('@playwright/test').BrowserContext} context
 * @param {string} origem
 * @param {string | undefined} id
 * @param {string | undefined} segredo
 */
export async function enviarCredencialAccess(context, origem, id, segredo) {
  if (!id || !segredo) return;
  // `route.continue` reenviaria os cabeçalhos ao destino de um redirecionamento, mesmo em outra origem; por isso, sem seguir 3xx.
  await context.route(url => url.origin === origem, async route => {
    const headers = { ...route.request().headers(), 'cf-access-client-id': id, 'cf-access-client-secret': segredo };
    try {
      const response = await route.fetch({ headers, maxRedirects: 0 });
      if (response.status() >= 300 && response.status() < 400) return await route.abort();
      await route.fulfill({ response });
    } catch {
      // CIT-488: o erro do Playwright lista os cabeçalhos enviados, com o segredo: não repassar nem registrar a mensagem.
      // A falha continua visível pelo requestfailed (fixture `erros`) e pelo goto.
      await route.abort().catch(() => {});
    }
  });
}

export const test = base.extend({
  context: async ({ context, baseURL }, use) => {
    await enviarCredencialAccess(context, new URL(/** @type {string} */ (baseURL)).origin, process.env.CF_ACCESS_CLIENT_ID, process.env.CF_ACCESS_CLIENT_SECRET);
    await use(context);
  },

  erros: async ({ page, baseURL }, use) => {
    const origem = new URL(/** @type {string} */ (baseURL)).origin;
    const propria = url => new URL(url).origin === origem;
    const erros = [];

    // falhas de rede entram via requestfailed/response (com URL); o console só repete "Failed to load resource"
    page.on('console', msg => {
      if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) erros.push(msg.text());
    });
    page.on('pageerror', err => erros.push(err.message));
    page.on('requestfailed', req => { if (propria(req.url())) erros.push(`${req.failure()?.errorText} ${req.url()}`); });
    page.on('response', res => { if (propria(res.url()) && res.status() >= 400) erros.push(`${res.status()} ${res.url()}`); });

    await use(erros);
    expect(erros, 'erros de console/rede durante o teste').toEqual([]);
  },
});

export { expect };
