// @ts-check
import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures.js';
import { BASE_API, EMAIL, SENHA, mockarPainel, chamadas, descartarPainel, descartarSemSessao } from './painel-mock.js';

// CIT-488: origem da página → origem da API nas páginas publicadas. Em staging (teste fechado da produção) a API fica na
// mesma origem, atrás do Cloudflare Access: as chamadas precisam levar o cookie dele (credentials same-origin, nunca omit).
// Nenhum servidor envolvido: os arquivos saem do disco por page.route em cada origem e a API é sempre mockada. Dados fictícios.

const RAIZ = new URL('../', import.meta.url);
const STAGING = 'https://staging.citmail.com.br';
const TOKEN = 'A'.repeat(42) + 'g';
const COPIAS = ['checkout', 'definir-senha', 'landing', 'login', 'painel', 'pedido'];
const PAGINAS = ['index.html', 'checkout.html', 'login.html', `pedido.html#t=${TOKEN}`, `definir-senha.html#t=${TOKEN}`, 'termos.html'];
const TIPOS = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', woff2: 'font/woff2' };

/** Serve *.html e assets/ do repositório em `origem`; o resto (inclusive /api sem mock) responde 404. @param {import('@playwright/test').Page} page @param {string} origem */
async function servirDoDisco(page, origem) {
  await page.route(url => url.origin === origem, route => {
    const caminho = new URL(route.request().url()).pathname.slice(1);
    if (!/^([a-z-]+\.html|assets\/[\w./-]+)$/.test(caminho) || caminho.includes('..')) return route.fulfill({ status: 404 });
    const extensao = /** @type {keyof typeof TIPOS} */ (caminho.split('.').pop());
    return route.fulfill({ contentType: TIPOS[extensao] ?? 'application/octet-stream', body: readFileSync(new URL(caminho, RAIZ)) });
  });
}

/** Registra as requisições a /api/ da página. Chamar antes do goto. @param {import('@playwright/test').Page} page */
function contarApi(page) {
  /** @type {string[]} */
  const urls = [];
  page.on('request', req => { if (new URL(req.url()).pathname.startsWith('/api/')) urls.push(req.url()); });
  return urls;
}

/**
 * Lista viva da URL e do credentials de cada fetch para /api/ (sobrevive à navegação). Chamar antes do goto.
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<{ url: string, credentials: string | undefined }[]>}
 */
async function espiarFetch(page) {
  /** @type {{ url: string, credentials: string | undefined }[]} */
  const fetches = [];
  await page.exposeFunction('__fetch', (/** @type {string} */ url, /** @type {string | undefined} */ credentials) => { fetches.push({ url, credentials }); });
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = function (entrada, init) {
      // @ts-ignore
      if (String(entrada).includes('/api/')) window.__fetch(String(entrada), init?.credentials);
      return original.call(this, entrada, init);
    };
  });
  return fetches;
}

/** Os fetches para `rota` saíram para staging com same-origin. @param {{ url: string, credentials: string | undefined }[]} fetches @param {string} rota */
async function esperarSameOrigin(fetches, rota) {
  const daRota = () => fetches.filter(f => f.url.split('?')[0] === `${STAGING}${rota}`);
  await expect.poll(() => daRota().length, { message: `chamada a ${rota}` }).toBeGreaterThan(0);
  for (const f of daRota()) expect(f.credentials, rota).toBe('same-origin');
}

/** @param {import('@playwright/test').Page} page */
async function mockarCompra(page) {
  await page.route('**/viacep.com.br/**', route => route.fulfill({ json: { erro: true } }));
  await page.route('**/api/dominios/disponibilidade?**', route => route.fulfill({
    json: { dominio: `${new URL(route.request().url()).searchParams.get('nome')}.com.br`, situacao: 'disponivel' },
  }));
  await page.route('**/api/orcamento', route => {
    const corpo = route.request().postDataJSON();
    const avulso = corpo.dominio?.tipo === 'novo' ? 4000 : 0;
    return route.fulfill({ json: {
      versao_tabela: '2099-01-01.1',
      ciclo: corpo.ciclo,
      itens: Object.entries(corpo.contas).map(([chave, quantidade]) => ({
        tipo: 'conta', chave, quantidade, unit_atual_centavos: 5000, unit_tabela_centavos: 5000, unit_cobrado_centavos: 5000,
        tabela_centavos: 5000 * quantidade, atual_centavos: 5000 * quantidade, subtotal_centavos: 5000 * quantidade, descontos: [],
      })),
      avulsos: avulso ? [{ tipo: 'dominio_principal', quantidade: 1, periodo: 'ano', unit_centavos: avulso, subtotal_centavos: avulso }] : [],
      totais: {
        recorrente_mensal_centavos: 10000, recorrente_ciclo_centavos: corpo.ciclo === 'anual' ? 120000 : 10000,
        tabela_mensal_centavos: 10000, economia_mensal_centavos: 0, avulso_centavos: avulso,
      },
    } });
  });
  // fatura sem URL: o comprador fica no checkout, sem sair para o Asaas
  await page.route('**/api/pedidos', route => route.fulfill({ status: 201, json: { pedidoId: 'ped-ficticio-0001', estado: 'criado', faturas: [{ tipo: 'contas', url: null }] } }));
  await page.route('**/api/pedidos/status', route => route.fulfill({ json: { etapa: 'aguardando_confirmacao', dominioNovo: false } }));
}

