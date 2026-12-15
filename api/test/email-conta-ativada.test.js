// CIT-227, e-mail de conta ativada (`conta_ativada`): evento `conta_ativada` -> consumidor `email_conta_ativada`
// (`processarEvento`) -> handler `email_enviar` com `modelosPadrao` e transporte SMTP real apontado ao stub.
// Banco temporário migrado, papel da aplicação. Só dados fictícios; o corpo chega em quoted-printable e é decodificado.
import { execFile } from 'node:child_process';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { criarLogger } from '../src/log.js';
import { consumidoresDoAmbiente, processarEvento } from '../src/eventos/consumidores.js';
import { criarHandlerEmail } from '../src/email/servico.js';
import { criarTransporte } from '../src/email/transporte.js';
import { ASSUNTO_CONTA_ATIVADA } from '../src/email/modelos/conta-ativada.js';
import { dominioVerificado } from '../src/email/modelos/dns.js';
import { nomeNaSaudacao } from '../src/email/nome-saudacao.js';
import { modelosPadrao, validarModelos } from '../src/email/modelos/index.js';
import { criarCapturaDeLog } from './auxiliares.js';
import { ENDERECO, linhaDe, REMETENTE, SENHA_SMTP } from './email-fixtures.js';
import { criarStubSmtp } from './stub-smtp.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-227' };
const DOMINIO = 'exemplo-cliente.com.br';
const PAINEL = 'http://127.0.0.1:4200/citmail/';
const LINK = 'http://127.0.0.1:4200/citmail/painel.html';
const WEBMAIL = 'https://webmail.exemplo.invalid/';
const SENHA_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdGZpY3RpY2lv$aGFzaGZpY3RpY2lvLXBhcmEtdGVzdGU';
const FRASE_PAINEL = 'Para entrar no painel, use a senha definida pelo link de primeiro acesso que enviamos por e-mail.';
const FRASE_SUPORTE = 'Fale com o suporte (comercial@citmail.com.br) para receber o acesso às caixas.';
const NOME_HOSTIL = '<script>x</script> & "a"';
const INVISIVEIS = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;
const MARCADORES_LOG = ['exemplo-cliente', 'fulano@', 'webmail.exemplo', '127.0.0.1'];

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
  await banco.admin.query('TRUNCATE email_envio, evento_processado, evento, assinatura, pedido_dominio, pedido, cliente CASCADE');
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'info', stream: captura.stream });
});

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

/** Pedido `ativo` com o domínio principal e `contas` contas de `plano`. Devolve `{ pedidoId, clienteId }`. */
async function semear({
  estadoPedido = 'ativo', faturaRetida = false, email = ENDERECO, nome = 'Fulano Ficticio', dominio = DOMINIO,
  contas = 3, plano = '25gb', auditar = true
} = {}) {
  const pedido = await semearPedido(banco.admin, {
    estado: estadoPedido, email, faturaRetida, assinaturas: {},
    dominios: dominio === null ? [] : [{ nome: dominio, tipo: 'existente', papel: 'principal' }]
  });
  const itens = { itens: [{ tipo: 'conta', chave: plano, quantidade: contas }] };
  await banco.admin.query('UPDATE pedido SET contato_nome = $2, itens = $3::jsonb WHERE id = $1', [
    pedido.pedidoId, nome, JSON.stringify(itens)
  ]);
  if (auditar) {
    await banco.admin.query(
      `INSERT INTO auditoria (autor_tipo, acao, alvo_tipo, alvo_id, resultado, detalhes)
       VALUES ('sistema', 'caixa_criada', 'pedido', $1, 'sucesso', $2::jsonb)`,
      [pedido.pedidoId, JSON.stringify({ plano })]
    );
  }
  return pedido;
}

async function gravarEvento(pedidoId, { agregadoTipo = 'pedido', agregadoId = pedidoId, payloadPedidoId = pedidoId } = {}) {
  const id = randomUUID();
  await banco.admin.query(
    `INSERT INTO evento (id, nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload)
     VALUES ($1, 'conta_ativada', 1, $2, $3, $4, $5::jsonb)`,
    [id, agregadoTipo, agregadoId, `conta_ativada-${agregadoId}-${id}`, JSON.stringify({ pedidoId: payloadPedidoId })]
  );
  return id;
}

const registroDoAmbiente = () => consumidoresDoAmbiente({
  painelHabilitado: false, filas: undefined, servicoEmailHabilitado: true
});

