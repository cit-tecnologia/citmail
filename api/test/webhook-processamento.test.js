// CIT-64, processamento do webhook no worker (CA4 a CA12, CA8 d): `criarHandlerWebhook`
// contra um banco temporário migrado (papel da aplicação), o stub HTTP do Asaas e filas
// falsas que capturam os alertas, sem Redis. Dados fictícios.
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { criarHandlerWebhook } from '../src/asaas/webhook-processamento.js';
import { mudarEstadoDoPedido, travarPedido } from '../src/asaas/webhook-repositorio.js';
import { executarDominio } from '../src/cli/dominio.js';
import { destinatarioValido } from '../src/email/html.js';
import { consumidoresDoAmbiente, consumidoresPadrao, processarEvento } from '../src/eventos/consumidores.js';
import { criarLogger } from '../src/log.js';
import { criarCapturaDeLog } from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';
import {
  contasDoTitular, criarBancoWebhook, criarFilasFalsas, estadoDoPedido, eventosPublicados as todosOsEventos, leituraDoBruto,
  semearBruto, semearCliente, semearPagamentoNoStub, semearPedido
} from './webhook-fixtures.js';

let banco;
let stub;
let filas;
let handler;
let log;

before(async () => {
  banco = await criarBancoWebhook();
  stub = await criarStubAsaas();
  log = criarLogger({ level: 'silent', stream: criarCapturaDeLog().stream });
});

after(async () => {
  await stub.fechar();
  await banco.fechar();
});

beforeEach(async () => {
  stub.limpar();
  await banco.limpar();
  filas = criarFilasFalsas();
  handler = criarHandlerWebhook({
    pool: banco.app,
    asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA', timeoutMs: 1000 }),
    filas,
    log
  });
});

function processarSemAlerta(brutoId) {
  return handler({ log }, { brutoId, requestId: 'req-teste' });
}

// Os alertas de estorno saem pelo outbox (`estorno_sinalizado`, CIT-481): roda o consumidor deles, como o worker.
async function entregarAlertas() {
  const { rows } = await banco.admin.query("SELECT id FROM evento WHERE nome = 'estorno_sinalizado' ORDER BY ocorrido_em");
  const { alerta_estorno: { tratar } } = consumidoresDoAmbiente({ painelHabilitado: false, filas });
  for (const { id } of rows) {
    await processarEvento({ pool: banco.app, consumidor: 'alerta_estorno', tratar, log }, { eventoId: id });
  }
}

async function processar(brutoId) {
  await processarSemAlerta(brutoId);
  await entregarAlertas();
}

// Eventos de negócio: sem o do alerta de estorno, conferido pelo alerta entregue.
const eventosPublicados = async (admin) => (await todosOsEventos(admin)).filter((e) => e.nome !== 'estorno_sinalizado');

// Bruto + pagamento no stub (RECEIVED, 49,90) para o pedido de contas semeado.
async function brutoDeContas(pedido, { bruto = {}, pagamento = {} } = {}) {
  const referencia = `pedido:${pedido.pedidoId}:contas`;
  semearPagamentoNoStub(stub, { externalReference: referencia, ...pagamento });
  return semearBruto(banco.admin, { referenciaExterna: referencia, ...bruto });
}

async function brutoDeDominios(pedido, { bruto = {}, pagamento = {} } = {}) {
  const referencia = `pedido:${pedido.pedidoId}:dominios`;
  semearPagamentoNoStub(stub, {
    id: 'pay_d1', subscription: 'sub_dom_1', status: 'CONFIRMED', value: 40, externalReference: referencia, ...pagamento
  });
  return semearBruto(banco.admin, {
    evento: 'PAYMENT_CONFIRMED', pagamentoId: 'pay_d1', assinaturaId: 'sub_dom_1', status: 'CONFIRMED',
    valorCentavos: 4000, referenciaExterna: referencia, ...bruto
  });
}

const DOMINIO_NOVO = [{ nome: 'exemplo-novo.com.br', tipo: 'novo', papel: 'principal' }];
const ASSINATURAS_COM_DOMINIOS = { contas: 'sub_contas_1', dominios: 'sub_dom_1' };

function nomes(eventos) {
  return eventos.map((e) => e.nome);
}

async function verificarSemEfeito(pedido, estadoEsperado = 'aguardando_pagamento') {
  assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, estadoEsperado);
  assert.deepEqual(await eventosPublicados(banco.admin), []);
  assert.deepEqual(await contasDoTitular(banco.admin), []);
}

const PELO_OUTBOX = /^(pedido_retido_|estorno_|contestacao_|pagamento_de_pedido_retido$)/;

function alertaEsperado(codigo, brutoId, pedidoId) {
  // Os de estorno vêm do outbox, com o código no jobId.
  const jobId = PELO_OUTBOX.test(codigo) ? `alerta-wh-${brutoId}-${codigo}` : `alerta-wh-${brutoId}`;
  return { name: 'webhook', data: { tipo: 'webhook', codigo, brutoId, pedidoId }, opts: { jobId } };
}

describe('CA4: pagamento das contas', () => {
  test('CA4: marca o pedido pago, cria a conta do titular sem senha e publica os dois eventos com payload exato', async () => {
    const pedido = await semearPedido(banco.admin);
    const brutoId = await brutoDeContas(pedido);
    await processar(brutoId);

    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
    const contas = await contasDoTitular(banco.admin);
    assert.equal(contas.length, 1);
    assert.equal(contas[0].cliente_id, pedido.clienteId);
    assert.equal(contas[0].email, 'titular@exemplo.test');
    assert.equal(contas[0].estado, 'sem_senha');
    assert.equal(contas[0].senha_hash, null);

    const eventos = await eventosPublicados(banco.admin);
    assert.deepEqual(eventos, [
      {
        nome: 'conta_titular_criada',
        chave_idempotencia: `conta_titular_criada-${contas[0].id}`,
        agregado_tipo: 'conta_titular',
        agregado_id: contas[0].id,
        payload: { contaId: contas[0].id, clienteId: pedido.clienteId, pedidoId: pedido.pedidoId }
      },
      {
        nome: 'pedido_pago',
        chave_idempotencia: `pedido_pago-${pedido.pedidoId}`,
        agregado_tipo: 'pedido',
        agregado_id: pedido.pedidoId,
        payload: {
          pedidoId: pedido.pedidoId, clienteId: pedido.clienteId, assinaturaId: pedido.assinaturaContasId,
          ciclo: 'mensal', temDominioNovo: false
        }
      }
    ]);
    assert.ok(!JSON.stringify(eventos).includes('exemplo.test'), 'evento com e-mail');
    assert.deepEqual(await leituraDoBruto(banco.admin, brutoId).then((b) => [b.situacao, b.codigo]), ['processado', null]);
    assert.ok((await leituraDoBruto(banco.admin, brutoId)).processado_em instanceof Date);
    assert.deepEqual(filas.estado.alertas, []);
  });

  test('CA4: o Asaas sem externalReference no pagamento não impede o efeito', async () => {
    const pedido = await semearPedido(banco.admin);
    semearPagamentoNoStub(stub);
    const brutoId = await semearBruto(banco.admin);
    await processar(brutoId);
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
  });

  test('CA4: o e-mail da conta sai em minúsculas e sem espaços das pontas', async () => {
    const pedido = await semearPedido(banco.admin, { email: '  Maiusculo@Exemplo.TEST ' });
    await processar(await brutoDeContas(pedido));
    assert.equal((await contasDoTitular(banco.admin))[0].email, 'maiusculo@exemplo.test');
  });
});

describe('CA5: pedido com domínio novo', () => {
  test('CA5(a)(b): contas pagas antes dos domínios', async () => {
    const pedido = await semearPedido(banco.admin, { dominios: DOMINIO_NOVO, assinaturas: ASSINATURAS_COM_DOMINIOS });
    await processar(await brutoDeContas(pedido));
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'aguardando_pagamento_do_dominio');
    const pedidoPago = (await eventosPublicados(banco.admin)).find((e) => e.nome === 'pedido_pago');
    assert.equal(pedidoPago.payload.temDominioNovo, true);
    assert.equal((await contasDoTitular(banco.admin)).length, 1);

    await processar(await brutoDeDominios(pedido));
    const depois = await estadoDoPedido(banco.admin, pedido.pedidoId);
    assert.equal(depois.estado, 'aguardando_registro_de_dominio');
    assert.notEqual(depois.dominio_pago_em, null);
    const dominioPago = (await eventosPublicados(banco.admin)).find((e) => e.nome === 'dominio_pago');
    assert.deepEqual(dominioPago, {
      nome: 'dominio_pago',
      chave_idempotencia: `dominio_pago-${pedido.pedidoId}`,
      agregado_tipo: 'pedido',
      agregado_id: pedido.pedidoId,
      payload: { pedidoId: pedido.pedidoId, assinaturaId: pedido.assinaturaDominiosId, temDominioNovo: true }
    });
  });

  test('CA5(c): domínios pagos primeiro não mudam o estado nem criam conta; as contas depois levam a aguardando_registro_de_dominio', async () => {
    const pedido = await semearPedido(banco.admin, { dominios: DOMINIO_NOVO, assinaturas: ASSINATURAS_COM_DOMINIOS });
    await processar(await brutoDeDominios(pedido));
    const meio = await estadoDoPedido(banco.admin, pedido.pedidoId);
    assert.equal(meio.estado, 'aguardando_pagamento');
    assert.notEqual(meio.dominio_pago_em, null);
    assert.deepEqual(nomes(await eventosPublicados(banco.admin)), ['dominio_pago']);
    assert.deepEqual(await contasDoTitular(banco.admin), []);

    await processar(await brutoDeContas(pedido));
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'aguardando_registro_de_dominio');
    assert.deepEqual(nomes(await eventosPublicados(banco.admin)), ['conta_titular_criada', 'dominio_pago', 'pedido_pago']);
    assert.equal((await contasDoTitular(banco.admin)).length, 1);
  });

  test('CA5(d): domínio principal existente com um extra (novo) dá temDominioNovo true e aguardando_pagamento_do_dominio', async () => {
    const pedido = await semearPedido(banco.admin, {
      dominios: [
        { nome: 'existente.com.br', tipo: 'existente', papel: 'principal' },
        { nome: 'extra-novo.com.br', tipo: 'novo', papel: 'extra' }
      ],
      assinaturas: ASSINATURAS_COM_DOMINIOS
    });
    await processar(await brutoDeContas(pedido));
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'aguardando_pagamento_do_dominio');
    assert.equal((await eventosPublicados(banco.admin)).find((e) => e.nome === 'pedido_pago').payload.temDominioNovo, true);
  });

  test('CA5(d): só domínio existente não tem domínio novo: o pedido vai direto a pago', async () => {
    const pedido = await semearPedido(banco.admin, {
      dominios: [{ nome: 'existente.com.br', tipo: 'existente', papel: 'principal' }]
    });
    await processar(await brutoDeContas(pedido));
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
    assert.equal((await eventosPublicados(banco.admin)).find((e) => e.nome === 'pedido_pago').payload.temDominioNovo, false);
  });
});

