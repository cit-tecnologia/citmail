// CIT-101 CA12: e-mail de recebimento do pedido de exclusão: `exclusao_dados_solicitada` →
// `email_exclusao_solicitada` → enfileirador → handler `email_enviar` com `modelosPadrao` e SMTP real apontado
// ao stub. Banco temporário migrado, papel da aplicação; DATA decodificado (`decodificarQp`) antes das buscas.
// Só dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { criarLogger } from '../src/log.js';
import { consumidoresDoAmbiente, consumidoresPadrao, processarEvento } from '../src/eventos/consumidores.js';
import { enfileirarEmails } from '../src/email/enfileirador.js';
import { modelosPadrao } from '../src/email/modelos/index.js';
import { criarHandlerEmail, solicitarEmail } from '../src/email/servico.js';
import { criarTransporte } from '../src/email/transporte.js';
import { criarCapturaDeLog, criarFilasTeste, decodificarQp, semearContaPainel } from './auxiliares.js';
import { REMETENTE, SENHA_SMTP } from './email-fixtures.js';
import { criarStubSmtp } from './stub-smtp.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-101' };
const EMAIL = 'titular@exemplo.com.br';
const NOME = 'Titular Ficticio';
const PROTOCOLO = 'EXC-20261214-0A1B2C3D';
const SOLICITADO_EM = '2026-12-15T01:30:00Z'; // 14/12/2026 22:30 em São Paulo
const CONSUMIDOR = 'email_exclusao_solicitada';
const MODELO = 'exclusao_solicitada';
const ASSUNTO = 'Recebemos seu pedido de exclusão de dados do CITMail';
const FRASE_RECEBIDO = `Recebemos seu pedido de exclusão dos seus dados pessoais. Protocolo: ${PROTOCOLO}, registrado em 14/12/2026.`;
const FRASE_ANALISE = 'Nossa equipe analisa o pedido e responde por este e-mail.';
const FRASE_PRAZOS =
  'Se o pedido for aceito, o e-mail e o telefone do nosso cadastro são trocados por dados fictícios a partir de 30 dias após a aprovação do pedido ou o encerramento do serviço, o que for mais recente. As caixas de e-mail ficam disponíveis para exportação por 30 dias após o encerramento e depois são apagadas pela nossa equipe.';
const FRASE_MANTIDOS =
  'Nome, CPF ou CNPJ e faturas são guardados por 5 anos, como exige a lei, e os registros de acesso, com o endereço IP, por no mínimo 6 meses. O e-mail e o telefone continuam no Asaas, que processa os pagamentos. Os dados mantidos ainda podem ser ligados a você: o resultado é uma pseudonimização, e não o apagamento de tudo.';
const FRASE_NAO_FEZ = 'Se você não fez este pedido, escreva para comercial@citmail.com.br.';
const TRUNCAR = 'TRUNCATE email_envio, solicitacao_exclusao, conta_titular, evento_processado, evento, cliente CASCADE';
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
    smtpRequireTls: false,
  });
  try {
    const handler = criarHandlerEmail({ pool: banco.app, modelos: modelosPadrao, transporte, remetente: REMETENTE, log });
    await handler({ log }, { envioId, geracao: 1 });
  } finally {
    transporte.close();
  }
}

/** Conta com pedido de exclusão aberto em `solicitadoEm` (padrão: 2026-12-15T01:30:00Z, 14/12/2026 em São Paulo). */
async function semearSolicitacao({ email = EMAIL, protocolo = PROTOCOLO, solicitadoEm = SOLICITADO_EM } = {}) {
  const { contaId, clienteId } = await semearContaPainel(banco.admin, { email });
  const { rows: [{ id }] } = await banco.admin.query(
    `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, solicitado_em)
     VALUES ($1, $2, $3, $4::timestamptz) RETURNING id`,
    [contaId, clienteId, protocolo, solicitadoEm],
  );
  return { contaId, clienteId, solicitacaoId: id };
}

async function gravarEvento({ contaId, agregadoTipo = 'conta_titular', payload }) {
  const id = randomUUID();
  await banco.admin.query(
    `INSERT INTO evento (id, nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload, request_id)
     VALUES ($1, 'exclusao_dados_solicitada', 1, $2, $3, $4, $5::jsonb, 'req-ficticio-cit101')`,
    [id, agregadoTipo, contaId, `exclusao_dados_solicitada-${id}`, JSON.stringify(payload)],
  );
  return id;
}