const consumir = (eventoId) => processarEvento({
  pool: banco.app, consumidor: 'email_conta_ativada', tratar: registroDoAmbiente().email_conta_ativada.tratar, log
}, { eventoId });

const envios = async () => (await banco.admin.query('SELECT * FROM email_envio ORDER BY enfileirado_em')).rows;
const envioDaChave = async (chave) => (await banco.admin.query('SELECT * FROM email_envio WHERE chave_idempotencia = $1', [chave])).rows[0];

// `painelUrlBase` e `webmailUrl` ausentes em `opcoes` = os do ambiente de teste; presentes (mesmo `undefined`) = o valor dado.
async function enviar(linha, stub, opcoes = {}) {
  const transporte = transporteDe(stub);
  try {
    const handler = criarHandlerEmail({
      pool: banco.app, modelos: modelosPadrao, transporte, remetente: REMETENTE,
      painelUrlBase: 'painelUrlBase' in opcoes ? opcoes.painelUrlBase : PAINEL,
      webmailUrl: 'webmailUrl' in opcoes ? opcoes.webmailUrl : WEBMAIL,
      log
    });
    await handler({ log }, { envioId: linha.id, geracao: linha.geracao });
  } finally {
    transporte.close();
  }
}

/** Pedido + evento + consumidor + envio. `aposConsumir` ajusta o banco entre o consumo e o envio. */
async function fluxo(opcoes = {}, { aposConsumir, ...envio } = {}) {
  const stub = await novoStub();
  const pedido = await semear(opcoes);
  const eventoId = await gravarEvento(pedido.pedidoId);
  await consumir(eventoId);
  if (aposConsumir) await aposConsumir(pedido);
  const linha = await envioDaChave(`conta_ativada-${pedido.pedidoId}`);
  await enviar(linha, stub, envio);
  return { ...pedido, eventoId, stub, linha };
}

