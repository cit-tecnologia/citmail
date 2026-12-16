// CIT-102 CA2 e CA4, modelo `fatura_nova` (aviso de fatura nova): linha `email_envio` pedida como a varredura a
// grava (`solicitarEmail` com `modelosPadrao`) -> handler `email_enviar` com Asaas falso injetado (conta as
// chamadas, sem rede) e transporte SMTP real apontado ao stub. Banco temporário migrado, papel da aplicação.
// Só dados fictícios.
//
// SUPOSIÇÕES DE INTERFACE (escrito em paralelo ao código; o plano `.omc/plans/CIT-102.md` manda):
// - `modelosPadrao.fatura_nova` existe (registro em `src/email/modelos/index.js`).
// - `refs` do modelo: `{ contaId, assinaturaId, cobrancaAsaasId }`; chave `fatura_nova-<cobrancaAsaasId>`.
// - O GET da cobrança usa `asaas.buscarPagamento(id)` (mesmo contrato do `conta_suspensa`), com `status`,
//   `value` em reais, `dueDate` e `invoiceUrl`; 404 é `ErroAsaas('nao_encontrado', 404)`.
// - Só o status `PENDING` envia (`AWAITING_RISK_ANALYSIS` -> `COBRANCA_INDISPONIVEL`); `RECEIVED`/`CONFIRMED` -> `COBRANCA_PAGA`; `DELETED` e 404 ->
//   `COBRANCA_REMOVIDA`; `OVERDUE` -> `COBRANCA_VENCIDA`. Códigos gravados em `email_envio.erro_codigo`.
// - `fatura_retida` verdadeiro -> `FATURA_RETIDA`; `assinatura.estado = 'cancelada'` -> `ASSINATURA_CANCELADA`;
//   `conta_titular.estado = 'cancelada'` -> `CONTA_CANCELADA`.
// - Assunto `Sua fatura CITMail está disponível`; sem link aprovado o texto cita o painel (Financeiro).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ErroAsaas } from '../src/asaas/cliente.js';
import { criarLogger } from '../src/log.js';
import { criarHandlerEmail } from '../src/email/servico.js';
import { criarTransporte } from '../src/email/transporte.js';
import { modelosForaDeProducao, modelosPadrao } from '../src/email/modelos/index.js';
import { criarCapturaDeLog, decodificarQp } from './auxiliares.js';
import { REMETENTE, SENHA_SMTP, linhaDe, solicitar } from './email-fixtures.js';
import { criarStubSmtp } from './stub-smtp.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-102' };
const CONTA = '8f0e0c1a-0000-4000-8000-000000000102';
const COBRANCA = 'pay_cit102';
const EMAIL = 'titular102@exemplo.test';
const LINK = 'https://www.asaas.com/i/cit102';
const LINK_SANDBOX = 'https://sandbox.asaas.com/i/cit102';
const BASE_PROD = 'https://api.asaas.com/v3';
const BASE_SANDBOX = 'https://api-sandbox.asaas.com/v3';
const ASSUNTO = 'Sua fatura CITMail está disponível';
const PADRAO_VAZAMENTO = /@|https?:\/\/|59,90|59\.9/;

const PAGAMENTO_PENDENTE = {
  id: COBRANCA, subscription: 'sub_cit102', status: 'PENDING', value: 59.9, dueDate: '2027-01-10', invoiceUrl: LINK
};

let banco;
let captura;
let log;
const stubs = [];

before(async () => {
  banco = await criarBancoWebhook();
});

after(async () => {
  for (const stub of stubs) await stub.parar();
  await banco.fechar();
});

beforeEach(async () => {
  await banco.admin.query(
    'TRUNCATE email_envio, solicitacao_cancelamento, evento_processado, evento, conta_titular, assinatura, pedido_dominio, pedido, cliente CASCADE'
  );
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'debug', stream: captura.stream });
});

async function novoStub() {
  const stub = await criarStubSmtp();
  stubs.push(stub);
  return stub;
}

