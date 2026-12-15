// @ts-check
import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures.js';
import {
  BASE_API, CONTRA_SITE_PUBLICADO, RESUMO_PADRAO,
  mockarPainel, chamadas, descartarPainel, abrirMenuSeMobile,
} from './painel-mock.js';
import { ROTULOS_CONTAS, ROTULOS_ADDONS, ROTULOS_SKYBOX } from '../api/src/pedidos/estados.js';

// CIT-73: resumo do dashboard (domínio, contas por tipo, add-ons e próxima fatura), alerta de estado e menu só com
// o Dashboard. Modo API (localhost:4200) com GET /api/painel/resumo mockado por tests/painel-mock.js; a rota real
// e o isolamento entre clientes são provados em api/test/painel-resumo.test.js. Só dados fictícios.
// Ver .omc/plans/CIT-73.md ("Critérios de aceite").

const RAIZ = new URL('../', import.meta.url);
const ler = (/** @type {string} */ nome) => readFileSync(new URL(nome, RAIZ), 'utf8');

const ALERTA_ATIVACAO = 'Estamos ativando seu serviço. As caixas aparecem aqui assim que estiverem prontas.';
const URL_FATURA = 'https://sandbox.asaas.com/i/stub1';

/** Corpo do resumo para um estado, a partir do padrão. @param {any} [mudancas] */
const resumo = (mudancas = {}) => ({ ...RESUMO_PADRAO, ...mudancas });
const SEM_SERVICO = resumo({
  estado: 'sem_servico', dominio: null, addons: [],
  contas: { '5gb': { contratadas: 0, em_uso: null }, '25gb': { contratadas: 0, em_uso: null }, '50gb': { contratadas: 0, em_uso: null } },
  fatura: { disponivel: true },
});

/** Abre o painel com a sessão mockada. @param {import('@playwright/test').Page} page @param {any} [inicial] */
async function abrir(page, inicial = {}) {
  const estado = await mockarPainel(page, { sessao: 200, ...inicial });
  await page.goto('painel.html');
  await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
  return estado;
}

