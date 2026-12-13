// CIT-80, e-mails de suspensão (`conta_suspensa`) e de reativação (`conta_reativada`) por inadimplência:
// eventos `conta_suspensa` e `conta_reativada` (agregado `conta_titular`, emitidos pelo job da CIT-79) ->
// consumidores `email_conta_suspensa` e `email_conta_reativada` (`processarEvento`) -> handler `email_enviar`
// com `modelosPadrao`, Asaas falso injetado (conta as chamadas, sem rede) e transporte SMTP real apontado ao
// stub. Banco temporário migrado, papel da aplicação. Só dados fictícios.
//
// SUPOSIÇÕES DE INTERFACE (escrito em paralelo ao código; o plano `.omc/plans/CIT-80.md` manda):
// - `criarHandlerEmail({ pool, modelos, transporte, remetente, painelUrlBase, log, asaas, asaasBaseUrl })`;
//   `asaas` é `{ buscarPagamento(id) }`; chamado como `handler({ log, tentativa }, { envioId, geracao })`.
// - `urlFaturaDoAmbiente(url, asaasBaseUrl)` vem de `src/pedidos/fatura.js` (nome e módulo do plano).
// - Consumidores `email_conta_suspensa` (eventos `['conta_suspensa']`) e `email_conta_reativada`
//   (`['conta_reativada']`) saem de `consumidoresDoAmbiente`; o teste não importa `consumidor-inadimplencia.js`.
// - `modelosPadrao`/`modelosForaDeProducao` têm as chaves `conta_suspensa` e `conta_reativada`.
// - Os assuntos são comparados como literais (o plano não nomeia constantes exportadas).
// - Log do consumidor: uma linha com os campos `envioId` e `criado` (como o `consumidor-dns.js`), nível info.
// - Log do envio sem envio: o `e-mail não enviado` do handler (campos `envioId`, `modelo`, `erro_codigo`);
//   o `child({ envioId })` do handler leva `envioId` às linhas do `carregar`.
// - O aviso do D2 é `log.warn({ contaId, aviso: 'destinatario_no_dominio_suspenso' })` (nível 40).
// - O log de forma do `carregar` da suspensão traz `statusOutro: true` quando o status do Asaas não é
//   PAGO, REMOVIDO nem VENCIDO.
// - `conta_titular.email` tem CHECK de minúsculas; o caso "sem diferenciar maiúsculas" do D2 usa o domínio do
//   pedido em maiúsculas (`Exemplo-Cliente.com.br`) e o e-mail do titular em minúsculas.
// - Cliente Asaas falso devolve o mesmo formato de `buscarPagamento` (inclui `invoiceUrl`).
// - Fora do escopo deste arquivo (por regra da tarefa): a parte do CA10 que atualiza `CIT-79 CA4/CA5` em
//   `inadimplencia.test.js` e os testes de `urlFaturaDoAmbiente` no arquivo de `fatura.js` (aqui ficam
//   também, no CA2, os unitários da função).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { criarClienteAsaas, ErroAsaas } from '../src/asaas/cliente.js';
import { criarLogger } from '../src/log.js';
import {
  consumidoresDoAmbiente, consumidoresPadrao, processarEvento, validarConsumidores
} from '../src/eventos/consumidores.js';
import { criarHandlerEmail } from '../src/email/servico.js';
import { criarTransporte } from '../src/email/transporte.js';
import { modelosForaDeProducao, modelosPadrao, validarModelos } from '../src/email/modelos/index.js';
import { urlFaturaDoAmbiente } from '../src/pedidos/fatura.js';
import { criarCapturaDeLog, decodificarQp } from './auxiliares.js';
import { REMETENTE, SENHA_SMTP, linhaDe } from './email-fixtures.js';
import { criarStubAsaas } from './stub-asaas.js';
import { criarStubSmtp } from './stub-smtp.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-80' };
const CONTA = '8f0e0c1a-0000-4000-8000-000000000080';
const COBRANCA = 'pay_cit80';
const OUTRA_COBRANCA = 'pay_cit80_b';
const EMAIL = 'titular80@exemplo.test';
const DOMINIO = 'exemplo-cliente.com.br';
const SUSPENSA_EM = '2026-12-01T03:00:00.000Z';
const SUSPENSA_MS = 1796094000000;
const NOVA_SUSPENSA_EM = '2026-12-15T03:00:00.000Z';
const NOVA_SUSPENSA_MS = 1797303600000;
const LINK = 'https://www.asaas.com/i/cit80';
const BASE_PROD = 'https://api.asaas.com/v3';
const BASE_SANDBOX = 'https://api-sandbox.asaas.com/v3';
const ASSUNTO_SUSPENSA = 'Seu e-mail CITMail foi suspenso';
const ASSUNTO_REATIVADA = 'Seu e-mail CITMail foi reativado';
const AVISO_SEM_LINK = 'e-mail de cobrança enviado pelo Asaas';

const PAGAMENTO_OK = {
  id: COBRANCA, subscription: null, status: 'OVERDUE', value: 59.9, dueDate: '2026-11-20', externalReference: null, invoiceUrl: LINK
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
  await reiniciarBanco();
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'debug', stream: captura.stream });
});

// Nunca `skymail_chamada`: só de inclusão (`P0001`).
async function reiniciarBanco() {
  await banco.admin.query(
    'TRUNCATE email_envio, evento_processado, evento, inadimplencia_cobranca, inadimplencia_conta, conta_titular, assinatura, pedido_dominio, pedido, cliente CASCADE'
  );
}

