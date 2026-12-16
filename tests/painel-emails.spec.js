// @ts-check
import { test, expect } from './fixtures.js';
import {
  BASE_API, CONTRA_SITE_PUBLICADO,
  mockarPainel, descartarPainel, abrirMenuSeMobile,
} from './painel-mock.js';

// CIT-81: aba E-mails do painel (lista das caixas da conta). Modo API (localhost:4200) com GET /api/painel/caixas
// mockado aqui mesmo (rota registrada depois de mockarPainel, que tem precedência sobre o padrão de painel-mock.js);
// a rota real, o isolamento entre contas e o descarte de linha inválida são provados em api/test/painel-caixas.test.js.
// Só dados fictícios. Ver .omc/plans/CIT-81.md.

const UMA_CAIXA = {
  fonte: 'local',
  atualizadoEm: '2026-12-10T12:00:00Z',
  caixas: [{ endereco: 'contato@exemplo.com.br', tamanho: '25gb', estado: 'ativa', criadaEm: '2026-12-01T13:00:00Z' }],
};
const DUAS_CAIXAS = {
  fonte: 'local',
  atualizadoEm: '2026-12-10T12:00:00Z',
  caixas: [
    { endereco: 'contato@a.com.br', tamanho: '5gb', estado: 'ativa', criadaEm: '2026-12-01T13:00:00Z' },
    { endereco: 'contato@b.com.br', tamanho: '50gb', estado: 'ativa', criadaEm: '2026-12-02T13:00:00Z' },
  ],
};
const ENDERECO_LONGO = 'contato@um-dominio-bem-comprido-de-teste.com.br';
const MSG_ERRO = 'Não foi possível carregar as caixas agora.';

/** @param {any} caixa */
const comCaixa = caixa => ({ ...UMA_CAIXA, caixas: [{ ...UMA_CAIXA.caixas[0], ...caixa }] });

/**
 * Mock de GET /api/painel/caixas. `status` e `corpo` são lidos na chegada do pedido; `atraso` em ms.
 * @typedef {{ status: number|'abort', corpo: any, atraso?: number, reqs: number, esperaSegundos?: number }} EstadoCaixas
 * @param {import('@playwright/test').Page} page @param {Partial<EstadoCaixas>} [inicial]
 * @returns {Promise<EstadoCaixas>}
 */
async function mockarCaixas(page, inicial = {}) {
  /** @type {EstadoCaixas} */
  const estado = { status: 200, corpo: UMA_CAIXA, reqs: 0, ...inicial };
  await page.route('**/api/painel/caixas', async route => {
    estado.reqs++;
    const { status, corpo, atraso, esperaSegundos } = estado;
    if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
    if (status === 'abort') return route.abort('failed');
    const headers = { 'cache-control': 'no-store' };
    if (status === 429) {
      return route.fulfill({ status, headers: { ...headers, 'retry-after': String(esperaSegundos ?? 840) }, contentType: 'application/json', body: JSON.stringify({ erro: 'muitas_tentativas', esperaSegundos: esperaSegundos ?? 840 }) });
    }
    if (status === 401) return route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify({ erro: 'sem_sessao' }) });
    if (status === 503) return route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify({ erro: 'caixas_indisponiveis' }) });
    return route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(corpo) });
  });
  return estado;
}

/** Tira da fixture `erros` o que o mock de caixas provoca (4xx/5xx e aborts) e o que o mock do painel provoca. @param {string[]} erros */
function descartar(erros) {
  descartarPainel(erros);
  for (let i = erros.length - 1; i >= 0; i--) {
    if (/\/api\/painel\/caixas$/.test(erros[i].split(' ').slice(1).join(' '))) erros.splice(i, 1);
  }
}

/** Abre o painel com a sessão mockada (o Dashboard é a seção inicial) e o mock de caixas. @param {import('@playwright/test').Page} page @param {Partial<EstadoCaixas>} [caixas] @param {any} [painel] */
async function abrir(page, caixas = {}, painel = {}) {
  const estado = await mockarPainel(page, { sessao: 200, ...painel });
  const mockCaixas = await mockarCaixas(page, caixas);
  await page.goto('painel.html');
  await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
  return { estado, caixas: mockCaixas };
}

/** @param {import('@playwright/test').Page} page */
async function irParaEmails(page) {
  await abrirMenuSeMobile(page);
  await page.locator('.nav-item[data-section="emails"]').click();
}

/** @param {import('@playwright/test').Page} page @param {Partial<EstadoCaixas>} [caixas] @param {any} [painel] */
async function abrirEmails(page, caixas = {}, painel = {}) {
  const mocks = await abrir(page, caixas, painel);
  await irParaEmails(page);
  await expect(page.locator('#sec-emails')).toHaveClass(/active/);
  return mocks;
}

