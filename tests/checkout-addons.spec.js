// @ts-check
import { test, expect } from './fixtures.js';

// CIT-60: o checkout deixa de vender Talk, Skybox e Backup 90/365 dias; ficam o Grupo de E-mail e o Domínio extra,
// e o Talk aparece como incluso. Specs por funcionalidade (passo 3 do checkout); dados fictícios.
// Sem origem de API (127.0.0.1, modo local) o checkout calcula sozinho; com a origem de localhost:4200 ele chama
// POST /api/orcamento, que aqui é sempre mockado com page.route.

const ORIGEM_API = { baseURL: 'http://localhost:4200/citmail/' };
const TEXTO_INTRO = 'Serviços opcionais, somados à fatura. Use + e − para ajustar a quantidade. O total é atualizado automaticamente.';
const TEXTO_TALK = 'Incluso em toda caixa: Talk (videoconferência).';
const RETIRADOS = ['#adTalk', '#adSkybox', '#adBackup90', '#adBackup365', '#secTalk', '#secArmazenamento', '#secBackup', '[data-skybox]', 'input[name="skybox"]'];

/**
 * Resposta 200 de /api/orcamento coerente com o corpo recebido: uma conta com a mensalidade das contas e um item por add-on.
 * @param {any} corpo
 */
function orcamento(corpo) {
  const contas = Object.entries(corpo.contas ?? {}).filter(([, q]) => /** @type {number} */ (q) > 0);
  const mensalContas = contas.length ? 5000 : 0;
  const addons = Object.entries(corpo.addons ?? {}).filter(([chave]) => chave !== 'extraDom');
  const itensAddon = addons.map(([chave, q]) => {
    const quantidade = /** @type {number} */ (q);
    return {
      tipo: 'addon', chave, quantidade, unit_atual_centavos: 200, unit_tabela_centavos: 235,
      tabela_centavos: 235 * quantidade, atual_centavos: 200 * quantidade, subtotal_centavos: 200 * quantidade, descontos: [],
    };
  });
  const mensalAddons = itensAddon.reduce((s, it) => s + it.subtotal_centavos, 0);
  const mensal = mensalContas + mensalAddons;
  const extras = corpo.addons?.extraDom ?? 0;
  return {
    versao_tabela: '2026-12-15.1',
    ciclo: corpo.ciclo,
    itens: [
      ...contas.map(([chave, q], i) => ({
        tipo: 'conta', chave, quantidade: q, unit_atual_centavos: 1000, unit_tabela_centavos: 1176, unit_cobrado_centavos: 1000,
        tabela_centavos: i === 0 ? mensalContas : 0, atual_centavos: i === 0 ? mensalContas : 0,
        subtotal_centavos: i === 0 ? mensalContas : 0, descontos: [],
      })),
      ...itensAddon,
    ],
    avulsos: extras > 0 ? [{ tipo: 'dominio_extra', quantidade: extras, periodo: 'ano', unit_centavos: 7900, subtotal_centavos: 7900 * extras }] : [],
    totais: {
      recorrente_mensal_centavos: mensal,
      recorrente_ciclo_centavos: corpo.ciclo === 'anual' ? mensal * 12 : mensal,
      tabela_mensal_centavos: mensal,
      economia_mensal_centavos: 0,
      avulso_centavos: 7900 * extras,
    },
  };
}

/**
 * Mocka a API do orçamento e devolve a lista dos corpos enviados (em ordem).
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<any[]>}
 */
async function mockarOrcamento(page) {
  /** @type {any[]} */
  const corpos = [];
  await page.route('**/viacep.com.br/**', route => route.fulfill({ json: { erro: true } }));
  await page.route('**/api/orcamento', route => {
    const corpo = route.request().postDataJSON();
    corpos.push(corpo);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(orcamento(corpo)) });
  });
  return corpos;
}

/** @param {import('@playwright/test').Page} page @param {string} url */
async function abrirPasso3(page, url = 'checkout.html?qty5=5') {
  await page.goto(url);
  await page.waitForLoadState('networkidle'); // evita a recarga do Vite na 1ª carga a frio (como em checkout-pedido.spec.js)
  await page.evaluate(() => goStep(3));
  await expect(page.locator('#step3')).toHaveClass(/active/);
}