async function novoStub() {
  const stub = await criarStubSmtp();
  stubs.push(stub);
  return stub;
}

function transporteDe(stub) {
  return criarTransporte({
    emailTransporte: 'smtp',
    smtpHost: stub.host,
    smtpPorta: stub.porta,
    smtpUsuario: 'usuario-ficticio',
    smtpSenha: SENHA_SMTP,
    smtpTimeoutMs: 3000,
    smtpRequireTls: false
  });
}

/**
 * Cliente Asaas falso: `resposta` é um objeto (devolvido em cópia), um `Error` (lançado) ou uma função de `id`.
 * `aoChamar(id)` roda antes da resposta. Conta as chamadas.
 */
function criarAsaasFalso(resposta = PAGAMENTO_OK, { aoChamar } = {}) {
  const chamadas = [];
  return {
    chamadas,
    total: () => chamadas.length,
    async buscarPagamento(id) {
      chamadas.push(id);
      await aoChamar?.(id);
      if (resposta instanceof Error) throw resposta;
      return typeof resposta === 'function' ? resposta(id) : { ...resposta };
    }
  };
}

/**
 * Conta do titular (`conta_titular`) com pedido `ativo`, assinatura de contas, domínio principal e as cobranças
 * abertas. `estado: 'suspensa'` grava `suspensa_em`; `sem_senha` não grava `senha_hash`.
 */
async function semear({
  estado = 'suspensa', suspensaEm = SUSPENSA_EM, email = EMAIL, dominio = DOMINIO,
  cobrancas = [{ id: COBRANCA, vencimento: '2026-11-20' }]
} = {}) {
  const pedido = await semearPedido(banco.admin, {
    estado: 'ativo', assinaturas: { contas: `sub_cit80_${randomUUID().slice(0, 8)}` },
    dominios: [{ nome: dominio, tipo: 'existente', papel: 'principal' }]
  });
  await banco.admin.query(
    'INSERT INTO conta_titular (id, cliente_id, email, estado, senha_hash) VALUES ($1, $2, $3, $4, $5)',
    [CONTA, pedido.clienteId, email, estado, estado === 'sem_senha' ? null : 'hash-ficticio-do-titular']
  );
  if (estado === 'suspensa') {
    await banco.admin.query(
      `UPDATE conta_titular SET suspensa_em = $2::timestamptz, motivo_suspensao = 'inadimplencia' WHERE id = $1`,
      [CONTA, suspensaEm]
    );
  }
  for (const cobranca of cobrancas) {
    await banco.admin.query(
      `INSERT INTO inadimplencia_cobranca (cobranca_asaas_id, assinatura_id, conta_titular_id, tipo, vencimento)
       VALUES ($1, $2, $3, 'contas', $4::date)`,
      [cobranca.id, pedido.assinaturaContasId, CONTA, cobranca.vencimento]
    );
  }
  return pedido;
}

/** Muda a conta, como o job da 79 faria (conta suspensa de novo, reativada...). */
const atualizarConta = (estado, suspensaEm = null) => banco.admin.query(
  `UPDATE conta_titular SET estado = $2, suspensa_em = $3::timestamptz,
          motivo_suspensao = CASE WHEN $2 = 'suspensa' THEN 'inadimplencia' END WHERE id = $1`,
  [CONTA, estado, suspensaEm]
);

/** Linha de `evento`, como o publicador/gravador a deixa. Devolve o id. */
async function gravarEvento(nome, { agregadoTipo = 'conta_titular', agregadoId = CONTA, payload }) {
  const id = randomUUID();
  await banco.admin.query(
    `INSERT INTO evento (id, nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload)
     VALUES ($1, $2, 1, $3, $4, $5, $6::jsonb)`,
    [id, nome, agregadoTipo, agregadoId, `${nome}-${agregadoId}-${id}`, JSON.stringify(payload)]
  );
  return id;
}

/** Payload da 79a com `suspensaEm`; `semCampo` remove chaves, `campos` sobrescreve. */
const payloadSuspensa = (campos = {}) => ({
  contaId: CONTA, cobrancaAsaasId: COBRANCA, motivo: 'inadimplencia', suspensaEm: SUSPENSA_EM, ...campos
});
const payloadReativada = (campos = {}) => ({
  contaId: CONTA, cobrancaAsaasId: null, suspensaEm: SUSPENSA_EM, ...campos
});
const semChave = (payload, chave) => {
  const { [chave]: _, ...resto } = payload;
  return resto;
};

const eventoSuspensa = (resto = {}) => gravarEvento('conta_suspensa', { payload: payloadSuspensa(), ...resto });
const eventoReativada = (resto = {}) => gravarEvento('conta_reativada', { payload: payloadReativada(), ...resto });

const registroDoAmbiente = () => consumidoresDoAmbiente({
  painelHabilitado: false, filas: undefined, inadimplenciaHabilitado: true
});

const consumir = (consumidor, eventoId) => processarEvento({
  pool: banco.app, consumidor, tratar: registroDoAmbiente()[consumidor].tratar, log
}, { eventoId });

const consumirSuspensa = (eventoId) => consumir('email_conta_suspensa', eventoId);
const consumirReativada = (eventoId) => consumir('email_conta_reativada', eventoId);

const chaveSuspensa = (ms = SUSPENSA_MS) => `conta_suspensa-${CONTA}-${ms}`;
const chaveReativada = (ms = SUSPENSA_MS) => `conta_reativada-${CONTA}-${ms}`;

