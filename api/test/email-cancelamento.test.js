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
import {
  ASSUNTO_CANCELAMENTO_SOLICITADO, cancelamentoSolicitado, ErroRegistroPendente, MARGEM_REGISTRO_MS
} from '../src/email/modelos/cancelamento.js';
import { criarHandlerEmail, solicitarEmail } from '../src/email/servico.js';
import { criarTransporte } from '../src/email/transporte.js';
import { criarCapturaDeLog, criarFilasTeste, decodificarQp, semearContaPainel, semearPedidoPainel } from './auxiliares.js';
import { REMETENTE, SENHA_SMTP } from './email-fixtures.js';
import { criarStubSmtp } from './stub-smtp.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-89' };
const TAG289 = { tag: '@CIT-289' };
const EMAIL = 'titular@exemplo.com.br';
const COMENTARIO = 'Comentario-ficticio-do-titular';
const PROTOCOLO = 'CAN-20261201-7K3M9QX2';
const CONSUMIDOR = 'email_cancelamento_solicitado';
const DEPOIS_DA_DATA = 'Depois dessa data, o conteúdo das caixas fica disponível para exportação por 30 dias e então é apagado. Dados de cobrança e fiscais (nome, CPF/CNPJ e faturas) são guardados por 5 anos, como exige a lei. O domínio continua sendo seu.';
let FRASE_ENCERRAMENTO;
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

// Datas relativas ao hoje do banco (America/Sao_Paulo): a data calculada some do futuro com o tempo.
const datas = {};