const payloadDe = ({ contaId, solicitacaoId }) => ({ contaId, solicitacaoId, protocolo: PROTOCOLO });

const consumir = (eventoId) => processarEvento({
  pool: banco.app, consumidor: CONSUMIDOR, tratar: consumidores[CONSUMIDOR].tratar, log,
}, { eventoId });

const envios = async () => (await banco.admin.query('SELECT * FROM email_envio ORDER BY criado_em, id')).rows;
const marcas = async () => (await banco.admin.query(
  'SELECT 1 FROM evento_processado WHERE consumidor = $1', [CONSUMIDOR],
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

async function semEnvio(ajuste) {
  const stub = await novoStub();
  const semeado = await pedirEmail();
  await ajuste(semeado);
  await enviar(semeado.linha.id, stub);
  const [gravada] = await envios();
  assert.equal(gravada.estado, 'nao_enviado');
  assert.equal(stub.mensagens.length, 0);
  return gravada;
}

test('CIT-101 CA12: o evento gera 1 e-mail ao titular com protocolo, data, o que acontece e contato, sem nome nem documento', TAG, async (t) => {
  const stub = await novoStub();
  const aux = criarFilasTeste();
  t.after(aux.fechar);
  const { solicitacaoId, contaId, eventoId, linha } = await pedirEmail();
  assert.equal(linha.modelo, MODELO);
  assert.equal(linha.versao_modelo, 2);
  assert.equal(linha.chave_idempotencia, `exclusao_solicitada-${solicitacaoId}`);
  assert.equal(linha.evento_id, eventoId);
  assert.deepStrictEqual(linha.refs, { solicitacaoId, contaId });
  assert.equal(await marcas(), 1);

  await enfileirarEmails({ pool: banco.app, filas: aux.filas, log });
  const jobs = await aux.filas.jobs.getJobs(['waiting', 'delayed', 'prioritized', 'paused']);
  assert.equal(jobs.length, 1);
  assert.deepStrictEqual(jobs[0].data, { envioId: linha.id, geracao: 1 });
  await enviar(jobs[0].data.envioId, stub);

  const [gravada, ...outras] = await envios();
  assert.equal(outras.length, 0);
  assert.equal(gravada.estado, 'enviado');
  assert.equal(stub.mensagens.length, 1);
  assert.deepStrictEqual(stub.mensagens[0].rcptTo, [EMAIL]);
  const m = lerMensagem(stub.mensagens[0]);
  assert.equal(m.assunto, ASSUNTO);
  for (const [nome, corpo] of [['texto', m.texto], ['html', m.html]]) {
    for (const frase of [FRASE_RECEBIDO, FRASE_ANALISE, FRASE_PRAZOS, FRASE_MANTIDOS, FRASE_NAO_FEZ, 'Equipe CITMail']) {
      assert.ok(corpo.includes(frase), `${nome}: ${frase}`);
    }
  }
  const documento = (await banco.admin.query('SELECT documento FROM cliente LIMIT 1')).rows[0].documento;
  for (const parte of [m.bruto, m.texto, m.html]) {
    for (const proibido of [NOME, documento]) assert.ok(!parte.includes(proibido), proibido);
  }
  assert.ok(!m.html.includes('<script'), 'html sem script');
  assert.ok(!captura.texto().includes(EMAIL), 'log sem o e-mail em claro');
  assert.ok(!captura.texto().includes(NOME), 'log sem o nome');
});

test('CIT-101 CA12: a data do e-mail é a de São Paulo (14/12/2026 para 2026-12-15T01:30:00Z)', TAG, async () => {
  const stub = await novoStub();
  const { linha } = await pedirEmail({ solicitadoEm: '2026-12-15T01:30:00Z' });
  await enviar(linha.id, stub);
  const m = lerMensagem(stub.mensagens[0]);
  for (const corpo of [m.texto, m.html]) {
    assert.ok(corpo.includes('registrado em 14/12/2026.'), corpo);
    assert.ok(!corpo.includes('15/12/2026'), 'não a data de UTC');
  }
});

test('CIT-101 CA12: evento duplicado, reemitido ou job repetido → 1 linha e 1 mensagem', TAG, async () => {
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
      chaveIdempotencia: `exclusao_solicitada-${semeado.solicitacaoId}`,
      modelo: MODELO,
      refs: { solicitacaoId: semeado.solicitacaoId, contaId: semeado.contaId },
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

test('CIT-101 CA12: refs com conta de outra solicitação → semEnvio, sem mensagem', TAG, async () => {
  const gravada = await semEnvio(async ({ linha, solicitacaoId }) => {
    const outra = (await semearContaPainel(banco.admin, { email: 'outra@exemplo.com.br' })).contaId;
    await banco.admin.query(
      'UPDATE email_envio SET refs = $2::jsonb WHERE id = $1', [linha.id, JSON.stringify({ solicitacaoId, contaId: outra })],
    );
  });
  assert.ok(gravada.erro_codigo, 'motivo gravado em erro_codigo');
});

test('CIT-101 CA12: solicitação inexistente nos refs → semEnvio, sem mensagem', TAG, async () => {
  await semEnvio(({ linha, contaId }) => banco.admin.query(
    'UPDATE email_envio SET refs = $2::jsonb WHERE id = $1', [linha.id, JSON.stringify({ solicitacaoId: randomUUID(), contaId })],
  ));
});

test('CIT-101 CA12: e-mail da conta inválido → semEnvio, sem mensagem', TAG, async () => {
  await semEnvio(({ contaId }) => banco.admin.query(
    "UPDATE conta_titular SET email = 'a@exemplo.com.br,b@exemplo.com.br' WHERE id = $1", [contaId],
  ));
});

test('CIT-101 CA12: refs fora do formato → semEnvio sem consultar o banco', TAG, async () => {
  const pool = { query: () => assert.fail('não deveria consultar') };
  for (const refs of [undefined, { solicitacaoId: 'x', contaId: randomUUID() }, { solicitacaoId: randomUUID(), contaId: 'x' }]) {
    const resultado = await modelosPadrao[MODELO].carregar(pool, refs);
    assert.equal(typeof resultado.semEnvio, 'string', JSON.stringify(refs));
  }
});

test('CIT-101 CA12: o consumidor recusa evento fora do contrato com UnrecoverableError, sem marca nem linha', TAG, async () => {
  const semeado = await semearSolicitacao();
  const outraConta = (await semearContaPainel(banco.admin, { email: 'outra@exemplo.com.br' })).contaId;
  const base = payloadDe(semeado);
  const casos = [
    ['agregado pedido', { contaId: semeado.contaId, agregadoTipo: 'pedido', payload: base }],
    ['agregado_id fora de UUID', { contaId: 'conta-ficticia', payload: { ...base, contaId: 'conta-ficticia' } }],
    ['contaId divergente', { contaId: semeado.contaId, payload: { ...base, contaId: outraConta } }],
    ['solicitacaoId inválido', { contaId: semeado.contaId, payload: { ...base, solicitacaoId: 'x' } }],
  ];
  for (const [caso, dados] of casos) {
    await assert.rejects(consumir(await gravarEvento(dados)), UnrecoverableError, caso);
  }
  assert.equal(await marcas(), 0);
  assert.equal((await envios()).length, 0);
});

test('CIT-101 CA12: consumidoresDoAmbiente registra email_exclusao_solicitada só com PAINEL_HABILITADO, com e sem filas', TAG, () => {
  const filas = { alertas: { add: async () => {} } };
  for (const registro of [consumidores, consumidoresDoAmbiente({ painelHabilitado: true, filas })]) {
    assert.ok(Object.hasOwn(registro, CONSUMIDOR));
    assert.deepStrictEqual(registro[CONSUMIDOR].eventos, ['exclusao_dados_solicitada']);
  }
  const desligada = consumidoresDoAmbiente({ painelHabilitado: false, filas });
  assert.deepStrictEqual(Object.keys(desligada), [...Object.keys(consumidoresPadrao), 'alerta_exclusao_aprovada', 'alerta_estorno']);
  assert.ok(!Object.hasOwn(desligada, CONSUMIDOR));
  assert.ok(!Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: false }), CONSUMIDOR));
  assert.ok(Object.hasOwn(modelosPadrao, MODELO));
});