const envios = async () => (await banco.admin.query('SELECT * FROM email_envio ORDER BY enfileirado_em')).rows;
const envioDaChave = async (chave) => (await banco.admin.query('SELECT * FROM email_envio WHERE chave_idempotencia = $1', [chave])).rows[0];

// `asaasBaseUrl` ausente em `opcoes` = produção; presente (mesmo `undefined`) = o valor dado.
async function enviar(linha, stub, opcoes = {}) {
  const asaasBaseUrl = 'asaasBaseUrl' in opcoes ? opcoes.asaasBaseUrl : BASE_PROD;
  const transporte = transporteDe(stub);
  try {
    const handler = criarHandlerEmail({
      pool: banco.app, modelos: modelosPadrao, transporte, remetente: REMETENTE, painelUrlBase: undefined, log,
      asaas: opcoes.asaas, asaasBaseUrl
    });
    await handler({ log, tentativa: opcoes.tentativa }, { envioId: linha.id, geracao: linha.geracao });
  } finally {
    transporte.close();
  }
}

/** Evento de suspensão -> consumidor -> envio. Devolve `{ stub, linha, asaas, erro }`; o erro só é engolido com `capturarErro`. */
async function fluxoSuspensa({
  conta, payload, aposConsumir, asaas = criarAsaasFalso(), capturarErro = false, ...envio
} = {}) {
  const stub = await novoStub();
  await semear(conta);
  await consumirSuspensa(await eventoSuspensa(payload ? { payload } : {}));
  if (aposConsumir) await aposConsumir();
  const linha = await envioDaChave(chaveSuspensa());
  let erro;
  try {
    await enviar(linha, stub, { asaas, ...envio });
  } catch (err) {
    if (!capturarErro) throw err;
    erro = err;
  }
  return { stub, linha, asaas, erro };
}

async function fluxoReativada({ conta, payload, asaas = criarAsaasFalso() } = {}) {
  const stub = await novoStub();
  await semear(conta);
  await consumirReativada(await eventoReativada(payload ? { payload } : {}));
  const linha = await envioDaChave(chaveReativada());
  await enviar(linha, stub, { asaas });
  return { stub, linha, asaas };
}

const lerMensagem = (mensagem) => decodificarQp(mensagem.data);
const hrefs = (html) => (html.match(/href=/g) ?? []).length;

async function semMarcaNemLinha() {
  assert.equal((await banco.admin.query('SELECT 1 FROM evento_processado')).rowCount, 0);
  assert.equal((await envios()).length, 0);
}

// --- CA1 ------------------------------------------------------------------

test('CIT-80 CA1: conta_suspensa grava uma linha com modelo, chave por fato e refs em ms sem o instante ISO', TAG, async () => {
  const { linha } = await fluxoSuspensa();
  const gravada = await linhaDe(banco, linha.id);
  assert.equal((await envios()).length, 1);
  assert.equal(gravada.modelo, 'conta_suspensa');
  assert.equal(gravada.chave_idempotencia, `conta_suspensa-${CONTA}-1796094000000`);
  assert.deepEqual(gravada.refs, { contaId: CONTA, cobrancaAsaasId: COBRANCA, suspensaEm: 1796094000000 });
});

test('CIT-80 CA1: a mensagem vai só ao titular, com o assunto fixo', TAG, async () => {
  const { stub } = await fluxoSuspensa();
  assert.equal(stub.mensagens.length, 1);
  assert.deepEqual(stub.mensagens[0].rcptTo, [EMAIL]);
  assert.equal(lerMensagem(stub.mensagens[0]).assunto, ASSUNTO_SUSPENSA);
});

test('CIT-80 CA1: o corpo traz o motivo, o valor, o vencimento e um único href com a fatura', TAG, async () => {
  const { stub, linha } = await fluxoSuspensa();
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
  for (const corpo of [html, texto]) {
    for (const trecho of ['pagamento em atraso', 'R$ 59,90', '20/11/2026']) assert.ok(corpo.includes(trecho), `falta ${trecho}`);
  }
  assert.ok(html.includes(`href="${LINK}"`));
  assert.equal(hrefs(html), 1);
  assert.ok(texto.includes(LINK));
});

test('CIT-80 CA1: com 2 cobranças abertas o corpo avisa das outras cobranças em atraso', TAG, async () => {
  const { stub } = await fluxoSuspensa({
    conta: { cobrancas: [{ id: COBRANCA, vencimento: '2026-11-20' }, { id: OUTRA_COBRANCA, vencimento: '2026-11-22' }] }
  });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) assert.ok(corpo.includes('outras cobranças em atraso'));
});

test('CIT-80 CA1: com 1 cobrança aberta o corpo não fala em outras cobranças em atraso', TAG, async () => {
  const { stub } = await fluxoSuspensa();
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) assert.doesNotMatch(corpo, /outras cobranças em atraso/);
});

// --- CA2 ------------------------------------------------------------------

async function suspensaComLink(invoiceUrl, asaasBaseUrl) {
  const asaas = criarAsaasFalso({ ...PAGAMENTO_OK, invoiceUrl });
  const { stub, linha } = await fluxoSuspensa({ asaas, asaasBaseUrl });
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
  assert.equal(stub.mensagens.length, 1);
  return lerMensagem(stub.mensagens[0]);
}

function semLinkDaFatura({ html, texto }, url) {
  assert.equal(hrefs(html), 0);
  for (const corpo of [html, texto]) {
    assert.ok(!corpo.includes(url), `a URL ${url} apareceu no corpo`);
    assert.ok(corpo.includes(AVISO_SEM_LINK));
  }
}