describe('CIT-77 CA3: registro de domínio antes do pedido_pago', () => {
  // Domínios pagos, registro manual gravado pelo dono e contas ainda por pagar.
  async function pedidoComDominioRegistrado() {
    const pedido = await semearPedido(banco.admin, { dominios: DOMINIO_NOVO, assinaturas: ASSINATURAS_COM_DOMINIOS });
    await processar(await brutoDeDominios(pedido));
    await banco.admin.query('UPDATE pedido_dominio SET registrado_em = now(), registro_expira_em = current_date + 365 WHERE pedido_id = $1', [pedido.pedidoId]);
    await banco.admin.query('UPDATE pedido SET dominio_registrado_em = now() WHERE id = $1', [pedido.pedidoId]);
    return pedido;
  }

  test('CIT-77 CA3: as contas pagas depois do registro levam o pedido direto a pago', async () => {
    const pedido = await pedidoComDominioRegistrado();
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'aguardando_pagamento');
    await processar(await brutoDeContas(pedido));
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
  });

  test('CIT-77 CA3: as contas pagas depois do registro publicam pedido_pago e dominio_registrado com o payload exato', async () => {
    const pedido = await pedidoComDominioRegistrado();
    await processar(await brutoDeContas(pedido));
    const eventos = await eventosPublicados(banco.admin);
    assert.deepEqual(nomes(eventos), ['conta_titular_criada', 'dominio_pago', 'dominio_registrado', 'pedido_pago']);
    assert.deepEqual(eventos.find((e) => e.nome === 'dominio_registrado'), {
      nome: 'dominio_registrado',
      chave_idempotencia: `dominio_registrado-${pedido.pedidoId}`,
      agregado_tipo: 'pedido',
      agregado_id: pedido.pedidoId,
      payload: { pedidoId: pedido.pedidoId, clienteId: pedido.clienteId }
    });
  });

  test('CIT-77 CA3: reprocessar o mesmo bruto de contas não repete o dominio_registrado', async () => {
    const pedido = await pedidoComDominioRegistrado();
    const brutoId = await brutoDeContas(pedido);
    await processar(brutoId);
    await processar(brutoId);
    assert.equal(nomes(await eventosPublicados(banco.admin)).filter((nome) => nome === 'dominio_registrado').length, 1);
  });

  test('CIT-77 CA3: com o domínio pago e ainda sem registro as contas levam a aguardando_registro_de_dominio, sem dominio_registrado', async () => {
    const pedido = await semearPedido(banco.admin, { dominios: DOMINIO_NOVO, assinaturas: ASSINATURAS_COM_DOMINIOS });
    await processar(await brutoDeDominios(pedido));
    await processar(await brutoDeContas(pedido));
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'aguardando_registro_de_dominio');
    assert.ok(!nomes(await eventosPublicados(banco.admin)).includes('dominio_registrado'));
  });

  test('CIT-77 CA3: registro gravado sem o domínio pago não leva o pedido a pago', async () => {
    const pedido = await semearPedido(banco.admin, { dominios: DOMINIO_NOVO, assinaturas: ASSINATURAS_COM_DOMINIOS });
    await banco.admin.query('UPDATE pedido SET dominio_registrado_em = now() WHERE id = $1', [pedido.pedidoId]);
    await processar(await brutoDeContas(pedido));
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'aguardando_pagamento_do_dominio');
    assert.ok(!nomes(await eventosPublicados(banco.admin)).includes('dominio_registrado'));
  });

  test('CIT-77 CA3: do dominio_pago à CLI e às contas, o pedido só vai a pago no pedido_pago, com 1 dominio_registrado', async () => {
    const pedido = await semearPedido(banco.admin, { dominios: DOMINIO_NOVO, assinaturas: ASSINATURAS_COM_DOMINIOS });
    await processar(await brutoDeDominios(pedido));
    const { rows: [evento] } = await banco.admin.query("SELECT id FROM evento WHERE nome = 'dominio_pago'");
    await processarEvento(
      { pool: banco.app, consumidor: 'tarefa_registro_dominio', tratar: consumidoresPadrao.tarefa_registro_dominio.tratar, log },
      { eventoId: evento.id }
    );
    const { rows: [tarefa] } = await banco.admin.query('SELECT id FROM tarefa_dominio');
    const saida = { write() {} };
    const codigo = await executarDominio({
      pool: banco.app, saida, erro: saida, agora: () => new Date('2026-12-01T13:00:00Z'), usuarioSistema: 'operador_teste',
      args: ['registrado', tarefa.id, '--expira-em', '2027-12-01', '--operador', 'equipe_teste']
    });
    assert.equal(codigo, 0);
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'aguardando_pagamento');
    await processar(await brutoDeContas(pedido));
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
    assert.equal(nomes(await eventosPublicados(banco.admin)).filter((nome) => nome === 'dominio_registrado').length, 1);
  });
});

describe('CIT-77 CA3: CLI e webhook disputando o mesmo pedido', () => {
  // Espera, sem dormir, até `n` conexões do banco aguardarem um lock.
  async function esperarBloqueados(n) {
    for (let i = 0; i < 50000; i++) {
      const { rows } = await banco.admin.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
      );
      if (rows[0].n >= n) return;
    }
    throw new Error('conexões não chegaram a aguardar o lock');
  }

  async function cenario() {
    const pedido = await semearPedido(banco.admin, { dominios: DOMINIO_NOVO, assinaturas: ASSINATURAS_COM_DOMINIOS });
    await processar(await brutoDeDominios(pedido));
    const { rows: [dominio] } = await banco.admin.query('SELECT id FROM pedido_dominio WHERE pedido_id = $1', [pedido.pedidoId]);
    const { rows: [tarefa] } = await banco.admin.query(
      "INSERT INTO tarefa_dominio (pedido_dominio_id, tipo) VALUES ($1, 'registro') RETURNING id", [dominio.id]
    );
    const brutoId = await brutoDeContas(pedido);
    const saida = { write() {} };
    const cli = () => executarDominio({
      pool: banco.app, saida, erro: saida, agora: () => new Date('2026-12-01T13:00:00Z'), usuarioSistema: 'operador_teste',
      args: ['registrado', tarefa.id, '--expira-em', '2027-12-01', '--operador', 'equipe_teste']
    });
    return { pedido, brutoId, cli };
  }

  async function disputar(primeiro) {
    const { pedido, brutoId, cli } = await cenario();
    const trava = await banco.admin.connect();
    let resultadoCli;
    let webhook;
    try {
      await trava.query('BEGIN');
      await trava.query('SELECT id FROM pedido WHERE id = $1 FOR UPDATE', [pedido.pedidoId]);
      const iniciarCli = () => { resultadoCli = cli(); };
      const iniciarWebhook = () => { webhook = processar(brutoId); };
      const [a, b] = primeiro === 'webhook' ? [iniciarWebhook, iniciarCli] : [iniciarCli, iniciarWebhook];
      a();
      await esperarBloqueados(1);
      b();
      await esperarBloqueados(2);
      await trava.query('COMMIT');
    } finally {
      trava.release();
    }
    await webhook;
    assert.equal(await resultadoCli, 0);
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
    const eventos = nomes(await eventosPublicados(banco.admin));
    assert.equal(eventos.filter((nome) => nome === 'dominio_registrado').length, 1);
    assert.equal(eventos.filter((nome) => nome === 'pedido_pago').length, 1);
  }

  test('CIT-77 CA3: webhook na frente e CLI atrás deixam o pedido pago e 1 dominio_registrado', async () => {
    await disputar('webhook');
  });

  test('CIT-77 CA3: CLI na frente e webhook atrás deixam o pedido pago e 1 dominio_registrado', async () => {
    await disputar('cli');
  });
});

describe('CA6: idempotência', () => {
  test('CA6(b): PAYMENT_CONFIRMED e PAYMENT_RECEIVED do mesmo pagamento geram uma mudança, uma conta e um de cada evento', async () => {
    const pedido = await semearPedido(banco.admin);
    const primeiro = await brutoDeContas(pedido, { bruto: { eventoId: 'evt_a', evento: 'PAYMENT_CONFIRMED' } });
    const segundo = await brutoDeContas(pedido, { bruto: { eventoId: 'evt_b' } });
    await processar(primeiro);
    await processar(segundo);

    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
    assert.equal((await contasDoTitular(banco.admin)).length, 1);
    assert.deepEqual(nomes(await eventosPublicados(banco.admin)), ['conta_titular_criada', 'pedido_pago']);
    const bruto2 = await leituraDoBruto(banco.admin, segundo);
    assert.deepEqual([bruto2.situacao, bruto2.codigo], ['ignorado', 'pagamento_repetido']);
  });

  test('CA6(b): outro pagamento (pay_2) depois do 1º processado emite cobranca_paga, não pagamento_repetido', async () => {
    const pedido = await semearPedido(banco.admin);
    await processar(await brutoDeContas(pedido));
    const brutoId = await brutoDeContas(pedido, { bruto: { pagamentoId: 'pay_2' }, pagamento: { id: 'pay_2' } });
    await processar(brutoId);
    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['processado', 'cobranca_paga']);
  });

  test('CA6(b): CONFIRMED e RECEIVED do mesmo pagamento dos domínios: o 2º fica pagamento_repetido', async () => {
    const pedido = await semearPedido(banco.admin, { dominios: DOMINIO_NOVO, assinaturas: ASSINATURAS_COM_DOMINIOS });
    await processar(await brutoDeDominios(pedido, { bruto: { eventoId: 'evt_d1' } }));
    const segundo = await brutoDeDominios(pedido, { bruto: { eventoId: 'evt_d2', evento: 'PAYMENT_RECEIVED' } });
    await processar(segundo);
    const bruto = await leituraDoBruto(banco.admin, segundo);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'pagamento_repetido']);
    assert.deepEqual(nomes(await eventosPublicados(banco.admin)), ['dominio_pago']);
  });

  test('CA6(b): se o 2º evento escapar da checagem de estado, a chave do fato impede o 2º pedido_pago e a 2ª conta', async () => {
    const pedido = await semearPedido(banco.admin);
    await processar(await brutoDeContas(pedido, { bruto: { eventoId: 'evt_a' } }));
    await banco.admin.query("UPDATE pedido SET estado = 'aguardando_pagamento' WHERE id = $1", [pedido.pedidoId]);
    await processar(await brutoDeContas(pedido, { bruto: { eventoId: 'evt_b' } }));

    assert.deepEqual(nomes(await eventosPublicados(banco.admin)), ['conta_titular_criada', 'pedido_pago']);
    assert.equal((await contasDoTitular(banco.admin)).length, 1);
  });

  test('CA6(c): o mesmo bruto processado duas vezes não repete o efeito nem consulta o Asaas de novo', async () => {
    const pedido = await semearPedido(banco.admin);
    const brutoId = await brutoDeContas(pedido);
    await processar(brutoId);
    const eventosAntes = await eventosPublicados(banco.admin);
    await processar(brutoId);

    assert.deepEqual(await eventosPublicados(banco.admin), eventosAntes);
    assert.equal((await contasDoTitular(banco.admin)).length, 1);
    assert.equal(stub.chamadasDe('GET /payments/{id}').length, 1);
  });

  test('CA6(c): duas execuções simultâneas do mesmo bruto geram um efeito só', async () => {
    const pedido = await semearPedido(banco.admin);
    const brutoId = await brutoDeContas(pedido);
    await Promise.all([processar(brutoId), processar(brutoId)]);

    assert.deepEqual(nomes(await eventosPublicados(banco.admin)), ['conta_titular_criada', 'pedido_pago']);
    assert.equal((await contasDoTitular(banco.admin)).length, 1);
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'processado');
  });

  test('CA6(d): 2º pagamento mensal (pay_2) com o pedido pago emite só cobranca_paga (CIT-79)', async () => {
    const pedido = await semearPedido(banco.admin, { estado: 'pago' });
    const brutoId = await brutoDeContas(pedido, { bruto: { pagamentoId: 'pay_2' }, pagamento: { id: 'pay_2' } });
    await processar(brutoId);

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['processado', 'cobranca_paga']);
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
    assert.deepEqual(nomes(await eventosPublicados(banco.admin)), ['cobranca_paga']);
    assert.deepEqual(await contasDoTitular(banco.admin), []);
  });

  test('CA6(d): 2º pagamento anual dos domínios (dominio_pago_em preenchido) emite só cobranca_paga (CIT-79)', async () => {
    const pedido = await semearPedido(banco.admin, {
      estado: 'aguardando_registro_de_dominio', dominios: DOMINIO_NOVO, assinaturas: ASSINATURAS_COM_DOMINIOS,
      dominioPagoEm: new Date('2026-12-01T00:00:00Z')
    });
    const brutoId = await brutoDeDominios(pedido);
    await processar(brutoId);

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['processado', 'cobranca_paga']);
    assert.deepEqual(nomes(await eventosPublicados(banco.admin)), ['cobranca_paga']);
  });
});

