// @ts-check
import { test, expect } from './fixtures.js';

// CIT-91: a landing repassa o domínio consultado e o ?cupom= ao checkout; o checkout lê dominio/dominioTipo (entrada não
// confiável) e abre no passo 2. APIs sempre mockadas com page.route; dados fictícios. Modo API = origem http://localhost:4200;
// modo local = 127.0.0.1 (padrão). Como a origem do teste é a da API, `erros` registra o que o próprio mock provoca.

const ORIGEM_API = { baseURL: 'http://localhost:4200/citmail/' };
const CTA = 'checkout.html?qty5=2&qty25=0&qty50=0&cycle=monthly';

/** @param {any} route @param {number} status @param {any} corpo */
const json = (route, status, corpo) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(corpo) });

/** @param {string[]} erros */
function descartarApi(erros) {
  for (let i = erros.length - 1; i >= 0; i--) if (/\/api\/(dominios\/disponibilidade|orcamento)/.test(erros[i])) erros.splice(i, 1);
}

/** Mock da disponibilidade (situação por nome) e do orçamento (grava os corpos). */
async function mocks(page, situacao = 'disponivel', status = 200) {
  /** @type {any[]} */
  const orcamentos = [];
  await page.route('**/api/dominios/disponibilidade?**', route => {
    if (status !== 200) return json(route, status, {});
    const nome = new URL(route.request().url()).searchParams.get('nome');
    return json(route, 200, { dominio: `${nome}.com.br`, situacao });
  });
  await page.route('**/api/orcamento', route => { orcamentos.push(route.request().postDataJSON()); return json(route, 400, {}); });
  await page.route('**/viacep.com.br/**', route => route.fulfill({ json: { erro: true } }));
  return orcamentos;
}

/** Abre a landing, escolhe 2 contas de 5 GB e consulta o domínio. */
async function consultar(page, dominio, url = 'index.html') {
  await page.goto(url);
  await page.locator('#qty5').fill('2');
  await page.locator('#qty5').press('Tab');
  if (dominio !== null) {
    await page.locator('#domainInput').fill(dominio);
    await page.locator('#domainCheckBtn').click();
  }
}

const href = page => page.locator('#calcCtaBtn').getAttribute('href');

test.describe('landing-checkout-repasse — API', { tag: '@CIT-91' }, () => {
  test.use(ORIGEM_API);

  test('CA1 domínio livre: href exato e checkout no passo 2 com registro novo', async ({ page, erros }) => {
    await mocks(page);
    await consultar(page, 'minhaempresa');
    await expect(page.locator('#domainResult .domain-available')).toBeVisible();
    await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', `${CTA}&dominio=minhaempresa.com.br&dominioTipo=novo`);
    await page.locator('#calcCtaBtn').click();
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await expect(page.locator('#doptBr')).toHaveClass(/selected/);
    await expect(page.locator('#fDomNew')).toHaveValue('minhaempresa');
    descartarApi(erros);
  });

  test('CA2 ocupado: existente com o .com.br preenchido', async ({ page, erros }) => {
    await mocks(page, 'ocupado');
    await consultar(page, 'minhaempresa');
    await expect(page.locator('#domainResult .domain-taken')).toBeVisible();
    await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', `${CTA}&dominio=minhaempresa.com.br&dominioTipo=existente`);
    await page.locator('#calcCtaBtn').click();
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await expect(page.locator('#doptExist')).toHaveClass(/selected/);
    await expect(page.locator('#fDomExist')).toHaveValue('minhaempresa.com.br');
    descartarApi(erros);
  });

  test('CA2 outro TLD: repassa mesmo com o aviso da landing', async ({ page, erros }) => {
    await mocks(page);
    await consultar(page, 'minhaempresa.com');
    await expect(page.locator('#domainResult .domain-invalido')).toHaveText(/só domínios \.com\.br/);
    await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', `${CTA}&dominio=minhaempresa.com&dominioTipo=existente`);
    await page.locator('#calcCtaBtn').click();
    await expect(page.locator('#doptExist')).toHaveClass(/selected/);
    await expect(page.locator('#fDomExist')).toHaveValue('minhaempresa.com');
    descartarApi(erros);
  });

  test('CA3 consulta em andamento, 429, 404 e erro repassam como novo', async ({ page, erros }) => {
    for (const status of [429, 404, 500]) {
      await page.unrouteAll();
      await mocks(page, 'disponivel', status);
      await consultar(page, 'minhaempresa');
      await expect(page.locator('#domainResult .domain-loading')).toHaveCount(0);
      await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', `${CTA}&dominio=minhaempresa.com.br&dominioTipo=novo`);
    }
    await page.unrouteAll();
    const porta = new Promise(() => {});
    await page.route('**/api/dominios/disponibilidade?**', () => porta);
    await consultar(page, 'minhaempresa');
    await expect(page.locator('#domainResult .domain-loading')).toBeVisible();
    await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', `${CTA}&dominio=minhaempresa.com.br&dominioTipo=novo`);
    descartarApi(erros);
  });

  test('CA3 inválido, vazio e campo editado depois da consulta não repassam', async ({ page, erros }) => {
    await mocks(page);
    await consultar(page, 'a');
    expect(await href(page)).toBe(CTA);
    await page.locator('#domainInput').fill('');
    await page.locator('#domainCheckBtn').click();
    expect(await href(page)).toBe(CTA);
    await page.locator('#domainInput').fill('minhaempresa');
    await page.locator('#domainCheckBtn').click();
    await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', /dominio=/);
    await page.locator('#domainInput').fill('minhaempresa2');
    await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', CTA);
    descartarApi(erros);
  });

  test('CA4 domínio e cupom juntos: 1º orçamento leva os dois e #fCupom preenchido', async ({ page, erros }) => {
    const orcamentos = await mocks(page);
    await page.goto(`checkout.html?qty5=2&cupom=PROMO30&dominio=minhaempresa.com.br&dominioTipo=existente`);
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await expect(page.locator('#fCupom')).toHaveValue('PROMO30');
    await expect(page.locator('#fDomExist')).toHaveValue('minhaempresa.com.br');
    await expect.poll(() => orcamentos.length).toBeGreaterThan(0);
    expect(orcamentos[0].cupom).toBe('PROMO30');
    expect(orcamentos[0].dominio).toEqual({ tipo: 'existente' });
    descartarApi(erros);
  });

  test('CA7 mobile a 320 e 375 px: passo 2 preenchido e #stepsBar visível', async ({ page, erros }) => {
    await mocks(page);
    for (const largura of [320, 375]) {
      await page.setViewportSize({ width: largura, height: 700 });
      await consultar(page, 'minhaempresa');
      await expect(page.locator('#domainResult .domain-available')).toBeVisible();
      await page.locator('#calcCtaBtn').click();
      await expect(page.locator('#step2')).toHaveClass(/active/);
      await expect(page.locator('#fDomNew')).toHaveValue('minhaempresa');
      await expect(page.locator('#stepsBar')).toBeInViewport();
    }
    descartarApi(erros);
  });
});

