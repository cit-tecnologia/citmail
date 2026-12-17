// CIT-101 CA2: consumidor `alerta_exclusao` (alerta à equipe a cada `exclusao_dados_solicitada`),
// texto do alerta (`montarTextoAlerta`) e ramo do worker para alerta esgotado. Papel da aplicação e
// fila `alertas` do Redis de teste. Só dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as esperarMs } from 'node:timers/promises';
import { criarLogger } from '../src/log.js';
import {
  consumidoresDoAmbiente, consumidoresPadrao, criarHandlersDeConsumidores, processarEvento,
} from '../src/eventos/consumidores.js';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { criarCapturaDeLog, criarFilasTeste, semearContaPainel } from './auxiliares.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-101' };
const EMAIL = 'titular@exemplo.com.br';
const PROTOCOLO = 'EXC-20261214-0A1B2C3D';
const CONSUMIDOR = 'alerta_exclusao';
const UUID_SOLICITACAO = '00000000-0000-4000-8000-000000000101';
const UUID_CONTA = '00000000-0000-4000-8000-000000000102';
const TRUNCAR = 'TRUNCATE solicitacao_exclusao, conta_titular, evento_processado, evento, cliente CASCADE';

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

async function semearSolicitacao({ email = EMAIL, protocolo = PROTOCOLO } = {}) {
  const { contaId, clienteId } = await semearContaPainel(banco.admin, { email });
  const { rows: [{ id }] } = await banco.admin.query(
    `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo) VALUES ($1, $2, $3) RETURNING id`,
    [contaId, clienteId, protocolo],
  );
  return { contaId, solicitacaoId: id };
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

const consumidoresComFila = (filas = fila.filas) => consumidoresDoAmbiente({ painelHabilitado: true, filas });

function consumir(eventoId, filas = fila.filas) {
  return processarEvento({
    pool: banco.app, consumidor: CONSUMIDOR, tratar: consumidoresComFila(filas)[CONSUMIDOR].tratar, log,
  }, { eventoId });
}

const marcas = async () => (await banco.admin.query(
  'SELECT 1 FROM evento_processado WHERE consumidor = $1', [CONSUMIDOR],
)).rowCount;

async function jobsDeAlerta() {
  return fila.filas.alertas.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'paused', 'prioritized']);
}

test('CIT-101 CA2: evento processado → 1 job em alertas com jobId e data exatos, sem dado pessoal; reprocessar não duplica', TAG, async () => {
  const semeado = await semearSolicitacao();
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadDe(semeado) });

  await consumir(eventoId);

  const jobs = await jobsDeAlerta();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, `alerta-exclusao-${semeado.solicitacaoId}`);
  assert.deepStrictEqual(jobs[0].data, {
    tipo: 'exclusao', solicitacaoId: semeado.solicitacaoId, contaId: semeado.contaId, protocolo: PROTOCOLO,
  });
  assert.equal(await marcas(), 1);

  await consumir(eventoId);
  assert.ok(captura.linhas().some((l) => l.msg === 'evento já processado'));
  assert.equal((await jobsDeAlerta()).length, 1);

  const texto = JSON.stringify(jobs[0].data) + captura.texto();
  for (const proibido of [EMAIL, 'Titular', '11999990000']) assert.ok(!texto.includes(proibido), proibido);
});

test('CIT-101 CA2: tratar chamado duas vezes direto (sem a marca) → 1 job pelo jobId', TAG, async () => {
  const semeado = await semearSolicitacao();
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadDe(semeado) });
  const { rows: [evento] } = await banco.admin.query('SELECT * FROM evento WHERE id = $1', [eventoId]);
  const { tratar } = consumidoresComFila()[CONSUMIDOR];
  await tratar({ cliente: banco.app, evento, log });
  await tratar({ cliente: banco.app, evento, log });
  assert.equal((await jobsDeAlerta()).length, 1);
});

test('CIT-101 CA2: fila que lança → erro, sem marca nem job (a nova tentativa não duplica)', TAG, async () => {
  const semeado = await semearSolicitacao();
  const eventoId = await gravarEvento({ contaId: semeado.contaId, payload: payloadDe(semeado) });
  const filaFora = { alertas: { add: async () => { throw new Error('redis fora'); } } };
  await assert.rejects(consumir(eventoId, filaFora), /redis fora/);
  assert.equal(await marcas(), 0);
  assert.equal((await jobsDeAlerta()).length, 0);

  await consumir(eventoId);
  await consumir(eventoId);
  assert.equal((await jobsDeAlerta()).length, 1);
  assert.equal(await marcas(), 1);
});

test('CIT-101 CA2: agregado, payload ou solicitação divergentes → UnrecoverableError, sem marca nem job', TAG, async () => {
  const semeado = await semearSolicitacao();
  const outraConta = (await semearContaPainel(banco.admin, { email: 'outra@exemplo.com.br' })).contaId;
  const base = payloadDe(semeado);
  const casos = [
    ['agregado pedido', { contaId: semeado.contaId, agregadoTipo: 'pedido', payload: base }],
    ['contaId divergente', { contaId: semeado.contaId, payload: { ...base, contaId: outraConta } }],
    ['solicitacaoId inválido', { contaId: semeado.contaId, payload: { ...base, solicitacaoId: 'x' } }],
    ['protocolo fora do formato', { contaId: semeado.contaId, payload: { ...base, protocolo: 'EXC-1' } }],
    ['protocolo divergente da solicitação', { contaId: semeado.contaId, payload: { ...base, protocolo: 'EXC-20261214-ZZZZZZZZ' } }],
    ['solicitação inexistente', { contaId: semeado.contaId, payload: { ...base, solicitacaoId: randomUUID() } }],
    ['solicitação de outra conta', { contaId: outraConta, payload: { ...base, contaId: outraConta } }],
  ];
  for (const [caso, dados] of casos) {
    await assert.rejects(consumir(await gravarEvento(dados)), { name: 'UnrecoverableError' }, caso);
  }
  assert.equal(await marcas(), 0);
  assert.equal((await jobsDeAlerta()).length, 0);
});