describe('CA7: cobrança vencida', () => {
  test('CA7: PAYMENT_OVERDUE com o Asaas em OVERDUE publica cobranca_vencida e não muda pedido nem conta', async () => {
    const pedido = await semearPedido(banco.admin);
    semearPagamentoNoStub(stub, { id: 'pay_3', status: 'OVERDUE', dueDate: '2026-12-10' });
    const brutoId = await semearBruto(banco.admin, {
      evento: 'PAYMENT_OVERDUE', pagamentoId: 'pay_3', status: 'OVERDUE', vencimento: '2026-12-10'
    });
    await processar(brutoId);

    assert.deepEqual(await eventosPublicados(banco.admin), [{
      nome: 'cobranca_vencida',
      chave_idempotencia: 'cobranca_vencida-pay_3',
      agregado_tipo: 'assinatura',
      agregado_id: pedido.assinaturaContasId,
      payload: {
        clienteId: pedido.clienteId, assinaturaId: pedido.assinaturaContasId, cobrancaAsaasId: 'pay_3',
        vencimento: '2026-12-10'
      }
    }]);
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'aguardando_pagamento');
    assert.deepEqual(await contasDoTitular(banco.admin), []);
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'processado');
  });
});

describe('CA9: divergência na conferência', () => {
  const CASOS = [
    ['subscription diferente', 'assinatura_divergente', () => ({ subscription: 'sub_outra' })],
    ['valor diferente do da assinatura', 'valor_divergente', () => ({ value: 1 })],
    ['externalReference de outro pedido', 'referencia_divergente', () => ({ externalReference: `pedido:${randomUUID()}:contas` })],
    ['externalReference de outro tipo', 'referencia_divergente', (pedido) => ({ externalReference: `pedido:${pedido.pedidoId}:dominios` })]
  ];
  for (const [rotulo, codigo, pagamento] of CASOS) {
    test(`CA9: ${rotulo} marca o bruto divergente (${codigo}), alerta e não tem efeito`, async () => {
      const pedido = await semearPedido(banco.admin);
      const brutoId = await brutoDeContas(pedido, { pagamento: pagamento(pedido) });
      await processar(brutoId);

      const bruto = await leituraDoBruto(banco.admin, brutoId);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['divergente', codigo]);
      await verificarSemEfeito(pedido);
      assert.deepEqual(filas.estado.alertas, [alertaEsperado(codigo, brutoId, pedido.pedidoId)]);
    });
  }

  test('CA9: pagamento inexistente no Asaas (404) marca divergente pagamento_inexistente e alerta', async () => {
    const pedido = await semearPedido(banco.admin);
    const brutoId = await semearBruto(banco.admin);
    await processar(brutoId);

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['divergente', 'pagamento_inexistente']);
    await verificarSemEfeito(pedido);
    assert.deepEqual(filas.estado.alertas, [alertaEsperado('pagamento_inexistente', brutoId, pedido.pedidoId)]);
  });

  test('CA9: o alerta que falha ao enfileirar não faz o handler lançar, e o resultado fica no bruto', async () => {
    const pedido = await semearPedido(banco.admin);
    filas.alertas.add = async () => { throw new Error('redis fora'); };
    const brutoId = await brutoDeContas(pedido, { pagamento: { subscription: 'sub_outra' } });
    await assert.doesNotReject(processar(brutoId));
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).codigo, 'assinatura_divergente');
  });
});

describe('CA10: matriz evento x status atual no Asaas', () => {
  const PAGOS = ['CONFIRMED', 'RECEIVED', 'RECEIVED_IN_CASH'];
  const NAO_CONFIRMADOS = ['PENDING', 'AWAITING_RISK_ANALYSIS'];
  const ESTORNOS = ['REFUNDED', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'CHARGEBACK_REQUESTED', 'CHARGEBACK_DISPUTE',
    'AWAITING_CHARGEBACK_REVERSAL'];

  async function rodar(evento, status) {
    const pedido = await semearPedido(banco.admin);
    semearPagamentoNoStub(stub, { status });
    const brutoId = await semearBruto(banco.admin, { evento });
    await processar(brutoId);
    return { pedido, brutoId, bruto: await leituraDoBruto(banco.admin, brutoId) };
  }

  for (const evento of ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED']) {
    for (const status of PAGOS) {
      test(`CA10: ${evento} com ${status} aplica o efeito de pago`, async () => {
        const { pedido, bruto } = await rodar(evento, status);
        assert.deepEqual([bruto.situacao, bruto.codigo], ['processado', null]);
        assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
        assert.deepEqual(filas.estado.alertas, []);
      });
    }
    for (const status of NAO_CONFIRMADOS) {
      test(`CA10: ${evento} com ${status} fica ignorado pagamento_nao_confirmado, com alerta e sem efeito`, async () => {
        const { pedido, brutoId, bruto } = await rodar(evento, status);
        assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'pagamento_nao_confirmado']);
        await verificarSemEfeito(pedido);
        assert.deepEqual(filas.estado.alertas, [alertaEsperado('pagamento_nao_confirmado', brutoId, pedido.pedidoId)]);
      });
    }
    test(`CA10: ${evento} com OVERDUE fica ignorado status_divergente, com alerta`, async () => {
      const { pedido, brutoId, bruto } = await rodar(evento, 'OVERDUE');
      assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'status_divergente']);
      await verificarSemEfeito(pedido);
      assert.deepEqual(filas.estado.alertas, [alertaEsperado('status_divergente', brutoId, pedido.pedidoId)]);
    });
  }

  for (const evento of ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_OVERDUE']) {
    for (const status of ESTORNOS) {
      test(`CA10: ${evento} com ${status} fica ignorado, retém o pedido (CIT-481) e alerta, sem efeito de pagamento`, async () => {
        const { pedido, brutoId, bruto } = await rodar(evento, status);
        const codigo = status.includes('CHARGEBACK') ? 'pedido_retido_contestacao' : 'pedido_retido_estorno';
        assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', codigo]);
        await verificarSemEfeito(pedido);
        assert.deepEqual(filas.estado.alertas, [alertaEsperado(codigo, brutoId, pedido.pedidoId)]);
      });
    }
    test(`CA10: ${evento} com status desconhecido fica ignorado status_desconhecido, com alerta`, async () => {
      const { pedido, brutoId, bruto } = await rodar(evento, 'STATUS_NOVO');
      assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'status_desconhecido']);
      await verificarSemEfeito(pedido);
      assert.deepEqual(filas.estado.alertas, [alertaEsperado('status_desconhecido', brutoId, pedido.pedidoId)]);
    });
  }

  for (const status of PAGOS) {
    test(`CA10: PAYMENT_OVERDUE com ${status} fica ignorado ja_pago, sem alerta e sem efeito`, async () => {
      const { pedido, bruto } = await rodar('PAYMENT_OVERDUE', status);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'ja_pago']);
      await verificarSemEfeito(pedido);
      assert.deepEqual(filas.estado.alertas, []);
    });
  }
  for (const status of NAO_CONFIRMADOS) {
    test(`CA10: PAYMENT_OVERDUE com ${status} fica ignorado status_divergente, sem alerta e sem efeito`, async () => {
      const { pedido, bruto } = await rodar('PAYMENT_OVERDUE', status);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'status_divergente']);
      await verificarSemEfeito(pedido);
      assert.deepEqual(filas.estado.alertas, []);
    });
  }
});

