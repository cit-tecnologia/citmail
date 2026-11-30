// @ts-check
import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures.js';
import {
  BASE_API, CONTRA_SITE_PUBLICADO, FATURAS_PADRAO,
  mockarPainel, chamadas, descartarPainel, abrirMenuSeMobile,
} from './painel-mock.js';

// CIT-86: seção Financeiro do painel (lista de faturas, estados, links do Asaas). Modo API (localhost:4200) com
// GET /api/painel/faturas mockado por tests/painel-mock.js; a rota real, o isolamento entre clientes e o mapa de
// status são provados em api/test/painel-faturas.test.js. Só dados fictícios. Ver .omc/plans/CIT-86.md.

const RAIZ = new URL('../', import.meta.url);
const ler = (/** @type {string} */ nome) => readFileSync(new URL(nome, RAIZ), 'utf8');

const PAGAR_1 = 'https://www.asaas.com/i/stub1';
const BOLETO_1 = 'https://www.asaas.com/b/pdf/stub1';
const COMPROVANTE_1 = 'https://www.asaas.com/comprovantes/stub1';

/** Uma fatura de cada estado (os dois pagáveis e a paga com link). */
const UMA_DE_CADA = {
  faturas: [
    { emissao: '2026-11-10', descricao: 'Domínios, anual', valor_centavos: 7900, vencimento: '2027-01-15', estado: 'pendente', pagar_url: 'https://www.asaas.com/i/stub2', boleto_url: 'https://www.asaas.com/b/pdf/stub2' },
    { emissao: '2026-11-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 12990, vencimento: '2026-12-10', estado: 'vencida', pagar_url: PAGAR_1, boleto_url: BOLETO_1 },
    { emissao: '2026-10-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 12990, vencimento: '2026-11-10', estado: 'paga', pago_em: '2026-11-08', comprovante_url: COMPROVANTE_1 },
    { emissao: '2026-09-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 12990, vencimento: '2026-10-10', estado: 'estornada' },
    { emissao: '2026-08-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 12990, vencimento: '2026-09-10', estado: 'em_processamento' },
  ],
  ha_mais_antigas: false,
};

/** Abre o painel com a sessão mockada (o Dashboard é a seção inicial). @param {import('@playwright/test').Page} page @param {any} [inicial] */
async function abrir(page, inicial = {}) {
  const estado = await mockarPainel(page, { sessao: 200, ...inicial });
  await page.goto('painel.html');
  await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
  return estado;
}

/** @param {import('@playwright/test').Page} page @param {string} [secao] */
async function irPara(page, secao = 'financeiro') {
  await abrirMenuSeMobile(page);
  await page.locator(`.nav-item[data-section="${secao}"]`).click();
}

/** Abre o painel e a seção Financeiro. @param {import('@playwright/test').Page} page @param {any} [inicial] */
async function abrirFinanceiro(page, inicial = {}) {
  const estado = await abrir(page, inicial);
  await irPara(page);
  await expect(page.locator('#sec-financeiro')).toHaveClass(/active/);
  return estado;
}

/** @param {import('@playwright/test').Page} page */
const semRolagem = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test.describe('CIT-86 painel: Financeiro (faturas)', { tag: '@CIT-86' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test.describe('CA1 — lista', () => {
    test('CA1 abrir o Financeiro mostra o título e as três faturas do padrão, na ordem recebida', async ({ page, erros }) => {
      await abrirFinanceiro(page);
      await expect(page.locator('#topbarTitle')).toHaveText('Financeiro');
      await expect(page.locator('#faturasLista li.fatura-item')).toHaveCount(3);
      await expect(page.locator('#faturasLista [data-campo="descricao"]')).toHaveText(['Domínios, anual', 'Contas de e-mail, mensal', 'Contas de e-mail, mensal']);
      descartarPainel(erros);
    });

    test('CA1 a fatura vencida mostra data, descrição, valor, vencimento e estado', async ({ page, erros }) => {
      await abrirFinanceiro(page);
      const item = page.locator('li.fatura-item').nth(1);
      await expect(item.locator('[data-campo="data"]')).toHaveText('10/11/2026');
      await expect(item.locator('[data-campo="descricao"]')).toHaveText('Contas de e-mail, mensal');
      await expect(item.locator('[data-campo="valor"]')).toHaveText('R$ 129,90');
      await expect(item.locator('[data-campo="vencimento"]')).toHaveText('10/12/2026');
      await expect(item.locator('[data-campo="estado"]')).toHaveText('Vencida');
      await expect(item.locator('[data-campo="estado"]')).toHaveClass(/is-vencida/);
      descartarPainel(erros);
    });

    test('CA1 a fatura paga mostra "Paga" e "Paga em 08/11/2026"', async ({ page, erros }) => {
      await abrirFinanceiro(page);
      const item = page.locator('li.fatura-item').nth(2);
      await expect(item.locator('[data-campo="estado"]')).toHaveText('Paga');
      await expect(item.locator('[data-campo="estado"]')).toHaveClass(/is-paga/);
      await expect(item.locator('[data-campo="pago-em"]')).toHaveText('Paga em 08/11/2026');
      descartarPainel(erros);
    });

    test('CA1 só a paga tem "Paga em"', async ({ page, erros }) => {
      await abrirFinanceiro(page, { corpoFaturas: UMA_DE_CADA });
      await expect(page.locator('[data-campo="pago-em"]')).toHaveCount(1);
      await expect(page.locator('li.fatura-item').nth(2).locator('[data-campo="pago-em"]')).toHaveCount(1);
      descartarPainel(erros);
    });

    test('CA1 os cinco estados mostram os textos Pendente, Vencida, Paga, Estornada e Em processamento', async ({ page, erros }) => {
      await abrirFinanceiro(page, { corpoFaturas: UMA_DE_CADA });
      await expect(page.locator('#faturasLista [data-campo="estado"]')).toHaveText(['Pendente', 'Vencida', 'Paga', 'Estornada', 'Em processamento']);
      await expect(page.locator('li.fatura-item').nth(3).locator('[data-campo="estado"]')).toHaveClass(/is-estornada/);
      await expect(page.locator('li.fatura-item').nth(4).locator('[data-campo="estado"]')).toHaveClass(/is-em_processamento/);
      descartarPainel(erros);
    });

    test('CA1 item fora do formato é ignorado e os válidos aparecem', async ({ page, erros }) => {
      const corpo = { faturas: [
        { emissao: 'ontem', descricao: 'Quebrada', valor_centavos: 100, vencimento: '2026-12-10', estado: 'pendente' },
        { emissao: '2026-11-10', descricao: 'Estado novo', valor_centavos: 100, vencimento: '2026-12-10', estado: 'inventado' },
        { emissao: '2026-11-10', descricao: 'Valor em texto', valor_centavos: '100', vencimento: '2026-12-10', estado: 'pendente' },
        FATURAS_PADRAO.faturas[0],
      ], ha_mais_antigas: false };
      await abrirFinanceiro(page, { corpoFaturas: corpo });
      await expect(page.locator('li.fatura-item')).toHaveCount(1);
      await expect(page.locator('[data-campo="descricao"]')).toHaveText('Domínios, anual');
      descartarPainel(erros);
    });

    test('CA1 a descrição vinda da API entra como texto, não como HTML', async ({ page, erros }) => {
      const corpo = { faturas: [{ ...FATURAS_PADRAO.faturas[0], descricao: '<img src=x onerror=alert(1)>' }], ha_mais_antigas: false };
      await abrirFinanceiro(page, { corpoFaturas: corpo });
      await expect(page.locator('[data-campo="descricao"]')).toHaveText('<img src=x onerror=alert(1)>');
      await expect(page.locator('#faturasLista img')).toHaveCount(0);
      descartarPainel(erros);
    });
  });

  test.describe('CA1 — estados da tela', () => {
    test('CA1 sem faturas mostra "Nenhuma fatura até agora." e esconde a lista', async ({ page, erros }) => {
      await abrirFinanceiro(page, { corpoFaturas: { faturas: [], ha_mais_antigas: false } });
      await expect(page.locator('#faturasVazia')).toBeVisible();
      await expect(page.locator('#faturasVazia')).toHaveText('Nenhuma fatura até agora.');
      await expect(page.locator('#faturasLista')).toBeHidden();
      await expect(page.locator('#faturasMaisAntigas')).toBeHidden();
      await expect(page.locator('#faturasIndisponivel')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 ha_mais_antigas mostra a nota do suporte junto da lista', async ({ page, erros }) => {
      await abrirFinanceiro(page, { corpoFaturas: { ...FATURAS_PADRAO, ha_mais_antigas: true } });
      await expect(page.locator('#faturasMaisAntigas')).toBeVisible();
      await expect(page.locator('#faturasMaisAntigas')).toHaveText('Há faturas mais antigas; fale com o suporte.');
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      descartarPainel(erros);
    });

    test('CA1 sem ha_mais_antigas a nota fica oculta', async ({ page, erros }) => {
      await abrirFinanceiro(page);
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      await expect(page.locator('#faturasMaisAntigas')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 excesso mostra o aviso com o mailto do comercial e nenhuma lista', async ({ page, erros }) => {
      await abrirFinanceiro(page, { corpoFaturas: { faturas: [], ha_mais_antigas: false, excesso: true } });
      await expect(page.locator('#faturasExcesso')).toBeVisible();
      await expect(page.locator('#faturasExcesso a')).toHaveAttribute('href', 'mailto:comercial@citmail.com.br');
      await expect(page.locator('#faturasVazia')).toBeHidden();
      await expect(page.locator('#faturasLista')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 503 mostra "Não foi possível consultar as faturas agora." e "Tentar novamente"', async ({ page, erros }) => {
      await abrirFinanceiro(page, { faturas: 503 });
      await expect(page.locator('#faturasIndisponivel')).toBeVisible();
      await expect(page.locator('#faturasErroMsg')).toHaveText('Não foi possível consultar as faturas agora.');
      await expect(page.locator('#faturasTentar')).toBeEnabled();
      await expect(page.locator('#faturasLista')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 falha de rede mostra a mesma indisponibilidade', async ({ page, erros }) => {
      await abrirFinanceiro(page, { faturas: 'abort' });
      await expect(page.locator('#faturasIndisponivel')).toBeVisible();
      await expect(page.locator('#faturasErroMsg')).toHaveText('Não foi possível consultar as faturas agora.');
      descartarPainel(erros);
    });

    test('CA1 429 de 840 s mostra "Muitas tentativas. Tente de novo em 14 minutos."', async ({ page, erros }) => {
      await abrirFinanceiro(page, { faturas: 429, esperaSegundos: 840 });
      await expect(page.locator('#faturasIndisponivel')).toBeVisible();
      await expect(page.locator('#faturasErroMsg')).toHaveText('Muitas tentativas. Tente de novo em 14 minutos.');
      descartarPainel(erros);
    });

    test('CA1 401 volta ao login', async ({ page, erros }) => {
      await abrir(page, { faturas: 401 });
      await irPara(page);
      await expect(page).toHaveURL(/\/login\.html$/);
      descartarPainel(erros);
    });

    test('CA1 "Tentar novamente" com 200 mostra a lista e some com o erro', async ({ page, erros }) => {
      const estado = await abrirFinanceiro(page, { faturas: 503 });
      await expect(page.locator('#faturasIndisponivel')).toBeVisible();
      estado.faturas = 200;
      await page.locator('#faturasTentar').click();
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      await expect(page.locator('#faturasIndisponivel')).toBeHidden();
      expect(chamadas(estado, 'faturas')).toBe(2);
      descartarPainel(erros);
    });

    test('CA1 durante a consulta "Tentar novamente" fica desabilitado até a resposta', async ({ page, erros }) => {
      const estado = await abrirFinanceiro(page, { faturas: 503 });
      await expect(page.locator('#faturasIndisponivel')).toBeVisible();
      estado.faturas = 200;
      estado.atrasoFaturas = 1500;
      await page.locator('#faturasTentar').click();
      await expect(page.locator('#faturasTentar')).toBeDisabled();
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      await expect(page.locator('#faturasTentar')).toBeEnabled();
      descartarPainel(erros);
    });

    test('CA1 na primeira consulta "Carregando faturas…" aparece até a resposta', async ({ page, erros }) => {
      await abrir(page, { atrasoFaturas: 1500 });
      await irPara(page);
      await expect(page.locator('#faturasCarregando')).toBeVisible();
      await expect(page.locator('#faturasCarregando')).toHaveText('Carregando faturas…');
      await expect(page.locator('#faturasTentar')).toBeDisabled();
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      await expect(page.locator('#faturasCarregando')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 /faturas em 503 não esconde os cartões do dashboard', async ({ page, erros }) => {
      await abrir(page, { faturas: 503 });
      await expect(page.locator('#resumo')).toBeVisible();
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      await irPara(page);
      await expect(page.locator('#faturasIndisponivel')).toBeVisible();
      await irPara(page, 'dashboard');
      await expect(page.locator('#resumo')).toBeVisible();
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      await expect(page.locator('#resumoErro')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 /resumo em 503 não esconde a lista de faturas', async ({ page, erros }) => {
      await abrir(page, { resumo: 503 });
      await expect(page.locator('#resumoErro')).toBeVisible();
      await irPara(page);
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      await expect(page.locator('#faturasIndisponivel')).toBeHidden();
      descartarPainel(erros);
    });
  });

  test.describe('CA1 — carga, geração e bfcache', () => {
    test('CA1 abrir o painel não chama /faturas', async ({ page, erros }) => {
      const estado = await abrir(page);
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      await page.waitForTimeout(300);
      expect(chamadas(estado, 'faturas')).toBe(0);
      descartarPainel(erros);
    });

    test('CA1 abrir o Financeiro chama /faturas uma vez', async ({ page, erros }) => {
      const estado = await abrirFinanceiro(page);
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      expect(chamadas(estado, 'faturas')).toBe(1);
      descartarPainel(erros);
    });

    test('CA1 ir ao Dashboard e voltar ao Financeiro não chama /faturas de novo', async ({ page, erros }) => {
      const estado = await abrirFinanceiro(page);
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      await irPara(page, 'dashboard');
      await expect(page.locator('#sec-dashboard')).toHaveClass(/active/);
      await irPara(page);
      await expect(page.locator('#sec-financeiro')).toHaveClass(/active/);
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      expect(chamadas(estado, 'faturas')).toBe(1);
      descartarPainel(erros);
    });

    test('CA1 resposta antiga (geração anterior) não sobrescreve a nova', async ({ page, erros }) => {
      const antiga = { faturas: [{ ...FATURAS_PADRAO.faturas[0], descricao: 'Resposta antiga' }], ha_mais_antigas: false };
      const nova = { faturas: [{ ...FATURAS_PADRAO.faturas[0], descricao: 'Resposta nova' }], ha_mais_antigas: false };
      const estado = await abrir(page, { corpoFaturas: antiga, atrasoFaturas: 1500 });
      await irPara(page);
      await expect.poll(() => chamadas(estado, 'faturas')).toBe(1);
      // pagehide sobe a geração e apaga a lista; a consulta antiga ainda está em voo
      estado.corpoFaturas = nova;
      estado.atrasoFaturas = 0;
      await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      await expect(page.locator('[data-campo="descricao"]')).toHaveText(['Resposta nova']);
      await page.waitForTimeout(1800);
      await expect(page.locator('[data-campo="descricao"]')).toHaveText(['Resposta nova']);
      await expect(page.locator('li.fatura-item')).toHaveCount(1);
      descartarPainel(erros);
    });

    test('CA1 pagehide durante a consulta: no pageshow persistido com Financeiro ativo há nova consulta e "Tentar novamente" habilitado', async ({ page, erros }) => {
      const estado = await abrir(page, { atrasoFaturas: 1200 });
      await irPara(page);
      await expect(page.locator('#faturasTentar')).toBeDisabled();
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
      await expect(page.locator('#faturasTentar')).toBeEnabled();
      await expect(page.locator('#faturasLista')).toBeHidden();
      estado.atrasoFaturas = 0;
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      await expect(page.locator('#faturasTentar')).toBeEnabled();
      expect(chamadas(estado, 'faturas')).toBe(2);
      descartarPainel(erros);
    });

    test('CA1 pagehide apaga a lista de faturas do DOM (o bfcache não guarda dados do cliente)', async ({ page, erros }) => {
      await abrirFinanceiro(page);
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
      await expect(page.locator('li.fatura-item')).toHaveCount(0);
      await expect(page.locator('a.fatura-acao')).toHaveCount(0);
      descartarPainel(erros);
    });

    test('CA1 pageshow persistido com o Dashboard ativo não consulta /faturas', async ({ page, erros }) => {
      const estado = await abrir(page);
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      await expect.poll(() => chamadas(estado, 'sessao')).toBe(2);
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      await page.waitForTimeout(300);
      expect(chamadas(estado, 'faturas')).toBe(0);
      descartarPainel(erros);
    });
  });

  test.describe('CA2 — Pagar', () => {
    test('CA2 "Pagar" só existe em pendente e vencida', async ({ page, erros }) => {
      await abrirFinanceiro(page, { corpoFaturas: UMA_DE_CADA });
      await expect(page.locator('.fatura-pagar')).toHaveCount(2);
      for (const i of [0, 1]) await expect(page.locator('li.fatura-item').nth(i).locator('.fatura-pagar')).toHaveCount(1);
      for (const i of [2, 3, 4]) await expect(page.locator('li.fatura-item').nth(i).locator('.fatura-pagar')).toHaveCount(0);
      descartarPainel(erros);
    });

    test('CA2 "Pagar" da vencida abre a fatura do Asaas em outra aba, com rel seguro', async ({ page, erros }) => {
      await abrirFinanceiro(page);
      const pagar = page.locator('li.fatura-item').nth(1).locator('.fatura-pagar');
      await expect(pagar).toHaveText('Pagar');
      await expect(pagar).toHaveAttribute('href', PAGAR_1);
      await expect(pagar).toHaveAttribute('target', '_blank');
      await expect(pagar).toHaveAttribute('rel', 'noopener noreferrer');
      descartarPainel(erros);
    });

    test('CA2 "Pagar" da pendente aponta para a fatura própria', async ({ page, erros }) => {
      await abrirFinanceiro(page);
      await expect(page.locator('li.fatura-item').nth(0).locator('.fatura-pagar')).toHaveAttribute('href', 'https://www.asaas.com/i/stub2');
      descartarPainel(erros);
    });

    test('CA2 "Pagar" não aparece em estado pago mesmo que a API mande pagar_url', async ({ page, erros }) => {
      const corpo = { faturas: [
        { ...FATURAS_PADRAO.faturas[2], pagar_url: PAGAR_1, boleto_url: BOLETO_1 },
        { emissao: '2026-09-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 100, vencimento: '2026-10-10', estado: 'estornada', pagar_url: PAGAR_1 },
        { emissao: '2026-08-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 100, vencimento: '2026-09-10', estado: 'em_processamento', pagar_url: PAGAR_1 },
      ], ha_mais_antigas: false };
      await abrirFinanceiro(page, { corpoFaturas: corpo });
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      await expect(page.locator('.fatura-pagar')).toHaveCount(0);
      await expect(page.locator('.fatura-boleto')).toHaveCount(0);
      descartarPainel(erros);
    });
  });

  test.describe('CA3 — Boleto e comprovante', () => {
    test('CA3 "Boleto" aparece na pendente e na vencida, com href, target e rel exatos', async ({ page, erros }) => {
      await abrirFinanceiro(page);
      const boleto = page.locator('li.fatura-item').nth(1).locator('.fatura-boleto');
      await expect(boleto).toHaveText('Boleto');
      await expect(boleto).toHaveAttribute('href', BOLETO_1);
      await expect(boleto).toHaveAttribute('target', '_blank');
      await expect(boleto).toHaveAttribute('rel', 'noopener noreferrer');
      await expect(page.locator('li.fatura-item').nth(0).locator('.fatura-boleto')).toHaveCount(0); // sem boleto_url no padrão
      descartarPainel(erros);
    });

    test('CA3 "Comprovante" só na paga, com href, target e rel exatos', async ({ page, erros }) => {
      await abrirFinanceiro(page, { corpoFaturas: UMA_DE_CADA });
      await expect(page.locator('.fatura-comprovante')).toHaveCount(1);
      const comprovante = page.locator('li.fatura-item').nth(2).locator('.fatura-comprovante');
      await expect(comprovante).toHaveText('Comprovante');
      await expect(comprovante).toHaveAttribute('href', COMPROVANTE_1);
      await expect(comprovante).toHaveAttribute('target', '_blank');
      await expect(comprovante).toHaveAttribute('rel', 'noopener noreferrer');
      descartarPainel(erros);
    });

    test('CA3 pagar_url de evil.com não vira link e nenhum a[href*="evil.com"] fica no DOM', async ({ page, erros }) => {
      const corpo = { faturas: [{ ...FATURAS_PADRAO.faturas[1], pagar_url: 'https://evil.com/i/x', boleto_url: 'https://evil.com/b/x' }, { ...FATURAS_PADRAO.faturas[2], comprovante_url: 'https://evil.com/c/x' }], ha_mais_antigas: false };
      await abrirFinanceiro(page, { corpoFaturas: corpo });
      await expect(page.locator('li.fatura-item')).toHaveCount(2);
      await expect(page.locator('a[href*="evil.com"]')).toHaveCount(0);
      await expect(page.locator('.fatura-acao')).toHaveCount(0);
      expect(await page.locator('#faturasLista').innerHTML()).not.toContain('evil.com');
      descartarPainel(erros);
    });

    for (const [nome, url] of [['com porta', 'https://www.asaas.com:8443/i/x'], ['com http:', 'http://www.asaas.com/i/x'], ['com credenciais', 'https://u:p@www.asaas.com/i/x'], ['de host parecido', 'https://www.asaas.com.evil.com/i/x'], ['javascript:', 'javascript:alert(1)']]) {
      test(`CA3 URL ${nome} não vira link`, async ({ page, erros }) => {
        const corpo = { faturas: [{ ...FATURAS_PADRAO.faturas[1], pagar_url: url, boleto_url: url }], ha_mais_antigas: false };
        await abrirFinanceiro(page, { corpoFaturas: corpo });
        await expect(page.locator('li.fatura-item')).toHaveCount(1);
        await expect(page.locator('.fatura-acao')).toHaveCount(0);
        descartarPainel(erros);
      });
    }

    test('CA3 o host de sandbox do Asaas é aceito', async ({ page, erros }) => {
      const corpo = { faturas: [{ ...FATURAS_PADRAO.faturas[1], pagar_url: 'https://sandbox.asaas.com/i/stub1', boleto_url: undefined }], ha_mais_antigas: false };
      await abrirFinanceiro(page, { corpoFaturas: corpo });
      await expect(page.locator('.fatura-pagar')).toHaveAttribute('href', 'https://sandbox.asaas.com/i/stub1');
      descartarPainel(erros);
    });
  });

  test.describe('CA5 — mobile', () => {
    for (const largura of [320, 375]) {
      test(`CA5 a ${largura} px as faturas empilham, com rótulos, sem rolagem horizontal`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 800 });
        await abrirFinanceiro(page, { corpoFaturas: UMA_DE_CADA });
        await expect(page.locator('li.fatura-item')).toHaveCount(5);
        const caixas = await page.locator('li.fatura-item').evaluateAll(els => els.map(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y }; }));
        for (let i = 1; i < caixas.length; i++) {
          expect(caixas[i].x, `fatura ${i} no mesmo x da 1ª`).toBe(caixas[0].x);
          expect(caixas[i].y, `fatura ${i} abaixo da anterior`).toBeGreaterThan(caixas[i - 1].y);
        }
        await expect(page.locator('li.fatura-item').first().locator('.fatura-rotulo').first()).toBeVisible();
        await expect(page.locator('li.fatura-item').first().locator('.fatura-rotulo')).toHaveText(['Emissão', 'Descrição', 'Valor', 'Vencimento', 'Estado']);
        expect(await semRolagem(page), `faturas ${largura}px: scrollWidth <= clientWidth`).toBe(true);
        descartarPainel(erros);
      });

      test(`CA5 a ${largura} px uma descrição longa não gera rolagem horizontal`, async ({ page, erros }) => {
        const longa = 'Contas de e-mail '.repeat(8).trim();
        await page.setViewportSize({ width: largura, height: 800 });
        await abrirFinanceiro(page, { corpoFaturas: { faturas: [{ ...FATURAS_PADRAO.faturas[1], descricao: longa }], ha_mais_antigas: true } });
        await expect(page.locator('[data-campo="descricao"]')).toHaveText(longa);
        expect(await semRolagem(page), `descrição longa ${largura}px`).toBe(true);
        descartarPainel(erros);
      });

      test(`CA5 a ${largura} px os botões Pagar e Boleto ficam dentro da tela`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 800 });
        await abrirFinanceiro(page);
        for (const sel of ['.fatura-pagar', '.fatura-boleto', '.fatura-comprovante']) {
          for (const caixa of await page.locator(sel).evaluateAll(els => els.map(el => { const r = el.getBoundingClientRect(); return { x: r.x, r: r.right }; }))) {
            expect(caixa.x, `${sel} dentro à esquerda`).toBeGreaterThanOrEqual(0);
            expect(caixa.r, `${sel} dentro à direita`).toBeLessThanOrEqual(largura);
          }
        }
        descartarPainel(erros);
      });
    }

    test('CA5 a 1280 px os campos de uma fatura ficam na mesma linha (grade)', async ({ page, erros }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await abrirFinanceiro(page);
      await expect(page.locator('li.fatura-item')).toHaveCount(3);
      const ys = await page.locator('li.fatura-item').first().locator('.fatura-campo').evaluateAll(els => els.map(el => el.getBoundingClientRect().y));
      expect(ys.length, 'cinco campos').toBe(5);
      for (const y of ys) expect(Math.abs(y - ys[0]), 'campo na mesma linha').toBeLessThanOrEqual(12);
      expect(await semRolagem(page)).toBe(true);
      descartarPainel(erros);
    });
  });

  test.describe('CA6 — regressão', () => {
    test('CA6 painel.html tem o item Financeiro com o ícone receipt e a seção #sec-financeiro', () => {
      const html = ler('painel.html');
      expect(html).toContain('data-section="financeiro"');
      expect(html).toContain('assets/icons.svg#receipt');
      expect(html).toContain('id="sec-financeiro"');
    });

    test('CA6 painel.html referencia painel.js?v=7 e painel.css?v=4', () => {
      const html = ler('painel.html');
      expect(html).toContain('assets/painel.js?v=7"');
      expect(html).toContain('assets/painel.css?v=4"');
    });

    test('CA6 HOSTS_FATURA de assets/painel.js é igual ao de checkout.js, pedido.js e api/src/pedidos/fatura.js', () => {
      const hosts = (/** @type {string} */ arquivo) => {
        const m = /HOSTS_FATURA\s*=\s*(?:Object\.freeze\()?\s*(\[[^\]]*\])/.exec(ler(arquivo));
        expect(m, `HOSTS_FATURA em ${arquivo}`).toBeTruthy();
        return new Function(`return ${m?.[1]}`)();
      };
      const painel = hosts('assets/painel.js');
      expect(painel).toEqual(['www.asaas.com', 'sandbox.asaas.com']);
      for (const arquivo of ['assets/checkout.js', 'assets/pedido.js', 'api/src/pedidos/fatura.js']) expect(hosts(arquivo), arquivo).toEqual(painel);
    });
  });
});