function transporteDe(stub) {
  return criarTransporte({
    emailTransporte: 'smtp', smtpHost: stub.host, smtpPorta: stub.porta, smtpUsuario: 'usuario-ficticio',
    smtpSenha: SENHA_SMTP, smtpTimeoutMs: 3000, smtpRequireTls: false
  });
}

/** Asaas falso: `resposta` é objeto (cópia), `Error` (lançado) ou função de `id`. Conta as chamadas. */
function criarAsaasFalso(resposta = PAGAMENTO_PENDENTE) {
  const chamadas = [];
  return {
    chamadas,
    async buscarPagamento(id) {
      chamadas.push(id);
      if (resposta instanceof Error) throw resposta;
      return typeof resposta === 'function' ? await resposta(id) : { ...resposta };
    }
  };
}

/** Conta do titular, pedido ativo e assinatura de contas (`sub_cit102`); devolve `{ assinaturaId, pedidoId }`. */
async function semear({ contaEstado = 'ativa', assinaturaEstado = 'ativa', faturaRetida = false, encerraEm = '2027-01-31' } = {}) {
  const pedido = await semearPedido(banco.admin, {
    estado: 'ativo', faturaRetida, assinaturas: { contas: 'sub_cit102' }
  });
  await banco.admin.query(
    'INSERT INTO conta_titular (id, cliente_id, email, estado, senha_hash) VALUES ($1, $2, $3, $4, $5)',
    [CONTA, pedido.clienteId, EMAIL, contaEstado, 'hash-ficticio-do-titular']
  );
  if (assinaturaEstado === 'cancelamento_solicitado') {
    const { rows: [solicitacao] } = await banco.admin.query(
      `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
       VALUES ($1, $2, 'CAN-20261215-00000102', 'preco', '2027-01-31') RETURNING id`,
      [CONTA, pedido.clienteId]
    );
    await banco.admin.query(
      `UPDATE assinatura SET estado = 'cancelamento_solicitado', solicitacao_cancelamento_id = $2, encerra_em = $3 WHERE id = $1`,
      [pedido.assinaturaContasId, solicitacao.id, encerraEm]
    );
  } else if (assinaturaEstado !== 'ativa') {
    await banco.admin.query('UPDATE assinatura SET estado = $2 WHERE id = $1', [pedido.assinaturaContasId, assinaturaEstado]);
  }
  return { assinaturaId: pedido.assinaturaContasId, pedidoId: pedido.pedidoId };
}

/** Pede o envio como a varredura faria e executa o handler. Devolve `{ stub, linha, asaas }`. */
async function enviarFaturaNova({ semente, asaas = criarAsaasFalso(), asaasBaseUrl = BASE_PROD } = {}) {
  const stub = await novoStub();
  const { assinaturaId } = await semear(semente);
  const { id } = await solicitar(banco, {
    chaveIdempotencia: `fatura_nova-${COBRANCA}`, modelo: 'fatura_nova',
    refs: { contaId: CONTA, assinaturaId, cobrancaAsaasId: COBRANCA }
  }, modelosPadrao);
  const linha = await linhaDe(banco, id);
  const transporte = transporteDe(stub);
  try {
    const handler = criarHandlerEmail({
      pool: banco.app, modelos: modelosPadrao, transporte, remetente: REMETENTE, painelUrlBase: undefined, log,
      asaas, asaasBaseUrl
    });
    await handler({ log }, { envioId: linha.id, geracao: linha.geracao });
  } finally {
    transporte.close();
  }
  return { stub, linha, asaas };
}

const lerMensagem = (mensagem) => decodificarQp(mensagem.data);
const hrefs = (html) => (html.match(/href=/g) ?? []).length;

async function esperarEnviado({ stub, linha }) {
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
  assert.equal(stub.mensagens.length, 1);
  return lerMensagem(stub.mensagens[0]);
}

async function esperarSemEnvio({ stub, linha }, codigo) {
  assert.equal(stub.mensagens.length, 0);
  const gravada = await linhaDe(banco, linha.id);
  assert.equal(gravada.estado, 'nao_enviado');
  assert.equal(gravada.erro_codigo, codigo);
}