describe('CIT-481: estorno e contestação', () => {
  const retencao = async (pedidoId) => (await banco.admin.query(
    'SELECT estado, retido_em, retido_motivo FROM pedido WHERE id = $1', [pedidoId]
  )).rows[0];

  async function rodar(evento, status, opcoes = {}) {
    const pedido = await semearPedido(banco.admin, opcoes);
    const brutoId = await brutoDeContas(pedido, { bruto: { evento, status }, pagamento: { status } });
    await processar(brutoId);
    return { pedido, brutoId, bruto: await leituraDoBruto(banco.admin, brutoId), depois: await retencao(pedido.pedidoId) };
  }

  for (const [evento, status, motivo] of [
    ['PAYMENT_REFUNDED', 'REFUNDED', 'estorno'],
    ['PAYMENT_PARTIALLY_REFUNDED', 'RECEIVED', 'estorno'],
    ['PAYMENT_REFUND_IN_PROGRESS', 'REFUND_IN_PROGRESS', 'estorno'],
    ['PAYMENT_RECEIVED_IN_CASH_UNDONE', 'PENDING', 'estorno'],
    ['PAYMENT_CHARGEBACK_REQUESTED', 'CHARGEBACK_REQUESTED', 'contestacao'],
    ['PAYMENT_CHARGEBACK_DISPUTE', 'CHARGEBACK_DISPUTE', 'contestacao'],
    ['PAYMENT_AWAITING_CHARGEBACK_REVERSAL', 'AWAITING_CHARGEBACK_REVERSAL', 'contestacao']
  ]) {
    test(`CIT-481: ${evento} com ${status} retém o pedido pago e alerta a equipe`, async () => {
      const { pedido, brutoId, bruto, depois } = await rodar(evento, status, { estado: 'pago' });
      assert.equal(depois.estado, 'pago');
      assert.ok(depois.retido_em instanceof Date);
      assert.equal(depois.retido_motivo, motivo);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['processado', `pedido_retido_${motivo}`]);
      assert.deepEqual(filas.estado.alertas, [alertaEsperado(`pedido_retido_${motivo}`, brutoId, pedido.pedidoId)]);
      assert.deepEqual(await eventosPublicados(banco.admin), []);
    });
  }

  for (const estado of [
    'aguardando_pagamento', 'aguardando_pagamento_do_dominio', 'aguardando_registro_de_dominio', 'falha_no_provisionamento'
  ]) {
    test(`CIT-481: estorno em ${estado} retém sem mudar o estado`, async () => {
      const { depois } = await rodar('PAYMENT_REFUNDED', 'REFUNDED', { estado });
      assert.equal(depois.estado, estado);
      assert.equal(depois.retido_motivo, 'estorno');
    });
  }

  test('CIT-481: estorno da fatura dos domínios também retém', async () => {
    const pedido = await semearPedido(banco.admin, {
      estado: 'aguardando_registro_de_dominio', dominios: DOMINIO_NOVO, assinaturas: ASSINATURAS_COM_DOMINIOS
    });
    await processar(await brutoDeDominios(pedido, {
      bruto: { evento: 'PAYMENT_CHARGEBACK_REQUESTED' }, pagamento: { status: 'CHARGEBACK_REQUESTED' }
    }));
    assert.equal((await retencao(pedido.pedidoId)).retido_motivo, 'contestacao');
  });

  for (const [evento, status, codigo] of [
    ['PAYMENT_REFUNDED', 'REFUNDED', 'estorno_conta_ativa'],
    ['PAYMENT_CHARGEBACK_REQUESTED', 'CHARGEBACK_REQUESTED', 'contestacao_conta_ativa']
  ]) {
    test(`CIT-481: ${evento} com a conta ativa só alerta ${codigo}`, async () => {
      const { pedido, brutoId, bruto, depois } = await rodar(evento, status, { estado: 'ativo' });
      assert.deepEqual([depois.estado, depois.retido_em], ['ativo', null]);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['processado', codigo]);
      assert.deepEqual(filas.estado.alertas, [alertaEsperado(codigo, brutoId, pedido.pedidoId)]);
    });
  }

  for (const evento of ['PAYMENT_REFUND_DENIED', 'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_REFUNDED']) {
    test(`CIT-481: ${evento} com o pagamento ainda pago no Asaas alerta e não retém`, async () => {
      const { pedido, brutoId, bruto, depois } = await rodar(evento, 'RECEIVED', { estado: 'pago' });
      assert.equal(depois.retido_em, null);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'estorno_nao_confirmado']);
      assert.deepEqual(filas.estado.alertas, [alertaEsperado('estorno_nao_confirmado', brutoId, pedido.pedidoId)]);
    });
  }

  test('CIT-481: o 2º evento da mesma contestação alerta de novo e mantém a data da retenção', async () => {
    const { pedido, depois } = await rodar('PAYMENT_CHARGEBACK_REQUESTED', 'CHARGEBACK_REQUESTED', { estado: 'pago' });
    await processar(await brutoDeContas(pedido, {
      bruto: { evento: 'PAYMENT_CHARGEBACK_DISPUTE' }, pagamento: { status: 'CHARGEBACK_DISPUTE' }
    }));
    const fim = await retencao(pedido.pedidoId);
    assert.deepEqual(fim.retido_em, depois.retido_em);
    assert.equal(filas.estado.alertas.length, 2);
  });

  test('CIT-481: contestação revertida não solta o pedido; o pagamento confirmado alerta', async () => {
    const pedido = await semearPedido(banco.admin);
    await processar(await brutoDeContas(pedido));
    await processar(await brutoDeContas(pedido, {
      bruto: { evento: 'PAYMENT_CHARGEBACK_REQUESTED' }, pagamento: { status: 'CHARGEBACK_REQUESTED' }
    }));
    filas.estado.alertas.length = 0;
    const brutoId = await brutoDeContas(pedido, { bruto: { evento: 'PAYMENT_RECEIVED' }, pagamento: { status: 'RECEIVED' } });
    await processar(brutoId);
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).codigo, 'pagamento_repetido');
    assert.notEqual((await retencao(pedido.pedidoId)).retido_em, null);
    assert.deepEqual(filas.estado.alertas, [alertaEsperado('pagamento_de_pedido_retido', brutoId, pedido.pedidoId)]);
  });

  test('CIT-481: confirmação atrasada, já estornada no Asaas, retém; a reversão paga o pedido e ele segue retido', async () => {
    const { pedido, depois } = await rodar('PAYMENT_CONFIRMED', 'CHARGEBACK_REQUESTED');
    assert.deepEqual([depois.estado, depois.retido_motivo], ['aguardando_pagamento', 'contestacao']);
    await processar(await brutoDeContas(pedido));
    const fim = await retencao(pedido.pedidoId);
    assert.equal(fim.estado, 'pago');
    assert.notEqual(fim.retido_em, null);
  });

  for (const estado of ['cancelado', 'expirado']) {
    test(`CIT-481: estorno de pedido ${estado} alerta pelo estado e não retém`, async () => {
      const { pedido, brutoId, depois } = await rodar('PAYMENT_REFUNDED', 'REFUNDED', { estado });
      assert.equal(depois.retido_em, null);
      assert.deepEqual(filas.estado.alertas, [alertaEsperado(`pedido_${estado}`, brutoId, pedido.pedidoId)]);
    });
  }

  test('CIT-481: estorno de assinatura desconhecida alerta', async () => {
    const brutoId = await semearBruto(banco.admin, { evento: 'PAYMENT_REFUNDED', assinaturaId: 'sub_sem_dono' });
    await processar(brutoId);
    assert.deepEqual(filas.estado.alertas, [alertaEsperado('assinatura_desconhecida', brutoId, null)]);
    // CIT-488: sem referência, a assinatura é lida no Asaas (aqui, 404).
    assert.deepEqual(stub.chamadas.map((c) => c.caminho), ['/subscriptions/sub_sem_dono']);
  });

  test('CIT-481: Asaas fora do ar no estorno lança, e o bruto segue pendente', async () => {
    const pedido = await semearPedido(banco.admin, { estado: 'pago' });
    const brutoId = await brutoDeContas(pedido, { bruto: { evento: 'PAYMENT_REFUNDED' }, pagamento: { status: 'REFUNDED' } });
    const semAsaas = criarHandlerWebhook({ pool: banco.app, asaas: null, filas, log });
    await assert.rejects(semAsaas({ log }, { brutoId }));
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'pendente');
  });
});

describe('CIT-481: alerta de estorno pelo outbox', () => {
  for (const [estado, status, codigo] of [
    ['pago', 'REFUNDED', 'pedido_retido_estorno'],
    ['ativo', 'REFUNDED', 'estorno_conta_ativa'],
    ['pago', 'RECEIVED', 'estorno_nao_confirmado']
  ]) {
    test(`CIT-481: com a fila fora depois do COMMIT, ${codigo} não se perde nem duplica`, async () => {
      const pedido = await semearPedido(banco.admin, { estado });
      const brutoId = await brutoDeContas(pedido, { bruto: { evento: 'PAYMENT_REFUNDED', status }, pagamento: { status } });
      const add = filas.alertas.add;
      filas.alertas.add = async () => { throw new Error('redis fora'); };
      await processarSemAlerta(brutoId);
      assert.equal((await leituraDoBruto(banco.admin, brutoId)).codigo, codigo);
      await assert.rejects(entregarAlertas(), /redis fora/);

      filas.alertas.add = add;
      await processarSemAlerta(brutoId);
      await entregarAlertas();
      await entregarAlertas();
      assert.deepEqual(filas.estado.alertas, [alertaEsperado(codigo, brutoId, pedido.pedidoId)]);
    });
  }

  test('CIT-481: evento que não grava desfaz a retenção, e o bruto segue pendente', async () => {
    const pedido = await semearPedido(banco.admin, { estado: 'pago' });
    const brutoId = await brutoDeContas(pedido, { bruto: { evento: 'PAYMENT_REFUNDED' }, pagamento: { status: 'REFUNDED' } });
    await banco.admin.query('ALTER TABLE evento ADD CONSTRAINT recusa_teste CHECK (nome <> \'estorno_sinalizado\') NOT VALID');
    try {
      await assert.rejects(processarSemAlerta(brutoId), { code: '23514' });
    } finally {
      await banco.admin.query('ALTER TABLE evento DROP CONSTRAINT recusa_teste');
    }
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'pendente');
    const { rows: [{ retido_em: retidoEm }] } = await banco.admin.query('SELECT retido_em FROM pedido WHERE id = $1', [pedido.pedidoId]);
    assert.equal(retidoEm, null);
  });

  test('CIT-481: pagamento de pedido retido com alerta próprio envia os dois, com jobId distintos', async () => {
    const pedido = await semearPedido(banco.admin, { faturaRetida: true });
    await banco.admin.query(
      "UPDATE pedido SET retido_em = now(), retido_motivo = 'estorno', retencao_id = gen_random_uuid() WHERE id = $1", [pedido.pedidoId]
    );
    await processar(await brutoDeContas(pedido));
    assert.deepEqual(filas.estado.alertas.map((a) => a.data.codigo), ['contato_divergente', 'pagamento_de_pedido_retido']);
    assert.equal(new Set(filas.estado.alertas.map((a) => a.opts.jobId)).size, 2);
  });

  test('CIT-481: evento com payload fora do formato vai a failed sem alerta', async () => {
    const { alerta_estorno: { tratar } } = consumidoresDoAmbiente({ painelHabilitado: false, filas });
    const id = randomUUID();
    const valido = { agregado_tipo: 'pedido', agregado_id: id, payload: { pedidoId: id, brutoId: randomUUID(), codigo: 'estorno_conta_ativa' } };
    for (const evento of [
      { ...valido, agregado_tipo: 'assinatura' }, { ...valido, agregado_id: randomUUID() },
      { ...valido, payload: { ...valido.payload, brutoId: 'x' } }, { ...valido, payload: { ...valido.payload, codigo: 'Texto livre' } },
      { ...valido, payload: null }
    ]) {
      await assert.rejects(tratar({ evento, log }), UnrecoverableError);
    }
    assert.deepEqual(filas.estado.alertas, []);
  });
});

