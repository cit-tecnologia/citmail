// @ts-check
import { test, expect } from './fixtures.js';
import { BASE_API, CONTRA_SITE_PUBLICADO, mockarPainel, descartarPainel, abrirMenuSeMobile } from './painel-mock.js';

// CIT-101: seção Configurações > "Excluir meus dados pessoais" do painel (pedido de exclusão com confirmação, estados
// de serviço ativo, pedido em aberto e pedido já aberto, diálogo acessível, erros e mobile). Modo API (localhost:4200)
// com GET e POST /api/painel/exclusao mockados aqui mesmo (rota registrada depois do mock do painel, que prevalece);
// protocolo, bloqueios, corrida, evento, auditoria e e-mail são provados em api/test/painel-exclusao*.test.js e
// api/test/email-exclusao.test.js. Só dados fictícios. Ver .omc/plans/CIT-101.md.

const PROTOCOLO = 'EXC-20261214-0A1B2C3D';
const SOLICITADO_EM = '2026-12-15T01:30:00Z'; // 14/12/2026 22:30 em São Paulo
const DATA_BR = '14/12/2026';
const CONTATO = 'comercial@citmail.com.br';

const SEM_PEDIDO = { aberta: false, servico_ativo: false, pedido_em_aberto: false };
const SERVICO_ATIVO = { aberta: false, servico_ativo: true, pedido_em_aberto: false };
const PEDIDO_EM_ABERTO = { aberta: false, servico_ativo: false, pedido_em_aberto: true };
const ABERTO = { aberta: true, protocolo: PROTOCOLO, solicitado_em: SOLICITADO_EM, estado: 'aberta' };
const CRIADO = { protocolo: PROTOCOLO, solicitado_em: SOLICITADO_EM };

const MSG_FALHA_SOLICITAR = `Não foi possível registrar o pedido agora. Tente de novo ou escreva para ${CONTATO}`; // o ponto final fica fora do texto: o e-mail é um link mailto
const MSG_FALHA_CARGA = 'Não foi possível consultar seus dados de privacidade agora.';
const TOAST = `Pedido de exclusão registrado. Protocolo ${PROTOCOLO}.`;

/**
 * Mock de GET e POST /api/painel/exclusao. Os campos podem ser trocados no meio do teste; `gets` conta as consultas e
 * `posts` guarda os corpos enviados.
 * @typedef {object} EstadoExclusao
 * @property {number|'abort'} get
 * @property {any} corpoGet
 * @property {number|'abort'} post
 * @property {any} corpoPost  corpo do 201 ou do erro; omitido = corpo padrão do status
 * @property {number} atrasoGet
 * @property {number} atrasoPost
 * @property {number} esperaSegundos
 * @property {number} gets
 * @property {any[]} posts
 */

/** @param {any} route @param {number|'abort'} status @param {any} corpo @param {number} espera */
function responder(route, status, corpo, espera) {
  if (status === 'abort') return route.abort('failed');
  const headers = /** @type {Record<string, string>} */ ({ 'cache-control': 'no-store' });
  if (status === 429) headers['retry-after'] = String(espera);
  return route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(corpo ?? {}) });
}

/** @type {Record<number, any>} */
const ERROS_PADRAO = {
  400: { erro: 'dados_invalidos' },
  401: { erro: 'sem_sessao' },
  403: { erro: 'origem_recusada' },
  503: { erro: 'exclusao_indisponivel' },
};

/** @param {import('@playwright/test').Page} page @param {Partial<EstadoExclusao>} [inicial] */
async function mockarExclusao(page, inicial = {}) {
  /** @type {EstadoExclusao} */
  const estado = {
    get: 200, corpoGet: SEM_PEDIDO, post: 201, corpoPost: undefined, atrasoGet: 0, atrasoPost: 0, esperaSegundos: 840,
    gets: 0, posts: [], ...inicial,
  };
  await page.route('**/api/painel/exclusao', async route => {
    const req = route.request();
    if (req.method() === 'POST') {
      let corpo = null;
      try { corpo = req.postDataJSON(); } catch { /* sem corpo JSON */ }
      estado.posts.push(corpo);
      const { post: status, corpoPost, atrasoPost: atraso } = estado;
      if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
      if (status === 201) return responder(route, 201, corpoPost ?? CRIADO, estado.esperaSegundos);
      const padrao = status === 429 ? { erro: 'muitas_tentativas', esperaSegundos: estado.esperaSegundos } : ERROS_PADRAO[/** @type {number} */ (status)];
      return responder(route, status, corpoPost ?? padrao, estado.esperaSegundos);
    }
    estado.gets += 1;
    const { get: status, corpoGet, atrasoGet: atraso } = estado;
    if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
    if (status === 200) return responder(route, 200, corpoGet, estado.esperaSegundos);
    const padrao = status === 429 ? { erro: 'muitas_tentativas', esperaSegundos: estado.esperaSegundos } : ERROS_PADRAO[/** @type {number} */ (status)];
    return responder(route, status, padrao, estado.esperaSegundos);
  });
  return estado;
}