// --- CA2: conteúdo --------------------------------------------------------

test('CIT-102 CA2: o modelo fatura_nova está no registro de produção e no de fora da produção', TAG, () => {
  assert.ok(Object.hasOwn(modelosPadrao, 'fatura_nova'));
  assert.ok(Object.hasOwn(modelosForaDeProducao, 'fatura_nova'));
  assert.equal(modelosPadrao.fatura_nova.versao >= 1, true);
});

test('CIT-102 CA2: a fatura PENDING é enviada só para o e-mail do titular, com o assunto fixo', TAG, async () => {
  const fluxo = await enviarFaturaNova();
  const mensagem = await esperarEnviado(fluxo);
  assert.equal(mensagem.assunto, ASSUNTO);
  assert.deepEqual(fluxo.stub.mensagens[0].rcptTo, [EMAIL]);
  assert.deepEqual(fluxo.asaas.chamadas, [COBRANCA]);
});

test('CIT-102 CA2: texto e HTML trazem o valor R$ 59,90', TAG, async () => {
  const { html, texto } = await esperarEnviado(await enviarFaturaNova());
  assert.ok(html.includes('R$ 59,90'));
  assert.ok(texto.includes('R$ 59,90'));
});

test('CIT-102 CA2: texto e HTML trazem o vencimento 10/01/2027 sem converter por Date', TAG, async () => {
  const { html, texto } = await esperarEnviado(await enviarFaturaNova());
  assert.ok(html.includes('10/01/2027'));
  assert.ok(texto.includes('10/01/2027'));
});

test('CIT-102 CA2: o vencimento na virada do dia (2027-01-01) sai 01/01/2027', TAG, async () => {
  const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, dueDate: '2027-01-01' });
  const { html, texto } = await esperarEnviado(await enviarFaturaNova({ asaas }));
  assert.ok(html.includes('01/01/2027'));
  assert.ok(texto.includes('01/01/2027'));
});

test('CIT-102 CA2: com base de produção, invoiceUrl do www.asaas.com vira exatamente 1 href', TAG, async () => {
  const { html, texto } = await esperarEnviado(await enviarFaturaNova());
  assert.equal(hrefs(html), 1);
  assert.ok(html.includes(`href="${LINK}"`));
  assert.ok(texto.includes(LINK));
});

test('CIT-102 CA2: com base sandbox, invoiceUrl do sandbox.asaas.com vira exatamente 1 href', TAG, async () => {
  const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, invoiceUrl: LINK_SANDBOX });
  const { html, texto } = await esperarEnviado(await enviarFaturaNova({ asaas, asaasBaseUrl: BASE_SANDBOX }));
  assert.equal(hrefs(html), 1);
  assert.ok(html.includes(`href="${LINK_SANDBOX}"`));
  assert.ok(texto.includes(LINK_SANDBOX));
});

for (const [rotulo, invoiceUrl, base] of [
  ['host de outro ambiente (sandbox na base de produção)', LINK_SANDBOX, BASE_PROD],
  ['host de outro ambiente (produção na base sandbox)', LINK, BASE_SANDBOX],
  ['host estranho', 'https://evil.test/x', BASE_PROD],
  ['http em vez de https', 'http://www.asaas.com/x', BASE_PROD],
  ['invoiceUrl ausente', null, BASE_PROD],
  ['base do Asaas desconhecida (falha fechada)', LINK, 'http://127.0.0.1:9/v3']
]) {
  test(`CIT-102 CA2: ${rotulo} sai sem href, com o texto que manda ao painel (Financeiro), e é enviado`, TAG, async () => {
    const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, invoiceUrl });
    const { html, texto } = await esperarEnviado(await enviarFaturaNova({ asaas, asaasBaseUrl: base }));
    assert.equal(hrefs(html), 0);
    for (const corpo of [html, texto]) {
      if (invoiceUrl) assert.ok(!corpo.includes(invoiceUrl), `a URL ${invoiceUrl} apareceu no corpo`);
      assert.match(corpo, /painel/i);
      assert.match(corpo, /Financeiro/);
    }
  });
}