describe('CA11: fatura retida e conflito de conta', () => {
  test('CA11(a): fatura retida paga o pedido e publica pedido_pago, mas não cria conta, e alerta contato_divergente', async () => {
    const pedido = await semearPedido(banco.admin, { faturaRetida: true });
    const brutoId = await brutoDeContas(pedido);
    await processar(brutoId);

    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
    assert.deepEqual(nomes(await eventosPublicados(banco.admin)), ['pedido_pago']);
    assert.deepEqual(await contasDoTitular(banco.admin), []);
    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['processado', 'conta_nao_criada_fatura_retida']);
    assert.deepEqual(filas.estado.alertas, [alertaEsperado('contato_divergente', brutoId, pedido.pedidoId)]);
  });

  test('CA11(b): 2º pedido pago do mesmo cliente não cria 2ª conta nem 2º conta_titular_criada', async () => {
    const primeiro = await semearPedido(banco.admin);
    await processar(await brutoDeContas(primeiro));
    const segundo = await semearPedido(banco.admin, { clienteId: primeiro.clienteId, assinaturas: { contas: 'sub_contas_2' } });
    const referencia = `pedido:${segundo.pedidoId}:contas`;
    semearPagamentoNoStub(stub, { id: 'pay_9', subscription: 'sub_contas_2', externalReference: referencia });
    const brutoId = await semearBruto(banco.admin, { pagamentoId: 'pay_9', assinaturaId: 'sub_contas_2', referenciaExterna: referencia });
    await processar(brutoId);

    assert.equal((await estadoDoPedido(banco.admin, segundo.pedidoId)).estado, 'pago');
    assert.equal((await contasDoTitular(banco.admin)).length, 1);
    assert.deepEqual(nomes(await eventosPublicados(banco.admin)), ['conta_titular_criada', 'pedido_pago', 'pedido_pago']);
    assert.deepEqual(filas.estado.alertas, []);
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'processado');
  });

  test('CA11(c): e-mail do pedido em conta de outro cliente não cria conta, alerta conta_email_em_uso e o handler conclui sem lançar', async () => {
    const outro = await semearCliente(banco.admin);
    await banco.admin.query("INSERT INTO conta_titular (cliente_id, email) VALUES ($1, 'titular@exemplo.test')", [outro]);
    const pedido = await semearPedido(banco.admin);
    const brutoId = await brutoDeContas(pedido);
    await assert.doesNotReject(processar(brutoId));

    const contas = await contasDoTitular(banco.admin);
    assert.equal(contas.length, 1);
    assert.equal(contas[0].cliente_id, outro);
    assert.equal(nomes(await eventosPublicados(banco.admin)).includes('conta_titular_criada'), false);
    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['processado', 'conta_email_em_uso']);
    assert.deepEqual(filas.estado.alertas, [alertaEsperado('conta_email_em_uso', brutoId, pedido.pedidoId)]);
  });
});

describe('CA12 e CA8: eventos fora da lista, assinatura desconhecida e erros recuperáveis', () => {
  for (const [rotulo, opcoes] of [
    ['SUBSCRIPTION_CREATED sem payment', { evento: 'SUBSCRIPTION_CREATED', pagamentoId: null, assinaturaId: null }],
    ['PAYMENT_DUNNING_RECEIVED', { evento: 'PAYMENT_DUNNING_RECEIVED' }]
  ]) {
    test(`CA12(b): ${rotulo} fica ignorado evento_fora_da_lista, sem publicar nem chamar o Asaas`, async () => {
      const pedido = await semearPedido(banco.admin);
      const brutoId = await semearBruto(banco.admin, opcoes);
      await processar(brutoId);

      const bruto = await leituraDoBruto(banco.admin, brutoId);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'evento_fora_da_lista']);
      await verificarSemEfeito(pedido);
      assert.equal(stub.chamadas.length, 0);
    });
  }

  test('CA12(d): assinatura desconhecida com referência de outro sistema fica ignorada cobranca_alheia, sem alerta (CIT-488)', async () => {
    const brutoId = await semearBruto(banco.admin, { assinaturaId: 'sub_sem_dono', referenciaExterna: 'texto-livre' });
    await processar(brutoId);

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'cobranca_alheia']);
    assert.deepEqual(filas.estado.alertas, []);
    assert.equal(stub.chamadas.length, 0);
  });

  test('CA12(d): referência de pedido inexistente também fica ignorada assinatura_desconhecida', async () => {
    const brutoId = await semearBruto(banco.admin, {
      assinaturaId: 'sub_sem_dono', referenciaExterna: `pedido:${randomUUID()}:contas`
    });
    await processar(brutoId);
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).codigo, 'assinatura_desconhecida');
  });

  test('CA8(d): pedido em aguardando_pagamento sem assinatura local fica divergente assinatura_divergente, com alerta', async () => {
    const pedido = await semearPedido(banco.admin, { assinaturas: {} });
    const brutoId = await semearBruto(banco.admin, { referenciaExterna: `pedido:${pedido.pedidoId}:contas` });
    await processar(brutoId);

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['divergente', 'assinatura_divergente']);
    assert.deepEqual(filas.estado.alertas, [alertaEsperado('assinatura_divergente', brutoId, pedido.pedidoId)]);
  });

  test('CA8(d): pedido em criando sem assinatura local lança Error (não Unrecoverable) e, criada a assinatura, a nova execução aplica o efeito', async () => {
    const pedido = await semearPedido(banco.admin, { estado: 'criando', assinaturas: {} });
    const referencia = `pedido:${pedido.pedidoId}:contas`;
    semearPagamentoNoStub(stub, { externalReference: referencia });
    const brutoId = await semearBruto(banco.admin, { referenciaExterna: referencia });

    const erro = await processar(brutoId).then(() => null, (e) => e);
    assert.ok(erro instanceof Error);
    assert.ok(!(erro instanceof UnrecoverableError));
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'pendente');
    assert.equal(stub.chamadas.length, 0);
    await verificarSemEfeito(pedido, 'criando');

    await banco.admin.query(
      `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, asaas_assinatura_id)
       VALUES ($1, $2, 'contas', 'mensal', 4990, 'sub_contas_1')`, [pedido.pedidoId, pedido.clienteId]
    );
    await banco.admin.query("UPDATE pedido SET estado = 'aguardando_pagamento', criando_desde = NULL WHERE id = $1", [pedido.pedidoId]);
    await processar(brutoId);
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'pago');
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'processado');
  });

  test('CA8(d): pedido em criando com assinatura local também lança Error e deixa o bruto pendente', async () => {
    const pedido = await semearPedido(banco.admin, { estado: 'criando' });
    const brutoId = await brutoDeContas(pedido);
    const erro = await processar(brutoId).then(() => null, (e) => e);
    assert.ok(erro instanceof Error && !(erro instanceof UnrecoverableError));
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'pendente');
  });

  for (const [descricao, estado, assinaturas, codigo, situacao] of [
    ['falhou_na_criacao sem assinatura local', 'falhou_na_criacao', {}, 'pedido_falhou_na_criacao', 'ignorado'],
    ['falhou_na_criacao com assinatura local', 'falhou_na_criacao', { contas: 'sub_contas_1' }, 'pedido_falhou_na_criacao', 'ignorado'],
    ['cancelado com assinatura local', 'cancelado', { contas: 'sub_contas_1' }, 'pedido_cancelado', 'ignorado'],
    ['cancelado sem assinatura local', 'cancelado', {}, 'assinatura_divergente', 'divergente']
  ]) {
    test(`CA8(d): pedido ${descricao} fica ${situacao} ${codigo}, com alerta, sem chamar o Asaas e sem lançar`, async () => {
      const pedido = await semearPedido(banco.admin, { estado, assinaturas });
      const brutoId = await semearBruto(banco.admin, { referenciaExterna: `pedido:${pedido.pedidoId}:contas` });
      await processar(brutoId);

      const bruto = await leituraDoBruto(banco.admin, brutoId);
      assert.deepEqual([bruto.situacao, bruto.codigo], [situacao, codigo]);
      assert.deepEqual(filas.estado.alertas, [alertaEsperado(codigo, brutoId, pedido.pedidoId)]);
      assert.equal(stub.chamadas.length, 0);
    });
  }

  test('CA8(b): Asaas com 500 faz o handler lançar, deixa o bruto pendente e o pedido inalterado', async () => {
    const pedido = await semearPedido(banco.admin);
    stub.definir('GET /payments/{id}', { status: 500 });
    const brutoId = await brutoDeContas(pedido);
    const erro = await processar(brutoId).then(() => null, (e) => e);
    assert.ok(erro instanceof Error && !(erro instanceof UnrecoverableError));
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'pendente');
    await verificarSemEfeito(pedido);
    assert.deepEqual(filas.estado.alertas, []);
  });

  test('CA8: sem adaptador do Asaas o handler lança e o bruto fica para reenvio', async () => {
    const pedido = await semearPedido(banco.admin);
    const brutoId = await brutoDeContas(pedido);
    const semAsaas = criarHandlerWebhook({ pool: banco.app, asaas: undefined, filas, log });
    await assert.rejects(semAsaas({ log }, { brutoId }), /asaas não configurado/);
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'pendente');
  });

  test('CA8: brutoId inválido ou inexistente vira UnrecoverableError (sem nova tentativa)', async () => {
    await assert.rejects(processar('nao-e-uuid'), UnrecoverableError);
    await assert.rejects(processar(randomUUID()), UnrecoverableError);
    await assert.rejects(handler({ log }, undefined), UnrecoverableError);
  });
});

describe('CA8(d): estado do pedido relido depois da trava', () => {
  // `connect` é chamado depois da leitura sem trava e da conferência no Asaas, e antes do
  // BEGIN: o pedido muda nessa janela.
  function handlerComMudancaNaJanela(pedidoId, sql) {
    const pool = {
      query: (...args) => banco.app.query(...args),
      connect: async () => {
        await banco.admin.query(sql, [pedidoId]);
        return banco.app.connect();
      }
    };
    return criarHandlerWebhook({
      pool, asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA', timeoutMs: 1000 }), filas, log
    });
  }

  test('CA8(d): pedido que vira criando entre a leitura e a trava faz o handler lançar Error, sem efeito e com o bruto pendente', async () => {
    const pedido = await semearPedido(banco.admin);
    const brutoId = await brutoDeContas(pedido);
    const h = handlerComMudancaNaJanela(pedido.pedidoId, "UPDATE pedido SET estado = 'criando', criando_desde = now() WHERE id = $1");
    const erro = await h({ log }, { brutoId }).then(() => null, (e) => e);
    assert.ok(erro instanceof Error && !(erro instanceof UnrecoverableError));
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'pendente');
    await verificarSemEfeito(pedido, 'criando');
  });

  for (const [estado, sql] of [
    ['cancelado', "UPDATE pedido SET estado = 'cancelado' WHERE id = $1"],
    ['falhou_na_criacao', "UPDATE pedido SET estado = 'falhou_na_criacao', falha_motivo = 'motivo_ficticio' WHERE id = $1"]
  ]) {
    test(`CA8(d): pedido que vira ${estado} entre a leitura e a trava fica ignorado pedido_${estado}, com alerta e sem efeito`, async () => {
      const pedido = await semearPedido(banco.admin);
      const brutoId = await brutoDeContas(pedido);
      await handlerComMudancaNaJanela(pedido.pedidoId, sql)({ log }, { brutoId });

      const bruto = await leituraDoBruto(banco.admin, brutoId);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', `pedido_${estado}`]);
      await verificarSemEfeito(pedido, estado);
      assert.deepEqual(filas.estado.alertas, [alertaEsperado(`pedido_${estado}`, brutoId, pedido.pedidoId)]);
    });
  }

  test('CIT-290 CA10: PAYMENT_RECEIVED de pedido cancelado pela efetivação do cancelamento → ignorado pedido_cancelado, sem efeito', { tag: '@CIT-290' }, async () => {
    const pedido = await semearPedido(banco.admin, { estado: 'cancelado', assinaturas: { contas: 'sub_contas_1' } });
    const brutoId = await brutoDeContas(pedido);
    await processar(brutoId);

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'pedido_cancelado']);
    await verificarSemEfeito(pedido, 'cancelado');
  });

  test('CA8(d): o vencimento também não tem efeito com o pedido cancelado entre a leitura e a trava', async () => {
    const pedido = await semearPedido(banco.admin);
    semearPagamentoNoStub(stub, { id: 'pay_3', status: 'OVERDUE' });
    const brutoId = await semearBruto(banco.admin, { evento: 'PAYMENT_OVERDUE', pagamentoId: 'pay_3', status: 'OVERDUE' });
    await handlerComMudancaNaJanela(pedido.pedidoId, "UPDATE pedido SET estado = 'cancelado' WHERE id = $1")({ log }, { brutoId });
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).codigo, 'pedido_cancelado');
    assert.deepEqual(await eventosPublicados(banco.admin), []);
  });
});