/** Retira da fixture `erros` o que o mock provoca em /api/painel/exclusao e nas demais rotas do painel. @param {string[]} erros */
function descartar(erros) {
  descartarPainel(erros);
  for (let i = erros.length - 1; i >= 0; i--) {
    if (/\/api\/painel\/exclusao$/.test(erros[i].split(' ').slice(1).join(' '))) erros.splice(i, 1);
  }
}

/**
 * Abre o painel com a sessão mockada e vai à seção Configurações. @param {import('@playwright/test').Page} page
 * @param {Partial<EstadoExclusao>} [inicial]
 */
async function abrirConfiguracoes(page, inicial = {}) {
  await mockarPainel(page, { sessao: 200 });
  const estado = await mockarExclusao(page, inicial);
  await page.goto('painel.html');
  await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
  await abrirMenuSeMobile(page);
  await page.locator('.nav-item[data-section="configuracoes"]').click();
  await expect(page.locator('#sec-configuracoes')).toHaveClass(/active/);
  return estado;
}

/** @param {import('@playwright/test').Page} page */
const semRolagem = page => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

/** @param {import('@playwright/test').Page} page @param {string} seletor */
async function caixa(page, seletor) {
  const b = await page.locator(seletor).boundingBox();
  if (!b) throw new Error(`${seletor} sem caixa (oculto?)`);
  return b;
}

/** @param {import('@playwright/test').Page} page */
const dialogo = page => page.getByRole('dialog', { name: 'Confirmar exclusão dos seus dados' });

/** Abre o diálogo de confirmação. @param {import('@playwright/test').Page} page */
async function abrirDialogo(page) {
  await page.locator('#exclusao-solicitar').click();
  await expect(dialogo(page)).toBeVisible();
}

/** Chave estável de um controle do diálogo (id ou texto), usada nos testes de foco. */
const CHAVE = `(el) => el.id || el.textContent.trim()`;

/** Chaves dos controles focáveis do diálogo, na ordem do DOM. @param {import('@playwright/test').Page} page */
const focaveis = page => page.evaluate(`(() => {
  const chave = ${CHAVE};
  const d = document.querySelector('#exclusao-dialogo');
  return [...d.querySelectorAll('button:not([disabled]), input:not([disabled]), a[href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter(el => el.getClientRects().length > 0).map(chave);
})()`);

/** Chave do elemento focado e se está dentro do diálogo. @param {import('@playwright/test').Page} page */
const focoAtual = page => page.evaluate(`(() => {
  const chave = ${CHAVE};
  const el = document.activeElement;
  return { chave: el ? chave(el) : null, dentro: !!el?.closest('#exclusao-dialogo') };
})()`);

/** Foca o controle do diálogo de chave `alvo`. @param {import('@playwright/test').Page} page @param {string} alvo */
const focar = (page, alvo) => page.evaluate(`((alvo) => {
  const chave = ${CHAVE};
  const d = document.querySelector('#exclusao-dialogo');
  [...d.querySelectorAll('button, input, a[href], select, textarea, [tabindex]')].find(el => chave(el) === alvo).focus();
})(${JSON.stringify(alvo)})`);

