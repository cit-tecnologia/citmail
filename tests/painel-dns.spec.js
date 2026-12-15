// @ts-check
import { test, expect } from './fixtures.js';
import {
  BASE_API, CONTRA_SITE_PUBLICADO, EMAIL, SENHA,
  mockarPainel, descartarPainel, abrirMenuSeMobile,
} from './painel-mock.js';

// CIT-345: aba DNS do painel (GET /api/painel/dns e POST /api/painel/dns/verificar). Modo API (localhost:4200); as duas
// rotas são mockadas aqui mesmo (registradas depois de mockarPainel). Clipboard por stub (addInitScript, sem permissão
// do navegador); relógio por page.clock. A API real é provada em api/test/painel-dns.test.js. Só dados fictícios.
// Ver .omc/plans/CIT-345.md.

const DKIM_LONGO = 'v=DKIM1; k=rsa; p=' + 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A'.repeat(12).slice(0, 400);
const XSS = '<img src=x onerror=alert(1)>';
const CHAVE_DESTINO = 'citmail.painel.destino';

const MX = { tipo: 'MX', nome: 'exemplo.com.br', valor: 'mx.exemplo-mail.com.br', prioridade: 10, obrigatorio: true, status: 'ok' };
const SPF = { tipo: 'TXT', nome: 'exemplo.com.br', valor: 'v=spf1 include:spf.exemplo-mail.com.br ~all', obrigatorio: true, status: 'ok' };
const DKIM = { tipo: 'TXT', nome: 'cit._domainkey.exemplo.com.br', valor: 'v=DKIM1; k=rsa; p=ABCDEF123456', obrigatorio: true, status: 'ok' };
const DMARC = { tipo: 'TXT', nome: '_dmarc.exemplo.com.br', valor: 'v=DMARC1; p=none', obrigatorio: false, status: 'informativo' };
const REGISTROS = [MX, SPF, DKIM, DMARC];

/** @param {any} [extra] */
const corpoDns = (extra = {}) => ({
  estado: 'aguardando_publicacao',
  dominio: 'exemplo.com.br',
  dkim: 'configurado',
  registros: REGISTROS,
  nsStatus: null,
  situacao: 'aguardando_registros',
  verificadoEm: null,
  ultimaVerificacaoEm: '2026-12-13T12:00:00Z',
  aviso48h: false,
  ...extra,
});

/**
 * Mock de GET /api/painel/dns e POST /api/painel/dns/verificar. `status`/`corpo` e `verificar`/`corpoVerificar` são lidos
 * na chegada do pedido; `atrasoVerificar` em ms.
 * @typedef {{ status: number|'abort'|'invalido', corpo: any, reqs: number, verificar: number, corpoVerificar?: any,
 *   atrasoVerificar?: number, postReqs: number }} EstadoDns
 * @param {import('@playwright/test').Page} page @param {Partial<EstadoDns>} [inicial]
 * @returns {Promise<EstadoDns>}
 */
async function mockarDns(page, inicial = {}) {
  /** @type {EstadoDns} */
  const estado = { status: 200, corpo: corpoDns(), reqs: 0, verificar: 202, postReqs: 0, ...inicial };
  const headers = { 'cache-control': 'no-store' };
  await page.route('**/api/painel/dns', async route => {
    estado.reqs++;
    const { status, corpo } = estado;
    if (status === 'abort') return route.abort('failed');
    if (status === 'invalido') return route.fulfill({ status: 200, headers, contentType: 'text/plain', body: 'isto não é JSON' });
    if (status === 429) return route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify({ erro: 'muitas_tentativas', esperaSegundos: 840 }) });
    if (status === 200) return route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(corpo) });
    return route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify({ erro: status === 401 ? 'sem_sessao' : 'dns_indisponivel' }) });
  });
  await page.route('**/api/painel/dns/verificar', async route => {
    estado.postReqs++;
    const { verificar, corpoVerificar, atrasoVerificar } = estado;
    if (atrasoVerificar) await new Promise(resolve => setTimeout(resolve, atrasoVerificar));
    if (verificar === 202) return route.fulfill({ status: 202, headers, contentType: 'application/json', body: JSON.stringify({ enfileirado: true }) });
    return route.fulfill({ status: verificar, headers, contentType: 'application/json', body: JSON.stringify(corpoVerificar ?? { erro: 'verificacao_indisponivel' }) });
  });
  return estado;
}

/** Tira da fixture `erros` o que os mocks de DNS provocam (4xx/5xx e aborts) e o que o mock do painel provoca. @param {string[]} erros */
function descartar(erros) {
  descartarPainel(erros);
  for (let i = erros.length - 1; i >= 0; i--) {
    if (/\/api\/painel\/dns(\/verificar)?$/.test(erros[i].split(' ').slice(1).join(' '))) erros.splice(i, 1);
  }
}

