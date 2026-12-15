// @ts-check
import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures.js';

// CIT-90: a landing e o passo 2 do checkout consultam a disponibilidade real do domínio .com.br pela API
// (GET /api/dominios/disponibilidade?nome=). A API é sempre mockada com page.route; dados fictícios.
// Modo API = origem http://localhost:4200 (a mesma do Vite, presente em ORIGENS_API); modo local = 127.0.0.1 (padrão):
// nenhuma requisição, sem simulação. Como a origem do teste é a da API, a fixture `erros` registra os 4xx/5xx e os
// abortos que o próprio mock provoca: `retirar` os descarta depois de conferir. Prazos de 8 s usam page.clock
// (instalado antes do goto, pausado: só anda por runFor).

const ORIGEM_API = { baseURL: 'http://localhost:4200/citmail/' };
const ROTA_DISP = /\/api\/dominios\/disponibilidade\?/;
const CONTRA_SITE_PUBLICADO = !!process.env.CITMAIL_BASE_URL;

const TXT_INDISPONIVEL = 'Não foi possível verificar agora; confirmamos na contratação.';
const TXT_NEUTRO = 'Confirmamos a disponibilidade do domínio na contratação.';
const TXT_TLD = 'Por enquanto vendemos só domínios .com.br.';
const TXT_INVALIDO = 'Use de 2 a 26 letras, números ou hífen, sem hífen no início ou no fim e não só números.';
const TXT_AVISO = 'O registro é feito pela nossa equipe depois do pagamento e pode levar alguns dias úteis; o e-mail não fica ativo na hora.';

/* ---------------- mocks e utilidades ---------------- */

/** @param {any} route @param {number} status @param {any} corpo @param {Record<string, string>} [headers] */
const json = (route, status, corpo, headers = {}) =>
  route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(corpo) });

/** @param {any} route @param {'disponivel' | 'ocupado' | 'indisponivel'} situacao */
const situacao = (route, situacao) => {
  const nome = new URL(route.request().url()).searchParams.get('nome');
  return json(route, 200, { dominio: `${nome}.com.br`, situacao });
};

/**
 * Retira da fixture `erros` o que o próprio mock provoca na rota de disponibilidade (status e abortos).
 * @param {string[]} erros
 * @param {...string} tipos status ("429") ou tipo de falha ("ERR_ABORTED")
 */
function retirar(erros, ...tipos) {
  for (let i = erros.length - 1; i >= 0; i--) {
    const [prefixo, ...resto] = erros[i].split(' ');
    if (ROTA_DISP.test(resto.join(' ')) && tipos.some(t => prefixo === t || prefixo === `net::${t}`)) erros.splice(i, 1);
  }
}

/**
 * O passo 3 pede o orçamento logo ao abrir; se o teste termina com essa requisição em voo, o navegador a aborta.
 * Descarta só esse aborto (não é o que as specs verificam).
 * @param {string[]} erros
 */
function retirarAbortoOrcamento(erros) {
  for (let i = erros.length - 1; i >= 0; i--) if (/^net::ERR_ABORTED .*\/api\/orcamento$/.test(erros[i])) erros.splice(i, 1);
}

/** Porta que o teste abre para soltar uma resposta segurada. */
function porta() {
  /** @type {() => void} */
  let abrir = () => {};
  const espera = new Promise(resolve => { abrir = () => resolve(undefined); });
  return { abrir, espera };
}

/** @typedef {(route: any, nome: string, n: number) => any} Resposta */

/**
 * Registra o mock da consulta e conta as requisições (nome consultado, em ordem).
 * @param {import('@playwright/test').Page} page
 * @param {Resposta} responder
 */
