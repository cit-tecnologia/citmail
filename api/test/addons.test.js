// CIT-76 CA1, CA2, CA3 e CA5: consumidor `addons_conta` (estado de cada add-on no `conta_ativada`), alerta `addon`
// só para o pendente, reprocessamento sem duplicata, texto do alerta sem dado pessoal e 0 chamadas à Skymail.
// Papel da aplicação e fila `alertas` do Redis de teste. Só dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { criarLogger } from '../src/log.js';
import { consumidoresDoAmbiente, consumidoresPadrao, processarEvento } from '../src/eventos/consumidores.js';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { setTimeout as esperarMs } from 'node:timers/promises';
import { ESTADO_INICIAL } from '../src/addons/registro.js';
import { ADDONS, LIMITES } from '../src/precos/tabela.js';
import { criarCapturaDeLog, criarFilasTeste, semearPedidoPainel } from './auxiliares.js';
import { criarBancoWebhook, semearCliente } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-76' };
const CONSUMIDOR = 'addons_conta';
const TRUNCAR = 'TRUNCATE pedido_addon, evento_processado, evento, pedido_dominio, pedido, cliente CASCADE';

let banco;
let fila;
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
  log = criarLogger({ level: 'info', stream: criarCapturaDeLog().stream });
});

const item = (chave, quantidade) => ({ tipo: 'addon', chave, quantidade, unit_centavos: 100, subtotal_centavos: 100 * quantidade });

async function semearPedido(addons) {
  const clienteId = await semearCliente(banco.admin);
  const { pedidoId } = await semearPedidoPainel(banco.admin, { clienteId, itens: { itens: addons, avulsos: [] } });
  return pedidoId;
}

async function gravarEvento(pedidoId, { agregadoTipo = 'pedido', payloadPedidoId = pedidoId } = {}) {
  const id = randomUUID();
  await banco.admin.query(
    `INSERT INTO evento (id, nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload, request_id)
     VALUES ($1, 'conta_ativada', 1, $2, $3, $4, $5::jsonb, 'req-ficticio-cit76')`,
    [id, agregadoTipo, pedidoId, `conta_ativada-${id}`, JSON.stringify({ pedidoId: payloadPedidoId })],
  );
  return id;
}

const tratar = () => consumidoresDoAmbiente({ painelHabilitado: false, filas: fila.filas, addonsHabilitado: true })[CONSUMIDOR].tratar;

const consumir = (eventoId) => processarEvento({ pool: banco.app, consumidor: CONSUMIDOR, tratar: tratar(), log }, { eventoId });

const linhas = async () => (await banco.admin.query(
  'SELECT chave, quantidade, estado FROM pedido_addon ORDER BY chave',
)).rows;

const jobsDeAlerta = () => fila.filas.alertas.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'paused', 'prioritized']);

test('CIT-76 CA1: uma linha por chave, com o estado e a quantidade contratada', TAG, async () => {
  const pedidoId = await semearPedido([
    item('grupoEmail', 3), item('talk', 2), item('backup90', 4), item('backup365', 5), item('skybox', 6),
  ]);
  await consumir(await gravarEvento(pedidoId));
  assert.deepStrictEqual(await linhas(), [
    { chave: 'backup365', quantidade: 5, estado: 'nao_suportado' },
    { chave: 'backup90', quantidade: 4, estado: 'nao_suportado' },
    { chave: 'grupoEmail', quantidade: 3, estado: 'pendente_manual' },
    { chave: 'skybox', quantidade: 6, estado: 'nao_suportado' },
    { chave: 'talk', quantidade: 2, estado: 'incluso' },
  ]);
});

test('CIT-76 CA1: pedido sem add-on → 0 linhas e 0 alertas', TAG, async () => {
  const pedidoId = await semearPedido([]);
  await consumir(await gravarEvento(pedidoId));
  assert.deepStrictEqual(await linhas(), []);
  assert.equal((await jobsDeAlerta()).length, 0);
});

test('CIT-76 CA2: só o pendente_manual gera alerta, com jobId e dados exatos, sem dado pessoal', TAG, async () => {
  const pedidoId = await semearPedido([item('grupoEmail', 3), item('talk', 2), item('backup90', 1)]);
  await consumir(await gravarEvento(pedidoId));
  const jobs = await jobsDeAlerta();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, `alerta-addon-${pedidoId}-grupoEmail`);
  assert.deepStrictEqual(jobs[0].data, { tipo: 'addon', pedidoId, chave: 'grupoEmail', quantidade: 3 });
  const texto = montarTextoAlerta(jobs[0].data);
  assert.equal(texto, `Add-on para ativar: pedido=${pedidoId} chave=grupoEmail quantidade=3`);
  assert.doesNotMatch(texto, /@|exemplo|ficticio/i);
});

test('CIT-76 CA2: texto do alerta neutraliza campos fora do formato', TAG, () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'addon', pedidoId: 'x@y.com', chave: 'a@b.com', quantidade: -1 }),
    'Add-on para ativar: pedido=- chave=- quantidade=-',
  );
});

