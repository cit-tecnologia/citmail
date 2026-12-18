// CIT-75, e-mails de DNS pendente (`dns_instrucoes`) e de domínio verificado (`dominio_verificado`):
// eventos `dns_processado` e `dominio_verificado` -> consumidores `email_dns_instrucoes` e
// `email_dominio_verificado` (`processarEvento`) -> handler `email_enviar` com `modelosPadrao` e
// transporte SMTP real apontado ao stub. Banco temporário migrado, papel da aplicação.
// Só dados fictícios; o corpo da mensagem chega em quoted-printable e é decodificado antes de comparar.
//
// SUPOSIÇÕES DE ASSINATURA (escrito em paralelo ao código; o plano `.omc/plans/CIT-75.md` manda):
// - `api/src/email/modelos/dns.js` exporta `ASSUNTO_DNS_INSTRUCOES` e `ASSUNTO_DOMINIO_VERIFICADO`.
// - Os consumidores vêm de `consumidoresDoAmbiente(...)` sob os nomes `email_dns_instrucoes` (eventos
//   `['dns_processado']`) e `email_dominio_verificado` (eventos `['dominio_verificado']`); o teste não
//   importa `consumidor-dns.js`. Registrados só com `dnsHabilitado`.
// - `modelosPadrao`/`modelosForaDeProducao` têm as chaves `dns_instrucoes` e `dominio_verificado`.
// - Chaves: `dns_instrucoes-<pedidoId>` (refs `{ pedidoId }`) e `dominio_verificado-<dominioItemId>`
//   (refs `{ pedidoId, dominioItemId }`).
// - O handler é chamado direto (`criarHandlerEmail`), como em `email-compra-confirmada.test.js`;
//   `painelUrlBase` é opção do handler (`undefined` = variante sem link).
// - Mensagens de log: do consumidor, qualquer linha com `criado` (campos `pedidoId`, `envioId`, `criado`
//   e, no verificado, `dominioItemId`); do `carregar`, `instruções de DNS montadas` (`pedidoId`, `estado`,
//   `dkimPendente`, `registros`, `ns`, `comLink`), `domínio verificado montado` (`pedidoId`,
//   `dominioItemId`, `comLink`) e `instruções de DNS sem NS` (warn, `pedidoId`, `motivo`); do sem envio,
//   o `e-mail não enviado` do handler (`envioId`, `modelo`, `erro_codigo`). O `log` do `carregar` é o
//   `child({ envioId })` do handler, por isso `envioId` pode aparecer nessas linhas.
// - Os logs do consumidor e do `carregar` não levam endereço, domínio, registro nem NS.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { criarLogger } from '../src/log.js';
import {
  consumidoresDoAmbiente, consumidoresPadrao, processarEvento, validarConsumidores
} from '../src/eventos/consumidores.js';
import { criarHandlerEmail, solicitarEmail } from '../src/email/servico.js';
import { reiniciarEnvio } from '../src/email/repositorio.js';
import { criarTransporte } from '../src/email/transporte.js';
import { ASSUNTO_DNS_INSTRUCOES, ASSUNTO_DOMINIO_VERIFICADO } from '../src/email/modelos/dns.js';
import { modelosForaDeProducao, modelosPadrao, validarModelos } from '../src/email/modelos/index.js';
import { criarCapturaDeLog } from './auxiliares.js';
import { ENDERECO, linhaDe, REMETENTE, SENHA_SMTP } from './email-fixtures.js';
import { criarStubSmtp } from './stub-smtp.js';
import { criarBancoWebhook, criarFilasFalsas, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-75' };
const DOMINIO = 'exemplo-cliente.com.br';
const PAINEL = 'http://127.0.0.1:4200/citmail/';
const LINK = 'http://127.0.0.1:4200/citmail/painel.html#dns';
const VERIFICADO_EM = '2027-01-15T12:00:00.000Z';
const NOME_HOSTIL = '<script>x</script> & "a"\nX';
const VALOR_HOSTIL = '<script>&\'"';
const NS = ['ns1.emailemnuvem.com.br', 'ns2.emailemnuvem.com.br', 'ns3.emailemnuvem.com.br'];
const DKIM = 'v=DKIM1; k=rsa; p=CHAVE-PUBLICA-STUB';
const SPF = 'v=spf1 include:spf.emailemnuvem.com.br -all';
const INVISIVEIS = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;

const REGISTROS_SEM_DKIM = [
  { tipo: 'MX', nome: DOMINIO, valor: 'mx-ha.emailemnuvem.com.br', prioridade: 10 },
  { tipo: 'TXT', nome: DOMINIO, valor: SPF },
  { tipo: 'TXT', nome: `_dmarc.${DOMINIO}`, valor: 'v=DMARC1; p=none;' },
  { tipo: 'TXT', nome: DOMINIO, valor: 'sky-domain-verification=POSSE-STUB' }
];
const REGISTRO_DKIM = { tipo: 'TXT', nome: `skymail._domainkey.${DOMINIO}`, valor: DKIM };
const REGISTROS = [...REGISTROS_SEM_DKIM, REGISTRO_DKIM];
const INSTRUCOES = { origem: 'esperado', registros: REGISTROS };
const INSTRUCOES_ZONA = { origem: 'zona', ns: NS, registros: REGISTROS };

const MARCADORES_LOG = ['exemplo-cliente', 'emailemnuvem', 'v=spf1', 'CHAVE-PUBLICA-STUB', 'fulano@'];
const CAMPOS_FIXOS_DO_LOGGER = ['level', 'time', 'pid', 'hostname', 'msg'];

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
  // Nunca `skymail_chamada`: só de inclusão (`P0001`).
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

/**
 * Pedido `ativo` com o domínio principal `existente` e o estado de DNS pedido. Devolve
 * `{ pedidoId, dominioItemId }`. `instrucoes: null` deixa `dns_instrucoes` nulo.
 */
async function semear({
  estadoPedido = 'ativo', faturaRetida = false, email = ENDERECO, nome = 'Fulano Ficticio', dominio = DOMINIO,
  tipoDominio = 'existente', dnsEstado = 'aguardando_dns_externo', dkimEstado = 'configurado',
  instrucoes = INSTRUCOES, verificado = false
} = {}) {
  const pedido = await semearPedido(banco.admin, {
    estado: estadoPedido, email, faturaRetida, assinaturas: {},
    dominios: [{ nome: dominio, tipo: tipoDominio, papel: 'principal' }]
  });
  await banco.admin.query('UPDATE pedido SET contato_nome = $2 WHERE id = $1', [pedido.pedidoId, nome]);
  const { rows: [{ id: dominioItemId }] } = await banco.admin.query(
    'SELECT id FROM pedido_dominio WHERE pedido_id = $1', [pedido.pedidoId]
  );
  await ajustarDominio(dominioItemId, { dnsEstado, dkimEstado, instrucoes, verificado });
  return { pedidoId: pedido.pedidoId, dominioItemId };
}

/** Atualiza o estado de DNS do domínio pelo dono (como a #333/#74 gravariam). */
async function ajustarDominio(dominioItemId, { dnsEstado, dkimEstado, instrucoes, verificado }) {
  const partes = [];
  const valores = [dominioItemId];
  const definir = (coluna, valor, conversao = '') => {
    valores.push(valor);
    partes.push(`${coluna} = $${valores.length}${conversao}`);
  };
  if (dnsEstado !== undefined) {
    definir('dns_estado', dnsEstado);
    definir('dns_falha_motivo', dnsEstado === 'falha' ? 'esgotado' : null);
  }
  if (dkimEstado !== undefined) definir('dkim_estado', dkimEstado);
  if (instrucoes !== undefined) definir('dns_instrucoes', instrucoes === null ? null : JSON.stringify(instrucoes), '::jsonb');
  if (verificado !== undefined) definir('dns_verificado_em', verificado ? VERIFICADO_EM : null, '::timestamptz');
  await banco.admin.query(`UPDATE pedido_dominio SET ${partes.join(', ')} WHERE id = $1`, valores);
}

/** Linha de `evento`, como o publicador/gravador a deixa. Devolve o id. */
async function gravarEvento(nome, {
  pedidoId, agregadoTipo = 'pedido', agregadoId = pedidoId, payload, chave
}) {
  const id = randomUUID();
  await banco.admin.query(
    `INSERT INTO evento (id, nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload)
     VALUES ($1, $2, 1, $3, $4, $5, $6::jsonb)`,
    [id, nome, agregadoTipo, agregadoId, chave ?? `${nome}-${agregadoId}-${id}`, JSON.stringify(payload)]
  );
  return id;
}

const eventoInstrucoes = (pedidoId, { dkim = 'configurado', ...resto } = {}) => gravarEvento('dns_processado', {
  pedidoId, payload: { pedidoId, dominioItemId: randomUUID(), estado: 'aguardando_dns_externo', dkim }, ...resto
});

const eventoVerificado = (pedidoId, dominioItemId, resto = {}) => gravarEvento('dominio_verificado', {
  pedidoId, payload: { pedidoId, dominioItemId, verificadoEm: VERIFICADO_EM }, ...resto
});

const registroDoAmbiente = () => consumidoresDoAmbiente({
  painelHabilitado: false, filas: undefined, servicoEmailHabilitado: true, dnsHabilitado: true
});

const consumir = (consumidor, eventoId) => processarEvento({
  pool: banco.app, consumidor, tratar: registroDoAmbiente()[consumidor].tratar, log
}, { eventoId });

const consumirInstrucoes = (eventoId) => consumir('email_dns_instrucoes', eventoId);
const consumirVerificado = (eventoId) => consumir('email_dominio_verificado', eventoId);

const envios = async () => (await banco.admin.query('SELECT * FROM email_envio ORDER BY enfileirado_em')).rows;
const envioDaChave = async (chave) => (await banco.admin.query('SELECT * FROM email_envio WHERE chave_idempotencia = $1', [chave])).rows[0];
const total = async (chave) => Number((await banco.admin.query(
  'SELECT count(*) AS n FROM email_envio WHERE chave_idempotencia = $1', [chave]
)).rows[0].n);

// `painelUrlBase` ausente em `opcoes` = PAINEL; presente (mesmo `undefined`) = o valor dado (variante sem link).
const baseDe = (opcoes) => ('painelUrlBase' in opcoes ? opcoes.painelUrlBase : PAINEL);

async function enviar(linha, stub, opcoes = {}) {
  const painelUrlBase = baseDe(opcoes);
  const transporte = transporteDe(stub);
  try {
    const handler = criarHandlerEmail({
      pool: banco.app, modelos: modelosPadrao, transporte, remetente: REMETENTE, painelUrlBase, log
    });
    await handler({ log }, { envioId: linha.id, geracao: linha.geracao });
  } finally {
    transporte.close();
  }
}

/**
 * Pedido + evento + consumidor + envio das instruções. `aposConsumir` ajusta o banco entre o consumo e
 * o envio (o estado é lido no envio). Devolve a linha de `email_envio` já tratada e o stub.
 */
async function fluxoInstrucoes(opcoes = {}, { aposConsumir, dkimDoEvento, ...envio } = {}) {
  const stub = await novoStub();
  const pedido = await semear(opcoes);
  const eventoId = await eventoInstrucoes(pedido.pedidoId, dkimDoEvento ? { dkim: dkimDoEvento } : {});
  await consumirInstrucoes(eventoId);
  if (aposConsumir) await aposConsumir(pedido);
  const linha = await envioDaChave(`dns_instrucoes-${pedido.pedidoId}`);
  await enviar(linha, stub, envio);
  return { ...pedido, eventoId, stub, linha };
}

async function fluxoVerificado(opcoes = {}, { aposConsumir, ...envio } = {}) {
  const stub = await novoStub();
  const pedido = await semear({ verificado: true, ...opcoes });
  const eventoId = await eventoVerificado(pedido.pedidoId, pedido.dominioItemId);
  await consumirVerificado(eventoId);
  if (aposConsumir) await aposConsumir(pedido);
  const linha = await envioDaChave(`dominio_verificado-${pedido.dominioItemId}`);
  await enviar(linha, stub, envio);
  return { ...pedido, eventoId, stub, linha };
}

/** Assunto do cabeçalho bruto: desdobra continuações e decodifica encoded-words Q/B em UTF-8. */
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
  const corpoDe = (tipo) => {
    const parte = partes.find((p) => p.includes(`Content-Type: ${tipo}`));
    return parte.split(/\r?\n\r?\n/).slice(1).join('\n\n');
  };
  return { assunto: assuntoDe(mensagem.data), texto: corpoDe('text/plain'), html: corpoDe('text/html') };
}