/** @param {import('@playwright/test').Page} page */
const semRolagem = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test.describe('CIT-73 painel: resumo do dashboard', { tag: '@CIT-73' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test.describe('CA1 — cartões', () => {
    test('CA1 mostra domínio, contas por tipo, add-ons e a próxima fatura', async ({ page, erros }) => {
      await abrir(page);
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      await expect(page.locator('#resumoExtras')).toHaveText('+ 1 domínio extra');
      await expect(page.locator('#resumoDominioVence')).toBeHidden();
      await expect(page.locator('[data-tipo="5gb"] .rotulo')).toHaveText('Conta 5 GB');
      await expect(page.locator('[data-tipo="5gb"] .contratadas')).toHaveText('2');
      await expect(page.locator('[data-tipo="25gb"] .contratadas')).toHaveText('1');
      await expect(page.locator('[data-tipo="50gb"] .contratadas')).toHaveText('0');
      await expect(page.locator('[data-tipo="5gb"] .em-uso')).toHaveText('disponível após a ativação das caixas');
      await expect(page.locator('#resumoAddons li')).toHaveText(['Talk × 3', 'Skybox 1 TB × 1']);
      await expect(page.locator('#faturaValor')).toHaveText('R$ 111,00');
      await expect(page.locator('#faturaVencimento')).toHaveText('10/12/2026');
      await expect(page.locator('#faturaStatus')).toHaveText('Em aberto');
      await expect(page.locator('#alertaEstado')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 mostra "+ N domínios extras" no plural', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ dominio: { principal: 'exemplo-a.com.br', extras: 2, vencimento: null } }) });
      await expect(page.locator('#resumoExtras')).toHaveText('+ 2 domínios extras');
      descartarPainel(erros);
    });

    test('CA1 oculta "+ N domínios extras" quando não há extras', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ dominio: { principal: 'exemplo-a.com.br', extras: 0, vencimento: null } }) });
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      await expect(page.locator('#resumoExtras')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 mostra o vencimento do domínio como "Vence em 10/11/2027"', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ dominio: { principal: 'exemplo-a.com.br', extras: 1, vencimento: '2027-11-10' } }) });
      await expect(page.locator('#resumoDominioVence')).toHaveText('Vence em 10/11/2027');
      descartarPainel(erros);
    });

    test('CA1 fatura vencida aparece como "Vencida" e no valor exato', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ fatura: { disponivel: true, valor_centavos: 7900, vencimento: '2026-11-20', status: 'vencida' } }) });
      await expect(page.locator('#faturaValor')).toHaveText('R$ 79,00');
      await expect(page.locator('#faturaVencimento')).toHaveText('20/11/2026');
      await expect(page.locator('#faturaStatus')).toHaveText('Vencida');
      descartarPainel(erros);
    });

    test('CA1 fatura indisponível mostra o aviso e esconde o valor', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ fatura: { disponivel: false } }) });
      await expect(page.locator('#faturaIndisponivel')).toBeVisible();
      await expect(page.locator('#faturaIndisponivel')).toHaveText('Não foi possível consultar a fatura agora.');
      await expect(page.locator('#faturaValor')).toBeHidden();
      await expect(page.locator('#faturaNenhuma')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 sem cobrança em aberto mostra "Nenhuma fatura em aberto."', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ fatura: { disponivel: true } }) });
      await expect(page.locator('#faturaNenhuma')).toHaveText('Nenhuma fatura em aberto.');
      await expect(page.locator('#faturaValor')).toBeHidden();
      await expect(page.locator('#faturaIndisponivel')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 sem add-ons mostra "Nenhum add-on contratado"', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ addons: [] }) });
      await expect(page.locator('#resumoSemAddons')).toHaveText('Nenhum add-on contratado');
      await expect(page.locator('#resumoAddons li')).toHaveCount(0);
      descartarPainel(erros);
    });

    test('CA1 add-on com chave desconhecida não aparece cru', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ addons: [{ chave: 'inventado', quantidade: 2 }, { chave: 'talk', quantidade: 1 }] }) });
      await expect(page.locator('#resumoAddons li')).toHaveText(['Talk × 1']);
      await expect(page.locator('#cardAddons')).not.toContainText('inventado');
      descartarPainel(erros);
    });

    test('CA1 texto vindo da API entra como texto, nunca como HTML', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ dominio: { principal: '<img src=x onerror=alert(1)>.com.br', extras: 0, vencimento: null } }) });
      await expect(page.locator('#resumoDominio')).toHaveText('<img src=x onerror=alert(1)>.com.br');
      await expect(page.locator('#cardDominio img')).toHaveCount(0);
      descartarPainel(erros);
    });
  });

  test.describe('CA1 — carga e erro', () => {
    test('CA1 os cartões ficam ocultos até a resposta do resumo (atrasoResumo)', async ({ page, erros }) => {
      await abrir(page, { atrasoResumo: 1500 });
      await expect(page.locator('#resumo')).toBeHidden();
      await expect(page.locator('#resumoDominio')).toHaveText('');
      await expect(page.locator('#resumo')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      descartarPainel(erros);
    });

    test('CA1 o resumo só é pedido depois do 200 da sessão', async ({ page, erros }) => {
      const estado = await mockarPainel(page, { sessao: 401 });
      await page.goto('painel.html');
      await expect(page).toHaveURL(/\/login\.html$/);
      expect(chamadas(estado, 'resumo'), 'GET /resumo com a sessão em 401').toBe(0);
      descartarPainel(erros);
    });

    test('CA1 503 no resumo mostra #resumoErro, sem esconder o resto do painel', async ({ page, erros }) => {
      await abrir(page, { resumo: 503 });
      await expect(page.locator('#resumoErro')).toBeVisible();
      await expect(page.locator('#resumoErro')).toHaveAttribute('role', 'alert');
      await expect(page.locator('#resumo')).toBeHidden();
      await expect(page.locator('#painelEmail')).toBeVisible();
      await expect(page.locator('.app')).toBeVisible();
      descartarPainel(erros);
    });

    test('CA1 falha de rede no resumo mostra #resumoErro', async ({ page, erros }) => {
      await abrir(page, { resumo: 'abort' });
      await expect(page.locator('#resumoErro')).toBeVisible();
      await expect(page.locator('#resumo')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 429 no resumo mostra o tempo de espera em #resumoErro; outra falha volta ao texto padrão', async ({ page, erros }) => {
      const estado = await abrir(page, { resumo: 429, esperaSegundos: 840 });
      await expect(page.locator('#resumoErro')).toBeVisible();
      await expect(page.locator('#resumoErroMsg')).toHaveText('Muitas tentativas. Tente de novo em 14 minutos.');
      await expect(page.locator('#resumo')).toBeHidden();
      estado.resumo = 503;
      await page.locator('#btnResumoTentar').click();
      await expect(page.locator('#resumoErroMsg')).toHaveText('Não foi possível carregar o resumo agora.');
      expect(chamadas(estado, 'resumo')).toBe(2);
      descartarPainel(erros);
    });

    test('CA1 corpo inválido com 200 mostra #resumoErro e nenhum cartão', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: { estado: 'inventado' } });
      await expect(page.locator('#resumoErro')).toBeVisible();
      await expect(page.locator('#resumo')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 "Tentar novamente" refaz a consulta, mostra os cartões e some com o erro', async ({ page, erros }) => {
      const estado = await abrir(page, { resumo: 503 });
      await expect(page.locator('#resumoErro')).toBeVisible();
      estado.resumo = 200;
      await page.locator('#btnResumoTentar').click();
      await expect(page.locator('#resumo')).toBeVisible();
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      await expect(page.locator('#resumoErro')).toBeHidden();
      expect(chamadas(estado, 'resumo')).toBe(2);
      descartarPainel(erros);
    });

    test('CA1 "Tentar novamente" fica desabilitado enquanto a consulta corre', async ({ page, erros }) => {
      const estado = await abrir(page, { resumo: 503 });
      await expect(page.locator('#resumoErro')).toBeVisible();
      estado.resumo = 200;
      estado.atrasoResumo = 1200;
      await page.locator('#btnResumoTentar').click();
      await expect(page.locator('#btnResumoTentar')).toBeDisabled();
      await expect(page.locator('#resumo')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('#btnResumoTentar')).toBeEnabled();
      descartarPainel(erros);
    });

    test('CA1 401 no resumo leva ao login', async ({ page, erros }) => {
      await mockarPainel(page, { sessao: 200, resumo: 401 });
      await page.goto('painel.html');
      await expect(page).toHaveURL(/\/login\.html$/);
      descartarPainel(erros);
    });

    test('CA1 resposta antiga do resumo não sobrescreve a mais nova (geração)', async ({ page, erros }) => {
      const antigo = resumo({ dominio: { principal: 'exemplo-b.com.br', extras: 0, vencimento: null } });
      const estado = await abrir(page, { atrasoResumo: 1500, corpoResumo: antigo });
      // a 1ª consulta (domínio antigo) já chegou ao mock e segue em voo; o bfcache esconde e reconsulta (domínio novo, sem atraso)
      await expect.poll(() => chamadas(estado, 'resumo')).toBe(1);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
      estado.atrasoResumo = 0;
      estado.corpoResumo = resumo();
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      await page.waitForTimeout(1800); // a resposta antiga chega agora e deve ser descartada
      await expect(page.locator('#resumoDominio')).toHaveText('exemplo-a.com.br');
      expect(chamadas(estado, 'resumo'), 'uma consulta por geração').toBe(2);
      descartarPainel(erros);
    });

    test('CA1 ao sair da página (pagehide), os cartões e o alerta são apagados', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ estado: 'em_ativacao' }) });
      await expect(page.locator('#resumo')).toBeVisible();
      await expect(page.locator('#alertaEstado')).toBeVisible();
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
      await expect(page.locator('#resumo')).toBeHidden();
      await expect(page.locator('#alertaEstado')).toBeHidden();
      await expect(page.locator('#resumoDominio')).toHaveText('');
      await expect(page.locator('#faturaValor')).toHaveText('');
      await expect(page.locator('#alertaEstadoTexto')).toHaveText('');
      descartarPainel(erros);
    });
  });

  test.describe('CA2 — estado em destaque', () => {
    test('CA2 ativa não mostra alerta de estado', async ({ page, erros }) => {
      await abrir(page);
      await expect(page.locator('#resumo')).toBeVisible();
      await expect(page.locator('#alertaEstado')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA2 em_ativacao mostra o alerta azul de acompanhamento, sem link', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ estado: 'em_ativacao' }) });
      await expect(page.locator('#alertaEstado')).toBeVisible();
      await expect(page.locator('#alertaEstado')).toHaveClass(/alert-blue/);
      await expect(page.locator('#alertaEstadoTexto')).toHaveText(ALERTA_ATIVACAO);
      await expect(page.locator('#alertaEstado a')).toHaveCount(0);
      descartarPainel(erros);
    });

    test('CA2 dominio_pendente com URL mostra o link "Pagar o domínio" com rel seguro', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ estado: 'dominio_pendente', dominio: { principal: 'exemplo-a.com.br', extras: 0, vencimento: null, fatura_dominio_url: URL_FATURA } }) });
      await expect(page.locator('#alertaEstadoTexto')).toHaveText('O pagamento do domínio ainda não foi confirmado.');
      const acao = page.locator('#alertaEstadoAcao');
      await expect(acao).toHaveText('Pagar o domínio');
      await expect(acao).toHaveAttribute('href', URL_FATURA);
      await expect(acao).toHaveAttribute('rel', 'noopener noreferrer');
      await expect(acao).toHaveAttribute('target', '_blank');
      descartarPainel(erros);
    });

    test('CA2 dominio_pendente sem URL mostra o aviso do e-mail e nenhum link', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ estado: 'dominio_pendente' }) });
      await expect(page.locator('#alertaEstadoTexto')).toHaveText('O pagamento do domínio ainda não foi confirmado.');
      await expect(page.locator('#alertaEstadoAcao')).toHaveText('A fatura do domínio foi enviada por e-mail.');
      await expect(page.locator('#alertaEstado a')).toHaveCount(0);
      descartarPainel(erros);
    });

    test('CA2 dominio_pendente com URL que não é https não vira link', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ estado: 'dominio_pendente', dominio: { principal: 'exemplo-a.com.br', extras: 0, vencimento: null, fatura_dominio_url: 'javascript:alert(1)' } }) });
      await expect(page.locator('#alertaEstado a')).toHaveCount(0);
      await expect(page.locator('#alertaEstadoAcao')).toHaveText('A fatura do domínio foi enviada por e-mail.');
      descartarPainel(erros);
    });

    for (const [rotulo, url] of [
      ['JaVaScRiPt: em caixa mista', 'JaVaScRiPt:alert(1)'],
      ['data:', 'data:text/html,<script>alert(1)</script>'],
      ['javascript: com espaço inicial', ' javascript:alert(1)'],
      ['javascript: com tabulação no meio', 'java\tscript:alert(1)'],
    ]) {
      test(`CA4 dominio_pendente com ${rotulo} em fatura_dominio_url não vira link`, { tag: '@CIT-92' }, async ({ page, erros }) => {
        await abrir(page, { corpoResumo: resumo({ estado: 'dominio_pendente', dominio: { principal: 'exemplo-a.com.br', extras: 0, vencimento: null, fatura_dominio_url: url } }) });
        // Âncora positiva: o alerta do estado existe e traz o aviso; só o link é recusado.
        await expect(page.locator('#alertaEstadoTexto')).toHaveText('O pagamento do domínio ainda não foi confirmado.');
        await expect(page.locator('#alertaEstado a')).toHaveCount(0);
        await expect(page.locator('a[href^="javascript:" i], a[href^="data:" i]')).toHaveCount(0);
        await expect(page.locator('#alertaEstadoAcao')).toHaveText('A fatura do domínio foi enviada por e-mail.');
        descartarPainel(erros);
      });
    }

    // CIT-355 (D7): a API não devolve resumo de conta suspensa; o alerta fica como defesa, só com a nota, sem link.
    test('CA2 suspensa mostra o alerta de erro com a nota de recarregar, sem link', { tag: '@CIT-355' }, async ({ page, erros }) => {
      await abrir(page, { corpoResumo: resumo({ estado: 'suspensa' }) });
      await expect(page.locator('#alertaEstado')).toHaveClass(/alert-error/);
      await expect(page.locator('#alertaEstadoTexto')).toHaveText('Sua conta está suspensa.');
      await expect(page.locator('span#alertaEstadoAcao')).toHaveText('Recarregue a página para ver as faturas.');
      await expect(page.locator('#alertaEstado a')).toHaveCount(0);
      await expect(page.locator('#alertaEstado a[href^="mailto:"]')).toHaveCount(0);
      descartarPainel(erros);
    });

    test('CA2 sem_servico leva ao checkout e oculta os cartões de domínio, contas e add-ons', async ({ page, erros }) => {
      await abrir(page, { corpoResumo: SEM_SERVICO });
      await expect(page.locator('#alertaEstadoTexto')).toHaveText('Você ainda não tem um serviço ativo.');
      await expect(page.locator('#alertaEstadoAcao')).toHaveText('Contratar o CITMail');
      await expect(page.locator('#alertaEstadoAcao')).toHaveAttribute('href', 'checkout.html');
      await expect(page.locator('#cardDominio')).toBeHidden();
      await expect(page.locator('#cardContas')).toBeHidden();
      await expect(page.locator('#cardAddons')).toBeHidden();
      await expect(page.locator('#cardFatura')).toBeVisible();
      await expect(page.locator('#faturaNenhuma')).toBeVisible();
      descartarPainel(erros);
    });

    test('CA2 trocar de estado na nova consulta troca o alerta e a ação, sem sobras', async ({ page, erros }) => {
      const estado = await abrir(page, { resumo: 503, corpoResumo: resumo({ estado: 'suspensa' }) });
      estado.resumo = 200;
      await page.locator('#btnResumoTentar').click();
      await expect(page.locator('#alertaEstadoAcao')).toHaveText('Recarregue a página para ver as faturas.');
      estado.corpoResumo = resumo({ estado: 'em_ativacao' });
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await expect(page.locator('#alertaEstadoTexto')).toHaveText(ALERTA_ATIVACAO);
      await expect(page.locator('#alertaEstado')).toHaveClass(/alert-blue/);
      await expect(page.locator('#alertaEstado')).not.toHaveClass(/alert-error/);
      await expect(page.locator('#alertaEstado a')).toHaveCount(0);
      descartarPainel(erros);
    });
  });

  test.describe('CA3 — menu do painel', () => {
    test('CA3 o menu tem sete itens (dashboard, e-mails, DNS, financeiro, dados, cancelamento e configurações) e oito seções (com a de conta suspensa), sem [data-ir-para], "Em breve" nem .empty-state', async ({ page, erros }) => {
      await abrir(page);
      await expect(page.locator('.nav-item')).toHaveCount(7);
      await expect(page.locator('.nav-item[data-section="dashboard"]')).toHaveCount(1);
      await expect(page.locator('.nav-item[data-section="emails"]')).toHaveCount(1);
      await expect(page.locator('.nav-item[data-section="financeiro"]')).toHaveCount(1);
      await expect(page.locator('.nav-item[data-section="dados"]')).toHaveCount(1);
      await expect(page.locator('.nav-item[data-section="cancelamento"]')).toHaveCount(1);
      await expect(page.locator('.nav-item[data-section="dns"]')).toHaveCount(1);
      await expect(page.locator('.nav-item[data-section="configuracoes"]')).toHaveCount(1); // CIT-101
      // CIT-355: a 8ª seção (#sec-suspensao) é só do modo restrito, sem item no menu.
      await expect(page.locator('.section')).toHaveCount(8);
      await expect(page.locator('.nav-item[data-section="suspensao"]')).toHaveCount(0);
      await expect(page.locator('#sec-emails')).toHaveCount(1);
      await expect(page.locator('[data-ir-para]')).toHaveCount(0);
      await expect(page.locator('.nav-section-label')).toHaveCount(1);
      await expect(page.locator('.empty-state')).toHaveCount(0);
      await expect(page.getByText('Em breve')).toHaveCount(0);
      await expect(page.locator('#topbarAvatar')).not.toHaveAttribute('data-ir-para', /.*/);
      descartarPainel(erros);
    });

    test('CA3 "Sair" continua visível (com o menu aberto no mobile)', async ({ page, erros }) => {
      await abrir(page);
      await abrirMenuSeMobile(page);
      await expect(page.locator('.sidebar-logout')).toBeVisible();
      descartarPainel(erros);
    });

    test('CA3 as fontes do painel não citam as seções ainda retiradas nem .empty-state', () => {
      const js = ler('assets/painel.js');
      for (const secao of ['marketplace']) expect(js, `assets/painel.js cita ${secao}`).not.toContain(secao);
      expect(ler('assets/painel.css'), 'assets/painel.css cita .empty-state').not.toContain('.empty-state');
      expect(ler('painel.html'), 'painel.html cita data-ir-para').not.toContain('data-ir-para');
    });
  });

  test.describe('CA5 — cartões empilhados no mobile', () => {
    for (const largura of [320, 375]) {
      test(`CA5 a ${largura} px os quatro cartões empilham, sem rolagem horizontal`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 800 });
        await abrir(page);
        await expect(page.locator('#resumo')).toBeVisible();
        const caixas = await page.locator('.resumo-card').evaluateAll(els => els.map(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y }; }));
        expect(caixas, 'quatro .resumo-card').toHaveLength(4);
        for (let i = 1; i < caixas.length; i++) {
          expect(caixas[i].x, `cartão ${i} no mesmo x do 1º`).toBe(caixas[0].x);
          expect(caixas[i].y, `cartão ${i} abaixo do anterior`).toBeGreaterThan(caixas[i - 1].y);
        }
        expect(await semRolagem(page), `resumo ${largura}px: scrollWidth <= clientWidth`).toBe(true);
        descartarPainel(erros);
      });

      test(`CA5 a ${largura} px um domínio de 63 caracteres não gera rolagem horizontal`, async ({ page, erros }) => {
        const longo = `${'a'.repeat(63 - '.com.br'.length)}.com.br`;
        expect(longo).toHaveLength(63);
        await page.setViewportSize({ width: largura, height: 800 });
        await abrir(page, { corpoResumo: resumo({ dominio: { principal: longo, extras: 2, vencimento: '2027-11-10' } }) });
        await expect(page.locator('#resumoDominio')).toHaveText(longo);
        expect(await semRolagem(page), `domínio longo ${largura}px`).toBe(true);
        descartarPainel(erros);
      });
    }

    test('CA5 a 1280 px o 1º e o 2º cartão ficam na mesma linha (grade)', async ({ page, erros }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await abrir(page);
      await expect(page.locator('#resumo')).toBeVisible();
      const [a, b] = await page.locator('.resumo-card').evaluateAll(els => els.slice(0, 2).map(el => el.getBoundingClientRect().y));
      expect(a, 'y do 1º cartão').toBe(b);
      descartarPainel(erros);
    });
  });

  test.describe('CA6 — regressão', () => {
    test('CA6 painel.html referencia painel.js?v=18 e painel.css?v=11', () => {
      const html = ler('painel.html');
      expect(html).toContain('assets/painel.js?v=18"');
      expect(html).toContain('assets/painel.css?v=11"');
    });

    test('CA6 ROTULOS_PAINEL de assets/painel.js é igual aos rótulos de api/src/pedidos/estados.js', () => {
      const js = ler('assets/painel.js');
      const bloco = /const ROTULOS_PAINEL = Object\.freeze\(\{[\s\S]*?\n\}\);/.exec(js)?.[0];
      expect(bloco, 'bloco ROTULOS_PAINEL em assets/painel.js').toBeTruthy();
      const copia = new Function(`${bloco}; return ROTULOS_PAINEL;`)();
      expect(copia).toEqual({ contas: ROTULOS_CONTAS, addons: ROTULOS_ADDONS, skybox: ROTULOS_SKYBOX });
    });

  });
});