test.describe('checkout — passo 3 sem os add-ons retirados', { tag: '@CIT-60' }, () => {
  test('CA6 Talk, Skybox e Backup não existem no passo 3', async ({ page, erros }) => {
    await abrirPasso3(page);
    for (const seletor of RETIRADOS) await expect(page.locator(seletor), seletor).toHaveCount(0);
    await expect(page.locator('#step3')).not.toContainText(/Skybox|Backup/i);
  });

  test('CA6 Grupo de E-mail e Domínio extra seguem visíveis, com a seção do Domínio fechada ao carregar', async ({ page, erros }) => {
    await abrirPasso3(page);
    await expect(page.locator('#adGrupo')).toBeVisible();
    await expect(page.locator('#secDominio')).toBeVisible();
    await expect(page.locator('#secDominio')).toHaveAttribute('aria-expanded', 'false');
  });

  test('CA6 a sanfona tem só a seção do Domínio e a introdução cita serviços opcionais', async ({ page, erros }) => {
    await abrirPasso3(page);
    await expect(page.locator('#step3 .addon-sec-btn')).toHaveCount(1);
    await expect(page.locator('#step3 .step-intro')).toHaveText(TEXTO_INTRO);
  });

  test('CA6 o aviso de 15% de desconto segue como está', async ({ page, erros }) => {
    await abrirPasso3(page);
    await expect(page.locator('#avisoDescontoAddons .aviso-desconto-titulo')).toHaveText('GARANTA 15% DE DESCONTO NESTA CONTRATAÇÃO');
  });

  test('CA7 o Talk aparece como incluso, antes do Grupo de E-mail, sem preço nem controle', async ({ page, erros }) => {
    await abrirPasso3(page);
    const talk = page.locator('#addonTalkIncluso');
    await expect(talk).toBeVisible();
    await expect(talk).toHaveText(TEXTO_TALK);
    await expect(talk.locator('input, button')).toHaveCount(0);
    await expect(talk).not.toContainText('R$');
    const irmaoSeguinte = await talk.evaluate(el => el.nextElementSibling?.id);
    expect(irmaoSeguinte, 'o irmão seguinte no DOM').toBe('adGrupo');
  });
});

test.describe('checkout — seleção, payload e chaves dos add-ons', { tag: '@CIT-60' }, () => {
  test('CA8 Grupo ×3 e Domínio extra ×1 somam R$ 6,00/mês no subtotal e não criam linha dos retirados no resumo', async ({ page, erros }) => {
    await page.route('**/viacep.com.br/**', route => route.fulfill({ json: { erro: true } }));
    await abrirPasso3(page);
    await page.locator('#secDominio').click();
    for (let i = 0; i < 3; i++) await page.locator('#qcGrupo [data-acao="mais"]').click();
    await page.locator('#qcExtraDom [data-acao="mais"]').click();

    await expect(page.locator('#asGrupo')).toHaveText('R$ 6,00');
    await expect(page.locator('#addonsSubtotalVal')).toHaveText('+ R$ 6,00/mês');
    await expect(page.locator('#sumAccountLines')).toContainText('Grupo E-mail');
    await expect(page.locator('#orderSummary')).not.toContainText(/Talk|Skybox|Backup/i);
  });

  test.describe('com a API de orçamento mockada', () => {
    test.use(ORIGEM_API);

    test('CA8 o corpo do POST /api/orcamento leva só grupoEmail e extraDom em addons', async ({ page, erros }) => {
      const corpos = await mockarOrcamento(page);
      await abrirPasso3(page);
      await page.locator('#secDominio').click();
      for (let i = 0; i < 3; i++) await page.locator('#qcGrupo [data-acao="mais"]').click();
      await page.locator('#qcExtraDom [data-acao="mais"]').click();

      await expect.poll(() => corpos.at(-1)?.addons).toEqual({ grupoEmail: 3, extraDom: 1 });
      await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', /^\d+$/);
      await expect(page.locator('#orderSummary')).not.toContainText(/Talk|Skybox|Backup/i);
    });
  });

  test('CA8 as chaves de ADDONS no checkout são as da lista à venda mais extraDom', async ({ page, erros }) => {
    await abrirPasso3(page);
    const { checkout, aVenda } = await page.evaluate(() => ({
      checkout: Object.keys(ADDONS).sort(),
      aVenda: [...PRECOS.limites.addonsAVenda, 'extraDom'].sort(),
    }));
    expect(checkout).toEqual(aVenda);
    expect(checkout).toEqual(['extraDom', 'grupoEmail']);
  });
});