for (const url of [
  'https://evil.test/x', 'http://www.asaas.com/x', 'https://www.asaas.com:8443/x', 'https://sandbox.asaas.com/i/x'
]) {
  test(`CIT-80 CA2: com base de produção, invoiceUrl ${url} sai sem link e o e-mail é enviado`, TAG, async () => {
    semLinkDaFatura(await suspensaComLink(url, BASE_PROD), url);
  });
}

test('CIT-80 CA2: com base sandbox, sandbox.asaas.com vira 1 href', TAG, async () => {
  const url = 'https://sandbox.asaas.com/i/x';
  const { html, texto } = await suspensaComLink(url, BASE_SANDBOX);
  assert.equal(hrefs(html), 1);
  assert.ok(html.includes(`href="${url}"`));
  assert.ok(texto.includes(url));
});

test('CIT-80 CA2: com base sandbox, www.asaas.com sai sem link', TAG, async () => {
  const url = 'https://www.asaas.com/i/x';
  semLinkDaFatura(await suspensaComLink(url, BASE_SANDBOX), url);
});

for (const [rotulo, base] of [['desconhecida (127.0.0.1)', 'http://127.0.0.1:9/v3'], ['undefined', undefined]]) {
  test(`CIT-80 CA2: com base ${rotulo} a fatura do Asaas sai sem link (falha fechada)`, TAG, async () => {
    semLinkDaFatura(await suspensaComLink(LINK, base), LINK);
  });
}

test('CIT-80 CA2: urlFaturaDoAmbiente aceita só o host do ambiente e devolve o href normalizado', TAG, () => {
  const casos = [
    // [url, base, esperado]
    ['https://www.asaas.com/i/cit80', BASE_PROD, 'https://www.asaas.com/i/cit80'],
    ['https://WWW.ASAAS.COM/i/a b', BASE_PROD, 'https://www.asaas.com/i/a%20b'],
    ['https://sandbox.asaas.com/i/x', BASE_SANDBOX, 'https://sandbox.asaas.com/i/x'],
    ['https://sandbox.asaas.com/i/x', BASE_PROD, null],
    ['https://www.asaas.com/i/x', BASE_SANDBOX, null],
    ['https://evil.test/x', BASE_PROD, null],
    ['http://www.asaas.com/x', BASE_PROD, null],
    ['https://www.asaas.com:8443/x', BASE_PROD, null],
    ['https://usuario:senha@www.asaas.com/x', BASE_PROD, null],
    ['https://www.asaas.com/i/cit80', 'http://127.0.0.1:9/v3', null],
    ['https://www.asaas.com/i/cit80', 'nao-e-uma-url', null],
    ['https://www.asaas.com/i/cit80', undefined, null],
    [undefined, BASE_PROD, null],
    [null, BASE_PROD, null],
    [123, BASE_PROD, null]
  ];
  for (const [url, base, esperado] of casos) {
    assert.equal(urlFaturaDoAmbiente(url, base), esperado, `${String(url)} com base ${String(base)}`);
  }
});

// --- CA3 ------------------------------------------------------------------

test('CIT-80 CA3: conta_reativada grava a chave por fato e refs sem a chave cobrancaAsaasId', TAG, async () => {
  const { linha } = await fluxoReativada({ conta: { estado: 'ativa' } });
  const gravada = await linhaDe(banco, linha.id);
  assert.equal(gravada.modelo, 'conta_reativada');
  assert.equal(gravada.chave_idempotencia, `conta_reativada-${CONTA}-1796094000000`);
  assert.deepEqual(gravada.refs, { contaId: CONTA, suspensaEm: 1796094000000 });
  assert.equal(Object.hasOwn(gravada.refs, 'cobrancaAsaasId'), false);
});

for (const estado of ['ativa', 'sem_senha']) {
  test(`CIT-80 CA3: conta ${estado} recebe o e-mail de reativação sem chamar o Asaas e sem citar painel nem senha`, TAG, async () => {
    const { stub, asaas, linha } = await fluxoReativada({ conta: { estado } });
    assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
    assert.equal(stub.mensagens.length, 1);
    assert.deepEqual(stub.mensagens[0].rcptTo, [EMAIL]);
    assert.equal(asaas.total(), 0);
    const { assunto, html, texto } = lerMensagem(stub.mensagens[0]);
    assert.equal(assunto, ASSUNTO_REATIVADA);
    for (const corpo of [html, texto]) {
      assert.doesNotMatch(corpo, /painel/i);
      assert.doesNotMatch(corpo, /senha/i);
    }
  });
}

// --- CA4 ------------------------------------------------------------------

test('CIT-80 CA4: 2 eventos do mesmo fato geram uma linha, o 2º com criado false, e uma só mensagem', TAG, async () => {
  const stub = await novoStub();
  await semear();
  const primeiro = await eventoSuspensa();
  const segundo = await eventoSuspensa();
  assert.notEqual(primeiro, segundo);
  await consumirSuspensa(primeiro);
  await consumirSuspensa(segundo);
  const { rows: [{ n }] } = await banco.admin.query('SELECT count(*) AS n FROM email_envio');
  assert.equal(Number(n), 1);
  const criados = captura.linhas().filter((l) => typeof l.criado === 'boolean' && l.envioId !== undefined).map((l) => l.criado);
  assert.deepEqual(criados, [true, false]);
  await enviar(await envioDaChave(chaveSuspensa()), stub, { asaas: criarAsaasFalso() });
  assert.equal(stub.mensagens.length, 1);
});