async function semMarcaNemLinha() {
  assert.equal((await banco.admin.query('SELECT 1 FROM evento_processado')).rowCount, 0);
  assert.equal((await envios()).length, 0);
}

// --- CA1 ------------------------------------------------------------------

test('CIT-75 CA1: dns_processado gera uma linha dns_instrucoes com chave, refs e evento do evento', TAG, async () => {
  const { linha, eventoId, pedidoId } = await fluxoInstrucoes();
  const gravada = await linhaDe(banco, linha.id);
  assert.equal((await envios()).length, 1);
  assert.equal(gravada.modelo, 'dns_instrucoes');
  assert.equal(gravada.chave_idempotencia, `dns_instrucoes-${pedidoId}`);
  assert.deepEqual(gravada.refs, { pedidoId });
  assert.equal(gravada.evento_id, eventoId);
  assert.equal(gravada.estado, 'enviado');
});

test('CIT-75 CA1: a mensagem vai só ao contato do pedido, com o assunto fixo', TAG, async () => {
  const { stub } = await fluxoInstrucoes();
  assert.equal(stub.mensagens.length, 1);
  assert.deepEqual(stub.mensagens[0].rcptTo, [ENDERECO]);
  assert.equal(lerMensagem(stub.mensagens[0]).assunto, 'Configure o DNS do seu domínio no CITMail');
  assert.equal(ASSUNTO_DNS_INSTRUCOES, 'Configure o DNS do seu domínio no CITMail');
});

test('CIT-75 CA1: HTML e texto trazem os 5 registros, o prazo de 48 horas e o link da aba DNS', TAG, async () => {
  const { stub } = await fluxoInstrucoes();
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) {
    for (const valor of [
      'mx-ha.emailemnuvem.com.br', SPF, 'v=DMARC1; p=none;', 'sky-domain-verification=POSSE-STUB', DKIM,
      '48 horas', LINK, 'aba DNS do painel'
    ]) assert.ok(corpo.includes(valor), `falta ${valor}`);
  }
  assert.ok(html.includes(`href="${LINK}"`));
});

test('CIT-75 CA1: no texto, cada registro ocupa uma linha no formato tipo, nome e valor', TAG, async () => {
  const { stub } = await fluxoInstrucoes();
  const { texto } = lerMensagem(stub.mensagens[0]);
  assert.equal((texto.match(/^- (MX|TXT) \| Nome: .+ \| Valor: .+$/gm) ?? []).length, 5);
});

test('CIT-75 CA1: a prioridade do MX aparece depois do valor', TAG, async () => {
  const { stub } = await fluxoInstrucoes();
  const { texto, html } = lerMensagem(stub.mensagens[0]);
  assert.match(texto, /^- MX \| Nome: exemplo-cliente\.com\.br \| Valor: mx-ha\.emailemnuvem\.com\.br \| Prioridade: 10$/m);
  assert.match(html, /Prioridade: 10/);
});

