// @ts-check
import { test, expect } from './fixtures.js';
// Só depende de tabela.js/servico.js/cupom.js da API; se passar a importar dependência da API, o job `playwright` do CI quebra.
import { criarCorpoOrcamento } from '../api/src/precos/rotas.js';

// CIT-100: cupom de desconto na 1ª fatura no checkout (`#fCupom`, `#btnCupom`, `#btnCupomRemover`, `#cupomMsg`,
// `#sumCupom`, `#sumPrimeiraFatura`). A API é sempre mockada com page.route (Cenário M = 2× 5 GB mensal: normal R$ 20,00,
// tabela R$ 23,52); os códigos são fictícios: PROMO030 (aplicado, 1ª fatura R$ 16,46), PROMO010 (não vantajoso),
// NAOEXISTE, VENCIDO1, ESGOTADO e INDISPON (inexistente, expirado, esgotado e indisponível). O servidor é quem decide: o
// mock devolve a situação pelo código, nunca pelo valor. Modo API = origem http://localhost:4200; modo local = 127.0.0.1.
// Contrato assumido do front (plano CIT-100, passo 5): o código sai em caixa alta no corpo do orçamento; formato fora de
// ^[A-Za-z0-9_-]{3,32}$ não é enviado; `montarCorpoPedido` leva `cupom` só se o último orçamento confirmado o trouxe como
// `aplicado` ou `nao_vantajoso`; um 400 do orçamento no campo `cupom` mostra "Cupom indisponível no momento." e reenvia sem cupom.

const ORIGEM_API = { baseURL: 'http://localhost:4200/citmail/' };
const CPF = '52998224725';
const FATURA = 'https://sandbox.asaas.com/i/abc';

const MSG = {
  aplicado: 'Cupom PROMO030 aplicado na 1ª fatura.',
  naoVantajoso: 'Os descontos atuais já são maiores que o do cupom PROMO010; vale o maior.',
  inexistente: 'Cupom não encontrado.',
  expirado: 'Este cupom expirou.',
  esgotado: 'Este cupom esgotou.',
  indisponivel: 'Não foi possível validar o cupom agora. Tente de novo.',
  semFlag: 'Cupom indisponível no momento.',
  local: 'O cupom será validado na contratação.',
};

/* ---------------- validador mínimo do schema do corpo ---------------- */

/**
 * @param {any} schema
 * @param {any} valor
 * @param {string} caminho
 * @returns {string[]}
 */
function validar(schema, valor, caminho = '$') {
  /** @type {string[]} */
  const problemas = [];
  if (schema.type === 'object') {
    if (typeof valor !== 'object' || valor === null || Array.isArray(valor)) return [`${caminho}: não é objeto`];
    for (const chave of schema.required ?? []) if (!(chave in valor)) problemas.push(`${caminho}.${chave}: ausente`);
    for (const [chave, v] of Object.entries(valor)) {
      if (schema.properties?.[chave]) problemas.push(...validar(schema.properties[chave], v, `${caminho}.${chave}`));
      else if (schema.additionalProperties === false) problemas.push(`${caminho}.${chave}: chave não permitida`);
    }
  } else if (schema.type === 'integer') {
    if (!Number.isInteger(valor)) return [`${caminho}: não é inteiro`];
    if (schema.minimum !== undefined && valor < schema.minimum) problemas.push(`${caminho}: abaixo do mínimo`);
    if (schema.maximum !== undefined && valor > schema.maximum) problemas.push(`${caminho}: acima do máximo`);
  } else if (schema.type === 'string') {
    if (typeof valor !== 'string') return [`${caminho}: não é string`];
    if (schema.minLength !== undefined && valor.length < schema.minLength) problemas.push(`${caminho}: curta demais`);
    if (schema.maxLength !== undefined && valor.length > schema.maxLength) problemas.push(`${caminho}: longa demais`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(valor)) problemas.push(`${caminho}: fora do formato`);
  }
  if (schema.enum && !schema.enum.includes(valor)) problemas.push(`${caminho}: fora do enum`);
  return problemas;
}

const schemaCorpo = criarCorpoOrcamento({ cupom: true });
const problemasDoCorpo = (/** @type {any} */ corpo) => validar(schemaCorpo, corpo);

/* ---------------- mock da API ---------------- */