function assuntoDe(bruto) {
  const cabecalho = bruto.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
  const valor = /^Subject: (.*)$/m.exec(cabecalho)[1].replace(/(\?=)\s+(=\?)/g, '$1$2');
  return valor.replace(/=\?UTF-8\?([QB])\?([^?]*)\?=/gi, (_, cod, texto) => (cod.toUpperCase() === 'B'
    ? Buffer.from(texto, 'base64').toString('utf8')
    : Buffer.from(texto.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (__, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8')));
}

/** Decodifica quoted-printable (UTF-8) e separa assunto, texto e HTML da mensagem. */
function lerMensagem(mensagem) {
  const semQuebraMole = mensagem.data.replace(/=\r?\n/g, '');
  const decodificado = Buffer.from(
    semQuebraMole.replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1'
  ).toString('utf8');
  const partes = decodificado.split(/\r?\n--/);
  const corpoDe = (tipo) => partes.find((p) => p.includes(`Content-Type: ${tipo}`)).split(/\r?\n\r?\n/).slice(1).join('\n\n');
  return { assunto: assuntoDe(mensagem.data), texto: corpoDe('text/plain'), html: corpoDe('text/html') };
}

// --- CA1 ------------------------------------------------------------------

test('CIT-227 CA1: conta_ativada gera uma mensagem ao contato, com assunto, webmail, caixa e link do painel', TAG, async () => {
  const { stub, linha, pedidoId } = await fluxo();
  assert.equal(stub.mensagens.length, 1);
  assert.deepEqual(stub.mensagens[0].rcptTo, [ENDERECO]);
  const { assunto, html, texto } = lerMensagem(stub.mensagens[0]);
  assert.equal(assunto, 'Sua conta CITMail está ativa');
  assert.equal(ASSUNTO_CONTA_ATIVADA, 'Sua conta CITMail está ativa');
  for (const corpo of [html, texto]) {
    for (const valor of [WEBMAIL, `contato@${DOMINIO}`, LINK]) assert.ok(corpo.includes(valor), `falta ${valor}`);
  }
  assert.ok(html.includes(`href="${LINK}"`));
  assert.ok(html.includes(`href="${WEBMAIL}"`));
  const gravada = await linhaDe(banco, linha.id);
  assert.equal(gravada.modelo, 'conta_ativada');
  assert.equal(gravada.estado, 'enviado');
  assert.equal(gravada.chave_idempotencia, `conta_ativada-${pedidoId}`);
  assert.deepEqual(gravada.refs, { pedidoId });
});

// --- CA2 ------------------------------------------------------------------

test('CIT-227 CA2: 3 contas de 25 GB listam 1 caixa de 25 GB e 2 licenças a nomear', TAG, async () => {
  const { stub } = await fluxo();
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.equal((html.match(/<li>/g) ?? []).length, 1);
  assert.equal((texto.match(/^- /gm) ?? []).length, 1);
  for (const corpo of [html, texto]) {
    assert.ok(corpo.includes('(25 GB)'));
    assert.doesNotMatch(corpo, /Conta 25 GB/);
    assert.match(corpo, /Você ainda tem 2 licenças a nomear\. Para criar as caixas, fale com o nosso suporte\./);
  }
});

test('CIT-227 CA2: com 1 conta, não aparece a frase das licenças a nomear', TAG, async () => {
  const { stub } = await fluxo({ contas: 1 });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.doesNotMatch(html + texto, /licenças? a nomear/);
});

test('CIT-227 CA2: com 2 contas, a frase das licenças vai ao singular', TAG, async () => {
  const { stub } = await fluxo({ contas: 2 });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) {
    assert.match(corpo, /Você ainda tem 1 licença a nomear\. Para criar as caixas, fale com o nosso suporte\./);
  }
});

test('CIT-227 CA2: sem auditoria, o tamanho vem do plano do pedido', TAG, async () => {
  const { stub } = await fluxo({ auditar: false, plano: '5gb', contas: 2 });
  assert.ok(lerMensagem(stub.mensagens[0]).texto.includes('(5 GB)'));
});

// --- CA3 ------------------------------------------------------------------

test('CIT-227 CA3: o e-mail não leva senha, token nem link de senha, só as duas frases fixas', TAG, async () => {
  const stub = await novoStub();
  const pedido = await semear();
  await banco.admin.query(
    'INSERT INTO conta_titular (cliente_id, email, senha_hash) VALUES ($1, $2, $3)', [pedido.clienteId, ENDERECO, SENHA_HASH]
  );
  await consumir(await gravarEvento(pedido.pedidoId));
  await enviar(await envioDaChave(`conta_ativada-${pedido.pedidoId}`), stub);
  const { assunto, html, texto } = lerMensagem(stub.mensagens[0]);
  const semHref = html.replace(/href="[^"]*"/g, '');
  assert.doesNotMatch(texto, /[A-Za-z0-9_-]{43}/);
  assert.doesNotMatch(semHref, /[A-Za-z0-9_-]{43}/);
  for (const corpo of [assunto, html, texto]) {
    for (const proibido of ['#t=', 'definir-senha.html', 'password', SENHA_HASH, 'argon2']) {
      assert.ok(!corpo.includes(proibido), `não deve conter ${proibido}`);
    }
  }
  for (const corpo of [html, texto]) {
    assert.ok(corpo.includes(FRASE_PAINEL));
    assert.ok(corpo.includes(FRASE_SUPORTE));
    assert.equal((corpo.replace(FRASE_PAINEL, '').match(/senha/gi) ?? []).length, 0);
  }
  assert.doesNotMatch(assunto, /senha/i);
});

test('CIT-227 CA3: os logs do consumidor e do carregar não levam endereço, domínio nem URL', TAG, async () => {
  await fluxo();
  const bruto = captura.texto();
  for (const marcador of MARCADORES_LOG) assert.ok(!bruto.includes(marcador), `log vaza ${marcador}`);
  const montada = captura.linhas().find((l) => l.msg === 'conta ativada montada');
  assert.ok(montada);
  assert.equal(montada.comLink, true);
  const solicitada = captura.linhas().find((l) => l.msg === 'e-mail de conta ativada solicitado');
  assert.equal(solicitada.criado, true);
});

// --- CA4 ------------------------------------------------------------------

test('CIT-227 CA4: reprocessar o evento diz "evento já processado" e não duplica', TAG, async () => {
  const { eventoId, pedidoId, stub } = await fluxo();
  await consumir(eventoId);
  assert.ok(captura.linhas().some((l) => l.msg === 'evento já processado' && l.consumidor === 'email_conta_ativada'));
  assert.equal((await envios()).length, 1);
  assert.equal(stub.mensagens.length, 1);
  assert.equal((await envios())[0].chave_idempotencia, `conta_ativada-${pedidoId}`);
});

test('CIT-227 CA4: sem a marca do consumidor, o reprocessamento devolve criado false e mantém 1 linha e 1 mensagem', TAG, async () => {
  const { eventoId, stub } = await fluxo();
  await banco.admin.query('DELETE FROM evento_processado');
  await consumir(eventoId);
  assert.ok(captura.linhas().some((l) => l.msg === 'e-mail de conta ativada solicitado' && l.criado === false));
  assert.equal((await envios()).length, 1);
  assert.equal(stub.mensagens.length, 1);
});

test('CIT-227 CA4: um segundo evento do mesmo pedido não cria outra linha', TAG, async () => {
  const { pedidoId } = await fluxo();
  await consumir(await gravarEvento(pedidoId));
  assert.equal((await envios()).length, 1);
});

test('CIT-227 CA4: evento com agregado ou pedidoId fora do contrato falha sem criar linha', TAG, async () => {
  const pedido = await semear();
  for (const opcoes of [
    { agregadoTipo: 'conta_titular' }, { payloadPedidoId: randomUUID() }, { agregadoId: 'nao-e-uuid', payloadPedidoId: 'nao-e-uuid' }
  ]) {
    await assert.rejects(consumir(await gravarEvento(pedido.pedidoId, opcoes)), /agregado|pedidoId/);
  }
  assert.equal((await envios()).length, 0);
});

// --- CA5 ------------------------------------------------------------------

async function semEnvio({ ajuste, erro, opcoes, envio }) {
  const { stub, linha } = await fluxo(opcoes ?? {}, { aposConsumir: ajuste, ...envio });
  const gravada = await linhaDe(banco, linha.id);
  assert.equal(stub.mensagens.length, 0);
  assert.equal(gravada.estado, 'nao_enviado');
  assert.equal(gravada.erro_codigo, erro);
}

test('CIT-227 CA5: pedido cancelado no envio fica nao_enviado com PEDIDO_INATIVO', TAG, () => semEnvio({
  erro: 'PEDIDO_INATIVO',
  ajuste: ({ pedidoId }) => banco.admin.query(`UPDATE pedido SET estado = 'cancelado' WHERE id = $1`, [pedidoId])
}));

test('CIT-227 CA5: fatura retida no envio fica nao_enviado com PEDIDO_INATIVO', TAG, () => semEnvio({
  erro: 'PEDIDO_INATIVO',
  ajuste: ({ pedidoId }) => banco.admin.query('UPDATE pedido SET fatura_retida = true WHERE id = $1', [pedidoId])
}));

test('CIT-227 CA5: sem domínio principal fica nao_enviado com SEM_DOMINIO', TAG, () => semEnvio({
  erro: 'SEM_DOMINIO', opcoes: { dominio: null }
}));

test('CIT-227 CA5: sem plano contratado nem auditoria fica nao_enviado com SEM_PLANO', TAG, () => semEnvio({
  erro: 'SEM_PLANO', opcoes: { contas: 0, auditar: false }
}));

test('CIT-227 CA5: pedido inexistente nos refs fica nao_enviado com SEM_PEDIDO', TAG, () => semEnvio({
  erro: 'SEM_PEDIDO',
  ajuste: () => banco.admin.query('UPDATE email_envio SET refs = $1::jsonb', [JSON.stringify({ pedidoId: randomUUID() })])
}));

test('CIT-227 CA5: pedidoId fora do formato UUID nos refs fica nao_enviado com SEM_PEDIDO', TAG, () => semEnvio({
  erro: 'SEM_PEDIDO',
  ajuste: () => banco.admin.query('UPDATE email_envio SET refs = $1::jsonb', [JSON.stringify({ pedidoId: 'nao-e-uuid' })])
}));

test('CIT-227 CA5: sem webmailUrl fica nao_enviado com SEM_URL_WEBMAIL', TAG, () => semEnvio({
  erro: 'SEM_URL_WEBMAIL', envio: { webmailUrl: undefined }
}));

test('CIT-227 CA5: contato_email inválido fica nao_enviado com SEM_DESTINATARIO', TAG, () => semEnvio({
  erro: 'SEM_DESTINATARIO',
  ajuste: ({ pedidoId }) => banco.admin.query(`UPDATE pedido SET contato_email = 'sem-arroba' WHERE id = $1`, [pedidoId])
}));

test('CIT-227 CA5: sem painelUrlBase o e-mail sai sem o link e sem a frase do painel', TAG, async () => {
  const { stub } = await fluxo({}, { painelUrlBase: undefined });
  assert.equal(stub.mensagens.length, 1);
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) {
    assert.doesNotMatch(corpo, /painel\.html/);
    assert.ok(!corpo.includes(FRASE_PAINEL));
    assert.ok(corpo.includes(WEBMAIL));
    // A frase das licenças não cita o painel (nomear caixas por lá ainda não existe).
    assert.match(corpo, /Você ainda tem 2 licenças a nomear\. Para criar as caixas, fale com o nosso suporte\./);
    assert.doesNotMatch(corpo, /no painel/);
  }
});

// --- CA6 ------------------------------------------------------------------

test('CIT-227 CA6: email_conta_ativada é registrado pela flag do serviço de e-mail, sem filas nem painel', TAG, () => {
  const ligado = consumidoresDoAmbiente({ painelHabilitado: false, filas: undefined, servicoEmailHabilitado: true });
  assert.deepEqual(ligado.email_conta_ativada.eventos, ['conta_ativada']);
  assert.ok(!Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: false, servicoEmailHabilitado: false }), 'email_conta_ativada'));
  assert.ok(!Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: true, filas: {} }), 'email_conta_ativada'));
});

