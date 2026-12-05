// CIT-89, e-mail de cancelamento solicitado: `cancelamento_solicitado` →
// `email_cancelamento_solicitado` → enfileirador → handler `email_enviar` com `modelosPadrao`
// e SMTP real apontado ao stub. Banco temporário migrado, papel da aplicação; DATA
// decodificado (`decodificarQp`) antes das buscas. Só dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { criarLogger } from '../src/log.js';
import { consumidoresDoAmbiente, consumidoresPadrao, processarEvento } from '../src/eventos/consumidores.js';
import { enfileirarEmails } from '../src/email/enfileirador.js';
import { ehHtmlSeguro } from '../src/email/html.js';
import { modelosPadrao } from '../src/email/modelos/index.js';
import { ASSUNTO_CANCELAMENTO_SOLICITADO, cancelamentoSolicitado } from '../src/email/modelos/cancelamento.js';
import { criarHandlerEmail, solicitarEmail } from '../src/email/servico.js';
import { criarTransporte } from '../src/email/transporte.js';
import { criarCapturaDeLog, criarFilasTeste, decodificarQp, semearContaPainel, semearPedidoPainel } from './auxiliares.js';
import { REMETENTE, SENHA_SMTP } from './email-fixtures.js';
import { criarStubSmtp } from './stub-smtp.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-89' };
const EMAIL = 'titular@exemplo.com.br';
const COMENTARIO = 'Comentario-ficticio-do-titular';
const PROTOCOLO = 'CAN-20261201-7K3M9QX2';
const CONSUMIDOR = 'email_cancelamento_solicitado';
const FRASE_ENCERRAMENTO = 'Até 10/12/2026 tudo segue funcionando. Depois dessa data, o conteúdo das caixas fica disponível '
  + 'para exportação pelo prazo previsto nos Termos de Uso e então é apagado. O domínio continua sendo seu.';
const FRASE_REVER = 'Para rever o pedido, fale com comercial@citmail.com.br.';
const FRASE_NAO_FEZ = 'Se você não fez este pedido, escreva para comercial@citmail.com.br.';
const FRASE_RECEBIDO = `Recebemos seu pedido de cancelamento do CITMail. Protocolo: ${PROTOCOLO}.`;
const FRASE_DOMINIOS = 'A assinatura dos domínios segue até 05/03/2027.';
const TRUNCAR = 'TRUNCATE email_envio, solicitacao_cancelamento, conta_titular, evento_processado, evento, cliente CASCADE';
const consumidores = consumidoresDoAmbiente({ painelHabilitado: true });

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
  await banco.admin.query(TRUNCAR);
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'info', stream: captura.stream });
});

async function novoStub() {
  const stub = await criarStubSmtp();
  stubs.push(stub);
  return stub;
}

async function enviar(envioId, stub) {
  const transporte = criarTransporte({
    emailTransporte: 'smtp',
    smtpHost: stub.host,
    smtpPorta: stub.porta,
    smtpUsuario: 'usuario-ficticio',
    smtpSenha: SENHA_SMTP,
    smtpTimeoutMs: 3000,
    smtpRequireTls: false
  });
  try {
    const handler = criarHandlerEmail({ pool: banco.app, modelos: modelosPadrao, transporte, remetente: REMETENTE, log });
    await handler({ log }, { envioId, geracao: 1 });
  } finally {
    transporte.close();
  }
}