/** Bloco `cupom` da resposta pelo código (a decisão é do servidor; o front só mostra). */
function blocoCupom(/** @type {string} */ codigo) {
  switch (codigo) {
    case 'PROMO030': return { codigo, situacao: 'aplicado', desconto_centavos: 354, primeira_fatura_centavos: 1646 };
    case 'PROMO010': return { codigo, situacao: 'nao_vantajoso' };
    case 'NAOEXISTE': return { codigo, situacao: 'invalido', motivo: 'inexistente' };
    case 'VENCIDO1': return { codigo, situacao: 'invalido', motivo: 'expirado' };
    case 'ESGOTADO': return { codigo, situacao: 'invalido', motivo: 'esgotado' };
    default: return { codigo, situacao: 'invalido', motivo: 'indisponivel' };
  }
}

/** Resposta 200 do orçamento no Cenário M, com o bloco do cupom quando o corpo traz `cupom`. */
function orcamento(/** @type {any} */ corpo) {
  const base = {
    versao_tabela: '2026-12-15.1',
    ciclo: corpo.ciclo,
    itens: Object.entries(corpo.contas ?? {})
      .filter(([, q]) => /** @type {number} */ (q) > 0)
      .map(([chave, q], i) => ({
        tipo: 'conta', chave, quantidade: q,
        unit_atual_centavos: 1000, unit_tabela_centavos: 1176, unit_cobrado_centavos: 1000,
        tabela_centavos: i === 0 ? 2352 : 0, atual_centavos: i === 0 ? 2000 : 0, subtotal_centavos: i === 0 ? 2000 : 0,
        descontos: [],
      })),
    avulsos: [],
    totais: {
      recorrente_mensal_centavos: 2000, recorrente_ciclo_centavos: 2000, tabela_mensal_centavos: 2352,
      economia_mensal_centavos: 352, avulso_centavos: 0,
    },
  };
  return corpo.cupom === undefined ? base : { ...base, cupom: blocoCupom(corpo.cupom) };
}

const json = (/** @type {any} */ route, /** @type {number} */ status, /** @type {any} */ corpo) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(corpo) });

/**
 * Descarta de `erros` as respostas 4xx e os aborts de /api/orcamento e /api/pedidos provocados pelo próprio mock.
 * @param {string[]} erros
 */
function descartarApi(erros) {
  for (let i = erros.length - 1; i >= 0; i--) {
    const url = erros[i].split(' ').slice(1).join(' ');
    if (/\/api\/(orcamento|pedidos)$/.test(url)) erros.splice(i, 1);
  }
}

/**
 * @typedef {object} Opcoes
 * @property {string} [query] query string do checkout (padrão: `qty5=2`, o Cenário M)
 * @property {(route: any, corpo: any, n: number) => any} [orcamento] resposta do POST /api/orcamento (n = 1, 2, …)
 * @property {(route: any, corpo: any, n: number) => any} [pedido] resposta do POST /api/pedidos
 */

/**
 * Registra os mocks e abre o checkout.
 * @param {import('@playwright/test').Page} page
 * @param {Opcoes} [o]
 */
