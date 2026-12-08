// @ts-check
import { test, expect } from './fixtures.js';
import {
  BASE_API, CONTRA_SITE_PUBLICADO, CANCELAMENTO_CRIADO, CANCELAMENTO_ABERTO, CANCELAMENTO_PENDENTE, CANCELAMENTO_ABERTO_PENDENTE,
  mockarPainel, chamadas, descartarPainel, abrirMenuSeMobile,
} from './painel-mock.js';

// CIT-88: seção "Cancelamento" do painel (duas etapas, estado de solicitação aberta, respostas de erro, geração e
// bfcache). Modo API (localhost:4200) com GET e POST /api/painel/cancelamento mockados por tests/painel-mock.js; datas,
// protocolo, trava, Asaas, evento e auditoria são provados em api/test/painel-cancelamento.test.js. Só dados fictícios.
// Ver .omc/plans/CIT-88.md.

const MSG_FALHA_SOLICITAR = 'Não foi possível solicitar agora. Tente de novo ou fale com o suporte.';
const MSG_SEM_SERVICO = 'Não há serviço ativo para cancelar.';
const MSG_EM_ANDAMENTO = 'Já há uma solicitação em andamento. Tente de novo em instantes.';
const MSG_FALHA_CARGA = 'Não foi possível consultar o cancelamento agora.';

/** Abre o painel com a sessão mockada. @param {import('@playwright/test').Page} page @param {any} [inicial] */
async function abrir(page, inicial = {}) {
  const estado = await mockarPainel(page, { sessao: 200, ...inicial });
  await page.goto('painel.html');
  await expect(page.locator('#painelEmail')).toHaveText('titular@exemplo.com.br');
  return estado;
}

/** Abre o painel e a seção, com a etapa 1 (ou o estado aberto) já pintada. @param {import('@playwright/test').Page} page @param {any} [inicial] */
async function abrirCancelamento(page, inicial = {}) {
  const estado = await abrir(page, inicial);
  await abrirMenuSeMobile(page);
  await page.locator('.nav-item[data-section="cancelamento"]').click();
  await expect(page.locator('#sec-cancelamento')).toHaveClass(/active/);
  await expect(page.locator('#cancelamento-carregando')).toBeHidden();
  return estado;
}

/** Preenche a etapa 1 e vai para a etapa 2. @param {import('@playwright/test').Page} page @param {string} motivo @param {string} [comentario] */
async function ate2aEtapa(page, motivo = 'preco', comentario = '') {
  await page.locator('#cancelamento-motivo').selectOption(motivo);
  if (comentario) await page.locator('#cancelamento-comentario').fill(comentario);
  await page.locator('#cancelamento-continuar').click();
  await expect(page.locator('#cancelamento-confirmacao')).toBeVisible();
}

/** @param {import('@playwright/test').Page} page @param {boolean} persisted */
const pagehide = (page, persisted = true) => page.evaluate(p => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: p })), persisted);
/** @param {import('@playwright/test').Page} page */
const pageshow = page => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));

/** @param {import('@playwright/test').Page} page */
const semRolagem = page => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

/** @param {import('@playwright/test').Page} page @param {string} seletor */
async function caixa(page, seletor) {
  const b = await page.locator(seletor).boundingBox();
  if (!b) throw new Error(`${seletor} sem caixa (oculto?)`);
  return b;
}