test('CIT-80 CA4: um 3º evento com outro suspensaEm (ciclo novo) cria a 2ª linha', TAG, async () => {
  await semear();
  await consumirSuspensa(await eventoSuspensa());
  await consumirSuspensa(await eventoSuspensa());
  await atualizarConta('suspensa', NOVA_SUSPENSA_EM);
  await consumirSuspensa(await eventoSuspensa({ payload: payloadSuspensa({ suspensaEm: NOVA_SUSPENSA_EM }) }));
  const linhas = await envios();
  assert.equal(linhas.length, 2);
  assert.deepEqual(linhas.map((l) => l.chave_idempotencia).sort(), [chaveSuspensa(), chaveSuspensa(NOVA_SUSPENSA_MS)].sort());
});

test('CIT-80 CA4: a reativação também é um e-mail por fato, e outro ciclo gera outra linha', TAG, async () => {
  await semear({ estado: 'ativa' });
  await consumirReativada(await eventoReativada());
  await consumirReativada(await eventoReativada());
  assert.equal((await envios()).length, 1);
  await consumirReativada(await eventoReativada({ payload: payloadReativada({ suspensaEm: NOVA_SUSPENSA_EM }) }));
  assert.equal((await envios()).length, 2);
});

// --- CA5 ------------------------------------------------------------------

/** Envio negado: `nao_enviado` com o código, stub vazio. */
async function esperarSemEnvio({ stub, linha }, codigo) {
  assert.equal(stub.mensagens.length, 0);
  const gravada = await linhaDe(banco, linha.id);
  assert.equal(gravada.estado, 'nao_enviado');
  assert.equal(gravada.erro_codigo, codigo);
}

test('CIT-80 CA5: suspensão com conta ativa no envio fica nao_enviado com CONTA_NAO_SUSPENSA', TAG, async () => {
  const fluxo = await fluxoSuspensa({ aposConsumir: () => atualizarConta('ativa') });
  await esperarSemEnvio(fluxo, 'CONTA_NAO_SUSPENSA');
});

test('CIT-80 CA5: suspensão com suspensa_em diferente do refs fica nao_enviado com CONTA_NAO_SUSPENSA', TAG, async () => {
  const fluxo = await fluxoSuspensa({ aposConsumir: () => atualizarConta('suspensa', NOVA_SUSPENSA_EM) });
  await esperarSemEnvio(fluxo, 'CONTA_NAO_SUSPENSA');
});

for (const status of ['RECEIVED', 'CONFIRMED']) {
  test(`CIT-80 CA5: GET ${status} fica nao_enviado com COBRANCA_PAGA`, TAG, async () => {
    const fluxo = await fluxoSuspensa({ asaas: criarAsaasFalso({ ...PAGAMENTO_OK, status }) });
    await esperarSemEnvio(fluxo, 'COBRANCA_PAGA');
  });
}

test('CIT-80 CA5: GET 404 fica nao_enviado com COBRANCA_REMOVIDA', TAG, async () => {
  const fluxo = await fluxoSuspensa({ asaas: criarAsaasFalso(new ErroAsaas('nao_encontrado', 404)) });
  await esperarSemEnvio(fluxo, 'COBRANCA_REMOVIDA');
});

test('CIT-80 CA5: GET DELETED fica nao_enviado com COBRANCA_REMOVIDA', TAG, async () => {
  const fluxo = await fluxoSuspensa({ asaas: criarAsaasFalso({ ...PAGAMENTO_OK, status: 'DELETED' }) });
  await esperarSemEnvio(fluxo, 'COBRANCA_REMOVIDA');
});

test('CIT-80 CA5: suspensão com conta cancelada fica nao_enviado com CONTA_CANCELADA', TAG, async () => {
  const fluxo = await fluxoSuspensa({ aposConsumir: () => atualizarConta('cancelada') });
  await esperarSemEnvio(fluxo, 'CONTA_CANCELADA');
});

test('CIT-80 CA5: reativação com conta cancelada fica nao_enviado com CONTA_CANCELADA', TAG, async () => {
  const stub = await novoStub();
  await semear({ estado: 'ativa' });
  await consumirReativada(await eventoReativada());
  await atualizarConta('cancelada');
  const linha = await envioDaChave(chaveReativada());
  await enviar(linha, stub, { asaas: criarAsaasFalso() });
  await esperarSemEnvio({ stub, linha }, 'CONTA_CANCELADA');
});

test('CIT-80 CA5: reativação com a conta suspensa de novo fica nao_enviado com CONTA_SUSPENSA', TAG, async () => {
  const stub = await novoStub();
  await semear({ estado: 'ativa' });
  await consumirReativada(await eventoReativada());
  await atualizarConta('suspensa', NOVA_SUSPENSA_EM);
  const linha = await envioDaChave(chaveReativada());
  await enviar(linha, stub, { asaas: criarAsaasFalso() });
  await esperarSemEnvio({ stub, linha }, 'CONTA_SUSPENSA');
});

test('CIT-80 CA5: conta que vira ativa durante o GET OVERDUE fica nao_enviado com CONTA_NAO_SUSPENSA (releitura)', TAG, async () => {
  const asaas = criarAsaasFalso(PAGAMENTO_OK, { aoChamar: () => atualizarConta('ativa') });
  const fluxo = await fluxoSuspensa({ asaas });
  assert.equal(asaas.total(), 1);
  await esperarSemEnvio(fluxo, 'CONTA_NAO_SUSPENSA');
});

