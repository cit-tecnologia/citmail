// @ts-check
import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures.js';
import { test as testSemErros } from '@playwright/test';
import {
  RAIZ, registrarViolacoesCsp, violacoesCsp, corpoDoSnippet, lerPoliticasDosSnippets,
  parsearPolitica, lerMetaCsp, aplicarCspPorCabecalho,
} from './csp-util.js';
import { BASE_API, EMAIL, mockarPainel } from './painel-mock.js';

// CIT-94: CSP por cabeçalho (Caddy) no site e na API. Ver .omc/plans/CIT-94.md ("Testes por critério").
// CA2 a CA4 leem a config do repositório (sem navegador); CA5 e CA6 injetam o cabeçalho com page.route.
// Só desktop (testIgnore do projeto mobile em playwright.config.js). CA1 é o CIT-158 CA1 de tests/csp.spec.js.

const ORIGEM_API_TESTE = 'http://localhost:4200';
const SNIPPETS = 'api/deploy/comum/cabecalhos.caddy';
const CADDYFILE_HOMOLOG = 'api/deploy/homologacao/Caddyfile';

const BASE_SITE = "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'";
const FINAL_SITE = "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const POLITICA_SITE = `${BASE_SITE}; connect-src 'self' {args[0]}; ${FINAL_SITE}`;
const POLITICA_CHECKOUT = `${BASE_SITE}; connect-src 'self' https://viacep.com.br {args[0]}; ${FINAL_SITE}`;
const POLITICA_API = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const lerArquivo = caminho => readFileSync(new URL(caminho, RAIZ), 'utf8');

