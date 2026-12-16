// @ts-check
import { test, expect } from './fixtures.js';
import { BASE_API, CONTRA_SITE_PUBLICADO, mockarPainel, descartarPainel, abrirMenuSeMobile } from './painel-mock.js';

// CIT-84: criar caixa adicional pelo painel (aba E-mails). Modo API (localhost:4200). As rotas de caixas são mockadas aqui,
// registradas depois de `mockarPainel` (têm precedência): GET e POST de /api/painel/caixas e GET de /caixas/previa. O que a
// API faz com o pedido (cobrança antes da caixa, estados e falhas) é provado em api/test/caixas-operacao.test.js. Só dados
// fictícios. Ver .omc/plans/CIT-84.md.

const CRIACAO_MENSAL = { dominio: 'exemplo.com.br', ciclo: 'mensal', precos: { '5gb': 1000, '25gb': 2000, '50gb': 3000 } };
const CRIACAO_ANUAL = { dominio: 'exemplo.com.br', ciclo: 'anual', precos: { '5gb': 800, '25gb': 1600, '50gb': 2400 } };
const TITULAR = { id: null, endereco: 'contato@exemplo.com.br', tamanho: '5gb', estado: 'ativa', criadaEm: '2026-12-01T13:00:00Z' };
const lista = (caixas, extras = {}) => ({ fonte: 'local', atualizadoEm: '2026-12-10T12:00:00Z', caixas, podeCriar: true, criacao: CRIACAO_MENSAL, ...extras });

const SENHA_PAINEL = 'senha-ficticia-do-painel';

const PREVIA_NOVA = { acao: 'criar', tamanho: '5gb', ciclo: 'mensal', de: 4, para: 5, mudaValor: true, valorAtualCentavos: 4000, valorNovoCentavos: 4750, minimoAplicado: false, minimo: 2 };
const PREVIA_INCLUIDA = { ...PREVIA_NOVA, de: 2, para: 2, mudaValor: false, valorAtualCentavos: 2000, valorNovoCentavos: 2000 };
const PREVIA_MINIMO = { ...PREVIA_NOVA, de: 0, para: 2, valorAtualCentavos: 2000, valorNovoCentavos: 4000, minimoAplicado: true };

/**
 * @typedef {{ lista: any, previa: any, previaStatus: number, previaErro: any, previaPorTamanho?: Record<string, any>, post: number, postCorpo: any, atrasoPost: number, atrasoPrevia: Record<string, number>,
 *   reqs: { previa: string[], post: any[], lista: number } }} Mocks
 * @param {import('@playwright/test').Page} page @param {Partial<Mocks>} [inicial] @returns {Promise<Mocks>}
 */
async function mockarCaixasCriar(page, inicial = {}) {
  /** @type {Mocks} */
  const m = { lista: lista([TITULAR]), previa: PREVIA_NOVA, previaStatus: 200, previaErro: { erro: 'cobranca_bloqueada' }, post: 202, postCorpo: { estado: 'criando' }, atrasoPost: 0, atrasoPrevia: {}, reqs: { previa: [], post: [], lista: 0 }, ...inicial };
  const json = (route, status, corpo) => route.fulfill({ status, headers: { 'cache-control': 'no-store' }, contentType: 'application/json', body: JSON.stringify(corpo) });
  await page.route('**/api/painel/caixas', async route => {
    if (route.request().method() === 'POST') {
      m.reqs.post.push(route.request().postDataJSON());
      if (m.atrasoPost) await new Promise(resolve => setTimeout(resolve, m.atrasoPost));
      return json(route, m.post, m.postCorpo);
    }
    m.reqs.lista++;
    return json(route, 200, m.lista);
  });
  await page.route('**/api/painel/caixas/previa**', async route => {
    m.reqs.previa.push(route.request().url());
    const tamanho = new URL(route.request().url()).searchParams.get('tamanho') ?? '';
    if (m.atrasoPrevia[tamanho]) await new Promise(resolve => setTimeout(resolve, m.atrasoPrevia[tamanho]));
    return json(route, m.previaStatus, m.previaStatus === 200 ? { ...m.previa, ...m.previaPorTamanho?.[tamanho], tamanho } : m.previaErro);
  });
  return m;
}

