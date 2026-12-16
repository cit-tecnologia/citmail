// @ts-check
import { test, expect } from './fixtures.js';
import {
  BASE_API, CONTRA_SITE_PUBLICADO, EMAIL,
  mockarPainel, chamadas, descartarPainel, abrirMenuSeMobile,
} from './painel-mock.js';

// CIT-355: modo restrito do painel para conta suspensa por inadimplência. Modo API (localhost:4200); /sessao, /suspensao
// e as demais rotas vêm de tests/painel-mock.js (`estado` vivo: a spec troca `modo`, `suspensao`, `corpoSuspensao` e
// `corpo403` no meio do teste). A API real (allowlist, 403, /suspensao) é provada em api/test/painel-suspensao.test.js.
// Só dados fictícios. Ver .omc/plans/CIT-355.md.

const CHAVE_DESTINO = 'citmail.painel.destino';
const ROTAS_DE_SECAO = /** @type {const} */ (['resumo', 'caixas', 'dns', 'faturas', 'dados', 'cancelamento']);
const URL_PAGAR = 'https://sandbox.asaas.com/i/abc123';
const CONTA_SUSPENSA = { erro: 'conta_suspensa' };

const MSG_AVISO = 'Sua conta está suspensa por falta de pagamento.';
const MSG_ORIENTACAO = 'Pague as faturas de contas de e-mail em aberto para reativar o acesso. A reativação é automática depois da confirmação do pagamento; recarregue a página mais tarde.';
const MSG_SEM_LINK = 'Não foi possível carregar o link da fatura agora. Ela também foi enviada por e-mail.';
const MSG_SEM_FATURAS = 'Não há fatura em aberto. Se você já pagou, a reativação é automática depois da confirmação; recarregue a página mais tarde.';
const MSG_ERRO = 'Não foi possível carregar as faturas agora.';

/** @param {any} [extra] */
const fatura = (extra = {}) => ({ tipo: 'contas', vencimento: '2026-12-05', situacao: 'aberta', valor_centavos: 4990, pagar_url: URL_PAGAR, ...extra });

/** Corpo de GET /dns com o botão "Verificar agora" disponível. */
const DNS_AGUARDANDO = {
  estado: 'aguardando_publicacao', dominio: 'exemplo.com.br', dkim: 'configurado', nsStatus: null, situacao: 'aguardando_registros',
  verificadoEm: null, ultimaVerificacaoEm: '2026-12-13T12:00:00Z', aviso48h: false,
  registros: [{ tipo: 'MX', nome: 'exemplo.com.br', valor: 'mx.exemplo-mail.com.br', prioridade: 10, obrigatorio: true, status: 'ok' }],
};

/** Total de requisições às seções (tudo menos /sessao e /suspensao). @param {any} estado */
const requisicoesDeSecao = estado => ROTAS_DE_SECAO.reduce((n, rota) => n + chamadas(estado, rota), 0);

/** Abre o painel com a sessão mockada e espera o e-mail pintado. @param {import('@playwright/test').Page} page @param {any} [inicial] @param {string} [url] */
async function abrir(page, inicial = {}, url = 'painel.html') {
  const estado = await mockarPainel(page, { sessao: 200, ...inicial });
  await page.goto(url);
  await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
  return estado;
}

/** Abre em modo restrito e espera a tela da suspensão. @param {import('@playwright/test').Page} page @param {any} [inicial] @param {string} [url] */
async function abrirRestrito(page, inicial = {}, url = 'painel.html') {
  const estado = await abrir(page, { modo: 'restrito', ...inicial }, url);
  await expect(page.locator('#sec-suspensao')).toHaveClass(/active/);
  return estado;
}

/** Sessão a partir de agora em modo restrito, como se a conta tivesse sido suspensa no meio da sessão. @param {any} estado */
const suspender = estado => { estado.modo = 'restrito'; };

/** @param {import('@playwright/test').Page} page @param {'pagehide'|'pageshow'} tipo */
const transicao = (page, tipo) => page.evaluate(t => window.dispatchEvent(new PageTransitionEvent(t, { persisted: true })), tipo);

