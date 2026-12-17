// @ts-check
import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures.js';
import {
  BASE_API, CONTRA_SITE_PUBLICADO, DADOS_PADRAO, DADOS_PJ,
  mockarPainel, chamadas, descartarPainel, abrirMenuSeMobile,
} from './painel-mock.js';

// CIT-87: seção "Dados cadastrais" do painel (nome e telefone editáveis; e-mail e documento só leitura). Modo API
// (localhost:4200) com GET e POST /api/painel/dados mockados por tests/painel-mock.js; a conferência no Asaas, o
// compare-and-set, a trava e a auditoria são provados em api/test/painel-dados.test.js. Só dados fictícios.
// Ver .omc/plans/CIT-87.md.

const RAIZ = new URL('../', import.meta.url);
const ler = (/** @type {string} */ nome) => readFileSync(new URL(nome, RAIZ), 'utf8');

const MSG_SALVO = 'Dados atualizados.';
const MSG_FALHA_SALVAR = 'Não foi possível salvar agora. Tente de novo.';
const MSG_FALHA_CARGA = 'Não foi possível carregar seus dados agora.';
const MSG_ALTERACAO = 'Já há uma alteração em andamento. Tente de novo em instantes.';

/** Abre o painel com a sessão mockada. @param {import('@playwright/test').Page} page @param {any} [inicial] */
async function abrir(page, inicial = {}) {
  const estado = await mockarPainel(page, { sessao: 200, ...inicial });
  await page.goto('painel.html');
  await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
  return estado;
}

/** @param {import('@playwright/test').Page} page */
async function irParaDados(page) {
  await abrirMenuSeMobile(page);
  await page.locator('.nav-item[data-section="dados"]').click();
}

/** Abre o painel e a seção, com o formulário já pintado. @param {import('@playwright/test').Page} page @param {any} [inicial] */
async function abrirDados(page, inicial = {}) {
  const estado = await abrir(page, inicial);
  await irParaDados(page);
  await expect(page.locator('#sec-dados')).toHaveClass(/active/);
  await expect(page.locator('#dadosNome')).toBeVisible();
  return estado;
}

/** @param {import('@playwright/test').Page} page @param {string} nome @param {string} telefone */
async function preencher(page, nome, telefone) {
  await page.locator('#dadosNome').fill(nome);
  await page.locator('#dadosTelefone').fill(telefone);
}

/** @param {import('@playwright/test').Page} page @param {boolean} persisted */
const pagehide = (page, persisted = true) => page.evaluate(p => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: p })), persisted);
/** @param {import('@playwright/test').Page} page */
const pageshow = page => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));