test('CIT-75 CA1: prioridade não inteira sai sem a prioridade, e o MX continua na lista', TAG, async () => {
  const mx = { tipo: 'MX', nome: DOMINIO, valor: 'mx-ha.emailemnuvem.com.br', prioridade: '10' };
  const { stub } = await fluxoInstrucoes({
    instrucoes: { origem: 'esperado', registros: [mx, ...REGISTROS.slice(1)] }
  });
  const { texto, html } = lerMensagem(stub.mensagens[0]);
  assert.match(texto, /^- MX \| Nome: exemplo-cliente\.com\.br \| Valor: mx-ha\.emailemnuvem\.com\.br$/m);
  assert.doesNotMatch(texto + html, /Prioridade/);
});

test('CIT-75 CA1: o DKIM longo quebra por CSS no HTML, sem truncar', TAG, async () => {
  const longo = `v=DKIM1; k=rsa; p=${'A'.repeat(400)}`;
  const { stub } = await fluxoInstrucoes({
    instrucoes: { origem: 'esperado', registros: [...REGISTROS_SEM_DKIM, { ...REGISTRO_DKIM, valor: longo }] }
  });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.ok(html.includes(longo));
  assert.ok(texto.includes(longo));
  assert.match(html, /style="word-break:break-all"/);
});

test('CIT-75 CA1: o texto abre com a saudação, nomeia o domínio e assina com a equipe', TAG, async () => {
  const { stub } = await fluxoInstrucoes();
  const { texto, html } = lerMensagem(stub.mensagens[0]);
  assert.match(texto, /^Olá, Fulano Ficticio\.$/m);
  assert.match(texto, /Para enviar e receber mensagens com o domínio exemplo-cliente\.com\.br, publique os registros abaixo/);
  assert.match(texto, /^Equipe CITMail$/m);
  assert.match(html, /Olá, Fulano Ficticio\./);
});

// --- CA2 ------------------------------------------------------------------

test('CIT-75 CA2: configurado lista os 3 NS e nenhum registro MX, SPF ou DMARC', TAG, async () => {
  const { stub } = await fluxoInstrucoes({ dnsEstado: 'configurado', instrucoes: INSTRUCOES_ZONA });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) {
    for (const ns of NS) assert.ok(corpo.includes(ns), `falta ${ns}`);
    assert.ok(corpo.includes('servidores de nomes (NS)'));
    assert.ok(corpo.includes('48 horas'));
    assert.doesNotMatch(corpo, /v=spf1/);
    assert.doesNotMatch(corpo, /mx-ha\./);
    assert.doesNotMatch(corpo, /v=DMARC1/);
  }
});

test('CIT-75 CA2: configurado lista cada NS numa linha do texto', TAG, async () => {
  const { stub } = await fluxoInstrucoes({ dnsEstado: 'configurado', instrucoes: INSTRUCOES_ZONA });
  const { texto } = lerMensagem(stub.mensagens[0]);
  for (const ns of NS) assert.match(texto, new RegExp(`^- ${ns.replaceAll('.', '\\.')}$`, 'm'));
});

// --- CA3 ------------------------------------------------------------------

async function semEnvioInstrucoes({ ajuste, erro, opcoes }) {
  const { stub, linha } = await fluxoInstrucoes(opcoes ?? {}, { aposConsumir: ajuste });
  const gravada = await linhaDe(banco, linha.id);
  assert.equal(stub.mensagens.length, 0);
  assert.equal(gravada.estado, 'nao_enviado');
  assert.equal(gravada.erro_codigo, erro);
  return { stub, gravada };
}

test('CIT-75 CA3: divergente no envio fica nao_enviado com DNS_DIVERGENTE e nada chega ao stub', TAG, () => semEnvioInstrucoes({
  erro: 'DNS_DIVERGENTE',
  ajuste: ({ dominioItemId }) => ajustarDominio(dominioItemId, { dnsEstado: 'divergente' })
}));

test('CIT-75 CA3: domínio já verificado no envio fica nao_enviado com JA_VERIFICADO', TAG, () => semEnvioInstrucoes({
  erro: 'JA_VERIFICADO',
  ajuste: ({ dominioItemId }) => ajustarDominio(dominioItemId, { verificado: true })
}));

test('CIT-75 CA3: pedido cancelado no envio fica nao_enviado com PEDIDO_INATIVO', TAG, () => semEnvioInstrucoes({
  erro: 'PEDIDO_INATIVO',
  ajuste: ({ pedidoId }) => banco.admin.query(`UPDATE pedido SET estado = 'cancelado' WHERE id = $1`, [pedidoId])
}));

test('CIT-75 CA3: fatura retida no envio fica nao_enviado com PEDIDO_INATIVO', TAG, () => semEnvioInstrucoes({
  erro: 'PEDIDO_INATIVO',
  ajuste: ({ pedidoId }) => banco.admin.query('UPDATE pedido SET fatura_retida = true WHERE id = $1', [pedidoId])
}));

test('CIT-75 CA3: dns_estado falha no envio fica nao_enviado com DNS_SEM_DESFECHO', TAG, () => semEnvioInstrucoes({
  erro: 'DNS_SEM_DESFECHO',
  ajuste: ({ dominioItemId }) => ajustarDominio(dominioItemId, { dnsEstado: 'falha' })
}));

test('CIT-75 CA3: pedido sem domínio principal fica nao_enviado com SEM_DOMINIO', TAG, () => semEnvioInstrucoes({
  erro: 'SEM_DOMINIO',
  ajuste: ({ pedidoId }) => banco.admin.query('DELETE FROM pedido_dominio WHERE pedido_id = $1', [pedidoId])
}));

test('CIT-472: domínio principal novo recebe as instruções de DNS e o aviso de verificado', { tag: '@CIT-472' }, async () => {
  const instrucoes = await fluxoInstrucoes({ tipoDominio: 'novo' });
  assert.equal((await linhaDe(banco, instrucoes.linha.id)).estado, 'enviado');
  assert.equal(instrucoes.stub.mensagens.length, 1);
  const verificado = await fluxoVerificado({ tipoDominio: 'novo', dominio: 'outro-cliente.com.br' });
  assert.equal((await linhaDe(banco, verificado.linha.id)).estado, 'enviado');
  assert.equal(verificado.stub.mensagens.length, 1);
});

test('CIT-75 CA3: pedido inexistente nos refs fica nao_enviado com SEM_PEDIDO', TAG, () => semEnvioInstrucoes({
  erro: 'SEM_PEDIDO',
  ajuste: () => banco.admin.query('UPDATE email_envio SET refs = $1::jsonb', [JSON.stringify({ pedidoId: randomUUID() })])
}));

test('CIT-75 CA3: pedidoId fora do formato UUID nos refs fica nao_enviado com SEM_PEDIDO', TAG, () => semEnvioInstrucoes({
  erro: 'SEM_PEDIDO',
  ajuste: () => banco.admin.query('UPDATE email_envio SET refs = $1::jsonb', [JSON.stringify({ pedidoId: 'nao-e-uuid' })])
}));

test('CIT-75 CA3: aguardando sem registro MX ou TXT válido fica nao_enviado com SEM_INSTRUCOES', TAG, () => semEnvioInstrucoes({
  erro: 'SEM_INSTRUCOES', opcoes: { instrucoes: { origem: 'esperado', registros: [{ tipo: 'A', nome: DOMINIO, valor: '192.0.2.1' }] } }
}));

test('CIT-75 CA3: a ordem das regras põe JA_VERIFICADO antes de DNS_DIVERGENTE', TAG, () => semEnvioInstrucoes({
  erro: 'JA_VERIFICADO',
  ajuste: ({ dominioItemId }) => ajustarDominio(dominioItemId, { dnsEstado: 'divergente', verificado: true })
}));