/** Troca `navigator.clipboard` por um stub que guarda o texto em window.__copiado (ou rejeita). @param {import('@playwright/test').Page} page @param {'ok'|'rejeita'|'ausente'} [modo] */
async function stubClipboard(page, modo = 'ok') {
  await page.addInitScript(m => {
    // @ts-ignore
    window.__copiado = [];
    const stub = m === 'ok'
      ? { writeText: t => { window['__copiado'].push(t); return Promise.resolve(); } }
      : { writeText: () => Promise.reject(new DOMException('negado', 'NotAllowedError')) };
    Object.defineProperty(navigator, 'clipboard', { value: m === 'ausente' ? undefined : stub, configurable: true });
  }, modo);
}

/** @param {import('@playwright/test').Page} page @param {Partial<EstadoDns>} [dns] @param {any} [painel] */
async function abrir(page, dns = {}, painel = {}) {
  const estado = await mockarPainel(page, { sessao: 200, ...painel });
  const mockDns = await mockarDns(page, dns);
  await page.goto('painel.html');
  await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
  return { estado, dns: mockDns };
}

/** @param {import('@playwright/test').Page} page */
async function irParaDns(page) {
  await abrirMenuSeMobile(page);
  await page.locator('.nav-item[data-section="dns"]').click();
}

/** @param {import('@playwright/test').Page} page @param {Partial<EstadoDns>} [dns] @param {any} [painel] */
async function abrirDns(page, dns = {}, painel = {}) {
  const mocks = await abrir(page, dns, painel);
  await irParaDns(page);
  await expect(page.locator('#sec-dns')).toHaveClass(/active/);
  return mocks;
}

/** @param {import('@playwright/test').Page} page */
const semRolagem = page => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

/** @param {import('@playwright/test').Page} page @param {'pagehide'|'pageshow'} tipo */
const transicao = (page, tipo) => page.evaluate(t => window.dispatchEvent(new PageTransitionEvent(t, { persisted: true })), tipo);

/** Instala o relógio falso a partir de 13:00 UTC; depois da carga, `congelar` pausa em 13:30 (tempo só avança por runFor). @param {import('@playwright/test').Page} page */
const instalarRelogio = page => page.clock.install({ time: new Date('2026-12-13T13:00:00Z') });
/** @param {import('@playwright/test').Page} page */
const congelar = page => page.clock.pauseAt(new Date('2026-12-13T13:30:00Z'));
/** Dá tempo real para as respostas dos mocks chegarem (o relógio da página está parado). @param {import('@playwright/test').Page} page */
const assentar = page => page.waitForTimeout(250);