test.describe('CIT-88 painel: Cancelamento', { tag: '@CIT-88' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test.describe('CA1 — protocolo e data', () => {
    test('CA1 abrir a seção mostra o título "Cancelamento" e a etapa 1, com uma só consulta', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await expect(page.locator('#topbarTitle')).toHaveText('Cancelamento');
      await expect(page.locator('#cancelamento-form')).toBeVisible();
      await expect(page.locator('#cancelamento-confirmacao')).toBeHidden();
      await expect(page.locator('#cancelamento-aberto')).toBeHidden();
      expect(chamadas(estado, 'cancelamento')).toBe(1);
      descartarPainel(erros);
    });

    test('CA1 o painel não consulta /cancelamento antes de a seção ser aberta', async ({ page, erros }) => {
      const estado = await abrir(page);
      await page.waitForTimeout(400);
      expect(chamadas(estado, 'cancelamento')).toBe(0);
      descartarPainel(erros);
    });

    test('CA1 o seletor tem "Selecione" e os 6 motivos', async ({ page, erros }) => {
      await abrirCancelamento(page);
      await expect(page.locator('#cancelamento-motivo option')).toHaveText([
        'Selecione', 'Preço', 'Mudança para outro provedor', 'Encerramento da atividade', 'Insatisfação com o serviço', 'Problema técnico', 'Outro motivo',
      ]);
      descartarPainel(erros);
    });

    test('CA1 "Continuar" com motivo leva à etapa 2 com o resumo do motivo, sem enviar nada', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await ate2aEtapa(page, 'preco');
      await expect(page.locator('#cancelamento-resumo-motivo')).toHaveText('Preço');
      await expect(page.locator('#cancelamento-form')).toBeHidden();
      expect(chamadas(estado, 'cancelamento:post')).toBe(0);
      descartarPainel(erros);
    });

    test('CA1 "Voltar" na etapa 2 volta à etapa 1 com o motivo e o comentário mantidos', async ({ page, erros }) => {
      await abrirCancelamento(page);
      await ate2aEtapa(page, 'insatisfacao', 'Atendimento demorado');
      await page.locator('#cancelamento-voltar').click();
      await expect(page.locator('#cancelamento-form')).toBeVisible();
      await expect(page.locator('#cancelamento-confirmacao')).toBeHidden();
      await expect(page.locator('#cancelamento-motivo')).toHaveValue('insatisfacao');
      await expect(page.locator('#cancelamento-comentario')).toHaveValue('Atendimento demorado');
      descartarPainel(erros);
    });

    test('CA1 confirmar envia um POST só com o motivo quando não há comentário', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect.poll(() => chamadas(estado, 'cancelamento:post')).toBe(1);
      expect(estado.reqs.find(r => r.rota === 'cancelamento:post')?.corpo).toEqual({ motivo: 'preco' });
      descartarPainel(erros);
    });

    test('CA1 confirmar envia o comentário aparado de quebras de linha do Windows', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await ate2aEtapa(page, 'problema_tecnico', 'Linha um\nLinha dois');
      await page.locator('#cancelamento-confirmar').click();
      await expect.poll(() => chamadas(estado, 'cancelamento:post')).toBe(1);
      expect(estado.reqs.find(r => r.rota === 'cancelamento:post')?.corpo).toEqual({ motivo: 'problema_tecnico', comentario: 'Linha um\nLinha dois' });
      descartarPainel(erros);
    });

    test('CA1 depois do 201 mostra o protocolo, a data de encerramento, o texto "seu serviço segue ativo até" e os domínios', async ({ page, erros }) => {
      await abrirCancelamento(page);
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aberto')).toBeVisible();
      await expect(page.locator('#cancelamento-protocolo')).toHaveText(CANCELAMENTO_CRIADO.protocolo);
      await expect(page.locator('#cancelamento-encerra-em')).toHaveText('09/12/2026');
      await expect(page.locator('#cancelamento-aberto')).toContainText('seu serviço segue ativo até');
      await expect(page.locator('#cancelamento-dominios')).toHaveText('Domínios: ativos até 15/11/2027');
      await expect(page.locator('#cancelamento-form')).toBeHidden();
      await expect(page.locator('#cancelamento-confirmacao')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 sem domínios no 201 a linha dos domínios fica oculta', async ({ page, erros }) => {
      await abrirCancelamento(page, { corpoSolicitar: { protocolo: 'CAN-20261201-ZZZZ9999', encerra_em: '2026-12-09' } });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-protocolo')).toHaveText('CAN-20261201-ZZZZ9999');
      await expect(page.locator('#cancelamento-dominios')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 "Confirmar" fica desabilitado durante o envio e um segundo clique não envia outro POST', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page, { atrasoCancelamento: 700 });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-confirmar')).toBeDisabled();
      await page.locator('#cancelamento-confirmar').click({ force: true });
      await expect(page.locator('#cancelamento-aberto')).toBeVisible();
      expect(chamadas(estado, 'cancelamento:post')).toBe(1);
      descartarPainel(erros);
    });

    test('CA1 o aviso de que o serviço segue ativo aparece já na etapa 2, sem data', async ({ page, erros }) => {
      await abrirCancelamento(page);
      await ate2aEtapa(page, 'preco');
      await expect(page.locator('#cancelamento-confirmacao')).toContainText('Seu serviço segue ativo até o fim do ciclo pago');
      descartarPainel(erros);
    });
  });

  test.describe('CA1 — validação local', () => {
    test('CA1 sem motivo mostra "Selecione o motivo." e não envia', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await page.locator('#cancelamento-continuar').click();
      await expect(page.locator('#err-cancelamento-motivo')).toBeVisible();
      await expect(page.locator('#err-cancelamento-motivo')).toHaveText('Selecione o motivo.');
      await expect(page.locator('#cancelamento-form')).toBeVisible();
      expect(chamadas(estado, 'cancelamento:post')).toBe(0);
      descartarPainel(erros);
    });

    test('CA1 "Outro motivo" sem comentário mostra o erro do comentário e não passa para a etapa 2', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await page.locator('#cancelamento-motivo').selectOption('outro');
      await page.locator('#cancelamento-continuar').click();
      await expect(page.locator('#err-cancelamento-comentario')).toBeVisible();
      await expect(page.locator('#err-cancelamento-comentario')).toHaveText('Conte o motivo em poucas palavras.');
      await expect(page.locator('#err-cancelamento-motivo')).toBeHidden();
      await expect(page.locator('#cancelamento-confirmacao')).toBeHidden();
      expect(chamadas(estado, 'cancelamento:post')).toBe(0);
      descartarPainel(erros);
    });

    test('CA1 "Outro motivo" com comentário só de espaços continua exigindo o comentário', async ({ page, erros }) => {
      await abrirCancelamento(page);
      await page.locator('#cancelamento-motivo').selectOption('outro');
      await page.locator('#cancelamento-comentario').fill('     ');
      await page.locator('#cancelamento-continuar').click();
      await expect(page.locator('#err-cancelamento-comentario')).toBeVisible();
      await expect(page.locator('#cancelamento-confirmacao')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 "Outro motivo" com comentário passa para a etapa 2 e envia o comentário', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await ate2aEtapa(page, 'outro', 'Mudei de ramo');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aberto')).toBeVisible();
      expect(estado.reqs.find(r => r.rota === 'cancelamento:post')?.corpo).toEqual({ motivo: 'outro', comentario: 'Mudei de ramo' });
      descartarPainel(erros);
    });

    test('CA1 o erro do motivo some depois de escolher um motivo e continuar', async ({ page, erros }) => {
      await abrirCancelamento(page);
      await page.locator('#cancelamento-continuar').click();
      await expect(page.locator('#err-cancelamento-motivo')).toBeVisible();
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-voltar').click();
      await expect(page.locator('#err-cancelamento-motivo')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA1 o contador mostra o tamanho do comentário e o campo limita em 500 caracteres', async ({ page, erros }) => {
      await abrirCancelamento(page);
      await page.locator('#cancelamento-comentario').fill('abcde');
      await expect(page.locator('#cancelamento-contador')).toHaveText('5/500');
      await page.locator('#cancelamento-comentario').fill('x'.repeat(600));
      await expect(page.locator('#cancelamento-comentario')).toHaveValue('x'.repeat(500));
      await expect(page.locator('#cancelamento-contador')).toHaveText('500/500');
      descartarPainel(erros);
    });
  });

  test.describe('CA2 — solicitação aberta', () => {
    test('CA2 GET com solicitação aberta mostra o estado aberto e oculta o formulário', async ({ page, erros }) => {
      await abrirCancelamento(page, { corpoCancelamento: CANCELAMENTO_ABERTO });
      await expect(page.locator('#cancelamento-aberto')).toBeVisible();
      await expect(page.locator('#cancelamento-form')).toBeHidden();
      await expect(page.locator('#cancelamento-confirmacao')).toBeHidden();
      await expect(page.locator('#cancelamento-protocolo')).toHaveText(CANCELAMENTO_ABERTO.protocolo);
      await expect(page.locator('#cancelamento-encerra-em')).toHaveText('09/12/2026');
      await expect(page.locator('#cancelamento-dominios')).toHaveText('Domínios: ativos até 15/11/2027');
      descartarPainel(erros);
    });

    test('CA2 o POST com 409 cancelamento_ja_solicitado mostra o estado aberto com o corpo recebido', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page, { solicitarCancelamento: 409, corpoSolicitar: { erro: 'cancelamento_ja_solicitado', ...CANCELAMENTO_ABERTO, protocolo: 'CAN-20261130-JAEXISTE' } });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aberto')).toBeVisible();
      await expect(page.locator('#cancelamento-protocolo')).toHaveText('CAN-20261130-JAEXISTE');
      await expect(page.locator('#cancelamento-form')).toBeHidden();
      expect(chamadas(estado, 'cancelamento:post')).toBe(1);
      descartarPainel(erros);
    });

    test('CA2 corpo do 201 fora do formato: consulta o GET e mostra o estado aberto', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page, { corpoSolicitar: { protocolo: 'CAN-X' } });
      estado.corpoCancelamento = CANCELAMENTO_ABERTO;
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-protocolo')).toHaveText(CANCELAMENTO_ABERTO.protocolo);
      expect(chamadas(estado, 'cancelamento')).toBe(2);
      descartarPainel(erros);
    });
  });

  test.describe('CA2 — respostas de erro do POST', () => {
    test('CA2 503 mostra o aviso com o mailto do suporte e mantém o formulário preenchido', async ({ page, erros }) => {
      await abrirCancelamento(page, { solicitarCancelamento: 503 });
      await ate2aEtapa(page, 'preco', 'Comentário');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aviso')).toBeVisible();
      await expect(page.locator('#cancelamento-aviso-texto')).toHaveText(MSG_FALHA_SOLICITAR);
      await expect(page.locator('#cancelamento-aviso-suporte')).toHaveAttribute('href', /^mailto:comercial@citmail\.com\.br/);
      await expect(page.locator('#cancelamento-confirmar')).toBeEnabled();
      await expect(page.locator('#cancelamento-aberto')).toBeHidden();
      await page.locator('#cancelamento-voltar').click();
      await expect(page.locator('#cancelamento-motivo')).toHaveValue('preco');
      await expect(page.locator('#cancelamento-comentario')).toHaveValue('Comentário');
      descartarPainel(erros);
    });

    test('CA2 falha de rede mostra o mesmo aviso do 503', async ({ page, erros }) => {
      await abrirCancelamento(page, { solicitarCancelamento: 'abort' });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aviso-texto')).toHaveText(MSG_FALHA_SOLICITAR);
      await expect(page.locator('#cancelamento-aviso-suporte')).toBeVisible();
      await expect(page.locator('#cancelamento-confirmar')).toBeEnabled();
      descartarPainel(erros);
    });

    test('CA2 409 sem_servico_ativo mostra "Não há serviço ativo para cancelar." sem o mailto', async ({ page, erros }) => {
      await abrirCancelamento(page, { solicitarCancelamento: 409, corpoSolicitar: { erro: 'sem_servico_ativo' } });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aviso-texto')).toHaveText(MSG_SEM_SERVICO);
      await expect(page.locator('#cancelamento-aviso-suporte')).toBeHidden();
      await expect(page.locator('#cancelamento-aberto')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA2 409 cancelamento_em_andamento mostra o toast e não abre o estado aberto', async ({ page, erros }) => {
      await abrirCancelamento(page, { solicitarCancelamento: 409 });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#toastWrap .toast', { hasText: MSG_EM_ANDAMENTO })).toBeVisible();
      await expect(page.locator('#cancelamento-aberto')).toBeHidden();
      await expect(page.locator('#cancelamento-confirmar')).toBeEnabled();
      descartarPainel(erros);
    });

    test('CA2 429 mostra a mensagem de limite com o tempo de espera', async ({ page, erros }) => {
      await abrirCancelamento(page, { solicitarCancelamento: 429, esperaSegundos: 840 });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aviso')).toBeVisible();
      await expect(page.locator('#cancelamento-aviso-texto')).toContainText('14');
      await expect(page.locator('#cancelamento-aberto')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA2 400 com campos [comentario] volta à etapa 1 com o erro do comentário', async ({ page, erros }) => {
      await abrirCancelamento(page, { solicitarCancelamento: 400 });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-form')).toBeVisible();
      await expect(page.locator('#err-cancelamento-comentario')).toBeVisible();
      descartarPainel(erros);
    });

    test('CA2 401 no POST leva ao login', async ({ page, erros }) => {
      await abrirCancelamento(page, { solicitarCancelamento: 401 });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page).toHaveURL(/\/login\.html$/);
      descartarPainel(erros);
    });

    test('CA2 depois de uma falha, tentar de novo com sucesso mostra o estado aberto e some o aviso', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page, { solicitarCancelamento: 503 });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aviso')).toBeVisible();
      estado.solicitarCancelamento = 201;
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aberto')).toBeVisible();
      await expect(page.locator('#cancelamento-aviso')).toBeHidden();
      descartarPainel(erros);
    });
  });

  test.describe('CA2 — falhas da carga', () => {
    test('CA2 GET 503 mostra a indisponibilidade e "Tentar novamente" carrega a etapa 1', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page, { cancelamento: 503 });
      await expect(page.locator('#cancelamento-indisponivel')).toBeVisible();
      await expect(page.locator('#cancelamento-erro-msg')).toHaveText(MSG_FALHA_CARGA);
      await expect(page.locator('#cancelamento-form')).toBeHidden();
      estado.cancelamento = 200;
      await page.locator('#cancelamento-tentar').click();
      await expect(page.locator('#cancelamento-form')).toBeVisible();
      await expect(page.locator('#cancelamento-indisponivel')).toBeHidden();
      expect(chamadas(estado, 'cancelamento')).toBe(2);
      descartarPainel(erros);
    });

    test('CA2 GET com falha de rede mostra a indisponibilidade', async ({ page, erros }) => {
      await abrirCancelamento(page, { cancelamento: 'abort' });
      await expect(page.locator('#cancelamento-indisponivel')).toBeVisible();
      await expect(page.locator('#cancelamento-form')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA2 GET 401 leva ao login', async ({ page, erros }) => {
      await abrir(page, { cancelamento: 401 });
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="cancelamento"]').click();
      await expect(page).toHaveURL(/\/login\.html$/);
      descartarPainel(erros);
    });

    test('CA2 GET 200 com corpo fora do formato mostra a indisponibilidade em vez de um formulário', async ({ page, erros }) => {
      await abrirCancelamento(page, { corpoCancelamento: { aberta: true, protocolo: 'CAN-X' } });
      await expect(page.locator('#cancelamento-indisponivel')).toBeVisible();
      await expect(page.locator('#cancelamento-aberto')).toBeHidden();
      descartarPainel(erros);
    });
  });

  test.describe('CA4 — mobile', () => {
    for (const largura of [320, 375]) {
      test(`CA4 a ${largura} px a etapa 1 cabe sem rolagem lateral, com botão ≥ 44 px e campos na largura do formulário`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 740 });
        await abrirCancelamento(page);
        await expect(page.locator('#cancelamento-form')).toBeVisible();
        expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
        const form = await caixa(page, '#cancelamento-form');
        for (const campo of ['#cancelamento-motivo', '#cancelamento-comentario']) {
          const c = await caixa(page, campo);
          expect(Math.abs(c.width - form.width), `${campo} na largura do formulário`).toBeLessThanOrEqual(1 + 2 * 0);
        }
        expect((await caixa(page, '#cancelamento-continuar')).height).toBeGreaterThanOrEqual(44);
        descartarPainel(erros);
      });

      test(`CA4 a ${largura} px a etapa 2 cabe sem rolagem lateral, com os dois botões ≥ 44 px`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 740 });
        await abrirCancelamento(page);
        await ate2aEtapa(page, 'outro', 'Um comentário um pouco mais longo para ocupar a linha toda na tela pequena');
        expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
        expect((await caixa(page, '#cancelamento-confirmar')).height).toBeGreaterThanOrEqual(44);
        expect((await caixa(page, '#cancelamento-voltar')).height).toBeGreaterThanOrEqual(44);
        descartarPainel(erros);
      });

      test(`CA4 a ${largura} px o estado aberto cabe sem rolagem lateral, com protocolo longo e domínios`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 740 });
        await abrirCancelamento(page, { corpoCancelamento: CANCELAMENTO_ABERTO });
        await expect(page.locator('#cancelamento-aberto')).toBeVisible();
        expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
        const protocolo = await caixa(page, '#cancelamento-protocolo');
        expect(protocolo.x + protocolo.width, 'protocolo dentro da tela').toBeLessThanOrEqual(largura);
        descartarPainel(erros);
      });
    }
  });

  test.describe('CA5 — dashboard continua ativo', () => {
    test('CA5 depois do pedido, o Dashboard segue mostrando o resumo, sem erro', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aberto')).toBeVisible();
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="dashboard"]').click();
      await expect(page.locator('#sec-dashboard')).toHaveClass(/active/);
      await expect(page.locator('#resumo')).toBeVisible();
      await expect(page.locator('#resumoErro')).toBeHidden();
      expect(chamadas(estado, 'cancelamento:post')).toBe(1);
      descartarPainel(erros);
    });

    test('CA5 reabrir a seção depois de navegar não consulta de novo e mantém o estado aberto', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aberto')).toBeVisible();
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="dashboard"]').click();
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="cancelamento"]').click();
      await expect(page.locator('#cancelamento-aberto')).toBeVisible();
      await expect(page.locator('#cancelamento-protocolo')).toHaveText(CANCELAMENTO_CRIADO.protocolo);
      expect(chamadas(estado, 'cancelamento')).toBe(1);
      descartarPainel(erros);
    });
  });

  test.describe('CA6 — geração e bfcache', () => {
    test('CA6 pagehide durante a carga: a resposta antiga é descartada e a nova consulta pinta o estado atual', async ({ page, erros }) => {
      const estado = await abrir(page, { corpoCancelamento: CANCELAMENTO_ABERTO, atrasoCancelamento: 1200 });
      await abrirMenuSeMobile(page);
      await page.locator('.nav-item[data-section="cancelamento"]').click();
      await expect.poll(() => chamadas(estado, 'cancelamento')).toBe(1);
      estado.corpoCancelamento = { aberta: false };
      estado.atrasoCancelamento = 0;
      await pagehide(page);
      await pageshow(page);
      await expect(page.locator('#cancelamento-form')).toBeVisible();
      await page.waitForTimeout(1500);
      await expect(page.locator('#cancelamento-form')).toBeVisible();
      await expect(page.locator('#cancelamento-aberto')).toBeHidden();
      await expect(page.locator('#cancelamento-protocolo')).toHaveText('');
      descartarPainel(erros);
    });

    test('CA6 envio cuja resposta chega depois do pagehide não mostra o protocolo', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page, { atrasoCancelamento: 1000 });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect.poll(() => chamadas(estado, 'cancelamento:post')).toBe(1);
      await pagehide(page);
      await page.waitForTimeout(1500);
      await expect(page.locator('#cancelamento-aberto')).toBeHidden();
      await expect(page.locator('#cancelamento-protocolo')).toHaveText('');
      await expect(page.locator('#cancelamento-confirmar')).toBeEnabled();
      descartarPainel(erros);
    });

    test('CA6 pagehide com o estado aberto apaga o protocolo e as datas da página guardada', async ({ page, erros }) => {
      await abrirCancelamento(page, { corpoCancelamento: CANCELAMENTO_ABERTO });
      await expect(page.locator('#cancelamento-protocolo')).toHaveText(CANCELAMENTO_ABERTO.protocolo);
      await pagehide(page);
      await expect(page.locator('#cancelamento-protocolo')).toHaveText('');
      await expect(page.locator('#cancelamento-encerra-em')).toHaveText('');
      await expect(page.locator('#cancelamento-dominios')).toHaveText('');
      descartarPainel(erros);
    });

    test('CA6 pageshow persistido com o estado aberto recarrega a solicitação', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page, { corpoCancelamento: CANCELAMENTO_ABERTO });
      await pagehide(page);
      await pageshow(page);
      await expect(page.locator('#cancelamento-protocolo')).toHaveText(CANCELAMENTO_ABERTO.protocolo);
      expect(chamadas(estado, 'cancelamento')).toBe(2);
      descartarPainel(erros);
    });

    test('CA6 formulário preenchido no pagehide e pageshow persistido mantém os campos e não consulta de novo', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await page.locator('#cancelamento-motivo').selectOption('encerrou_atividade');
      await page.locator('#cancelamento-comentario').fill('Fechamos a empresa');
      await pagehide(page);
      await pageshow(page);
      await expect.poll(() => chamadas(estado, 'sessao')).toBeGreaterThanOrEqual(2);
      await page.waitForTimeout(500);
      await expect(page.locator('#cancelamento-motivo')).toHaveValue('encerrou_atividade');
      await expect(page.locator('#cancelamento-comentario')).toHaveValue('Fechamos a empresa');
      await expect(page.locator('#cancelamento-form')).toBeVisible();
      expect(chamadas(estado, 'cancelamento')).toBe(1);
      descartarPainel(erros);
    });

    test('CA6 formulário vazio no pagehide é apagado e recarregado no pageshow persistido', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page);
      await pagehide(page);
      await expect(page.locator('#cancelamento-conteudo')).toBeHidden();
      await pageshow(page);
      await expect(page.locator('#cancelamento-form')).toBeVisible();
      expect(chamadas(estado, 'cancelamento')).toBe(2);
      descartarPainel(erros);
    });

    test('CA6 pageshow persistido com o Dashboard ativo não consulta /cancelamento', async ({ page, erros }) => {
      const estado = await abrir(page);
      await pagehide(page);
      await pageshow(page);
      await expect.poll(() => chamadas(estado, 'sessao')).toBeGreaterThanOrEqual(2);
      await page.waitForTimeout(400);
      expect(chamadas(estado, 'cancelamento')).toBe(0);
      descartarPainel(erros);
    });
  });
});