test('CIT-75 CA3: configurado com ns vazio fica nao_enviado com SEM_INSTRUCOES e registra um warn só com códigos', TAG, async () => {
  const { stub } = await semEnvioInstrucoes({
    erro: 'SEM_INSTRUCOES',
    opcoes: { dnsEstado: 'configurado', instrucoes: { origem: 'zona', ns: [], registros: REGISTROS } }
  });
  assert.equal(stub.mensagens.length, 0);
  const avisos = captura.linhas().filter((l) => l.level === 40 && l.msg === 'instruções de DNS sem NS');
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].motivo, 'SEM_INSTRUCOES');
  assert.ok(typeof avisos[0].pedidoId === 'string');
});

test('CIT-75 CA3: configurado sem a chave ns também é SEM_INSTRUCOES com o warn', TAG, async () => {
  await semEnvioInstrucoes({
    erro: 'SEM_INSTRUCOES',
    opcoes: { dnsEstado: 'configurado', instrucoes: { origem: 'zona', registros: REGISTROS } }
  });
  assert.equal(captura.linhas().filter((l) => l.level === 40 && l.msg === 'instruções de DNS sem NS').length, 1);
});

test('CIT-75 CA3: o estado lido no envio decide, não o do payload (o payload segue aguardando_dns_externo)', TAG, async () => {
  const stub = await novoStub();
  const pedido = await semear();
  const eventoId = await gravarEvento('dns_processado', {
    pedidoId: pedido.pedidoId,
    payload: { pedidoId: pedido.pedidoId, dominioItemId: pedido.dominioItemId, estado: 'aguardando_dns_externo', dkim: 'configurado' }
  });
  await consumirInstrucoes(eventoId);
  await ajustarDominio(pedido.dominioItemId, { dnsEstado: 'divergente' });
  const linha = await envioDaChave(`dns_instrucoes-${pedido.pedidoId}`);
  await enviar(linha, stub);
  assert.equal(stub.mensagens.length, 0);
  assert.equal((await linhaDe(banco, linha.id)).erro_codigo, 'DNS_DIVERGENTE');
});

test('CIT-75 CA3: DNS_DIVERGENTE corrigido e reiniciarEnvio reabrem a linha, que o handler então envia', TAG, async () => {
  const { stub, linha, dominioItemId } = await fluxoInstrucoes({}, {
    aposConsumir: ({ dominioItemId: id }) => ajustarDominio(id, { dnsEstado: 'divergente' })
  });
  const negada = await linhaDe(banco, linha.id);
  assert.equal(negada.erro_codigo, 'DNS_DIVERGENTE');
  assert.equal(stub.mensagens.length, 0);
  await ajustarDominio(dominioItemId, { dnsEstado: 'aguardando_dns_externo' });
  assert.equal(await reiniciarEnvio(banco.app, linha.id), true);
  const reaberta = await linhaDe(banco, linha.id);
  assert.equal(reaberta.estado, 'pendente');
  assert.equal(reaberta.geracao, negada.geracao + 1);
  await enviar(reaberta, stub);
  assert.equal(stub.mensagens.length, 1);
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
});

test('CIT-75 CA3: reiniciarEnvio não reabre uma linha já enviada', TAG, async () => {
  const { linha } = await fluxoInstrucoes();
  assert.equal(await reiniciarEnvio(banco.app, linha.id), false);
});

// --- CA4 ------------------------------------------------------------------

test('CIT-75 CA4: DKIM pendente traz a frase do DKIM e nenhum _domainkey', TAG, async () => {
  const { stub } = await fluxoInstrucoes({
    dkimEstado: 'pendente', instrucoes: { origem: 'esperado', registros: REGISTROS_SEM_DKIM }
  }, { dkimDoEvento: 'pendente' });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) {
    assert.ok(corpo.includes('A chave DKIM ainda está sendo gerada'));
    assert.ok(corpo.includes('aba DNS do painel'));
    assert.doesNotMatch(corpo, /_domainkey/);
  }
});

test('CIT-75 CA4: dkim_estado nulo conta como pendente e traz a frase do DKIM', TAG, async () => {
  const { stub } = await fluxoInstrucoes({
    dkimEstado: null, instrucoes: { origem: 'esperado', registros: REGISTROS_SEM_DKIM }
  });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) assert.ok(corpo.includes('A chave DKIM ainda está sendo gerada'));
});

test('CIT-75 CA4: dkim configurado sem o registro _domainkey nas instruções traz a frase do DKIM', TAG, async () => {
  const { stub } = await fluxoInstrucoes({
    dkimEstado: 'configurado', instrucoes: { origem: 'esperado', registros: REGISTROS_SEM_DKIM }
  });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) {
    assert.ok(corpo.includes('A chave DKIM ainda está sendo gerada'));
    assert.doesNotMatch(corpo, /_domainkey/);
  }
});

test('CIT-75 CA4: DKIM relido pela #74 depois do evento entra na lista e a frase some', TAG, async () => {
  const stub = await novoStub();
  const pedido = await semear({ dkimEstado: 'pendente', instrucoes: { origem: 'esperado', registros: REGISTROS_SEM_DKIM } });
  await consumirInstrucoes(await eventoInstrucoes(pedido.pedidoId, { dkim: 'pendente' }));
  await ajustarDominio(pedido.dominioItemId, { dkimEstado: 'configurado', instrucoes: INSTRUCOES });
  await enviar(await envioDaChave(`dns_instrucoes-${pedido.pedidoId}`), stub);
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) {
    assert.ok(corpo.includes('v=DKIM1; k=rsa; p=CHAVE-PUBLICA-STUB'));
    assert.doesNotMatch(corpo, /A chave DKIM ainda está sendo gerada/);
  }
});

test('CIT-75 CA4: DKIM pendente no configurado não traz a frase (só os NS)', TAG, async () => {
  const { stub } = await fluxoInstrucoes({ dnsEstado: 'configurado', dkimEstado: 'pendente', instrucoes: INSTRUCOES_ZONA });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  for (const corpo of [html, texto]) assert.doesNotMatch(corpo, /A chave DKIM ainda está sendo gerada/);
});

// --- CA5 ------------------------------------------------------------------

const SEM_LINK = (corpo) => {
  assert.doesNotMatch(corpo, /href=/);
  assert.doesNotMatch(corpo, /painel\.html/);
  assert.doesNotMatch(corpo, /aba DNS do painel/);
};

test('CIT-75 CA5: instruções sem base de URL saem sem link, sem a frase do painel e com o aviso ao suporte', TAG, async () => {
  const { stub, linha } = await fluxoInstrucoes({
    dkimEstado: 'pendente', instrucoes: { origem: 'esperado', registros: REGISTROS_SEM_DKIM }
  }, { painelUrlBase: undefined, dkimDoEvento: 'pendente' });
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
  assert.equal(stub.mensagens.length, 1);
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  SEM_LINK(html);
  SEM_LINK(texto);
  for (const corpo of [html, texto]) {
    assert.ok(corpo.includes('fale com o suporte do CITMail'));
    assert.ok(corpo.includes('48 horas'));
  }
});

test('CIT-75 CA5: instruções sem base de URL e com DKIM pronto continuam completas, sem a frase do painel', TAG, async () => {
  const { stub } = await fluxoInstrucoes({}, { painelUrlBase: undefined });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  SEM_LINK(html);
  SEM_LINK(texto);
  assert.ok(texto.includes(DKIM));
});

test('CIT-75 CA5: domínio verificado sem base de URL sai completo, sem link e sem a frase do painel', TAG, async () => {
  const { stub, linha } = await fluxoVerificado({}, { painelUrlBase: undefined });
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
  assert.equal(stub.mensagens.length, 1);
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  SEM_LINK(html);
  SEM_LINK(texto);
  for (const corpo of [html, texto]) {
    assert.ok(corpo.includes('estão corretos: o domínio está verificado no CITMail'));
    assert.ok(corpo.includes('Suas caixas já podem enviar e receber mensagens com o seu domínio.'));
  }
});