/** @param {string[]} erros */
function descartar(erros) {
  descartarPainel(erros);
  for (let i = erros.length - 1; i >= 0; i--) {
    if (/\/api\/painel\/caixas(\/previa.*)?$/.test(erros[i].split(' ').slice(1).join(' '))) erros.splice(i, 1);
  }
}

/** @param {import('@playwright/test').Page} page @param {Partial<Mocks>} [inicial] */
async function abrirEmails(page, inicial = {}) {
  await mockarPainel(page, { sessao: 200 });
  const mocks = await mockarCaixasCriar(page, inicial);
  await page.goto('painel.html');
  await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
  await abrirMenuSeMobile(page);
  await page.locator('.nav-item[data-section="emails"]').click();
  await expect(page.locator('#sec-emails')).toHaveClass(/active/);
  return mocks;
}

/** @param {import('@playwright/test').Page} page @param {'5gb'|'25gb'|'50gb'} [tamanho] */
async function abrirFormulario(page, tamanho = '5gb') {
  await page.locator('#btnCriarCaixa').click();
  await expect(page.locator('#formCriarCaixa')).toBeVisible();
  await page.locator(`input[name="caixaTamanho"][value="${tamanho}"]`).check();
  await page.locator('#caixaSenhaAtual').fill(SENHA_PAINEL);
}