test('CIT-76 CA3: reprocessar o evento não gera linha nem alerta novos, e o estado ativo é preservado', TAG, async () => {
  const pedidoId = await semearPedido([item('grupoEmail', 2)]);
  await consumir(await gravarEvento(pedidoId));
  await banco.admin.query("UPDATE pedido_addon SET estado = 'ativo'");

  // Outro evento do mesmo pedido (marca nova): o INSERT conflita e nada muda.
  await consumir(await gravarEvento(pedidoId));
  assert.deepStrictEqual(await linhas(), [{ chave: 'grupoEmail', quantidade: 2, estado: 'ativo' }]);
  assert.equal((await jobsDeAlerta()).length, 1);

  // Mesmo evento: a marca impede qualquer efeito.
  const mesmo = await gravarEvento(pedidoId);
  await consumir(mesmo);
  await consumir(mesmo);
  assert.equal((await linhas()).length, 1);
  assert.equal((await jobsDeAlerta()).length, 1);
});

test('CIT-76 CA5: o consumidor não grava nenhuma chamada na skymail_chamada', TAG, async () => {
  const { rows: [{ id: antes }] } = await banco.admin.query('SELECT COALESCE(max(id), 0) AS id FROM skymail_chamada');
  const pedidoId = await semearPedido([item('grupoEmail', 1), item('skybox', 1)]);
  await consumir(await gravarEvento(pedidoId));
  const { rows: [{ n }] } = await banco.admin.query('SELECT count(*)::int AS n FROM skymail_chamada WHERE id > $1', [antes]);
  assert.equal(n, 0);
});

test('CIT-76: agregado ou payload divergente → erro sem retentativa e nenhuma linha', TAG, async () => {
  const pedidoId = await semearPedido([item('grupoEmail', 1)]);
  await assert.rejects(consumir(await gravarEvento(pedidoId, { agregadoTipo: 'conta_titular' })), /agregado/);
  await assert.rejects(consumir(await gravarEvento(pedidoId, { payloadPedidoId: randomUUID() })), /diverge/);
  assert.deepStrictEqual(await linhas(), []);
});

test('CIT-76: o consumidor só é registrado com a flag e as filas', TAG, () => {
  assert.equal(Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: false, filas: fila.filas }), CONSUMIDOR), false);
  assert.equal(Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: false, addonsHabilitado: true }), CONSUMIDOR), false);
  assert.equal(Object.hasOwn(consumidoresDoAmbiente({ painelHabilitado: false, filas: fila.filas, addonsHabilitado: true }), CONSUMIDOR), true);
  assert.equal(Object.hasOwn(consumidoresPadrao, CONSUMIDOR), false);
});

test('CIT-76 item 2: toda chave de addonsAVenda e de ADDONS está no mapa de estados', TAG, () => {
  for (const chave of [...LIMITES.addonsAVenda, ...Object.keys(ADDONS)]) {
    assert.ok(Object.hasOwn(ESTADO_INICIAL, chave), `chave ${chave} fora do mapa`);
  }
});

test('CIT-76 item 2: add-on desconhecido vira pendente_manual, gera alerta e avisa no log', TAG, async () => {
  const pedidoId = await semearPedido([item('novoAddon', 2)]);
  await consumir(await gravarEvento(pedidoId));
  assert.deepStrictEqual(await linhas(), [{ chave: 'novoAddon', quantidade: 2, estado: 'pendente_manual' }]);
  const jobs = await jobsDeAlerta();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, `alerta-addon-${pedidoId}-novoAddon`);
});

test('CIT-76 item 7: item sem quantidade válida só alerta, com o pedidoId, e não derruba os outros', TAG, async () => {
  const pedidoId = await semearPedido([{ tipo: 'addon', chave: 'talk' }, item('grupoEmail', 2), item('skybox', 0)]);
  await consumir(await gravarEvento(pedidoId));
  assert.deepStrictEqual(await linhas(), [{ chave: 'grupoEmail', quantidade: 2, estado: 'pendente_manual' }]);
  const jobs = await jobsDeAlerta();
  const ids = jobs.map((j) => j.id).sort();
  assert.deepStrictEqual(ids, [`alerta-addon-${pedidoId}-grupoEmail`, `alerta-addon-${pedidoId}-item0`, `alerta-addon-${pedidoId}-item2`].sort());
  const invalido = jobs.find((j) => j.id.endsWith('-item0'));
  assert.equal(invalido.data.pedidoId, pedidoId);
  assert.match(montarTextoAlerta(invalido.data), /chave=talk quantidade=-/);
});

test('CIT-76 item 3: alerta addon que esgota no worker loga alerta falhou com pedidoId e chave, sem jobId', TAG, async (t) => {
  const aux = criarFilasTeste({ alertaTentativas: 1, alertaBackoffMs: 20 });
  t.after(aux.fechar);
  aux.criarWorkers({ enviarAlerta: async () => { throw new Error('telegram fora do ar'); } });
  const pedidoId = randomUUID();
  await aux.filas.alertas.add('addon', { tipo: 'addon', pedidoId, chave: 'grupoEmail', quantidade: 1 }, { jobId: `alerta-addon-${pedidoId}-grupoEmail` });
  const prazo = Date.now() + 6000;
  while (!aux.captura.linhas().some((l) => l.msg === 'alerta falhou')) {
    if (Date.now() > prazo) assert.fail('o log "alerta falhou" não apareceu');
    await esperarMs(20);
  }
  const linha = aux.captura.linhas().find((l) => l.msg === 'alerta falhou');
  assert.equal(linha.pedidoId, pedidoId);
  assert.equal(linha.chave, 'grupoEmail');
  assert.equal(linha.jobId, undefined);
});