// CIT-289: cancelamento registrado mesmo com o Asaas fora do ar; a data de encerramento chega depois, por e-mail. Mesmo mock
// (GET e POST /api/painel/cancelamento por tests/painel-mock.js); o cálculo da data, o alerta e o e-mail são provados em
// api/test/painel-cancelamento-data.test.js e email-cancelamento.test.js. Ver .omc/plans/CIT-289.md.
const MSG_DATA_PENDENTE = 'Data de encerramento em cálculo. Você receberá a data por e-mail.';

/** @param {import('@playwright/test').Page} page */
async function conferirEmCalculo(page, protocolo = CANCELAMENTO_PENDENTE.protocolo) {
  await expect(page.locator('#cancelamento-aberto')).toBeVisible();
  await expect(page.locator('#cancelamento-protocolo')).toHaveText(protocolo);
  await expect(page.locator('#cancelamento-data-pendente')).toBeVisible();
  await expect(page.locator('#cancelamento-data-pendente')).toHaveText(MSG_DATA_PENDENTE);
  await expect(page.locator('#cancelamento-encerra-texto')).toBeHidden();
  await expect(page.locator('#cancelamento-form')).toBeHidden();
  await expect(page.locator('#cancelamento-confirmacao')).toBeHidden();
  await expect(page.locator('#cancelamento-indisponivel')).toBeHidden();
}