const semRolagem = page => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.describe('CIT-84 painel: criar caixa', { tag: '@CIT-84' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test.describe('CA1 — flag e formulário', () => {
    test('CA1 flag desligada, lista vazia: botão desabilitado com a nota atual e nenhum formulário', async ({ page, erros }) => {
      await abrirEmails(page, { lista: { fonte: 'local', atualizadoEm: '2026-12-10T12:00:00Z', caixas: [] } });
      await expect(page.locator('#btnCriarCaixa')).toBeDisabled();
      await expect(page.locator('#criarCaixaNota')).toBeVisible();
      await expect(page.locator('#formCriarCaixa')).toBeHidden();
      descartar(erros);
    });

    test('CA1 flag desligada, lista com caixa: não há botão de criar nem ações', async ({ page, erros }) => {
      await abrirEmails(page, { lista: { fonte: 'local', atualizadoEm: '2026-12-10T12:00:00Z', caixas: [TITULAR] } });
      await expect(page.locator('#emailsAcoes')).toBeHidden();
      await expect(page.locator('#btnCriarCaixa')).not.toBeVisible();
      descartar(erros);
    });

    test('CA1 flag ligada, lista vazia: botão habilitado abre o formulário', async ({ page, erros }) => {
      await abrirEmails(page, { lista: lista([]) });
      await expect(page.locator('#btnCriarCaixa')).toBeEnabled();
      await page.locator('#btnCriarCaixa').click();
      await expect(page.locator('#formCriarCaixa')).toBeVisible();
      descartar(erros);
    });

    test('CA1 flag ligada, lista com caixas: botão habilitado, domínio fixo e três tamanhos com o preço mensal', async ({ page, erros }) => {
      await abrirEmails(page);
      await expect(page.locator('#btnCriarCaixa')).toBeEnabled();
      await page.locator('#btnCriarCaixa').click();
      await expect(page.locator('#fCaixaLocal')).toBeVisible();
      await expect(page.locator('#caixaDominio')).toHaveText('@exemplo.com.br');
      await expect(page.locator('input[name="caixaTamanho"]')).toHaveCount(3);
      await expect(page.locator('[data-preco="5gb"]')).toHaveText('R$ 10,00/mês');
      await expect(page.locator('[data-preco="25gb"]')).toHaveText('R$ 20,00/mês');
      await expect(page.locator('#caixaConfirmar')).toBeDisabled();
      descartar(erros);
    });

    test('CA1 no ciclo anual, o preço unitário do tamanho é R$ 8,00/mês', async ({ page, erros }) => {
      await abrirEmails(page, { lista: lista([TITULAR], { criacao: CRIACAO_ANUAL }) });
      await page.locator('#btnCriarCaixa').click();
      await expect(page.locator('[data-preco="5gb"]')).toHaveText('R$ 8,00/mês');
      descartar(erros);
    });
  });

  test.describe('CA2 — prévia', () => {
    test('CA2 escolher o tamanho consulta a prévia de criar e mostra valor atual, novo valor, período e a próxima fatura (4 para 5 contas)', async ({ page, erros }) => {
      const mocks = await abrirEmails(page);
      await abrirFormulario(page);
      const previa = page.locator('#caixaPrevia');
      await expect(previa).toContainText('Valor atual R$ 40,00 por mês');
      await expect(previa).toContainText('Novo valor R$ 47,50 por mês');
      await expect(previa).toContainText('A partir da próxima fatura');
      expect(mocks.reqs.previa).toHaveLength(1);
      expect(new URL(mocks.reqs.previa[0]).searchParams.get('acao')).toBe('criar');
      expect(new URL(mocks.reqs.previa[0]).searchParams.get('tamanho')).toBe('5gb');
      await expect(page.locator('#caixaConfirmar')).toBeEnabled();
      descartar(erros);
    });

    test('CA2 licença a nomear: "Já incluída na sua assinatura", sem novo valor', async ({ page, erros }) => {
      await abrirEmails(page, { previa: PREVIA_INCLUIDA });
      await abrirFormulario(page);
      await expect(page.locator('#caixaPrevia')).toContainText('Já incluída na sua assinatura');
      await expect(page.locator('#caixaPrevia')).not.toContainText('Novo valor');
      descartar(erros);
    });

    test('CA2 a 1ª caixa de 5 GB de quem só tem 25 GB cobra 2 e avisa do mínimo', async ({ page, erros }) => {
      await abrirEmails(page, { previa: PREVIA_MINIMO });
      await abrirFormulario(page);
      await expect(page.locator('#caixaPrevia')).toContainText('O mínimo para 5 GB é de 2 contas.');
      descartar(erros);
    });

    test('CA2 prévia antiga que chega depois da nova é descartada', async ({ page, erros }) => {
      const mocks = await abrirEmails(page, { atrasoPrevia: { '5gb': 800 }, previaPorTamanho: { '5gb': { valorNovoCentavos: 1111 }, '25gb': { valorNovoCentavos: 6000 } } });
      await abrirFormulario(page, '5gb');
      const antiga = page.waitForResponse(r => r.url().includes('tamanho=5gb'));
      await page.locator('input[name="caixaTamanho"][value="25gb"]').check();
      await expect(page.locator('#caixaPrevia')).toContainText('R$ 60,00');
      await (await antiga).finished();
      await page.waitForTimeout(200);
      await expect(page.locator('#caixaPrevia')).toContainText('R$ 60,00');
      await page.locator('#fCaixaLocal').fill('financeiro');
      await page.locator('#caixaConfirmar').click();
      await expect.poll(() => mocks.reqs.post.length).toBe(1);
      expect(mocks.reqs.post[0]).toMatchObject({ tamanho: '25gb', valorEsperado: 6000 });
      descartar(erros);
    });

    test('CA2 no anual a prévia diz "por ano"', async ({ page, erros }) => {
      await abrirEmails(page, { lista: lista([TITULAR], { criacao: CRIACAO_ANUAL }), previa: { ...PREVIA_NOVA, ciclo: 'anual', valorAtualCentavos: 38400, valorNovoCentavos: 48000 } });
      await abrirFormulario(page);
      await expect(page.locator('#caixaPrevia')).toContainText('por ano');
      await expect(page.locator('#caixaPrevia')).not.toContainText('por mês');
      descartar(erros);
    });

    test('CA2 prévia recusada pela API mostra a mensagem em #caixaErro (role=alert) e não libera o envio', async ({ page, erros }) => {
      await abrirEmails(page, { previaStatus: 409, previaErro: { erro: 'mais_de_um_pedido' } });
      await abrirFormulario(page);
      await expect(page.locator('#caixaErro')).toHaveAttribute('role', 'alert');
      await expect(page.locator('#caixaErro')).toContainText('Fale com o suporte para criar a caixa.');
      await expect(page.locator('#caixaConfirmar')).toBeDisabled();
      descartar(erros);
    });
  });

  test.describe('CA3 e CA4 — criação', () => {
    test('CA3 o POST leva local, tamanho, o valor da prévia (centavos) e a senha do painel, sem mais campos', async ({ page, erros }) => {
      const mocks = await abrirEmails(page);
      await abrirFormulario(page);
      await expect(page.locator('#caixaPrevia')).toContainText('R$ 47,50');
      await page.locator('#fCaixaLocal').fill('Financeiro');
      await page.locator('#caixaConfirmar').click();
      await expect.poll(() => mocks.reqs.post.length).toBe(1);
      expect(mocks.reqs.post[0]).toEqual({ local: 'financeiro', tamanho: '5gb', valorEsperado: 4750, senhaAtual: SENHA_PAINEL });
      descartar(erros);
    });

    test('CA3 409 valor_mudou repinta a prévia nova, avisa e mantém o formulário', async ({ page, erros }) => {
      const mocks = await abrirEmails(page, { post: 409, postCorpo: { erro: 'valor_mudou', previa: { ...PREVIA_NOVA, valorNovoCentavos: 5000 } } });
      await abrirFormulario(page);
      await page.locator('#fCaixaLocal').fill('financeiro');
      await page.locator('#caixaConfirmar').click();
      await expect(page.locator('#caixaErro')).toContainText('O valor mudou');
      await expect(page.locator('#caixaPrevia')).toContainText('R$ 50,00');
      await expect(page.locator('#formCriarCaixa')).toBeVisible();
      mocks.post = 202;
      await page.locator('#caixaConfirmar').click();
      await expect.poll(() => mocks.reqs.post.length).toBe(2);
      expect(mocks.reqs.post[1].valorEsperado).toBe(5000);
      descartar(erros);
    });

    test('CA4 202 fecha o formulário, recarrega a lista e a caixa aparece como "Criando…"', async ({ page, erros }) => {
      const mocks = await abrirEmails(page);
      await abrirFormulario(page);
      await page.locator('#fCaixaLocal').fill('financeiro');
      mocks.lista = lista([TITULAR, { id: 'c1', endereco: 'financeiro@exemplo.com.br', tamanho: '5gb', estado: 'criando', criadaEm: null }]);
      await page.locator('#caixaConfirmar').click();
      await expect(page.locator('#formCriarCaixa')).toBeHidden();
      const nova = page.locator('li[data-caixa]').filter({ hasText: 'financeiro@exemplo.com.br' });
      await expect(nova.locator('[data-campo="estado"]')).toHaveText('Criando…');
      descartar(erros);
    });

    test('CA4 o foco vai a "Criar caixa" depois do 202 e fica em "Atualizar" ao recarregar', async ({ page, erros }) => {
      const mocks = await abrirEmails(page);
      await abrirFormulario(page);
      await page.locator('#fCaixaLocal').fill('financeiro');
      await page.locator('#caixaConfirmar').click();
      await expect(page.locator('#formCriarCaixa')).toBeHidden();
      await expect.poll(() => mocks.reqs.lista).toBe(2);
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      await expect(page.locator('#btnCriarCaixa')).toBeFocused();
      await page.locator('#btnAtualizarCaixas').focus();
      await page.keyboard.press('Enter');
      await expect.poll(() => mocks.reqs.lista).toBe(3);
      await expect(page.locator('li[data-caixa]')).toHaveCount(1);
      await expect(page.locator('#btnAtualizarCaixas')).toBeFocused();
      descartar(erros);
    });

    test('CA4 "Atualizar" com a criação desligada no meio tempo leva o foco ao título da seção', async ({ page, erros }) => {
      const mocks = await abrirEmails(page);
      mocks.lista = { fonte: 'local', atualizadoEm: '2026-12-10T12:00:00Z', caixas: [TITULAR] };
      await page.locator('#btnAtualizarCaixas').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#emailsAcoes')).toBeHidden();
      await expect(page.locator('#emailsTitulo')).toBeFocused();
      descartar(erros);
    });

    test('CA4 "Atualizar" com o formulário aberto mantém o nome, o tamanho, a prévia e a senha', async ({ page, erros }) => {
      const mocks = await abrirEmails(page);
      await abrirFormulario(page, '25gb');
      await page.locator('#fCaixaLocal').fill('financeiro');
      await expect(page.locator('#caixaPrevia')).toContainText('R$ 47,50');
      mocks.lista = lista([TITULAR, { id: 'c1', endereco: 'vendas@exemplo.com.br', tamanho: '5gb', estado: 'ativa', criadaEm: null }]);
      await page.locator('#btnAtualizarCaixas').click();
      await expect(page.locator('li[data-caixa]')).toHaveCount(2);
      await expect(page.locator('#formCriarCaixa')).toBeVisible();
      await expect(page.locator('#fCaixaLocal')).toHaveValue('financeiro');
      await expect(page.locator('input[name="caixaTamanho"][value="25gb"]')).toBeChecked();
      await expect(page.locator('#caixaSenhaAtual')).toHaveValue(SENHA_PAINEL);
      await expect(page.locator('#caixaPrevia')).toContainText('R$ 47,50');
      await expect(page.locator('#caixaConfirmar')).toBeEnabled();
      descartar(erros);
    });

    test('CA4 "Atualizar" recarrega e a caixa concluída aparece como "Ativa" com o tamanho escolhido', async ({ page, erros }) => {
      const mocks = await abrirEmails(page, { lista: lista([TITULAR, { id: 'c1', endereco: 'financeiro@exemplo.com.br', tamanho: '25gb', estado: 'criando', criadaEm: null }]) });
      const nova = page.locator('li[data-caixa]').filter({ hasText: 'financeiro@exemplo.com.br' });
      await expect(nova.locator('[data-campo="estado"]')).toHaveText('Criando…');
      mocks.lista = lista([TITULAR, { id: 'c1', endereco: 'financeiro@exemplo.com.br', tamanho: '25gb', estado: 'ativa', criadaEm: '2026-12-15T13:00:00Z' }]);
      await page.locator('#btnAtualizarCaixas').click();
      await expect(nova.locator('[data-campo="estado"]')).toHaveText('Ativa');
      await expect(nova.locator('[data-campo="tamanho"]')).toHaveText('25 GB');
      descartar(erros);
    });

    test('CA4 sem acompanhamento automático: a lista não é recarregada sozinha', async ({ page, erros }) => {
      const mocks = await abrirEmails(page, { lista: lista([TITULAR, { id: 'c1', endereco: 'financeiro@exemplo.com.br', tamanho: '5gb', estado: 'criando', criadaEm: null }]) });
      const antes = mocks.reqs.lista;
      await page.waitForTimeout(2500);
      expect(mocks.reqs.lista).toBe(antes);
      descartar(erros);
    });

    for (const [motivo, texto] of [
      ['caixa_existente', 'Este endereço já existe no serviço de e-mail. Escolha outro nome.'],
      ['sem_licenca', 'Não há caixa deste tamanho disponível agora. Fale com o suporte.'],
      ['valor_mudou', 'O valor mudou antes da criação. Nada foi cobrado; crie a caixa de novo.'],
      ['cobranca_recusada', 'O ajuste da cobrança foi recusado. Tente de novo mais tarde.'],
      ['cobranca_sem_caixa', 'A caixa não foi criada e a cobrança está em ajuste pela nossa equipe.'],
    ]) {
      test(`CA4 operação que falhou (${motivo}) aparece como "Não criada" com o texto do motivo`, async ({ page, erros }) => {
        await abrirEmails(page, { lista: lista([TITULAR, { id: 'c2', endereco: 'falhou@exemplo.com.br', tamanho: '5gb', estado: 'nao_criada', motivo, criadaEm: null }]) });
        const item = page.locator('li[data-caixa]').filter({ hasText: 'falhou@exemplo.com.br' });
        await expect(item.locator('[data-campo="estado"]')).toHaveText('Não criada');
        await expect(item.locator('[data-campo="motivo"]')).toHaveText(texto);
        await expect(item.getByRole('button', { name: /Trocar senha/ })).toHaveCount(0);
        descartar(erros);
      });
    }

    test('CA4 só a caixa ativa tem "Trocar senha"; criando não tem', async ({ page, erros }) => {
      await abrirEmails(page, { lista: lista([TITULAR, { id: 'c1', endereco: 'financeiro@exemplo.com.br', tamanho: '5gb', estado: 'criando', criadaEm: null }]) });
      const criando = page.locator('li[data-caixa]').filter({ hasText: 'financeiro@exemplo.com.br' });
      await expect(criando.getByRole('button', { name: /Trocar senha/ })).toHaveCount(0);
      await expect(page.locator('li[data-caixa]').filter({ hasText: 'contato@exemplo.com.br' }).getByRole('button', { name: /Trocar senha/ })).toHaveCount(1);
      descartar(erros);
    });
  });

  test.describe('CA5 — recusas sem efeito', () => {
    test('CA5 nome inválido no navegador: mensagem em #caixaErro e nenhum POST', async ({ page, erros }) => {
      const mocks = await abrirEmails(page);
      await abrirFormulario(page);
      await expect(page.locator('#caixaPrevia')).toContainText('R$ 47,50');
      await page.locator('#fCaixaLocal').fill('-inválido');
      await page.locator('#caixaConfirmar').click();
      await expect(page.locator('#caixaErro')).toContainText('Nome inválido.');
      expect(mocks.reqs.post).toHaveLength(0);
      descartar(erros);
    });

    for (const [nome, texto] of [
      ['a..b', 'Não use um ponto logo depois do outro.'],
      ['Postmaster', 'Este nome é reservado para a administração do domínio.'],
    ]) {
      test(`CA5 nome recusado no navegador (${nome}): mensagem própria, foco no nome e nenhum POST`, async ({ page, erros }) => {
        const mocks = await abrirEmails(page);
        await abrirFormulario(page);
        await expect(page.locator('#caixaPrevia')).toContainText('R$ 47,50');
        await page.locator('#fCaixaLocal').fill(nome);
        await page.locator('#caixaConfirmar').click();
        await expect(page.locator('#caixaErro')).toContainText(texto);
        await expect(page.locator('#fCaixaLocal')).toBeFocused();
        expect(mocks.reqs.post).toHaveLength(0);
        descartar(erros);
      });
    }

    test('CA5 senha do painel vazia não envia; errada (403 reautenticacao) limpa só a senha, com o foco nela', async ({ page, erros }) => {
      const mocks = await abrirEmails(page, { post: 403, postCorpo: { erro: 'reautenticacao' } });
      await abrirFormulario(page);
      const senha = page.locator('#caixaSenhaAtual');
      await page.locator('#fCaixaLocal').fill('financeiro');
      await senha.fill('');
      await page.locator('#caixaConfirmar').click();
      await expect(page.locator('#caixaErro')).toContainText('Informe a sua senha do painel.');
      await expect(senha).toBeFocused();
      expect(mocks.reqs.post).toHaveLength(0);
      await senha.fill('errada');
      await page.locator('#caixaConfirmar').click();
      await expect(page.locator('#caixaErro')).toContainText('A senha do painel não confere.');
      await expect(senha).toHaveValue('');
      await expect(senha).toBeFocused();
      await expect(page.locator('#fCaixaLocal')).toHaveValue('financeiro');
      await expect(page.locator('#caixaPrevia')).toContainText('R$ 47,50');
      descartar(erros);
    });

    for (const [status, erro, texto] of [
      [409, 'caixa_existente', 'Este endereço já existe. Escolha outro nome.'],
      [409, 'operacao_em_andamento', 'Há outra alteração em andamento na sua conta.'],
      [409, 'mais_de_um_pedido', 'Fale com o suporte para criar a caixa.'],
      [409, 'cobranca_bloqueada', 'A assinatura não permite criar caixas agora.'],
      [422, 'limite_de_caixas', 'Você atingiu o limite de caixas.'],
      [400, 'dados_invalidos', 'Nome inválido.'],
      [400, 'nome_reservado', 'Este nome é reservado'],
    ]) {
      test(`CA5 ${status} ${erro}: #caixaErro (role=alert) mostra a mensagem e o formulário continua`, async ({ page, erros }) => {
        await abrirEmails(page, { post: status, postCorpo: { erro } });
        await abrirFormulario(page);
        await page.locator('#fCaixaLocal').fill('financeiro');
        await page.locator('#caixaConfirmar').click();
        await expect(page.locator('#caixaErro')).toHaveAttribute('role', 'alert');
        await expect(page.locator('#caixaErro')).toContainText(texto);
        await expect(page.locator('#formCriarCaixa')).toBeVisible();
        descartar(erros);
      });
    }

    test('CA5 Cancelar fecha o formulário e limpa campo, prévia e erro', async ({ page, erros }) => {
      await abrirEmails(page);
      await abrirFormulario(page);
      await page.locator('#fCaixaLocal').fill('financeiro');
      await page.locator('#caixaCancelar').click();
      await expect(page.locator('#formCriarCaixa')).toBeHidden();
      await page.locator('#btnCriarCaixa').click();
      await expect(page.locator('#fCaixaLocal')).toHaveValue('');
      await expect(page.locator('#caixaSenhaAtual')).toHaveValue('');
      await expect(page.locator('#caixaPrevia')).toBeHidden();
      descartar(erros);
    });
  });

  test.describe('CA10 — mobile', () => {
    for (const largura of [320, 375]) {
      test(`CA10 a ${largura}px o formulário e a prévia cabem sem rolagem horizontal e os tamanhos ficam empilhados`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 800 });
        await abrirEmails(page);
        await abrirFormulario(page);
        await expect(page.locator('#caixaPrevia')).toContainText('A partir da próxima fatura');
        expect(await semRolagem(page), 'scrollWidth <= innerWidth').toBe(true);
        const caixas = await page.locator('.caixa-opcao').evaluateAll(els => els.map(e => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y) }; }));
        expect(caixas).toHaveLength(3);
        expect(new Set(caixas.map(c => c.x)).size, 'mesma coluna').toBe(1);
        expect(caixas[1].y).toBeGreaterThan(caixas[0].y);
        expect(caixas[2].y).toBeGreaterThan(caixas[1].y);
        const form = await page.locator('#formCriarCaixa').boundingBox();
        expect(form && form.x >= 0 && form.x + form.width <= largura + 1).toBe(true);
        descartar(erros);
      });
    }
  });
});