describe('CA9: resultado já gravado por outra execução', () => {
  test('CA9: se outra execução gravar o resultado antes, o handler loga "já processado por outra execução", não sobrescreve nem alerta', async () => {
    const pedido = await semearPedido(banco.admin);
    const brutoId = await brutoDeContas(pedido, { pagamento: { subscription: 'sub_outra' } });
    const captura = criarCapturaDeLog();
    const logCapturado = criarLogger({ level: 'info', stream: captura.stream });
    const pool = {
      query: async (texto, params) => {
        if (/UPDATE asaas_webhook_evento SET situacao/.test(texto)) {
          await banco.admin.query(
            "UPDATE asaas_webhook_evento SET situacao = 'processado', processado_em = now(), codigo = 'outra_execucao' WHERE id = $1",
            [brutoId]
          );
        }
        return banco.app.query(texto, params);
      },
      connect: () => banco.app.connect()
    };
    const h = criarHandlerWebhook({
      pool, asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA', timeoutMs: 1000 }), filas, log: logCapturado
    });
    await h({ log: logCapturado }, { brutoId });

    assert.ok(captura.linhas().some((l) => l.msg === 'webhook já processado por outra execução' && l.brutoId === brutoId));
    assert.ok(!captura.linhas().some((l) => l.msg === 'webhook sem efeito'));
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).codigo, 'outra_execucao');
    assert.deepEqual(filas.estado.alertas, []);
  });
});

// CIT-83 CA11 (D20): depois de alterar a quantidade de contas, o pagamento confere com o valor
// atual, o novo da pendente, um anterior aplicado na janela de um ciclo ou o do retrato.
describe('CIT-83 CA11: valores aceitos no pagamento depois da alteração da assinatura', () => {
  let sequencia = 0;

  // Pedido `ativo` com retrato 4000 (total, sem avulsos) e a assinatura de contas em `atual`.
  async function pedidoAlterado(atual, { ciclo = 'mensal' } = {}) {
    const pedido = await semearPedido(banco.admin, { estado: 'ativo', ciclo });
    await banco.admin.query('UPDATE pedido SET total_centavos = 4000 WHERE id = $1', [pedido.pedidoId]);
    await banco.admin.query('UPDATE assinatura SET valor_centavos = $2 WHERE id = $1', [pedido.assinaturaContasId, atual]);
    return pedido;
  }

  async function alteracao(pedido, { de, para, anterior, novo, estado = 'aplicada', diasAtras = 0 }) {
    await banco.admin.query(
      `INSERT INTO assinatura_alteracao (assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos,
                                         versao_tabela, autor_tipo, autor_id, estado, criado_em, concluida_em)
       VALUES ($1, '5gb', $2, $3, $4, $5, 'v', 'sistema', $6, $7, now() - make_interval(days => $8),
               CASE WHEN $7 = 'pendente' THEN NULL ELSE now() - make_interval(days => $8) END)`,
      [pedido.assinaturaContasId, de, para, anterior, novo, randomUUID(), estado, diasAtras]
    );
  }

  async function pagar(pedido, value) {
    sequencia += 1;
    const id = `pay_cit83_${sequencia}`;
    const brutoId = await brutoDeContas(pedido, { pagamento: { id, value }, bruto: { pagamentoId: id } });
    await processar(brutoId);
    const bruto = await leituraDoBruto(banco.admin, brutoId);
    return [bruto.situacao, bruto.codigo];
  }

  const SEGUINTE = ['processado', 'cobranca_paga'];
  const DIVERGENTE = ['divergente', 'valor_divergente'];

  test('CIT-83 CA11: depois de 4 → 5 (atual 47,50), o pagamento de 40,00 (anterior na janela) é aceito (cobranca_paga)', { tag: '@CIT-83' }, async () => {
    const pedido = await pedidoAlterado(4750);
    await alteracao(pedido, { de: 4, para: 5, anterior: 4000, novo: 4750, diasAtras: 1 });
    assert.deepEqual(await pagar(pedido, 40), SEGUINTE);
    assert.deepEqual(await pagar(pedido, 47.5), SEGUINTE);
    assert.deepEqual(filas.estado.alertas, []);
  });

  test('CIT-83 CA11: janela de um ciclo no mensal: anterior de 10 dias aceito; anterior de 40 dias e o retrato (com aplicada) divergentes', { tag: '@CIT-83' }, async () => {
    const pedido = await pedidoAlterado(6650);
    await alteracao(pedido, { de: 4, para: 5, anterior: 4000, novo: 4750, diasAtras: 50 });
    await alteracao(pedido, { de: 5, para: 6, anterior: 4750, novo: 5700, diasAtras: 40 });
    await alteracao(pedido, { de: 6, para: 7, anterior: 5700, novo: 6650, diasAtras: 10 });
    assert.deepEqual(await pagar(pedido, 57), SEGUINTE);
    assert.deepEqual(await pagar(pedido, 40), DIVERGENTE, 'o retrato com alteração aplicada fora da janela');
    assert.deepEqual(await pagar(pedido, 47.5), DIVERGENTE, 'fora da janela');
  });

  test('CIT-83 CA11: com pendente 47,50 e atual 40,00, o pagamento de 47,50 é aceito; 33,00 divergente', { tag: '@CIT-83' }, async () => {
    const pedido = await pedidoAlterado(4000);
    await alteracao(pedido, { de: 4, para: 5, anterior: 4000, novo: 4750, estado: 'pendente' });
    assert.deepEqual(await pagar(pedido, 47.5), SEGUINTE);
    assert.deepEqual(await pagar(pedido, 33), DIVERGENTE);
  });

  test('CIT-83 CA11: sem alteração aplicada, o retrato é aceito; com uma aplicada fora da janela, não', { tag: '@CIT-83' }, async () => {
    const pedido = await pedidoAlterado(4990);
    assert.deepEqual(await pagar(pedido, 40), SEGUINTE, 'o retrato sem alteração aplicada');
    await alteracao(pedido, { de: 4, para: 5, anterior: 4000, novo: 4990, diasAtras: 60 });
    assert.deepEqual(await pagar(pedido, 40), DIVERGENTE);
  });

  test('CIT-83 CA11: janela de um ciclo no anual (370 dias): anterior de 300 dias aceito; de 380 dias divergente', { tag: '@CIT-83' }, async () => {
    const pedido = await pedidoAlterado(59280, { ciclo: 'anual' });
    await alteracao(pedido, { de: 3, para: 4, anterior: 28800, novo: 38400, diasAtras: 380 });
    await alteracao(pedido, { de: 4, para: 5, anterior: 38400, novo: 48000, diasAtras: 300 });
    await alteracao(pedido, { de: 5, para: 6, anterior: 48000, novo: 59280, diasAtras: 10 });
    assert.deepEqual(await pagar(pedido, 384), SEGUINTE, '300 dias');
    assert.deepEqual(await pagar(pedido, 288), DIVERGENTE, '380 dias');
  });
});

// ---------------------------------------------------------------------------
// CIT-291 CA3: pedido expirado não provisiona; pagamento alerta, vencimento só é ignorado
// ---------------------------------------------------------------------------