before(async () => {
  banco = await criarBancoWebhook();
  const { rows: [d] } = await banco.admin.query(
    `SELECT to_char(x + 9, 'YYYY-MM-DD') AS mais9, to_char(x + 9, 'DD/MM/YYYY') AS mais9_br,
            to_char(x - 3, 'YYYY-MM-DD') AS menos3, to_char(x - 3, 'DD/MM/YYYY') AS menos3_br
       FROM (SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date AS x) t`
  );
  Object.assign(datas, d);
  FRASE_ATE_10 = `Até ${d.mais9_br} tudo segue funcionando.`;
  FRASE_ENCERRAMENTO = `${FRASE_ATE_10} ${DEPOIS_DA_DATA}`;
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
async function semearSolicitacao({ email = EMAIL, motivo = 'outro', protocolo = PROTOCOLO, dominios = false, semData = false, encerraEm = datas.mais9, recuo = '0 seconds' } = {}) {
  const { contaId, clienteId } = await semearContaPainel(banco.admin, { email });
  const { rows: [{ id }] } = await banco.admin.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, comentario, encerra_em, solicitado_em)
     VALUES ($1, $2, $3, $4, $5, $6::date, now() - $7::interval) RETURNING id`,
    [contaId, clienteId, protocolo, motivo, COMENTARIO, semData ? null : encerraEm, recuo]
  );
  if (dominios) {
    await semearPedidoPainel(banco.admin, {
      clienteId,
      assinaturas: [{ tipo: 'dominios', asaasId: 'sub_stub_dominios', estado: 'cancelamento_solicitado', encerraEm: '2027-03-05' }]
    });
  }
  return { contaId, clienteId, solicitacaoId: id, encerraEm };
}

async function gravarEvento({ contaId, agregadoTipo = 'conta_titular', payload, nome = 'cancelamento_solicitado' }) {
  const id = randomUUID();
  await banco.admin.query(
    `INSERT INTO evento (id, nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload, request_id)
     VALUES ($1, $6, 1, $2, $3, $4, $5::jsonb, 'req-ficticio-cit89')`,
    [id, agregadoTipo, contaId, `${nome}-${id}`, JSON.stringify(payload), nome]
  );
  return id;
}

const payloadDe = ({ contaId, solicitacaoId }) => ({
  contaId, solicitacaoId, assinaturaIds: [randomUUID()], protocolo: PROTOCOLO, encerraEm: datas.mais9
});

const consumir = (eventoId, consumidor = CONSUMIDOR) => processarEvento({
  pool: banco.app, consumidor, tratar: consumidores[consumidor].tratar, log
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
    for (const proibido of ['A assinatura dos domínios']) assert.ok(!corpo.includes(proibido), `${nome}: ${proibido}`);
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
  await banco.admin.query("UPDATE solicitacao_cancelamento SET estado = 'efetivada', efetivada_em = now() WHERE id = $1", [solicitacaoId]);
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
  assert.deepStrictEqual(Object.keys(desligada), [...Object.keys(consumidoresPadrao), 'alerta_exclusao_aprovada', 'alerta_estorno']);
  assert.ok(!Object.hasOwn(desligada, CONSUMIDOR));
  assert.ok(!Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: false }), CONSUMIDOR));
  assert.ok(Object.hasOwn(modelosPadrao, 'cancelamento_solicitado'));
});

// ---------------------------------------------------------------------------
// CIT-289 CA7: e-mail do registro sem data; CA2: e-mail novo com a data calculada
// ---------------------------------------------------------------------------

const CONSUMIDOR_DATA = 'email_cancelamento_data';
const FRASE_SEM_DATA = 'A data de encerramento será informada por e-mail.';
let FRASE_ATE_10;

const payloadSemData = ({ contaId, solicitacaoId }) => ({
  contaId, solicitacaoId, assinaturaIds: [randomUUID()], protocolo: PROTOCOLO, dataPendente: true
});

const payloadData = ({ contaId, solicitacaoId }) => ({ contaId, solicitacaoId, protocolo: PROTOCOLO, encerraEm: datas.mais9 });

/** Solicitação sem data + evento sem `encerraEm` + consumidor do registro: devolve a linha de `email_envio`. */
async function pedirEmailSemData(opcoes) {
  const semeado = await semearSolicitacao({ ...opcoes, semData: true });
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadSemData(semeado) });
  await consumir(eventoId);
  const [linha] = await envios();
  return { ...semeado, eventoId, linha };
}

/** Evento `cancelamento_data_calculada` + consumidor `email_cancelamento_data`: devolve a linha criada. */
async function pedirEmailData(semeado) {
  const eventoId = await gravarEvento({ nome: 'cancelamento_data_calculada', contaId: semeado.contaId, payload: payloadData(semeado) });
  await consumir(eventoId, CONSUMIDOR_DATA);
  return { eventoId, linha: (await envios()).find((e) => e.modelo === 'cancelamento_data_calculada') };
}

test('CIT-289 CA7: o modelo cancelamento_solicitado está na versão 2', TAG289, () => {
  assert.equal(modelosPadrao.cancelamento_solicitado.versao, 3);
  assert.equal(cancelamentoSolicitado.versao, 3);
});

test('CIT-289 CA7: solicitação sem data → e-mail com "A data de encerramento será informada por e-mail.", sem "null" nem data', TAG289, async () => {
  const stub = await novoStub();
  const { linha } = await pedirEmailSemData();
  assert.equal(linha.modelo, 'cancelamento_solicitado');
  assert.equal(linha.versao_modelo, 3);
  await enviar(linha.id, stub);
  assert.equal(stub.mensagens.length, 1);
  assert.equal((await envios())[0].estado, 'enviado');
  const m = lerMensagem(stub.mensagens[0]);
  for (const [nome, corpo] of [['texto', m.texto], ['html', m.html]]) {
    assert.ok(corpo.includes(FRASE_SEM_DATA), `${nome}: frase sem data`);
    assert.ok(corpo.includes(PROTOCOLO), `${nome}: protocolo`);
    assert.ok(corpo.includes('Depois dessa data, o conteúdo das caixas fica disponível'), `${nome}: destino dos dados`);
    assert.ok(corpo.includes('O domínio continua sendo seu.'), `${nome}: domínio`);
    for (const proibido of ['null', 'undefined', 'Até null', 'Até undefined']) assert.ok(!corpo.includes(proibido), `${nome}: ${proibido}`);
    assert.doesNotMatch(corpo, /Até \d{2}\/\d{2}\/\d{4}/, `${nome}: sem data`);
  }
  for (const parte of [m.bruto, m.texto, m.html]) assert.ok(!parte.includes('null'));
  semDadoPrivado(m);
});

test('CIT-289 CA7: com data o texto da CIT-89 não muda (frase de encerramento e sem a frase de data pendente)', TAG289, async () => {
  const stub = await novoStub();
  const { linha } = await pedirEmail();
  await enviar(linha.id, stub);
  const m = lerMensagem(stub.mensagens[0]);
  for (const corpo of [m.texto, m.html]) {
    assert.ok(corpo.includes(FRASE_ENCERRAMENTO));
    assert.ok(!corpo.includes(FRASE_SEM_DATA));
  }
});

test('CIT-289 CA7: o html e o texto do modelo sem data são seguros e sem "null"', TAG289, () => {
  const v = { protocolo: PROTOCOLO, encerraEm: null, dominiosEncerraEm: null };
  const corpo = cancelamentoSolicitado.html(v);
  assert.ok(ehHtmlSeguro(corpo));
  for (const parte of [corpo.toString(), cancelamentoSolicitado.texto(v)]) {
    assert.ok(parte.includes(FRASE_SEM_DATA));
    assert.ok(!parte.includes('null'));
  }
});

test('CIT-289 CA2: o evento cancelamento_data_calculada gera 1 e-mail novo com a data, o protocolo e o contato, sem comentário nem motivo', TAG289, async () => {
  const stub = await novoStub();
  const semeado = await semearSolicitacao({ encerraEm: datas.mais9 });
  const { linha, eventoId } = await pedirEmailData(semeado);
  assert.equal(linha.modelo, 'cancelamento_data_calculada');
  assert.equal(linha.versao_modelo, 2);
  assert.equal(linha.chave_idempotencia, `cancelamento_data_calculada-${semeado.solicitacaoId}`);
  assert.equal(linha.evento_id, eventoId);
  assert.deepStrictEqual(linha.refs, { solicitacaoId: semeado.solicitacaoId, contaId: semeado.contaId });

  await enviar(linha.id, stub);
  assert.equal(stub.mensagens.length, 1);
  assert.deepStrictEqual(stub.mensagens[0].rcptTo, [EMAIL]);
  const m = lerMensagem(stub.mensagens[0]);
  assert.equal(m.assunto, 'A data de encerramento do seu CITMail');
  for (const [nome, corpo] of [['texto', m.texto], ['html', m.html]]) {
    for (const frase of [FRASE_ATE_10, PROTOCOLO, FRASE_REVER, 'Equipe CITMail']) assert.ok(corpo.includes(frase), `${nome}: ${frase}`);
    assert.ok(!corpo.includes('null'), `${nome}: null`);
  }
  semDadoPrivado(m);
  assert.ok(!captura.texto().includes(COMENTARIO));
  assert.ok(!captura.texto().includes(EMAIL));
  assert.equal((await envios())[0].estado, 'enviado');
});

test('CIT-289 CA2: a data dos domínios aparece no e-mail novo quando há assinatura de domínios', TAG289, async () => {
  const stub = await novoStub();
  const semeado = await semearSolicitacao({ encerraEm: datas.mais9, dominios: true });
  const { linha } = await pedirEmailData(semeado);
  await enviar(linha.id, stub);
  const m = lerMensagem(stub.mensagens[0]);
  for (const corpo of [m.texto, m.html]) {
    assert.ok(corpo.includes(FRASE_DOMINIOS), 'frase dos domínios');
    assert.ok(corpo.includes(FRASE_ATE_10), 'data das contas');
  }
});

/** Dá ao e-mail do registro o estado e o `enviado_em` pedidos, relativo ao `ocorrido_em` do evento da data. */
async function marcarRegistro(solicitacaoId, estado, deslocamento) {
  await banco.admin.query(
    `UPDATE email_envio r SET estado = $3, enviado_em = CASE WHEN $3 = 'enviado' THEN e.ocorrido_em + $4::interval END,
            erro_codigo = CASE WHEN $3 = 'falhou' THEN 'ESOCKET' END
       FROM email_envio d JOIN evento e ON e.id = d.evento_id
      WHERE d.chave_idempotencia = $2 AND r.chave_idempotencia = $1`,
    [`cancelamento_solicitado-${solicitacaoId}`, `cancelamento_data_calculada-${solicitacaoId}`, estado, deslocamento]
  );
}

/** Registro sem data (e-mail do registro criado), data calculada depois e e-mail da data pedido. */
async function registroEDataCalculada() {
  const registro = await pedirEmailSemData();
  await banco.admin.query('UPDATE solicitacao_cancelamento SET encerra_em = $2::date WHERE id = $1', [registro.solicitacaoId, datas.mais9]);
  const { linha: novo } = await pedirEmailData({ ...registro, encerraEm: datas.mais9 });
  assert.notEqual(novo.id, registro.linha.id);
  return { registro, novo };
}

test('CIT-289 CA2: e-mail do registro ainda pendente → o da data lança ErroRegistroPendente (nova tentativa), sem mensagem e ainda pendente; o do registro sai com a data', TAG289, async () => {
  const stub = await novoStub();
  const { registro, novo } = await registroEDataCalculada();
  const refs = { solicitacaoId: registro.solicitacaoId, contaId: registro.contaId };
  await assert.rejects(modelosPadrao.cancelamento_data_calculada.carregar(banco.app, refs), ErroRegistroPendente);
  await assert.rejects(enviar(novo.id, stub), (erro) => erro.name === 'ErroRegistroPendente');
  assert.equal(stub.mensagens.length, 0);
  assert.equal((await envios()).find((e) => e.id === novo.id).estado, 'pendente');

  await enviar(registro.linha.id, stub);
  assert.equal(stub.mensagens.length, 1);
  const m = lerMensagem(stub.mensagens[0]);
  for (const corpo of [m.texto, m.html]) {
    assert.ok(corpo.includes(FRASE_ATE_10), 'o do registro leva a data lida no envio');
    assert.ok(!corpo.includes(FRASE_SEM_DATA));
  }
});

test('CIT-289 CA2: registro enviado depois do cálculo mais a margem → o da data sai nao_enviado DATA_NO_REGISTRO', TAG289, async () => {
  const stub = await novoStub();
  const { registro, novo } = await registroEDataCalculada();
  await marcarRegistro(registro.solicitacaoId, 'enviado', `${MARGEM_REGISTRO_MS / 1000 + 60} seconds`);
  await enviar(novo.id, stub);
  const depois = (await envios()).find((e) => e.id === novo.id);
  assert.equal(depois.estado, 'nao_enviado');
  assert.equal(depois.erro_codigo, 'DATA_NO_REGISTRO');
  assert.equal(stub.mensagens.length, 0);
});

test('CIT-289 CA2: registro enviado antes do cálculo → o da data envia', TAG289, async () => {
  const stub = await novoStub();
  const { registro, novo } = await registroEDataCalculada();
  await marcarRegistro(registro.solicitacaoId, 'enviado', '-1 minute');
  await enviar(novo.id, stub);
  assert.equal(stub.mensagens.length, 1);
  assert.ok(lerMensagem(stub.mensagens[0]).texto.includes(FRASE_ATE_10));
  assert.equal((await envios()).find((e) => e.id === novo.id).estado, 'enviado');
});

test('CIT-289 CA2: registro enviado dentro da margem depois do cálculo (podia ter sido montado sem a data) → o da data envia', TAG289, async () => {
  const stub = await novoStub();
  const { registro, novo } = await registroEDataCalculada();
  await marcarRegistro(registro.solicitacaoId, 'enviado', `${MARGEM_REGISTRO_MS / 1000 - 60} seconds`);
  await enviar(novo.id, stub);
  assert.equal(stub.mensagens.length, 1);
  assert.equal((await envios()).find((e) => e.id === novo.id).estado, 'enviado');
});

test('CIT-289 CA2: registro falhou → o da data envia', TAG289, async () => {
  const stub = await novoStub();
  const { registro, novo } = await registroEDataCalculada();
  await marcarRegistro(registro.solicitacaoId, 'falhou', '0 seconds');
  await enviar(novo.id, stub);
  assert.equal(stub.mensagens.length, 1);
  assert.equal((await envios()).find((e) => e.id === novo.id).estado, 'enviado');
});

test('CIT-289 CA2: registro nao_enviado → o da data envia', TAG289, async () => {
  const stub = await novoStub();
  const { registro, novo } = await registroEDataCalculada();
  await marcarRegistro(registro.solicitacaoId, 'nao_enviado', '0 seconds');
  await enviar(novo.id, stub);
  assert.equal(stub.mensagens.length, 1);
});

test('CIT-289 CA2: registro já enviado sem data → o novo envia com a data', TAG289, async () => {
  const stub = await novoStub();
  const registro = await pedirEmailSemData();
  await enviar(registro.linha.id, stub);
  assert.ok(lerMensagem(stub.mensagens[0]).texto.includes(FRASE_SEM_DATA));
  await banco.admin.query('UPDATE solicitacao_cancelamento SET encerra_em = $2::date WHERE id = $1', [registro.solicitacaoId, datas.mais9]);
  const { linha: novo } = await pedirEmailData({ ...registro, encerraEm: datas.mais9 });
  await enviar(novo.id, stub);
  assert.equal(stub.mensagens.length, 2);
  assert.ok(lerMensagem(stub.mensagens[1]).texto.includes(FRASE_ATE_10));
  assert.equal((await envios()).find((e) => e.id === novo.id).estado, 'enviado');
});

test('CIT-289 CA2: data já passada no envio e igual ao dia do pedido → "Seu cancelamento vale a partir de DD/MM/AAAA, o dia do seu pedido." no html e no texto', TAG289, async () => {
  const stub = await novoStub();
  const semeado = await semearSolicitacao({ encerraEm: datas.menos3, recuo: '3 days' });
  const { linha } = await pedirEmailData(semeado);
  await enviar(linha.id, stub);
  const m = lerMensagem(stub.mensagens[0]);
  for (const [nome, corpo] of [['texto', m.texto], ['html', m.html]]) {
    assert.ok(corpo.includes(`Seu cancelamento vale a partir de ${datas.menos3_br}, o dia do seu pedido.`), `${nome}: frase`);
    assert.ok(!corpo.includes('tudo segue funcionando'), `${nome}: sem o "Até ..."`);
    assert.ok(!corpo.includes('null'), `${nome}: null`);
    assert.ok(corpo.includes('Depois dessa data, o conteúdo das caixas fica disponível'), `${nome}: destino dos dados`);
  }
});

test('CIT-289 CA2: data já passada no envio e de outro dia que o pedido → "Seu cancelamento vale a partir de DD/MM/AAAA." sem "o dia do seu pedido"', TAG289, async () => {
  const stub = await novoStub();
  const semeado = await semearSolicitacao({ encerraEm: datas.menos3, recuo: '5 days' });
  const { linha } = await pedirEmailData(semeado);
  await enviar(linha.id, stub);
  const m = lerMensagem(stub.mensagens[0]);
  for (const [nome, corpo] of [['texto', m.texto], ['html', m.html]]) {
    assert.ok(corpo.includes(`Seu cancelamento vale a partir de ${datas.menos3_br}. `), `${nome}: frase`);
    assert.ok(!corpo.includes('o dia do seu pedido'), `${nome}: sem "o dia do seu pedido"`);
    assert.ok(!corpo.includes('tudo segue funcionando'), `${nome}: sem o "Até ..."`);
  }
});

test('CIT-289 CA7: o modelo cancelamento_data_calculada sem data no banco → SEM_DATA, sem mensagem', TAG289, async () => {
  const stub = await novoStub();
  const semeado = await semearSolicitacao({ semData: true });
  const { linha } = await pedirEmailData(semeado);
  await enviar(linha.id, stub);
  const [gravada] = (await envios()).filter((e) => e.id === linha.id);
  assert.equal(gravada.estado, 'nao_enviado');
  assert.equal(gravada.erro_codigo, 'SEM_DATA');
  assert.equal(stub.mensagens.length, 0);
});

test('CIT-289 CA7: o modelo cancelamento_data_calculada com refs fora do formato → SEM_SOLICITACAO sem consultar o banco', TAG289, async () => {
  const pool = { query: () => assert.fail('não deveria consultar') };
  const modelo = modelosPadrao.cancelamento_data_calculada;
  for (const refs of [undefined, { solicitacaoId: 'x', contaId: randomUUID() }, { solicitacaoId: randomUUID(), contaId: 'x' }]) {
    assert.deepStrictEqual(await modelo.carregar(pool, refs), { semEnvio: 'SEM_SOLICITACAO' });
  }
});

test('CIT-289 CA2: o consumidor email_cancelamento_data recusa evento fora do contrato, sem marca nem linha', TAG289, async () => {
  const semeado = await semearSolicitacao();
  const outraConta = (await semearContaPainel(banco.admin, { email: 'outra@exemplo.com.br' })).contaId;
  const base = payloadData(semeado);
  const casos = [
    ['agregado pedido', { contaId: semeado.contaId, agregadoTipo: 'pedido', payload: base }],
    ['contaId divergente', { contaId: semeado.contaId, payload: { ...base, contaId: outraConta } }],
    ['solicitacaoId inválido', { contaId: semeado.contaId, payload: { ...base, solicitacaoId: 'x' } }]
  ];
  for (const [caso, dados] of casos) {
    await assert.rejects(consumir(await gravarEvento({ nome: 'cancelamento_data_calculada', ...dados }), CONSUMIDOR_DATA), UnrecoverableError, caso);
  }
  assert.equal((await banco.admin.query('SELECT 1 FROM evento_processado WHERE consumidor = $1', [CONSUMIDOR_DATA])).rowCount, 0);
  assert.equal((await envios()).length, 0);
});

test('CIT-289 CA2: evento cancelamento_data_calculada duplicado → 1 linha e 1 mensagem', TAG289, async () => {
  const stub = await novoStub();
  const semeado = await semearSolicitacao();
  const { linha, eventoId } = await pedirEmailData(semeado);
  await consumir(eventoId, CONSUMIDOR_DATA);
  await pedirEmailData(semeado);
  assert.equal((await envios()).length, 1);
  await enviar(linha.id, stub);
  await enviar(linha.id, stub);
  assert.equal(stub.mensagens.length, 1);
});

test('CIT-289 CA2: consumidoresDoAmbiente registra email_cancelamento_data para cancelamento_data_calculada só com a flag', TAG289, () => {
  assert.deepStrictEqual(consumidores[CONSUMIDOR_DATA].eventos, ['cancelamento_data_calculada']);
  assert.ok(Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: true, filas: { alertas: { add: async () => {} } } }), CONSUMIDOR_DATA));
  assert.ok(!Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: false }), CONSUMIDOR_DATA));
  assert.ok(Object.hasOwn(modelosPadrao, 'cancelamento_data_calculada'));
});

test('CIT-289 CA7: e-mail do registro com a data já passada e igual ao dia do pedido → "Seu cancelamento vale a partir de DD/MM/AAAA, o dia do seu pedido." (HTML e texto)', TAG289, async () => {
  const stub = await novoStub();
  const { linha } = await pedirEmail({ encerraEm: datas.menos3, recuo: '3 days' });
  await enviar(linha.id, stub);
  const m = lerMensagem(stub.mensagens[0]);
  for (const [nome, corpo] of [['texto', m.texto], ['html', m.html]]) {
    assert.ok(corpo.includes(`Seu cancelamento vale a partir de ${datas.menos3_br}, o dia do seu pedido.`), `${nome}: frase`);
    assert.ok(!corpo.includes('tudo segue funcionando'), `${nome}: sem o "Até ..."`);
    assert.ok(corpo.includes(PROTOCOLO), `${nome}: protocolo`);
  }
});

test('CIT-289 CA7: e-mail do registro com a data já passada em outro dia que o pedido → "Seu cancelamento vale a partir de DD/MM/AAAA." sem "o dia do seu pedido"', TAG289, async () => {
  const stub = await novoStub();
  const { linha } = await pedirEmail({ encerraEm: datas.menos3, recuo: '5 days' });
  await enviar(linha.id, stub);
  const m = lerMensagem(stub.mensagens[0]);
  for (const [nome, corpo] of [['texto', m.texto], ['html', m.html]]) {
    assert.ok(corpo.includes(`Seu cancelamento vale a partir de ${datas.menos3_br}. `), `${nome}: frase`);
    assert.ok(!corpo.includes('o dia do seu pedido'), `${nome}: sem "o dia do seu pedido"`);
    assert.ok(!corpo.includes('tudo segue funcionando'), `${nome}: sem o "Até ..."`);
  }
});