test.describe('CIT-101 painel: Configurações > Excluir meus dados pessoais', { tag: '@CIT-101' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test.describe('CA1 — pedido com confirmação registra protocolo', () => {
    test('CA1 o menu tem o item Configurações e a seção abre com o título "Configurações"', async ({ page, erros }) => {
      await abrirConfiguracoes(page);
      await expect(page.locator('#topbarTitle')).toHaveText('Configurações');
      await abrirMenuSeMobile(page);
      await expect(page.locator('.nav-item[data-section="configuracoes"]')).toContainText('Configurações');
      descartar(erros);
    });

    test('CA1 o card mostra o título, a introdução e o que é removido e o que é mantido', async ({ page, erros }) => {
      await abrirConfiguracoes(page);
      await expect(page.locator('#exclusao').locator('h2, h3').first()).toHaveText('Excluir meus dados pessoais');
      await expect(page.locator('#exclusao-intro')).toHaveText(
        'Como titular dos seus dados, você pode pedir a exclusão dos dados pessoais que a CITMail guarda sobre você, conforme a LGPD (Lei 13.709/2018).',
      );
      await expect(page.locator('#exclusao-removido li')).toHaveText([
        'E-mail e telefone no nosso cadastro: trocados por dados fictícios, a partir de 30 dias após a aprovação do pedido ou o encerramento do serviço, o que for mais recente.',
        'Endereço IP do aceite dos termos e comentário do cancelamento: removidos no mesmo prazo.',
        'Acesso ao painel: senha apagada e login desativado.',
        'Caixas de e-mail e todo o conteúdo: disponíveis para exportação por 30 dias após o encerramento e depois apagados pela nossa equipe.',
      ]);
      await expect(page.locator('#exclusao-mantido li')).toHaveText([
        'Nome, CPF ou CNPJ e faturas: guardados por 5 anos, como exige a lei.',
        'E-mail e telefone no Asaas, empresa que processa os pagamentos: continuam no cadastro de cobrança.',
        'Registros de acesso, com o endereço IP: guardados por no mínimo 6 meses, como exige o Marco Civil da Internet.',
        'Registros de cobrança, dos domínios contratados e da trilha de auditoria.',
      ]);
      await expect(page.locator('#exclusao-pseudonimizacao')).toHaveText(
        'Os dados mantidos ainda podem ser ligados a você pelo CPF ou CNPJ. Por isso, o resultado é uma pseudonimização, e não o apagamento de tudo.',
      );
      descartar(erros);
    });

    test('CA1 sem pedido, a seção mostra o texto do pedido e o botão, e nada de serviço ativo ou pedido aberto', async ({ page, erros }) => {
      const estado = await abrirConfiguracoes(page);
      await expect(page.locator('#exclusao-pedir')).toContainText(
        'Ao confirmar, registramos seu pedido com um protocolo, enviamos a confirmação para o e-mail da sua conta e avisamos a nossa equipe, que analisa o pedido e responde por e-mail.',
      );
      await expect(page.locator('#exclusao-solicitar')).toHaveText('Solicitar exclusão dos meus dados');
      await expect(page.locator('#exclusao-servico-ativo')).toBeHidden();
      await expect(page.locator('#exclusao-pedido-em-aberto')).toBeHidden();
      await expect(page.locator('#exclusao-aberto')).toBeHidden();
      await expect(page.locator('#exclusao-carregando')).toBeHidden();
      expect(estado.gets).toBe(1);
      expect(estado.posts).toEqual([]);
      descartar(erros);
    });

    test('CA1 o painel não consulta /exclusao antes de a seção Configurações ser aberta', async ({ page, erros }) => {
      await mockarPainel(page, { sessao: 200 });
      const estado = await mockarExclusao(page);
      await page.goto('painel.html');
      await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
      await page.waitForTimeout(400);
      expect(estado.gets).toBe(0);
      descartar(erros);
    });

    test('CA1 o botão abre o diálogo com o alerta, a caixa de ciência e os dois botões, sem enviar nada', async ({ page, erros }) => {
      const estado = await abrirConfiguracoes(page);
      await abrirDialogo(page);
      const d = dialogo(page);
      await expect(d).toHaveAttribute('aria-modal', 'true');
      await expect(d).toContainText(
        'Essa ação não pode ser desfeita. Se o pedido for aceito, seu e-mail e telefone são trocados por dados fictícios no nosso cadastro, o acesso ao painel é desativado e nossa equipe apaga suas caixas de e-mail; nome, CPF ou CNPJ, registros de acesso e registros fiscais e de cobrança continuam guardados.',
      );
      await expect(page.locator('label[for="exclusao-ciente"]')).toHaveText('Entendo que essa ação não pode ser desfeita e quero prosseguir.');
      await expect(page.locator('#exclusao-cancelar')).toHaveText('Cancelar');
      await expect(page.locator('#exclusao-confirmar')).toHaveText('Confirmar exclusão');
      expect(estado.posts).toEqual([]);
      descartar(erros);
    });

    test('CA1 confirmar envia 1 POST com { confirmacao: true }, mostra o toast com o protocolo e o estado "Em análise"', async ({ page, erros }) => {
      const estado = await abrirConfiguracoes(page);
      await abrirDialogo(page);
      await page.locator('#exclusao-ciente').check();
      await page.locator('#exclusao-confirmar').click();
      await expect(page.locator('.toast', { hasText: TOAST })).toBeVisible();
      await expect(dialogo(page)).toBeHidden();
      await expect(page.locator('#exclusao-aberto')).toBeVisible();
      await expect(page.locator('#exclusao-aberto')).toContainText('Em análise');
      await expect(page.locator('#exclusao-protocolo')).toHaveText(PROTOCOLO);
      await expect(page.locator('#exclusao-solicitar')).toBeHidden();
      expect(estado.posts).toEqual([{ confirmacao: true }]);
      descartar(erros);
    });

    test('CA1 durante o envio o botão Confirmar exclusão fica desabilitado, e um segundo clique não envia outro POST', async ({ page, erros }) => {
      const estado = await abrirConfiguracoes(page, { atrasoPost: 600 });
      await abrirDialogo(page);
      await page.locator('#exclusao-ciente').check();
      await page.locator('#exclusao-confirmar').click();
      await expect(page.locator('#exclusao-confirmar')).toBeDisabled();
      await page.locator('#exclusao-confirmar').click({ force: true });
      await expect(page.locator('#exclusao-aberto')).toBeVisible();
      expect(estado.posts.length).toBe(1);
      descartar(erros);
    });
  });

  test.describe('CA3 — serviço ativo ou pedido em aberto bloqueia', () => {
    test('CA3 servico_ativo: mostra o aviso e o botão para Cancelamento, sem o botão de pedir', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { corpoGet: SERVICO_ATIVO });
      await expect(page.locator('#exclusao-servico-ativo')).toBeVisible();
      await expect(page.locator('#exclusao-servico-ativo')).toContainText(
        'Você tem um serviço ativo. Para pedir a exclusão dos seus dados, cancele o serviço primeiro. Se já pediu o cancelamento, o pedido de exclusão fica disponível depois do encerramento.',
      );
      await expect(page.locator('#exclusao-ir-cancelamento')).toHaveText('Ir para cancelamento do serviço');
      await expect(page.locator('#exclusao-solicitar')).toBeHidden();
      await expect(page.locator('#exclusao-pedido-em-aberto')).toBeHidden();
      descartar(erros);
    });

    test('CA3 servico_ativo: o botão leva à seção Cancelamento', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { corpoGet: SERVICO_ATIVO });
      await page.locator('#exclusao-ir-cancelamento').click();
      await expect(page.locator('#topbarTitle')).toHaveText('Cancelamento');
      await expect(page.locator('#sec-cancelamento')).toHaveClass(/active/);
      descartar(erros);
    });

    test('CA3 pedido_em_aberto: explica o cancelamento automático, com o contato em mailto, sem os dois botões', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { corpoGet: PEDIDO_EM_ABERTO });
      const bloco = page.locator('#exclusao-pedido-em-aberto');
      await expect(bloco).toBeVisible();
      await expect(bloco).toContainText(
        `Você tem um pedido aguardando pagamento. Se ele não for pago, é cancelado automaticamente e então você pode pedir a exclusão dos seus dados. Dúvidas: ${CONTATO}.`,
      );
      await expect(bloco.locator('a[href^="mailto:"]')).toHaveAttribute('href', new RegExp(CONTATO.replace('.', '\\.')));
      await expect(page.locator('#exclusao-solicitar')).toBeHidden();
      await expect(page.locator('#exclusao-ir-cancelamento')).toBeHidden();
      await expect(page.locator('#exclusao-servico-ativo')).toBeHidden();
      descartar(erros);
    });

    test('CA3 POST 409 servico_ativo troca a tela para o estado de serviço ativo', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { post: 409, corpoPost: { erro: 'servico_ativo' } });
      await abrirDialogo(page);
      await page.locator('#exclusao-ciente').check();
      await page.locator('#exclusao-confirmar').click();
      await expect(page.locator('#exclusao-servico-ativo')).toBeVisible();
      await expect(page.locator('#exclusao-aberto')).toBeHidden();
      await expect(page.locator('#exclusao-solicitar')).toBeHidden();
      descartar(erros);
    });

    test('CA3 POST 409 pedido_em_aberto troca a tela para o estado de pedido em aberto', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { post: 409, corpoPost: { erro: 'pedido_em_aberto' } });
      await abrirDialogo(page);
      await page.locator('#exclusao-ciente').check();
      await page.locator('#exclusao-confirmar').click();
      await expect(page.locator('#exclusao-pedido-em-aberto')).toBeVisible();
      await expect(page.locator('#exclusao-aberto')).toBeHidden();
      descartar(erros);
    });
  });

  test.describe('CA4 — um pedido aberto por conta', () => {
    test('CA4 pedido aberto no GET: mostra protocolo, data de São Paulo, status e como desistir, sem o botão de pedir', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { corpoGet: ABERTO });
      const aberto = page.locator('#exclusao-aberto');
      await expect(aberto).toBeVisible();
      await expect(page.locator('#exclusao-protocolo')).toHaveText(PROTOCOLO);
      await expect(page.locator('#exclusao-data')).toHaveText(DATA_BR);
      await expect(aberto).toContainText('Em análise');
      await expect(page.locator('#exclusao-status')).toHaveText('Recebido. Nossa equipe analisa o pedido e responde pelo e-mail da sua conta.');
      await expect(aberto).toContainText(`Para desistir, escreva para ${CONTATO}.`);
      await expect(page.locator('#exclusao-solicitar')).toBeHidden();
      await expect(page.locator('#exclusao-pedir')).toBeHidden();
      descartar(erros);
    });

    test('CA4 POST 409 exclusao_ja_solicitada mostra o estado aberto com o protocolo e a data do corpo', async ({ page, erros }) => {
      const estado = await abrirConfiguracoes(page, { post: 409, corpoPost: { erro: 'exclusao_ja_solicitada', ...ABERTO } });
      await abrirDialogo(page);
      await page.locator('#exclusao-ciente').check();
      await page.locator('#exclusao-confirmar').click();
      await expect(page.locator('#exclusao-aberto')).toBeVisible();
      await expect(page.locator('#exclusao-protocolo')).toHaveText(PROTOCOLO);
      await expect(page.locator('#exclusao-data')).toHaveText(DATA_BR);
      await expect(page.locator('#exclusao-solicitar')).toBeHidden();
      expect(estado.posts.length).toBe(1);
      descartar(erros);
    });

    test.describe('com o navegador em outro fuso', () => {
      test.use({ timezoneId: 'Pacific/Auckland' });
      test('CA4 a data do pedido é a de São Paulo (14/12/2026), não a do fuso do navegador (15/12/2026)', async ({ page, erros }) => {
        await abrirConfiguracoes(page, { corpoGet: ABERTO });
        await expect(page.locator('#exclusao-data')).toHaveText(DATA_BR);
        descartar(erros);
      });
    });
  });

  test.describe('CA10 — diálogo e erros na tela', () => {
    test('CA10 o diálogo abre com aria-modal e o foco dentro dele', async ({ page, erros }) => {
      await abrirConfiguracoes(page);
      await abrirDialogo(page);
      await expect(dialogo(page)).toHaveAttribute('aria-modal', 'true');
      expect((await focoAtual(page)).dentro, 'foco dentro do diálogo').toBe(true);
      descartar(erros);
    });

    test('CA10 o fundo fica inerte enquanto o diálogo está aberto e volta ao normal ao fechar', async ({ page, erros }) => {
      await abrirConfiguracoes(page);
      await abrirDialogo(page);
      const inerte = () => page.evaluate(() => document.getElementById('exclusao-solicitar')?.closest('[inert]') !== null);
      expect(await inerte(), 'botão de pedir inerte com o diálogo aberto').toBe(true);
      expect(await page.evaluate(() => document.querySelector('#exclusao-dialogo')?.closest('[inert]') === null), 'diálogo fora do inert').toBe(true);
      await page.locator('#exclusao-cancelar').click();
      await expect(dialogo(page)).toBeHidden();
      expect(await inerte(), 'sem inert depois de fechar').toBe(false);
      descartar(erros);
    });

    test('CA10 Tab no último controle volta ao primeiro e Shift+Tab no primeiro vai ao último, sem sair do diálogo', async ({ page, erros }) => {
      await abrirConfiguracoes(page);
      await abrirDialogo(page);
      await page.locator('#exclusao-ciente').check();
      const lista = /** @type {string[]} */ (await focaveis(page));
      expect(lista.length).toBeGreaterThanOrEqual(3);
      const [primeiro, ultimo] = [lista[0], lista[lista.length - 1]];

      await focar(page, ultimo);
      await page.keyboard.press('Tab');
      expect(await focoAtual(page)).toEqual({ chave: primeiro, dentro: true });

      await page.keyboard.press('Shift+Tab');
      expect(await focoAtual(page)).toEqual({ chave: ultimo, dentro: true });
      descartar(erros);
    });

    test('CA10 Confirmar exclusão fica desabilitado até marcar a caixa e volta a desabilitar ao desmarcar', async ({ page, erros }) => {
      await abrirConfiguracoes(page);
      await abrirDialogo(page);
      await expect(page.locator('#exclusao-confirmar')).toBeDisabled();
      await page.locator('#exclusao-ciente').check();
      await expect(page.locator('#exclusao-confirmar')).toBeEnabled();
      await page.locator('#exclusao-ciente').uncheck();
      await expect(page.locator('#exclusao-confirmar')).toBeDisabled();
      descartar(erros);
    });

    test('CA10 Cancelar fecha o diálogo sem POST e devolve o foco ao botão de pedir', async ({ page, erros }) => {
      const estado = await abrirConfiguracoes(page);
      await abrirDialogo(page);
      await page.locator('#exclusao-cancelar').click();
      await expect(dialogo(page)).toBeHidden();
      await expect(page.locator('#exclusao-solicitar')).toBeFocused();
      expect(estado.posts).toEqual([]);
      descartar(erros);
    });

    test('CA10 Esc fecha o diálogo sem POST e devolve o foco ao botão de pedir', async ({ page, erros }) => {
      const estado = await abrirConfiguracoes(page);
      await abrirDialogo(page);
      await page.keyboard.press('Escape');
      await expect(dialogo(page)).toBeHidden();
      await expect(page.locator('#exclusao-solicitar')).toBeFocused();
      expect(estado.posts).toEqual([]);
      descartar(erros);
    });

    test('CA10 clique fora do diálogo fecha sem POST e devolve o foco ao botão de pedir', async ({ page, erros }) => {
      test.skip((page.viewportSize()?.width ?? 1280) < 768, 'no mobile o diálogo ocupa a tela toda: não há "fora" para clicar');
      const estado = await abrirConfiguracoes(page);
      await abrirDialogo(page);
      await page.mouse.click(3, 3);
      await expect(dialogo(page)).toBeHidden();
      await expect(page.locator('#exclusao-solicitar')).toBeFocused();
      expect(estado.posts).toEqual([]);
      descartar(erros);
    });

    test('CA10 POST 503 mostra o aviso com mailto, mantém a caixa marcada e deixa tentar de novo', async ({ page, erros }) => {
      const estado = await abrirConfiguracoes(page, { post: 503 });
      await abrirDialogo(page);
      await page.locator('#exclusao-ciente').check();
      await page.locator('#exclusao-confirmar').click();
      await expect(page.locator('#exclusao-aviso')).toContainText(MSG_FALHA_SOLICITAR);
      await expect(page.locator('#exclusao-aviso a[href^="mailto:"]')).toHaveAttribute('href', new RegExp(CONTATO.replace('.', '\\.')));
      await expect(page.locator('#exclusao-ciente')).toBeChecked();
      await expect(page.locator('#exclusao-aberto')).toBeHidden();

      estado.post = 201;
      await expect(page.locator('#exclusao-confirmar')).toBeEnabled();
      await page.locator('#exclusao-confirmar').click();
      await expect(page.locator('#exclusao-aberto')).toBeVisible();
      await expect(page.locator('#exclusao-aviso')).toBeHidden();
      expect(estado.posts.length).toBe(2);
      descartar(erros);
    });

    test('CA10 POST 429 mostra a mensagem de limite com o tempo de espera', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { post: 429, esperaSegundos: 840 });
      await abrirDialogo(page);
      await page.locator('#exclusao-ciente').check();
      await page.locator('#exclusao-confirmar').click();
      await expect(page.locator('#exclusao-aviso')).toContainText('Muitas tentativas. Tente de novo em 14 minutos.');
      await expect(page.locator('#exclusao-aberto')).toBeHidden();
      descartar(erros);
    });

    test('CA10 POST 401 leva ao login', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { post: 401 });
      await abrirDialogo(page);
      await page.locator('#exclusao-ciente').check();
      await page.locator('#exclusao-confirmar').click();
      await expect(page).toHaveURL(/\/login\.html$/);
      descartar(erros);
    });

    test('CA10 GET 401 leva ao login', async ({ page, erros }) => {
      await mockarPainel(page, { sessao: 200 });
      await mockarExclusao(page, { get: 401 });
      await page.goto('painel.html');
      await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="configuracoes"]').click();
      await expect(page).toHaveURL(/\/login\.html$/);
      descartar(erros);
    });

    test('CA10 GET 503 mostra o estado indisponível com "Tentar de novo", que consulta de novo e mostra o estado certo', async ({ page, erros }) => {
      const estado = await abrirConfiguracoes(page, { get: 503 });
      await expect(page.locator('#exclusao-indisponivel')).toContainText(MSG_FALHA_CARGA);
      await expect(page.locator('#exclusao-solicitar')).toBeHidden();
      estado.get = 200;
      await page.locator('#exclusao-tentar').click();
      await expect(page.locator('#exclusao-indisponivel')).toBeHidden();
      await expect(page.locator('#exclusao-solicitar')).toBeVisible();
      expect(estado.gets).toBe(2);
      descartar(erros);
    });

    test('CA10 a falha de rede no GET também mostra o estado indisponível', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { get: 'abort' });
      await expect(page.locator('#exclusao-indisponivel')).toContainText(MSG_FALHA_CARGA);
      descartar(erros);
    });

    test('CA10 enquanto a consulta não responde, a seção mostra "carregando" e esconde os botões', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { atrasoGet: 1200 });
      await expect(page.locator('#exclusao-carregando')).toBeVisible();
      await expect(page.locator('#exclusao-solicitar')).toBeHidden();
      await expect(page.locator('#exclusao-carregando')).toBeHidden();
      await expect(page.locator('#exclusao-solicitar')).toBeVisible();
      descartar(erros);
    });

    test('CA10 sair da seção e voltar não perde o estado do pedido aberto', async ({ page, erros }) => {
      await abrirConfiguracoes(page, { corpoGet: ABERTO });
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="cancelamento"]').click();
      await expect(page.locator('#topbarTitle')).toHaveText('Cancelamento');
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="configuracoes"]').click();
      await expect(page.locator('#exclusao-aberto')).toBeVisible();
      await expect(page.locator('#exclusao-protocolo')).toHaveText(PROTOCOLO);
      descartar(erros);
    });
  });

  test.describe('CA9 — mobile', () => {
    test.skip(({ isMobile }) => !isMobile, 'CA9 roda no perfil mobile');

    /** @type {[string, Partial<EstadoExclusao>, string[]][]} estados e os botões de cada um (altura ≥ 44 px). */
    const ESTADOS = [
      ['serviço ativo', { corpoGet: SERVICO_ATIVO }, ['#exclusao-ir-cancelamento']],
      ['pedido em aberto', { corpoGet: PEDIDO_EM_ABERTO }, []],
      ['nenhum pedido', { corpoGet: SEM_PEDIDO }, ['#exclusao-solicitar']],
      ['pedido aberto', { corpoGet: ABERTO }, []],
      ['indisponível', { get: 503 }, ['#exclusao-tentar']],
    ];

    for (const largura of [320, 375]) {
      for (const [nome, inicial, botoes] of ESTADOS) {
        test(`CA9 a ${largura} px o estado "${nome}" cabe sem rolagem lateral, com botões ≥ 44 px`, async ({ page, erros }) => {
          await page.setViewportSize({ width: largura, height: 740 });
          await abrirConfiguracoes(page, inicial);
          const principal = { 'serviço ativo': '#exclusao-servico-ativo', 'pedido em aberto': '#exclusao-pedido-em-aberto', 'nenhum pedido': '#exclusao-pedir', 'pedido aberto': '#exclusao-aberto', indisponível: '#exclusao-indisponivel' }[nome];
          await expect(page.locator(/** @type {string} */ (principal))).toBeVisible();
          expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
          for (const botao of botoes) expect((await caixa(page, botao)).height, botao).toBeGreaterThanOrEqual(44);
          descartar(erros);
        });
      }

      test(`CA9 a ${largura} px o estado "carregando" cabe sem rolagem lateral`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 740 });
        await abrirConfiguracoes(page, { atrasoGet: 1500 });
        await expect(page.locator('#exclusao-carregando')).toBeVisible();
        expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
        descartar(erros);
      });

      test(`CA9 a ${largura} px o diálogo aberto cabe na tela, sem rolagem lateral e com botões ≥ 44 px`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 740 });
        await abrirConfiguracoes(page);
        await abrirDialogo(page);
        expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
        const d = await caixa(page, '#exclusao-dialogo');
        expect(d.x, 'diálogo começa dentro da tela').toBeGreaterThanOrEqual(0);
        expect(d.x + d.width, 'diálogo termina dentro da tela').toBeLessThanOrEqual(largura);
        expect(d.y, 'diálogo começa dentro da tela (altura)').toBeGreaterThanOrEqual(0);
        expect(d.y + d.height, 'diálogo termina dentro da tela (altura)').toBeLessThanOrEqual(740 + 1);
        for (const botao of ['#exclusao-confirmar', '#exclusao-cancelar']) {
          expect((await caixa(page, botao)).height, botao).toBeGreaterThanOrEqual(44);
        }
        descartar(erros);
      });
    }
  });
});