/** Do passo 1 à revisão, com domínio novo. @param {import('@playwright/test').Page} page @param {() => Promise<void>} [aCadaPasso] */
async function chegarRevisao(page, aCadaPasso = async () => {}) {
  await page.evaluate(() => /** @type {any} */ (window).ckChangeQty('25gb', 2));
  await aCadaPasso();
  await page.locator('#btnStep1Next').click();
  await page.locator('#doptBr').click();
  await page.locator('#fDomNew').fill('minhaempresa');
  await aCadaPasso();
  await page.locator('#btnStep2Next').click();
  await expect(page.locator('#step3')).toHaveClass(/active/);
  await aCadaPasso();
  await page.locator('#btnStep3Next').click();
  await expect(page.locator('#step4')).toHaveClass(/active/);
  await page.locator('#fNome').fill('Maria Ficticia');
  await page.locator('#fEmail').fill('maria@exemplo.test');
  await page.locator('#fTelefone').fill('11999990000');
  await page.locator('#fCPF').fill('52998224725');
  await page.locator('#fCEP').fill('01001000');
  await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', /^\d+$/);
  await page.locator('#termsCheck').evaluate(el => { if (!(/** @type {HTMLInputElement} */ (el).checked)) /** @type {HTMLElement} */ (el).click(); });
  await aCadaPasso();
  await page.locator('#btnSubmitCadastro').click();
  await expect(page.locator('#step5')).toHaveClass(/active/);
  await expect(page.locator('#btnIrPagamento')).toBeVisible();
  await aCadaPasso();
}

test('CIT-488 C1 ORIGENS_API é idêntica nas seis cópias, só com localhost:4200 e staging', { tag: '@CIT-488' }, () => {
  const declaracoes = COPIAS.map(nome => /const ORIGENS_API = Object\.freeze\([\s\S]*?\);/.exec(readFileSync(new URL(`assets/${nome}.js`, RAIZ), 'utf8'))?.[0] ?? `ausente em ${nome}.js`);
  for (const [i, declaracao] of declaracoes.entries()) expect(declaracao, `${COPIAS[i]}.js`).toBe(declaracoes[0]);
  expect([...declaracoes[0].matchAll(/'([^']+)':\s*'([^']+)'/g)].map(m => [m[1], m[2]])).toEqual([
    [new URL(BASE_API).origin, new URL(BASE_API).origin],
    [STAGING, STAGING],
  ]);
});