test('CIT-101 CA2: consumidoresDoAmbiente registra alerta_exclusao só com a flag e filas', TAG, () => {
  const filas = { alertas: { add: async () => {} } };
  const comFilas = consumidoresDoAmbiente({ painelHabilitado: true, filas });
  assert.deepStrictEqual(comFilas[CONSUMIDOR].eventos, ['exclusao_dados_solicitada']);
  assert.equal(typeof criarHandlersDeConsumidores({ pool: banco.app, consumidores: comFilas })[CONSUMIDOR], 'function');
  assert.ok(!Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: true }), CONSUMIDOR));
  assert.ok(!Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: false, filas }), CONSUMIDOR));
  assert.ok(!Object.hasOwn(consumidoresPadrao, CONSUMIDOR));
});

test('CIT-101 CA2: montarTextoAlerta da exclusão é exato; protocolo ou ids fora do formato viram -', TAG, () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'exclusao', solicitacaoId: UUID_SOLICITACAO, contaId: UUID_CONTA, protocolo: PROTOCOLO }),
    `Exclusão de dados solicitada: protocolo=${PROTOCOLO} solicitacao=${UUID_SOLICITACAO} conta=${UUID_CONTA}`,
  );
  assert.equal(
    montarTextoAlerta({ tipo: 'exclusao', solicitacaoId: 'x', contaId: 'fulano@exemplo.test', protocolo: 'texto livre' }),
    'Exclusão de dados solicitada: protocolo=- solicitacao=- conta=-',
  );
  assert.equal(montarTextoAlerta({ tipo: 'exclusao' }), 'Exclusão de dados solicitada: protocolo=- solicitacao=- conta=-');
});

test('CIT-101 CA2: alerta de exclusão que esgota no worker loga alerta falhou com o solicitacaoId, sem jobId', TAG, async (t) => {
  const aux = criarFilasTeste({ alertaTentativas: 1, alertaBackoffMs: 20 });
  t.after(aux.fechar);
  aux.criarWorkers({ enviarAlerta: async () => { throw new Error('telegram fora do ar'); } });

  await aux.filas.alertas.add(
    'exclusao',
    { tipo: 'exclusao', solicitacaoId: UUID_SOLICITACAO, contaId: UUID_CONTA, protocolo: PROTOCOLO },
    { jobId: `alerta-exclusao-${UUID_SOLICITACAO}` },
  );
  const prazo = Date.now() + 6000;
  while (!aux.captura.linhas().some((l) => l.msg === 'alerta falhou')) {
    if (Date.now() > prazo) assert.fail('o log "alerta falhou" não apareceu');
    await esperarMs(20);
  }
  const linha = aux.captura.linhas().find((l) => l.msg === 'alerta falhou');
  assert.equal(linha.solicitacaoId, UUID_SOLICITACAO);
  assert.equal(linha.jobId, undefined);
});

test('CIT-382 CA1: aprovação → o evento do trigger vira 1 alerta exclusao_aprovada com ids e protocolo; reprocessar não duplica', { tag: '@CIT-382' }, async () => {
  const semeado = await semearSolicitacao();
  await banco.app.query(
    "UPDATE solicitacao_exclusao SET estado = 'aprovada', decidido_em = now(), decidido_por = 'operador' WHERE id = $1", [semeado.solicitacaoId],
  );
  const { rows: eventos } = await banco.admin.query("SELECT id FROM evento WHERE nome = 'exclusao_dados_aprovada'");
  assert.equal(eventos.length, 1);
  const consumidor = 'alerta_exclusao_aprovada';
  // Com o painel desligado: a aprovação vem da CLI ou do banco, e o alerta não pode se perder (só exige as filas).
  const registro = consumidoresDoAmbiente({ painelHabilitado: false, filas: fila.filas });
  assert.deepStrictEqual(Object.keys(registro), [...Object.keys(consumidoresPadrao), 'alerta_exclusao_aprovada', 'alerta_estorno']);
  assert.deepStrictEqual(registro[consumidor].eventos, ['exclusao_dados_aprovada']);
  for (let i = 0; i < 2; i += 1) {
    await processarEvento({ pool: banco.app, consumidor, tratar: registro[consumidor].tratar, log }, { eventoId: eventos[0].id });
  }
  const jobs = await jobsDeAlerta();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, `alerta-exclusao_aprovada-${semeado.solicitacaoId}`);
  assert.equal(
    montarTextoAlerta(jobs[0].data),
    `Exclusão de dados aprovada (recusar desfaz, antes do prazo): protocolo=${PROTOCOLO} solicitacao=${semeado.solicitacaoId} conta=${semeado.contaId}`,
  );
});