// CIT-382 CA6: pedido aprovado pela equipe, com o prazo da anonimização.
test.describe('Pedido de exclusão aprovado', { tag: '@CIT-382' }, () => {
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');
  test.use({ baseURL: BASE_API });
  const APROVADO = { ...ABERTO, estado: 'aprovada', prazo: '2027-01-15T01:30:00.000Z' }; // 14/01/2027 22:30 em São Paulo
  const MSG_APROVADO = 'Aprovado. Seus dados pessoais serão anonimizados a partir de 14/01/2027.';

  for (const largura of [320, 375, 1280]) {
    test(`CA6 a ${largura} px mostra "Aprovado" com a data de São Paulo, sem rolagem lateral`, async ({ page, erros }) => {
      await page.setViewportSize({ width: largura, height: 740 });
      await abrirConfiguracoes(page, { corpoGet: APROVADO });
      await expect(page.locator('#exclusao-status')).toHaveText(MSG_APROVADO);
      await expect(page.locator('#exclusao-situacao')).toHaveText('Aprovado');
      await expect(page.locator('#exclusao-protocolo')).toHaveText(PROTOCOLO);
      await expect(page.locator('#exclusao-solicitar')).toBeHidden();
      expect(await semRolagem(page), 'sem rolagem horizontal na página').toBe(true);
      expect(await page.locator('#exclusao').evaluate(el => el.scrollWidth <= el.clientWidth), 'sem rolagem em #exclusao').toBe(true);
      descartar(erros);
    });
  }

  test('CA6 aprovação desfeita ou pedido novo volta ao texto "Recebido" e à situação "Em análise"', async ({ page, erros }) => {
    const estado = await abrirConfiguracoes(page, { corpoGet: APROVADO });
    await expect(page.locator('#exclusao-status')).toHaveText(MSG_APROVADO);
    estado.corpoGet = ABERTO;
    await abrirMenuSeMobile(page);
    await page.locator('.nav-item[data-section="dashboard"]').click();
    await abrirMenuSeMobile(page);
    await page.locator('.nav-item[data-section="configuracoes"]').click();
    await expect(page.locator('#exclusao-status')).toHaveText('Recebido. Nossa equipe analisa o pedido e responde pelo e-mail da sua conta.');
    await expect(page.locator('#exclusao-situacao')).toHaveText('Em análise');
    descartar(erros);
  });
});