test.describe('CIT-345 painel: aba DNS', { tag: '@CIT-345' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test.describe('CA1 — menu, hash e login', () => {
    test('CA1 o item de nav DNS tem o texto "DNS" e o ícone do sprite, e a aba não pede o DNS antes do clique', async ({ page, erros }) => {
      const { dns } = await abrir(page);
      const item = page.locator('.nav-item[data-section="dns"]');
      await expect(item).toContainText('DNS');
      await expect(item.locator('svg.icon use')).toHaveAttribute('href', 'assets/icons.svg#globe');
      expect(dns.reqs, 'GET /dns antes de abrir a aba').toBe(0);
      await irParaDns(page);
      await expect(page.locator('#sec-dns')).toHaveClass(/active/);
      await expect(page.locator('#topbarTitle')).toHaveText('DNS');
      await expect(page.locator('li[data-registro]')).toHaveCount(4);
      expect(dns.reqs, 'GET /dns depois de abrir a aba').toBe(1);
      descartar(erros);
    });

    test('CA1 painel.html#dns abre a aba DNS com o título DNS', async ({ page, erros }) => {
      await mockarPainel(page, { sessao: 200 });
      await mockarDns(page);
      await page.goto('painel.html#dns');
      await expect(page.locator('#sec-dns')).toHaveClass(/active/);
      await expect(page.locator('#topbarTitle')).toHaveText('DNS');
      descartar(erros);
    });

    test('CA1 hash desconhecido (#xyz) abre o Dashboard', async ({ page, erros }) => {
      await mockarPainel(page, { sessao: 200 });
      await mockarDns(page);
      await page.goto('painel.html#xyz');
      await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
      await expect(page.locator('#sec-dashboard')).toHaveClass(/active/);
      await expect(page.locator('#sec-dns')).not.toHaveClass(/active/);
      descartar(erros);
    });

    test('CA1 hashchange para #dns abre a aba', async ({ page, erros }) => {
      await abrir(page);
      await page.evaluate(() => { location.hash = '#dns'; });
      await expect(page.locator('#sec-dns')).toHaveClass(/active/);
      await expect(page.locator('#topbarTitle')).toHaveText('DNS');
      descartar(erros);
    });

    test('CA1 clicar em Financeiro troca a URL para #financeiro', async ({ page, erros }) => {
      await abrirDns(page);
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="financeiro"]').click();
      await expect(page).toHaveURL(/painel\.html#financeiro$/);
      descartar(erros);
    });

    test('CA1 sem sessão em painel.html#dns vai ao login e, depois de entrar, volta com a aba DNS aberta', async ({ page, erros }) => {
      await mockarPainel(page, { sessao: 401, login: 204 });
      await mockarDns(page);
      await page.goto('painel.html#dns');
      await expect(page).toHaveURL(/\/login\.html$/);
      await page.locator('#fEmail').fill(EMAIL);
      await page.locator('#fPassword').fill(SENHA);
      await page.locator('#btnLogin').click();
      await expect(page).toHaveURL(/\/painel\.html/);
      await expect(page.locator('#sec-dns')).toHaveClass(/active/);
      await expect(page.locator('#topbarTitle')).toHaveText('DNS');
      descartar(erros);
    });

    test('CA1 depois do retorno do login, painel.html sem hash abre o Dashboard (a chave foi removida)', async ({ page, erros }) => {
      await mockarPainel(page, { sessao: 401, login: 204 });
      await mockarDns(page);
      await page.goto('painel.html#dns');
      await expect(page).toHaveURL(/\/login\.html$/);
      await page.locator('#fEmail').fill(EMAIL);
      await page.locator('#fPassword').fill(SENHA);
      await page.locator('#btnLogin').click();
      await expect(page.locator('#sec-dns')).toHaveClass(/active/);
      expect(await page.evaluate(k => sessionStorage.getItem(k), CHAVE_DESTINO)).toBeNull();
      await page.goto('painel.html');
      await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
      await expect(page.locator('#sec-dashboard')).toHaveClass(/active/);
      descartar(erros);
    });

    test('CA1 chave de destino com mais de 10 min abre o Dashboard', async ({ page, erros }) => {
      await mockarPainel(page, { sessao: 200 });
      await mockarDns(page);
      await page.addInitScript(([k, t]) => {
        if (location.pathname.endsWith('/painel.html')) sessionStorage.setItem(k, JSON.stringify({ s: 'dns', t }));
      }, [CHAVE_DESTINO, Date.now() - 11 * 60 * 1000]);
      await page.goto('painel.html');
      await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
      await expect(page.locator('#sec-dashboard')).toHaveClass(/active/);
      await expect(page.locator('#sec-dns')).not.toHaveClass(/active/);
      descartar(erros);
    });

    test('CA1 hash #dns prevalece sobre a chave de destino válida {s:"financeiro"} e a chave é removida', async ({ page, erros }) => {
      await mockarPainel(page, { sessao: 200 });
      await mockarDns(page);
      await page.addInitScript(([k, t]) => {
        if (location.pathname.endsWith('/painel.html')) sessionStorage.setItem(k, JSON.stringify({ s: 'financeiro', t }));
      }, [CHAVE_DESTINO, Date.now()]);
      await page.goto('painel.html#dns');
      await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
      await expect(page.locator('#sec-dns')).toHaveClass(/active/);
      await expect(page.locator('#sec-financeiro')).not.toHaveClass(/active/);
      expect(await page.evaluate(k => sessionStorage.getItem(k), CHAVE_DESTINO)).toBeNull();
      descartar(erros);
    });

    test('CA1 GET do DNS com 401 com a aba aberta vai ao login e deixa a chave com s:"dns"', async ({ page, erros }) => {
      await abrir(page, { status: 401 });
      await irParaDns(page);
      await expect(page).toHaveURL(/\/login\.html$/);
      const chave = await page.evaluate(k => JSON.parse(sessionStorage.getItem(k) ?? 'null'), CHAVE_DESTINO);
      expect(chave?.s).toBe('dns');
      expect(typeof chave?.t).toBe('number');
      descartar(erros);
    });

    test('CA1 depois do 401, o 2º carregamento (painel.html sem hash) abre a aba DNS e remove a chave', async ({ page, erros }) => {
      const { dns } = await abrir(page, { status: 401 });
      await irParaDns(page);
      await expect(page).toHaveURL(/\/login\.html$/);
      dns.status = 200;
      await page.goto('painel.html');
      await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
      await expect(page.locator('#sec-dns')).toHaveClass(/active/);
      expect(await page.evaluate(k => sessionStorage.getItem(k), CHAVE_DESTINO)).toBeNull();
      descartar(erros);
    });
  });

  test.describe('CA2 — registros', () => {
    test('CA2 mostra 4 registros com tipo, nome e valor exatos do mock', async ({ page, erros }) => {
      await abrirDns(page);
      const itens = page.locator('#dnsLista li[data-registro]');
      await expect(itens).toHaveCount(4);
      for (const [i, r] of REGISTROS.entries()) {
        await expect(itens.nth(i).locator('.dns-tipo')).toHaveText(r.tipo);
        await expect(itens.nth(i).locator('.dns-nome')).toHaveText(r.nome);
        await expect(itens.nth(i).locator('.dns-valor')).toHaveText(r.valor);
      }
      descartar(erros);
    });

    test('CA2 o MX mostra a prioridade 10', async ({ page, erros }) => {
      await abrirDns(page);
      await expect(page.locator('#dnsLista li[data-registro]').first()).toContainText('10');
      descartar(erros);
    });

    test('CA2 cada registro tem um botão Copiar type=button com aria-label único', async ({ page, erros }) => {
      await abrirDns(page);
      const botoes = page.locator('#dnsLista li.dns-item[data-registro] button.dns-copiar');
      await expect(botoes).toHaveCount(4);
      const rotulos = [];
      for (const [i, r] of REGISTROS.entries()) {
        const b = botoes.nth(i);
        await expect(b).toHaveAttribute('type', 'button');
        const rotulo = (await b.getAttribute('aria-label')) ?? '';
        expect(rotulo).toMatch(/^Copiar valor do registro \S.* de /);
        expect(rotulo.endsWith(` de ${r.nome}`), `rótulo ${i} termina no nome`).toBe(true);
        rotulos.push(rotulo);
      }
      expect(new Set(rotulos).size, 'rótulos distintos').toBe(4);
      for (const rotulo of rotulos) await expect(page.getByRole('button', { name: rotulo, exact: true })).toHaveCount(1);
      descartar(erros);
    });

    test('CA2 valor com marcação HTML aparece como texto e não cria img', async ({ page, erros }) => {
      await abrirDns(page, { corpo: corpoDns({ registros: [MX, { ...SPF, valor: XSS }] }) });
      await expect(page.locator('#dnsLista li[data-registro]')).toHaveCount(2);
      await expect(page.locator('#dnsLista .dns-valor').nth(1)).toHaveText(XSS);
      await expect(page.locator('#dnsLista img')).toHaveCount(0);
      await expect(page.locator('#sec-dns img')).toHaveCount(0);
      descartar(erros);
    });

    test('CA2 a instrução do topo está visível', async ({ page, erros }) => {
      await abrirDns(page);
      await expect(page.locator('#dnsInstrucao')).toBeVisible();
      await expect(page.locator('#dnsInstrucao')).toHaveText('Copie cada valor e cole no painel onde você registrou o domínio.');
      descartar(erros);
    });

    test('CA2 a seção tem o h1 sr-only "DNS"', async ({ page, erros }) => {
      await abrirDns(page);
      await expect(page.locator('#sec-dns h1.sr-only#dnsTitulo')).toHaveText('DNS');
      await expect(page.locator('ul#dnsLista')).toHaveAttribute('aria-labelledby', 'dnsTitulo');
      descartar(erros);
    });
  });

  test.describe('CA3 — copiar', () => {
    test('CA3 clicar em Copiar entrega o valor exato ao clipboard e mostra o toast "Copiado"', async ({ page, erros }) => {
      await stubClipboard(page);
      await abrirDns(page);
      await page.locator('#dnsLista li[data-registro]').nth(1).locator('button.dns-copiar').click();
      expect(await page.evaluate(() => window['__copiado'])).toEqual([SPF.valor]);
      await expect(page.locator('#toastWrap')).toContainText('Copiado');
      descartar(erros);
    });

    test('CA3 clipboard rejeitando mostra "Selecione e copie manualmente" e seleciona o valor', async ({ page, erros }) => {
      await stubClipboard(page, 'rejeita');
      await abrirDns(page);
      await page.locator('#dnsLista li[data-registro]').nth(1).locator('button.dns-copiar').click();
      await expect(page.locator('#toastWrap')).toContainText('Selecione e copie manualmente');
      expect(await page.evaluate(() => (getSelection() ?? '').toString())).toBe(SPF.valor);
      descartar(erros);
    });

    test('CA3 sem navigator.clipboard usa o mesmo fallback', async ({ page, erros }) => {
      await stubClipboard(page, 'ausente');
      await abrirDns(page);
      await page.locator('#dnsLista li[data-registro]').first().locator('button.dns-copiar').click();
      await expect(page.locator('#toastWrap')).toContainText('Selecione e copie manualmente');
      expect(await page.evaluate(() => (getSelection() ?? '').toString())).toBe(MX.valor);
      descartar(erros);
    });

    test('CA3 o #toastWrap tem role="status" e aria-live="polite"', async ({ page, erros }) => {
      await abrir(page);
      await expect(page.locator('#toastWrap')).toHaveAttribute('role', 'status');
      await expect(page.locator('#toastWrap')).toHaveAttribute('aria-live', 'polite');
      descartar(erros);
    });
  });

  test.describe('CA4 — estados', () => {
    /** @type {{ nome: string, extra: any, texto: string }[]} */
    const CASOS = [
      { nome: 'aguardando_publicacao com aviso48h', extra: { aviso48h: true }, texto: 'As mudanças podem levar até 48 h para valer.' },
      { nome: 'situacao aguardando_registros', extra: { situacao: 'aguardando_registros' }, texto: 'Faltam registros no seu provedor de domínio. Confira a lista abaixo.' },
      { nome: 'situacao aguardando_dns_externo', extra: { situacao: 'aguardando_dns_externo' }, texto: 'Aguardando a publicação no seu provedor de DNS.' },
      { nome: 'situacao divergente', extra: { situacao: 'divergente' }, texto: 'Algum valor no seu provedor está diferente do indicado abaixo.' },
      { nome: 'nsStatus ausente', extra: { nsStatus: 'ausente' }, texto: 'Os servidores do seu domínio (NS) ainda não apontam para nós.' },
      { nome: 'nsStatus incorreto', extra: { nsStatus: 'incorreto' }, texto: 'Os servidores do seu domínio (NS) ainda não apontam para nós.' },
      { nome: 'verificado', extra: { estado: 'verificado', situacao: null, verificadoEm: '2026-12-13T13:30:00Z' }, texto: 'Domínio verificado em 13/12/2026, 10:30' },
      { nome: 'dkim em_geracao', extra: { dkim: 'em_geracao' }, texto: 'Assinatura de segurança (DKIM) em preparação, volte em alguns minutos.' },
      { nome: 'falha', extra: { estado: 'falha', situacao: null, registros: [], motivo: 'dkim_falhou' }, texto: 'Não foi possível configurar o seu domínio. Fale com o suporte:' },
      { nome: 'sem_dominio', extra: { estado: 'sem_dominio', dominio: null, dkim: null, registros: [], situacao: null }, texto: 'Seu domínio é gerenciado por nós; não há DNS a configurar.' },
    ];
    for (const { nome, extra, texto } of CASOS) {
      test(`CA4 ${nome} mostra "${texto}"`, async ({ page, erros }) => {
        await abrirDns(page, { corpo: corpoDns(extra) });
        const estado = page.locator('#dnsEstado');
        await expect(estado).toHaveAttribute('role', 'status');
        const alvo = extra.aviso48h ? '#dnsAviso' : /NS\)/.test(texto) ? '#dnsNs' : '#dnsEstado';
        await expect(page.locator(alvo)).toContainText(texto);
        descartar(erros);
      });
    }

    test('CA4 nsStatus null não mostra o texto do NS', async ({ page, erros }) => {
      await abrirDns(page, { corpo: corpoDns({ nsStatus: null }) });
      await expect(page.locator('li[data-registro]')).toHaveCount(4);
      await expect(page.locator('#sec-dns')).not.toContainText('Os servidores do seu domínio (NS)');
      await expect(page.locator('#dnsNs')).toBeHidden();
      descartar(erros);
    });

    test('CA4 verificado com nsStatus ausente omite o aviso do NS (#dnsNs oculto e vazio)', async ({ page, erros }) => {
      await abrirDns(page, { corpo: corpoDns({ estado: 'verificado', situacao: null, verificadoEm: '2026-12-13T13:30:00Z', nsStatus: 'ausente' }) });
      await expect(page.locator('#dnsEstado')).toContainText('Domínio verificado em 13/12/2026, 10:30');
      await expect(page.locator('#dnsNs')).toBeHidden();
      await expect(page.locator('#dnsNs')).toBeEmpty();
      descartar(erros);
    });

    test('CA4 falha com outro motivo mostra o mesmo texto genérico', async ({ page, erros }) => {
      await abrirDns(page, { corpo: corpoDns({ estado: 'falha', situacao: null, registros: [], motivo: 'outro_codigo_interno' }) });
      await expect(page.locator('#dnsEstado')).toContainText('Não foi possível configurar o seu domínio. Fale com o suporte:');
      await expect(page.locator('#sec-dns')).not.toContainText('outro_codigo_interno');
      descartar(erros);
    });

    test('CA4 GET 404 mostra "Verificação de DNS indisponível no momento."', async ({ page, erros }) => {
      await abrirDns(page, { status: 404 });
      await expect(page.locator('#dnsErroMsg, #dnsEstado').filter({ hasText: 'Verificação de DNS indisponível no momento.' })).toHaveCount(1);
      descartar(erros);
    });

    test('CA4 cada status de registro tem o texto da tabela, e o desconhecido vira "—"', async ({ page, erros }) => {
      const esperado = [['ok', 'Correto'], ['ausente', 'Não encontrado'], ['incorreto', 'Valor diferente'], ['indeterminado', 'Não foi possível conferir'],
        ['nao_verificado', 'Aguardando verificação'], ['informativo', 'Opcional'], ['inventado', '—']];
      const registros = esperado.map(([status], i) => ({ ...SPF, nome: `r${i}.exemplo.com.br`, valor: `v=spf1 r${i}`, status }));
      await abrirDns(page, { corpo: corpoDns({ registros }) });
      const itens = page.locator('#dnsLista li[data-registro]');
      await expect(itens).toHaveCount(esperado.length);
      for (const [i, [, texto]] of esperado.entries()) await expect(itens.nth(i)).toContainText(texto);
      await expect(itens.nth(6)).not.toContainText('inventado');
      descartar(erros);
    });
  });

  test.describe('CA5 — Verificar agora', () => {
    test('CA5 o 202 desabilita o botão e mostra "Verificação solicitada"', async ({ page, erros }) => {
      await abrirDns(page);
      await page.locator('#btnVerificarDns').click();
      await expect(page.locator('#btnVerificarDns')).toBeDisabled();
      await expect(page.getByText('Verificação solicitada').first()).toBeVisible();
      descartar(erros);
    });

    test('CA5 a releitura vem aos 5 s (4,9 s: 0 GET; 5 s: 1) e 60 s depois ainda é 1, com o botão habilitado', async ({ page, erros }) => {
      await instalarRelogio(page);
      const { dns } = await abrirDns(page);
      await congelar(page);
      const antes = dns.reqs;
      await page.locator('#btnVerificarDns').click();
      await expect(page.locator('#btnVerificarDns')).toBeDisabled();
      // O texto é pintado na mesma tarefa que agenda os timers: daqui em diante a releitura está a 5 s.
      await expect(page.locator('#btnVerificarDns')).toHaveText(/Verificação solicitada/);
      expect(dns.postReqs).toBe(1);
      await page.clock.runFor(4900);
      expect(dns.reqs - antes, 'GET aos 4,9 s').toBe(0);
      await page.clock.runFor(100);
      await expect.poll(() => dns.reqs - antes, { message: 'GET aos 5 s' }).toBe(1);
      await page.clock.runFor(60000);
      await assentar(page);
      expect(dns.reqs - antes, 'GET 60 s depois').toBe(1);
      await expect(page.locator('#btnVerificarDns')).toBeEnabled();
      descartar(erros);
    });

    test('CA5 429 com esperaSegundos 42 mostra "Tente de novo em 42 s"; 41 s depois segue desabilitado e +1 s habilita', async ({ page, erros }) => {
      await instalarRelogio(page);
      await abrirDns(page, { verificar: 429, corpoVerificar: { erro: 'limite', esperaSegundos: 42 } });
      await congelar(page);
      await page.locator('#btnVerificarDns').click();
      await expect(page.getByText('Tente de novo em 42 s').first()).toBeVisible();
      await expect(page.locator('#btnVerificarDns')).toBeDisabled();
      await page.clock.runFor(41000);
      await expect(page.locator('#btnVerificarDns')).toBeDisabled();
      await page.clock.runFor(1000);
      await expect(page.locator('#btnVerificarDns')).toBeEnabled();
      descartar(erros);
    });

    test('CA5 429 com esperaSegundos 5000 (fora de 1..900) conta 60 s', async ({ page, erros }) => {
      await instalarRelogio(page);
      await abrirDns(page, { verificar: 429, corpoVerificar: { erro: 'limite', esperaSegundos: 5000 } });
      await congelar(page);
      await page.locator('#btnVerificarDns').click();
      await expect(page.getByText('Tente de novo em 60 s').first()).toBeVisible();
      await page.clock.runFor(59000);
      await expect(page.locator('#btnVerificarDns')).toBeDisabled();
      await page.clock.runFor(1000);
      await expect(page.locator('#btnVerificarDns')).toBeEnabled();
      descartar(erros);
    });

    test('CA5 POST 503 mostra mensagem de erro e reabilita o botão', async ({ page, erros }) => {
      await abrirDns(page, { verificar: 503 });
      await page.locator('#btnVerificarDns').click();
      await expect(page.locator('#btnVerificarDns')).toBeEnabled();
      await expect(page.locator('#toastWrap')).toContainText('Não foi possível solicitar a verificação agora. Tente de novo.');
      descartar(erros);
    });

    test('CA5 duplo clique com o POST atrasado envia um único POST', async ({ page, erros }) => {
      const { dns } = await abrirDns(page, { atrasoVerificar: 1000 });
      await page.evaluate(() => {
        const b = /** @type {HTMLButtonElement} */ (document.getElementById('btnVerificarDns'));
        b.click();
        b.click();
      });
      await expect(page.locator('#btnVerificarDns')).toBeDisabled();
      await assentar(page);
      expect(dns.postReqs).toBe(1);
      descartar(erros);
    });

    for (const [nome, extra] of /** @type {[string, any][]} */ ([
      ['sem_dominio', { estado: 'sem_dominio', dominio: null, dkim: null, registros: [], situacao: null }],
      ['falha', { estado: 'falha', situacao: null, registros: [] }],
    ])) {
      test(`CA5 em ${nome} o botão Verificar agora não aparece`, async ({ page, erros }) => {
        await abrirDns(page, { corpo: corpoDns(extra) });
        await expect(page.locator('#dnsEstado')).not.toBeEmpty();
        await expect(page.locator('#btnVerificarDns')).not.toBeVisible();
        descartar(erros);
      });
    }

    for (const [nome, dns] of /** @type {[string, Partial<EstadoDns>][]} */ ([
      ['429', { status: 429 }],
      ['503', { status: 503 }],
      ['abort', { status: 'abort' }],
      ['corpo inválido', { status: 'invalido' }],
    ])) {
      test(`CA5 GET ${nome} mostra #dnsErro com "Tentar novamente", sem exceção, e a nova tentativa carrega`, async ({ page, erros }) => {
        const { dns: mock } = await abrirDns(page, dns);
        const erro = page.locator('#dnsErro');
        await expect(erro).toBeVisible();
        await expect(erro).toHaveClass(/alert/);
        await expect(erro).toHaveClass(/alert-error/);
        await expect(erro).toHaveAttribute('role', 'alert');
        await expect(page.locator('#btnTentarDns')).toHaveText('Tentar novamente');
        await expect(page.locator('li[data-registro]')).toHaveCount(0);
        mock.status = 200;
        await page.locator('#btnTentarDns').click();
        await expect(page.locator('li[data-registro]')).toHaveCount(4);
        await expect(erro).toBeHidden();
        descartar(erros);
      });
    }
  });

  test.describe('CA6 — mobile e saída', () => {
    for (const largura of [320, 375]) {
      test(`CA6 a ${largura} px o DKIM de 400 caracteres não gera rolagem e o valor cabe na caixa`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 800 });
        await abrirDns(page, { corpo: corpoDns({ registros: [MX, SPF, { ...DKIM, valor: DKIM_LONGO }, DMARC] }) });
        await expect(page.locator('#dnsLista .dns-valor').nth(2)).toHaveText(DKIM_LONGO);
        expect(await semRolagem(page), `DNS ${largura}px: scrollWidth <= innerWidth`).toBe(true);
        const valores = page.locator('#dnsLista .dns-valor');
        for (let i = 0; i < 4; i++) {
          const v = valores.nth(i);
          expect(await v.evaluate(e => e.scrollWidth <= e.clientWidth), `.dns-valor ${i}: scrollWidth <= clientWidth`).toBe(true);
          const caixa = await v.boundingBox();
          expect(caixa, `caixa do valor ${i}`).not.toBeNull();
          expect((caixa?.x ?? -1)).toBeGreaterThanOrEqual(0);
          expect((caixa?.x ?? 0) + (caixa?.width ?? Infinity)).toBeLessThanOrEqual(largura);
        }
        expect(await valores.nth(2).evaluate(e => getComputedStyle(e).overflowWrap)).toBe('anywhere');
        descartar(erros);
      });

      test(`CA6 a ${largura} px o botão Copiar tem pelo menos 44 px, está visível e o toast aparece`, async ({ page, erros }) => {
        await stubClipboard(page);
        await page.setViewportSize({ width: largura, height: 800 });
        await abrirDns(page, { corpo: corpoDns({ registros: [MX, SPF, { ...DKIM, valor: DKIM_LONGO }, DMARC] }) });
        const botao = page.locator('#dnsLista li[data-registro]').nth(2).locator('button.dns-copiar');
        await botao.scrollIntoViewIfNeeded();
        await expect(botao).toBeVisible();
        const caixa = await botao.boundingBox();
        expect(caixa?.width ?? 0, 'largura do Copiar').toBeGreaterThanOrEqual(44);
        expect(caixa?.height ?? 0, 'altura do Copiar').toBeGreaterThanOrEqual(44);
        await botao.click();
        const toast = page.locator('#toastWrap');
        await expect(toast).toContainText('Copiado');
        await expect(toast).toBeVisible();
        const t = await toast.boundingBox();
        expect(t, 'caixa do toast').not.toBeNull();
        expect(t?.x ?? -1).toBeGreaterThanOrEqual(0);
        expect((t?.x ?? 0) + (t?.width ?? Infinity)).toBeLessThanOrEqual(largura);
        descartar(erros);
      });
    }

    test('CA6 a 1280 px tipo, nome e valor ficam na mesma linha', async ({ page, erros }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await abrirDns(page);
      const item = page.locator('#dnsLista li[data-registro]').first();
      const tipo = await item.locator('.dns-tipo').boundingBox();
      const nome = await item.locator('.dns-nome').boundingBox();
      const valor = await item.locator('.dns-valor').boundingBox();
      expect(tipo && nome && valor, 'caixas de tipo, nome e valor').toBeTruthy();
      expect(Math.abs((nome?.y ?? 0) - (tipo?.y ?? 0)), 'nome x tipo').toBeLessThanOrEqual(8);
      expect(Math.abs((valor?.y ?? 0) - (tipo?.y ?? 0)), 'valor x tipo').toBeLessThanOrEqual(8);
      descartar(erros);
    });

    test('CA6 depois de sair e entrar de novo não há registro no DOM até um novo GET 200', async ({ page, erros }) => {
      const { estado, dns } = await abrirDns(page);
      await expect(page.locator('li[data-registro]')).toHaveCount(4);
      expect(dns.reqs).toBe(1);
      await abrirMenuSeMobile(page);
      await page.locator('#btnSair').click();
      await expect(page).toHaveURL(/\/login\.html$/);
      expect(estado.sessao, 'o logout do mock encerra a sessão').toBe(401);

      estado.sessao = 200;
      await page.goto('painel.html');
      await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
      await expect(page.locator('li[data-registro]')).toHaveCount(0);
      expect(await page.locator('body').textContent()).not.toContain(MX.valor);
      expect(dns.reqs, 'nenhum GET novo antes de abrir a aba').toBe(1);
      await irParaDns(page);
      await expect(page.locator('li[data-registro]')).toHaveCount(4);
      expect(dns.reqs, 'novo GET depois de entrar').toBe(2);
      descartar(erros);
    });

    test('CA6 nenhum timer da aba dispara depois de sair (pagehide limpa a releitura aos 5 s)', async ({ page, erros }) => {
      await instalarRelogio(page);
      const { dns } = await abrirDns(page);
      await congelar(page);
      await page.locator('#btnVerificarDns').click();
      await expect(page.locator('#btnVerificarDns')).toBeDisabled();
      // Só depois do 202 os timers existem: sem esta espera o pagehide viria antes e o teste passaria sem a limpeza.
      await expect(page.locator('#btnVerificarDns')).toHaveText(/Verificação solicitada/);
      const antes = dns.reqs;
      await transicao(page, 'pagehide');
      await expect(page.locator('li[data-registro]')).toHaveCount(0);
      await page.clock.runFor(70000);
      await assentar(page);
      expect(dns.reqs - antes, 'GET depois de sair').toBe(0);
      descartar(erros);
    });
  });
});

// CIT-288 (CA4): nome e tipo do registro também chegam do servidor e entram na lista só como texto (o valor, no CA2 acima).
test.describe('CIT-288 painel: aba DNS, texto hostil no registro', { tag: '@CIT-288' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test('CA4 nome com marcação HTML aparece como texto e não cria img', async ({ page, erros }) => {
    await abrirDns(page, { corpo: corpoDns({ registros: [MX, { ...SPF, nome: XSS }] }) });
    await expect(page.locator('#dnsLista li[data-registro]')).toHaveCount(2);
    await expect(page.locator('#dnsLista .dns-nome').nth(1)).toHaveText(XSS);
    await expect(page.locator('#dnsLista img')).toHaveCount(0);
    descartar(erros);
  });

  test('CA4 tipo com marcação HTML aparece como texto e não cria img', async ({ page, erros }) => {
    await abrirDns(page, { corpo: corpoDns({ registros: [MX, { ...SPF, tipo: XSS }] }) });
    await expect(page.locator('#dnsLista li[data-registro]')).toHaveCount(2);
    await expect(page.locator('#dnsLista .dns-tipo').nth(1)).toHaveText(XSS);
    await expect(page.locator('#dnsLista img')).toHaveCount(0);
    descartar(erros);
  });
});