test('CIT-75 CA5: sem base de URL nenhuma linha termina com SEM_URL_PAINEL', TAG, async () => {
  await fluxoInstrucoes({}, { painelUrlBase: undefined });
  await fluxoVerificado({}, { painelUrlBase: undefined });
  const { rows: [{ n }] } = await banco.admin.query(
    `SELECT count(*) FILTER (WHERE erro_codigo = 'SEM_URL_PAINEL') AS n FROM email_envio`
  );
  assert.equal(Number(n), 0);
});

test('CIT-75 CA5: contato_email inválido e sem base de URL fica nao_enviado com SEM_DESTINATARIO (destinatário antes da URL)', TAG, async () => {
  const { stub, linha } = await fluxoInstrucoes({ email: 'a@exemplo.test,b@exemplo.test' }, { painelUrlBase: undefined });
  const gravada = await linhaDe(banco, linha.id);
  assert.equal(stub.mensagens.length, 0);
  assert.equal(gravada.estado, 'nao_enviado');
  assert.equal(gravada.erro_codigo, 'SEM_DESTINATARIO');
});

test('CIT-75 CA5: o verificado com contato_email inválido e sem base de URL também é SEM_DESTINATARIO', TAG, async () => {
  const { stub, linha } = await fluxoVerificado({ email: 'a@exemplo.test,b@exemplo.test' }, { painelUrlBase: undefined });
  const gravada = await linhaDe(banco, linha.id);
  assert.equal(stub.mensagens.length, 0);
  assert.equal(gravada.erro_codigo, 'SEM_DESTINATARIO');
});

// --- CA6 ------------------------------------------------------------------

test('CIT-75 CA6: dominio_verificado gera uma linha com modelo, chave, refs e evento', TAG, async () => {
  const { linha, pedidoId, dominioItemId, eventoId } = await fluxoVerificado();
  const gravada = await linhaDe(banco, linha.id);
  assert.equal((await envios()).length, 1);
  assert.equal(gravada.modelo, 'dominio_verificado');
  assert.equal(gravada.chave_idempotencia, `dominio_verificado-${dominioItemId}`);
  assert.deepEqual(gravada.refs, { pedidoId, dominioItemId });
  assert.equal(gravada.evento_id, eventoId);
  assert.equal(gravada.estado, 'enviado');
});

test('CIT-75 CA6: a mensagem tem o assunto fixo, o domínio, a frase de verificado e o link', TAG, async () => {
  const { stub } = await fluxoVerificado();
  assert.equal(stub.mensagens.length, 1);
  assert.deepEqual(stub.mensagens[0].rcptTo, [ENDERECO]);
  const { assunto, html, texto } = lerMensagem(stub.mensagens[0]);
  assert.equal(assunto, 'Seu domínio está verificado no CITMail');
  assert.equal(ASSUNTO_DOMINIO_VERIFICADO, 'Seu domínio está verificado no CITMail');
  for (const corpo of [html, texto]) {
    assert.ok(corpo.includes(DOMINIO));
    assert.ok(corpo.includes('está verificado'));
    assert.ok(corpo.includes(LINK));
    assert.ok(corpo.includes('O status de cada registro fica na aba DNS do painel'));
  }
  assert.ok(html.includes(`href="${LINK}"`));
  assert.match(texto, /^Olá, Fulano Ficticio\.$/m);
});

test('CIT-75 CA6: o mesmo evento processado duas vezes mantém uma linha e uma mensagem', TAG, async () => {
  const stub = await novoStub();
  const pedido = await semear({ verificado: true });
  const eventoId = await eventoVerificado(pedido.pedidoId, pedido.dominioItemId);
  await consumirVerificado(eventoId);
  await consumirVerificado(eventoId);
  const chave = `dominio_verificado-${pedido.dominioItemId}`;
  assert.equal(await total(chave), 1);
  await enviar(await envioDaChave(chave), stub);
  assert.equal(stub.mensagens.length, 1);
});

test('CIT-75 CA6: um 2º evento do mesmo domínio, com outra chave de evento, mantém uma linha e uma mensagem', TAG, async () => {
  const stub = await novoStub();
  const pedido = await semear({ verificado: true });
  await consumirVerificado(await eventoVerificado(pedido.pedidoId, pedido.dominioItemId));
  await consumirVerificado(await eventoVerificado(pedido.pedidoId, pedido.dominioItemId));
  const chave = `dominio_verificado-${pedido.dominioItemId}`;
  assert.equal(await total(chave), 1);
  const linha = await envioDaChave(chave);
  await enviar(linha, stub);
  await enviar(linha, stub);
  assert.equal(stub.mensagens.length, 1);
});

test('CIT-75 CA6: dns_verificado_em nulo no envio fica nao_enviado com NAO_VERIFICADO', TAG, async () => {
  const { stub, linha } = await fluxoVerificado({}, {
    aposConsumir: ({ dominioItemId }) => ajustarDominio(dominioItemId, { verificado: false })
  });
  const gravada = await linhaDe(banco, linha.id);
  assert.equal(stub.mensagens.length, 0);
  assert.equal(gravada.estado, 'nao_enviado');
  assert.equal(gravada.erro_codigo, 'NAO_VERIFICADO');
});

test('CIT-75 CA6: dominioItemId de outro pedido fica nao_enviado com SEM_DOMINIO', TAG, async () => {
  const stub = await novoStub();
  const pedido = await semear({ verificado: true });
  const outro = await semear({ verificado: true, dominio: 'outro-cliente.com.br' });
  const eventoId = await eventoVerificado(pedido.pedidoId, outro.dominioItemId);
  await consumirVerificado(eventoId);
  const linha = await envioDaChave(`dominio_verificado-${outro.dominioItemId}`);
  await enviar(linha, stub);
  const gravada = await linhaDe(banco, linha.id);
  assert.equal(stub.mensagens.length, 0);
  assert.equal(gravada.estado, 'nao_enviado');
  assert.equal(gravada.erro_codigo, 'SEM_DOMINIO');
});

test('CIT-75 CA6: pedido cancelado no envio do verificado fica nao_enviado com PEDIDO_INATIVO', TAG, async () => {
  const { stub, linha } = await fluxoVerificado({}, {
    aposConsumir: ({ pedidoId }) => banco.admin.query(`UPDATE pedido SET estado = 'cancelado' WHERE id = $1`, [pedidoId])
  });
  assert.equal(stub.mensagens.length, 0);
  assert.equal((await linhaDe(banco, linha.id)).erro_codigo, 'PEDIDO_INATIVO');
});

test('CIT-75 CA6: item de domínio inexistente nos refs fica nao_enviado com SEM_PEDIDO', TAG, async () => {
  const { stub, linha } = await fluxoVerificado({}, {
    aposConsumir: ({ pedidoId }) => banco.admin.query('UPDATE email_envio SET refs = $1::jsonb', [
      JSON.stringify({ pedidoId, dominioItemId: randomUUID() })
    ])
  });
  assert.equal(stub.mensagens.length, 0);
  assert.equal((await linhaDe(banco, linha.id)).erro_codigo, 'SEM_PEDIDO');
});

test('CIT-75 CA6: fatura retida no envio do verificado fica nao_enviado com PEDIDO_INATIVO', TAG, async () => {
  const { stub, linha } = await fluxoVerificado({}, {
    aposConsumir: ({ pedidoId }) => banco.admin.query('UPDATE pedido SET fatura_retida = true WHERE id = $1', [pedidoId])
  });
  assert.equal(stub.mensagens.length, 0);
  assert.equal((await linhaDe(banco, linha.id)).erro_codigo, 'PEDIDO_INATIVO');
});