test.describe('CSP por cabeçalho — config', { tag: '@CIT-94' }, () => {
  test('CA2 snippets: o arquivo só declara snippets, sem bloco de site', () => {
    const topo = lerArquivo(SNIPPETS).split('\n').filter(l => /^\S/.test(l) && !l.startsWith('#'));
    expect(topo.length, 'linhas de nível raiz').toBeGreaterThan(0);
    for (const linha of topo) expect(linha, 'linha de nível raiz').toMatch(/^(\([a-z_]+\) \{|\})$/);
  });

  test('CA2 snippets: declara (csp_site) e (csp_api), uma única vez cada', () => {
    const fonte = lerArquivo(SNIPPETS);
    expect(fonte.match(/^\(csp_site\)\s*\{/gm)).toHaveLength(1);
    expect(fonte.match(/^\(csp_api\)\s*\{/gm)).toHaveLength(1);
  });

  test('CA2 snippets: o comentário de cabeçalho manda importar uma única vez, no topo do Caddyfile global', () => {
    const comentario = lerArquivo(SNIPPETS).split('\n').filter(l => l.startsWith('#')).join(' ').replace(/\s+#?\s*/g, ' ');
    expect(comentario).toContain('importar uma única vez, no topo de /etc/caddy/Caddyfile, antes de qualquer bloco que use os snippets');
  });

  test('CA2 snippets: a política do site (todo caminho exceto o checkout) é a esperada', () => {
    const fonte = lerArquivo(SNIPPETS);
    expect(corpoDoSnippet(fonte, 'csp_site')).toMatch(/@demais\s+not\s+path\s+\/checkout\s+\/checkout\.html\s*\n/);
    expect(lerPoliticasDosSnippets('{args[0]}').site).toBe(POLITICA_SITE);
  });

  test('CA2 snippets: a política do checkout inclui o ViaCEP e a origem da API', () => {
    const fonte = lerArquivo(SNIPPETS);
    expect(corpoDoSnippet(fonte, 'csp_site')).toMatch(/@checkout\s+path\s+\/checkout\s+\/checkout\.html\s*\n/);
    expect(lerPoliticasDosSnippets('{args[0]}').checkout).toBe(POLITICA_CHECKOUT);
  });

  test('CA2 snippets: a política da API é default-src none com frame-ancestors none', () => {
    expect(lerPoliticasDosSnippets().api).toBe(POLITICA_API);
  });

  test('CA2 snippets: nenhum header usa defer (o CSP tem de sair também no 404 do file_server e no 502 do proxy)', () => {
    const fonte = lerArquivo(SNIPPETS);
    for (const nome of ['csp_site', 'csp_api']) expect(corpoDoSnippet(fonte, nome), `(${nome})`).not.toMatch(/\bdefer\b/);
  });

  test('CA2 snippets: nenhuma política tem unsafe-*, curinga ou data:', () => {
    const { site, checkout, api } = lerPoliticasDosSnippets();
    for (const politica of [site, checkout, api]) {
      expect(politica).not.toMatch(/'unsafe-(inline|eval|hashes)'/);
      expect(politica).not.toMatch(/\*/);
      expect(politica).not.toMatch(/data:/);
    }
  });

  test('CA2 snippets: os dois matchers do site são mutuamente exclusivos (um só CSP por caminho)', () => {
    const corpo = corpoDoSnippet(lerArquivo(SNIPPETS), 'csp_site');
    expect(corpo.match(/Content-Security-Policy\s+"/g)).toHaveLength(2);
    expect(corpo).toMatch(/header\s+@demais\b/);
    expect(corpo).toMatch(/header\s+@checkout\b/);
  });

  test('CA3 Caddyfile de homologação: o import do arquivo compartilhado está comentado, no topo, antes do primeiro bloco', () => {
    const linhas = lerArquivo(CADDYFILE_HOMOLOG).split('\n');
    const indiceImport = linhas.findIndex(l => /^#\s*import cabecalhos\.caddy\s*$/.test(l));
    const indiceBloco = linhas.findIndex(l => /^api-homolog\.citmail\.com\.br\b.*\{/.test(l));
    expect(indiceImport, 'linha "# import cabecalhos.caddy"').toBeGreaterThanOrEqual(0);
    expect(indiceBloco, 'bloco api-homolog.citmail.com.br').toBeGreaterThan(indiceImport);
    expect(linhas.some(l => /^\s*import cabecalhos\.caddy/.test(l)), 'import descomentado').toBe(false);
  });

  test('CA3 Caddyfile de homologação: explica que o import vai uma única vez no topo do Caddyfile global', () => {
    const comentarios = lerArquivo(CADDYFILE_HOMOLOG).split('\n').filter(l => l.startsWith('#')).join(' ').replace(/\s+#?\s*/g, ' ');
    expect(comentarios).toMatch(/uma única vez/);
    expect(comentarios).toMatch(/topo/);
  });

  test('CA3 Caddyfile de homologação: o bloco da API faz import csp_api', () => {
    const fonte = lerArquivo(CADDYFILE_HOMOLOG);
    const bloco = fonte.match(/^api-homolog\.citmail\.com\.br\b[^{\n]*\{([\s\S]*?)^\}/m);
    expect(bloco, 'bloco api-homolog.citmail.com.br').not.toBeNull();
    expect(bloco?.[1]).toMatch(/^\s*import csp_api\s*$/m);
  });

  test('CA3 Caddyfile de homologação: traz o trecho comentado do bloco do site com import csp_site e a referência ao item 0', () => {
    const linhas = lerArquivo(CADDYFILE_HOMOLOG).split('\n');
    const importSite = linhas.filter(l => l.includes('import csp_site https://api-homolog.citmail.com.br'));
    expect(importSite, 'linhas com o import do site').not.toHaveLength(0);
    for (const l of importSite) expect(l, 'import do site deve estar comentado').toMatch(/^\s*#/);
    expect(linhas.some(l => /^\s*#\s*homolog\.citmail\.com\.br\b.*\{/.test(l)), 'bloco comentado de homolog.citmail.com.br').toBe(true);
    const comentarios = linhas.filter(l => l.startsWith('#')).join('\n');
    expect(comentarios).toContain("grep -nE 'homolog|novo' /etc/caddy/Caddyfile");
    expect(comentarios).toMatch(/item 0/);
  });

  // páginas da raiz; a lista é conferida contra o diretório para pegar página nova sem política revisada
  const PAGINAS = ['index', 'checkout', 'login', 'painel', 'definir-senha', 'pedido', 'termos'];

  test('CA4 cabeçalho × meta: a lista de páginas cobre todos os *.html da raiz', async () => {
    const { readdirSync } = await import('node:fs');
    const naRaiz = readdirSync(RAIZ).filter(n => n.endsWith('.html')).map(n => n.replace(/\.html$/, '')).sort();
    expect(naRaiz).toEqual([...PAGINAS].sort());
  });

  for (const pagina of PAGINAS) {
    test(`CA4 cabeçalho × meta: o cabeçalho aplicado a ${pagina}.html contém toda a meta e acrescenta frame-ancestors none`, () => {
      const politicas = lerPoliticasDosSnippets(ORIGEM_API_TESTE);
      const cabecalho = parsearPolitica(pagina === 'checkout' ? politicas.checkout : politicas.site);
      const meta = parsearPolitica(lerMetaCsp(`${pagina}.html`));

      for (const [diretiva, fontes] of meta) {
        const doCabecalho = cabecalho.get(diretiva);
        expect(doCabecalho, `${pagina}: diretiva ${diretiva} ausente no cabeçalho`).toBeDefined();
        // exceção aceita: pedido.html tem form-action 'none' na meta; o cabeçalho diz 'self' e vale o mais estrito
        if (diretiva === 'form-action' && pagina === 'pedido') continue;
        for (const fonte of fontes) expect(doCabecalho, `${pagina}: ${diretiva} ${fonte}`).toContain(fonte);
      }
      expect(cabecalho.get('frame-ancestors'), `${pagina}: frame-ancestors`).toEqual(["'none'"]);
      // o cabeçalho só acrescenta frame-ancestors; qualquer outra diretiva nova seria política não revisada
      expect([...cabecalho.keys()].filter(d => !meta.has(d)), `${pagina}: diretivas só do cabeçalho`).toEqual(['frame-ancestors']);
    });

    test(`CA4 cabeçalho × meta: o connect-src de ${pagina}.html no cabeçalho só acrescenta a origem da API`, () => {
      const politicas = lerPoliticasDosSnippets(ORIGEM_API_TESTE);
      const cabecalho = parsearPolitica(pagina === 'checkout' ? politicas.checkout : politicas.site);
      const meta = parsearPolitica(lerMetaCsp(`${pagina}.html`));
      const extras = (cabecalho.get('connect-src') ?? []).filter(f => !(meta.get('connect-src') ?? []).includes(f));
      expect(extras).toEqual([ORIGEM_API_TESTE]);
    });
  }
});

/** O cliente de HMR do Vite abre um WebSocket que o connect-src barra: é artefato do servidor de desenvolvimento, não da política. */
async function semHmrDoVite(page) {
  await page.route('**/@vite/client', route => route.fulfill({ contentType: 'text/javascript', body: '' }));
}

// Limite do smoke: a origem da API injetada é a própria origem do Vite (localhost:4200), não a real. O smoke prova que a
// política carrega sem violação com o `connect-src` de uma origem de API, mas não que a origem real
// (https://api-homolog.citmail.com.br) cabe nele; isso fica para a #57 (origem publicada da API).

/** Mocka o ViaCEP com um endereço fictício (sem rede externa). */
async function mockarViaCep(page) {
  await page.route('https://viacep.com.br/**', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ logradouro: 'Rua Fictícia', bairro: 'Bairro Teste', localidade: 'São Paulo', uf: 'SP' }),
  }));
}

test.describe('CSP por cabeçalho — smoke no navegador', { tag: '@CIT-94' }, () => {
  test('CA5 smoke: política do site (painel) carrega sem violação', async ({ page, erros }) => {
    await page.context().clearCookies();
    await mockarPainel(page, { sessao: 200 });
    await semHmrDoVite(page);
    await aplicarCspPorCabecalho(page, ORIGEM_API_TESTE);
    await registrarViolacoesCsp(page);
    await page.goto(`${BASE_API}painel.html`, { waitUntil: 'networkidle' });
    await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
    expect(await violacoesCsp(page), 'violações de CSP no painel com o cabeçalho').toEqual([]);
    expect(erros).toEqual([]);
  });

  test('CA5 smoke: política do checkout carrega e consulta o ViaCEP sem violação', async ({ page, erros }) => {
    await mockarViaCep(page);
    await semHmrDoVite(page);
    await aplicarCspPorCabecalho(page, ORIGEM_API_TESTE);
    await registrarViolacoesCsp(page);
    await page.goto('checkout.html', { waitUntil: 'networkidle' });

    await page.locator('#ckCard5 .mini-qty-btn').last().click();
    await page.locator('#step1 .btn-primary').click();
    await page.locator('#doptBr').click();
    await page.locator('#fDomNew').fill('minhaempresateste');
    await page.locator('#step2 .btn-primary').click();
    await page.locator('#step3 .btn-primary').click();
    await page.locator('#fCEP').fill('01310-000');
    await expect(page.locator('#fLogradouro')).toHaveValue('Rua Fictícia');

    expect(await violacoesCsp(page), 'violações de CSP no checkout com o cabeçalho').toEqual([]);
    expect(erros).toEqual([]);
  });

  testSemErros('CA5 controle: img-src none no cabeçalho gera violação (a injeção vale)', async ({ page }) => {
    await aplicarCspPorCabecalho(page, "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'none'; connect-src 'self'");
    await registrarViolacoesCsp(page);
    await page.goto('index.html', { waitUntil: 'networkidle' });
    const violacoes = await violacoesCsp(page);
    expect(violacoes.some(/** @param {{violatedDirective: string}} v */ v => v.violatedDirective.startsWith('img-src')), JSON.stringify(violacoes)).toBe(true);
  });
});

// Moldura na mesma origem do alvo: o Chrome barra (ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS) iframe de qualquer outra origem
// para localhost, mesmo sem o cabeçalho. `frame-ancestors 'none'` recusa também a mesma origem, então a prova vale.
// Sem .html no caminho, para fugir da injeção do CSP.
const MOLDURA = `${BASE_API.replace(/citmail\/$/, '')}moldura-csp94`;

/** Página sem o cabeçalho com um iframe para `destino`. Devolve o frame filho já navegado (ou recusado). */
async function abrirEmMoldura(page, destino) {
  await page.route(`${MOLDURA}`, route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><title>moldura</title><iframe src="${destino}" width="800" height="600"></iframe>`,
  }));
  await page.goto(MOLDURA);
  const iframe = await page.locator('iframe').elementHandle();
  const frame = await iframe?.contentFrame();
  if (!frame) throw new Error('iframe sem frame');
  await frame.waitForLoadState('load');
  // espera o quadro sair do estado inicial (carregado ou recusado)
  await expect.poll(() => frame.url(), { message: 'URL do quadro' }).not.toMatch(/^(about:blank)?$/);
  return { frame };
}

test.describe('CSP por cabeçalho — clickjacking', { tag: '@CIT-94' }, () => {
  // a recusa do quadro gera erro de console esperado: por isso o test sem a fixture `erros`
  const ALVOS = [
    { nome: 'painel', pagina: 'painel.html', sessao: 200, seletor: '#painelEmail' },
    { nome: 'login', pagina: 'login.html', sessao: 401, seletor: '#fEmail' },
  ];

  for (const alvo of ALVOS) {
    testSemErros(`CA6 ${alvo.nome} não carrega em iframe com o cabeçalho`, async ({ page }) => {
      await mockarPainel(page, { sessao: alvo.sessao });
      await aplicarCspPorCabecalho(page, ORIGEM_API_TESTE);
      const { frame } = await abrirEmMoldura(page, `${BASE_API}${alvo.pagina}`);
      await expect(frame.locator(alvo.seletor)).toHaveCount(0);
      // quadro recusado = página de erro do navegador; o controle abaixo prova que a mesma URL carrega sem o cabeçalho,
      // então a recusa vem do frame-ancestors (única diferença entre os dois testes) e não de outra falha de carga
      expect(frame.url(), 'URL do quadro recusado').toMatch(/^chrome-error:/);
    });

    testSemErros(`CA6 controle: ${alvo.nome} carrega no iframe sem o cabeçalho`, async ({ page }) => {
      await mockarPainel(page, { sessao: alvo.sessao });
      const { frame } = await abrirEmMoldura(page, `${BASE_API}${alvo.pagina}`);
      await expect(frame.locator(alvo.seletor)).toHaveCount(1);
    });
  }
});