describe('CIT-291 CA3: pedido expirado', { tag: '@CIT-291' }, () => {
  const ASSINATURAS = { contas: 'sub_contas_1', dominios: 'sub_dom_1' };

  // Pagamento de contas ou de domínios do pedido, com o evento e o status pedidos.
  async function brutoDoPagamento(pedido, tipo, evento) {
    const status = { PAYMENT_OVERDUE: 'OVERDUE', PAYMENT_CONFIRMED: 'CONFIRMED', PAYMENT_RECEIVED: 'RECEIVED' }[evento];
    const aberto = { evento, status };
    if (tipo === 'contas') return brutoDeContas(pedido, { bruto: aberto, pagamento: { status } });
    return brutoDeDominios(pedido, { bruto: aberto, pagamento: { status } });
  }

  async function semEfeitoNoPedido(pedido) {
    const linha = await estadoDoPedido(banco.admin, pedido.pedidoId);
    assert.equal(linha.estado, 'expirado');
    assert.equal(linha.dominio_pago_em, null);
    assert.deepEqual(await eventosPublicados(banco.admin), []);
    assert.deepEqual(await contasDoTitular(banco.admin), []);
  }

  for (const evento of ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED']) {
    for (const tipo of ['contas', 'dominios']) {
      test(`CA3: ${evento} de ${tipo} de pedido expirado fica ignorado pedido_expirado, com alerta, sem efeito e sem chamar o Asaas`, async () => {
        const pedido = await semearPedido(banco.admin, { estado: 'expirado', assinaturas: ASSINATURAS });
        const brutoId = await brutoDoPagamento(pedido, tipo, evento);
        await processar(brutoId);

        const bruto = await leituraDoBruto(banco.admin, brutoId);
        assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'pedido_expirado']);
        await semEfeitoNoPedido(pedido);
        assert.deepEqual(filas.estado.alertas, [alertaEsperado('pedido_expirado', brutoId, pedido.pedidoId)]);
        assert.equal(stub.chamadas.length, 0);
      });
    }
  }

  for (const tipo of ['contas', 'dominios']) {
    test(`CA3: PAYMENT_OVERDUE de ${tipo} de pedido expirado fica ignorado pedido_expirado, sem cobranca_vencida e sem alerta`, async () => {
      const pedido = await semearPedido(banco.admin, { estado: 'expirado', assinaturas: ASSINATURAS });
      const brutoId = await brutoDoPagamento(pedido, tipo, 'PAYMENT_OVERDUE');
      await processar(brutoId);

      const bruto = await leituraDoBruto(banco.admin, brutoId);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'pedido_expirado']);
      await semEfeitoNoPedido(pedido);
      assert.deepEqual(filas.estado.alertas, []);
    });
  }

  // `connect` é chamado depois da leitura sem trava e da conferência no Asaas, e antes do BEGIN: o pedido
  // vira `expirado` nessa janela e só a checagem depois da trava o pega.
  function handlerComExpiracaoNaJanela(pedidoId) {
    const pool = {
      query: (...args) => banco.app.query(...args),
      connect: async () => {
        await banco.admin.query("UPDATE pedido SET estado = 'expirado' WHERE id = $1", [pedidoId]);
        return banco.app.connect();
      }
    };
    return criarHandlerWebhook({
      pool, asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA', timeoutMs: 1000 }), filas, log
    });
  }

  for (const [tipo, evento] of [['contas', 'PAYMENT_RECEIVED'], ['contas', 'PAYMENT_CONFIRMED'], ['dominios', 'PAYMENT_RECEIVED']]) {
    test(`CA3: ${evento} de ${tipo} de pedido que vira expirado entre a leitura e a trava fica ignorado pedido_expirado, com alerta e sem efeito`, async () => {
      const pedido = await semearPedido(banco.admin, { assinaturas: ASSINATURAS });
      const brutoId = await brutoDoPagamento(pedido, tipo, evento);
      await handlerComExpiracaoNaJanela(pedido.pedidoId)({ log }, { brutoId });

      const bruto = await leituraDoBruto(banco.admin, brutoId);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'pedido_expirado']);
      await semEfeitoNoPedido(pedido);
      assert.deepEqual(filas.estado.alertas, [alertaEsperado('pedido_expirado', brutoId, pedido.pedidoId)]);
    });
  }

  test('CA3: PAYMENT_OVERDUE de pedido que vira expirado entre a leitura e a trava fica ignorado pedido_expirado, sem alerta e sem cobranca_vencida', async () => {
    const pedido = await semearPedido(banco.admin, { assinaturas: ASSINATURAS });
    const brutoId = await brutoDoPagamento(pedido, 'contas', 'PAYMENT_OVERDUE');
    await handlerComExpiracaoNaJanela(pedido.pedidoId)({ log }, { brutoId });

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'pedido_expirado']);
    await semEfeitoNoPedido(pedido);
    assert.deepEqual(filas.estado.alertas, []);
  });

  // Eventos fora da lista de cobrança (dinheiro, disputa, cobrança nova) de pedido expirado alertam; vencimento,
  // remoção e visualização, não.
  for (const [evento, alerta] of [
    ['PAYMENT_DUNNING_RECEIVED', true], ['PAYMENT_REFUNDED', true], ['PAYMENT_CREATED', true],
    ['PAYMENT_DELETED', false], ['PAYMENT_BANK_SLIP_VIEWED', false], ['PAYMENT_CHECKOUT_VIEWED', false]
  ]) {
    test(`CA3: ${evento} de pedido expirado fica ignorado pedido_expirado ${alerta ? 'com' : 'sem'} alerta e sem efeito`, async () => {
      const pedido = await semearPedido(banco.admin, { estado: 'expirado', assinaturas: ASSINATURAS });
      const brutoId = await semearBruto(banco.admin, { evento, pagamentoId: 'pay_1', assinaturaId: 'sub_contas_1', status: 'RECEIVED' });
      await processar(brutoId);

      const bruto = await leituraDoBruto(banco.admin, brutoId);
      assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'pedido_expirado']);
      await semEfeitoNoPedido(pedido);
      assert.deepEqual(filas.estado.alertas, alerta ? [alertaEsperado('pedido_expirado', brutoId, pedido.pedidoId)] : []);
    });
  }

  test('CA3: evento fora da lista de pedido que não está expirado segue evento_fora_da_lista, sem alerta', async () => {
    await semearPedido(banco.admin, { assinaturas: ASSINATURAS });
    const brutoId = await semearBruto(banco.admin, { evento: 'PAYMENT_DUNNING_RECEIVED', pagamentoId: 'pay_1', assinaturaId: 'sub_contas_1' });
    await processar(brutoId);

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'evento_fora_da_lista']);
    assert.deepEqual(filas.estado.alertas, []);
  });

  test('CA3: PAYMENT_OVERDUE de cobrança removida com o pedido ainda aguardando_pagamento segue divergente pagamento_inexistente, com alerta', async () => {
    const pedido = await semearPedido(banco.admin, { assinaturas: ASSINATURAS });
    // Sem pagamento semeado no stub: o Asaas responde 404 (cobrança removida pela expiração em andamento).
    const brutoId = await semearBruto(banco.admin, {
      evento: 'PAYMENT_OVERDUE', pagamentoId: 'pay_removida', status: 'OVERDUE',
      referenciaExterna: `pedido:${pedido.pedidoId}:contas`
    });
    await processar(brutoId);

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['divergente', 'pagamento_inexistente']);
    assert.deepEqual(filas.estado.alertas, [alertaEsperado('pagamento_inexistente', brutoId, pedido.pedidoId)]);
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).estado, 'aguardando_pagamento');
  });
});

// ---- CIT-382: pagamento de pedido de cliente já anonimizado ------------------------------------

describe('CIT-382: pagamento depois da anonimização', { tag: '@CIT-382' }, () => {
  const ANONIMIZAR = 'SELECT public.anonimizar_cliente($1) AS r';

  // Conta com exclusão aprovada há 31 dias e um pedido não pago criado depois da aprovação.
  async function semearAprovado(opcoes = {}) {
    const pedido = await semearPedido(banco.admin, { assinaturas: ASSINATURAS_COM_DOMINIOS, dominios: DOMINIO_NOVO, ...opcoes });
    const { rows: [conta] } = await banco.admin.query(
      "INSERT INTO conta_titular (cliente_id, email, estado) VALUES ($1, 'titular@exemplo.test', 'ativa') RETURNING id", [pedido.clienteId],
    );
    const { rows: [solicitacao] } = await banco.admin.query(
      `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, estado, decidido_em, decidido_por)
       VALUES ($1, $2, 'EXC-20261214-0A1B2C3D', 'aprovada', now() - interval '31 days', 'operador') RETURNING id`,
      [conta.id, pedido.clienteId],
    );
    return { ...pedido, solicitacaoId: solicitacao.id };
  }

  async function semEfeitoDoAnonimizado(pedido, contasAntes) {
    const { estado, dominio_pago_em: dominioPagoEm } = await estadoDoPedido(banco.admin, pedido.pedidoId);
    assert.deepEqual([estado, dominioPagoEm], ['aguardando_pagamento', null]);
    assert.deepEqual(await eventosPublicados(banco.admin), [], 'sem evento: nem e-mail, nem provisionamento, nem tarefa de domínio');
    assert.equal((await banco.admin.query('SELECT 1 FROM email_envio')).rowCount, 0);
    assert.deepEqual(await contasDoTitular(banco.admin), contasAntes);
  }

  for (const [rotulo, criarBruto] of [['contas', brutoDeContas], ['domínios', brutoDeDominios]]) {
    test(`CA5: pagamento de ${rotulo} fica no bruto, sem conta, e-mail nem provisionamento, e alerta a equipe sem dado pessoal`, async () => {
      const pedido = await semearAprovado();
      assert.equal((await banco.app.query(ANONIMIZAR, [pedido.solicitacaoId])).rows[0].r, 'executada');
      const contas = await contasDoTitular(banco.admin);
      const brutoId = await criarBruto(pedido);
      await processar(brutoId);

      await semEfeitoDoAnonimizado(pedido, contas);
      const { rows: [bruto] } = await banco.admin.query(
        'SELECT situacao, codigo, pagamento_id IS NOT NULL AS pagamento, valor_centavos > 0 AS valor FROM asaas_webhook_evento WHERE id = $1', [brutoId],
      );
      assert.deepEqual(bruto, { situacao: 'ignorado', codigo: 'pagamento_apos_anonimizacao', pagamento: true, valor: true });
      assert.deepEqual(filas.estado.alertas, [alertaEsperado('pagamento_apos_anonimizacao', brutoId, pedido.pedidoId)]);
    });
  }

  test('CA5: fatura vencida de cliente anonimizado não emite cobranca_vencida nem alerta', async () => {
    const pedido = await semearAprovado();
    await banco.app.query(ANONIMIZAR, [pedido.solicitacaoId]);
    const contas = await contasDoTitular(banco.admin);
    const brutoId = await brutoDeContas(pedido, {
      bruto: { evento: 'PAYMENT_OVERDUE', status: 'OVERDUE' }, pagamento: { status: 'OVERDUE' },
    });
    await processar(brutoId);
    await semEfeitoDoAnonimizado(pedido, contas);
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).codigo, 'cliente_anonimizado');
    assert.deepEqual(filas.estado.alertas, []);
  });

  // `promessa` ainda pendente (à espera da trava) depois de 300 ms.
  async function espera(promessa, rotulo) {
    const pendente = Symbol('pendente');
    const primeiro = await Promise.race([promessa, new Promise((resolve) => setTimeout(resolve, 300, pendente))]);
    assert.equal(primeiro, pendente, rotulo);
  }

  test('CA5: corrida, anonimização primeiro: o webhook espera e encontra o cliente já anonimizado', async () => {
    const pedido = await semearAprovado();
    const brutoId = await brutoDeContas(pedido);
    const funcao = await banco.app.connect();
    let webhook;
    try {
      await funcao.query('BEGIN');
      assert.equal((await funcao.query(ANONIMIZAR, [pedido.solicitacaoId])).rows[0].r, 'executada');
      webhook = processar(brutoId);
      await espera(webhook, 'o webhook espera a trava do pedido');
      await funcao.query('COMMIT');
    } finally {
      await funcao.query('ROLLBACK');
      funcao.release();
    }
    await webhook;
    await semEfeitoDoAnonimizado(pedido, await contasDoTitular(banco.admin));
    assert.deepEqual(filas.estado.alertas, [alertaEsperado('pagamento_apos_anonimizacao', brutoId, pedido.pedidoId)]);
  });

  test('CA5: corrida, pagamento primeiro: a anonimização espera, vê o pedido pago e é bloqueada', async () => {
    const pedido = await semearAprovado();
    const pagamento = await banco.app.connect();
    let funcao;
    try {
      await pagamento.query('BEGIN');
      await travarPedido(pagamento, pedido.pedidoId);
      await mudarEstadoDoPedido(pagamento, pedido.pedidoId, 'pago');
      funcao = banco.app.query(ANONIMIZAR, [pedido.solicitacaoId]);
      await espera(funcao, 'a anonimização espera a trava do pedido');
      await pagamento.query('COMMIT');
    } finally {
      await pagamento.query('ROLLBACK');
      pagamento.release();
    }
    assert.equal((await funcao).rows[0].r, 'bloqueada');
    const { rows: [cliente] } = await banco.admin.query('SELECT anonimizado_em FROM cliente WHERE id = $1', [pedido.clienteId]);
    assert.equal(cliente.anonimizado_em, null);
  });

  test('CA5: o endereço fictício gravado na anonimização nunca é destinatário (vale para o e-mail já na fila)', async () => {
    const pedido = await semearAprovado();
    await banco.app.query(ANONIMIZAR, [pedido.solicitacaoId]);
    const [conta] = await contasDoTitular(banco.admin);
    assert.equal(destinatarioValido(conta.email), false);
    assert.equal(destinatarioValido('titular@exemplo.test'), true);
  });
});