test('CIT-102 CA2: a fatura AWAITING_RISK_ANALYSIS no envio fica nao_enviado com COBRANCA_INDISPONIVEL', TAG, async () => {
  const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, status: 'AWAITING_RISK_ANALYSIS' });
  await esperarSemEnvio(await enviarFaturaNova({ asaas }), 'COBRANCA_INDISPONIVEL');
});

for (const [rotulo, subscription] of [['de outra assinatura', 'sub_outra'], ['sem assinatura', null]]) {
  test(`CIT-102 CA2: cobrança ${rotulo} fica nao_enviado com COBRANCA_INDISPONIVEL`, TAG, async () => {
    const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, subscription });
    await esperarSemEnvio(await enviarFaturaNova({ asaas }), 'COBRANCA_INDISPONIVEL');
  });
}

// A efetivação do cancelamento remove as cobranças que vencem em ou depois de `encerra_em`.
for (const [rotulo, dueDate, encerraEm] of [
  ['vence em encerra_em', '2027-01-10', '2027-01-10'],
  ['vence depois de encerra_em', '2027-01-20', '2027-01-10'],
  ['está com encerra_em nula', '2027-01-10', null]
]) {
  test(`CIT-102 CA2: cancelamento solicitado, cobrança que ${rotulo}, fica nao_enviado com COBRANCA_APOS_ENCERRAMENTO`, TAG, async () => {
    const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, dueDate });
    await esperarSemEnvio(
      await enviarFaturaNova({ asaas, semente: { assinaturaEstado: 'cancelamento_solicitado', encerraEm } }),
      'COBRANCA_APOS_ENCERRAMENTO'
    );
  });
}

test('CIT-102 CA2: cancelamento solicitado, cobrança que vence antes de encerra_em, é enviada', TAG, async () => {
  const mensagem = await esperarEnviado(
    await enviarFaturaNova({ semente: { assinaturaEstado: 'cancelamento_solicitado', encerraEm: '2027-01-11' } })
  );
  assert.equal(mensagem.assunto, ASSUNTO);
});

// Asaas fora: o aviso não pode se perder sem sinal (`nao_enviado`); a linha fica `pendente` para o `email_parado`.
for (const [rotulo, tentativa] of [['fora da última tentativa', { feita: 0, maxima: 3 }], ['na última tentativa', { feita: 2, maxima: 3 }]]) {
  test(`CIT-102 CA2: ErroAsaas no GET ${rotulo} relança e a linha continua pendente`, TAG, async () => {
    const stub = await novoStub();
    const { assinaturaId } = await semear();
    const { id } = await solicitar(banco, {
      chaveIdempotencia: `fatura_nova-${COBRANCA}`, modelo: 'fatura_nova',
      refs: { contaId: CONTA, assinaturaId, cobrancaAsaasId: COBRANCA }
    }, modelosPadrao);
    const linha = await linhaDe(banco, id);
    const transporte = transporteDe(stub);
    try {
      const handler = criarHandlerEmail({
        pool: banco.app, modelos: modelosPadrao, transporte, remetente: REMETENTE, painelUrlBase: undefined, log,
        asaas: criarAsaasFalso(new ErroAsaas('http_5xx', 503)), asaasBaseUrl: BASE_PROD
      });
      await assert.rejects(handler({ log, tentativa }, { envioId: linha.id, geracao: linha.geracao }), ErroAsaas);
    } finally {
      transporte.close();
    }
    assert.equal((await linhaDe(banco, linha.id)).estado, 'pendente');
    assert.equal(stub.mensagens.length, 0);
  });
}

// --- CA2: nao_enviado -----------------------------------------------------

