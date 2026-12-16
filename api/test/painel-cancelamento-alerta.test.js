// CIT-88 CA3: consumidor `alerta_cancelamento` (alerta à equipe a cada `cancelamento_solicitado`),
// com o papel da aplicação e a fila `alertas` do Redis de teste. Só dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { criarLogger } from '../src/log.js';
import {
  consumidoresDoAmbiente, consumidoresPadrao, criarHandlersDeConsumidores, processarEvento,
} from '../src/eventos/consumidores.js';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { criarAlertaCancelamento } from '../src/painel/consumidor-alerta-cancelamento.js';
import { criarCapturaDeLog, criarFilasTeste, semearContaPainel } from './auxiliares.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-88' };
const TAG289 = { tag: '@CIT-289' };
const EMAIL = 'titular@exemplo.com.br';
const COMENTARIO = 'Comentario-ficticio-do-titular';
const PROTOCOLO = 'CAN-20261201-7K3M9QX2';
const TRUNCAR = 'TRUNCATE solicitacao_cancelamento, conta_titular, evento_processado, evento, cliente CASCADE';

let banco;
let fila;
let captura;
let log;

before(async () => {
  banco = await criarBancoWebhook();
  fila = criarFilasTeste();
});

after(async () => {
  await fila?.fechar();
  await banco?.fechar();
});

beforeEach(async () => {
  await banco.admin.query(TRUNCAR);
  await fila.filas.alertas.obliterate({ force: true });
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'info', stream: captura.stream });
});