/** Conta com solicitação (motivo e comentário fictícios); com `dominios`, assinatura de domínios até 05/03/2027. */
async function semearSolicitacao({ email = EMAIL, motivo = 'outro', protocolo = PROTOCOLO, dominios = false } = {}) {
  const { contaId, clienteId } = await semearContaPainel(banco.admin, { email });
  const { rows: [{ id }] } = await banco.admin.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, comentario, encerra_em)
     VALUES ($1, $2, $3, $4, $5, '2026-12-10') RETURNING id`,
    [contaId, clienteId, protocolo, motivo, COMENTARIO]
  );
  if (dominios) {
    await semearPedidoPainel(banco.admin, {
      clienteId,
      assinaturas: [{ tipo: 'dominios', asaasId: 'sub_stub_dominios', estado: 'cancelamento_solicitado', encerraEm: '2027-03-05' }]
    });
  }
  return { contaId, clienteId, solicitacaoId: id };
}

async function gravarEvento({ contaId, agregadoTipo = 'conta_titular', payload }) {
  const id = randomUUID();
  await banco.admin.query(
    `INSERT INTO evento (id, nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload, request_id)
     VALUES ($1, 'cancelamento_solicitado', 1, $2, $3, $4, $5::jsonb, 'req-ficticio-cit89')`,
    [id, agregadoTipo, contaId, `cancelamento_solicitado-${id}`, JSON.stringify(payload)]
  );
  return id;
}

const payloadDe = ({ contaId, solicitacaoId }) => ({
  contaId, solicitacaoId, assinaturaIds: [randomUUID()], protocolo: PROTOCOLO, encerraEm: '2026-12-10'
});

const consumir = (eventoId) => processarEvento({
  pool: banco.app, consumidor: CONSUMIDOR, tratar: consumidores[CONSUMIDOR].tratar, log
}, { eventoId });

const envios = async () => (await banco.admin.query('SELECT * FROM email_envio ORDER BY criado_em, id')).rows;
const marcas = async () => (await banco.admin.query(
  'SELECT 1 FROM evento_processado WHERE consumidor = $1', [CONSUMIDOR]
)).rowCount;

/** Solicitação semeada + evento + consumidor: devolve a linha de `email_envio`. */
async function pedirEmail(opcoes) {
  const semeado = await semearSolicitacao(opcoes);
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadDe(semeado) });
  await consumir(eventoId);
  const [linha] = await envios();
  return { ...semeado, eventoId, linha };
}

const ESCAPES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const desescapar = (valor) => valor.replace(/&(amp|lt|gt|quot|#39);/g, (e) => ESCAPES[e]);

/** Assunto, texto e HTML (desescapado) da mensagem, e o DATA bruto. */
function lerMensagem(mensagem) {
  const lida = decodificarQp(mensagem.data);
  return { assunto: lida.assunto, texto: lida.texto, html: desescapar(lida.html), bruto: mensagem.data };
}

function semDadoPrivado(m, ...extras) {
  for (const parte of [m.bruto, m.texto, m.html]) {
    for (const proibido of [COMENTARIO, 'encerrou_atividade', ...extras]) assert.ok(!parte.includes(proibido), proibido);
    assert.doesNotMatch(parte, /motivo/i);
  }
}

test('CIT-89 CA1/CA3: o evento gera 1 e-mail ao titular com protocolo, data, destino dos dados e contato, sem comentário nem motivo', TAG, async (t) => {
  const stub = await novoStub();
  const aux = criarFilasTeste();
  t.after(aux.fechar);
  const { solicitacaoId, contaId, eventoId, linha } = await pedirEmail();
  assert.equal(linha.modelo, 'cancelamento_solicitado');
  assert.equal(linha.chave_idempotencia, `cancelamento_solicitado-${solicitacaoId}`);
  assert.equal(linha.evento_id, eventoId);
  assert.deepStrictEqual(linha.refs, { solicitacaoId, contaId });

  await enfileirarEmails({ pool: banco.app, filas: aux.filas, log });
  const jobs = await aux.filas.jobs.getJobs(['waiting', 'delayed', 'prioritized', 'paused']);
  assert.equal(jobs.length, 1);
  assert.deepStrictEqual(jobs[0].data, { envioId: linha.id, geracao: 1 });
  await enviar(jobs[0].data.envioId, stub);

  const [gravada, ...outras] = await envios();
  assert.equal(outras.length, 0);
  assert.equal(gravada.estado, 'enviado');
  assert.equal(gravada.destinatario_mascarado, 't***@exemplo.com.br');
  assert.equal(stub.mensagens.length, 1);
  assert.deepStrictEqual(stub.mensagens[0].rcptTo, [EMAIL]);
  const m = lerMensagem(stub.mensagens[0]);
  assert.equal(m.assunto, ASSUNTO_CANCELAMENTO_SOLICITADO);
  assert.equal(m.assunto, 'Recebemos seu pedido de cancelamento do CITMail');
  for (const [nome, corpo] of [['texto', m.texto], ['html', m.html]]) {
    for (const frase of ['Olá.', FRASE_RECEBIDO, PROTOCOLO, FRASE_ENCERRAMENTO, FRASE_REVER, FRASE_NAO_FEZ, 'Equipe CITMail']) {
      assert.ok(corpo.includes(frase), `${nome}: ${frase}`);
    }
    for (const proibido of ['A assinatura dos domínios', 'fiscais', 'cobrança']) assert.ok(!corpo.includes(proibido), `${nome}: ${proibido}`);
  }
  semDadoPrivado(m);
  assert.ok(!captura.texto().includes(COMENTARIO), 'log sem o comentário');
  assert.ok(!captura.texto().includes(EMAIL), 'log sem o e-mail em claro');
  assert.ok(captura.linhas().some((l) => l.msg === 'e-mail de cancelamento solicitado pedido'
    && l.solicitacaoId === solicitacaoId && l.contaId === contaId && l.criado === true));
});

test('CIT-89 CA1: com assinatura de domínios, a linha da data dos domínios nas duas partes', TAG, async () => {
  const stub = await novoStub();
  const { linha } = await pedirEmail({ dominios: true });
  await enviar(linha.id, stub);
  assert.equal(stub.mensagens.length, 1);
  const m = lerMensagem(stub.mensagens[0]);
  for (const corpo of [m.texto, m.html]) {
    assert.ok(corpo.includes(FRASE_DOMINIOS), 'frase dos domínios');
    assert.ok(corpo.includes(FRASE_ENCERRAMENTO), 'data das contas');
  }
  assert.equal((await envios())[0].estado, 'enviado');
});

test('CIT-89 CA1: solicitação efetivada antes do envio também envia', TAG, async () => {
  const stub = await novoStub();
  const { solicitacaoId, linha } = await pedirEmail();
  await banco.admin.query("UPDATE solicitacao_cancelamento SET estado = 'efetivada' WHERE id = $1", [solicitacaoId]);
  await enviar(linha.id, stub);
  assert.equal(stub.mensagens.length, 1);
  const m = lerMensagem(stub.mensagens[0]);
  for (const corpo of [m.texto, m.html]) {
    assert.ok(corpo.includes(PROTOCOLO), 'protocolo');
    assert.ok(corpo.includes(FRASE_ENCERRAMENTO), 'data de encerramento');
  }
  assert.equal((await envios())[0].estado, 'enviado');
});

async function semEnvio(ajuste) {
  const stub = await novoStub();
  const semeado = await pedirEmail();
  await ajuste(semeado);
  await enviar(semeado.linha.id, stub);
  const [gravada] = await envios();
  assert.equal(gravada.estado, 'nao_enviado');
  assert.equal(stub.mensagens.length, 0);
  return gravada.erro_codigo;
}

test('CIT-89 CA1: e-mail da conta inválido → SEM_DESTINATARIO, sem mensagem', TAG, async () => {
  const codigo = await semEnvio(({ contaId }) => banco.admin.query(
    "UPDATE conta_titular SET email = 'a@exemplo.com.br,b@exemplo.com.br' WHERE id = $1", [contaId]
  ));
  assert.equal(codigo, 'SEM_DESTINATARIO');
});

test('CIT-89 CA1: solicitacaoId inexistente nos refs → SEM_SOLICITACAO, sem mensagem', TAG, async () => {
  const codigo = await semEnvio(({ linha, contaId }) => banco.admin.query(
    'UPDATE email_envio SET refs = $2::jsonb WHERE id = $1', [linha.id, JSON.stringify({ solicitacaoId: randomUUID(), contaId })]
  ));
  assert.equal(codigo, 'SEM_SOLICITACAO');
});

test('CIT-89 CA1: contaId dos refs de outra conta → SEM_SOLICITACAO, sem mensagem', TAG, async () => {
  const codigo = await semEnvio(async ({ linha, solicitacaoId }) => {
    const outra = (await semearContaPainel(banco.admin, { email: 'outra@exemplo.com.br' })).contaId;
    await banco.admin.query(
      'UPDATE email_envio SET refs = $2::jsonb WHERE id = $1', [linha.id, JSON.stringify({ solicitacaoId, contaId: outra })]
    );
  });
  assert.equal(codigo, 'SEM_SOLICITACAO');
});

test('CIT-89 CA1: refs fora do formato → SEM_SOLICITACAO sem consultar o banco', TAG, async () => {
  const pool = { query: () => assert.fail('não deveria consultar') };
  for (const refs of [undefined, { solicitacaoId: 'x', contaId: randomUUID() }, { solicitacaoId: randomUUID(), contaId: 'x' }]) {
    assert.deepStrictEqual(await cancelamentoSolicitado.carregar(pool, refs), { semEnvio: 'SEM_SOLICITACAO' });
  }
});

test('CIT-89 CA1: o consumidor recusa evento fora do contrato com UnrecoverableError, sem marca nem linha', TAG, async () => {
  const semeado = await semearSolicitacao();
  const outraConta = (await semearContaPainel(banco.admin, { email: 'outra@exemplo.com.br' })).contaId;
  const base = payloadDe(semeado);
  const casos = [
    ['agregado pedido', { contaId: semeado.contaId, agregadoTipo: 'pedido', payload: base }],
    ['agregado_id fora de UUID', { contaId: 'conta-ficticia', payload: { ...base, contaId: 'conta-ficticia' } }],
    ['contaId divergente', { contaId: semeado.contaId, payload: { ...base, contaId: outraConta } }],
    ['solicitacaoId inválido', { contaId: semeado.contaId, payload: { ...base, solicitacaoId: 'x' } }]
  ];
  for (const [caso, dados] of casos) {
    await assert.rejects(consumir(await gravarEvento(dados)), UnrecoverableError, caso);
  }
  assert.equal(await marcas(), 0);
  assert.equal((await envios()).length, 0);
});

test('CIT-89 CA2: evento duplicado, reemitido ou job repetido → 1 linha e 1 mensagem', TAG, async () => {
  const stub = await novoStub();
  const semeado = await pedirEmail();
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'info', stream: captura.stream });
  await consumir(semeado.eventoId);
  assert.equal(await marcas(), 1);
  assert.equal((await envios()).length, 1);
  assert.ok(captura.linhas().some((l) => l.msg === 'evento já processado' && l.consumidor === CONSUMIDOR));

  // Outro evento da mesma solicitação: marca nova, mesma chave, sem 2º envio.
  await consumir(await gravarEvento({ contaId: semeado.contaId, payload: payloadDe(semeado) }));
  assert.equal(await marcas(), 2);
  assert.equal((await envios()).length, 1);

  const outroEvento = await gravarEvento({ contaId: semeado.contaId, payload: payloadDe(semeado) });
  const cliente = await banco.app.connect();
  try {
    const repetido = await solicitarEmail(cliente, {
      eventoId: outroEvento,
      chaveIdempotencia: `cancelamento_solicitado-${semeado.solicitacaoId}`,
      modelo: 'cancelamento_solicitado',
      refs: { solicitacaoId: semeado.solicitacaoId, contaId: semeado.contaId }
    }, modelosPadrao);
    assert.equal(repetido.criado, false);
    assert.equal(repetido.id, semeado.linha.id);
  } finally {
    cliente.release();
  }
  assert.equal((await envios()).length, 1);

  await enviar(semeado.linha.id, stub);
  await enviar(semeado.linha.id, stub);
  assert.equal(stub.mensagens.length, 1);
  assert.equal((await envios())[0].estado, 'enviado');
});

test('CIT-89 CA3: motivo distintivo e comentário não saem no e-mail nem no log', TAG, async () => {
  const stub = await novoStub();
  const { linha } = await pedirEmail({ motivo: 'encerrou_atividade' });
  await enviar(linha.id, stub);
  assert.equal(stub.mensagens.length, 1);
  semDadoPrivado(lerMensagem(stub.mensagens[0]));
  assert.ok(!captura.texto().includes(COMENTARIO) && !captura.texto().includes('encerrou_atividade'));
  assert.ok(!captura.texto().includes(EMAIL));
});

test('CIT-89: o html do modelo é seguro e omite a linha dos domínios sem data', TAG, () => {
  const v = { protocolo: PROTOCOLO, encerraEm: '10/12/2026', dominiosEncerraEm: null };
  const corpo = cancelamentoSolicitado.html(v);
  assert.ok(ehHtmlSeguro(corpo));
  assert.ok(!corpo.toString().includes('domínios segue'));
  assert.ok(!cancelamentoSolicitado.texto(v).includes('domínios segue'));
});

test('CIT-89 CA4: consumidoresDoAmbiente registra email_cancelamento_solicitado só com a flag, com e sem filas', TAG, () => {
  const filas = { alertas: { add: async () => {} } };
  for (const registro of [consumidores, consumidoresDoAmbiente({ painelHabilitado: true, filas })]) {
    assert.ok(Object.hasOwn(registro, CONSUMIDOR));
    assert.deepStrictEqual(registro[CONSUMIDOR].eventos, ['cancelamento_solicitado']);
  }
  const desligada = consumidoresDoAmbiente({ painelHabilitado: false, filas });
  assert.equal(desligada, consumidoresPadrao);
  assert.ok(!Object.hasOwn(desligada, CONSUMIDOR));
  assert.ok(!Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: false }), CONSUMIDOR));
  assert.ok(Object.hasOwn(modelosPadrao, 'cancelamento_solicitado'));
});