/** @param {import('@playwright/test').Page} page */
const semRolagem = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

/** Fim do 403: nova consulta a /sessao, tela restrita e fora do login. @param {import('@playwright/test').Page} page @param {any} estado */
async function esperarModoRestrito(page, estado) {
  await expect.poll(() => chamadas(estado, 'sessao'), { message: 'GET /sessao depois do 403' }).toBe(2);
  await expect(page.locator('body')).toHaveClass(/modo-restrito/);
  await expect(page.locator('#sec-suspensao')).toHaveClass(/active/);
  expect(page.url()).not.toContain('login.html');
}

test.describe('CIT-355 painel: modo restrito da conta suspensa', { tag: '@CIT-355' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test.describe('CA1 — modo restrito', () => {
    test('CA1 sessão restrita: só a tela da suspensão, menu oculto, título "Conta suspensa" e Sair alcançável', async ({ page, erros }) => {
      await abrirRestrito(page);
      await expect(page.locator('body')).toHaveClass(/modo-restrito/);
      const itens = page.locator('.sidebar-nav .nav-item');
      await expect(itens).toHaveCount(7);
      for (const item of await itens.all()) await expect(item).toBeHidden();
      await expect(page.locator('#sec-dashboard')).toBeHidden();
      await expect(page.locator('#topbarTitle')).toHaveText('Conta suspensa');
      await abrirMenuSeMobile(page);
      await expect(page.locator('#btnSair')).toBeVisible();
      descartarPainel(erros);
    });

    test('CA1 modo restrito não faz nenhuma requisição às seções e consulta /suspensao uma vez', async ({ page, erros }) => {
      const estado = await abrirRestrito(page);
      await expect(page.locator('#suspensaoCarregando')).toBeHidden();
      await expect(page.locator('#suspensaoSemFaturas')).toBeVisible();
      expect(requisicoesDeSecao(estado)).toBe(0);
      expect(chamadas(estado, 'suspensao')).toBe(1);
      descartarPainel(erros);
    });

    for (const hash of ['#financeiro', '#dns']) {
      test(`CA1 o hash ${hash} é ignorado: continua em #sec-suspensao, sem requisição às seções`, async ({ page, erros }) => {
        const estado = await abrirRestrito(page, {}, `painel.html${hash}`);
        await expect(page.locator('#suspensaoSemFaturas')).toBeVisible();
        await expect(page.locator('#sec-suspensao')).toHaveClass(/active/);
        await expect(page.locator(`#sec-${hash.slice(1)}`)).not.toHaveClass(/active/);
        expect(requisicoesDeSecao(estado)).toBe(0);
        descartarPainel(erros);
      });
    }

    test('CA1 hashchange para #dados em modo restrito não muda a tela nem pede a seção', async ({ page, erros }) => {
      const estado = await abrirRestrito(page);
      // Resolve depois dos ouvintes do hashchange (o do painel foi registrado antes).
      await page.evaluate(() => new Promise(r => {
        window.addEventListener('hashchange', () => setTimeout(r), { once: true });
        location.hash = '#dados';
      }));
      await expect(page.locator('#suspensaoSemFaturas')).toBeVisible();
      await expect(page.locator('#sec-suspensao')).toHaveClass(/active/);
      await expect(page.locator('#sec-dados')).not.toHaveClass(/active/);
      await expect(page.locator('body')).toHaveClass(/modo-restrito/);
      expect(requisicoesDeSecao(estado)).toBe(0);
      descartarPainel(erros);
    });

    test('CA1 pageshow com persisted em modo restrito não pede nenhuma seção', async ({ page, erros }) => {
      const estado = await abrirRestrito(page);
      await transicao(page, 'pageshow');
      await expect.poll(() => chamadas(estado, 'suspensao'), { message: 'GET /suspensao depois do pageshow' }).toBe(2);
      await expect(page.locator('#suspensaoSemFaturas')).toBeVisible();
      await expect(page.locator('#sec-suspensao')).toHaveClass(/active/);
      expect(requisicoesDeSecao(estado)).toBe(0);
      descartarPainel(erros);
    });

    test('CA1 o destino guardado (dns) é descartado: continua em #sec-suspensao e a chave é removida', async ({ page, erros }) => {
      await page.addInitScript(([k, t]) => {
        if (location.pathname.endsWith('/painel.html')) sessionStorage.setItem(k, JSON.stringify({ s: 'dns', t }));
      }, [CHAVE_DESTINO, Date.now()]);
      const estado = await abrirRestrito(page);
      await expect(page.locator('#suspensaoSemFaturas')).toBeVisible();
      await expect(page.locator('#sec-dns')).not.toHaveClass(/active/);
      expect(await page.evaluate(k => sessionStorage.getItem(k), CHAVE_DESTINO)).toBeNull();
      expect(chamadas(estado, 'dns')).toBe(0);
      descartarPainel(erros);
    });

    test('CA1 401 no modo restrito aberto com #dns não grava a seção do hash como destino do login', async ({ page, erros }) => {
      const estado = await abrirRestrito(page, { suspensao: 503 }, 'painel.html#dns');
      await expect(page.locator('#btnSuspensaoTentar')).toBeVisible();
      estado.suspensao = 401;
      await page.locator('#btnSuspensaoTentar').click();
      await page.waitForURL(/login\.html/);
      expect(await page.evaluate(k => sessionStorage.getItem(k), CHAVE_DESTINO)).toBeNull();
      descartarPainel(erros);
    });

    test('CA1 sem o campo modo (API antiga) o painel abre completo, no Dashboard', async ({ page, erros }) => {
      await abrir(page, { modo: undefined });
      await expect(page.locator('#sec-dashboard')).toHaveClass(/active/);
      await expect(page.locator('body')).not.toHaveClass(/modo-restrito/);
      await expect(page.locator('#sec-suspensao')).not.toHaveClass(/active/);
      descartarPainel(erros);
    });

    test.describe('403 conta_suspensa nos 10 pontos de chamada autenticada', () => {
      test.skip(({ isMobile }) => isMobile, 'um teste por ponto, só no desktop');

      test('CA1 403 em GET /resumo (Dashboard) leva ao modo restrito', async ({ page, erros }) => {
        const estado = await mockarPainel(page, { sessao: 200, resumo: 403, atrasoResumo: 800, corpo403: { resumo: CONTA_SUSPENSA } });
        await page.goto('painel.html');
        await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
        suspender(estado);
        await esperarModoRestrito(page, estado);
        descartarPainel(erros);
      });

      for (const [nome, secaoId, rota] of /** @type {const} */ ([
        ['GET /caixas', 'emails', 'caixas'],
        ['GET /faturas', 'financeiro', 'faturas'],
        ['GET /dados', 'dados', 'dados'],
        ['GET /cancelamento', 'cancelamento', 'cancelamento'],
        ['GET /dns', 'dns', 'dns'],
      ])) {
        test(`CA1 403 em ${nome} leva ao modo restrito`, async ({ page, erros }) => {
          const estado = await abrir(page, { [rota]: 403, corpo403: { [rota]: CONTA_SUSPENSA } });
          suspender(estado);
          await page.locator(`.nav-item[data-section="${secaoId}"]`).click();
          await esperarModoRestrito(page, estado);
          descartarPainel(erros);
        });
      }

      test('CA1 403 em POST /dns/verificar leva ao modo restrito', async ({ page, erros }) => {
        const estado = await abrir(page, { corpoDns: DNS_AGUARDANDO });
        await page.locator('.nav-item[data-section="dns"]').click();
        await expect(page.locator('#btnVerificarDns')).toBeVisible();
        Object.assign(estado, { verificarDns: 403, corpo403: { dnsVerificar: CONTA_SUSPENSA } });
        suspender(estado);
        await page.locator('#btnVerificarDns').click();
        await esperarModoRestrito(page, estado);
        descartarPainel(erros);
      });

      test('CA1 403 em POST /dados leva ao modo restrito', async ({ page, erros }) => {
        const estado = await abrir(page);
        await page.locator('.nav-item[data-section="dados"]').click();
        await expect(page.locator('#dadosNome')).toBeVisible();
        await page.locator('#dadosNome').fill('Maria Souza Lima');
        await page.locator('#dadosTelefone').fill('11987654321');
        Object.assign(estado, { salvarDados: 403, corpo403: { salvarDados: CONTA_SUSPENSA } });
        suspender(estado);
        await page.locator('#dadosSalvar').click();
        await esperarModoRestrito(page, estado);
        descartarPainel(erros);
      });

      test('CA1 403 em POST /cancelamento leva ao modo restrito', async ({ page, erros }) => {
        const estado = await abrir(page);
        await page.locator('.nav-item[data-section="cancelamento"]').click();
        await page.locator('#cancelamento-motivo').selectOption('preco');
        await page.locator('#cancelamento-continuar').click();
        await expect(page.locator('#cancelamento-confirmacao')).toBeVisible();
        Object.assign(estado, { solicitarCancelamento: 403, corpo403: { confirmarCancelamento: CONTA_SUSPENSA } });
        suspender(estado);
        await page.locator('#cancelamento-confirmar').click();
        await esperarModoRestrito(page, estado);
        descartarPainel(erros);
      });

      test('CA1 403 no GET de conferência do POST /cancelamento sem resposta leva ao modo restrito', async ({ page, erros }) => {
        const estado = await abrir(page);
        await page.locator('.nav-item[data-section="cancelamento"]').click();
        await page.locator('#cancelamento-motivo').selectOption('preco');
        await page.locator('#cancelamento-continuar').click();
        await expect(page.locator('#cancelamento-confirmacao')).toBeVisible();
        Object.assign(estado, { solicitarCancelamento: 'abort', cancelamento: 403, corpo403: { conferenciaCancelamento: CONTA_SUSPENSA } });
        suspender(estado);
        await page.locator('#cancelamento-confirmar').click();
        await esperarModoRestrito(page, estado);
        descartarPainel(erros);
      });

      test('CA1 controle: 403 origem_recusada em POST /dados não consulta /sessao de novo nem muda o modo', async ({ page, erros }) => {
        const estado = await abrir(page);
        await page.locator('.nav-item[data-section="dados"]').click();
        await expect(page.locator('#dadosNome')).toBeVisible();
        await page.locator('#dadosNome').fill('Maria Souza Lima');
        await page.locator('#dadosTelefone').fill('11987654321');
        estado.salvarDados = 403; // sem corpo403: { erro: 'origem_recusada' }
        await page.locator('#dadosSalvar').click();
        await expect.poll(() => chamadas(estado, 'dados:post')).toBe(1);
        await page.waitForTimeout(500);
        await expect(page.locator('#dadosSalvar')).toBeEnabled();
        expect(chamadas(estado, 'sessao')).toBe(1);
        await expect(page.locator('body')).not.toHaveClass(/modo-restrito/);
        descartarPainel(erros);
      });

      test('CA1 /sessao completo com resumo 403 conta_suspensa: no máximo 2 GET /sessao e a tela de erro, sem laço', async ({ page, erros }) => {
        const estado = await mockarPainel(page, { sessao: 200, modo: 'completo', resumo: 403, corpo403: { resumo: CONTA_SUSPENSA } });
        await page.goto('painel.html');
        await expect(page.locator('#painelErro')).toBeVisible();
        await expect.poll(() => chamadas(estado, 'sessao')).toBe(2);
        await page.waitForTimeout(500);
        expect(chamadas(estado, 'sessao')).toBe(2);
        expect(chamadas(estado, 'resumo')).toBe(1);
        await expect(page.locator('body')).not.toHaveClass(/modo-restrito/);
        descartarPainel(erros);
      });
    });
  });

  test.describe('CA2 — aviso e link da fatura', () => {
    test('CA2 mostra o aviso (role="alert") e a orientação com os textos exatos, sem prazo em horas', async ({ page, erros }) => {
      await abrirRestrito(page, { corpoSuspensao: { faturas: [fatura()] } });
      await expect(page.locator('#suspensaoAviso')).toBeVisible();
      await expect(page.locator('#suspensaoOrientacao')).toBeVisible();
      await expect(page.locator('#suspensaoAviso')).toHaveAttribute('role', 'alert');
      await expect(page.locator('#suspensaoAviso')).toHaveText(MSG_AVISO);
      await expect(page.locator('#suspensaoOrientacao')).toHaveText(MSG_ORIENTACAO);
      await expect(page.locator('#suspensaoFaturas li[data-fatura]')).toHaveCount(1);
      const texto = await page.locator('#sec-suspensao').innerText();
      expect(texto).not.toMatch(/\d+\s*hora/i);
      descartarPainel(erros);
    });

    test('CA2 uma fatura mostra tipo, vencimento, valor e o link Pagar a fatura com o href do mock', async ({ page, erros }) => {
      await abrirRestrito(page, { corpoSuspensao: { faturas: [fatura()] } });
      const item = page.locator('#suspensaoFaturas li[data-fatura]');
      await expect(item).toHaveCount(1);
      await expect(item.locator('.suspensao-tipo')).toHaveText('Contas de e-mail');
      await expect(item.locator('.suspensao-vencimento')).toHaveText('Vence em 05/12/2026');
      await expect(item.locator('.suspensao-valor')).toHaveText('R$ 49,90');
      const link = item.locator('a.suspensao-pagar');
      await expect(link).toHaveCount(1);
      await expect(link).toHaveAttribute('href', URL_PAGAR);
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      await expect(link).toHaveText('Pagar a fatura');
      await expect(page.locator('#suspensaoSemLink')).toBeHidden();
      await expect(page.locator('#suspensaoErro')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA2 duas faturas (contas e domínios) aparecem na ordem do mock', async ({ page, erros }) => {
      const dominios = fatura({ tipo: 'dominios', vencimento: '2026-11-20', valor_centavos: 7900, pagar_url: 'https://sandbox.asaas.com/i/dom456' });
      await abrirRestrito(page, { corpoSuspensao: { faturas: [fatura(), dominios] } });
      const itens = page.locator('#suspensaoFaturas li[data-fatura]');
      await expect(itens).toHaveCount(2);
      await expect(itens.nth(0)).toContainText('Contas de e-mail');
      await expect(itens.nth(1)).toContainText('Domínio');
      await expect(itens.nth(1)).toContainText('Vence em 20/11/2026');
      await expect(itens.nth(1)).toContainText('R$ 79,00');
      await expect(itens.nth(1).locator('a.suspensao-pagar')).toHaveAttribute('href', 'https://sandbox.asaas.com/i/dom456');
      descartarPainel(erros);
    });

    for (const url of ['javascript:alert(1)', 'https://evil.example/i/1']) {
      test(`CA2 pagar_url inseguro (${url}) não vira link`, async ({ page, erros }) => {
        await abrirRestrito(page, { corpoSuspensao: { faturas: [fatura({ pagar_url: url })] } });
        await expect(page.locator('#suspensaoFaturas li[data-fatura]')).toHaveCount(1);
        await expect(page.locator('#suspensaoFaturas a.suspensao-pagar')).toHaveCount(0);
        descartarPainel(erros);
      });
    }

    test('CA2 indisponivel sem link mostra #suspensaoSemLink e "Tentar novamente", e o clique faz um novo GET', async ({ page, erros }) => {
      const estado = await abrirRestrito(page, { corpoSuspensao: { faturas: [{ tipo: 'contas', vencimento: '2026-12-05', situacao: 'aberta' }], indisponivel: true } });
      await expect(page.locator('#suspensaoSemLink')).toBeVisible();
      await expect(page.locator('#suspensaoSemLink')).toHaveText(MSG_SEM_LINK);
      await expect(page.locator('#btnSuspensaoTentar')).toBeVisible();
      await expect(page.locator('#btnSuspensaoTentar')).toHaveText('Tentar novamente');
      expect(chamadas(estado, 'suspensao')).toBe(1);
      estado.corpoSuspensao = { faturas: [fatura()] };
      await page.locator('#btnSuspensaoTentar').click();
      await expect.poll(() => chamadas(estado, 'suspensao')).toBe(2);
      await expect(page.locator('#suspensaoFaturas a.suspensao-pagar')).toHaveAttribute('href', URL_PAGAR);
      await expect(page.locator('#suspensaoSemLink')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA2 fatura paga mostra "Pagamento identificado." e nenhum link', async ({ page, erros }) => {
      await abrirRestrito(page, { corpoSuspensao: { faturas: [{ tipo: 'contas', vencimento: '2026-11-10', situacao: 'paga' }] } });
      const item = page.locator('#suspensaoFaturas li[data-fatura]');
      await expect(item).toHaveCount(1);
      await expect(item.locator('span.suspensao-paga')).toHaveText('Pagamento identificado.');
      await expect(item.locator('a')).toHaveCount(0);
      descartarPainel(erros);
    });

    test('CA2 lista vazia mostra #suspensaoSemFaturas', async ({ page, erros }) => {
      await abrirRestrito(page, { corpoSuspensao: { faturas: [] } });
      await expect(page.locator('#suspensaoSemFaturas')).toBeVisible();
      await expect(page.locator('#suspensaoSemFaturas')).toHaveText(MSG_SEM_FATURAS);
      await expect(page.locator('#suspensaoFaturas li')).toHaveCount(0);
      descartarPainel(erros);
    });

    for (const [nome, inicial] of /** @type {const} */ ([
      ['503', { suspensao: 503 }],
      ['falha de rede (abort)', { suspensao: 'abort' }],
      ['corpo que não é JSON', { corpoSuspensao: 'isto não é JSON' }],
    ])) {
      test(`CA2 ${nome} mostra #suspensaoErro com "Tentar novamente", sem exceção`, async ({ page, erros }) => {
        await abrirRestrito(page, inicial);
        await expect(page.locator('#suspensaoErro')).toBeVisible();
        await expect(page.locator('#suspensaoErro')).toHaveText(MSG_ERRO);
        await expect(page.locator('#btnSuspensaoTentar')).toBeVisible();
        await expect(page.locator('#suspensaoFaturas li')).toHaveCount(0);
        descartarPainel(erros);
      });
    }

    test('CA2 "Tentar novamente" depois do erro recarrega as faturas', async ({ page, erros }) => {
      const estado = await abrirRestrito(page, { suspensao: 503 });
      await expect(page.locator('#suspensaoErro')).toBeVisible();
      estado.suspensao = 200;
      estado.corpoSuspensao = { faturas: [fatura()] };
      await page.locator('#btnSuspensaoTentar').click();
      await expect(page.locator('#suspensaoFaturas li[data-fatura]')).toHaveCount(1);
      await expect(page.locator('#suspensaoErro')).toBeHidden();
      descartarPainel(erros);
    });

    for (const largura of [375, 320]) {
      test(`CA2 mobile ${largura} px: sem rolagem horizontal, link inteiro na tela com altura de 44 px ou mais, Sair pelo menu`, async ({ page, erros }, testInfo) => {
        test.skip(testInfo.project.name !== 'mobile', 'viewport estreito só no perfil mobile');
        await page.setViewportSize({ width: largura, height: largura === 375 ? 812 : 640 });
        await abrirRestrito(page, { corpoSuspensao: { faturas: [fatura(), fatura({ tipo: 'dominios', vencimento: '2026-11-20', pagar_url: 'https://sandbox.asaas.com/i/dom456' })] } });
        const link = page.locator('#suspensaoFaturas a.suspensao-pagar').first();
        await expect(link).toBeVisible();
        expect(await semRolagem(page)).toBe(true);
        const caixa = await link.boundingBox();
        if (!caixa) throw new Error('link sem caixa');
        expect(caixa.x).toBeGreaterThanOrEqual(0);
        expect(caixa.x + caixa.width).toBeLessThanOrEqual(largura);
        expect(caixa.height).toBeGreaterThanOrEqual(44);
        await abrirMenuSeMobile(page);
        await expect(page.locator('#btnSair')).toBeVisible();
        descartarPainel(erros);
      });
    }

    test('CA2 1280 px: o cartão respeita a largura máxima do token e fica centralizado (±2 px)', async ({ page, erros }, testInfo) => {
      test.skip(testInfo.project.name !== 'desktop', 'largura de 1280 px só no perfil desktop');
      await page.setViewportSize({ width: 1280, height: 800 });
      await abrirRestrito(page, { corpoSuspensao: { faturas: [fatura()] } });
      await expect(page.locator('#suspensaoFaturas li[data-fatura]')).toHaveCount(1);
      const maximo = await page.evaluate(() => {
        const sonda = document.createElement('div');
        sonda.style.width = 'var(--cit-container-narrow)';
        document.body.appendChild(sonda);
        const px = sonda.getBoundingClientRect().width;
        sonda.remove();
        return px;
      });
      expect(maximo, 'token --cit-container-narrow resolvido').toBeGreaterThan(0);
      const cartao = await page.locator('#sec-suspensao .suspensao-card').boundingBox();
      const secao = await page.locator('#sec-suspensao').boundingBox();
      if (!cartao || !secao) throw new Error('sem caixa do cartão ou da seção');
      expect(cartao.width).toBeLessThanOrEqual(maximo + 0.5);
      const margemEsquerda = cartao.x - secao.x;
      const margemDireita = secao.x + secao.width - (cartao.x + cartao.width);
      expect(Math.abs(margemEsquerda - margemDireita)).toBeLessThanOrEqual(2);
      descartarPainel(erros);
    });
  });

  test.describe('CA3 — reload depois da reativação', () => {
    test('CA3 reload sem hash com a conta reativada volta ao Dashboard completo, com 6 itens e 1 GET /resumo', async ({ page, erros }) => {
      const estado = await abrirRestrito(page);
      expect(chamadas(estado, 'resumo')).toBe(0);
      estado.modo = 'completo';
      await page.reload();
      await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
      await expect(page.locator('#sec-dashboard')).toHaveClass(/active/);
      await expect(page.locator('#sec-suspensao')).toBeHidden();
      await expect(page.locator('#sec-suspensao')).not.toHaveClass(/active/);
      await expect(page.locator('body')).not.toHaveClass(/modo-restrito/);
      await abrirMenuSeMobile(page);
      const itens = page.locator('.sidebar-nav .nav-item');
      await expect(itens).toHaveCount(7);
      for (const item of await itens.all()) await expect(item).toBeVisible();
      await expect.poll(() => chamadas(estado, 'resumo')).toBe(1);
      descartarPainel(erros);
    });

    test('CA3 reload com #dns com a conta reativada abre a aba DNS', async ({ page, erros }) => {
      const estado = await abrirRestrito(page, {}, 'painel.html#dns');
      await expect(page.locator('#sec-dns')).not.toHaveClass(/active/);
      estado.modo = 'completo';
      await page.reload();
      await expect(page.locator('#painelEmail')).toHaveText(EMAIL);
      await expect(page.locator('#sec-dns')).toHaveClass(/active/);
      await expect(page.locator('#sec-suspensao')).not.toHaveClass(/active/);
      await expect(page.locator('body')).not.toHaveClass(/modo-restrito/);
      descartarPainel(erros);
    });

    test('CA3 pageshow com persisted, sem reload, volta ao completo e cai no Dashboard', async ({ page, erros }) => {
      const estado = await abrirRestrito(page);
      estado.modo = 'completo';
      await transicao(page, 'pageshow');
      await expect(page.locator('#sec-dashboard')).toHaveClass(/active/);
      await expect(page.locator('#sec-suspensao')).not.toHaveClass(/active/);
      await expect(page.locator('body')).not.toHaveClass(/modo-restrito/);
      descartarPainel(erros);
    });
  });
});