// Conta com uma solicitação aberta (com comentário, que nunca pode sair no alerta).
async function semearSolicitacao({ semData = false } = {}) {
  const { contaId, clienteId } = await semearContaPainel(banco.admin, { email: EMAIL });
  const { rows: [{ id }] } = await banco.admin.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, comentario, encerra_em)
     VALUES ($1, $2, $3, 'outro', $4, $5::date) RETURNING id`,
    [contaId, clienteId, PROTOCOLO, COMENTARIO, semData ? null : '2026-12-10'],
  );
  return { contaId, solicitacaoId: id };
}

async function gravarEvento({ contaId, agregadoTipo = 'conta_titular', payload }) {
  const id = randomUUID();
  await banco.admin.query(
    `INSERT INTO evento (id, nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload, request_id)
     VALUES ($1, 'cancelamento_solicitado', 1, $2, $3, $4, $5::jsonb, 'req-ficticio-cit88')`,
    [id, agregadoTipo, contaId, `cancelamento_solicitado-${id}`, JSON.stringify(payload)],
  );
  return id;
}

const payloadDe = ({ contaId, solicitacaoId }) => ({
  contaId, solicitacaoId, assinaturaIds: [randomUUID()], protocolo: PROTOCOLO, encerraEm: '2026-12-10',
});

function consumir(eventoId, filas = fila.filas) {
  return processarEvento({
    pool: banco.app, consumidor: 'alerta_cancelamento', tratar: criarAlertaCancelamento({ filas }).tratar, log,
  }, { eventoId });
}

const marcas = async () => (await banco.admin.query(
  "SELECT 1 FROM evento_processado WHERE consumidor = 'alerta_cancelamento'",
)).rowCount;

async function jobsDeAlerta() {
  return fila.filas.alertas.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'paused', 'prioritized']);
}

test('CIT-88 CA3: evento processado → 1 job em alertas com jobId e data exatos, sem dado pessoal; reprocessar não duplica', TAG, async () => {
  const semeado = await semearSolicitacao();
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadDe(semeado) });

  await consumir(eventoId);

  const jobs = await jobsDeAlerta();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, `alerta-cancelamento-${semeado.solicitacaoId}`);
  assert.equal(jobs[0].name, 'cancelamento');
  assert.deepStrictEqual(jobs[0].data, {
    tipo: 'cancelamento', solicitacaoId: semeado.solicitacaoId, contaId: semeado.contaId, protocolo: PROTOCOLO, encerraEm: '2026-12-10',
  });
  assert.equal(await marcas(), 1);

  await consumir(eventoId);
  assert.ok(captura.linhas().some((l) => l.msg === 'evento já processado'));
  assert.equal((await jobsDeAlerta()).length, 1);

  const texto = JSON.stringify(jobs[0].data) + captura.texto();
  for (const proibido of [COMENTARIO, EMAIL, 'outro', 'Titular']) assert.ok(!texto.includes(proibido), proibido);
});

test('CIT-88 CA3: tratar chamado duas vezes direto (sem a marca) → 1 job pelo jobId', TAG, async () => {
  const semeado = await semearSolicitacao();
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadDe(semeado) });
  const { rows: [evento] } = await banco.admin.query('SELECT * FROM evento WHERE id = $1', [eventoId]);
  const { tratar } = criarAlertaCancelamento({ filas: fila.filas });
  await tratar({ cliente: banco.app, evento, log });
  await tratar({ cliente: banco.app, evento, log });
  assert.equal((await jobsDeAlerta()).length, 1);
});

test('CIT-88 CA3: fila que lança → erro, sem marca nem job', TAG, async () => {
  const semeado = await semearSolicitacao();
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadDe(semeado) });
  const filaFora = { alertas: { add: async () => { throw new Error('redis fora'); } } };
  await assert.rejects(consumir(eventoId, filaFora), /redis fora/);
  assert.equal(await marcas(), 0);
  assert.equal((await jobsDeAlerta()).length, 0);
});

test('CIT-88 CA3: agregado, payload ou solicitação divergentes → UnrecoverableError, sem marca nem job', TAG, async () => {
  const semeado = await semearSolicitacao();
  const outraConta = (await semearContaPainel(banco.admin, { email: 'outra@exemplo.com.br' })).contaId;
  const base = payloadDe(semeado);
  const casos = [
    ['agregado pedido', { contaId: semeado.contaId, agregadoTipo: 'pedido', payload: base }],
    ['contaId divergente', { contaId: semeado.contaId, payload: { ...base, contaId: outraConta } }],
    ['solicitacaoId inválido', { contaId: semeado.contaId, payload: { ...base, solicitacaoId: 'x' } }],
    ['protocolo fora do formato', { contaId: semeado.contaId, payload: { ...base, protocolo: 'CAN-1' } }],
    ['data fora do formato', { contaId: semeado.contaId, payload: { ...base, encerraEm: '10/12/2026' } }],
    ['data divergente da solicitação', { contaId: semeado.contaId, payload: { ...base, encerraEm: '2026-12-11' } }],
    ['solicitação inexistente', { contaId: semeado.contaId, payload: { ...base, solicitacaoId: randomUUID() } }],
    ['solicitação de outra conta', { contaId: outraConta, payload: { ...base, contaId: outraConta } }],
  ];
  for (const [caso, dados] of casos) {
    await assert.rejects(consumir(await gravarEvento(dados)), { name: 'UnrecoverableError' }, caso);
  }
  assert.equal(await marcas(), 0);
  assert.equal((await jobsDeAlerta()).length, 0);
});

test('CIT-88 CA3: consumidoresDoAmbiente registra alerta_cancelamento só com a flag e filas', TAG, () => {
  const filas = { alertas: { add: async () => {} } };
  const comFilas = consumidoresDoAmbiente({ painelHabilitado: true, filas });
  assert.deepStrictEqual(comFilas.alerta_cancelamento.eventos, ['cancelamento_solicitado']);
  assert.equal(typeof criarHandlersDeConsumidores({ pool: banco.app, consumidores: comFilas }).alerta_cancelamento, 'function');
  assert.ok(!Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: true }), 'alerta_cancelamento'));
  assert.deepStrictEqual(Object.keys(consumidoresDoAmbiente({ painelHabilitado: false, filas })), [...Object.keys(consumidoresPadrao), 'alerta_exclusao_aprovada', 'alerta_estorno']);
});

// ---------------------------------------------------------------------------
// CIT-289 CA8: registro sem data (`dataPendente: true`)
// ---------------------------------------------------------------------------

const payloadSemData = ({ contaId, solicitacaoId }) => ({
  contaId, solicitacaoId, assinaturaIds: [randomUUID()], protocolo: PROTOCOLO, dataPendente: true,
});

test('CIT-289 CA8: evento com dataPendente: true → 1 job cancelamento com encerra=pendente, sem dado pessoal', TAG289, async () => {
  const semeado = await semearSolicitacao({ semData: true });
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadSemData(semeado) });

  await consumir(eventoId);

  const jobs = await jobsDeAlerta();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, `alerta-cancelamento-${semeado.solicitacaoId}`);
  assert.equal(jobs[0].name, 'cancelamento');
  assert.equal(jobs[0].data.tipo, 'cancelamento');
  assert.equal(jobs[0].data.solicitacaoId, semeado.solicitacaoId);
  assert.equal(jobs[0].data.protocolo, PROTOCOLO);
  const texto = montarTextoAlerta(jobs[0].data);
  assert.ok(texto.includes('encerra=pendente'), texto);
  assert.ok(texto.includes(`protocolo=${PROTOCOLO}`), texto);
  assert.equal(await marcas(), 1);
  const tudo = JSON.stringify(jobs[0].data) + texto + captura.texto();
  for (const proibido of [COMENTARIO, EMAIL, 'outro', 'Titular']) assert.ok(!tudo.includes(proibido), proibido);
});

test('CIT-289 CA8: o mesmo evento processado depois de o worker gravar a data → ainda 1 job, com encerra=pendente', TAG289, async () => {
  const semeado = await semearSolicitacao({ semData: true });
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadSemData(semeado) });
  await banco.admin.query("UPDATE solicitacao_cancelamento SET encerra_em = '2026-12-10' WHERE id = $1", [semeado.solicitacaoId]);

  await consumir(eventoId);

  const jobs = await jobsDeAlerta();
  assert.equal(jobs.length, 1);
  assert.ok(montarTextoAlerta(jobs[0].data).includes('encerra=pendente'));
  assert.equal(await marcas(), 1);
});

test('CIT-289 CA8: reprocessar o evento sem data não duplica o job', TAG289, async () => {
  const semeado = await semearSolicitacao({ semData: true });
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadSemData(semeado) });
  await consumir(eventoId);
  await consumir(eventoId);
  assert.equal((await jobsDeAlerta()).length, 1);
});

test('CIT-289 CA8: sem encerraEm e sem dataPendente → UnrecoverableError, sem marca nem job', TAG289, async () => {
  const semeado = await semearSolicitacao({ semData: true });
  const { encerraEm: _, ...base } = payloadDe(semeado);
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: base });
  await assert.rejects(consumir(eventoId), { name: 'UnrecoverableError' });
  assert.equal(await marcas(), 0);
  assert.equal((await jobsDeAlerta()).length, 0);
});

test('CIT-289 CA8: dataPendente com id, conta ou protocolo divergentes → UnrecoverableError, sem marca nem job', TAG289, async () => {
  const semeado = await semearSolicitacao({ semData: true });
  const outraConta = (await semearContaPainel(banco.admin, { email: 'outra@exemplo.com.br' })).contaId;
  const base = payloadSemData(semeado);
  const casos = [
    ['solicitação inexistente', { contaId: semeado.contaId, payload: { ...base, solicitacaoId: randomUUID() } }],
    ['protocolo divergente', { contaId: semeado.contaId, payload: { ...base, protocolo: 'CAN-20261201-ZZZZZZZZ' } }],
    ['solicitação de outra conta', { contaId: outraConta, payload: { ...base, contaId: outraConta } }],
    ['protocolo fora do formato', { contaId: semeado.contaId, payload: { ...base, protocolo: 'CAN-1' } }],
  ];
  for (const [caso, dados] of casos) {
    await assert.rejects(consumir(await gravarEvento(dados)), { name: 'UnrecoverableError' }, caso);
  }
  assert.equal(await marcas(), 0);
  assert.equal((await jobsDeAlerta()).length, 0);
});