/** @param {import('@playwright/test').Page} page @param {'pagehide'|'pageshow'} tipo */
const transicao = (page, tipo) => page.evaluate(t => window.dispatchEvent(new PageTransitionEvent(t, { persisted: true })), tipo);

/** @param {import('@playwright/test').Page} page */
const semRolagem = page => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.describe('CIT-81 painel: aba E-mails (caixas)', { tag: '@CIT-81' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test.describe('CA1 — lista', () => {
    test('CA1 o item de nav E-mails usa o ícone mails e não pede caixas antes do clique', async ({ page, erros }) => {
      const { caixas } = await abrir(page);
      await expect(page.locator('.nav-item[data-section="emails"] use[href="assets/icons.svg#mails"]')).toHaveCount(1);
      expect(caixas.reqs, 'GET /caixas antes do clique').toBe(0);
      descartar(erros);
    });

    test('CA1 abrir E-mails mostra a seção, o título e o h1 sr-only', async ({ page, erros }) => {
      await abrirEmails(page);
      await expect(page.locator('#sec-emails')).toBeVisible();
      await expect(page.locator('#topbarTitle')).toHaveText('E-mails');
      await expect(page.locator('#sec-emails h1.sr-only')).toHaveText('E-mails');
      descartar(erros);
    });

    test('CA1 a caixa mostra endereço, tamanho, estado e data de criação', async ({ page, erros }) => {
      await abrirEmails(page);
      const item = page.locator('ul#emailsLista > li[data-caixa]');
      await expect(item).toHaveCount(1);
      await expect(item).toContainText('contato@exemplo.com.br');
      await expect(item).toContainText('25 GB');
      await expect(item).toContainText('Ativa');
      await expect(item).toContainText('01/12/2026');
      descartar(erros);
    });

    test('CA1 abrir E-mails faz um único GET /api/painel/caixas', async ({ page, erros }) => {
      const { caixas } = await abrirEmails(page);
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      expect(caixas.reqs).toBe(1);
      descartar(erros);
    });

    test('CA1 tamanho fora de 5gb|25gb|50gb mostra a linha com "—" no tamanho', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: { ...UMA_CAIXA, caixas: [UMA_CAIXA.caixas[0], { ...UMA_CAIXA.caixas[0], endereco: 'contato@desconhecido.com.br', tamanho: '2gb' }] } });
      const itens = page.locator('li[data-caixa]');
      await expect(itens).toHaveCount(2);
      await expect(itens.nth(1).locator('[data-campo="endereco"]')).toHaveText('contato@desconhecido.com.br');
      await expect(itens.nth(1).locator('[data-campo="tamanho"]')).toHaveText('—');
      await expect(itens.nth(1).locator('[data-campo="estado"]')).toHaveText('Ativa');
      await expect(page.locator('#emailsLista')).not.toContainText('2gb');
      descartar(erros);
    });

    test('CA1 estado fora de ativa|suspensa mostra "—" no estado, sem a cor de suspensa', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: comCaixa({ estado: 'bloqueada' }) });
      const estado = page.locator('li[data-caixa] [data-campo="estado"]');
      await expect(estado).toHaveText('—');
      await expect(estado).not.toHaveClass(/is-suspensa/);
      await expect(estado).not.toHaveClass(/caixa-estado/);
      await expect(page.locator('li[data-caixa] [data-campo="tamanho"]')).toHaveText('25 GB');
      descartar(erros);
    });

    test('CA1 a lista tem o nome acessível do h1 da seção', async ({ page, erros }) => {
      await abrirEmails(page);
      await expect(page.locator('ul#emailsLista')).toHaveAccessibleName('E-mails');
      descartar(erros);
    });

    test('CA1 endereço vazio descarta a linha', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: { ...UMA_CAIXA, caixas: [UMA_CAIXA.caixas[0], { ...UMA_CAIXA.caixas[0], endereco: '' }] } });
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      await expect(page.locator('li[data-caixa]')).toContainText('contato@exemplo.com.br');
      descartar(erros);
    });

    test('CA1 criadaEm nulo mostra "—" no lugar da data', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: comCaixa({ criadaEm: null }) });
      const item = page.locator('li[data-caixa]');
      await expect(item).toHaveCount(1);
      await expect(item).toContainText('—');
      await expect(item).not.toContainText('Invalid');
      await expect(item).not.toContainText('NaN');
      descartar(erros);
    });

    test('CA1 o rótulo do tamanho 5gb é "5 GB"', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: comCaixa({ tamanho: '5gb' }) });
      await expect(page.locator('li[data-caixa]')).toContainText('5 GB');
      descartar(erros);
    });

    test('CA1 o rótulo do tamanho 50gb é "50 GB"', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: comCaixa({ tamanho: '50gb' }) });
      await expect(page.locator('li[data-caixa]')).toContainText('50 GB');
      descartar(erros);
    });

    test('CA1 endereço com marcação HTML aparece como texto, sem criar elemento', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: comCaixa({ endereco: 'contato@<img src=x>.com.br' }) });
      await expect(page.locator('li[data-caixa]')).toContainText('<img src=x>');
      await expect(page.locator('#emailsLista img')).toHaveCount(0);
      descartar(erros);
    });

    test('CA1-N duas caixas aparecem como dois itens, na ordem recebida', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: DUAS_CAIXAS });
      const itens = page.locator('ul#emailsLista > li[data-caixa]');
      await expect(itens).toHaveCount(2);
      await expect(itens.nth(0)).toContainText('contato@a.com.br');
      await expect(itens.nth(1)).toContainText('contato@b.com.br');
      descartar(erros);
    });

    test('CA1b caixa suspensa mostra o texto "Suspensa" em [data-estado="suspensa"]', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: comCaixa({ estado: 'suspensa' }) });
      await expect(page.locator('[data-caixa] [data-campo="estado"].is-suspensa')).toHaveText('Suspensa');
      descartar(erros);
    });

    test('CA1b o estado suspensa usa a cor --cit-warning-strong', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: comCaixa({ estado: 'suspensa' }) });
      const el = page.locator('[data-caixa] [data-campo="estado"].is-suspensa');
      await expect(el).toBeVisible();
      const [cor, esperada] = await el.evaluate(e => {
        const t = document.createElement('span');
        t.style.color = 'var(--cit-warning-strong)';
        document.body.appendChild(t);
        const ref = getComputedStyle(t).color;
        t.remove();
        return [getComputedStyle(e).color, ref];
      });
      expect(cor).toBe(esperada);
      descartar(erros);
    });
  });

  test.describe('CA2 — lista vazia', () => {
    test('CA2 sem caixas mostra "Nenhuma caixa de e-mail até agora." e nenhum item', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: { fonte: 'local', atualizadoEm: '2026-12-10T12:00:00Z', caixas: [] } });
      await expect(page.locator('#emailsVazio')).toBeVisible();
      await expect(page.locator('#emailsVazio')).toContainText('Nenhuma caixa de e-mail até agora.');
      await expect(page.locator('li[data-caixa]')).toHaveCount(0);
      descartar(erros);
    });

    test('CA2 "Criar caixa" aparece desabilitado e com a nota da próxima versão', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: { fonte: 'local', atualizadoEm: '2026-12-10T12:00:00Z', caixas: [] } });
      await expect(page.locator('#btnCriarCaixa')).toHaveText(/Criar caixa/);
      await expect(page.locator('#btnCriarCaixa')).toBeDisabled();
      await expect(page.locator('#sec-emails')).toContainText('A criação de caixas pelo painel chega na próxima versão.');
      descartar(erros);
    });

    test('CA2 a lista vazia não usa a expressão "em breve"', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: { fonte: 'local', atualizadoEm: '2026-12-10T12:00:00Z', caixas: [] } });
      await expect(page.locator('#emailsVazio')).toBeVisible();
      expect(((await page.locator('#sec-emails').textContent()) ?? '').toLowerCase()).not.toContain('em breve');
      descartar(erros);
    });

    test('CA2 "Criar caixa" desabilitado é descrito pela nota da próxima versão', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: { fonte: 'local', atualizadoEm: '2026-12-10T12:00:00Z', caixas: [] } });
      await expect(page.locator('#btnCriarCaixa')).toBeDisabled();
      await expect(page.locator('#btnCriarCaixa')).toHaveAccessibleDescription('A criação de caixas pelo painel chega na próxima versão.');
      descartar(erros);
    });

    test('CA2 voltar a E-mails depois de passar por outra seção não refaz o GET', async ({ page, erros }) => {
      const { caixas } = await abrirEmails(page, { corpo: { fonte: 'local', atualizadoEm: '2026-12-10T12:00:00Z', caixas: [] } });
      await expect(page.locator('#emailsVazio')).toBeVisible();
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="dashboard"]').click();
      await irParaEmails(page);
      await expect(page.locator('#emailsVazio')).toBeVisible();
      expect(caixas.reqs).toBe(1);
      descartar(erros);
    });
  });

  test.describe('CA3 — carga e erro', () => {
    test('CA3 503 mostra o erro com role=alert, a mensagem e o botão "Tentar novamente"', async ({ page, erros }) => {
      await abrirEmails(page, { status: 503 });
      await expect(page.locator('#emailsErro')).toBeVisible();
      await expect(page.locator('#emailsErro')).toHaveAttribute('role', 'alert');
      await expect(page.locator('#emailsErro')).toHaveClass(/alert-error/);
      await expect(page.locator('#emailsErro')).toContainText(MSG_ERRO);
      await expect(page.locator('#btnTentarCaixas')).toHaveText(/Tentar novamente/);
      await expect(page.locator('#btnTentarCaixas use[href="assets/icons.svg#refresh-cw"]')).toHaveCount(1);
      await expect(page.locator('li[data-caixa]')).toHaveCount(0);
      descartar(erros);
    });

    test('CA3 "Tentar novamente" refaz o GET (2 chamadas), mostra a lista e some com o erro', async ({ page, erros }) => {
      const { caixas } = await abrirEmails(page, { status: 503 });
      await expect(page.locator('#emailsErro')).toBeVisible();
      caixas.status = 200;
      await page.locator('#btnTentarCaixas').click();
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      await expect(page.locator('#emailsErro')).toBeHidden();
      expect(caixas.reqs).toBe(2);
      descartar(erros);
    });

    test('CA3 durante a carga #emailsCarregando (role=status) fica visível e a lista oculta', async ({ page, erros }) => {
      const { caixas } = await abrirEmails(page, { atraso: 1200 });
      await expect(page.locator('#emailsCarregando')).toBeVisible();
      await expect(page.locator('#emailsCarregando')).toHaveAttribute('role', 'status');
      await expect(page.locator('li[data-caixa]')).toHaveCount(0);
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      await expect(page.locator('#emailsCarregando')).toBeHidden();
      expect(caixas.reqs).toBe(1);
      descartar(erros);
    });

    test('CA3 durante a nova tentativa só "Carregando" aparece, o botão fica desabilitado e o duplo clique gera 1 GET', async ({ page, erros }) => {
      const { caixas } = await abrirEmails(page, { status: 503 });
      await expect(page.locator('#emailsErro')).toBeVisible();
      caixas.status = 200;
      caixas.atraso = 1200;
      const antes = caixas.reqs;
      // Dois cliques no mesmo tick; o botão é reabilitado entre eles para o 2º chegar ao handler e bater na trava
      // consultandoCaixas (sem isso, o disabled sozinho barraria o clique e a trava não seria exercida).
      await page.evaluate(() => {
        const btn = /** @type {HTMLButtonElement} */ (document.getElementById('btnTentarCaixas'));
        btn.click();
        btn.disabled = false;
        btn.click();
      });
      await expect(page.locator('#emailsCarregando')).toBeVisible();
      await expect(page.locator('#emailsErro')).toBeHidden();
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      expect(caixas.reqs - antes, 'GETs do duplo clique').toBe(1);
      descartar(erros);
    });

    test('CA3 falha de rede (route.abort) mostra o mesmo erro, sem exceção no console', async ({ page, erros }) => {
      await abrirEmails(page, { status: 'abort' });
      await expect(page.locator('#emailsErro')).toBeVisible();
      await expect(page.locator('#emailsErro')).toContainText(MSG_ERRO);
      await expect(page.locator('#btnTentarCaixas')).toBeEnabled();
      descartar(erros);
    });

    test('CA3 200 com "caixas" que não é array mostra o mesmo erro, sem exceção no console', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: { fonte: 'local', atualizadoEm: '2026-12-10T12:00:00Z', caixas: 'nao-e-array' } });
      await expect(page.locator('#emailsErro')).toBeVisible();
      await expect(page.locator('#emailsErro')).toContainText(MSG_ERRO);
      await expect(page.locator('li[data-caixa]')).toHaveCount(0);
      descartar(erros);
    });

    test('CA3 200 com corpo que não é objeto mostra o mesmo erro, sem exceção no console', async ({ page, erros }) => {
      await abrirEmails(page, { corpo: null });
      await expect(page.locator('#emailsErro')).toBeVisible();
      await expect(page.locator('#emailsErro')).toContainText(MSG_ERRO);
      descartar(erros);
    });

    test('CA3 429 de 840 s mostra "Muitas tentativas. Tente de novo em 14 minutos."', async ({ page, erros }) => {
      await abrirEmails(page, { status: 429, esperaSegundos: 840 });
      await expect(page.locator('#emailsErro')).toBeVisible();
      await expect(page.locator('#emailsErro')).toContainText('Muitas tentativas. Tente de novo em 14 minutos.');
      descartar(erros);
    });

    test('CA3 401 volta ao login', async ({ page, erros }) => {
      await abrir(page, { status: 401 });
      await irParaEmails(page);
      await expect(page).toHaveURL(/\/login\.html$/);
      descartar(erros);
    });
  });

  test.describe('CA4 — responsivo', () => {
    for (const largura of [320, 375]) {
      test(`CA4 a ${largura} px o endereço longo não gera rolagem horizontal`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 800 });
        await abrirEmails(page, { corpo: comCaixa({ endereco: ENDERECO_LONGO }) });
        await expect(page.locator('li[data-caixa]')).toContainText(ENDERECO_LONGO);
        expect(await semRolagem(page), `E-mails ${largura}px: scrollWidth <= innerWidth`).toBe(true);
        descartar(erros);
      });

      test(`CA4 a ${largura} px a caixa vira cartão com largura >= 90% da seção`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 800 });
        await abrirEmails(page, { corpo: comCaixa({ endereco: ENDERECO_LONGO }) });
        const item = page.locator('li[data-caixa]').first();
        await expect(item).toBeVisible();
        const caixa = await item.boundingBox();
        const secao = await page.locator('#sec-emails').boundingBox();
        expect(caixa?.width ?? 0, 'largura do cartão').toBeGreaterThanOrEqual((secao?.width ?? Infinity) * 0.9);
        descartar(erros);
      });

      test(`CA4 a ${largura} px endereço e tamanho ficam empilhados (y diferentes)`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 800 });
        await abrirEmails(page, { corpo: comCaixa({ endereco: ENDERECO_LONGO }) });
        const item = page.locator('li[data-caixa]').first();
        await expect(item).toBeVisible();
        const endereco = await item.locator('[data-campo="endereco"]').boundingBox();
        const tamanho = await item.locator('[data-campo="tamanho"]').boundingBox();
        expect(endereco, 'caixa do endereço').not.toBeNull();
        expect(tamanho, 'caixa do tamanho').not.toBeNull();
        expect(tamanho?.y).not.toBe(endereco?.y);
        descartar(erros);
      });
    }

    test('CA4 a 1280 px endereço e tamanho ficam na mesma linha (mesmo y)', async ({ page, erros }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await abrirEmails(page);
      const item = page.locator('li[data-caixa]').first();
      await expect(item).toBeVisible();
      const endereco = await item.locator('[data-campo="endereco"]').boundingBox();
      const tamanho = await item.locator('[data-campo="tamanho"]').boundingBox();
      expect(endereco, 'caixa do endereço').not.toBeNull();
      expect(tamanho, 'caixa do tamanho').not.toBeNull();
      expect(tamanho?.y).toBe(endereco?.y);
      expect(await semRolagem(page)).toBe(true);
      descartar(erros);
    });
  });

  test.describe('CA6 — sair e voltar', () => {
    test('CA6 depois de sair e entrar de novo não há caixa nem endereço no DOM até um novo GET 200', async ({ page, erros }) => {
      const { estado, caixas } = await abrirEmails(page);
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      expect(caixas.reqs).toBe(1);

      await abrirMenuSeMobile(page);
      await page.locator('#btnSair').click();
      await expect(page).toHaveURL(/\/login\.html$/);
      expect(estado.sessao, 'o logout do mock encerra a sessão').toBe(401);

      estado.sessao = 200; // entrar de novo
      caixas.atraso = 1500; // o novo GET demora: o DOM não pode mostrar a lista antiga nesse intervalo
      await page.goto('painel.html');
      await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
      await expect(page.locator('li[data-caixa]')).toHaveCount(0);
      expect(await page.locator('body').textContent()).not.toContain('contato@exemplo.com.br');
      expect(caixas.reqs, 'nenhum GET novo antes de abrir E-mails').toBe(1);

      await irParaEmails(page);
      await expect(page.locator('li[data-caixa]')).toHaveCount(0);
      expect(await page.locator('body').textContent()).not.toContain('contato@exemplo.com.br');
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      expect(caixas.reqs, 'novo GET depois de entrar').toBe(2);
      descartar(erros);
    });

    test('CA6 pagehide apaga as caixas da página guardada no bfcache e a volta (pageshow) faz um novo GET', async ({ page, erros }) => {
      const { caixas } = await abrirEmails(page);
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      expect(caixas.reqs).toBe(1);

      caixas.atraso = 1500; // o novo GET demora: o DOM não pode mostrar a lista antiga nesse intervalo
      await transicao(page, 'pagehide');
      await expect(page.locator('li[data-caixa]')).toHaveCount(0);
      expect(await page.locator('body').textContent()).not.toContain('contato@exemplo.com.br');
      expect(caixas.reqs, 'nenhum GET antes da volta').toBe(1);

      await transicao(page, 'pageshow');
      await expect.poll(() => caixas.reqs, { message: 'novo GET na volta' }).toBe(2);
      await expect(page.locator('li[data-caixa]')).toHaveCount(0);
      expect(await page.locator('body').textContent()).not.toContain('contato@exemplo.com.br');
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      expect(caixas.reqs).toBe(2);
      descartar(erros);
    });
  });
});