/** @param {import('@playwright/test').Page} page */
const semRolagem = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test.describe('CIT-87 painel: Dados cadastrais', { tag: '@CIT-87' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test.describe('CA1 — nome e telefone atualizados', () => {
    test('CA1 abrir a seção mostra o título, o nome e o telefone mascarado, com uma só consulta', async ({ page, erros }) => {
      const estado = await abrirDados(page);
      await expect(page.locator('#topbarTitle')).toHaveText('Dados cadastrais');
      await expect(page.locator('#dadosNome')).toHaveValue('Maria da Silva');
      await expect(page.locator('#dadosTelefone')).toHaveValue('(11) 3333-4444');
      expect(chamadas(estado, 'dados')).toBe(1);
      descartarPainel(erros);
    });

    test('CA1 o painel não consulta /dados antes de a seção ser aberta', async ({ page, erros }) => {
      const estado = await abrir(page);
      await page.waitForTimeout(400);
      expect(chamadas(estado, 'dados')).toBe(0);
      descartarPainel(erros);
    });

    test('CA1 salvar envia um POST com nome normalizado e só os dígitos do telefone', async ({ page, erros }) => {
      const estado = await abrirDados(page);
      await preencher(page, '  Maria   Souza  Lima ', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect.poll(() => chamadas(estado, 'dados:post')).toBe(1);
      expect(estado.reqs.find(r => r.rota === 'dados:post')?.corpo).toEqual({ nome: 'Maria Souza Lima', telefone: '11987654321' });
      descartarPainel(erros);
    });

    test('CA1 salvar com sucesso mostra o toast "Dados atualizados." e repinta os campos com a resposta', async ({ page, erros }) => {
      await abrirDados(page);
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_SALVO })).toBeVisible();
      await expect(page.locator('#dadosNome')).toHaveValue('Maria Souza Lima');
      await expect(page.locator('#dadosTelefone')).toHaveValue('(11) 98765-4321');
      descartarPainel(erros);
    });

    test('CA1 "Salvar" fica desabilitado durante o envio e volta depois', async ({ page, erros }) => {
      await abrirDados(page, { atrasoSalvar: 700 });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#dadosSalvar')).toBeDisabled();
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_SALVO })).toBeVisible();
      await expect(page.locator('#dadosSalvar')).toBeEnabled();
      descartarPainel(erros);
    });

    test('CA1 clicar de novo durante o envio não envia um segundo POST', async ({ page, erros }) => {
      const estado = await abrirDados(page, { atrasoSalvar: 700 });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await page.locator('#dadosNome').press('Enter');
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_SALVO })).toBeVisible();
      expect(chamadas(estado, 'dados:post')).toBe(1);
      descartarPainel(erros);
    });

    test('CA1 telefone fixo de 10 dígitos é enviado com 10 dígitos', async ({ page, erros }) => {
      const estado = await abrirDados(page);
      await preencher(page, 'Maria da Silva', '1144445555');
      await page.locator('#dadosSalvar').click();
      await expect.poll(() => chamadas(estado, 'dados:post')).toBe(1);
      expect(estado.reqs.find(r => r.rota === 'dados:post')?.corpo).toEqual({ nome: 'Maria da Silva', telefone: '1144445555' });
      descartarPainel(erros);
    });

    test('CA1 a máscara corta o telefone em 11 dígitos', async ({ page, erros }) => {
      await abrirDados(page);
      await page.locator('#dadosTelefone').fill('119876543219999');
      await expect(page.locator('#dadosTelefone')).toHaveValue('(11) 98765-4321');
      descartarPainel(erros);
    });

    test('CA1 nome antigo de 1 palavra com só o telefone trocado envia normalmente', async ({ page, erros }) => {
      const estado = await abrirDados(page, { corpoDados: { ...DADOS_PADRAO, nome: 'Maria' } });
      await expect(page.locator('#dadosNome')).toHaveValue('Maria');
      await page.locator('#dadosTelefone').fill('11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_SALVO })).toBeVisible();
      await expect(page.locator('#err-dados-nome')).toBeHidden();
      expect(estado.reqs.find(r => r.rota === 'dados:post')?.corpo).toEqual({ nome: 'Maria', telefone: '11987654321' });
      descartarPainel(erros);
    });

    test('CA1 nome gravado fora de NFC (1 palavra) com só o telefone trocado envia sem erro de nome', async ({ page, erros }) => {
      const estado = await abrirDados(page, { corpoDados: { ...DADOS_PADRAO, nome: 'Jose\u0301' } });
      await page.locator('#dadosTelefone').fill('11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_SALVO })).toBeVisible();
      await expect(page.locator('#err-dados-nome')).toBeHidden();
      expect(chamadas(estado, 'dados:post')).toBe(1);
      descartarPainel(erros);
    });
  });

  test.describe('CIT-92 CA3 — nome hostil vindo da API', () => {
    test('CA3 nome com HTML é texto literal no campo e não cria elemento', { tag: '@CIT-92' }, async ({ page, erros }) => {
      const hostil = '<img src="x" onerror="alert(1)">';
      await abrirDados(page, { corpoDados: { ...DADOS_PADRAO, nome: hostil } });
      await expect(page.locator('#dadosNome')).toHaveValue(hostil);
      await expect(page.locator('img[src="x"]')).toHaveCount(0);
      descartarPainel(erros);
    });
  });

  test.describe('CA2 — nome novo com uma só palavra de letras ou com invisível', () => {
    for (const [rotulo, nome] of [['"Maria -"', 'Maria -'], ['preenchimento do hangul', 'Maria \u3164'], ['CGJ', 'Maria Si\u034Flva']]) {
      test(`CA2 nome novo ${rotulo} mostra "Informe nome e sobrenome." e não envia`, async ({ page, erros }) => {
        const estado = await abrirDados(page);
        await page.locator('#dadosNome').fill(nome);
        await page.locator('#dadosSalvar').click();
        await expect(page.locator('#err-dados-nome')).toHaveText('Informe nome e sobrenome.');
        await page.waitForTimeout(300);
        expect(chamadas(estado, 'dados:post')).toBe(0);
        descartarPainel(erros);
      });
    }
  });

  test.describe('CA2 — telefone e nome inválidos', () => {
    for (const [rotulo, digitado] of [['4 dígitos', '1234'], ['9 dígitos', '111234567']]) {
      test(`CA2 telefone com ${rotulo} mostra "Telefone inválido." e não envia`, async ({ page, erros }) => {
        const estado = await abrirDados(page);
        await page.locator('#dadosTelefone').fill(digitado);
        await page.locator('#dadosSalvar').click();
        await expect(page.locator('#err-dados-telefone')).toBeVisible();
        await expect(page.locator('#err-dados-telefone')).toHaveText('Telefone inválido.');
        await page.waitForTimeout(300);
        expect(chamadas(estado, 'dados:post')).toBe(0);
        descartarPainel(erros);
      });
    }

    test('CA2 telefone "(11) 1234-567" digitado com a máscara mostra o erro e não envia', async ({ page, erros }) => {
      const estado = await abrirDados(page);
      await page.locator('#dadosTelefone').fill('(11) 1234-567');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#err-dados-telefone')).toHaveText('Telefone inválido.');
      expect(chamadas(estado, 'dados:post')).toBe(0);
      descartarPainel(erros);
    });

    test('CA2 nome novo de 1 palavra mostra "Informe nome e sobrenome." e não envia', async ({ page, erros }) => {
      const estado = await abrirDados(page);
      await page.locator('#dadosNome').fill('Maria');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#err-dados-nome')).toHaveText('Informe nome e sobrenome.');
      expect(chamadas(estado, 'dados:post')).toBe(0);
      descartarPainel(erros);
    });

    test('CA2 corrigir o telefone depois do erro envia e esconde a mensagem', async ({ page, erros }) => {
      const estado = await abrirDados(page);
      await page.locator('#dadosTelefone').fill('1234');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#err-dados-telefone')).toBeVisible();
      await page.locator('#dadosTelefone').fill('11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_SALVO })).toBeVisible();
      await expect(page.locator('#err-dados-telefone')).toBeHidden();
      expect(chamadas(estado, 'dados:post')).toBe(1);
      descartarPainel(erros);
    });

    test('CA2 400 do servidor com campos ["telefone"] mostra o erro do telefone e mantém o que foi digitado', async ({ page, erros }) => {
      await abrirDados(page, { salvarDados: 400, corpoSalvar: { erro: 'dados_invalidos', campos: ['telefone'] } });
      await page.locator('#dadosTelefone').fill('11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#err-dados-telefone')).toBeVisible();
      await expect(page.locator('#err-dados-nome')).toBeHidden();
      await expect(page.locator('#dadosTelefone')).toHaveValue('(11) 98765-4321');
      descartarPainel(erros);
    });

    test('CA2 400 do servidor com campos ["nome"] mostra o erro do nome', async ({ page, erros }) => {
      await abrirDados(page, { salvarDados: 400, corpoSalvar: { erro: 'dados_invalidos', campos: ['nome'] } });
      await page.locator('#dadosNome').fill('Maria Souza');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#err-dados-nome')).toBeVisible();
      await expect(page.locator('#err-dados-telefone')).toBeHidden();
      descartarPainel(erros);
    });
  });

  test.describe('CA3 — e-mail e documento só leitura', () => {
    test('CA3 PF mostra o e-mail, o rótulo CPF e o documento mascarado', async ({ page, erros }) => {
      await abrirDados(page);
      await expect(page.locator('#dadosEmail')).toHaveText('titular@exemplo.com.br');
      await expect(page.locator('#dadosDocumentoRotulo')).toHaveText('CPF');
      await expect(page.locator('#dadosDocumento')).toHaveText('***.456.789-**');
      descartarPainel(erros);
    });

    test('CA3 PJ mostra o rótulo CNPJ e o CNPJ formatado', async ({ page, erros }) => {
      await abrirDados(page, { corpoDados: DADOS_PJ });
      await expect(page.locator('#dadosDocumentoRotulo')).toHaveText('CNPJ');
      await expect(page.locator('#dadosDocumento')).toHaveText('11.222.333/0001-81');
      descartarPainel(erros);
    });

    test('CA3 a seção tem só dois campos editáveis (nome e telefone)', async ({ page, erros }) => {
      await abrirDados(page);
      await expect(page.locator('#sec-dados input')).toHaveCount(2);
      await expect(page.locator('#dadosEmail')).not.toHaveAttribute('contenteditable', /.*/);
      await expect(page.locator('#sec-dados input#dadosNome, #sec-dados input#dadosTelefone')).toHaveCount(2);
      descartarPainel(erros);
    });

    test('CA3 o POST leva só nome e telefone (nunca e-mail nem documento)', async ({ page, erros }) => {
      const estado = await abrirDados(page);
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect.poll(() => chamadas(estado, 'dados:post')).toBe(1);
      expect(Object.keys(estado.reqs.find(r => r.rota === 'dados:post')?.corpo).sort()).toEqual(['nome', 'telefone']);
      descartarPainel(erros);
    });
  });

  test.describe('CA5 — mobile', () => {
    for (const largura of [320, 375]) {
      test(`CA5 a ${largura} px: sem rolagem horizontal, campos de largura total e botão de ao menos 44 px`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 800 });
        await abrirDados(page);
        expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
        const form = await page.locator('#formDados').boundingBox();
        const nome = await page.locator('#dadosNome').boundingBox();
        const telefone = await page.locator('#dadosTelefone').boundingBox();
        const botao = await page.locator('#dadosSalvar').boundingBox();
        expect(Math.abs((nome?.width ?? 0) - (form?.width ?? -1)), 'largura do nome vs formulário').toBeLessThanOrEqual(1);
        expect(Math.abs((telefone?.width ?? 0) - (form?.width ?? -1)), 'largura do telefone vs formulário').toBeLessThanOrEqual(1);
        expect((telefone?.y ?? 0) > (nome?.y ?? 0) + (nome?.height ?? 0) - 1, 'campos empilhados').toBe(true);
        expect(botao?.height ?? 0).toBeGreaterThanOrEqual(44);
        descartarPainel(erros);
      });
    }

    test('CA5 a 320 px com erros visíveis e documento de CNPJ continua sem rolagem horizontal', async ({ page, erros }) => {
      await page.setViewportSize({ width: 320, height: 800 });
      await abrirDados(page, { corpoDados: DADOS_PJ });
      await page.locator('#dadosNome').fill('Maria');
      await page.locator('#dadosTelefone').fill('1234');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#err-dados-telefone')).toBeVisible();
      expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
      descartarPainel(erros);
    });

    test('CA5 a 1280 px a seção cabe na tela sem rolagem horizontal', async ({ page, erros }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await abrirDados(page);
      expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
      descartarPainel(erros);
    });
  });

  test.describe('CA6 — respostas do servidor', () => {
    test('CA6 409 cadastro_em_conferencia mostra o aviso e mantém o formulário', async ({ page, erros }) => {
      await abrirDados(page, { salvarDados: 409, corpoSalvar: { erro: 'cadastro_em_conferencia' } });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#dadosAviso')).toBeVisible();
      await expect(page.locator('#dadosAvisoTexto')).toHaveText('Seu cadastro está em conferência.');
      await expect(page.locator('#dadosAviso')).toContainText('Seu cadastro está em conferência. Fale com o suporte.');
      await expect(page.locator('#dadosAviso a')).toHaveAttribute('href', 'mailto:comercial@citmail.com.br');
      await expect(page.locator('#dadosNome')).toHaveValue('Maria Souza Lima');
      await expect(page.locator('#dadosSalvar')).toBeEnabled();
      descartarPainel(erros);
    });

    test('CA6 409 cadastro_anonimizado mostra o aviso de cadastro que não pode mais ser alterado', async ({ page, erros }) => {
      await abrirDados(page, { salvarDados: 409, corpoSalvar: { erro: 'cadastro_anonimizado' } });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#dadosAvisoTexto')).toHaveText('Seu cadastro não pode mais ser alterado.');
      await expect(page.locator('#dadosAviso')).toContainText('Seu cadastro não pode mais ser alterado. Fale com o suporte.');
      descartarPainel(erros);
    });

    test('CA6 409 cadastro_em_alteracao mostra o toast de alteração em andamento, sem o aviso', async ({ page, erros }) => {
      await abrirDados(page, { salvarDados: 409, corpoSalvar: { erro: 'cadastro_em_alteracao' } });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_ALTERACAO })).toBeVisible();
      await expect(page.locator('#dadosAviso')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA6 o aviso some no envio seguinte bem-sucedido', async ({ page, erros }) => {
      const estado = await abrirDados(page, { salvarDados: 409, corpoSalvar: { erro: 'cadastro_em_conferencia' } });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#dadosAviso')).toBeVisible();
      estado.salvarDados = 200;
      estado.corpoSalvar = undefined;
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_SALVO })).toBeVisible();
      await expect(page.locator('#dadosAviso')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA6 503 no POST mostra o toast de falha e mantém o formulário preenchido', async ({ page, erros }) => {
      await abrirDados(page, { salvarDados: 503 });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_FALHA_SALVAR })).toBeVisible();
      await expect(page.locator('#dadosNome')).toHaveValue('Maria Souza Lima');
      await expect(page.locator('#dadosSalvar')).toBeEnabled();
      descartarPainel(erros);
    });

    test('CA6 falha de rede no POST mostra o toast de falha', async ({ page, erros }) => {
      await abrirDados(page, { salvarDados: 'abort' });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_FALHA_SALVAR })).toBeVisible();
      descartarPainel(erros);
    });

    test('CA6 429 no POST mostra a mensagem de limite com os minutos', async ({ page, erros }) => {
      await abrirDados(page, { salvarDados: 429, esperaSegundos: 840 });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page.locator('#toastWrap .toast', { hasText: 'Muitas tentativas. Tente de novo em 14 minutos.' })).toBeVisible();
      descartarPainel(erros);
    });

    test('CA6 401 no POST leva ao login', async ({ page, erros }) => {
      await abrirDados(page, { salvarDados: 401 });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect(page).toHaveURL(/\/login\.html$/);
      descartarPainel(erros);
    });

    test('CA6 401 no GET leva ao login', async ({ page, erros }) => {
      await abrir(page, { dados: 401 });
      await irParaDados(page);
      await expect(page).toHaveURL(/\/login\.html$/);
      descartarPainel(erros);
    });

    test('CA6 503 no GET mostra a indisponibilidade com "Tentar novamente", sem formulário', async ({ page, erros }) => {
      await abrir(page, { dados: 503 });
      await irParaDados(page);
      await expect(page.locator('#dadosIndisponivel')).toBeVisible();
      await expect(page.locator('#dadosErroMsg')).toHaveText(MSG_FALHA_CARGA);
      await expect(page.locator('#dadosConteudo')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA6 429 no GET mostra a mensagem de limite na indisponibilidade', async ({ page, erros }) => {
      await abrir(page, { dados: 429, esperaSegundos: 120 });
      await irParaDados(page);
      await expect(page.locator('#dadosErroMsg')).toHaveText('Muitas tentativas. Tente de novo em 2 minutos.');
      descartarPainel(erros);
    });

    test('CA6 "Tentar novamente" refaz a consulta e pinta o formulário', async ({ page, erros }) => {
      const estado = await abrir(page, { dados: 503 });
      await irParaDados(page);
      await expect(page.locator('#dadosIndisponivel')).toBeVisible();
      estado.dados = 200;
      await page.locator('#dadosTentar').click();
      await expect(page.locator('#dadosNome')).toHaveValue('Maria da Silva');
      await expect(page.locator('#dadosIndisponivel')).toBeHidden();
      expect(chamadas(estado, 'dados')).toBe(2);
      descartarPainel(erros);
    });

    test('CA6 reabrir a seção na mesma exibição não consulta de novo', async ({ page, erros }) => {
      const estado = await abrirDados(page);
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="dashboard"]').click();
      await irParaDados(page);
      await expect(page.locator('#dadosNome')).toBeVisible();
      expect(chamadas(estado, 'dados')).toBe(1);
      descartarPainel(erros);
    });
  });

  test.describe('CA6 — geração e bfcache', () => {
    test('CA6 pagehide durante a carga: a resposta antiga é descartada e a nova consulta pinta o formulário atual', async ({ page, erros }) => {
      const antigo = { ...DADOS_PADRAO, nome: 'Resposta Antiga' };
      const estado = await abrir(page, { corpoDados: antigo, atrasoDados: 1200 });
      await irParaDados(page);
      await expect.poll(() => chamadas(estado, 'dados')).toBe(1);
      estado.corpoDados = { ...DADOS_PADRAO, nome: 'Resposta Nova' };
      estado.atrasoDados = 0;
      await pagehide(page);
      await pageshow(page);
      await expect(page.locator('#dadosNome')).toHaveValue('Resposta Nova');
      await page.waitForTimeout(1500);
      await expect(page.locator('#dadosNome')).toHaveValue('Resposta Nova');
      descartarPainel(erros);
    });

    test('CA6 envio cuja resposta chega depois do pagehide não altera a tela nem mostra o toast', async ({ page, erros }) => {
      const estado = await abrirDados(page, { atrasoSalvar: 1000, corpoSalvar: { ...DADOS_PADRAO, nome: 'Nome Tardio Silva' } });
      await preencher(page, 'Maria Souza Lima', '11987654321');
      await page.locator('#dadosSalvar').click();
      await expect.poll(() => chamadas(estado, 'dados:post')).toBe(1);
      await pagehide(page);
      await page.waitForTimeout(1500);
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_SALVO })).toHaveCount(0);
      await expect(page.locator('#dadosNome')).toHaveValue('Maria Souza Lima');
      await expect(page.locator('#dadosSalvar')).toBeEnabled();
      descartarPainel(erros);
    });

    test('CA6 formulário sujo no pagehide e pageshow persistido mantém os campos e não consulta de novo', async ({ page, erros }) => {
      const estado = await abrirDados(page);
      await page.locator('#dadosNome').fill('Maria Editada Silva');
      await page.locator('#dadosTelefone').fill('11987654321');
      await pagehide(page);
      await pageshow(page);
      await expect.poll(() => chamadas(estado, 'sessao')).toBeGreaterThanOrEqual(2);
      await page.waitForTimeout(500);
      await expect(page.locator('#dadosNome')).toHaveValue('Maria Editada Silva');
      await expect(page.locator('#dadosTelefone')).toHaveValue('(11) 98765-4321');
      expect(chamadas(estado, 'dados')).toBe(1);
      descartarPainel(erros);
    });

    test('CA6 formulário limpo no pagehide é apagado e recarregado no pageshow persistido', async ({ page, erros }) => {
      const estado = await abrirDados(page);
      await pagehide(page);
      await expect(page.locator('#dadosNome')).toHaveValue('');
      await expect(page.locator('#dadosEmail')).toHaveText('');
      estado.corpoDados = { ...DADOS_PADRAO, nome: 'Nome Recarregado' };
      await pageshow(page);
      await expect(page.locator('#dadosNome')).toHaveValue('Nome Recarregado');
      expect(chamadas(estado, 'dados')).toBe(2);
      descartarPainel(erros);
    });

    test('CA6 pageshow persistido com o Dashboard ativo não consulta /dados', async ({ page, erros }) => {
      const estado = await abrir(page);
      await pagehide(page);
      await pageshow(page);
      await expect.poll(() => chamadas(estado, 'sessao')).toBeGreaterThanOrEqual(2);
      await page.waitForTimeout(400);
      expect(chamadas(estado, 'dados')).toBe(0);
      descartarPainel(erros);
    });
  });

  test.describe('CA7 — regressão', () => {
    test('CA7 painel.html referencia painel.js?v=23 e painel.css?v=15', () => {
      const html = ler('painel.html');
      expect(html).toContain('assets/painel.js?v=23"');
      expect(html).toContain('assets/painel.css?v=15"');
    });

    test('CA7 o menu tem o item "dados" com ícone user e a seção #sec-dados', async ({ page, erros }) => {
      await abrir(page);
      await expect(page.locator('.nav-item[data-section="dados"]')).toHaveCount(1);
      await expect(page.locator('.nav-item[data-section="dados"] use')).toHaveAttribute('href', 'assets/icons.svg#user');
      await expect(page.locator('#sec-dados')).toHaveCount(1);
      descartarPainel(erros);
    });
  });
});