test('CIT-227 CA6: modelosPadrao.conta_ativada existe com versao 1 e o registro é válido', TAG, () => {
  assert.equal(modelosPadrao.conta_ativada.versao, 1);
  assert.doesNotThrow(() => validarModelos(modelosPadrao));
});

// --- CA7 ------------------------------------------------------------------

test('CIT-227 CA7: nome hostil sai escapado, sem invisíveis, e o href só leva as URLs do ambiente', TAG, async () => {
  const { stub } = await fluxo({ nome: NOME_HOSTIL, dominio: 'exemplo\u200B-cliente.com.br' });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt; &amp; &quot;a&quot;'));
  assert.doesNotMatch(html + texto, INVISIVEIS);
  assert.ok(html.includes(`contato@${DOMINIO}`));
  const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs.sort(), [LINK, WEBMAIL].sort());
});

// --- Módulo: sem ciclo de importação, nome na saudação ---------------------

test('CIT-227: importar o modelo primeiro, em processo separado, não falha por ciclo de importação', TAG, async () => {
  const { stdout } = await new Promise((resolve, reject) => {
    execFile(process.execPath, [
      '--import', './test/sem-rede.js', '--input-type=module',
      '-e', "const m = await import('./src/email/modelos/conta-ativada.js'); console.log(typeof m.contaAtivada.carregar)"
    ], { cwd: new URL('..', import.meta.url) }, (erro, saida) => (erro ? reject(erro) : resolve({ stdout: saida })));
  });
  assert.equal(stdout.trim(), 'function');
});

