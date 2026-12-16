// @ts-check
import { test, expect } from './fixtures.js';
import { BASE_API, CONTRA_SITE_PUBLICADO, mockarPainel, descartarPainel, abrirMenuSeMobile } from './painel-mock.js';

// CIT-85: excluir caixa adicional pelo painel (aba E-mails). Modo API (localhost:4200), com as rotas de caixas mockadas
// aqui, registradas depois de `mockarPainel` (têm precedência). O que a API e o worker fazem com o pedido é provado em
// api/test/caixas-operacao.test.js e api/test/painel-caixas-rotas.test.js. Só dados fictícios. Ver .omc/plans/CIT-85.md.

const ID = '11111111-1111-4111-8111-111111111111';
const ENDERECO = 'vendas@exemplo.com.br';
const TITULAR = { id: null, endereco: 'contato@exemplo.com.br', tamanho: '5gb', estado: 'ativa', criadaEm: '2026-12-01T13:00:00Z' };
const CAIXA = { id: ID, endereco: ENDERECO, tamanho: '5gb', estado: 'ativa', criadaEm: '2026-12-10T13:00:00Z' };
const lista = (caixas = [TITULAR, CAIXA], extras = {}) => ({ fonte: 'local', atualizadoEm: '2026-12-15T12:00:00Z', caixas, podeExcluir: true, ...extras });
const PREVIA = { acao: 'excluir', tamanho: '5gb', minimo: 2, ciclo: 'mensal', de: 5, para: 4, mudaValor: true, valorAtualCentavos: 4750, valorNovoCentavos: 4000 };
const bloqueada = bloqueio => ({ acao: 'excluir', tamanho: '5gb', minimo: 2, bloqueio });
const SENHA_PAINEL = 'senha-ficticia-do-painel';

/**
 * @typedef {{ lista: any, previa: any, previaStatus: number, atrasoPrevia: number, post: number|'abort', postCorpo: any, atrasoPost: number, reqs: { previa: string[], post: { url: string, corpo: any }[], lista: number } }} Mocks
 * @param {import('@playwright/test').Page} page @param {Partial<Mocks>} [inicial] @returns {Promise<Mocks>}
 */
async function abrirEmails(page, inicial = {}) {
  await mockarPainel(page, { sessao: 200 });
  /** @type {Mocks} */
  const m = { lista: lista(), previa: PREVIA, previaStatus: 200, atrasoPrevia: 0, post: 202, postCorpo: { estado: 'excluindo' }, atrasoPost: 0, reqs: { previa: [], post: [], lista: 0 }, ...inicial };
  const json = (route, status, corpo) => route.fulfill({ status, headers: { 'cache-control': 'no-store' }, contentType: 'application/json', body: JSON.stringify(corpo) });
  const esperar = ms => new Promise(resolve => setTimeout(resolve, ms));
  await page.route('**/api/painel/caixas', route => { m.reqs.lista++; return json(route, 200, m.lista); });
  await page.route('**/api/painel/caixas/previa**', async route => {
    m.reqs.previa.push(route.request().url());
    if (m.atrasoPrevia) await esperar(m.atrasoPrevia);
    return json(route, m.previaStatus, m.previa);
  });
  await page.route('**/api/painel/caixas/*/exclusao', async route => {
    m.reqs.post.push({ url: route.request().url(), corpo: route.request().postDataJSON() });
    if (m.atrasoPost) await esperar(m.atrasoPost);
    return m.post === 'abort' ? route.abort() : json(route, m.post, m.postCorpo);
  });
  await page.goto('painel.html');
  await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
  await abrirMenuSeMobile(page);
  await page.locator('.nav-item[data-section="emails"]').click();
  await expect(page.locator('li[data-caixa]').first()).toBeVisible();
  return m;
}

/** @param {string[]} erros */
function descartar(erros) {
  descartarPainel(erros);
  for (let i = erros.length - 1; i >= 0; i--) {
    if (/\/api\/painel\/caixas\/(previa.*|[^/]+\/exclusao)$/.test(erros[i].split(' ').slice(1).join(' '))) erros.splice(i, 1);
  }
}

const item = (page, endereco) => page.locator('li[data-caixa]').filter({ hasText: endereco });
const botaoExcluir = page => item(page, ENDERECO).locator('button[data-acao="excluir-caixa"]');
const dialogo = page => page.locator('#dlgExcluirCaixa');
const confirmar = page => page.locator('#btnConfirmarExclusao');

/** Abre o diálogo com a prévia na tela. @param {import('@playwright/test').Page} page */
async function abrirDialogo(page) {
  await botaoExcluir(page).click();
  await expect(page.locator('#fConfirmaEndereco')).toBeFocused();
}