for (const status of ['RECEIVED', 'CONFIRMED']) {
  test(`CIT-102 CA2: GET com status ${status} fica nao_enviado com COBRANCA_PAGA`, TAG, async () => {
    const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, status });
    await esperarSemEnvio(await enviarFaturaNova({ asaas }), 'COBRANCA_PAGA');
  });
}

test('CIT-102 CA2: GET 404 fica nao_enviado com COBRANCA_REMOVIDA', TAG, async () => {
  const asaas = criarAsaasFalso(new ErroAsaas('nao_encontrado', 404));
  await esperarSemEnvio(await enviarFaturaNova({ asaas }), 'COBRANCA_REMOVIDA');
});

test('CIT-102 CA2: GET com status DELETED fica nao_enviado com COBRANCA_REMOVIDA', TAG, async () => {
  const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, status: 'DELETED' });
  await esperarSemEnvio(await enviarFaturaNova({ asaas }), 'COBRANCA_REMOVIDA');
});

test('CIT-102 CA2: GET com status OVERDUE fica nao_enviado com COBRANCA_VENCIDA', TAG, async () => {
  const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, status: 'OVERDUE' });
  await esperarSemEnvio(await enviarFaturaNova({ asaas }), 'COBRANCA_VENCIDA');
});

test('CIT-102 CA2: pedido com fatura_retida fica nao_enviado com FATURA_RETIDA', TAG, async () => {
  await esperarSemEnvio(await enviarFaturaNova({ semente: { faturaRetida: true } }), 'FATURA_RETIDA');
});

test('CIT-102 CA2: assinatura cancelada fica nao_enviado com ASSINATURA_CANCELADA', TAG, async () => {
  await esperarSemEnvio(await enviarFaturaNova({ semente: { assinaturaEstado: 'cancelada' } }), 'ASSINATURA_CANCELADA');
});

test('CIT-102 CA2: conta cancelada fica nao_enviado com CONTA_CANCELADA', TAG, async () => {
  await esperarSemEnvio(await enviarFaturaNova({ semente: { contaEstado: 'cancelada' } }), 'CONTA_CANCELADA');
});

test('CIT-102 CA2: a fatura retida durante o GET (releitura depois do GET) fica nao_enviado com FATURA_RETIDA', TAG, async () => {
  const asaas = criarAsaasFalso(async () => {
    await banco.admin.query('UPDATE pedido SET fatura_retida = true');
    return { ...PAGAMENTO_PENDENTE };
  });
  await esperarSemEnvio(await enviarFaturaNova({ asaas }), 'FATURA_RETIDA');
});

// --- CA2: logs ------------------------------------------------------------

test('CIT-102 CA2: os logs do envio não trazem e-mail, URL nem valor', TAG, async () => {
  await esperarEnviado(await enviarFaturaNova());
  assert.doesNotMatch(captura.texto(), PADRAO_VAZAMENTO);
});

test('CIT-102 CA2: os logs de um envio não enviado também não trazem e-mail, URL nem valor', TAG, async () => {
  const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, status: 'OVERDUE' });
  await esperarSemEnvio(await enviarFaturaNova({ asaas }), 'COBRANCA_VENCIDA');
  assert.doesNotMatch(captura.texto(), PADRAO_VAZAMENTO);
});

// --- CA4: sem duplicação com o Asaas --------------------------------------

test('CIT-102 CA4: texto e HTML do fatura_nova não citam o Asaas fora do próprio endereço do link', TAG, async () => {
  const asaas = criarAsaasFalso({ ...PAGAMENTO_PENDENTE, invoiceUrl: null });
  const { html, texto } = await esperarEnviado(await enviarFaturaNova({ asaas }));
  assert.doesNotMatch(html, /asaas/i);
  assert.doesNotMatch(texto, /asaas/i);
});

test('CIT-102 CA4: com link, o único trecho com "asaas" nos corpos é o host do href', TAG, async () => {
  const { html, texto } = await esperarEnviado(await enviarFaturaNova());
  assert.equal(html.replaceAll(LINK, '').match(/asaas/gi), null);
  assert.equal(texto.replaceAll(LINK, '').match(/asaas/gi), null);
});