// CIT-82: troca da senha de uma caixa. A rota real (posse, limite, Skymail e auditoria) é provada em
// api/test/painel-senha-caixa.test.js; aqui, o diálogo e os textos, com POST /api/painel/caixas/senha mockado.
test.describe('CIT-82 painel: trocar a senha de uma caixa', { tag: '@CIT-82' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  const ENDERECO = 'contato@exemplo.com.br';
  const SENHA = 'Senha-nova-ficticia-1';
  const SENHA_PAINEL = 'Senha-do-painel-ficticia';
  const FALHA = 'Não foi possível trocar a senha agora. Tente de novo em alguns minutos.';
  const INCERTA = 'A troca pode ter sido aplicada; teste a nova senha antes de tentar de novo.';

  /** @param {import('@playwright/test').Page} page @param {any} [painel] @param {Partial<EstadoCaixas>} [caixas] */
  async function abrirDialogo(page, painel = {}, caixas = {}) {
    const { estado } = await abrirEmails(page, caixas, painel);
    await page.locator('.caixa-trocar-senha').first().click();
    await expect(page.locator('#senha-caixa-dialogo')).toBeVisible();
    return estado;
  }

  /** @param {import('@playwright/test').Page} page @param {string} senha @param {string} [confirmacao] */
  async function enviar(page, senha, confirmacao = senha) {
    await page.locator('#senha-caixa-nova').fill(senha);
    await page.locator('#senha-caixa-confirmacao').fill(confirmacao);
    await page.locator('#senha-caixa-atual').fill(SENHA_PAINEL);
    await page.locator('#senha-caixa-confirmar').click();
  }

  /** @param {any} estado */
  const envios = estado => estado.reqs.filter((/** @type {any} */ r) => r.rota === 'senhaCaixa');

  test('CA1 cada caixa tem o botão; a troca envia endereço e senha, fecha, limpa os campos e avisa', async ({ page, erros }) => {
    const { estado } = await abrirEmails(page, { corpo: DUAS_CAIXAS });
    await expect(page.locator('#emailsLista li.caixa-item button.caixa-trocar-senha')).toHaveText(['Trocar senha', 'Trocar senha']);
    await page.locator('.caixa-trocar-senha').nth(1).click();
    const dialogo = page.locator('#senha-caixa-fundo > #senha-caixa-dialogo[role="dialog"][aria-modal="true"]');
    await expect(dialogo).toBeVisible();
    await expect(page.locator('#senha-caixa-endereco')).toHaveText('contato@b.com.br');
    await expect(page.locator('input#senha-caixa-nova[type="password"][autocomplete="new-password"]')).toHaveCount(1);
    await expect(page.locator('input#senha-caixa-confirmacao')).toHaveAttribute('type', 'password');

    await enviar(page, SENHA);
    await expect(dialogo).toBeHidden();
    await expect(page.locator('#emailsAviso')).toHaveText('Senha de contato@b.com.br trocada.');
    await expect(page.locator('#senha-caixa-nova')).toHaveValue('');
    await expect(page.locator('#senha-caixa-confirmacao')).toHaveValue('');
    await expect(page.locator('#senha-caixa-atual')).toHaveValue('');
    await expect(page.locator('.caixa-trocar-senha').nth(1)).toBeFocused();
    expect(envios(estado)).toHaveLength(1);
    expect(envios(estado)[0].corpo).toEqual({ endereco: 'contato@b.com.br', senha: SENHA, senhaAtual: SENHA_PAINEL });
    descartar(erros);
  });

  test('CA2 tamanho, endereço e confirmação são conferidos antes do envio', async ({ page, erros }) => {
    const estado = await abrirDialogo(page);
    const erro = page.locator('#senha-caixa-erro');
    for (const [senha, confirmacao, texto] of [
      ['a'.repeat(11), undefined, 'A senha precisa ter de 12 a 128 caracteres.'],
      ['a'.repeat(129), undefined, 'A senha precisa ter de 12 a 128 caracteres.'],
      ['😀'.repeat(11), undefined, 'A senha precisa ter de 12 a 128 caracteres.'],
      [ENDERECO.toUpperCase(), undefined, 'A senha não pode ser o próprio endereço.'],
      [SENHA, `${SENHA}x`, 'As senhas não conferem.'],
    ]) {
      await enviar(page, /** @type {string} */ (senha), confirmacao);
      await expect(erro).toBeVisible();
      await expect(erro).toHaveText(/** @type {string} */ (texto));
    }
    await page.locator('#senha-caixa-confirmacao').fill(SENHA);
    await page.locator('#senha-caixa-atual').fill('');
    await page.locator('#senha-caixa-confirmar').click();
    await expect(erro).toHaveText('Informe a sua senha do painel.');
    await expect(page.locator('#senha-caixa-atual')).toBeFocused();
    expect(envios(estado)).toHaveLength(0);
    descartar(erros);
  });

  for (const { nome, status, corpo, texto } of [
    { nome: 'senha_recusada', status: 400, corpo: { erro: 'senha_recusada' }, texto: 'O serviço de e-mail recusou esta senha. Escolha outra.' },
    { nome: 'caixa_nao_provisionada', status: 409, corpo: { erro: 'caixa_nao_provisionada' }, texto: 'Esta caixa ainda não está pronta. Tente mais tarde.' },
    { nome: 'skymail_indisponivel', status: 502, corpo: { erro: 'skymail_indisponivel' }, texto: FALHA },
    { nome: 'skymail_indisponivel incerto', status: 502, corpo: { erro: 'skymail_indisponivel', incerto: true }, texto: `${FALHA} ${INCERTA}` },
    { nome: 'skymail_ocupada', status: 503, corpo: { erro: 'skymail_ocupada' }, texto: FALHA },
    { nome: 'troca_senha_indisponivel', status: 503, corpo: { erro: 'troca_senha_indisponivel' }, texto: FALHA },
    { nome: 'caixa_nao_ativa', status: 409, corpo: { erro: 'caixa_nao_ativa' }, texto: 'Esta caixa não está ativa, e a senha dela não pode ser trocada agora.' },
    { nome: 'troca_em_andamento', status: 409, corpo: { erro: 'troca_em_andamento' }, texto: 'Outra troca de senha está em andamento. Aguarde alguns segundos e tente de novo.' },
    { nome: '500', status: 500, corpo: { erro: 'interno' }, texto: `${FALHA} ${INCERTA}` },
    { nome: '504 do proxy', status: 504, corpo: undefined, texto: `${FALHA} ${INCERTA}` },
    { nome: '502 sem o JSON da API', status: 502, corpo: undefined, texto: `${FALHA} ${INCERTA}` },
    { nome: 'sem resposta', status: 'abort', corpo: undefined, texto: `${FALHA} ${INCERTA}` },
  ]) {
    test(`CA4 ${nome}: texto no diálogo, que continua aberto`, async ({ page, erros }) => {
      await abrirDialogo(page, { senhaCaixa: status, corpoSenhaCaixa: corpo });
      await enviar(page, SENHA);
      await expect(page.locator('#senha-caixa-erro')).toHaveText(texto);
      await expect(page.locator('#senha-caixa-dialogo')).toBeVisible();
      await expect(page.locator('#senha-caixa-confirmar')).toBeEnabled();
      await expect(page.locator('#emailsAviso')).toBeHidden();
      descartar(erros);
    });
  }

  test('reautenticação recusada: aponta a senha do painel, limpa só esse campo e não volta ao login', async ({ page, erros }) => {
    await abrirDialogo(page, { senhaCaixa: 403, corpoSenhaCaixa: { erro: 'reautenticacao' } });
    await expect(page.locator('#senha-caixa-dialogo').getByLabel('Sua senha do painel')).toHaveAttribute('autocomplete', 'current-password');
    await enviar(page, SENHA);
    await expect(page.locator('#senha-caixa-erro')).toHaveText('A senha do painel não confere. Use a senha com que você entra aqui, não a da caixa.');
    await expect(page.locator('#senha-caixa-atual')).toBeFocused();
    await expect(page.locator('#senha-caixa-atual')).toHaveValue('');
    await expect(page.locator('#senha-caixa-nova')).toHaveValue(SENHA);
    descartar(erros);
  });

  test('404: texto próprio, lista recarregada e foco no título ao fechar', async ({ page, erros }) => {
    const { caixas } = await abrirEmails(page, {}, { senhaCaixa: 404, corpoSenhaCaixa: { erro: 'caixa_nao_encontrada' } });
    await page.locator('.caixa-trocar-senha').click();
    caixas.corpo = DUAS_CAIXAS;
    await enviar(page, SENHA);
    await expect(page.locator('#senha-caixa-erro')).toHaveText('Esta caixa não está mais na sua conta. A lista foi atualizada.');
    await expect(page.locator('li[data-caixa]')).toHaveCount(2);
    expect(caixas.reqs).toBe(2);
    await page.locator('#senha-caixa-cancelar').click();
    await expect(page.locator('#emailsTitulo')).toBeFocused();
    descartar(erros);
  });

  test('caixa suspensa não tem o botão; sem o campo estado, tem', async ({ page, erros }) => {
    const [a, b] = DUAS_CAIXAS.caixas;
    await abrirEmails(page, { corpo: { ...DUAS_CAIXAS, caixas: [{ ...a, estado: 'suspensa' }, { ...b, estado: undefined }] } });
    await expect(page.locator('li[data-caixa]')).toHaveCount(2);
    await expect(page.locator('li[data-caixa]').nth(0).locator('.caixa-trocar-senha')).toHaveCount(0);
    await expect(page.locator('li[data-caixa]').nth(1).locator('.caixa-trocar-senha')).toHaveCount(1);
    descartar(erros);
  });

  test('durante o envio, Esc, Cancelar, clique fora e novo envio não têm efeito', async ({ page, erros }) => {
    const estado = await abrirDialogo(page, { atrasoSenhaCaixa: 2000 });
    await enviar(page, SENHA);
    await expect(page.locator('#senha-caixa-confirmar')).toBeDisabled();
    await expect(page.locator('#senha-caixa-cancelar')).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.locator('#senha-caixa-fundo').click({ position: { x: 2, y: 2 } });
    await page.locator('#senha-caixa-nova').press('Enter');
    await page.locator('#senha-caixa-form').evaluate(f => f.dispatchEvent(new Event('submit', { cancelable: true })));
    await expect(page.locator('#senha-caixa-dialogo')).toBeVisible();
    await expect(page.locator('#emailsAviso')).toBeVisible();
    expect(envios(estado)).toHaveLength(1);
    descartar(erros);
  });

  test('sem resposta em 20 s o navegador desiste com o texto de resultado incerto, e não antes', async ({ page, erros }) => {
    await page.clock.install({ time: new Date('2026-12-15T12:00:00Z') });
    const estado = await abrirDialogo(page, { atrasoSenhaCaixa: 60000 });
    await page.clock.pauseAt(new Date('2026-12-15T12:30:00Z'));
    await enviar(page, SENHA);
    await expect.poll(() => envios(estado).length).toBe(1);
    await page.clock.runFor(19900);
    await expect(page.locator('#senha-caixa-confirmar')).toBeDisabled();
    await page.clock.runFor(100);
    await expect(page.locator('#senha-caixa-erro')).toHaveText(`${FALHA} ${INCERTA}`);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    descartar(erros);
  });

  for (const largura of [320, 375]) {
    test(`CA6 a ${largura} px o diálogo cabe sem rolagem horizontal e os botões aparecem sem rolar`, async ({ page, erros }) => {
      await page.setViewportSize({ width: largura, height: 667 });
      await abrirDialogo(page, {}, { corpo: comCaixa({ endereco: ENDERECO_LONGO }) });
      expect(await semRolagem(page)).toBe(true);
      expect(await page.locator('#senha-caixa-dialogo').evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true);
      for (const id of ['#senha-caixa-cancelar', '#senha-caixa-confirmar']) {
        await expect(page.locator(id)).toBeInViewport({ ratio: 1 });
      }
      descartar(erros);
    });
  }

  test('CA6 foco vai para a nova senha, Tab não sai do diálogo e Esc fecha e devolve o foco', async ({ page, erros }) => {
    const estado = await abrirDialogo(page);
    const nova = page.locator('#senha-caixa-nova');
    await expect(nova).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#senha-caixa-confirmar')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(nova).toBeFocused();
    await nova.fill(SENHA);
    await page.keyboard.press('Escape');
    await expect(page.locator('#senha-caixa-fundo')).toBeHidden();
    await expect(nova).toHaveValue('');
    await expect(page.locator('.caixa-trocar-senha')).toBeFocused();
    expect(envios(estado)).toHaveLength(0);
    descartar(erros);
  });

  test('CA1 pagehide fecha o diálogo e apaga as senhas', async ({ page, erros }) => {
    await abrirDialogo(page);
    await page.locator('#senha-caixa-nova').fill(SENHA);
    await page.locator('#senha-caixa-confirmacao').fill(SENHA);
    await transicao(page, 'pagehide');
    await expect(page.locator('#senha-caixa-fundo')).toBeHidden();
    await expect(page.locator('#senha-caixa-nova')).toHaveValue('');
    await expect(page.locator('#senha-caixa-confirmacao')).toHaveValue('');
    expect(await page.evaluate(() => document.querySelectorAll('body > [inert]').length)).toBe(0);
    descartar(erros);
  });
});
