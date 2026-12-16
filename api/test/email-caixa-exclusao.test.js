// CIT-85 (M2 da segurança): aviso ao titular do pedido de exclusão de caixa: `caixa_exclusao_solicitada` →
// `email_caixa_exclusao_solicitada` → handler `email_enviar` com `modelosPadrao` e SMTP real apontado ao stub. Banco temporário
// migrado, papel da aplicação. Só dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { criarLogger } from '../src/log.js';
import { consumidoresDoAmbiente, processarEvento } from '../src/eventos/consumidores.js';
import { modelosPadrao } from '../src/email/modelos/index.js';
import { criarHandlerEmail } from '../src/email/servico.js';
import { criarTransporte } from '../src/email/transporte.js';
import { criarCapturaDeLog, decodificarQp, semearContaPainel, semearPedidoPainel } from './auxiliares.js';
import { REMETENTE, SENHA_SMTP } from './email-fixtures.js';
import { criarStubSmtp } from './stub-smtp.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-85' };
const EMAIL = 'titular@exemplo.com.br';
const CAIXA = 'vendas@empresa-ficticia.com.br';
const CONSUMIDOR = 'email_caixa_exclusao_solicitada';
const TRUNCAR = 'TRUNCATE email_envio, caixa_operacao, caixa_adicional, conta_titular, evento_processado, evento, cliente CASCADE';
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

/** Conta, pedido e operação de excluir `CAIXA`, pedida em 14/12/2026 22:30 (São Paulo), com o evento da rota. */
async function semear({ acao = 'excluir', payload } = {}) {
  const { contaId, clienteId } = await semearContaPainel(banco.admin, { email: EMAIL });
  const { pedidoId, assinaturaIds } = await semearPedidoPainel(banco.admin, {
    clienteId, dominios: [{ nome: 'empresa-ficticia.com.br', tipo: 'existente', papel: 'principal' }],
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_email85' }],
  });
  const { rows: [op] } = await banco.admin.query(
    `WITH c AS (INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho, estado) VALUES ($1, $2, $3, '5gb', 'excluindo') RETURNING id)
     INSERT INTO caixa_operacao (cliente_id, pedido_id, assinatura_id, caixa_id, acao, tipo, de, para, valor_esperado_centavos, autor_id, ip, criado_em)
     SELECT $1, $2, $4, c.id, $6, '5gb', 3, 3, 3000, $5, '127.0.0.1', '2026-12-15T01:30:00Z' FROM c RETURNING id`,
    [clienteId, pedidoId, CAIXA, assinaturaIds.contas, contaId, acao],
  );
  const eventoId = randomUUID();
  await banco.admin.query(
    `INSERT INTO evento (id, nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload, request_id)
     VALUES ($1, 'caixa_exclusao_solicitada', 1, 'conta_titular', $2, $3, $4::jsonb, 'req-ficticio-cit85')`,
    [eventoId, contaId, `caixa_exclusao_solicitada-${eventoId}`, JSON.stringify({ contaId, operacaoId: op.id, ...payload })],
  );
  return { contaId, operacaoId: op.id, eventoId };
}

const consumir = (eventoId) => processarEvento({ pool: banco.app, consumidor: CONSUMIDOR, tratar: consumidores[CONSUMIDOR].tratar, log }, { eventoId });
const envios = async () => (await banco.admin.query('SELECT * FROM email_envio')).rows;

test('CIT-85: o titular recebe 1 e-mail com o endereço, a data de São Paulo e o contato, sem link nem senha', TAG, async () => {
  const stub = await novoStub();
  const { contaId, operacaoId, eventoId } = await semear();
  await consumir(eventoId);
  await consumir(eventoId);
  const linhas = await envios();
  assert.equal(linhas.length, 1);
  assert.deepEqual(linhas[0].refs, { operacaoId, contaId });
  assert.equal(linhas[0].chave_idempotencia, `caixa_exclusao_solicitada-${operacaoId}`);
  await enviar(linhas[0].id, stub);
  assert.equal(stub.mensagens.length, 1);
  assert.deepEqual(stub.mensagens[0].rcptTo, [EMAIL]);
  const m = decodificarQp(stub.mensagens[0].data);
  assert.equal(m.assunto, 'Recebemos o pedido de exclusão de uma caixa do CITMail');
  for (const corpo of [m.texto, m.html]) {
    for (const frase of [`Recebemos, em 14/12/2026 às 22:30, o pedido de exclusão da caixa ${CAIXA}.`, 'não podem ser recuperadas', 'escreva para comercial@citmail.com.br.']) {
      assert.ok(corpo.includes(frase), frase);
    }
    assert.doesNotMatch(corpo, /https?:|href|senha/i);
  }
  assert.ok(!captura.texto().includes(EMAIL) && !captura.texto().includes(CAIXA), 'nenhum endereço no log');
});

test('CIT-85: operação de criar ou conta que não é a da operação: nada é enviado', TAG, async () => {
  const modelo = modelosPadrao.caixa_exclusao_solicitada;
  const { contaId, operacaoId } = await semear({ acao: 'criar' });
  assert.deepEqual(await modelo.carregar(banco.app, { operacaoId, contaId }), { semEnvio: 'SEM_OPERACAO' });
  await banco.admin.query(TRUNCAR);
  const outra = await semear();
  assert.deepEqual(await modelo.carregar(banco.app, { operacaoId: outra.operacaoId, contaId: randomUUID() }), { semEnvio: 'SEM_OPERACAO' });
  assert.deepEqual(await modelo.carregar(null, { operacaoId: 'x', contaId }), { semEnvio: 'SEM_OPERACAO' });
});

test('CIT-85: o consumidor recusa payload fora do contrato e só existe com o painel ligado', TAG, async () => {
  const { eventoId } = await semear({ payload: { operacaoId: 'x' } });
  await assert.rejects(consumir(eventoId), UnrecoverableError);
  assert.equal((await envios()).length, 0);
  assert.equal(consumidoresDoAmbiente({ painelHabilitado: false })[CONSUMIDOR], undefined);
});