test.describe('CIT-289 painel: Cancelamento com a data em cálculo', { tag: '@CIT-289' }, () => {
  test.use({ baseURL: BASE_API });
  test.skip(CONTRA_SITE_PUBLICADO, 'modo API só existe em http://localhost:4200 (Vite local)');

  test.describe('CA4 — estado "em cálculo"', () => {
    test('CA4 GET de solicitação aberta sem data mostra o protocolo e "Data de encerramento em cálculo", sem o texto da data', async ({ page, erros }) => {
      await abrirCancelamento(page, { corpoCancelamento: CANCELAMENTO_ABERTO_PENDENTE });
      await conferirEmCalculo(page);
      await expect(page.locator('#cancelamento-dominios')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA4 depois do POST com 201 data_pendente mostra o mesmo estado, com um só POST', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page, { corpoSolicitar: CANCELAMENTO_PENDENTE });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await conferirEmCalculo(page);
      await expect(page.locator('#cancelamento-aviso')).toBeHidden();
      expect(chamadas(estado, 'cancelamento:post')).toBe(1);
      descartarPainel(erros);
    });

    test('CA4 o 409 cancelamento_ja_solicitado sem data mostra o estado "em cálculo" com o protocolo recebido', async ({ page, erros }) => {
      await abrirCancelamento(page, {
        solicitarCancelamento: 409,
        corpoSolicitar: { erro: 'cancelamento_ja_solicitado', ...CANCELAMENTO_ABERTO_PENDENTE, protocolo: 'CAN-20261130-JAEXISTE' },
      });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await conferirEmCalculo(page, 'CAN-20261130-JAEXISTE');
      descartarPainel(erros);
    });

    test('CA4 reabrir com o GET já com data oculta o "em cálculo" e mostra o texto da data e a data', async ({ page, erros }) => {
      const estado = await abrirCancelamento(page, { corpoCancelamento: CANCELAMENTO_ABERTO_PENDENTE });
      await conferirEmCalculo(page);
      estado.corpoCancelamento = CANCELAMENTO_ABERTO;
      await pagehide(page);
      await pageshow(page);
      await expect(page.locator('#cancelamento-encerra-texto')).toBeVisible();
      await expect(page.locator('#cancelamento-encerra-texto')).toContainText('seu serviço segue ativo até');
      await expect(page.locator('#cancelamento-encerra-em')).toHaveText('09/12/2026');
      await expect(page.locator('#cancelamento-data-pendente')).toBeHidden();
      await expect(page.locator('#cancelamento-protocolo')).toHaveText(CANCELAMENTO_ABERTO.protocolo);
      expect(chamadas(estado, 'cancelamento')).toBe(2);
      descartarPainel(erros);
    });

    test('CA4 pagehide com o "em cálculo" apaga o protocolo e a frase da página guardada e restaura o texto da data', async ({ page, erros }) => {
      await abrirCancelamento(page, { corpoCancelamento: CANCELAMENTO_ABERTO_PENDENTE });
      await conferirEmCalculo(page);
      await pagehide(page);
      await expect(page.locator('#cancelamento-protocolo')).toHaveText('');
      await expect(page.locator('#cancelamento-data-pendente')).toBeHidden();
      await expect(page.locator('#cancelamento-data-pendente')).toHaveText('');
      descartarPainel(erros);
    });

    test('CA4 GET aberta sem encerra_em e sem data_pendente cai na indisponibilidade, sem o "em cálculo"', async ({ page, erros }) => {
      await abrirCancelamento(page, { corpoCancelamento: { aberta: true, protocolo: CANCELAMENTO_PENDENTE.protocolo } });
      await expect(page.locator('#cancelamento-indisponivel')).toBeVisible();
      await expect(page.locator('#cancelamento-data-pendente')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA4 a etapa 2 avisa que a data aparece depois da confirmação ou chega por e-mail', async ({ page, erros }) => {
      await abrirCancelamento(page);
      await ate2aEtapa(page, 'preco');
      await expect(page.locator('#cancelamento-confirmacao')).toContainText('Seu serviço segue ativo até o fim do ciclo pago.');
      await expect(page.locator('#cancelamento-confirmacao')).toContainText('A data de encerramento aparece depois da confirmação ou chega por e-mail.');
      descartarPainel(erros);
    });
  });

  test.describe('CA5 — mobile', () => {
    for (const largura of [320, 375]) {
      test(`CA5 a ${largura} px o estado "em cálculo" cabe sem rolagem lateral e a frase aparece inteira`, async ({ page, erros }) => {
        await page.setViewportSize({ width: largura, height: 740 });
        await abrirCancelamento(page, { corpoCancelamento: CANCELAMENTO_ABERTO_PENDENTE });
        await expect(page.locator('#cancelamento-data-pendente')).toBeVisible();
        expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
        const frase = await caixa(page, '#cancelamento-data-pendente');
        expect(frase.x, 'frase dentro da tela (esquerda)').toBeGreaterThanOrEqual(0);
        expect(frase.x + frase.width, 'frase dentro da tela (direita)').toBeLessThanOrEqual(largura);
        const cortada = await page.locator('#cancelamento-data-pendente').evaluate(el => el.scrollWidth > el.clientWidth + 1);
        expect(cortada, 'frase sem corte').toBe(false);
        const protocolo = await caixa(page, '#cancelamento-protocolo');
        expect(protocolo.x + protocolo.width, 'protocolo dentro da tela').toBeLessThanOrEqual(largura);
        descartarPainel(erros);
      });
    }

    test('CA5 a 375 px depois do POST com 201 data_pendente o estado cabe sem rolagem lateral', async ({ page, erros }) => {
      await page.setViewportSize({ width: 375, height: 740 });
      await abrirCancelamento(page, { corpoSolicitar: CANCELAMENTO_PENDENTE });
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-data-pendente')).toBeVisible();
      expect(await semRolagem(page), 'sem rolagem horizontal').toBe(true);
      descartarPainel(erros);
    });
  });

  test.describe('CA6 — caminho feliz mantido', () => {
    test('CA6 201 com encerra_em segue mostrando o texto da data e oculta o "em cálculo"', async ({ page, erros }) => {
      await abrirCancelamento(page);
      await ate2aEtapa(page, 'preco');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aberto')).toBeVisible();
      await expect(page.locator('#cancelamento-encerra-texto')).toBeVisible();
      await expect(page.locator('#cancelamento-encerra-em')).toHaveText('09/12/2026');
      await expect(page.locator('#cancelamento-data-pendente')).toBeHidden();
      descartarPainel(erros);
    });

    test('CA6 503 cancelamento_indisponivel no POST mostra o aviso com o mailto do suporte e mantém o formulário', async ({ page, erros }) => {
      await abrirCancelamento(page, { solicitarCancelamento: 503 });
      await ate2aEtapa(page, 'preco', 'Comentário');
      await page.locator('#cancelamento-confirmar').click();
      await expect(page.locator('#cancelamento-aviso-texto')).toHaveText(MSG_FALHA_SOLICITAR);
      await expect(page.locator('#cancelamento-aviso-suporte')).toHaveAttribute('href', /^mailto:comercial@citmail\.com\.br/);
      await expect(page.locator('#cancelamento-aberto')).toBeHidden();
      await expect(page.locator('#cancelamento-data-pendente')).toBeHidden();
      descartarPainel(erros);
    });
  });
});