test.describe('landing-checkout-repasse — local e cupom', { tag: '@CIT-91' }, () => {
  test('CA3 modo local: resultado neutro repassa como novo', async ({ page }) => {
    await consultar(page, 'minhaempresa');
    await expect(page.locator('#domainResult .domain-neutro')).toBeVisible();
    await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', `${CTA}&dominio=minhaempresa.com.br&dominioTipo=novo`);
  });

  test('CA4 ?cupom= vai ao CTA e aos três links estáticos, sem alterar o valor', async ({ page }) => {
    await consultar(page, null, 'index.html?cupom=a%20b');
    const cupom = async l => new URL((await l.getAttribute('href')) ?? '', page.url()).searchParams.get('cupom');
    expect(await cupom(page.locator('#calcCtaBtn'))).toBe('a b');
    const estaticos = page.locator('a[href^="checkout.html?cupom="]');
    await expect(estaticos).toHaveCount(3);
    for (const l of await estaticos.all()) expect(await cupom(l)).toBe('a b');
  });

  test('CA4 sem cupom ou cupom vazio: nenhum link ganha o parâmetro', async ({ page }) => {
    for (const url of ['index.html', 'index.html?cupom=', 'index.html?cupom=%20']) {
      await consultar(page, null, url);
      expect(await href(page)).toBe(CTA);
      await expect(page.locator('a[href="checkout.html"]')).toHaveCount(3);
    }
  });

  test('CA5 URL forjada é ignorada: checkout como hoje, sem HTML injetado nem erro', async ({ page }) => {
    const forjados = [
      'dominio=%3Cscript%3Ewindow.__xss%3D1%3C%2Fscript%3E&dominioTipo=existente',
      'dominio=a..b&dominioTipo=existente',
      `dominio=${'a'.repeat(254)}.com.br&dominioTipo=existente`,
      'dominio=minhaempresa.com.br&dominioTipo=outro',
      'dominio=minhaempresa.com.br',
      'dominioTipo=novo',
    ];
    for (const q of forjados) {
      await page.goto(`checkout.html?qty5=2&${q}`);
      await expect(page.locator('#step1')).toHaveClass(/active/);
      await expect(page.locator('#fDomNew')).toHaveValue('');
      await expect(page.locator('#fDomExist')).toHaveValue('');
      await expect(page.locator('.domain-opt-card.selected')).toHaveCount(0);
      expect(await page.evaluate(() => /** @type {any} */ (window).__xss)).toBeUndefined();
    }
  });

  test('CA5 sem contas na URL: domínio preenchido, mas abre no passo 1', async ({ page }) => {
    await page.goto('checkout.html?dominio=minhaempresa.com.br&dominioTipo=novo');
    await expect(page.locator('#step1')).toHaveClass(/active/);
    await expect(page.locator('#fDomNew')).toHaveValue('minhaempresa');
  });
});
