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

  test('CA3 resposta atrasada: href novo enquanto aguarda e existente quando chega ocupado', async ({ page, erros }) => {
    let soltar = () => {};
    const espera = new Promise(r => { soltar = () => r(undefined); });
    await page.route('**/api/dominios/disponibilidade?**', async route => {
      await espera;
      const nome = new URL(route.request().url()).searchParams.get('nome');
      return json(route, 200, { dominio: `${nome}.com.br`, situacao: 'ocupado' });
    });
    await consultar(page, 'minhaempresa');
    await expect(page.locator('#domainResult .domain-loading')).toBeVisible();
    await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', `${CTA}&dominio=minhaempresa.com.br&dominioTipo=novo`);
    soltar();
    await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', `${CTA}&dominio=minhaempresa.com.br&dominioTipo=existente`);
    descartarApi(erros);
  });

  test('CA3 tempo esgotado (8 s): repassa como novo', async ({ page, erros }) => {
    await page.clock.install();
    await page.route('**/api/dominios/disponibilidade?**', () => new Promise(() => {}));
    await page.goto('index.html');
    await page.waitForLoadState('networkidle');
    await page.clock.pauseAt(new Date(Date.now() + 5000));
    await page.locator('#qty5').fill('2');
    await page.locator('#qty5').press('Tab');
    await page.locator('#domainInput').fill('minhaempresa');
    await page.locator('#domainCheckBtn').click();
    await expect(page.locator('#domainResult .domain-loading')).toBeVisible();
    await page.clock.runFor(8100);
    await expect(page.locator('#domainResult .domain-indisponivel')).toBeVisible();
    await expect(page.locator('#calcCtaBtn')).toHaveAttribute('href', `${CTA}&dominio=minhaempresa.com.br&dominioTipo=novo`);
    descartarApi(erros);
  });

  test('CA2 "Continuar" depois do salto: avança ao passo 3 (novo reconsulta e existente segue direto)', async ({ page, erros }) => {
    await mocks(page);
    await page.goto('checkout.html?qty5=2&dominio=minhaempresa.com.br&dominioTipo=novo');
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await page.locator('#btnStep2Next').click();
    await expect(page.locator('#step3')).toHaveClass(/active/);
    await page.goto('checkout.html?qty5=2&dominio=outraempresa.com&dominioTipo=existente');
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await page.locator('#btnStep2Next').click();
    await expect(page.locator('#step3')).toHaveClass(/active/);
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

  test('CA5 URL forjada é ignorada (dominioTipo novo e existente): checkout como hoje, sem HTML injetado nem erro', async ({ page, erros }) => {
    const rotulo = 'a'.repeat(63);
    // 4 rótulos de 63 caracteres: cada rótulo é válido, então só o limite de 253 barra (259 caracteres).
    const longo = `${rotulo}.${rotulo}.${rotulo}.${rotulo}.com`;
    const nomes = [
      '%3Cscript%3Ewindow.__xss%3D1%3C%2Fscript%3E',
      'a..b',
      longo,
      '%3Cimg%20src%3Dx%20onerror%3Dwindow.__xss%3D1%3E',
    ];
    const forjados = [
      ...nomes.flatMap(n => [`dominio=${n}&dominioTipo=existente`, `dominio=${n}&dominioTipo=novo`]),
      'dominio=minhaempresa.com.br&dominioTipo=outro',
      'dominio=minhaempresa.com.br',
      'dominioTipo=novo',
    ];
    for (const q of forjados) {
      await page.goto(`checkout.html?qty5=2&${q}`);
      // efeitos do fim do init: o resto da página foi montado (contas lidas e aviso do modo local)
      await expect(page.locator('#ckQty5'), q).toHaveValue('2');
      await expect(page.locator('#avisoEmBreve'), q).toBeVisible();
      await expect(page.locator('#step1'), q).toHaveClass(/active/);
      await expect(page.locator('#fDomNew'), q).toHaveValue('');
      await expect(page.locator('#fDomExist'), q).toHaveValue('');
      await expect(page.locator('.domain-opt-card.selected'), q).toHaveCount(0);
      expect(await page.evaluate(() => /** @type {any} */ (window).__xss), q).toBeUndefined();
    }
  });

  test('CA5 limite de 253: três rótulos de 63 caracteres (195) preenchem o campo', async ({ page }) => {
    const rotulo = 'a'.repeat(63);
    const ok = `${rotulo}.${rotulo}.${rotulo}.com`;
    await page.goto(`checkout.html?qty5=2&dominio=${ok}&dominioTipo=existente`);
    await expect(page.locator('#fDomExist')).toHaveValue(ok);
  });

  test('CA5 sem contas na URL: domínio preenchido, mas abre no passo 1', async ({ page }) => {
    await page.goto('checkout.html?dominio=minhaempresa.com.br&dominioTipo=novo');
    await expect(page.locator('#step1')).toHaveClass(/active/);
    await expect(page.locator('#fDomNew')).toHaveValue('minhaempresa');
  });

  test('CA5 parâmetro repetido: vale o primeiro valor de dominio e de cupom', async ({ page }) => {
    await page.goto('checkout.html?qty5=2&dominio=primeira.com.br&dominio=%3Cscript%3E&dominioTipo=novo&dominioTipo=existente&cupom=PROMO30&cupom=OUTRO');
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await expect(page.locator('#fDomNew')).toHaveValue('primeira');
    await expect(page.locator('#fCupom')).toHaveValue('PROMO30');
  });

  test('CA2 domínio existente da URL: aviso ligado ao campo, some ao editar; a URL perde dominio e mantém o resto', async ({ page }) => {
    await page.goto('checkout.html?qty5=2&cycle=annual&cupom=PROMO30&dominio=minhaempresa.com&dominioTipo=existente');
    const aviso = page.locator('#avisoDominioUrl');
    await expect(aviso).toBeVisible();
    await expect(aviso).toHaveText('Continue só se este domínio já for seu. Se não for, escolha outro nome.');
    await expect(page.locator('#doptExist')).toHaveClass(/selected/);
    await expect(page.locator('#fDomExist')).toHaveAttribute('aria-describedby', /avisoDominioUrl/);
    await expect(page.locator('#step2Titulo')).toBeFocused();
    await expect(page.locator('#sc2')).toHaveAttribute('aria-current', 'step');
    await expect(page.locator('#sc1')).not.toHaveAttribute('aria-current', /.*/);
    await page.locator('#fDomExist').fill('outro.com');
    await expect(aviso).toBeHidden();
    await expect(page.locator('#fDomExist')).not.toHaveAttribute('aria-describedby', /avisoDominioUrl/);
    const q = new URL(page.url()).searchParams;
    expect([q.get('dominio'), q.get('dominioTipo')]).toEqual([null, null]);
    expect([q.get('qty5'), q.get('cycle'), q.get('cupom')]).toEqual(['2', 'annual', 'PROMO30']);
    await page.reload();
    await expect(page.locator('#step1')).toHaveClass(/active/);
    await expect(page.locator('#fDomExist')).toHaveValue('');
  });

  test('CA2 trocar a opção some com o aviso e tira o domínio da URL', async ({ page }) => {
    await page.goto('checkout.html?qty5=2&dominio=minhaempresa.com&dominioTipo=existente');
    await expect(page.locator('#avisoDominioUrl')).toBeVisible();
    await page.locator('#doptBr').click();
    await expect(page.locator('#avisoDominioUrl')).toBeHidden();
    expect(new URL(page.url()).searchParams.has('dominio')).toBe(false);
  });

  test('CA2 domínio novo da URL não mostra o aviso de domínio existente', async ({ page }) => {
    await page.goto('checkout.html?qty5=2&dominio=minhaempresa.com.br&dominioTipo=novo');
    await expect(page.locator('#avisoDominioUrl')).toBeHidden();
  });

  test('CA5 modo local: o salto ao passo 2 mantém o aviso "Contratação online em breve"', async ({ page }) => {
    await page.goto('checkout.html?qty5=2&dominio=minhaempresa.com.br&dominioTipo=novo');
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await expect(page.locator('#avisoEmBreveDominio')).toBeVisible();
  });

  test('landing: campo de domínio restaurado pelo navegador começa vazio sem consulta guardada', async ({ page }) => {
    await page.goto('index.html');
    await page.evaluate(() => { /** @type {HTMLInputElement} */ (document.getElementById('domainInput')).value = 'restaurado'; });
    await page.reload();
    await expect(page.locator('#domainInput')).toHaveValue('');
  });
});