test('CIT-80 CA5: e-mail do titular trocado durante o GET vai ao endereço relido', TAG, async () => {
  const novo = 'titular80-novo@exemplo.test';
  const asaas = criarAsaasFalso(PAGAMENTO_OK, {
    aoChamar: () => banco.admin.query('UPDATE conta_titular SET email = $2 WHERE id = $1', [CONTA, novo])
  });
  const { stub } = await fluxoSuspensa({ asaas });
  assert.equal(stub.mensagens.length, 1);
  assert.deepEqual(stub.mensagens[0].rcptTo, [novo]);
});

// --- CA6 ------------------------------------------------------------------

async function contratoRecusado(nome, evento, consumidor) {
  await semear();
  const eventoId = await gravarEvento(nome, evento);
  await assert.rejects(
    consumidor(eventoId),
    (erro) => erro instanceof UnrecoverableError
  );
  await semMarcaNemLinha();
}

const SUSPENSAS_INVALIDAS = [
  ['agregado do tipo pedido', { agregadoTipo: 'pedido', payload: payloadSuspensa() }],
  ['payload.contaId diferente do agregado', { payload: payloadSuspensa({ contaId: randomUUID() }) }],
  ['suspensaEm ausente', { payload: semChave(payloadSuspensa(), 'suspensaEm') }],
  ['suspensaEm que não é ISO', { payload: payloadSuspensa({ suspensaEm: 'ontem' }) }],
  ['suspensaEm ISO sem milissegundos', { payload: payloadSuspensa({ suspensaEm: '2026-12-01T03:00:00Z' }) }],
  ['suspensaEm ISO com fuso', { payload: payloadSuspensa({ suspensaEm: '2026-12-01T00:00:00-03:00' }) }],
  ['cobrancaAsaasId com caractere fora do padrão', { payload: payloadSuspensa({ cobrancaAsaasId: 'pay-80/x' }) }],
  ['cobrancaAsaasId vazio', { payload: payloadSuspensa({ cobrancaAsaasId: '' }) }],
  ['cobrancaAsaasId com 65 caracteres', { payload: payloadSuspensa({ cobrancaAsaasId: 'p'.repeat(65) }) }],
  ['cobrancaAsaasId ausente', { payload: semChave(payloadSuspensa(), 'cobrancaAsaasId') }]
];

for (const [rotulo, evento] of SUSPENSAS_INVALIDAS) {
  test(`CIT-80 CA6: conta_suspensa com ${rotulo} vira UnrecoverableError, sem marca e sem linha`, TAG, () => (
    contratoRecusado('conta_suspensa', evento, consumirSuspensa)
  ));
}

const REATIVADAS_INVALIDAS = [
  ['agregado do tipo pedido', { agregadoTipo: 'pedido', payload: payloadReativada() }],
  ['payload.contaId diferente do agregado', { payload: payloadReativada({ contaId: randomUUID() }) }],
  ['suspensaEm ausente', { payload: semChave(payloadReativada(), 'suspensaEm') }],
  ['suspensaEm ISO sem milissegundos', { payload: payloadReativada({ suspensaEm: '2026-12-01T03:00:00Z' }) }],
  ['suspensaEm ISO com fuso', { payload: payloadReativada({ suspensaEm: '2026-12-01T00:00:00-03:00' }) }]
];

for (const [rotulo, evento] of REATIVADAS_INVALIDAS) {
  test(`CIT-80 CA6: conta_reativada com ${rotulo} vira UnrecoverableError, sem marca e sem linha`, TAG, () => (
    contratoRecusado('conta_reativada', evento, consumirReativada)
  ));
}

test('CIT-80 CA6: conta_reativada com cobrancaAsaasId nulo é aceita (a 79a emite null)', TAG, async () => {
  await semear({ estado: 'ativa' });
  await consumirReativada(await eventoReativada({ payload: payloadReativada({ cobrancaAsaasId: null }) }));
  assert.equal((await envios()).length, 1);
});

// --- CA7 ------------------------------------------------------------------

const filasFalsas = () => ({ jobs: { add: async () => {}, addBulk: async () => {} }, alertas: { add: async () => {} } });

test('CIT-80 CA7: só com inadimplenciaHabilitado e sem filas, traz os 2 e-mails e nenhum inadimplencia_*', TAG, () => {
  const registro = consumidoresDoAmbiente({ inadimplenciaHabilitado: true, painelHabilitado: false });
  assert.deepEqual(registro.email_conta_suspensa.eventos, ['conta_suspensa']);
  assert.deepEqual(registro.email_conta_reativada.eventos, ['conta_reativada']);
  assert.equal(Object.hasOwn(registro, 'inadimplencia_vencida'), false);
  assert.equal(Object.hasOwn(registro, 'inadimplencia_paga'), false);
});

test('CIT-80 CA7: com filas traz os 2 e-mails e os 2 consumidores inadimplencia_*', TAG, () => {
  const registro = consumidoresDoAmbiente({ inadimplenciaHabilitado: true, painelHabilitado: false, filas: filasFalsas() });
  for (const nome of ['email_conta_suspensa', 'email_conta_reativada', 'inadimplencia_vencida', 'inadimplencia_paga']) {
    assert.equal(Object.hasOwn(registro, nome), true, nome);
  }
});

test('CIT-80 CA7: com a flag desligada nenhum dos 2 e-mails é registrado, mesmo com filas, painel e DNS', TAG, () => {
  const registro = consumidoresDoAmbiente({
    inadimplenciaHabilitado: false, painelHabilitado: true, dnsHabilitado: true, servicoEmailHabilitado: true, filas: filasFalsas()
  });
  assert.equal(Object.hasOwn(registro, 'email_conta_suspensa'), false);
  assert.equal(Object.hasOwn(registro, 'email_conta_reativada'), false);
});