test.describe('checkout — link antigo com add-ons retirados', { tag: '@CIT-60' }, () => {
  const LINK_ANTIGO = 'checkout.html?qty5=5&talk=2&skybox=1tb&backup90=1';
  const LINK_ATUAL = 'checkout.html?qty5=5';

  // Sem API (mock), o CA9 é guarda de regressão: `init` nunca leu esses parâmetros.
  test('CA9 ?talk=, ?skybox= e ?backup90= são ignorados: mesmo total e mesmo subtotal de add-ons que ?qty5=5', async ({ page, erros }) => {
    /** @param {string} url */
    const ler = async url => {
      await abrirPasso3(page, url);
      return {
        total: await page.locator('#sumTotal').textContent(),
        periodo: await page.locator('#sumPeriod').textContent(),
        subtotalOculto: await page.locator('#addonsSubtotal').isHidden(),
        qtdGrupo: await page.locator('#aqGrupo').inputValue(),
        qtdDominio: await page.locator('#aqExtraDom').inputValue(),
      };
    };
    const atual = await ler(LINK_ATUAL);
    const antigo = await ler(LINK_ANTIGO);
    expect(antigo).toEqual(atual);
    expect(antigo.subtotalOculto).toBe(true);
  });

  test.describe('com a API de orçamento mockada', () => {
    test.use(ORIGEM_API);

    test('CA9 o corpo do POST /api/orcamento do link antigo é igual ao do link atual', async ({ page, erros }) => {
      const corpos = await mockarOrcamento(page);
      /** @param {string} url */
      const ultimoCorpo = async url => {
        corpos.length = 0;
        await abrirPasso3(page, url);
        // o par +/− volta à seleção inicial e garante um POST com o estado final (o debounce junta as duas mudanças)
        await page.evaluate(() => { addonChange('grupoEmail', 1); addonChange('grupoEmail', -1); });
        await expect.poll(() => corpos.length).toBeGreaterThan(0);
        await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', /^\d+$/);
        return corpos.at(-1);
      };
      const atual = await ultimoCorpo(LINK_ATUAL);
      const antigo = await ultimoCorpo(LINK_ANTIGO);
      expect(antigo).toEqual(atual);
      expect(antigo.addons ?? {}).toEqual({});
    });
  });
});

// Perfil mobile (Pixel 7, 412 px de largura): 375 e 320 px são definidos aqui, como em landing.spec.js e csp.spec.js.
test.describe('checkout — passo 3 em telas estreitas', { tag: '@CIT-60' }, () => {
  for (const largura of [375, 320]) {
    test(`CA${largura === 375 ? 11 : 12} ${largura}px: sem rolagem horizontal, Talk incluso sem corte e botões do Grupo com 32 px ou mais`, async ({ page, erros }, testInfo) => {
      test.skip(testInfo.project.name !== 'mobile', `CA${largura === 375 ? 11 : 12} só no perfil mobile`);
      await page.setViewportSize({ width: largura, height: 800 });
      await page.route('**/viacep.com.br/**', route => route.fulfill({ json: { erro: true } }));
      await abrirPasso3(page);
      await page.evaluate(() => document.fonts.ready);

      await page.locator('#secDominio').click();
      await expect(page.locator('#secDominio')).toHaveAttribute('aria-expanded', 'true');
      await page.locator('#qcGrupo [data-acao="mais"]').click();
      await page.locator('#qcExtraDom [data-acao="mais"]').click();
      await expect(page.locator('#domExtrasCampos')).toBeVisible();
      await expect(page.locator('#domExtrasCampos input')).toHaveCount(1);

      const documento = await page.evaluate(() => ({ rolagem: document.documentElement.scrollWidth, largura: window.innerWidth }));
      expect(documento.rolagem, `${largura}px: rolagem horizontal do documento`).toBeLessThanOrEqual(documento.largura);

      const talk = page.locator('#addonTalkIncluso');
      await talk.scrollIntoViewIfNeeded();
      const caixa = await talk.boundingBox();
      expect(caixa, '#addonTalkIncluso renderizado').not.toBeNull();
      expect(caixa.x).toBeGreaterThanOrEqual(0);
      expect(caixa.x + caixa.width).toBeLessThanOrEqual(documento.largura);
      const corte = await talk.evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      expect(corte.scroll, '#addonTalkIncluso: texto sem corte').toBeLessThanOrEqual(corte.client);

      const botoes = page.locator('#qcGrupo .mini-qty-btn');
      await expect(botoes).toHaveCount(2);
      for (const i of [0, 1]) {
        const botao = await botoes.nth(i).boundingBox();
        expect(botao, `botão ${i} do Grupo`).not.toBeNull();
        expect(botao.height, `${largura}px: altura do botão ${i} do Grupo`).toBeGreaterThanOrEqual(32);
      }
    });
  }
});