test('CIT-75 CA6: domínio com papel extra no verificado fica nao_enviado com SEM_DOMINIO', TAG, async () => {
  // O CHECK da tabela só aceita `extra` com `novo`.
  const { stub, linha } = await fluxoVerificado({}, {
    aposConsumir: ({ dominioItemId }) => banco.admin.query(
      "UPDATE pedido_dominio SET papel = 'extra', tipo = 'novo' WHERE id = $1", [dominioItemId]
    )
  });
  assert.equal(stub.mensagens.length, 0);
  assert.equal((await linhaDe(banco, linha.id)).erro_codigo, 'SEM_DOMINIO');
});

test('CIT-75 CA6: pedido inexistente nos refs do verificado fica nao_enviado com SEM_PEDIDO', TAG, async () => {
  const { stub, linha } = await fluxoVerificado({}, {
    aposConsumir: ({ dominioItemId }) => banco.admin.query('UPDATE email_envio SET refs = $1::jsonb', [
      JSON.stringify({ pedidoId: randomUUID(), dominioItemId })
    ])
  });
  assert.equal(stub.mensagens.length, 0);
  assert.equal((await linhaDe(banco, linha.id)).erro_codigo, 'SEM_PEDIDO');
});

test('CIT-75 CA6: regressão do DNS depois do evento continua enviando, porque dns_verificado_em fica intacto', TAG, async () => {
  const { stub, linha } = await fluxoVerificado({}, {
    aposConsumir: ({ dominioItemId }) => ajustarDominio(dominioItemId, { dnsEstado: 'divergente' })
  });
  assert.equal(stub.mensagens.length, 1);
  assert.equal((await linhaDe(banco, linha.id)).estado, 'enviado');
});

// --- CA7 ------------------------------------------------------------------

test('CIT-75 CA7: o mesmo evento de instruções processado duas vezes mantém uma linha e uma mensagem', TAG, async () => {
  const stub = await novoStub();
  const pedido = await semear();
  const eventoId = await eventoInstrucoes(pedido.pedidoId);
  await consumirInstrucoes(eventoId);
  await consumirInstrucoes(eventoId);
  const chave = `dns_instrucoes-${pedido.pedidoId}`;
  assert.equal(await total(chave), 1);
  await enviar(await envioDaChave(chave), stub);
  assert.equal(stub.mensagens.length, 1);
});

test('CIT-75 CA7: um 2º dns_processado do mesmo pedido, com outro evento, não cria nova linha', TAG, async () => {
  const pedido = await semear();
  await consumirInstrucoes(await eventoInstrucoes(pedido.pedidoId));
  await consumirInstrucoes(await eventoInstrucoes(pedido.pedidoId));
  const chave = `dns_instrucoes-${pedido.pedidoId}`;
  assert.equal(await total(chave), 1);
  const cliente = await banco.app.connect();
  try {
    const repetido = await solicitarEmail(cliente, {
      eventoId: randomUUID(), chaveIdempotencia: chave, modelo: 'dns_instrucoes', refs: { pedidoId: pedido.pedidoId }
    }, modelosPadrao);
    assert.equal(repetido.criado, false);
  } finally {
    cliente.release();
  }
});

test('CIT-75 CA7: pedidos distintos geram linhas distintas (um e-mail por fato)', TAG, async () => {
  const a = await semear();
  const b = await semear({ dominio: 'outro-cliente.com.br' });
  await consumirInstrucoes(await eventoInstrucoes(a.pedidoId));
  await consumirInstrucoes(await eventoInstrucoes(b.pedidoId));
  assert.equal((await envios()).length, 2);
});

// --- CA8 ------------------------------------------------------------------

const instrucoesHostis = {
  origem: 'esperado',
  registros: REGISTROS.map((r) => (r.nome.startsWith('_dmarc.') ? { ...r, valor: VALOR_HOSTIL } : r))
};

test('CIT-75 CA8: valor de registro hostil sai escapado no HTML, sem script', TAG, async () => {
  const { stub } = await fluxoInstrucoes({ instrucoes: instrucoesHostis });
  const { html } = lerMensagem(stub.mensagens[0]);
  assert.ok(html.includes('&lt;script&gt;&amp;&#39;&quot;'));
  assert.ok(!html.includes('<script>'));
});

test('CIT-75 CA8: nome hostil sai escapado no HTML e sem a quebra de linha injetada no texto', TAG, async () => {
  const { stub } = await fluxoInstrucoes({ nome: NOME_HOSTIL });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt; &amp; &quot;a&quot;'));
  assert.match(texto, /^Olá, .*X\.$/m);
  assert.ok(!texto.split(/\r?\n/).some((linha) => linha.startsWith('X')));
});

test('CIT-75 CA8: o assunto é a constante, mesmo com nome e valores hostis', TAG, async () => {
  const { stub } = await fluxoInstrucoes({ nome: NOME_HOSTIL, instrucoes: instrucoesHostis });
  assert.equal(lerMensagem(stub.mensagens[0]).assunto, ASSUNTO_DNS_INSTRUCOES);
});

test('CIT-75 CA8: nome hostil no verificado sai escapado e o assunto segue a constante', TAG, async () => {
  const { stub } = await fluxoVerificado({ nome: NOME_HOSTIL });
  const { assunto, html, texto } = lerMensagem(stub.mensagens[0]);
  assert.equal(assunto, ASSUNTO_DOMINIO_VERIFICADO);
  assert.ok(!html.includes('<script>'));
  assert.ok(!texto.split(/\r?\n/).some((linha) => linha.startsWith('X')));
});