test('CIT-80 CA7: com tudo desligado o retorno é o consumidoresPadrao', TAG, () => {
  assert.equal(consumidoresDoAmbiente({ inadimplenciaHabilitado: false, painelHabilitado: false }), consumidoresPadrao);
});

test('CIT-80 CA7: validarConsumidores aceita o registro completo', TAG, () => {
  const registro = consumidoresDoAmbiente({ inadimplenciaHabilitado: true, painelHabilitado: true, filas: filasFalsas() });
  assert.doesNotThrow(() => validarConsumidores(registro));
});

test('CIT-80 CA7: modelosPadrao e modelosForaDeProducao têm conta_suspensa e conta_reativada e passam em validarModelos', TAG, () => {
  for (const modelos of [modelosPadrao, modelosForaDeProducao]) {
    assert.equal(Object.hasOwn(modelos, 'conta_suspensa'), true);
    assert.equal(Object.hasOwn(modelos, 'conta_reativada'), true);
  }
  assert.doesNotThrow(() => validarModelos(modelosPadrao));
  assert.doesNotThrow(() => validarModelos(modelosForaDeProducao));
});

// --- CA8 ------------------------------------------------------------------

const ERRO_503 = () => new ErroAsaas('http_5xx', 503);

test('CIT-80 CA8: GET 503 na 1ª tentativa relança um erro recuperável, deixa a linha pendente e faz 1 GET', TAG, async () => {
  const { erro, stub, linha, asaas } = await fluxoSuspensa({
    asaas: criarAsaasFalso(ERRO_503()), tentativa: { feita: 0, maxima: 3 }, capturarErro: true
  });
  assert.ok(erro instanceof Error, 'o handler deveria relançar');
  assert.ok(!(erro instanceof UnrecoverableError));
  assert.equal(stub.mensagens.length, 0);
  assert.equal((await linhaDe(banco, linha.id)).estado, 'pendente');
  assert.equal(asaas.total(), 1);
});

test('CIT-80 CA8: GET 503 na última tentativa envia sem href e sem valor, com o vencimento da pendência, e faz 1 GET', TAG, async () => {
  const { stub, linha, asaas } = await fluxoSuspensa({ asaas: criarAsaasFalso(ERRO_503()), tentativa: { feita: 2, maxima: 3 } });
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
  assert.equal(stub.mensagens.length, 1);
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.equal(hrefs(html), 0);
  for (const corpo of [html, texto]) {
    assert.doesNotMatch(corpo, /R\$/);
    assert.ok(corpo.includes('20/11/2026'));
  }
  assert.equal(asaas.total(), 1);
});

test('CIT-80 CA8: GET 401 na 1ª tentativa também relança um erro recuperável, com a linha pendente e 1 GET', TAG, async () => {
  const { erro, stub, linha, asaas } = await fluxoSuspensa({
    asaas: criarAsaasFalso(new ErroAsaas('http_4xx', 401)), tentativa: { feita: 0, maxima: 3 }, capturarErro: true
  });
  assert.ok(erro instanceof Error, 'o handler deveria relançar');
  assert.ok(!(erro instanceof UnrecoverableError));
  assert.equal(stub.mensagens.length, 0);
  assert.equal((await linhaDe(banco, linha.id)).estado, 'pendente');
  assert.equal(asaas.total(), 1);
});

test('CIT-80 CA8: TypeError na última tentativa relança (não vira envio sem link), com a linha pendente e 1 GET', TAG, async () => {
  const { erro, stub, linha, asaas } = await fluxoSuspensa({
    asaas: criarAsaasFalso(new TypeError('resposta inesperada')), tentativa: { feita: 2, maxima: 3 }, capturarErro: true
  });
  assert.ok(erro instanceof TypeError, 'o handler deveria relançar o TypeError');
  assert.equal(stub.mensagens.length, 0);
  assert.equal((await linhaDe(banco, linha.id)).estado, 'pendente');
  assert.equal(asaas.total(), 1);
});

test('CIT-80 CA8: sem cliente Asaas envia sem href e sem valor já na 1ª tentativa, com consultaFalhou no log', TAG, async () => {
  const { stub, linha } = await fluxoSuspensa({ asaas: null, tentativa: { feita: 0, maxima: 3 } });
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
  assert.equal(stub.mensagens.length, 1);
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.equal(hrefs(html), 0);
  for (const corpo of [html, texto]) {
    assert.doesNotMatch(corpo, /R\$/);
    assert.ok(corpo.includes('20/11/2026'));
  }
  assert.ok(captura.linhas().some((l) => l.consultaFalhou === true));
});

test('CIT-80 CA8: GET 503 na última tentativa registra consultaFalhou true e statusOutro false no log', TAG, async () => {
  await fluxoSuspensa({ asaas: criarAsaasFalso(ERRO_503()), tentativa: { feita: 2, maxima: 3 } });
  const montada = captura.linhas().find((l) => l.consultaFalhou !== undefined);
  assert.equal(montada?.consultaFalhou, true);
  assert.equal(montada?.statusOutro, false);
});