async function abrir(page, o = {}) {
  /** @type {any[]} */
  const orcamentos = [];
  /** @type {any[]} */
  const pedidos = [];
  /** @type {string[]} */
  const apis = [];
  let nOrc = 0;
  let nPed = 0;
  page.on('request', req => { if (new URL(req.url()).pathname.includes('/api/')) apis.push(req.url()); });
  await page.route('**/viacep.com.br/**', route => route.fulfill({ json: { erro: true } }));
  await page.route('**/api/dominios/disponibilidade?**', route => json(route, 200, { dominio: 'x.com.br', situacao: 'disponivel' }));
  await page.route('**/api/orcamento', route => {
    nOrc += 1;
    const corpo = route.request().postDataJSON();
    orcamentos.push(corpo);
    return (o.orcamento ?? ((r, c) => json(r, 200, orcamento(c))))(route, corpo, nOrc);
  });
  await page.route('**/api/pedidos', route => {
    nPed += 1;
    const corpo = route.request().postDataJSON();
    pedidos.push(corpo);
    return (o.pedido ?? (r => json(r, 201, { pedidoId: 'ped-ficticio-0001', estado: 'criado', faturas: [{ tipo: 'contas', url: FATURA }] })))(route, corpo, nPed);
  });
  await page.route(url => /asaas/.test(url.hostname),
    route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Fatura fictícia</title><p>Fatura</p>' }));
  await page.goto(`checkout.html?${o.query ?? 'qty5=2'}`);
  await page.waitForLoadState('networkidle'); // evita a recarga do Vite na 1ª carga a frio
  return { orcamentos, pedidos, apis };
}

/** Abre o campo recolhido atrás de "Tenho um cupom", se ainda não estiver aberto. */
async function abrirCampo(/** @type {import('@playwright/test').Page} */ page) {
  const botao = page.locator('#btnCupomAbrir');
  if (await botao.getAttribute('aria-expanded') === 'false') await botao.click();
  await expect(page.locator('#cupomPainel')).toBeVisible();
}

/** Abre o campo, digita o código e clica em Aplicar. */
async function aplicar(/** @type {import('@playwright/test').Page} */ page, /** @type {string} */ codigo) {
  await abrirCampo(page);
  await page.locator('#fCupom').fill(codigo);
  await page.locator('#btnCupom').click();
}

/** Estado do CA1: cupom aplicado na tela. */
async function esperarAplicado(/** @type {import('@playwright/test').Page} */ page) {
  await expect(page.locator('#cupomMsg')).toHaveText(MSG.aplicado);
  await expect(page.locator('#sumCupom')).toBeVisible();
  await expect(page.locator('#sumPrimeiraFatura')).toBeVisible();
}

/** Do passo 1 à revisão (domínio existente, sem extras), com dados fictícios. */
async function chegarRevisao(/** @type {import('@playwright/test').Page} */ page) {
  await page.locator('#btnStep1Next').click();
  await page.locator('#doptExist').click();
  await page.locator('#fDomExist').fill('minhaempresa.com.br');
  await page.locator('#btnStep2Next').click();
  await expect(page.locator('#step3')).toHaveClass(/active/);
  await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', /^\d+$/);
  await page.locator('#btnStep3Next').click();
  await expect(page.locator('#step4')).toHaveClass(/active/);
  await page.locator('#fNome').fill('Maria Ficticia');
  await page.locator('#fEmail').fill('maria@exemplo.test');
  await page.locator('#fTelefone').fill('11999990000');
  await page.locator('#fCPF').fill(CPF);
  await page.locator('#fCEP').fill('01001000');
  await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', /^\d+$/);
  await page.locator('#termsCheck').evaluate(el => { if (!el.checked) el.click(); });
  await expect(page.locator('#termsCheck')).toBeChecked();
  await page.locator('#btnSubmitCadastro').click();
  await expect(page.locator('#step5')).toHaveClass(/active/);
  await expect(page.locator('#btnIrPagamento')).toBeVisible();
}

/* ---------------- CA0: flag desligada no servidor ---------------- */

test.describe('checkout-cupom — CA0: 400 no campo cupom (flag desligada no servidor)', { tag: '@CIT-100' }, () => {
  test.use(ORIGEM_API);

  test('CA0 o 400 em cupom mostra "Cupom indisponível no momento.", reenvia uma vez sem cupom e confirma o total de sem cupom', async ({ page, erros }) => {
    const { orcamentos } = await abrir(page, {
      query: 'qty5=2&cupom=promo030',
      orcamento: (route, corpo) => corpo.cupom !== undefined
        ? json(route, 400, { erro: 'validacao', campos: [{ campo: 'cupom', mensagem: 'campo não permitido' }] })
        : json(route, 200, orcamento(corpo)),
    });

    await expect(page.locator('#cupomMsg')).toHaveText(MSG.semFlag);
    await expect(page.locator('#sumTotal')).toHaveText('R$ 20,00');
    await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', '2000');
    await expect(page.locator('#sumCupom')).toBeHidden();
    await expect(page.locator('#sumPrimeiraFatura')).toBeHidden();
    await page.waitForTimeout(800);
    expect(orcamentos.length, 'o orçamento com cupom e uma única nova tentativa sem cupom').toBe(2);
    expect(orcamentos[0].cupom).toBe('PROMO030');
    expect(orcamentos[1]).not.toHaveProperty('cupom');
    descartarApi(erros);
  });
});

/* ---------------- CA1: cupom aplicado ---------------- */

test.describe('checkout-cupom — CA1: cupom válido aplicado', { tag: '@CIT-100' }, () => {
  test.use(ORIGEM_API);

  test('CA1 aplicar PROMO030 envia o código em caixa alta, com corpo válido no schema real, e mostra as linhas do cupom', async ({ page, erros }) => {
    const { orcamentos } = await abrir(page);
    await aplicar(page, 'promo030');
    await esperarAplicado(page);

    const comCupom = orcamentos.filter(c => c.cupom !== undefined);
    expect(comCupom.length).toBeGreaterThanOrEqual(1);
    expect(comCupom[comCupom.length - 1].cupom).toBe('PROMO030');
    expect(problemasDoCorpo(comCupom[comCupom.length - 1])).toEqual([]);

    await expect(page.locator('#sumCupom')).toContainText('Cupom PROMO030 · 1ª fatura');
    await expect(page.locator('#sumCupom')).toContainText('−R$ 3,54');
    await expect(page.locator('#sumPrimeiraFatura')).toContainText('1ª fatura das contas');
    await expect(page.locator('#sumPrimeiraFatura')).toContainText('R$ 16,46');
    await expect(page.locator('#fCupom')).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#btnCupomRemover')).toBeVisible();
    descartarApi(erros);
  });

  test('CA1 o total recorrente continua o de sem cupom (R$ 20,00): o cupom só vale na 1ª fatura', async ({ page, erros }) => {
    await abrir(page);
    await aplicar(page, 'PROMO030');
    await esperarAplicado(page);
    await expect(page.locator('#sumTotal')).toHaveText('R$ 20,00');
    await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', '2000');
    descartarApi(erros);
  });

  test('CA1 remover o cupom volta o orçamento a sem cupom: linhas ocultas, campo vazio e novo POST sem cupom', async ({ page, erros }) => {
    const { orcamentos } = await abrir(page);
    await aplicar(page, 'PROMO030');
    await esperarAplicado(page);

    await page.locator('#btnCupomRemover').click();
    await expect(page.locator('#sumCupom')).toBeHidden();
    await expect(page.locator('#sumPrimeiraFatura')).toBeHidden();
    await expect(page.locator('#fCupom')).toHaveValue('');
    await expect(page.locator('#btnCupomRemover')).toBeHidden();
    await expect.poll(() => orcamentos[orcamentos.length - 1]).not.toHaveProperty('cupom');
    await expect(page.locator('#sumTotal')).toHaveText('R$ 20,00');
    descartarApi(erros);
  });
});

/* ---------------- CA2: cupom recusado com motivo ---------------- */

test.describe('checkout-cupom — CA2: cupom recusado com motivo', { tag: '@CIT-100' }, () => {
  test.use(ORIGEM_API);

  for (const [codigo, mensagem] of /** @type {[string, string][]} */ ([
    ['NAOEXISTE', MSG.inexistente], ['VENCIDO1', MSG.expirado], ['ESGOTADO', MSG.esgotado], ['INDISPON', MSG.indisponivel],
  ])) {
    test(`CA2 ${codigo}: "${mensagem}", aria-invalid, linhas do cupom ocultas e total igual ao de sem cupom`, async ({ page, erros }) => {
      await abrir(page);
      await aplicar(page, codigo);
      await expect(page.locator('#cupomMsg')).toHaveText(mensagem);
      // `indisponivel` não é erro do código digitado: sem aria-invalid
      if (codigo === 'INDISPON') await expect(page.locator('#fCupom')).not.toHaveAttribute('aria-invalid', 'true');
      else await expect(page.locator('#fCupom')).toHaveAttribute('aria-invalid', 'true');
      await expect(page.locator('#sumCupom')).toBeHidden();
      await expect(page.locator('#sumPrimeiraFatura')).toBeHidden();
      await expect(page.locator('#sumTotal')).toHaveText('R$ 20,00');
      await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', '2000');
      descartarApi(erros);
    });
  }

  for (const codigo of ['ab', 'com espaco', 'PROMO.30', 'A'.repeat(33)]) {
    test(`CA2 o código fora do formato ${JSON.stringify(codigo.length > 12 ? `${codigo.slice(0, 8)}…` : codigo)} não é enviado e mostra "${MSG.inexistente}"`, async ({ page, erros }) => {
      const { orcamentos } = await abrir(page);
      const antes = orcamentos.length;
      await abrirCampo(page);
      await page.locator('#fCupom').evaluate((el, valor) => { el.removeAttribute('maxlength'); el.value = valor; }, codigo);
      await page.locator('#btnCupom').click();
      await expect(page.locator('#cupomMsg')).toHaveText(MSG.inexistente);
      await expect(page.locator('#fCupom')).toHaveAttribute('aria-invalid', 'true');
      await page.waitForTimeout(800);
      expect(orcamentos.slice(antes).filter(c => c.cupom !== undefined), 'nenhum orçamento com cupom').toEqual([]);
      descartarApi(erros);
    });
  }

  for (const [segundos, texto] of /** @type {[number, string][]} */ ([[840, '14 minutos'], [45, '1 minuto']])) {
    test(`CA2 o 429 do cupom diz quanto esperar (${texto}) e refaz o orçamento sem cupom, sem travar a compra`, async ({ page, erros }) => {
      const { orcamentos } = await abrir(page, {
        orcamento: (route, corpo) => corpo.cupom !== undefined
          ? json(route, 429, { erro: 'muitas_tentativas', esperaSegundos: segundos })
          : json(route, 200, orcamento(corpo)),
      });
      await aplicar(page, 'PROMO030');
      await expect(page.locator('#cupomMsg')).toHaveText(`Muitas tentativas de cupom. Aplique de novo em ${texto}.`);
      await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', '2000');
      expect(orcamentos[orcamentos.length - 1]).not.toHaveProperty('cupom');
      descartarApi(erros);
    });
  }

  test('CA2 corrigir o código depois de um erro limpa o aria-invalid e aplica o cupom', async ({ page, erros }) => {
    await abrir(page);
    await aplicar(page, 'NAOEXISTE');
    await expect(page.locator('#fCupom')).toHaveAttribute('aria-invalid', 'true');
    await aplicar(page, 'PROMO030');
    await esperarAplicado(page);
    await expect(page.locator('#fCupom')).not.toHaveAttribute('aria-invalid', 'true');
    descartarApi(erros);
  });
});

/* ---------------- CA4: cupom pela URL ---------------- */

test.describe('checkout-cupom — CA4: cupom pela URL', { tag: '@CIT-100' }, () => {
  test.describe('modo API', () => {
    test.use(ORIGEM_API);

    test('CA4 ?qty5=2&cupom=promo030 abre com #fCupom = PROMO030, o 1º POST já leva o cupom e a tela chega ao estado do CA1 sem clique', async ({ page, erros }) => {
      const { orcamentos } = await abrir(page, { query: 'qty5=2&cupom=promo030' });
      await esperarAplicado(page);
      await expect(page.locator('#btnCupomAbrir')).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('#fCupom')).toBeVisible();
      await expect(page.locator('#fCupom')).toHaveValue('PROMO030');
      expect(orcamentos.length).toBeGreaterThanOrEqual(1);
      expect(orcamentos[0].cupom, 'o 1º POST já leva o cupom').toBe('PROMO030');
      expect(problemasDoCorpo(orcamentos[0])).toEqual([]);
      await expect(page.locator('#sumCupom')).toContainText('−R$ 3,54');
      await expect(page.locator('#sumPrimeiraFatura')).toContainText('R$ 16,46');
      descartarApi(erros);
    });

    test('CA4 o cupom da URL convive com ciclo e quantidades (qty5=2&cycle=annual&cupom=promo030)', async ({ page, erros }) => {
      const { orcamentos } = await abrir(page, { query: 'qty5=2&cycle=annual&cupom=promo030' });
      await expect(page.locator('#fCupom')).toHaveValue('PROMO030');
      await expect.poll(() => orcamentos.length).toBeGreaterThanOrEqual(1);
      expect(orcamentos[0]).toMatchObject({ ciclo: 'anual', cupom: 'PROMO030' });
      expect(orcamentos[0].contas['5gb']).toBe(2);
      descartarApi(erros);
    });

    test('CA4 cupom da URL inválido na API mostra o motivo, sem clique', async ({ page, erros }) => {
      await abrir(page, { query: 'qty5=2&cupom=esgotado' });
      await expect(page.locator('#cupomMsg')).toHaveText(MSG.esgotado);
      await expect(page.locator('#fCupom')).toHaveAttribute('aria-invalid', 'true');
      descartarApi(erros);
    });
  });

  test.describe('modo local (127.0.0.1)', () => {
    for (const query of ['qty5=2', 'qty5=2&cupom=']) {
      test(`CA4 no modo local, com ?${query}, o bloco do cupom fica oculto e fora do Tab`, async ({ page, erros }) => {
        await abrir(page, { query });
        await expect(page.locator('#orderSummary')).toBeVisible();
        await expect(page.locator('#cupomBloco')).toBeHidden();
        await page.locator('#orderSummary').focus();
        await page.keyboard.press('Tab');
        expect(await page.evaluate(() => document.getElementById('orderSummary').contains(document.activeElement)),
          'nada focável dentro do resumo').toBe(false);
        descartarApi(erros);
      });
    }

    test('CA4 o bloco do cupom nasce oculto no HTML, sem piscar na carga', async ({ request, erros }) => {
      const html = await (await request.get('checkout.html')).text();
      expect(html).toMatch(/<div class="cupom" id="cupomBloco" hidden>/);
    });

    test('CA4 no modo local o #fCupom aparece preenchido e desabilitado, com "O cupom será validado na contratação." e sem requisição à API', async ({ page, erros }) => {
      const { apis } = await abrir(page, { query: 'qty5=2&cupom=promo030' });
      await expect(page.locator('#btnCupomAbrir')).toBeVisible();
      await expect(page.locator('#fCupom')).toHaveValue('PROMO030');
      await expect(page.locator('#fCupom')).toBeVisible();
      await expect(page.locator('#fCupom')).toBeDisabled();
      await expect(page.locator('#cupomMsg')).toHaveText(MSG.local);
      await expect(page.locator('#sumCupom')).toBeHidden();
      await expect(page.locator('#sumPrimeiraFatura')).toBeHidden();
      await page.waitForTimeout(800);
      expect(apis, 'nenhuma requisição com /api/').toEqual([]);
      descartarApi(erros);
    });
  });
});