test('CIT-227: nome que parece endereço vira "cliente" na saudação; nomes com ponto ficam', TAG, async () => {
  for (const nome of ['https://exemplo.com.br', 'www.exemplo.com.br', 'exemplo.com.br', 'Fulano exemplo.com.br', 'fulano@exemplo.com.br']) {
    assert.equal(nomeNaSaudacao(nome), 'cliente', nome);
  }
  for (const nome of ['J. Silva', 'Ana P. Souza', 'Maria S.', 'Fulano Ficticio', 'Dr. Souza Jr.']) {
    assert.equal(nomeNaSaudacao(nome), nome, nome);
  }
  assert.equal(nomeNaSaudacao('Fu\u200Blano'), 'Fulano');
  assert.equal(nomeNaSaudacao(null), '');
  const { stub } = await fluxo({ nome: 'www.exemplo.com.br' });
  assert.match(lerMensagem(stub.mensagens[0]).texto, /^Olá, cliente\.$/m);
  const { stub: stub2 } = await fluxo({ nome: 'Ana P. Souza', email: 'ana@exemplo.test' });
  assert.match(lerMensagem(stub2.mensagens[0]).texto, /^Olá, Ana P\. Souza\.$/m);
  // O helper vale também para os e-mails de DNS (dns.js).
  assert.match(dominioVerificado.texto({ nome: 'www.exemplo.com.br', dominio: DOMINIO, link: null }), /^Olá, cliente\.$/m);
  assert.match(dominioVerificado.texto({ nome: 'J. Silva', dominio: DOMINIO, link: null }), /^Olá, J\. Silva\.$/m);
});