test('CIT-80 CA8: GET REFUNDED envia sem href e sem valor, porque a conta segue suspensa', TAG, async () => {
  const { stub, linha } = await fluxoSuspensa({ asaas: criarAsaasFalso({ ...PAGAMENTO_OK, status: 'REFUNDED' }) });
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.equal(hrefs(html), 0);
  for (const corpo of [html, texto]) {
    assert.doesNotMatch(corpo, /R\$/);
    assert.ok(corpo.includes('20/11/2026'));
  }
});

// --- CA9 ------------------------------------------------------------------

const SEM_DADO_PESSOAL = ['@', 'asaas.com', '59,9'];

/** Cenários que cobrem as saídas do envio (CA1 a CA8) sob a mesma captura de log. */
async function cenariosDeLog() {
  await fluxoSuspensa();
  await reiniciarBanco();
  await fluxoSuspensa({ asaas: criarAsaasFalso({ ...PAGAMENTO_OK, status: 'RECEIVED' }) });
  await reiniciarBanco();
  await fluxoSuspensa({ asaas: criarAsaasFalso(ERRO_503()), tentativa: { feita: 2, maxima: 3 } });
  await reiniciarBanco();
  await fluxoSuspensa({ asaas: criarAsaasFalso(ERRO_503()), tentativa: { feita: 0, maxima: 3 }, capturarErro: true });
  await reiniciarBanco();
  await fluxoSuspensa({ asaas: criarAsaasFalso({ ...PAGAMENTO_OK, status: 'REFUNDED' }) });
  await reiniciarBanco();
  await fluxoReativada({ conta: { estado: 'ativa' } });
}

test('CIT-80 CA9: os logs têm pelo menos 1 linha com envioId e nenhuma com e-mail, URL da fatura ou valor', TAG, async () => {
  await cenariosDeLog();
  const linhas = captura.linhas();
  assert.ok(linhas.some((l) => l.envioId !== undefined), 'nenhuma linha de log com envioId');
  const texto = captura.texto();
  for (const proibido of SEM_DADO_PESSOAL) assert.ok(!texto.includes(proibido), `o log contém ${proibido}`);
});

test('CIT-80 CA9: GET REFUNDED registra statusOutro true no log', TAG, async () => {
  await fluxoSuspensa({ asaas: criarAsaasFalso({ ...PAGAMENTO_OK, status: 'REFUNDED' }) });
  assert.ok(captura.linhas().some((l) => l.statusOutro === true));
});

test('CIT-80 CA9: titular no domínio do pedido (maiúsculas à parte) é enviado e gera 1 warn com contaId', TAG, async () => {
  const { stub, linha } = await fluxoSuspensa({
    conta: { email: `contato@${DOMINIO}`, dominio: 'Exemplo-Cliente.com.br' }
  });
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
  assert.equal(stub.mensagens.length, 1);
  const avisos = captura.linhas().filter((l) => l.level === 40 && l.aviso === 'destinatario_no_dominio_suspenso');
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].contaId, CONTA);
  assert.ok(!captura.texto().includes('@'));
});

test('CIT-80 CA9: titular em domínio diferente do pedido não gera o warn', TAG, async () => {
  await fluxoSuspensa();
  assert.equal(captura.linhas().filter((l) => l.aviso === 'destinatario_no_dominio_suspenso').length, 0);
});

// --- CA10 -----------------------------------------------------------------

let stubAsaas;

async function pagamentoComInvoiceUrl(valor, { ausente = false } = {}) {
  stubAsaas ??= await criarStubAsaas();
  stubAsaas.limpar();
  const { invoiceUrl: _, ...semUrl } = PAGAMENTO_OK;
  stubAsaas.semearPagamento(ausente ? semUrl : { ...semUrl, invoiceUrl: valor });
  const cliente = criarClienteAsaas({ baseUrl: stubAsaas.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 1000 });
  return cliente.buscarPagamento(COBRANCA);
}

after(async () => {
  await stubAsaas?.fechar();
});

test('CIT-80 CA10: buscarPagamento devolve a invoiceUrl como veio', TAG, async () => {
  assert.equal((await pagamentoComInvoiceUrl(LINK)).invoiceUrl, LINK);
});

test('CIT-80 CA10: buscarPagamento devolve a invoiceUrl de exatamente 2048 caracteres', TAG, async () => {
  const url = `https://www.asaas.com/i/${'a'.repeat(2048 - 'https://www.asaas.com/i/'.length)}`;
  assert.equal(url.length, 2048);
  assert.equal((await pagamentoComInvoiceUrl(url)).invoiceUrl, url);
});

test('CIT-80 CA10: buscarPagamento devolve invoiceUrl null quando o campo falta, sem lançar', TAG, async () => {
  const pagamento = await pagamentoComInvoiceUrl(undefined, { ausente: true });
  assert.equal(pagamento.invoiceUrl, null);
  assert.equal(pagamento.status, 'OVERDUE');
});

test('CIT-80 CA10: buscarPagamento devolve invoiceUrl null quando o campo é o número 123, sem lançar', TAG, async () => {
  const pagamento = await pagamentoComInvoiceUrl(123);
  assert.equal(pagamento.invoiceUrl, null);
  assert.equal(pagamento.status, 'OVERDUE');
});

test('CIT-80 CA10: buscarPagamento devolve invoiceUrl null quando o texto tem 2049 caracteres, sem lançar', TAG, async () => {
  const url = `https://www.asaas.com/i/${'a'.repeat(2049 - 'https://www.asaas.com/i/'.length)}`;
  assert.equal(url.length, 2049);
  const pagamento = await pagamentoComInvoiceUrl(url);
  assert.equal(pagamento.invoiceUrl, null);
  assert.equal(pagamento.status, 'OVERDUE');
});