/** @param {import('@playwright/test').Page} page */
async function preencherEEnviar(page) {
  await page.locator('#fConfirmaEndereco').fill(ENDERECO);
  await page.locator('#fExcluirSenha').fill(SENHA_PAINEL);
  await confirmar(page).click();
}

test.describe('CIT-85 painel: excluir caixa', { tag: '@CIT-85' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test('CA1 flag desligada: sem botão de excluir, sem nota do titular e sem "Atualizar"', async ({ page, erros }) => {
    await abrirEmails(page, { lista: lista(undefined, { podeExcluir: undefined }) });
    await expect(page.locator('li[data-caixa]')).toHaveCount(2);
    await expect(page.locator('button[data-acao="excluir-caixa"]')).toHaveCount(0);
    await expect(page.locator('[data-campo="principal"]')).toHaveCount(0);
    await expect(page.locator('#emailsAcoes')).toBeHidden();
    descartar(erros);
  });

  test('CA1 e CA3 o diálogo mostra o aviso, de R$ 47,50 para R$ 40,00 e a próxima fatura; o botão só habilita com o endereço igual', async ({ page, erros }) => {
    const m = await abrirEmails(page);
    await abrirDialogo(page);
    await expect(dialogo(page)).toHaveAttribute('role', 'dialog');
    await expect(dialogo(page)).toHaveAttribute('aria-modal', 'true');
    await expect(dialogo(page)).toContainText(ENDERECO);
    await expect(dialogo(page)).toContainText('As mensagens desta caixa serão apagadas na hora e não podem ser recuperadas.');
    await expect(dialogo(page)).toContainText('Valor atual R$ 47,50 por mês');
    await expect(dialogo(page)).toContainText('Novo valor R$ 40,00 por mês');
    await expect(dialogo(page)).toContainText('A partir da próxima fatura. Faturas já emitidas não mudam.');
    const url = new URL(m.reqs.previa[0]);
    expect([url.searchParams.get('acao'), url.searchParams.get('caixa')]).toEqual(['excluir', ID]);
    await expect(confirmar(page)).toBeDisabled();
    await page.locator('#fConfirmaEndereco').fill('contato@exemplo.com.br');
    await expect(confirmar(page)).toBeDisabled();
    await page.locator('#fConfirmaEndereco').press('Enter');
    expect(m.reqs.post).toHaveLength(0);
    await page.locator('#fConfirmaEndereco').fill('VENDAS@Exemplo.com.br');
    await expect(confirmar(page)).toBeEnabled();
    descartar(erros);
  });

  test('CA1 Esc e "Cancelar" fecham, limpam os campos e devolvem o foco ao botão; Tab não sai do diálogo', async ({ page, erros }) => {
    await abrirEmails(page);
    await abrirDialogo(page);
    await page.locator('#fConfirmaEndereco').fill(ENDERECO);
    await page.locator('#fExcluirSenha').fill(SENHA_PAINEL);
    await confirmar(page).focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('#fConfirmaEndereco')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialogo(page)).toBeHidden();
    await expect(botaoExcluir(page)).toBeFocused();
    await abrirDialogo(page);
    await expect(page.locator('#fConfirmaEndereco')).toHaveValue('');
    await expect(page.locator('#fExcluirSenha')).toHaveValue('');
    await page.locator('#btnCancelarExclusao').click();
    await expect(botaoExcluir(page)).toBeFocused();
    descartar(erros);
  });

  test('CA1 enquanto a prévia carrega, o foco está no diálogo e não há campo nem botão de confirmar; fechar descarta a resposta', async ({ page, erros }) => {
    await abrirEmails(page, { atrasoPrevia: 600 });
    await botaoExcluir(page).click();
    await expect(page.locator('#excluirCaixaTitulo')).toBeFocused();
    await expect(page.locator('#excluirCaixaCarregando')).toBeVisible();
    await expect(page.locator('#fConfirmaEndereco')).toBeHidden();
    await expect(confirmar(page)).toBeHidden();
    const resposta = page.waitForResponse('**/caixas/previa**');
    await page.keyboard.press('Escape');
    await resposta;
    await page.waitForTimeout(100);
    await expect(dialogo(page)).toBeHidden();
    descartar(erros);
  });

  test('CA2 o POST leva a confirmação, o valor da prévia e a senha; com 202 o item mostra "Excluindo…" e some ao atualizar', async ({ page, erros }) => {
    const m = await abrirEmails(page);
    await abrirDialogo(page);
    m.lista = lista([TITULAR, { ...CAIXA, estado: 'excluindo' }]);
    await preencherEEnviar(page);
    await expect(dialogo(page)).toBeHidden();
    await expect(item(page, ENDERECO).locator('[data-campo="estado"]')).toHaveText('Excluindo…');
    await expect(page.locator('#emailsAviso')).toContainText('Pedido recebido.');
    expect(m.reqs.post).toHaveLength(1);
    expect(new URL(m.reqs.post[0].url).pathname).toBe(`/api/painel/caixas/${ID}/exclusao`);
    expect(m.reqs.post[0].corpo).toEqual({ confirmacao: ENDERECO, valorEsperado: 4000, senhaAtual: SENHA_PAINEL });
    await expect(page.locator('#emailsTitulo')).toBeFocused();
    await expect(item(page, ENDERECO).getByRole('button')).toHaveCount(0);
    m.lista = lista([TITULAR]);
    await page.locator('#btnAtualizarCaixas').click();
    await expect(item(page, ENDERECO)).toHaveCount(0);
    await expect(page.locator('#btnAtualizarCaixas')).toBeFocused();
    descartar(erros);
  });

  test('CA2 durante o envio, o 2º clique e o Esc não fazem nada', async ({ page, erros }) => {
    const m = await abrirEmails(page, { atrasoPost: 600 });
    await abrirDialogo(page);
    await preencherEEnviar(page);
    await expect(confirmar(page)).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialogo(page)).toBeVisible();
    await expect(dialogo(page)).toBeHidden();
    expect(m.reqs.post).toHaveLength(1);
    descartar(erros);
  });

  test('CA2 409 valor_mudou repinta os valores e o novo envio leva o valor novo', async ({ page, erros }) => {
    const m = await abrirEmails(page, { post: 409, postCorpo: { erro: 'valor_mudou', previa: { ...PREVIA, valorNovoCentavos: 3900 } } });
    await abrirDialogo(page);
    await preencherEEnviar(page);
    await expect(page.locator('#excluirCaixaErro')).toContainText('O valor mudou');
    await expect(dialogo(page)).toContainText('R$ 39,00 por mês');
    m.post = 202;
    await confirmar(page).click();
    await expect.poll(() => m.reqs.post.length).toBe(2);
    expect(m.reqs.post[1].corpo.valorEsperado).toBe(3900);
    descartar(erros);
  });

  test('senha do painel vazia não envia; errada (403) limpa só a senha, com o texto da troca de senha', async ({ page, erros }) => {
    const m = await abrirEmails(page, { post: 403, postCorpo: { erro: 'reautenticacao' } });
    await abrirDialogo(page);
    await page.locator('#fConfirmaEndereco').fill(ENDERECO);
    await confirmar(page).click();
    await expect(page.locator('#excluirCaixaErro')).toContainText('Informe a sua senha do painel.');
    expect(m.reqs.post).toHaveLength(0);
    await preencherEEnviar(page);
    await expect(page.locator('#excluirCaixaErro')).toContainText('A senha do painel não confere. Use a senha com que você entra aqui, não a da caixa.');
    await expect(page.locator('#fExcluirSenha')).toHaveValue('');
    await expect(page.locator('#fExcluirSenha')).toBeFocused();
    await expect(page.locator('#fConfirmaEndereco')).toHaveValue(ENDERECO);
    descartar(erros);
  });

  for (const [nome, post, postCorpo, texto] of /** @type {[string, number|'abort', any, string][]} */ ([
    ['429', 429, { erro: 'muitas_tentativas', esperaSegundos: 120 }, 'minuto'],
    ['503', 503, { erro: 'caixas_indisponiveis' }, 'Não foi possível excluir a caixa agora.'],
    ['sem resposta', 'abort', null, 'O pedido pode ter sido recebido.'],
  ])) {
    test(`falha no envio (${nome}): a mensagem aparece e o diálogo continua`, async ({ page, erros }) => {
      await abrirEmails(page, { post, postCorpo });
      await abrirDialogo(page);
      await preencherEEnviar(page);
      await expect(page.locator('#excluirCaixaErro')).toContainText(texto);
      await expect(confirmar(page)).toBeEnabled();
      await expect(confirmar(page)).toBeFocused();
      descartar(erros);
    });
  }

  test('CA4 o titular não tem botão e mostra a explicação', async ({ page, erros }) => {
    await abrirEmails(page);
    const titular = item(page, TITULAR.endereco);
    await expect(titular.locator('button[data-acao="excluir-caixa"]')).toHaveCount(0);
    await expect(titular).toContainText('Caixa principal: não pode ser excluída.');
    await expect(titular.getByRole('button', { name: /Trocar senha/ })).toHaveCount(1);
    descartar(erros);
  });

  const MOTIVOS = [
    ['minimo_do_tipo', 'É preciso manter ao menos 2 contas de 5 GB.'],
    ['limite_de_addons', 'Os seus add-ons precisam da quantidade atual de contas.'],
    ['cobranca_em_ajuste', 'Há outra alteração em andamento na sua conta.'],
    ['cancelamento_solicitado', 'Há um cancelamento solicitado na sua assinatura.'],
    ['exclusao_indisponivel', 'Fale com o suporte: comercial@citmail.com.br.'],
  ];
  for (const [motivo, texto] of MOTIVOS) {
    test(`CA4 bloqueio ${motivo}: só o motivo, sem campo nem botão de confirmar`, async ({ page, erros }) => {
      await abrirEmails(page, { previa: bloqueada(motivo) });
      await botaoExcluir(page).click();
      await expect(page.locator('#excluirCaixaErro')).toContainText(texto);
      await expect(page.locator('#fConfirmaEndereco')).toBeHidden();
      await expect(page.locator('#fExcluirSenha')).toBeHidden();
      await expect(confirmar(page)).toBeHidden();
      await expect(dialogo(page)).not.toContainText('serão apagadas', { useInnerText: true });
      await expect(page.locator('#btnCancelarExclusao')).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(botaoExcluir(page)).toBeFocused();
      descartar(erros);
    });
  }

  test('CA4 bloqueio descoberto só no envio (422): o diálogo passa a mostrar só o motivo', async ({ page, erros }) => {
    await abrirEmails(page, { post: 422, postCorpo: { erro: 'exclusao_bloqueada', motivo: 'minimo_do_tipo', minimo: 2 } });
    await abrirDialogo(page);
    await preencherEEnviar(page);
    await expect(page.locator('#excluirCaixaErro')).toContainText('É preciso manter ao menos 2 contas de 5 GB.');
    await expect(page.locator('#fConfirmaEndereco')).toBeHidden();
    descartar(erros);
  });

  test('CA5 com a cobrança em ajuste, #emailsAviso explica; a caixa devolvida mostra por que não foi excluída', async ({ page, erros }) => {
    const m = await abrirEmails(page, { lista: lista([TITULAR, { ...CAIXA, exclusaoFalhou: 'servico_indisponivel' }], { cobrancaEmAjuste: true }) });
    await expect(page.locator('#emailsAviso')).toContainText('Caixa excluída. A redução da cobrança está em andamento.');
    await expect(item(page, ENDERECO).locator('[data-campo="exclusaoFalhou"]')).toContainText('A caixa não foi excluída: o serviço de e-mail não respondeu.');
    await expect(botaoExcluir(page)).toBeEnabled();
    m.lista = lista();
    await page.locator('#btnAtualizarCaixas').click();
    await expect(page.locator('#emailsAviso')).toBeHidden();
    descartar(erros);
  });

  test('CA2 a exclusão que termina antes da lista recarregar não deixa o aviso de pedido recebido', async ({ page, erros }) => {
    const m = await abrirEmails(page);
    await abrirDialogo(page);
    m.lista = lista([TITULAR]);
    await preencherEEnviar(page);
    await expect(item(page, ENDERECO)).toHaveCount(0);
    await expect(item(page, TITULAR.endereco)).toHaveCount(1);
    await expect(page.locator('#emailsAviso')).toBeHidden();
    descartar(erros);
  });

  for (const [motivo, texto] of [
    ['minimo_do_tipo', 'A caixa não foi excluída. É preciso manter o mínimo de contas de 5 GB.'],
    ['limite_de_addons', 'A caixa não foi excluída. Os seus add-ons precisam da quantidade atual de contas.'],
  ]) {
    test(`CA5 exclusão devolvida pelo job por ${motivo}: a lista explica, com o texto do diálogo`, async ({ page, erros }) => {
      await abrirEmails(page, { lista: lista([TITULAR, { ...CAIXA, exclusaoFalhou: motivo }]) });
      await expect(item(page, ENDERECO).locator('[data-campo="exclusaoFalhou"]')).toContainText(texto);
      descartar(erros);
    });
  }

  for (const [width, height] of [[320, 640], [375, 667]]) {
    test(`CA8 a ${width} × ${height}, o diálogo cabe sem rolagem horizontal e o botão de confirmar aparece sem rolar`, async ({ page, erros }) => {
      await page.setViewportSize({ width, height });
      await abrirEmails(page);
      await abrirDialogo(page);
      await page.locator('#fConfirmaEndereco').fill(ENDERECO);
      await expect(confirmar(page)).toBeInViewport({ ratio: 1 });
      const medidas = await dialogo(page).evaluate(el => ({ rolagem: el.scrollTop, largura: el.scrollWidth - el.clientWidth, pagina: document.documentElement.scrollWidth - window.innerWidth }));
      expect(medidas.rolagem).toBe(0);
      expect(medidas.largura).toBeLessThanOrEqual(0);
      expect(medidas.pagina).toBeLessThanOrEqual(0);
      descartar(erros);
    });
  }
});