test.describe('CIT-488 C1 — staging: API na mesma origem', { tag: '@CIT-488' }, () => {
  test.use({ baseURL: `${STAGING}/` });
  test.beforeEach(async ({ page }) => { await servirDoDisco(page, STAGING); });

  test('C1 checkout: disponibilidade, orçamento e pedido saem com credentials same-origin', async ({ page, erros }) => {
    await mockarCompra(page);
    const fetches = await espiarFetch(page);
    const urls = contarApi(page);
    await page.goto('checkout.html');
    await chegarRevisao(page);
    await page.locator('#btnIrPagamento').click();
    for (const rota of ['/api/dominios/disponibilidade', '/api/orcamento', '/api/pedidos']) await esperarSameOrigin(fetches, rota);
    expect(urls.filter(u => new URL(u).origin !== STAGING), 'chamadas fora da origem').toEqual([]);
  });

  test('C1 pedido: a consulta de status sai com credentials same-origin', async ({ page, erros }) => {
    await mockarCompra(page);
    const fetches = await espiarFetch(page);
    await page.goto(`pedido.html#t=${TOKEN}`);
    await esperarSameOrigin(fetches, '/api/pedidos/status');
  });

  test('C1 senha: esqueci, validar e definir saem com credentials same-origin', async ({ page, erros }) => {
    await mockarPainel(page);
    const fetches = await espiarFetch(page);
    await page.goto('login.html');
    await page.locator('[data-login-acao="esqueci"]').click();
    await page.locator('#fForgotEmail').fill(EMAIL);
    await page.locator('[data-login-acao="enviar"]').click();
    await esperarSameOrigin(fetches, '/api/painel/senha/esqueci');

    await page.goto(`definir-senha.html#t=${TOKEN}`);
    await esperarSameOrigin(fetches, '/api/painel/senha/validar');
    await page.locator('#fNovaSenha').fill(SENHA);
    await page.locator('#fConfirmaSenha').fill(SENHA);
    await page.locator('#btnDefinir').click();
    await esperarSameOrigin(fetches, '/api/painel/senha/definir');
    await expect(page).toHaveURL(`${STAGING}/login.html`);
    descartarPainel(erros);
  });

  test('C1 painel: com sessão mostra o titular; sem sessão (401) volta ao login', async ({ page, erros }) => {
    const estado = await mockarPainel(page, { sessao: 200 });
    const urls = contarApi(page);
    await page.goto('painel.html');
    await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
    estado.sessao = 401;
    await page.goto('painel.html');
    await expect(page).toHaveURL(`${STAGING}/login.html`);
    expect(chamadas(estado, 'sessao')).toBe(2);
    expect(urls.filter(u => new URL(u).origin !== STAGING), 'chamadas fora da origem').toEqual([]);
    descartarPainel(erros);
  });

  test('C5 o smoke sem sessão tolera só o 401 de /api/painel/sessao: outro 401 e outro status reprovam', async ({ page, baseURL, erros }) => {
    const estado = await mockarPainel(page, { resumo: 401 });
    await page.goto('painel.html', { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(`${STAGING}/login.html`);
    expect(erros).toEqual([`401 ${STAGING}/api/painel/sessao`]);
    await page.evaluate(() => fetch('/api/painel/resumo'));
    await expect.poll(() => erros.length).toBe(2);
    descartarSemSessao(erros, baseURL);
    expect(erros, 'outro 401').toEqual([`401 ${STAGING}/api/painel/resumo`]);

    erros.length = 0;
    estado.sessao = 503;
    await page.evaluate(() => fetch('/api/painel/sessao'));
    await expect.poll(() => erros.length).toBe(1);
    descartarSemSessao(erros, baseURL);
    expect(erros, 'outro status').toEqual([`503 ${STAGING}/api/painel/sessao`]);
    erros.length = 0;
  });

  test.describe('C9 — 320 px em modo API', () => {
    test.beforeEach(async ({ page }, testInfo) => {
      test.skip(testInfo.project.name !== 'mobile', 'só aplica no perfil mobile');
      await page.setViewportSize({ width: 320, height: 640 });
      await mockarPainel(page, { sessao: 200 });
      await mockarCompra(page);
    });
    /** @param {import('@playwright/test').Page} page @param {string} onde */
    const semRolagem = async (page, onde) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${onde}: scrollWidth <= innerWidth`).toBe(true);
    /** Rolado até a tela, o botão cabe na largura. @param {import('@playwright/test').Page} page @param {string} seletor */
    async function alcancavel(page, seletor) {
      const botao = page.locator(seletor);
      await botao.scrollIntoViewIfNeeded();
      const caixa = await botao.boundingBox();
      expect(caixa, `${seletor} visível`).not.toBeNull();
      expect(caixa?.x ?? -1, `${seletor}: borda esquerda`).toBeGreaterThanOrEqual(0);
      expect((caixa?.x ?? 0) + (caixa?.width ?? 999), `${seletor}: borda direita`).toBeLessThanOrEqual(320);
    }

    for (const pagina of [...PAGINAS, 'painel.html']) {
      test(`C9 ${pagina.split('#')[0]} sem rolagem horizontal`, async ({ page, erros }) => {
        await page.goto(pagina, { waitUntil: 'networkidle' });
        await semRolagem(page, pagina);
        if (pagina === 'login.html') await alcancavel(page, '#btnLogin');
        if (pagina.startsWith('definir-senha')) await alcancavel(page, '#btnDefinir');
        if (pagina === 'painel.html') await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
      });
    }

    test('C9 checkout do passo 1 à revisão, com o botão de pagamento alcançável', async ({ page, erros }) => {
      await page.goto('checkout.html');
      await chegarRevisao(page, () => semRolagem(page, 'checkout'));
      await alcancavel(page, '#btnIrPagamento');
    });
  });
});

// Fora do mapa nada chama a API: o apex só entra na virada, e 127.0.0.1 é o modo local dos testes.
for (const origem of ['https://citmail.com.br', new URL(BASE_API).origin.replace('localhost', '127.0.0.1')]) {
  test.describe(`CIT-488 C1 — ${origem} em modo local`, { tag: '@CIT-488' }, () => {
    test.use({ baseURL: `${origem}/` });

    test('C1 nenhuma página chama a API', async ({ page, erros }) => {
      await servirDoDisco(page, origem);
      const urls = contarApi(page);
      for (const pagina of PAGINAS) await page.goto(pagina, { waitUntil: 'networkidle' });

      await page.goto('index.html');
      await page.locator('#domainInput').fill('minhaempresa');
      await page.evaluate(() => /** @type {any} */ (window).checkDomain());
      await page.goto('checkout.html');
      await page.evaluate(() => /** @type {any} */ (window).ckChangeQty('25gb', 2));
      await page.locator('#btnStep1Next').click();
      await page.locator('#doptBr').click();
      await page.locator('#fDomNew').fill('minhaempresa');
      await page.locator('#btnStep2Next').click();
      await expect(page.locator('#step3')).toHaveClass(/active/);
      await page.goto('painel.html');
      await expect(page).toHaveURL(`${origem}/login.html`);
      expect(urls).toEqual([]);
    });
  });
}