test('CIT-75 CA8: com base de URL há exatamente um href e ele é o link do painel', TAG, async () => {
  const { stub } = await fluxoInstrucoes({ instrucoes: instrucoesHostis });
  const { html } = lerMensagem(stub.mensagens[0]);
  assert.equal((html.match(/href="/g) ?? []).length, 1);
  assert.ok(html.includes(`href="${LINK}"`));
});

test('CIT-75 CA8: sem base de URL não há href, mesmo com valores hostis', TAG, async () => {
  const { stub } = await fluxoInstrucoes({ instrucoes: instrucoesHostis }, { painelUrlBase: undefined });
  assert.equal((lerMensagem(stub.mensagens[0]).html.match(/href="/g) ?? []).length, 0);
});

test('CIT-75 CA8: o verificado com base de URL tem exatamente um href, o do painel', TAG, async () => {
  const { stub } = await fluxoVerificado();
  const { html } = lerMensagem(stub.mensagens[0]);
  assert.equal((html.match(/href="/g) ?? []).length, 1);
  assert.ok(html.includes(`href="${LINK}"`));
});

test('CIT-75 CA8: caracteres invisíveis e bidi no valor do SPF saem removidos do HTML e do texto', TAG, async () => {
  const spfSujo = 'v=spf1‮ include​:spf.emailemnuvem.com.br -all';
  const { stub } = await fluxoInstrucoes({
    instrucoes: { origem: 'esperado', registros: REGISTROS.map((r) => (r.valor === SPF ? { ...r, valor: spfSujo } : r)) }
  });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.doesNotMatch(html + texto, INVISIVEIS);
  assert.ok(html.includes(SPF));
  assert.ok(texto.includes(SPF));
});

test('CIT-75 CA8: isolados de direção, BOM e demais caracteres de formato saem removidos do HTML e do texto', TAG, async () => {
  const spfSujo = 'v=spf1\u2067 include\u2069:spf.emailemnuvem.com.br\uFEFF -all\u2060\u00AD';
  const { stub } = await fluxoInstrucoes({
    instrucoes: { origem: 'esperado', registros: REGISTROS.map((r) => (r.valor === SPF ? { ...r, valor: spfSujo } : r)) }
  });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.doesNotMatch(html + texto, INVISIVEIS);
  assert.ok(html.includes(SPF));
  assert.ok(texto.includes(SPF));
});

test('CIT-75 CA8: registro cujo valor ou nome só tem caracteres de controle ou invisíveis é descartado', TAG, async () => {
  const lixo = [
    { tipo: 'TXT', nome: DOMINIO, valor: '\u0007\u200B' },
    { tipo: 'TXT', nome: '\u0001\uFEFF', valor: 'valor-orfao-stub' }
  ];
  const { stub } = await fluxoInstrucoes({
    instrucoes: { origem: 'esperado', registros: [...REGISTROS, ...lixo] }
  });
  const { texto } = lerMensagem(stub.mensagens[0]);
  assert.equal((texto.match(/^- (MX|TXT) \| /gm) ?? []).length, 5);
  assert.ok(!texto.includes('valor-orfao-stub'));
});

test('CIT-75 CA8: caractere invisível no nome do domínio sai removido das instruções e do verificado', TAG, async () => {
  const sujo = 'exemplo‏-cliente.com.br';
  const instrucoes = await fluxoInstrucoes({ dominio: sujo });
  const verificado = await fluxoVerificado({ dominio: 'exemplo‏-cliente.com.br' });
  for (const stub of [instrucoes.stub, verificado.stub]) {
    const { html, texto } = lerMensagem(stub.mensagens[0]);
    assert.doesNotMatch(html + texto, INVISIVEIS);
    assert.ok(texto.includes(DOMINIO));
  }
});

test('CIT-75 CA8: caractere invisível no NS e no nome do cliente sai removido', TAG, async () => {
  const { stub } = await fluxoInstrucoes({
    dnsEstado: 'configurado', nome: 'Fulano‎ Ficticio',
    instrucoes: { origem: 'zona', ns: ['ns1‪.emailemnuvem.com.br', ...NS.slice(1)], registros: REGISTROS }
  });
  const { html, texto } = lerMensagem(stub.mensagens[0]);
  assert.doesNotMatch(html + texto, INVISIVEIS);
  assert.ok(texto.includes('ns1.emailemnuvem.com.br'));
  assert.match(texto, /^Olá, Fulano Ficticio\.$/m);
});

test('CIT-75 CA8: no máximo 20 registros e 10 NS entram na mensagem', TAG, async () => {
  const muitos = Array.from({ length: 25 }, (_, i) => ({ tipo: 'TXT', nome: `r${i}.${DOMINIO}`, valor: `valor-${i}` }));
  const { stub } = await fluxoInstrucoes({ instrucoes: { origem: 'esperado', registros: muitos } });
  assert.equal((lerMensagem(stub.mensagens[0]).texto.match(/^- (MX|TXT) \| /gm) ?? []).length, 20);
  const nsMuitos = Array.from({ length: 12 }, (_, i) => `ns${i}.emailemnuvem.com.br`);
  const zona = await fluxoInstrucoes({
    dnsEstado: 'configurado', dominio: 'zona-cliente.com.br', instrucoes: { origem: 'zona', ns: nsMuitos, registros: [] }
  });
  assert.equal((lerMensagem(zona.stub.mensagens[0]).texto.match(/^- ns\d+\.emailemnuvem\.com\.br$/gm) ?? []).length, 10);
});

// --- CA9 ------------------------------------------------------------------

const CONSUMIDORES = [
  ['email_dns_instrucoes', 'dns_processado', (pedidoId, resto) => gravarEvento('dns_processado', {
    pedidoId, payload: { pedidoId, dominioItemId: randomUUID(), estado: 'aguardando_dns_externo', dkim: 'configurado' }, ...resto
  })],
  ['email_dominio_verificado', 'dominio_verificado', (pedidoId, resto) => gravarEvento('dominio_verificado', {
    pedidoId, payload: { pedidoId, dominioItemId: randomUUID(), verificadoEm: VERIFICADO_EM }, ...resto
  })]
];

for (const [consumidor, nomeEvento, gravar] of CONSUMIDORES) {
  test(`CIT-75 CA9: ${consumidor} com agregado que não é pedido lança UnrecoverableError, sem marca nem linha`, TAG, async () => {
    const { pedidoId } = await semear({ verificado: true });
    const eventoId = await gravar(pedidoId, { agregadoTipo: 'assinatura' });
    await assert.rejects(consumir(consumidor, eventoId), UnrecoverableError);
    await semMarcaNemLinha();
  });

  test(`CIT-75 CA9: ${consumidor} com agregado_id fora do formato UUID lança UnrecoverableError, sem marca nem linha`, TAG, async () => {
    const { pedidoId } = await semear({ verificado: true });
    const eventoId = await gravar(pedidoId, { agregadoId: 'nao-e-uuid' });
    await assert.rejects(consumir(consumidor, eventoId), UnrecoverableError);
    await semMarcaNemLinha();
  });

  test(`CIT-75 CA9: ${consumidor} com payload.pedidoId diferente do agregado lança UnrecoverableError, sem marca nem linha`, TAG, async () => {
    const { pedidoId } = await semear({ verificado: true });
    const eventoId = await gravarEvento(nomeEvento, {
      pedidoId, payload: { pedidoId: randomUUID(), dominioItemId: randomUUID(), verificadoEm: VERIFICADO_EM }
    });
    await assert.rejects(consumir(consumidor, eventoId), UnrecoverableError);
    await semMarcaNemLinha();
  });
}

test('CIT-75 CA9: o verificado com payload.dominioItemId fora do formato UUID lança UnrecoverableError, sem marca nem linha', TAG, async () => {
  const { pedidoId } = await semear({ verificado: true });
  const eventoId = await gravarEvento('dominio_verificado', {
    pedidoId, payload: { pedidoId, dominioItemId: 'nao-e-uuid', verificadoEm: VERIFICADO_EM }
  });
  await assert.rejects(consumirVerificado(eventoId), UnrecoverableError);
  await semMarcaNemLinha();
});

// --- CA10 -----------------------------------------------------------------

const NOVOS = /^email_(dns_instrucoes|dominio_verificado)$/;
const novosDe = (registro) => Object.keys(registro).filter((nome) => NOVOS.test(nome)).sort();
const OS_DOIS = ['email_dns_instrucoes', 'email_dominio_verificado'];

test('CIT-75 CA10: com dns desligado nenhuma combinação de painel, serviço de e-mail e filas registra os dois', TAG, () => {
  for (const painelHabilitado of [false, true]) {
    for (const servicoEmailHabilitado of [false, true]) {
      for (const filas of [undefined, criarFilasFalsas()]) {
        const registro = consumidoresDoAmbiente({ painelHabilitado, filas, servicoEmailHabilitado, dnsHabilitado: false });
        assert.deepEqual(novosDe(registro), []);
      }
    }
  }
});

test('CIT-75 CA10: dns e serviço de e-mail ligados, sem painel e sem filas, registram os dois', TAG, () => {
  const registro = consumidoresDoAmbiente({
    painelHabilitado: false, filas: undefined, servicoEmailHabilitado: true, dnsHabilitado: true
  });
  assert.deepEqual(novosDe(registro), OS_DOIS);
  validarConsumidores(registro);
});

test('CIT-75 CA10: dns e serviço de e-mail ligados, sem painel e com filas, registram os dois e o dns_dominio da #333', TAG, () => {
  const registro = consumidoresDoAmbiente({
    painelHabilitado: false, filas: criarFilasFalsas(), servicoEmailHabilitado: true, dnsHabilitado: true
  });
  assert.deepEqual(novosDe(registro), OS_DOIS);
  assert.ok(registro.dns_dominio);
  validarConsumidores(registro);
});

test('CIT-75 CA10: dns, serviço de e-mail e painel ligados, com filas, registram os dois', TAG, () => {
  const registro = consumidoresDoAmbiente({
    painelHabilitado: true, filas: criarFilasFalsas(), servicoEmailHabilitado: true, dnsHabilitado: true
  });
  assert.deepEqual(novosDe(registro), OS_DOIS);
  validarConsumidores(registro);
});

test('CIT-75 CA10: só a flag do dns decide, sem depender do painel, das filas nem do serviço de e-mail', TAG, () => {
  for (const painelHabilitado of [false, true]) {
    for (const servicoEmailHabilitado of [false, true]) {
      for (const filas of [undefined, criarFilasFalsas()]) {
        const registro = consumidoresDoAmbiente({ painelHabilitado, filas, servicoEmailHabilitado, dnsHabilitado: true });
        assert.deepEqual(novosDe(registro), OS_DOIS);
      }
    }
  }
});

test('CIT-75 CA10: tudo desligado devolve consumidoresPadrao; com filas, só mais o alerta de aprovação da exclusão (CIT-382)', TAG, () => {
  assert.equal(consumidoresDoAmbiente({
    painelHabilitado: false, filas: undefined, servicoEmailHabilitado: false, dnsHabilitado: false
  }), consumidoresPadrao);
  assert.deepEqual(Object.keys(consumidoresDoAmbiente({
    painelHabilitado: false, filas: criarFilasFalsas(), servicoEmailHabilitado: false
  })), [...Object.keys(consumidoresPadrao), 'alerta_exclusao_aprovada', 'alerta_estorno']);
});

test('CIT-75 CA10: cada consumidor assina só o seu evento', TAG, () => {
  const registro = registroDoAmbiente();
  assert.deepEqual(registro.email_dns_instrucoes.eventos, ['dns_processado']);
  assert.deepEqual(registro.email_dominio_verificado.eventos, ['dominio_verificado']);
});

test('CIT-75 CA10: modelosPadrao e modelosForaDeProducao têm os 2 modelos novos e passam na validação', TAG, () => {
  for (const modelos of [modelosPadrao, modelosForaDeProducao]) {
    assert.ok(Object.hasOwn(modelos, 'dns_instrucoes'));
    assert.ok(Object.hasOwn(modelos, 'dominio_verificado'));
    assert.equal(modelos.dns_instrucoes.versao, 1);
    assert.equal(modelos.dominio_verificado.versao, 1);
  }
  validarModelos(modelosPadrao);
  validarModelos(modelosForaDeProducao);
});

// --- CA11 -----------------------------------------------------------------

const camposDeDados = (linha) => Object.keys(linha).filter((k) => !CAMPOS_FIXOS_DO_LOGGER.includes(k));

test('CIT-75 CA11: o log dos fluxos de CA1 a CA8 não traz domínio, registro, NS, chave DKIM nem endereço', TAG, async () => {
  await fluxoInstrucoes();
  await fluxoInstrucoes({ dnsEstado: 'configurado', dominio: 'zona-cliente.com.br', instrucoes: INSTRUCOES_ZONA });
  await fluxoInstrucoes({ dominio: 'dkim-cliente.com.br', dkimEstado: 'pendente', instrucoes: { origem: 'esperado', registros: REGISTROS_SEM_DKIM } }, { painelUrlBase: undefined });
  await fluxoInstrucoes({ dominio: 'hostil-cliente.com.br', nome: NOME_HOSTIL, instrucoes: instrucoesHostis });
  await fluxoInstrucoes({ dominio: 'divergente-cliente.com.br' }, {
    aposConsumir: ({ dominioItemId }) => ajustarDominio(dominioItemId, { dnsEstado: 'divergente' })
  });
  await fluxoInstrucoes({ dominio: 'semns-cliente.com.br', dnsEstado: 'configurado', instrucoes: { origem: 'zona', ns: [], registros: REGISTROS } });
  await fluxoVerificado();
  const texto = captura.texto();
  assert.ok(texto.length > 0);
  for (const marcador of MARCADORES_LOG) assert.ok(!texto.includes(marcador), `o log traz ${marcador}`);
  assert.doesNotMatch(texto, /Fulano|Ficticio/);
});

test('CIT-75 CA11: o log dos consumidores traz só pedidoId, envioId, criado (e dominioItemId no verificado)', TAG, async () => {
  const instrucoes = await semear();
  await consumirInstrucoes(await eventoInstrucoes(instrucoes.pedidoId));
  const verificado = await semear({ verificado: true, dominio: 'outro-cliente.com.br' });
  await consumirVerificado(await eventoVerificado(verificado.pedidoId, verificado.dominioItemId));
  const linhas = captura.linhas().filter((l) => 'criado' in l);
  assert.equal(linhas.length, 2);
  const [doInstrucoes, doVerificado] = linhas;
  assert.deepEqual(camposDeDados(doInstrucoes).sort(), ['criado', 'envioId', 'pedidoId']);
  assert.deepEqual(camposDeDados(doVerificado).sort(), ['criado', 'dominioItemId', 'envioId', 'pedidoId']);
  assert.equal(doInstrucoes.pedidoId, instrucoes.pedidoId);
  assert.equal(doInstrucoes.criado, true);
  assert.equal(doVerificado.dominioItemId, verificado.dominioItemId);
});

test('CIT-75 CA11: o log de forma das instruções traz estado, dkimPendente, quantidades e comLink, sem valores', TAG, async () => {
  const { pedidoId } = await fluxoInstrucoes();
  const forma = captura.linhas().filter((l) => l.msg === 'instruções de DNS montadas');
  assert.equal(forma.length, 1);
  const resto = Object.fromEntries(camposDeDados(forma[0]).filter((k) => k !== 'envioId').map((k) => [k, forma[0][k]]));
  assert.deepEqual(resto, {
    pedidoId, estado: 'aguardando_dns_externo', dkimPendente: false, registros: 5, ns: 0, comLink: true
  });
});

test('CIT-75 CA11: o log de forma do configurado conta os NS e o sem link marca comLink falso', TAG, async () => {
  await fluxoInstrucoes({ dnsEstado: 'configurado', instrucoes: INSTRUCOES_ZONA }, { painelUrlBase: undefined });
  const [forma] = captura.linhas().filter((l) => l.msg === 'instruções de DNS montadas');
  assert.equal(forma.estado, 'configurado');
  assert.equal(forma.ns, 3);
  assert.equal(forma.registros, 0);
  assert.equal(forma.comLink, false);
});

test('CIT-75 CA11: o log de forma do verificado traz pedidoId, dominioItemId e comLink', TAG, async () => {
  const { pedidoId, dominioItemId } = await fluxoVerificado();
  const forma = captura.linhas().filter((l) => l.msg === 'domínio verificado montado');
  assert.equal(forma.length, 1);
  assert.equal(forma[0].pedidoId, pedidoId);
  assert.equal(forma[0].dominioItemId, dominioItemId);
  assert.equal(forma[0].comLink, true);
  for (const campo of camposDeDados(forma[0])) assert.ok(['pedidoId', 'dominioItemId', 'comLink', 'envioId'].includes(campo), campo);
});

test('CIT-75 CA11: o log do sem envio traz envioId, modelo e erro_codigo', TAG, async () => {
  const { linha } = await fluxoInstrucoes({}, {
    aposConsumir: ({ dominioItemId }) => ajustarDominio(dominioItemId, { dnsEstado: 'divergente' })
  });
  const semEnvio = captura.linhas().filter((l) => l.msg === 'e-mail não enviado');
  assert.equal(semEnvio.length, 1);
  assert.equal(semEnvio[0].envioId, linha.id);
  assert.equal(semEnvio[0].modelo, 'dns_instrucoes');
  assert.equal(semEnvio[0].erro_codigo, 'DNS_DIVERGENTE');
});