describe('CIT-102 CA3: PAYMENT_CREATED não ativa pedido', { concurrency: false }, () => {
  test('CIT-102 CA3: PAYMENT_CREATED com o pagamento PENDING fica ignorado evento_fora_da_lista, com o pedido aguardando_pagamento e 0 eventos', { tag: '@CIT-102' }, async () => {
    const pedido = await semearPedido(banco.admin, { assinaturas: { contas: 'sub_contas_1' } });
    const referencia = `pedido:${pedido.pedidoId}:contas`;
    semearPagamentoNoStub(stub, { status: 'PENDING', externalReference: referencia });
    const brutoId = await semearBruto(banco.admin, {
      evento: 'PAYMENT_CREATED', status: 'PENDING', referenciaExterna: referencia
    });
    await processar(brutoId);

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'evento_fora_da_lista']);
    const atual = await estadoDoPedido(banco.admin, pedido.pedidoId);
    assert.equal(atual.estado, 'aguardando_pagamento');
    assert.equal(atual.dominio_pago_em, null);
    assert.deepEqual(await eventosPublicados(banco.admin), []);
  });

  test('CIT-102 CA3: PAYMENT_CREATED de domínios com o pagamento PENDING deixa dominio_pago_em nulo e 0 eventos', { tag: '@CIT-102' }, async () => {
    const pedido = await semearPedido(banco.admin, {
      assinaturas: { contas: 'sub_contas_1', dominios: 'sub_dom_1' }, dominios: [{ nome: 'exemplo-novo.com.br', tipo: 'novo', papel: 'principal' }]
    });
    const referencia = `pedido:${pedido.pedidoId}:dominios`;
    semearPagamentoNoStub(stub, { id: 'pay_d1', subscription: 'sub_dom_1', status: 'PENDING', externalReference: referencia });
    const brutoId = await semearBruto(banco.admin, {
      evento: 'PAYMENT_CREATED', pagamentoId: 'pay_d1', assinaturaId: 'sub_dom_1', status: 'PENDING', referenciaExterna: referencia
    });
    await processar(brutoId);

    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], ['ignorado', 'evento_fora_da_lista']);
    assert.equal((await estadoDoPedido(banco.admin, pedido.pedidoId)).dominio_pago_em, null);
    assert.deepEqual(await eventosPublicados(banco.admin), []);
  });
});

describe('CIT-488: cobrança de outra empresa na mesma conta do Asaas', { tag: '@CIT-488' }, () => {
  const ALHEIA = 'sub_alheia_1';
  const lidas = () => stub.chamadas.map((c) => `${c.metodo} ${c.caminho}`);
  const UMA_LEITURA = [`GET /subscriptions/${ALHEIA}`];
  let pedido;

  // Um pedido do CITMail no banco: nenhum ramo pode mudá-lo.
  beforeEach(async () => { pedido = await semearPedido(banco.admin); });

  async function conferir(brutoId, codigo, { alerta, leituras, situacao = 'ignorado', pedidoId = null }) {
    const bruto = await leituraDoBruto(banco.admin, brutoId);
    assert.deepEqual([bruto.situacao, bruto.codigo], [situacao, codigo]);
    assert.deepEqual(filas.estado.alertas, alerta ? [alertaEsperado(codigo, brutoId, pedidoId)] : []);
    assert.deepEqual(lidas(), leituras);
    await verificarSemEfeito(pedido);
  }

  for (const evento of ['PAYMENT_RECEIVED', 'PAYMENT_OVERDUE', 'PAYMENT_REFUNDED']) {
    test(`CIT-488: ${evento} com referência alheia fica cobranca_alheia, sem alerta nem leitura`, async () => {
      const brutoId = await semearBruto(banco.admin, { evento, assinaturaId: ALHEIA, referenciaExterna: 'outra-empresa-1' });
      await processar(brutoId);
      await conferir(brutoId, 'cobranca_alheia', { alerta: false, leituras: [] });
    });

    test(`CIT-488: ${evento} sem referência e sem assinatura fica cobranca_alheia, sem alerta nem leitura`, async () => {
      const brutoId = await semearBruto(banco.admin, { evento, assinaturaId: null });
      await processar(brutoId);
      await conferir(brutoId, 'cobranca_alheia', { alerta: false, leituras: [] });
    });

    for (const [descricao, externalReference] of [['com referência alheia', 'outra-empresa-1'], ['sem referência', undefined]]) {
      test(`CIT-488: ${evento} sem referência, com a assinatura viva ${descricao} no Asaas, fica cobranca_alheia com uma leitura`, async () => {
        stub.semearAssinatura({ id: ALHEIA, externalReference });
        const brutoId = await semearBruto(banco.admin, { evento, assinaturaId: ALHEIA });
        await processar(brutoId);
        await conferir(brutoId, 'cobranca_alheia', { alerta: false, leituras: UMA_LEITURA });
      });
    }
  }

  test('CIT-488: referência pedido: fora do formato alerta, sem leitura', async () => {
    const brutoId = await semearBruto(banco.admin, { assinaturaId: ALHEIA, referenciaExterna: 'pedido:x' });
    await processar(brutoId);
    await conferir(brutoId, 'assinatura_desconhecida', { alerta: true, leituras: [] });
  });

  test('CIT-488: assinatura lida com referência de pedido em criando lança e deixa o bruto pendente', async () => {
    const criando = await semearPedido(banco.admin, { estado: 'criando', assinaturas: {} });
    stub.semearAssinatura({ id: ALHEIA, externalReference: `pedido:${criando.pedidoId}:contas` });
    const brutoId = await semearBruto(banco.admin, { assinaturaId: ALHEIA });
    const erro = await processar(brutoId).then(() => null, (e) => e);
    assert.ok(erro instanceof Error && !(erro instanceof UnrecoverableError));
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'pendente');
    assert.deepEqual(filas.estado.alertas, []);
    assert.deepEqual(lidas(), UMA_LEITURA);
    await verificarSemEfeito(criando, 'criando');
  });

  test('CIT-488: assinatura lida com referência de pedido inexistente alerta assinatura_desconhecida', async () => {
    stub.semearAssinatura({ id: ALHEIA, externalReference: `pedido:${randomUUID()}:contas` });
    const brutoId = await semearBruto(banco.admin, { assinaturaId: ALHEIA });
    await processar(brutoId);
    await conferir(brutoId, 'assinatura_desconhecida', { alerta: true, leituras: UMA_LEITURA });
  });

  test('CIT-488: assinatura lida com referência de pedido já criado, sem par no banco, alerta assinatura_divergente', async () => {
    stub.semearAssinatura({ id: ALHEIA, externalReference: `pedido:${pedido.pedidoId}:contas` });
    const brutoId = await semearBruto(banco.admin, { assinaturaId: ALHEIA });
    await processar(brutoId);
    await conferir(brutoId, 'assinatura_divergente', {
      situacao: 'divergente', alerta: true, leituras: UMA_LEITURA, pedidoId: pedido.pedidoId
    });
  });

  test('CIT-488: assinatura gravada durante a leitura no Asaas lança, sem alerta, e a nova execução aplica o efeito', async () => {
    const novo = await semearPedido(banco.admin, { estado: 'criando', assinaturas: {} });
    const referencia = `pedido:${novo.pedidoId}:contas`;
    semearPagamentoNoStub(stub, { subscription: ALHEIA, externalReference: referencia });
    const brutoId = await semearBruto(banco.admin, { assinaturaId: ALHEIA });
    const asaas = criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA', timeoutMs: 1000 });
    handler = criarHandlerWebhook({
      pool: banco.app,
      filas,
      log,
      asaas: {
        ...asaas,
        // a criação do pedido conclui enquanto o worker espera a resposta
        async lerAssinatura() {
          await banco.admin.query(
            `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, asaas_assinatura_id)
             VALUES ($1, $2, 'contas', 'mensal', 4990, $3)`, [novo.pedidoId, novo.clienteId, ALHEIA]
          );
          await banco.admin.query("UPDATE pedido SET estado = 'aguardando_pagamento', criando_desde = NULL WHERE id = $1", [novo.pedidoId]);
          return { referencia, removida: false };
        }
      }
    });

    const erro = await processar(brutoId).then(() => null, (e) => e);
    assert.ok(erro instanceof Error);
    assert.ok(!(erro instanceof UnrecoverableError));
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'pendente');
    assert.deepEqual(filas.estado.alertas, []);

    await processar(brutoId);
    assert.equal((await estadoDoPedido(banco.admin, novo.pedidoId)).estado, 'pago');
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'processado');
    assert.deepEqual(filas.estado.alertas, []);
  });

  test('CIT-488: assinatura 404 no Asaas alerta assinatura_desconhecida', async () => {
    const brutoId = await semearBruto(banco.admin, { assinaturaId: ALHEIA });
    await processar(brutoId);
    await conferir(brutoId, 'assinatura_desconhecida', { alerta: true, leituras: UMA_LEITURA });
  });

  for (const [descricao, externalReference, codigo, alerta] of [
    ['sem referência alerta assinatura_desconhecida', undefined, 'assinatura_desconhecida', true],
    ['com referência alheia fica cobranca_alheia', 'outra-empresa-1', 'cobranca_alheia', false]
  ]) {
    test(`CIT-488: assinatura removida no Asaas ${descricao}`, async () => {
      stub.semearAssinatura({ id: ALHEIA, externalReference, deleted: true });
      const brutoId = await semearBruto(banco.admin, { assinaturaId: ALHEIA });
      await processar(brutoId);
      await conferir(brutoId, codigo, { alerta, leituras: UMA_LEITURA });
    });
  }

  test('CIT-488: Asaas com 500 na leitura da assinatura lança, e o bruto segue pendente', async () => {
    stub.definir('GET /subscriptions/{id}', { status: 500 });
    const brutoId = await semearBruto(banco.admin, { assinaturaId: ALHEIA });
    const erro = await processar(brutoId).then(() => null, (e) => e);
    assert.ok(erro instanceof Error && !(erro instanceof UnrecoverableError));
    assert.equal((await leituraDoBruto(banco.admin, brutoId)).situacao, 'pendente');
    assert.deepEqual(filas.estado.alertas, []);
    assert.deepEqual(lidas(), UMA_LEITURA);
  });

  test('CIT-488: sem o Asaas configurado, só o ramo que precisa da leitura lança', async () => {
    const semAsaas = criarHandlerWebhook({ pool: banco.app, asaas: null, filas, log });
    const pendente = await semearBruto(banco.admin, { assinaturaId: ALHEIA });
    await assert.rejects(semAsaas({ log }, { brutoId: pendente }), /asaas não configurado/);
    assert.equal((await leituraDoBruto(banco.admin, pendente)).situacao, 'pendente');
    const alheio = await semearBruto(banco.admin, { assinaturaId: ALHEIA, referenciaExterna: 'outra-empresa-1' });
    await semAsaas({ log }, { brutoId: alheio });
    assert.equal((await leituraDoBruto(banco.admin, alheio)).codigo, 'cobranca_alheia');
  });
});