/* ---------------- CA6: só o maior desconto ---------------- */

test.describe('checkout-cupom — CA6: só o maior desconto, só na 1ª fatura', { tag: '@CIT-100' }, () => {
  test.use(ORIGEM_API);

  test('CA6 PROMO010 (não vantajoso) mostra "vale o maior" e esconde as linhas do cupom', async ({ page, erros }) => {
    await abrir(page);
    await aplicar(page, 'PROMO010');
    await expect(page.locator('#cupomMsg')).toHaveText(MSG.naoVantajoso);
    await expect(page.locator('#sumCupom')).toBeHidden();
    await expect(page.locator('#sumPrimeiraFatura')).toBeHidden();
    await expect(page.locator('#sumTotal')).toHaveText('R$ 20,00');
    descartarApi(erros);
  });

  test('CA6 o pedido leva o cupom aplicado (PROMO030) e a revisão (`#revisaoCupom`) mostra "Cupom" e "PROMO030: 1ª fatura das contas R$ 16,46"', async ({ page, erros }) => {
    const { pedidos } = await abrir(page);
    await aplicar(page, 'PROMO030');
    await esperarAplicado(page);
    await chegarRevisao(page);
    await expect(page.locator('#revisaoCupom')).toContainText('Cupom');
    await expect(page.locator('#revisaoCupom')).toContainText('PROMO030: 1ª fatura das contas R$ 16,46');
    await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', '2000');

    await page.locator('#btnIrPagamento').click();
    await expect.poll(() => pedidos.length).toBe(1);
    expect(pedidos[0].cupom).toBe('PROMO030');
    expect(pedidos[0].primeira_fatura_exibida_centavos, 'só para o servidor comparar').toBe(1646);
    expect(pedidos[0].total_exibido_centavos, 'o total exibido é o de sem cupom').toBe(2000);
    for (const chave of ['desconto_centavos', 'primeira_fatura_centavos']) expect(pedidos[0]).not.toHaveProperty(chave);
    descartarApi(erros);
  });

  test('CA6 o pedido leva também o cupom não vantajoso (PROMO010); o servidor segue sem cupom', async ({ page, erros }) => {
    const { pedidos } = await abrir(page);
    await aplicar(page, 'PROMO010');
    await expect(page.locator('#cupomMsg')).toHaveText(MSG.naoVantajoso);
    await chegarRevisao(page);
    await page.locator('#btnIrPagamento').click();
    await expect.poll(() => pedidos.length).toBe(1);
    expect(pedidos[0].cupom).toBe('PROMO010');
    expect(pedidos[0]).not.toHaveProperty('primeira_fatura_exibida_centavos');
    descartarApi(erros);
  });

  test('CA6 o pedido não leva cupom recusado (NAOEXISTE) nem sem cupom', async ({ page, erros }) => {
    const { pedidos } = await abrir(page);
    await aplicar(page, 'NAOEXISTE');
    await expect(page.locator('#cupomMsg')).toHaveText(MSG.inexistente);
    await chegarRevisao(page);
    await page.locator('#btnIrPagamento').click();
    await expect.poll(() => pedidos.length).toBe(1);
    expect(pedidos[0]).not.toHaveProperty('cupom');
    descartarApi(erros);
  });

  test('CA6 com domínio novo, a fatura do domínio aparece à parte no resumo e na revisão; sem cupom, a linha some', async ({ page, erros }) => {
    await abrir(page, {
      orcamento: (route, corpo) => {
        const r = orcamento(corpo);
        r.avulsos = [{ tipo: 'dominio_extra', quantidade: 1, periodo: 'ano', unit_centavos: 7900, subtotal_centavos: 7900 }];
        r.totais.avulso_centavos = 7900;
        return json(route, 200, r);
      },
    });
    await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', '9900');
    await expect(page.locator('#sumFaturaDominio')).toBeHidden();
    await aplicar(page, 'PROMO030');
    await esperarAplicado(page);
    await expect(page.locator('#sumFaturaDominio')).toContainText('Fatura do domínio (à parte)');
    await expect(page.locator('#sumFaturaDominio')).toContainText('R$ 79,00');
    await chegarRevisao(page);
    await expect(page.locator('#revisaoCupom')).toContainText('1ª fatura das contas R$ 16,46; fatura do domínio, à parte, R$ 79,00');
    await page.locator('#btnCupomRemover').click();
    await expect(page.locator('#sumFaturaDominio')).toBeHidden();
    descartarApi(erros);
  });

  test('CA6 o 409 primeira_fatura_divergente refaz o orçamento com o cupom e pede nova conferência', async ({ page, erros }) => {
    const { orcamentos } = await abrir(page, { pedido: route => json(route, 409, { erro: 'primeira_fatura_divergente' }) });
    await aplicar(page, 'PROMO030');
    await esperarAplicado(page);
    await chegarRevisao(page);
    const antes = orcamentos.length;
    await page.locator('#btnIrPagamento').click();
    await expect(page.locator('#pedidoErroTexto')).toContainText('O valor foi atualizado');
    await expect.poll(() => orcamentos.length).toBe(antes + 1);
    expect(orcamentos[antes].cupom).toBe('PROMO030');
    await esperarAplicado(page);
    descartarApi(erros);
  });

  test('CA6 cupom repetido e, no envio seguinte, contratacao_nao_concluida: cada 409 tem a sua mensagem', async ({ page, erros }) => {
    const { pedidos } = await abrir(page, {
      pedido: (route, corpo) => json(route, 409, corpo.cupom !== undefined
        ? { erro: 'cupom_invalido', motivo: 'nao_permitido' }
        : { erro: 'contratacao_nao_concluida', mensagem: 'texto do servidor' }),
    });
    await aplicar(page, 'PROMO030');
    await esperarAplicado(page);
    await chegarRevisao(page);
    await page.locator('#btnIrPagamento').click();
    await expect(page.locator('#pedidoErroTexto')).toContainText('Este cupom não pode ser usado neste pedido.');
    await expect(page.locator('#btnIrPagamento')).toBeEnabled();
    await page.locator('#btnIrPagamento').click();
    await expect(page.locator('#pedidoErroTexto')).toContainText('Não foi possível concluir a contratação por aqui.');
    await expect(page.locator('#btnPedidoRetry')).toBeHidden();
    expect(pedidos).toHaveLength(2);
    expect(pedidos[1]).not.toHaveProperty('cupom');
    descartarApi(erros);
  });

  test('CA6 o 409 cupom_invalido com motivo nao_permitido mostra o texto genérico', async ({ page, erros }) => {
    await abrir(page, { pedido: route => json(route, 409, { erro: 'cupom_invalido', motivo: 'nao_permitido' }) });
    await aplicar(page, 'PROMO030');
    await esperarAplicado(page);
    await chegarRevisao(page);
    await page.locator('#btnIrPagamento').click();
    await expect(page.locator('#cupomMsg')).toHaveText('Este cupom não pode ser usado neste pedido.');
    descartarApi(erros);
  });

  test('CA6 o 409 cupom_invalido do pedido mostra a mensagem do motivo, tira o cupom dos próximos orçamentos e pede novo orçamento sem cupom', async ({ page, erros }) => {
    const { orcamentos } = await abrir(page, {
      pedido: route => json(route, 409, { erro: 'cupom_invalido', motivo: 'esgotado' }),
    });
    await aplicar(page, 'PROMO030');
    await esperarAplicado(page);
    await chegarRevisao(page);
    await page.locator('#btnIrPagamento').click();

    await expect(page.locator('body')).toContainText(MSG.esgotado);
    await expect.poll(() => orcamentos[orcamentos.length - 1]).not.toHaveProperty('cupom');
    // o código recusado fica no campo, marcado como inválido, e sai dos próximos orçamentos
    await expect(page.locator('#fCupom')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#sumCupom')).toBeHidden();
    await expect(page.locator('#sumPrimeiraFatura')).toBeHidden();
    descartarApi(erros);
  });
});

/* ---------------- Campo recolhido ---------------- */

test.describe('checkout-cupom — campo recolhido atrás de "Tenho um cupom"', { tag: '@CIT-100' }, () => {
  test.use(ORIGEM_API);

  test('sem cupom na URL o campo nasce recolhido; o botão abre e fecha pelo teclado, com aria-expanded e aria-controls', async ({ page, erros }) => {
    await abrir(page);
    const botao = page.getByRole('button', { name: 'Tenho um cupom' });
    await expect(botao).toBeVisible();
    await expect(botao).toHaveAttribute('aria-controls', 'cupomPainel');
    await expect(botao).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#fCupom')).toBeHidden();
    expect((await botao.boundingBox())?.height, 'alvo de toque').toBeGreaterThanOrEqual(44);

    await botao.focus();
    await page.keyboard.press('Enter');
    await expect(botao).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByLabel('Cupom de desconto')).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(botao).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#fCupom')).toBeHidden();
    descartarApi(erros);
  });

  test('recolhido com cupom aplicado, as linhas seguem visíveis; uma recusa no pedido reabre o campo com o motivo', async ({ page, erros }) => {
    await abrir(page, { pedido: route => json(route, 409, { erro: 'cupom_invalido', motivo: 'esgotado' }) });
    await aplicar(page, 'PROMO030');
    await esperarAplicado(page);
    await page.locator('#btnCupomAbrir').click();
    await expect(page.locator('#fCupom')).toBeHidden();
    await expect(page.locator('#sumCupom')).toBeVisible();
    await chegarRevisao(page);
    await page.locator('#btnIrPagamento').click();
    await expect(page.locator('#btnCupomAbrir')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#cupomMsg')).toBeVisible();
    await expect(page.locator('#cupomMsg')).toHaveText(MSG.esgotado);
    descartarApi(erros);
  });

  for (const largura of [1280, 961]) {
    test(`${largura}x900 no modo API, pedido simples (qty5=2): resumo cabe sem barra de rolagem`, async ({ page, erros }) => {
      await page.setViewportSize({ width: largura, height: 900 });
      await abrir(page);
      await page.evaluate(() => document.fonts.ready);
      await expect(page.locator('#orderSummary')).toHaveAttribute('data-total-confirmado', '2000');
      const m = await page.locator('#orderSummary').evaluate(el => ({ scroll: el.scrollHeight, cliente: el.clientHeight }));
      expect(m.scroll).toBeLessThanOrEqual(m.cliente);
      descartarApi(erros);
    });
  }
});

/* ---------------- CA5: mobile ---------------- */

test.describe('checkout-cupom — CA5: mobile (320 e 375 px)', { tag: '@CIT-100' }, () => {
  test.use(ORIGEM_API);

  for (const largura of [320, 375]) {
    test(`CA5 em ${largura} px as linhas do cupom ocupam uma linha cada, o campo e o botão são clicáveis e não há rolagem horizontal`, async ({ page, erros }, testInfo) => {
      await page.setViewportSize({ width: largura, height: 740 });
      await abrir(page);
      await aplicar(page, 'PROMO030');
      await esperarAplicado(page);

      for (const id of ['#sumCupom', '#sumPrimeiraFatura']) {
        const medidas = await page.locator(id).evaluate(el => {
          const caixa = el.getBoundingClientRect();
          return { altura: caixa.height, linha: parseFloat(getComputedStyle(el).lineHeight) };
        });
        expect(Number.isFinite(medidas.linha), `${id}: line-height calculado em px`).toBe(true);
        expect(medidas.altura, `${id} em uma linha`).toBeLessThan(2 * medidas.linha);
      }

      await page.locator('#fCupom').scrollIntoViewIfNeeded();
      await expect(page.locator('#fCupom')).toBeVisible();
      await expect(page.locator('#btnCupom')).toBeVisible();
      await page.locator('#fCupom').click({ trial: true });
      await page.locator('#btnCupom').click({ trial: true });

      const rolagem = await page.evaluate(() => ({ rolagem: document.documentElement.scrollWidth, largura: window.innerWidth }));
      expect(rolagem.rolagem, 'sem rolagem horizontal').toBeLessThanOrEqual(rolagem.largura);
      await page.screenshot({ path: testInfo.outputPath(`cupom-aplicado-${largura}.png`), fullPage: true });
      descartarApi(erros);
    });
  }

  test('CA5 em 320 px a mensagem de erro do cupom cabe na tela, sem rolagem horizontal', async ({ page, erros }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await abrir(page);
    await aplicar(page, 'INDISPON');
    await expect(page.locator('#cupomMsg')).toHaveText(MSG.indisponivel);
    const caixa = await page.locator('#cupomMsg').boundingBox();
    expect(caixa).not.toBeNull();
    expect(caixa.x).toBeGreaterThanOrEqual(0);
    expect(caixa.x + caixa.width).toBeLessThanOrEqual(320);
    const rolagem = await page.evaluate(() => ({ rolagem: document.documentElement.scrollWidth, largura: window.innerWidth }));
    expect(rolagem.rolagem).toBeLessThanOrEqual(rolagem.largura);
    descartarApi(erros);
  });
});