async function mockarConsulta(page, responder) {
  /** @type {string[]} */
  const consultas = [];
  await page.route(ROTA_DISP, route => {
    const nome = new URL(route.request().url()).searchParams.get('nome') ?? '';
    consultas.push(nome);
    return Promise.resolve(responder(route, nome, consultas.length)).catch(() => {}); // fulfill após abort lança
  });
  return consultas;
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {boolean} relogio
 * @param {string} pagina
 */
async function abrirPagina(page, relogio, pagina) {
  if (relogio) await page.clock.install();
  await page.goto(pagina);
  await page.waitForLoadState('networkidle'); // evita a recarga do Vite na 1ª carga a frio
  if (relogio) await page.clock.pauseAt(new Date(Date.now() + 5000));
}

/** Requisições à rota de disponibilidade (para conferir "0 requisições" sem depender do mock). */
function contarRequisicoes(/** @type {import('@playwright/test').Page} */ page) {
  /** @type {string[]} */
  const urls = [];
  page.on('request', req => { if (ROTA_DISP.test(req.url())) urls.push(req.url()); });
  return urls;
}

/* ================= landing, modo API ================= */

test.describe('dominio-disponibilidade — landing (modo API)', { tag: '@CIT-90' }, () => {
  test.skip(CONTRA_SITE_PUBLICADO, 'depende do Vite em localhost:4200 e de mocks de API');
  test.use(ORIGEM_API);

  /**
   * @param {import('@playwright/test').Page} page
   * @param {Resposta} responder
   * @param {{ relogio?: boolean }} [o]
   */
  async function abrir(page, responder, o = {}) {
    const consultas = await mockarConsulta(page, responder);
    await abrirPagina(page, !!o.relogio, 'index.html');
    return consultas;
  }

  /** @param {import('@playwright/test').Page} page @param {string} nome */
  async function buscar(page, nome) {
    await page.locator('#domainInput').fill(nome);
    await page.locator('#domainCheckBtn').click();
  }

  test('CA-L1 domínio ocupado pela API mostra "já está registrado" com 1 requisição', async ({ page, erros }) => {
    const consultas = await abrir(page, route => situacao(route, 'ocupado'));
    await buscar(page, 'exemplo-ocupado');
    await expect(page.locator('#domainResult .domain-taken')).toContainText('exemplo-ocupado.com.br já está registrado.');
    expect(consultas).toEqual(['exemplo-ocupado']);
  });

  test('CA-L1 assets/landing.js não traz mais a lista fixa de ocupados nem o atraso de 1200 ms', async () => {
    const fonte = readFileSync(new URL('../assets/landing.js', import.meta.url), 'utf8');
    expect(fonte).not.toMatch(/['"](citmail|google|microsoft)['"]/);
    expect(fonte).not.toMatch(/\b1200\b/);
  });

  test('CA-L2 domínio livre mostra "está livre", o aviso de registro manual e o link Contratar', async ({ page, erros }) => {
    await abrir(page, route => situacao(route, 'disponivel'));
    await buscar(page, 'empresaficticia50');
    const livre = page.locator('#domainResult .domain-available');
    await expect(livre).toContainText('empresaficticia50.com.br está livre.');
    await expect(page.locator('#domainResult .domain-aviso')).toContainText(TXT_AVISO);
    await expect(livre.locator('a.domain-contratar')).toHaveText('Contratar →');
    await expect(livre.locator('a.domain-contratar')).toHaveAttribute('href', '#pricing');
  });

  test('CA-L2 o nome consultado entra como texto, nunca como HTML', async ({ page, erros }) => {
    await abrir(page, route => json(route, 200, { dominio: '<img src=x onerror=alert(1)>.com.br', situacao: 'ocupado' }));
    /** @type {string[]} */
    const dialogos = [];
    page.on('dialog', d => { dialogos.push(d.message()); d.dismiss().catch(() => {}); });
    await buscar(page, 'exemplo-ocupado');
    // `dominio` diferente do consultado é descartado (estado indisponível); nada do corpo vira HTML.
    await expect(page.locator('#domainResult .domain-indisponivel')).toContainText(TXT_INDISPONIVEL);
    await expect(page.locator('#domainResult img')).toHaveCount(0);
    expect(dialogos).toEqual([]);
  });

  test('CA-L3 situação "indisponivel" da API mostra a mensagem de falha com o fluxo seguindo', async ({ page, erros }) => {
    await abrir(page, route => situacao(route, 'indisponivel'));
    await buscar(page, 'empresaficticia50');
    await expect(page.locator('#domainResult .domain-indisponivel')).toContainText(TXT_INDISPONIVEL);
    await expect(page.locator('#domainResult .domain-taken, #domainResult .domain-available')).toHaveCount(0);
  });

  test('CA-L3 503 da API mostra a mensagem de falha', async ({ page, erros }) => {
    await abrir(page, route => json(route, 503, { erro: 'consulta_indisponivel' }));
    await buscar(page, 'empresaficticia50');
    await expect(page.locator('#domainResult .domain-indisponivel')).toContainText(TXT_INDISPONIVEL);
    retirar(erros, '503');
  });

  test('CA-L3 falha de rede mostra a mensagem de falha', async ({ page, erros }) => {
    await abrir(page, route => route.abort());
    await buscar(page, 'empresaficticia50');
    await expect(page.locator('#domainResult .domain-indisponivel')).toContainText(TXT_INDISPONIVEL);
    retirar(erros, 'ERR_FAILED', 'ERR_ABORTED');
  });

  test('CA-L3 resposta que passa de 8 s mostra a mensagem de falha e aborta a requisição', async ({ page, erros }) => {
    const { abrir: soltar, espera } = porta();
    await abrir(page, async route => { await espera; return situacao(route, 'disponivel'); }, { relogio: true });
    await buscar(page, 'empresaficticia50');
    await expect(page.locator('#domainResult .domain-loading')).toContainText('Verificando disponibilidade…');
    await page.clock.runFor(7900);
    await expect(page.locator('#domainResult .domain-indisponivel')).toHaveCount(0);
    await page.clock.runFor(200);
    await expect(page.locator('#domainResult .domain-indisponivel')).toContainText(TXT_INDISPONIVEL);
    soltar();
    retirar(erros, 'ERR_ABORTED');
  });

  test('CA-L3 resposta 200 de outro domínio ou com situação desconhecida mostra a mensagem de falha', async ({ page, erros }) => {
    await abrir(page, (route, _nome, n) => json(route, 200, n === 1
      ? { dominio: 'outro-nome.com.br', situacao: 'disponivel' }
      : { dominio: 'empresaficticia50.com.br', situacao: 'talvez' }));
    await buscar(page, 'empresaficticia50');
    await expect(page.locator('#domainResult .domain-indisponivel')).toContainText(TXT_INDISPONIVEL);
    await expect(page.locator('#domainResult .domain-taken, #domainResult .domain-available')).toHaveCount(0);
    await page.locator('#domainCheckBtn').click();
    await expect(page.locator('#domainResult .domain-indisponivel')).toContainText(TXT_INDISPONIVEL);
    await expect(page.locator('#domainResult .domain-taken, #domainResult .domain-available')).toHaveCount(0);
  });

  test('CA-L6 com a origem na API e a rota em 404 (DOMINIOS_HABILITADO desligada) mostra o aviso neutro', async ({ page, erros }) => {
    const consultas = await abrir(page, route => json(route, 404, { erro: 'nao_encontrado' }));
    await buscar(page, 'empresaficticia50');
    await expect(page.locator('#domainResult .domain-neutro')).toContainText(TXT_NEUTRO);
    await expect(page.locator('#domainResult .domain-indisponivel, #domainResult .domain-taken, #domainResult .domain-available')).toHaveCount(0);
    expect(consultas).toEqual(['empresaficticia50']);
    retirar(erros, '404');
  });

  test('CA-L3 429 mostra o tempo de espera do corpo', async ({ page, erros }) => {
    await abrir(page, route => json(route, 429, { erro: 'muitas_tentativas', esperaSegundos: 30 }, { 'retry-after': '30' }));
    await buscar(page, 'empresaficticia50');
    await expect(page.locator('#domainResult .domain-indisponivel')).toContainText('Muitas consultas seguidas. Tente de novo em 30 s.');
    retirar(erros, '429');
  });

  test('CA-L3 429 sem esperaSegundos válido mostra "Tente de novo em instantes."', async ({ page, erros }) => {
    await abrir(page, route => json(route, 429, { erro: 'muitas_tentativas' }));
    await buscar(page, 'empresaficticia50');
    await expect(page.locator('#domainResult .domain-indisponivel')).toContainText('Muitas consultas seguidas. Tente de novo em instantes.');
    retirar(erros, '429');
  });

  for (const nome of ['a', '-ab', '123', 'ab--cd', 'ação']) {
    test(`CA-L4 nome inválido "${nome}" mostra a regra de nome sem requisição`, async ({ page, erros }) => {
      const consultas = await abrir(page, route => situacao(route, 'disponivel'));
      await buscar(page, nome);
      await expect(page.locator('#domainResult .domain-invalido')).toContainText(TXT_INVALIDO);
      expect(consultas).toEqual([]);
    });
  }

  test('CA-L4 outro TLD válido mostra "só domínios .com.br" sem requisição', async ({ page, erros }) => {
    const consultas = await abrir(page, route => situacao(route, 'disponivel'));
    await buscar(page, 'exemplo.net.br');
    await expect(page.locator('#domainResult .domain-invalido')).toContainText(TXT_TLD);
    expect(consultas).toEqual([]);
  });

  test('CA-L4 "www.Exemplo.com.br." consulta o rótulo normalizado "exemplo"', async ({ page, erros }) => {
    const consultas = await abrir(page, route => situacao(route, 'disponivel'));
    await buscar(page, 'www.Exemplo.com.br.');
    await expect(page.locator('#domainResult .domain-available')).toContainText('exemplo.com.br está livre.');
    expect(consultas).toEqual(['exemplo']);
  });

  test('CA-L5 com dois cliques e a 1ª resposta mais lenta, vale a resposta do 2º clique', async ({ page, erros }) => {
    const { abrir: soltar, espera } = porta();
    const consultas = await abrir(page, async (route, _nome, n) => {
      if (n === 1) { await espera; return situacao(route, 'ocupado'); }
      return situacao(route, 'disponivel');
    });
    await buscar(page, 'empresaficticia50');
    await expect.poll(() => consultas.length).toBe(1);
    await page.locator('#domainCheckBtn').click();
    await expect(page.locator('#domainResult .domain-available')).toContainText('empresaficticia50.com.br está livre.');
    soltar();
    await page.waitForTimeout(300);
    await expect(page.locator('#domainResult .domain-available')).toBeVisible();
    await expect(page.locator('#domainResult .domain-taken')).toHaveCount(0);
    retirar(erros, 'ERR_ABORTED');
  });

  test('CA-L5 editar o campo depois do resultado limpa o resultado', async ({ page, erros }) => {
    await abrir(page, route => situacao(route, 'disponivel'));
    await buscar(page, 'empresaficticia50');
    await expect(page.locator('#domainResult .domain-available')).toBeVisible();
    await page.locator('#domainInput').fill('empresaficticia51');
    await expect(page.locator('#domainResult')).toHaveText('');
  });

  test('CA-L5 editar o campo com a consulta em voo descarta a resposta', async ({ page, erros }) => {
    const { abrir: soltar, espera } = porta();
    const consultas = await abrir(page, async route => { await espera; return situacao(route, 'ocupado'); });
    await buscar(page, 'empresaficticia50');
    await expect.poll(() => consultas.length).toBe(1);
    await page.locator('#domainInput').fill('empresaficticia51');
    soltar();
    await page.waitForTimeout(300);
    await expect(page.locator('#domainResult')).toHaveText('');
    retirar(erros, 'ERR_ABORTED');
  });

  test('CA-L7 o campo mostra o sufixo fixo .com.br e a abertura da seção cita a consulta, sem "parece livre"', async ({ page, erros }) => {
    await abrir(page, route => situacao(route, 'disponivel'));
    await expect(page.locator('#domainSuffix')).toHaveText('.com.br');
    const abertura = page.locator('#domain-search .domain-search-inner > p').first();
    await expect(abertura).toContainText('consulte a disponibilidade do domínio .com.br');
    await expect(abertura).not.toContainText('parece livre');
  });
});

/* ================= landing, modo local ================= */

test.describe('dominio-disponibilidade — landing (modo local)', { tag: '@CIT-90' }, () => {
  test.skip(CONTRA_SITE_PUBLICADO, 'o smoke da homologação cobre a landing publicada em paginas.spec.js');

  test('CA-L6 a busca no modo local mostra só o aviso neutro e não faz requisição à API', async ({ page, erros }) => {
    /** @type {string[]} */
    const apis = [];
    page.on('request', req => { if (new URL(req.url()).pathname.includes('/api/')) apis.push(req.url()); });
    await page.goto('index.html');
    await page.locator('#domainInput').fill('empresaficticia50');
    await page.locator('#domainCheckBtn').click();
    await expect(page.locator('#domainResult .domain-neutro')).toContainText(TXT_NEUTRO);
    await expect(page.locator('#domainResult .domain-indisponivel, #domainResult .domain-taken, #domainResult .domain-available')).toHaveCount(0);
    await expect(page.locator('#domainResult')).not.toContainText('empresaficticia50');
    expect(apis).toEqual([]);
  });
});

/* ================= checkout, modo API ================= */

/** Resposta mínima de /api/orcamento, só para o passo 3 do checkout não depender do Vite. */
function orcamento(/** @type {any} */ corpo) {
  const itens = Object.entries(corpo.contas ?? {})
    .filter(([, q]) => /** @type {number} */ (q) > 0)
    .map(([chave, q], i) => {
      const quantidade = /** @type {number} */ (q);
      const subtotal = i === 0 ? 12345 : 0;
      return {
        tipo: 'conta', chave, quantidade,
        unit_atual_centavos: Math.floor(subtotal / quantidade), unit_tabela_centavos: Math.floor(subtotal / quantidade),
        unit_cobrado_centavos: Math.floor(subtotal / quantidade),
        tabela_centavos: subtotal, atual_centavos: subtotal, subtotal_centavos: subtotal, descontos: [],
      };
    });
  return {
    versao_tabela: '2099-01-01.1', ciclo: corpo.ciclo, itens, avulsos: [],
    totais: {
      recorrente_mensal_centavos: 12345,
      recorrente_ciclo_centavos: corpo.ciclo === 'anual' ? 12345 * 12 : 12345,
      tabela_mensal_centavos: 12345, economia_mensal_centavos: 0, avulso_centavos: 0,
    },
  };
}

/** Do passo 1 ao passo 2, com 2 contas de 25 GB. @param {import('@playwright/test').Page} page */
async function irParaPasso2(page) {
  await page.evaluate(() => ckChangeQty('25gb', 2));
  await page.locator('#btnStep1Next').click();
  await expect(page.locator('#step2')).toHaveClass(/active/);
}

/** @param {import('@playwright/test').Page} page @param {string} nome */
async function digitarDominioNovo(page, nome) {
  await page.locator('#doptBr').click();
  await page.locator('#fDomNew').fill(nome);
}

test.describe('dominio-disponibilidade — checkout (modo API)', { tag: '@CIT-90' }, () => {
  test.skip(CONTRA_SITE_PUBLICADO, 'depende do Vite em localhost:4200 e de mocks de API');
  test.use(ORIGEM_API);
  test.afterEach(({ erros }) => retirarAbortoOrcamento(erros));

  /**
   * @param {import('@playwright/test').Page} page
   * @param {Resposta} responder
   * @param {{ relogio?: boolean }} [o]
   */
  async function abrir(page, responder, o = {}) {
    await page.route('**/viacep.com.br/**', route => route.fulfill({ json: { erro: true } }));
    await page.route('**/api/orcamento', route => json(route, 200, orcamento(route.request().postDataJSON())));
    const consultas = await mockarConsulta(page, responder);
    await abrirPagina(page, !!o.relogio, 'checkout.html');
    await irParaPasso2(page);
    return consultas;
  }

  const status = (/** @type {import('@playwright/test').Page} */ page) => page.locator('#dominioStatus');
  const proximo = (/** @type {import('@playwright/test').Page} */ page) => page.locator('#btnStep2Next');

  test('CA-C1 a consulta vem antes do passo 3 e o domínio livre avança', async ({ page, erros }) => {
    const { abrir: soltar, espera } = porta();
    /** @type {string[]} */
    const pedidos = [];
    page.on('request', req => { if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/api/pedidos')) pedidos.push(req.url()); });
    const consultas = await abrir(page, async route => { await espera; return situacao(route, 'disponivel'); });
    await digitarDominioNovo(page, 'empresaficticia50');
    await proximo(page).click();
    await expect.poll(() => consultas.length).toBe(1);
    expect(consultas).toEqual(['empresaficticia50']);
    await expect(page.locator('#step3')).not.toHaveClass(/active/);
    soltar();
    await expect(page.locator('#step3')).toHaveClass(/active/);
    expect(pedidos).toEqual([]);
  });

  test('CA-C2 domínio ocupado não avança e mostra o aviso com "Usar domínio existente"', async ({ page, erros }) => {
    await abrir(page, route => situacao(route, 'ocupado'));
    await digitarDominioNovo(page, 'exemplo-ocupado');
    await proximo(page).click();
    await expect(status(page)).toContainText('exemplo-ocupado.com.br já está registrado.');
    await expect(page.locator('#usarExistenteBtn')).toBeVisible();
    await expect(page.locator('#usarExistenteBtn')).toHaveText('Usar domínio existente');
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await expect(page.locator('#step3')).not.toHaveClass(/active/);
  });

  test('CA-C2 "Usar domínio existente" seleciona a opção, preenche o nome, foca o campo e avança sem nova consulta', async ({ page, erros }) => {
    const consultas = await abrir(page, route => situacao(route, 'ocupado'));
    await digitarDominioNovo(page, 'exemplo-ocupado');
    await proximo(page).click();
    await page.locator('#usarExistenteBtn').click();
    await expect(page.locator('#doptExist')).toHaveClass(/selected/);
    await expect(page.locator('#fDomExist')).toHaveValue('exemplo-ocupado.com.br');
    await expect(page.locator('#fDomExist')).toBeFocused();
    await proximo(page).click();
    await expect(page.locator('#step3')).toHaveClass(/active/);
    expect(consultas).toEqual(['exemplo-ocupado']);
  });

  for (const [rotulo, responder, descartes] of /** @type {[string, Resposta, string[]][]} */ ([
    ['situação "indisponivel"', route => situacao(route, 'indisponivel'), []],
    ['429', route => json(route, 429, { erro: 'muitas_tentativas', esperaSegundos: 30 }, { 'retry-after': '30' }), ['429']],
    ['503', route => json(route, 503, { erro: 'consulta_indisponivel' }), ['503']],
    ['falha de rede', route => route.abort(), ['ERR_FAILED', 'ERR_ABORTED']],
  ])) {
    test(`CA-C3 consulta com ${rotulo} deixa seguir para o passo 3`, async ({ page, erros }) => {
      await abrir(page, responder);
      await digitarDominioNovo(page, 'empresaficticia50');
      await proximo(page).click();
      await expect(page.locator('#step3')).toHaveClass(/active/);
      retirar(erros, ...descartes);
    });
  }

  test('CA-C3 durante a consulta o botão fica desabilitado e o status diz "Verificando disponibilidade…"', async ({ page, erros }) => {
    const { abrir: soltar, espera } = porta();
    const consultas = await abrir(page, async route => { await espera; return situacao(route, 'disponivel'); });
    await digitarDominioNovo(page, 'empresaficticia50');
    await proximo(page).click();
    await expect.poll(() => consultas.length).toBe(1);
    await expect(proximo(page)).toBeDisabled();
    await expect(status(page)).toContainText('Verificando disponibilidade…');
    soltar();
    await expect(page.locator('#step3')).toHaveClass(/active/);
  });

  test('CA-C3 consulta que passa de 8 s é abandonada e o fluxo segue para o passo 3', async ({ page, erros }) => {
    const { abrir: soltar, espera } = porta();
    await abrir(page, async route => { await espera; return situacao(route, 'ocupado'); }, { relogio: true });
    await digitarDominioNovo(page, 'empresaficticia50');
    await proximo(page).click();
    await page.clock.runFor(7900);
    await expect(page.locator('#step3')).not.toHaveClass(/active/);
    await page.clock.runFor(200);
    await expect(page.locator('#step3')).toHaveClass(/active/);
    soltar();
    retirar(erros, 'ERR_ABORTED');
  });

  test('CA-C4 voltar ao passo 2 sem editar o nome e avançar não consulta de novo', async ({ page, erros }) => {
    const consultas = await abrir(page, route => situacao(route, 'disponivel'));
    await digitarDominioNovo(page, 'empresaficticia50');
    await proximo(page).click();
    await expect(page.locator('#step3')).toHaveClass(/active/);
    await page.locator('#step3 [data-ir-passo="2"]').click();
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await proximo(page).click();
    await expect(page.locator('#step3')).toHaveClass(/active/);
    expect(consultas).toEqual(['empresaficticia50']);
  });

  test('CA-C4 editar o nome oculta o status e a próxima tentativa consulta o novo nome', async ({ page, erros }) => {
    const consultas = await abrir(page, (route, nome) => situacao(route, nome === 'exemplo-ocupado' ? 'ocupado' : 'disponivel'));
    await digitarDominioNovo(page, 'exemplo-ocupado');
    await proximo(page).click();
    await expect(status(page)).toContainText('já está registrado.');
    await page.locator('#fDomNew').fill('empresaficticia50');
    await expect(status(page)).toHaveClass(/is-hidden/);
    await proximo(page).click();
    await expect(page.locator('#step3')).toHaveClass(/active/);
    expect(consultas).toEqual(['exemplo-ocupado', 'empresaficticia50']);
  });

  test('CA-C4 resposta atrasada de um nome anterior não muda a tela', async ({ page, erros }) => {
    const { abrir: soltar, espera } = porta();
    const consultas = await abrir(page, async (route, nome) => {
      if (nome === 'nomeanterior') { await espera; return situacao(route, 'ocupado'); }
      return situacao(route, 'disponivel');
    });
    await digitarDominioNovo(page, 'nomeanterior');
    await proximo(page).click();
    await expect.poll(() => consultas.length).toBe(1);
    await page.locator('#fDomNew').fill('nomenovo');
    soltar();
    await page.waitForTimeout(300);
    await expect(status(page)).toHaveClass(/is-hidden/);
    await expect(page.locator('#usarExistenteBtn')).toBeHidden();
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await proximo(page).click();
    await expect(page.locator('#step3')).toHaveClass(/active/);
    expect(consultas).toEqual(['nomeanterior', 'nomenovo']);
    retirar(erros, 'ERR_ABORTED');
  });

  test('CA-C4 com "Já tenho domínio" não há consulta', async ({ page, erros }) => {
    const consultas = await abrir(page, route => situacao(route, 'ocupado'));
    await page.locator('#doptExist').click();
    await page.locator('#fDomExist').fill('minhaempresa.com.br');
    await proximo(page).click();
    await expect(page.locator('#step3')).toHaveClass(/active/);
    expect(consultas).toEqual([]);
  });

  test('CA-C4 voltar ao passo 1 durante a consulta descarta a resposta e permite consultar de novo', async ({ page, erros }) => {
    const { abrir: soltar, espera } = porta();
    const consultas = await abrir(page, async (route, _nome, n) => {
      if (n === 1) { await espera; }
      return situacao(route, 'disponivel');
    });
    await digitarDominioNovo(page, 'empresaficticia50');
    await proximo(page).click();
    await expect.poll(() => consultas.length).toBe(1);
    await page.locator('#step2 [data-ir-passo="1"]').click();
    await expect(page.locator('#step1')).toHaveClass(/active/);

    soltar();
    await page.waitForTimeout(300);
    await expect(page.locator('#step1')).toHaveClass(/active/);
    await expect(page.locator('#step3')).not.toHaveClass(/active/);
    await expect(status(page)).toHaveClass(/is-hidden/);
    await expect(proximo(page)).not.toBeDisabled();

    await page.locator('#btnStep1Next').click();
    await expect(page.locator('#step2')).toHaveClass(/active/);
    await proximo(page).click();
    await expect(page.locator('#step3')).toHaveClass(/active/);
    expect(consultas).toEqual(['empresaficticia50', 'empresaficticia50']);
    retirar(erros, 'ERR_ABORTED');
  });
});

/* ================= checkout, modo local ================= */

test.describe('dominio-disponibilidade — checkout (modo local)', { tag: '@CIT-90' }, () => {
  test.skip(CONTRA_SITE_PUBLICADO, 'o smoke da homologação cobre o checkout publicado em paginas.spec.js');

  test('CA-C5 sem API (modo local) o passo 2 avança para o passo 3 sem nenhuma requisição a /api/', async ({ page, erros }) => {
    /** @type {string[]} */
    const apis = [];
    page.on('request', req => { if (new URL(req.url()).pathname.includes('/api/')) apis.push(req.url()); });
    await page.route('**/viacep.com.br/**', route => route.fulfill({ json: { erro: true } }));
    await page.goto('checkout.html');
    await irParaPasso2(page);
    await digitarDominioNovo(page, 'empresaficticia50');
    await page.locator('#btnStep2Next').click();
    await expect(page.locator('#step3')).toHaveClass(/active/);
    await expect(page.locator('#dominioStatus')).toHaveClass(/is-hidden/);
    expect(apis).toEqual([]);
  });
});

/* ================= comuns ================= */

test.describe('dominio-disponibilidade — layout e versões', { tag: '@CIT-90' }, () => {
  test.skip(CONTRA_SITE_PUBLICADO, 'depende do Vite em localhost:4200 e de mocks de API');
  test.use(ORIGEM_API);
  test.afterEach(({ erros }) => retirarAbortoOrcamento(erros));

  /** Nada vaza para os lados e o elemento cabe inteiro na janela. */
  async function cabe(/** @type {import('@playwright/test').Page} */ page, /** @type {string} */ seletor) {
    const { rolagem, largura } = await page.evaluate(() => ({
      rolagem: document.documentElement.scrollWidth, largura: window.innerWidth,
    }));
    expect(rolagem, 'scrollWidth').toBeLessThanOrEqual(largura);
    const caixa = await page.locator(seletor).boundingBox();
    expect(caixa, `${seletor} visível`).not.toBeNull();
    expect(/** @type {any} */ (caixa).x, `${seletor} à esquerda`).toBeGreaterThanOrEqual(0);
    expect(/** @type {any} */ (caixa).x + /** @type {any} */ (caixa).width, `${seletor} à direita`).toBeLessThanOrEqual(largura);
  }

  test('CA-R1 landing a 375 px: ocupado, livre com aviso e indisponível cabem na tela', async ({ page, erros }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const respostas = ['ocupado', 'disponivel', 'indisponivel'];
    await mockarConsulta(page, route => situacao(route, /** @type {any} */ (respostas.shift())));
    await abrirPagina(page, false, 'index.html');
    for (const alvo of ['.domain-taken', '.domain-available', '.domain-indisponivel']) {
      await page.locator('#domainInput').fill('empresaficticia50');
      await page.locator('#domainCheckBtn').click();
      await expect(page.locator(`#domainResult ${alvo}`)).toBeVisible();
      await cabe(page, `#domainResult ${alvo}`);
      if (alvo === '.domain-available') {
        await expect(page.locator('#domainResult .domain-aviso')).toBeVisible();
        await cabe(page, '#domainResult .domain-aviso');
        await cabe(page, '#domainResult a.domain-contratar');
      }
    }
  });

  test('CA-R1 checkout a 320 px: o aviso de ocupado e o botão "Usar domínio existente" cabem na tela', async ({ page, erros }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.route('**/viacep.com.br/**', route => route.fulfill({ json: { erro: true } }));
    await page.route('**/api/orcamento', route => json(route, 200, orcamento(route.request().postDataJSON())));
    await mockarConsulta(page, route => situacao(route, 'ocupado'));
    await abrirPagina(page, false, 'checkout.html');
    await irParaPasso2(page);
    await digitarDominioNovo(page, 'exemplo-ocupado');
    await page.locator('#btnStep2Next').click();
    await expect(page.locator('#usarExistenteBtn')).toBeVisible();
    await cabe(page, '#dominioStatus');
    await cabe(page, '#usarExistenteBtn');
  });

  test('CA-R3 as páginas referenciam landing.js?v=8, landing.css?v=3 e checkout.js?v=16', async () => {
    const ler = (/** @type {string} */ arquivo) => readFileSync(new URL(`../${arquivo}`, import.meta.url), 'utf8');
    expect(ler('index.html')).toContain('assets/landing.js?v=8');
    for (const pagina of ['index.html', 'termos.html', 'pedido.html']) {
      expect(ler(pagina), `landing.css?v= em ${pagina}`).toContain('assets/landing.css?v=3');
    }
    expect(ler('checkout.html')).toContain('assets/checkout.js?v=16');
    expect(ler('checkout.html')).toContain('assets/checkout.css?v=10');
  });
});
