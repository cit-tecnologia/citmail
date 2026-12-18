// CIT-68 CA1 a CA11 e CA13 (o CA12 é manual, em homologação): provisionamento do domínio existente e da caixa do
// titular depois do pagamento. Stub HTTP da Skymail com estado (contagem de POSTs por recurso), banco temporário
// migrado (papel da aplicação), trava real no Redis de teste e relógio falso injetado no adaptador e no job. Os
// casos de esgotamento e de alerta usam filas e workers reais do BullMQ (Redis de teste); os demais chamam o handler
// do job direto, com filas falsas que capturam jobs e alertas. Só dados fictícios.
//
// SUPOSIÇÕES DE API (plano CIT-68; ajustar aqui quando o código de produção fechar):
// 1. `src/provisionamento/job.js` exporta `JOB_PROVISIONAMENTO = 'provisionar_pedido'` e
//    `criarHandlerProvisionamento({ pool, adaptador, trava, filas, log, relogio, config })`, que devolve
//    `async ({ log, tentativa: { feita, maxima }, jobId }, { pedidoId })` (mesmo contrato do handler do e-mail).
//    `config` é o resultado de `carregarConfigWorker` com a flag ligada; `relogio` devolve ms (o mesmo do adaptador);
//    `trava` é `criarTrava(...)`; `filas.alertas.add(nome, dados, { jobId })` recebe `{ tipo: 'provisionamento',
//    pedidoId, codigo }`. Erro irrecuperável = `UnrecoverableError` do BullMQ; erro repetível = qualquer outro.
// 2. `src/provisionamento/consumidor.js` exporta `criarConsumidoresProvisionamento({ filas })` → registro
//    `{ <nome>: { eventos, tratar } }` (um ou dois consumidores; o teste escolhe pelo nome do evento). Enfileira
//    `filas.jobs.add('provisionar_pedido', { pedidoId }, { jobId: 'provisionar-<pedidoId>' })`.
// 3. `consumidoresDoAmbiente({ painelHabilitado, filas, servicoEmailHabilitado })`: só com a flag ligada o registro
//    ganha consumidores cujo nome começa com `provisionamento` (um para `pedido_pago`, outro/o mesmo para
//    `conta_titular_criada`).
// 4. Stub: `stub.semearLicenca({ clientId, productId, amount, count })`, rótulo `GET /client/{id}/product/{p}`
//    (`definir` aceita esse rótulo); o stub soma 1 ao `count` a cada `POST /mailbox` com aquele `accounttype`.
// 5. Config (nomes do plano): `CITMAIL_SERVICO_EMAIL_CLIENT_ID`, `CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB|25GB|50GB`,
//    `FILA_BACKOFF_MS >= 30000` com a flag ligada; a mensagem de erro cita o nome da variável, nunca o valor.
// 6. Migração: `pedido.provisionamento_incerto_em` (timestamptz, gravado com o relógio injetado),
//    `pedido.provisionamento_incerto_recurso` ('dominio'|'caixa'), `provisionamento_recurso (pedido_id, tipo,
//    post_enviado_em)`, `pedido.falha_motivo` com os oito códigos do plano. `evento.conta_ativada` com
//    `agregado_tipo='pedido'`; auditoria `caixa_criada` com autor `sistema`, alvo `pedido`, `detalhes { plano }`.
// 7. `conta_titular_criada` traz `pedidoId` no payload (`webhook-processamento.js:277-280`).
// 8. `trava.js`: escopos `provisionamento` (id = pedido) e `provisionamento_licenca` (id = accounttype).
// 9. `ambienteSkymail` e `criarAdaptadorDeTeste` já levam as variáveis novas (`CLIENT_ID_REVENDA`, `ACCOUNTTYPES`); aqui o
//    adaptador é montado à mão só para injetar `timeoutMs` por teste.
// API conferida no código (CIT-68, P1 a P4): `criarHandlerProvisionamento({ pool, adaptador, trava, filas, log, config,
//    relogio })`; `criarConsumidoresProvisionamento({ filas })` → `provisionamento_conta` e `provisionamento_titular`;
//    alerta `filas.alertas.add('provisionamento', { tipo, pedidoId, codigo }, { jobId })`; job com `removeOnComplete`.
import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { UnrecoverableError } from 'bullmq';
import { Pool } from 'pg';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { reterPedido, travarPedido } from '../src/asaas/webhook-repositorio.js';
import { carregarConfigWorker } from '../src/config.js';
import { consumidoresDoAmbiente, processarEvento } from '../src/eventos/consumidores.js';
import { marcarRegistrado } from '../src/dominios/servico.js';
import { registrarEvento } from '../src/eventos/servico.js';
import { criarLogger } from '../src/log.js';
import { criarTrava } from '../src/painel/trava.js';
import { liberarPedido } from '../src/pedidos/retencao.js';
import { criarConsumidoresProvisionamento } from '../src/provisionamento/consumidor.js';
import { criarHandlerProvisionamento, JOB_PROVISIONAMENTO } from '../src/provisionamento/job.js';
import { ativarPedido, lerPedidoParaProvisionar, motivoInelegivel } from '../src/provisionamento/repositorio.js';
import { criarAdaptadorSkymail } from '../src/skymail/index.js';
import { criarCapturaDeLog, criarFilasTeste, criarSessoesTeste } from './auxiliares.js';
import { AMBIENTE_BASE_WORKER, ambienteSkymail, criarRelogioFalso } from './skymail-fixtures.js';
import { criarStubSkymail, MARCADOR_CORPO } from './stub-skymail.js';
import { criarBancoWebhook, semearBruto, semearPedido } from './webhook-fixtures.js';

const DOMINIO = 'exemplo-cliente.com.br';
const CAIXA = `contato@${DOMINIO}`;
const CLIENT_ID = '9001';
const OUTRO_CLIENT_ID = '9002';
const PRODUTO_50GB = '103';
const CHAVE_PRIVADA = Buffer.from('CHAVE-MARCADOR-32-bytes-de-teste!').toString('base64');
const NS = ['ns1.emailemnuvem.com.br', 'ns2.emailemnuvem.com.br', 'ns3.emailemnuvem.com.br'];
const ITENS = {
  itens: [
    { tipo: 'conta', chave: '5gb', quantidade: 2 },
    { tipo: 'conta', chave: '50gb', quantidade: 1 },
  ],
  avulsos: [],
};
const AMBIENTE_PROVISIONAMENTO = {
  CITMAIL_SERVICO_EMAIL_CLIENT_ID: CLIENT_ID,
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB: '101',
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_25GB: '102',
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_50GB: PRODUTO_50GB,
  FILA_BACKOFF_MS: '30000',
};
const ROTULO_LICENCA = 'GET /client/{id}/product/{p}';
const ROTULOS_COM_HTTP = [
  'GET /domain/{d}', 'POST /domain', 'GET /mailbox/{m}', 'GET /mailbox/deleted/{m}', 'POST /mailbox', ROTULO_LICENCA,
];
const TABELAS_DA_SENHA = ['evento', 'auditoria', 'skymail_chamada', 'pedido', 'evento_processado', 'provisionamento_recurso'];

let banco;
let stub;
let ctx;
let relogioFalso;
let captura;
let log;
let filas;
let auditoriaAntes;
let sequencia = 0;
const poolsExtras = [];

before(async () => {
  banco = await criarBancoWebhook();
  stub = await criarStubSkymail({ chavePrivada: CHAVE_PRIVADA });
  ctx = criarSessoesTeste();
  await ctx.pronta();
});

after(async () => {
  for (const pool of poolsExtras) await pool.end();
  await ctx?.fechar();
  await stub?.fechar();
  await banco?.fechar();
});

beforeEach(async () => {
  await ctx.limparTravas();
  stub.limpar();
  await banco.limpar();
  stub.semearLicenca({ productId: PRODUTO_50GB, amount: 3, count: 2 });
  relogioFalso = criarRelogioFalso();
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'debug', stream: captura.stream });
  filas = criarFilasFalsas();
  auditoriaAntes = (await banco.admin.query('SELECT COALESCE(max(id), 0) AS id FROM auditoria')).rows[0].id;
});

afterEach(async () => {
  while (poolsExtras.length > 0) await poolsExtras.pop().end();
});

// ---------------------------------------------------------------------------
// Auxiliares
// ---------------------------------------------------------------------------

/** Filas falsas: `jobs.add` e `alertas.add` deduplicam por `jobId`, como o BullMQ. */
function criarFilasFalsas() {
  const estado = { jobs: [], alertas: [], executados: new Set() };
  const aceitar = (lista) => async (name, data, opts) => {
    if (opts?.jobId !== undefined && lista.some((item) => item.opts?.jobId === opts.jobId)) return;
    lista.push({ name, data, opts });
  };
  return { estado, jobs: { add: aceitar(estado.jobs), getJob: async () => undefined }, alertas: { add: aceitar(estado.alertas) } };
}

function configDeTeste(extras = {}) {
  return carregarConfigWorker(ambienteSkymail(stub.baseUrl, { ...AMBIENTE_PROVISIONAMENTO, ...extras }));
}

function criarAdaptador(pool = banco.app, relogio = relogioFalso, timeoutMs = 1000) {
  const config = { ...configDeTeste(), skymailTimeoutMs: timeoutMs, skymailIntervaloMs: 0 };
  return criarAdaptadorSkymail(config, { pool, relogio: relogio.relogio, dormir: relogio.dormir });
}

function montarHandler({
  pool = banco.app, relogio = relogioFalso, filasUsadas = filas, logUsado = log, timeoutMs = 1000, travaUsada = ctx.trava,
} = {}) {
  return criarHandlerProvisionamento({
    pool,
    adaptador: criarAdaptador(pool, relogio, timeoutMs),
    trava: travaUsada,
    filas: filasUsadas,
    log: logUsado,
    relogio: relogio.relogio,
    config: configDeTeste(),
  });
}

/** Roda o job uma vez. `tentativa` padrão: não é a última. */
function executar(pedidoId, { handler = montarHandler(), tentativa = { feita: 0, maxima: 3 } } = {}) {
  return handler({ log, tentativa, jobId: `provisionar-${pedidoId}` }, { pedidoId });
}

async function rejeicaoDe(promessa) {
  try {
    await promessa;
  } catch (erro) {
    return erro;
  }
  throw new Error('o job deveria rejeitar');
}

async function esperarIrrecuperavel(pedidoId, opcoes) {
  const erro = await rejeicaoDe(executar(pedidoId, opcoes));
  assert.ok(erro instanceof UnrecoverableError, `esperava UnrecoverableError, veio ${erro?.name}`);
  return erro;
}

async function esperarRepetivel(pedidoId, opcoes) {
  const erro = await rejeicaoDe(executar(pedidoId, opcoes));
  assert.ok(!(erro instanceof UnrecoverableError), 'esperava erro repetível, veio UnrecoverableError');
  return erro;
}

/** Pedido pago com o domínio `existente` principal, os itens do plano e a conta do titular. */
async function semearElegivel({
  estado = 'pago', dominio = DOMINIO, tipoDominio = 'existente', papel = 'principal', faturaRetida = false,
  titular = true, itens = ITENS, dominios = [{ nome: dominio, tipo: tipoDominio, papel }],
} = {}) {
  sequencia += 1;
  const pedido = await semearPedido(banco.admin, {
    estado, faturaRetida, dominios, assinaturas: { contas: `sub_ficticio_prov_${sequencia}` },
  });
  await banco.admin.query('UPDATE pedido SET itens = $2::jsonb WHERE id = $1', [pedido.pedidoId, JSON.stringify(itens)]);
  let contaId = null;
  if (titular) {
    contaId = (await banco.admin.query(
      'INSERT INTO conta_titular (cliente_id, email) VALUES ($1, $2) RETURNING id',
      [pedido.clienteId, `titular-prov-${sequencia}@exemplo-cliente.com.br`],
    )).rows[0].id;
  }
  return { ...pedido, contaId };
}

async function adicionarTitular(pedido) {
  sequencia += 1;
  return (await banco.admin.query(
    'INSERT INTO conta_titular (cliente_id, email) VALUES ($1, $2) RETURNING id',
    [pedido.clienteId, `titular-prov-${sequencia}@exemplo-cliente.com.br`],
  )).rows[0].id;
}

async function pedidoDoBanco(pedidoId) {
  return (await banco.admin.query(
    `SELECT estado, falha_motivo, provisionamento_incerto_em, provisionamento_incerto_recurso FROM pedido WHERE id = $1`,
    [pedidoId],
  )).rows[0];
}

async function emitirEvento(nome, agregado, payload, chave) {
  const cliente = await banco.admin.connect();
  try {
    const { id } = await registrarEvento(cliente, {
      nome, agregado, chaveIdempotencia: chave, payload, requestId: 'req-ficticio-cit68',
    });
    return id;
  } finally {
    cliente.release();
  }
}

/** Publica `pedido_pago` e roda os consumidores de provisionamento que o assinam (filas falsas). */
async function publicarPedidoPago(pedido, { temDominioNovo = false, filasUsadas = filas } = {}) {
  const eventoId = await emitirEvento(
    'pedido_pago',
    { tipo: 'pedido', id: pedido.pedidoId },
    { pedidoId: pedido.pedidoId, clienteId: pedido.clienteId, assinaturaId: pedido.assinaturaContasId, ciclo: 'mensal', temDominioNovo },
    `pedido_pago-${pedido.pedidoId}`,
  );
  await rodarConsumidores('pedido_pago', eventoId, filasUsadas);
}

async function publicarContaTitularCriada(pedido, contaId, filasUsadas = filas) {
  sequencia += 1;
  const eventoId = await emitirEvento(
    'conta_titular_criada',
    { tipo: 'conta_titular', id: contaId },
    { contaId, clienteId: pedido.clienteId, pedidoId: pedido.pedidoId },
    `conta_titular_criada-${contaId}-${sequencia}`,
  );
  await rodarConsumidores('conta_titular_criada', eventoId, filasUsadas);
}

async function rodarConsumidores(nomeEvento, eventoId, filasUsadas) {
  const registro = criarConsumidoresProvisionamento({ filas: filasUsadas });
  for (const [consumidor, definicao] of Object.entries(registro)) {
    if (!definicao.eventos.includes(nomeEvento)) continue;
    await processarEvento({ pool: banco.app, consumidor, tratar: definicao.tratar, log }, { eventoId });
  }
}

/** Roda uma vez cada job `provisionar_pedido` enfileirado nas filas falsas e ainda não executado. */
async function drenarJobs({ tentativa } = {}) {
  for (const job of filas.estado.jobs) {
    if (filas.estado.executados.has(job.opts.jobId)) continue;
    filas.estado.executados.add(job.opts.jobId);
    await executar(job.data.pedidoId, { tentativa });
  }
}

const chamadasDe = (metodo, rotulo) => stub.chamadas.filter((c) => c.rotulo === `${metodo} ${rotulo}`);
const posts = (rotulo) => chamadasDe('POST', rotulo).length;
const licencasConsultadas = () => stub.chamadas.filter((c) => c.rotulo === ROTULO_LICENCA).length;
const comprasDeProduto = () => stub.chamadas.filter((c) => c.metodo !== 'GET' && /^\/client\/[^/]+\/product/.test(c.caminho)).length;
const rotulosDeNegocio = (de = 0) => stub.rotulos().slice(de).filter((r) => r !== 'POST /auth/login');
const alertasDe = (tipo = 'provisionamento', pedidoId) => filas.estado.alertas
  .filter((a) => a.data?.tipo === tipo && (pedidoId === undefined || a.data.pedidoId === pedidoId));

function comAtraso(ms) {
  for (const rotulo of ROTULOS_COM_HTTP) stub.definir(rotulo, { atrasoMs: ms });
}

/** Pool (papel da aplicação) que falha a escrita de `evento` e, depois dela, o `COMMIT` da mesma transação. */
function poolComFalhaNoEvento({ falharNoInsert = true } = {}) {
  return {
    query: (...args) => banco.app.query(...args),
    on: (...args) => banco.app.on(...args),
    async connect() {
      const cliente = await banco.app.connect();
      const original = cliente.query.bind(cliente);
      let escreveuEvento = false;
      const liberar = cliente.release.bind(cliente);
      cliente.release = (...args) => {
        cliente.query = original;
        cliente.release = liberar;
        return liberar(...args);
      };
      cliente.query = (consulta, ...resto) => {
        const texto = typeof consulta === 'string' ? consulta : consulta?.text ?? '';
        if (/INSERT INTO evento\b/i.test(texto)) {
          if (falharNoInsert) return Promise.reject(new Error('falha injetada no INSERT do evento (teste)'));
          escreveuEvento = true;
        }
        if (escreveuEvento && /^\s*COMMIT\s*$/i.test(texto)) {
          return Promise.reject(new Error('falha injetada no COMMIT final (teste)'));
        }
        return original(consulta, ...resto);
      };
      return cliente;
    },
  };
}

function novoPool({ max = 5, applicationName } = {}) {
  const pool = new Pool({
    connectionString: banco.url,
    max,
    options: `-c role=${banco.nomeBanco}_aplicacao`,
    ...(applicationName === undefined ? {} : { application_name: applicationName }),
  });
  poolsExtras.push(pool);
  return pool;
}

async function esperarAte(condicao, descricao, ms = 15000) {
  const limite = Date.now() + ms;
  while (Date.now() < limite) {
    if (await condicao()) return;
    await new Promise((resolver) => setTimeout(resolver, 50));
  }
  throw new Error(`tempo esgotado: ${descricao}`);
}

/**
 * Filas e workers reais (Redis de teste) com o handler de provisionamento. `alertas` junta o que o worker de alertas
 * entregaria ao Telegram.
 */
function montarFilasReais(t, { tentativas = 1, backoffMs = 50, pool = banco.app } = {}) {
  const aux = criarFilasTeste({ tentativas, backoffMs });
  const alertas = [];
  const handler = criarHandlerProvisionamento({
    pool,
    adaptador: criarAdaptador(pool),
    trava: ctx.trava,
    filas: aux.filas,
    log: aux.log,
    relogio: relogioFalso.relogio,
    config: configDeTeste(),
  });
  aux.criarWorkers({
    handlers: { [JOB_PROVISIONAMENTO]: handler },
    enviarAlerta: async (dados) => { alertas.push(dados); },
  });
  t.after(() => aux.fechar());
  const enfileirar = (pedidoId) => aux.filas.jobs.add(
    JOB_PROVISIONAMENTO, { pedidoId }, { jobId: `provisionar-${pedidoId}` },
  );
  return {
    aux,
    alertas,
    enfileirar,
    deProvisionamento: () => alertas.filter((a) => a.tipo === 'provisionamento'),
    esgotados: () => alertas.filter((a) => a.job === JOB_PROVISIONAMENTO),
  };
}

// ---------------------------------------------------------------------------
// CA1: pedido elegível
// ---------------------------------------------------------------------------

test('CIT-68 CA1: pedido elegível cria o domínio e a caixa do titular na ordem e leva o pedido a ativo com o evento e a auditoria na mesma transação', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  let reservasAntesDoHttp;
  stub.aoReceber(() => {
    reservasAntesDoHttp ??= banco.admin.query('SELECT count(*)::int AS n FROM provisionamento_recurso WHERE pedido_id = $1', [pedido.pedidoId]);
  });

  await executar(pedido.pedidoId);

  assert.equal((await reservasAntesDoHttp).rows[0].n, 2, 'domínio e caixa reservados antes da 1ª requisição');
  const dominio = chamadasDe('POST', '/domain');
  assert.equal(dominio.length, 1);
  assert.equal(dominio[0].corpo.domain, DOMINIO);
  assert.equal(dominio[0].corpo.clientId, CLIENT_ID);
  const caixa = chamadasDe('POST', '/mailbox');
  assert.equal(caixa.length, 1);
  assert.equal(caixa[0].corpo.mail, CAIXA);
  assert.equal(caixa[0].corpo.accounttype, PRODUTO_50GB);
  assert.equal(licencasConsultadas(), 1);
  assert.equal(comprasDeProduto(), 0);
  const ordem = rotulosDeNegocio();
  assert.ok(ordem.indexOf('GET /domain/{d}') < ordem.indexOf('POST /domain'), 'GET do domínio antes do POST');
  assert.ok(ordem.indexOf('POST /domain') < ordem.indexOf('POST /mailbox'), 'domínio antes da caixa');
  assert.ok(ordem.indexOf(ROTULO_LICENCA) < ordem.indexOf('POST /mailbox'), 'licença consultada antes do POST da caixa');
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
  const eventos = (await banco.admin.query("SELECT agregado_id FROM evento WHERE nome = 'conta_ativada'")).rows;
  assert.deepEqual(eventos.map((e) => e.agregado_id), [pedido.pedidoId]);
  const auditorias = (await banco.admin.query(
    "SELECT autor_tipo, alvo_tipo, alvo_id, resultado, detalhes FROM auditoria WHERE acao = 'caixa_criada' AND id > $1",
    [auditoriaAntes],
  )).rows;
  assert.equal(auditorias.length, 1);
  assert.equal(auditorias[0].autor_tipo, 'sistema');
  assert.equal(auditorias[0].alvo_tipo, 'pedido');
  assert.equal(auditorias[0].alvo_id, pedido.pedidoId);
  assert.deepEqual(auditorias[0].detalhes, { plano: '50gb' });
});

test('CIT-68 CA1: pedido elegível grava as duas reservas com post_enviado_em preenchido', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();

  await executar(pedido.pedidoId);

  const reservas = (await banco.admin.query(
    'SELECT tipo, post_enviado_em FROM provisionamento_recurso WHERE pedido_id = $1 ORDER BY tipo', [pedido.pedidoId],
  )).rows;
  assert.deepEqual(reservas.map((r) => r.tipo), ['caixa', 'dominio']);
  assert.ok(reservas.every((r) => r.post_enviado_em !== null));
});

test('CIT-68 CA1: falha no INSERT do evento deixa o pedido em pago e sem evento nem auditoria', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  const handler = montarHandler({ pool: poolComFalhaNoEvento() });

  await rejeicaoDe(executar(pedido.pedidoId, { handler }));

  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
  assert.equal((await banco.admin.query("SELECT count(*)::int AS n FROM evento WHERE nome = 'conta_ativada'")).rows[0].n, 0);
  const auditorias = (await banco.admin.query("SELECT count(*)::int AS n FROM auditoria WHERE acao = 'caixa_criada' AND id > $1", [auditoriaAntes])).rows[0].n;
  assert.equal(auditorias, 0);
});

test('CIT-68 CA1: pedido cancelado durante o HTTP não vira ativo e não emite conta_ativada nem auditoria', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.definir('POST /mailbox', { atrasoMs: 100 });
  let cancelamento;
  stub.aoReceber((chamada) => {
    if (chamada.rotulo === 'POST /mailbox') {
      cancelamento = banco.admin.query("UPDATE pedido SET estado = 'cancelado' WHERE id = $1", [pedido.pedidoId]);
    }
  });

  await executar(pedido.pedidoId);
  await cancelamento;

  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'cancelado');
  assert.equal((await eventoContaAtivada(pedido.pedidoId)).length, 0);
  const auditorias = (await banco.admin.query("SELECT count(*)::int AS n FROM auditoria WHERE acao = 'caixa_criada' AND id > $1", [auditoriaAntes])).rows[0].n;
  assert.equal(auditorias, 0);
});

// ---------------------------------------------------------------------------
// CA2: pedidos que não chamam a Skymail
// ---------------------------------------------------------------------------

for (const [rotulo, opcoes, estadoEsperado, temDominioNovo] of [
  ['temDominioNovo=true no payload', {}, 'pago', true],
  ['pedido já ativo', { estado: 'ativo' }, 'ativo', false],
  ['pedido cancelado', { estado: 'cancelado' }, 'cancelado', false],
  ['domínio principal novo sem registro', { tipoDominio: 'novo' }, 'pago', false],
]) {
  test(`CIT-68 CA2: ${rotulo} não chama a Skymail e não muda o pedido`, { tag: '@CIT-68' }, async () => {
    const pedido = await semearElegivel(opcoes);

    await publicarPedidoPago(pedido, { temDominioNovo });
    await drenarJobs();

    assert.equal(stub.chamadas.length, 0, 'nenhuma requisição, nem login');
    assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, estadoEsperado);
    assert.equal(filas.estado.alertas.length, 0);
  });
}

for (const [rotulo, opcoes] of [
  ['fatura retida', { faturaRetida: true }],
  ['titular ausente', { titular: false }],
]) {
  test(`CIT-68 CA2: ${rotulo} não chama a Skymail, fica em pago e não gera alerta novo`, { tag: '@CIT-68' }, async () => {
    const pedido = await semearElegivel(opcoes);

    await publicarPedidoPago(pedido);
    await drenarJobs();

    assert.equal(stub.chamadas.length, 0, 'nenhuma requisição, nem login');
    assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
    assert.equal(filas.estado.alertas.length, 0);
  });
}

// ---------------------------------------------------------------------------
// CA3: payload de conta_ativada
// ---------------------------------------------------------------------------

async function eventoContaAtivada(pedidoId) {
  return (await banco.admin.query(
    "SELECT payload, chave_idempotencia, agregado_tipo FROM evento WHERE nome = 'conta_ativada' AND agregado_id = $1", [pedidoId],
  )).rows;
}

test('CIT-68 CA3: conta_ativada leva o plano, as licenças a nomear e os NS e a chave de idempotência do pedido', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();

  await executar(pedido.pedidoId);

  const [evento, ...resto] = await eventoContaAtivada(pedido.pedidoId);
  assert.equal(resto.length, 0);
  assert.equal(evento.chave_idempotencia, `conta_ativada-${pedido.pedidoId}`);
  assert.equal(evento.agregado_tipo, 'pedido');
  assert.deepEqual(evento.payload, {
    pedidoId: pedido.pedidoId,
    clienteId: pedido.clienteId,
    dominio: DOMINIO,
    caixaTitular: CAIXA,
    plano: '50gb',
    licencasANomear: { '5gb': 2, '25gb': 0, '50gb': 0 },
    dns: { ns: NS, dkim: 'pendente' },
  });
});

test('CIT-68 CA3: conta_ativada não leva senha, password nem contato_email', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();

  await executar(pedido.pedidoId);

  const texto = JSON.stringify((await eventoContaAtivada(pedido.pedidoId))[0].payload);
  for (const proibido of ['senha', 'password', 'contato_email', 'titular-prov']) {
    assert.ok(!texto.includes(proibido), `payload contém ${proibido}`);
  }
});

// ---------------------------------------------------------------------------
// CA4: reexecução após falha em cada passo
// ---------------------------------------------------------------------------

test('CIT-68 CA4: falha no GET da licença na 1ª execução não repete o POST do domínio na 2ª e o pedido termina ativo', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.definir(ROTULO_LICENCA, { status: 500 });

  await esperarRepetivel(pedido.pedidoId);
  assert.equal(posts('/domain'), 1);
  assert.equal(posts('/mailbox'), 0);
  stub.definir(ROTULO_LICENCA, undefined);
  await executar(pedido.pedidoId);

  assert.equal(posts('/domain'), 1, 'um POST /domain no total');
  assert.equal(posts('/mailbox'), 1);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
});

test('CIT-68 CA4: falha no COMMIT final depois do POST da caixa não repete o POST na 2ª execução e o pedido termina ativo', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  const handlerComFalha = montarHandler({ pool: poolComFalhaNoEvento({ falharNoInsert: false }) });

  await rejeicaoDe(executar(pedido.pedidoId, { handler: handlerComFalha }));
  assert.equal(posts('/mailbox'), 1);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
  await executar(pedido.pedidoId);

  assert.equal(posts('/domain'), 1, 'um POST /domain no total');
  assert.equal(posts('/mailbox'), 1, 'um POST /mailbox no total: a caixa existente é aceita por este pedido ter post_enviado_em');
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
  assert.equal((await eventoContaAtivada(pedido.pedidoId)).length, 1);
});

// ---------------------------------------------------------------------------
// CA5: atraso de 30 s depois de efeito incerto
// ---------------------------------------------------------------------------

test('CIT-68 CA5: timeout no POST da caixa grava incerto_em com o relógio injetado e a caixa como recurso', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.definir('POST /mailbox', { criaESemResposta: true });

  await esperarRepetivel(pedido.pedidoId);

  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.provisionamento_incerto_em.getTime(), relogioFalso.relogio());
  assert.equal(linha.provisionamento_incerto_recurso, 'caixa');
});

test('CIT-68 CA5: reexecução 29 s depois de um efeito incerto lança erro repetível sem nenhuma requisição', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.definir('POST /mailbox', { criaESemResposta: true });
  await esperarRepetivel(pedido.pedidoId);
  const antes = stub.chamadas.length;

  await relogioFalso.dormir(29_000);
  await esperarRepetivel(pedido.pedidoId);

  assert.equal(stub.chamadas.length, antes, 'nenhuma requisição, nem login');
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
});

test('CIT-68 CA5: reexecução 30 s depois consulta a caixa antes de qualquer POST e a caixa aceita e criada tarde não é criada de novo', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.definir('POST /mailbox', { criaESemResposta: true });
  await esperarRepetivel(pedido.pedidoId);
  const antes = stub.chamadas.length;

  await relogioFalso.dormir(30_000);
  await executar(pedido.pedidoId);

  const ordem = rotulosDeNegocio(antes);
  const primeiroGetCaixa = ordem.indexOf('GET /mailbox/{m}');
  assert.notEqual(primeiroGetCaixa, -1, 'GET da caixa na reexecução');
  const primeiroPostCaixa = ordem.indexOf('POST /mailbox');
  assert.ok(primeiroPostCaixa === -1 || primeiroGetCaixa < primeiroPostCaixa, 'GET antes de qualquer POST');
  assert.equal(posts('/mailbox'), 1, 'um POST /mailbox no total');
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
});

for (const [rotulo, rota, comportamento, recurso] of [
  ['409 seguido de 404 no POST do domínio', 'POST /domain', { status: 409 }, 'dominio'],
  ['resposta_invalida no POST da caixa', 'POST /mailbox', { texto: true }, 'caixa'],
  ['5xx no POST do domínio', 'POST /domain', { status: 503 }, 'dominio'],
]) {
  test(`CIT-68 CA5: ${rotulo} grava incerto_em e o recurso incerto`, { tag: '@CIT-68' }, async () => {
    const pedido = await semearElegivel();
    stub.definir(rota, comportamento);

    await esperarRepetivel(pedido.pedidoId);

    const linha = await pedidoDoBanco(pedido.pedidoId);
    assert.equal(linha.provisionamento_incerto_em.getTime(), relogioFalso.relogio());
    assert.equal(linha.provisionamento_incerto_recurso, recurso);
  });
}

test('CIT-68 CA5: flag ligada com FILA_BACKOFF_MS menor que 30000 falha na carga da config citando o nome da variável', { tag: '@CIT-68' }, () => {
  assert.throws(
    () => configDeTeste({ FILA_BACKOFF_MS: '29999' }),
    (erro) => erro.message.includes('FILA_BACKOFF_MS') && !erro.message.includes('29999'),
  );
});

// ---------------------------------------------------------------------------
// CA6: nenhuma transação aberta durante o HTTP
// ---------------------------------------------------------------------------

test('CIT-68 CA6: com o stub atrasando 200 ms, nenhuma conexão do job fica idle in transaction durante o HTTP (menos de 120 ms)', { tag: '@CIT-68', timeout: 60_000 }, async () => {
  const pedido = await semearElegivel();
  const pool = novoPool({ applicationName: 'cit68-ca6' });
  comAtraso(200);
  let terminou = false;
  const execucao = executar(pedido.pedidoId, { handler: montarHandler({ pool, timeoutMs: 2000 }) }).finally(() => { terminou = true; });
  let amostras = 0;
  let maximoIdleEmTransacao = 0;

  while (!terminou) {
    const { rows: [linha] } = await banco.admin.query(
      `SELECT COALESCE(max(extract(epoch FROM clock_timestamp() - state_change) * 1000), 0)::int AS n
         FROM pg_stat_activity
        WHERE state LIKE 'idle in transaction%' AND application_name = 'cit68-ca6'`,
    );
    amostras += 1;
    maximoIdleEmTransacao = Math.max(maximoIdleEmTransacao, linha.n);
    await new Promise((resolver) => setTimeout(resolver, 20));
  }
  await execucao;

  assert.ok(amostras >= 5, `poucas amostras durante o HTTP: ${amostras}`);
  // Entre dois comandos de uma transação curta a conexão aparece idle por instantes; presa durante o HTTP (200 ms) passaria de 150 ms.
  assert.ok(maximoIdleEmTransacao < 120, `conexão idle in transaction por ${maximoIdleEmTransacao} ms`);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
});

test('CIT-68 CA6: com o pool em max=1 o job conclui (nenhuma conexão fica presa durante o HTTP)', { tag: '@CIT-68', timeout: 60_000 }, async () => {
  const pedido = await semearElegivel();
  const pool = novoPool({ max: 1, applicationName: 'cit68-ca6' });
  comAtraso(200);

  await executar(pedido.pedidoId, { handler: montarHandler({ pool, timeoutMs: 2000 }) });

  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
});

// ---------------------------------------------------------------------------
// CA7: tabela de erros, com filas e workers reais
// ---------------------------------------------------------------------------

async function semearConflitoDeDominioDeOutroCliente(pedido) {
  // 1ª execução: o POST do domínio fica sem resposta (efeito incerto, post_enviado_em gravado);
  // depois o domínio aparece na Skymail com outro clientId e a 2ª execução (30 s depois) bate no conflito.
  stub.definir('POST /domain', { semResposta: true });
  await esperarRepetivel(pedido.pedidoId);
  stub.definir('POST /domain', undefined);
  stub.semearDominio({ dominio: DOMINIO, clientId: OUTRO_CLIENT_ID });
  await relogioFalso.dormir(30_000);
}

const CASOS_IRRECUPERAVEIS = [
  ['conflito de domínio de outro clientId', 'conflito_dominio', async (pedido) => { await semearConflitoDeDominioDeOutroCliente(pedido); }],
  ['caixa na lixeira', 'conflito_caixa', () => stub.semearCaixa({ endereco: CAIXA, excluida: true })],
  ['resposta_invalida no GET da licença', 'resposta_invalida', () => stub.definir(ROTULO_LICENCA, { status: 200, corpo: { data: { amount: 'x', count: null } } })],
  ['nao_autorizado na credencial da revenda', 'config_invalida', () => stub.definir('POST /auth/login', { status: 401 })],
  ['produto inexistente no GET da licença', 'config_invalida', () => stub.definir(ROTULO_LICENCA, { status: 404 })],
  ['pedido sem conta contratada nos itens', 'dados_invalidos', (pedido) => banco.admin.query("UPDATE pedido SET itens = '{}'::jsonb WHERE id = $1", [pedido.pedidoId])],
  ['POST da caixa recusado com 4xx e consulta 404', 'recusado', () => stub.definir('POST /mailbox', { status: 400 })],
];

for (const [rotulo, codigo, preparar] of CASOS_IRRECUPERAVEIS) {
  test(`CIT-68 CA7: ${rotulo} para o pedido em falha_no_provisionamento (${codigo}) com 1 alerta provisionamento e 1 job_esgotado`, { tag: '@CIT-68', timeout: 60_000 }, async (t) => {
    const pedido = await semearElegivel();
    await preparar(pedido);
    const reais = montarFilasReais(t);
    // o handler falso da fila tem o mesmo relógio: a 2ª execução do conflito de domínio já passou dos 30 s
    await reais.enfileirar(pedido.pedidoId);

    await esperarAte(() => reais.esgotados().length >= 1 && reais.deProvisionamento().length >= 1, 'alertas do job parado');
    await new Promise((resolver) => setTimeout(resolver, 200));

    const linha = await pedidoDoBanco(pedido.pedidoId);
    assert.equal(linha.estado, 'falha_no_provisionamento');
    assert.equal(linha.falha_motivo, codigo);
    assert.equal(reais.deProvisionamento().length, 1);
    assert.equal(reais.deProvisionamento()[0].pedidoId, pedido.pedidoId);
    assert.equal(reais.deProvisionamento()[0].codigo, codigo);
    assert.equal(reais.esgotados().length, 1);
    for (const alerta of reais.alertas) {
      const texto = montarTextoAlerta(alerta);
      for (const proibido of ['exemplo-cliente', 'contato@', MARCADOR_CORPO]) {
        assert.ok(!texto.includes(proibido), `alerta contém ${proibido}`);
      }
    }
  });
}

test('CIT-68 CA7: erro repetível em todas as tentativas (attempts=2) para em esgotado na última, com 1 alerta provisionamento e 1 job_esgotado', { tag: '@CIT-68', timeout: 60_000 }, async (t) => {
  const pedido = await semearElegivel();
  stub.definir('GET /domain/{d}', { status: 500 });
  const reais = montarFilasReais(t, { tentativas: 2, backoffMs: 50 });
  await reais.enfileirar(pedido.pedidoId);

  await esperarAte(() => reais.esgotados().length >= 1 && reais.deProvisionamento().length >= 1, 'esgotamento do job');
  await new Promise((resolver) => setTimeout(resolver, 200));

  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'esgotado');
  assert.equal(reais.deProvisionamento().length, 1);
  assert.equal(reais.deProvisionamento()[0].codigo, 'esgotado');
  assert.equal(reais.esgotados().length, 1);
  assert.ok(chamadasDe('GET', '/domain/{d}').length >= 2, 'as duas tentativas chamaram a Skymail');
});

test('CIT-68 CA7: erro repetível antes da última tentativa não para o pedido nem alerta', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.definir('GET /domain/{d}', { status: 500 });

  await esperarRepetivel(pedido.pedidoId, { tentativa: { feita: 0, maxima: 2 } });

  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
  assert.equal(alertasDe().length, 0);
});

test('CIT-68 CA7: erro repetível na última tentativa grava esgotado e enfileira o alerta antes de relançar', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.definir('GET /domain/{d}', { status: 500 });

  const erro = await esperarRepetivel(pedido.pedidoId, { tentativa: { feita: 1, maxima: 2 } });

  assert.ok(erro);
  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'esgotado');
  const alertas = alertasDe('provisionamento', pedido.pedidoId);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].data.codigo, 'esgotado');
});

// ---------------------------------------------------------------------------
// CA8: dono do recurso
// ---------------------------------------------------------------------------

test('CIT-68 CA8: pedido B com o domínio já reservado pelo pedido A ativo não faz nenhuma requisição e vai a conflito_dominio com 1 alerta', { tag: '@CIT-68' }, async () => {
  const pedidoA = await semearElegivel();
  await executar(pedidoA.pedidoId);
  assert.equal((await pedidoDoBanco(pedidoA.pedidoId)).estado, 'ativo');
  const pedidoB = await semearElegivel();
  const antes = { chamadas: stub.chamadas.length, dominio: posts('/domain'), caixa: posts('/mailbox') };

  await esperarIrrecuperavel(pedidoB.pedidoId);

  assert.equal(stub.chamadas.length, antes.chamadas, '0 requisições novas, nem login');
  assert.equal(posts('/domain'), 1, 'só o POST do pedido A');
  assert.equal(posts('/mailbox'), 1, 'só o POST do pedido A');
  assert.deepEqual(antes, { chamadas: antes.chamadas, dominio: 1, caixa: 1 });
  const linha = await pedidoDoBanco(pedidoB.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'conflito_dominio');
  assert.equal(alertasDe('provisionamento', pedidoB.pedidoId).length, 1);
  assert.equal(alertasDe('provisionamento', pedidoB.pedidoId)[0].data.codigo, 'conflito_dominio');
  assert.equal((await pedidoDoBanco(pedidoA.pedidoId)).estado, 'ativo');
});

test('CIT-68 CA8: domínio já existente na Skymail sem reserva nem post_enviado_em não recebe POST e vai a conflito_dominio com 1 alerta', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.semearDominio({ dominio: DOMINIO, clientId: CLIENT_ID });

  await esperarIrrecuperavel(pedido.pedidoId);

  assert.equal(posts('/domain'), 0);
  assert.equal(posts('/mailbox'), 0);
  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'conflito_dominio');
  const alertas = alertasDe('provisionamento', pedido.pedidoId);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].data.codigo, 'conflito_dominio');
});

test('CIT-68 CA8: caixa contato@ já existente na Skymail sem post_enviado_em não recebe POST e vai a conflito_caixa com 1 alerta', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.semearCaixa({ endereco: CAIXA, accounttype: PRODUTO_50GB });

  await esperarIrrecuperavel(pedido.pedidoId);

  assert.equal(posts('/mailbox'), 0);
  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'conflito_caixa');
  const alertas = alertasDe('provisionamento', pedido.pedidoId);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].data.codigo, 'conflito_caixa');
});

test('CIT-68 CA8: dois jobs do mesmo pedido em Promise.all fazem 1 POST de domínio e 1 de caixa e o segundo lança erro repetível sem efeito', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.definir('GET /domain/{d}', { atrasoMs: 100 });

  const resultados = await Promise.allSettled([executar(pedido.pedidoId), executar(pedido.pedidoId)]);

  assert.equal(posts('/domain'), 1);
  assert.equal(posts('/mailbox'), 1);
  assert.equal(resultados.filter((r) => r.status === 'fulfilled').length, 1);
  const rejeitados = resultados.filter((r) => r.status === 'rejected');
  assert.equal(rejeitados.length, 1);
  assert.ok(!(rejeitados[0].reason instanceof UnrecoverableError), 'trava ocupada é erro repetível');
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
});

test('CIT-68 CA8: trava do pedido ocupada lança erro repetível com 0 requisições e o pedido continua em pago', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  const token = await ctx.trava.adquirir(pedido.pedidoId, 60_000, 'provisionamento');
  assert.equal(typeof token, 'string');

  await esperarRepetivel(pedido.pedidoId);

  assert.equal(stub.chamadas.length, 0);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
});

test('CIT-68 CA8: trava do pedido ocupada na última tentativa para em esgotado com 1 alerta e 0 requisições', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  assert.equal(typeof await ctx.trava.adquirir(pedido.pedidoId, 60_000, 'provisionamento'), 'string');

  await esperarRepetivel(pedido.pedidoId, { tentativa: { feita: 1, maxima: 2 } });

  assert.equal(stub.chamadas.length, 0);
  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'esgotado');
  const alertas = alertasDe('provisionamento', pedido.pedidoId);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].data.codigo, 'esgotado');
});

test('CIT-68 CA8: trava do pedido ocupada na última tentativa com o pedido já ativo não muda o pedido nem alerta', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  await executar(pedido.pedidoId);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
  assert.equal(typeof await ctx.trava.adquirir(pedido.pedidoId, 60_000, 'provisionamento'), 'string');

  await esperarRepetivel(pedido.pedidoId, { tentativa: { feita: 1, maxima: 2 } });

  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
  assert.equal(alertasDe('provisionamento', pedido.pedidoId).length, 0);
});

test('CIT-68 CA8: erro do Redis ao adquirir a trava do pedido na última tentativa para em esgotado com 1 alerta', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  const travaFora = {
    adquirir: async () => { throw Object.assign(new Error('redis fora do ar (teste)'), { name: 'ReplyError' }); },
    liberar: async () => { throw new Error('liberar não deveria ser chamado sem token'); },
  };

  await esperarRepetivel(pedido.pedidoId, { handler: montarHandler({ travaUsada: travaFora }), tentativa: { feita: 1, maxima: 2 } });

  assert.equal(stub.chamadas.length, 0);
  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'esgotado');
  const alertas = alertasDe('provisionamento', pedido.pedidoId);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].data.codigo, 'esgotado');
  assert.ok(!captura.texto().includes('falha ao liberar a trava do provisionamento'));
});

test('CIT-68 CA8: erro do Redis ao adquirir a trava antes da última tentativa é repetível e não para o pedido', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  const travaFora = { adquirir: async () => { throw new Error('redis fora do ar (teste)'); }, liberar: async () => true };

  await esperarRepetivel(pedido.pedidoId, { handler: montarHandler({ travaUsada: travaFora }) });

  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
  assert.equal(alertasDe('provisionamento', pedido.pedidoId).length, 0);
});

// ---------------------------------------------------------------------------
// CA9: a senha não vaza
// ---------------------------------------------------------------------------

async function senhaEnviada() {
  const [chamada] = chamadasDe('POST', '/mailbox');
  assert.ok(chamada, 'POST /mailbox não chegou ao stub');
  return chamada.corpo.password;
}

test('CIT-68 CA9: a senha inicial da caixa tem ao menos 43 caracteres base64url (256 bits) e muda a cada pedido', { tag: '@CIT-68' }, async () => {
  stub.semearLicenca({ productId: PRODUTO_50GB, amount: 4, count: 2 });
  const pedidoA = await semearElegivel();
  await executar(pedidoA.pedidoId);
  const senhaA = await senhaEnviada();
  const pedidoB = await semearElegivel({ dominio: 'outro-cliente.com.br' });
  await executar(pedidoB.pedidoId);
  const senhaB = chamadasDe('POST', '/mailbox')[1].corpo.password;

  assert.match(senhaA, /^[A-Za-z0-9_-]{43,}$/);
  assert.notEqual(senhaA, senhaB);
});

test('CIT-68 CA9: a senha enviada ao stub não aparece em nenhuma tabela do fluxo nem no log', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();

  await executar(pedido.pedidoId);

  const senha = await senhaEnviada();
  for (const tabela of TABELAS_DA_SENHA) {
    const { rows: [linha] } = await banco.admin.query(`SELECT count(*)::int AS n FROM ${tabela} x WHERE position($1 in x::text) > 0`, [senha]);
    assert.equal(linha.n, 0, `senha encontrada em ${tabela}`);
  }
  assert.ok(!captura.texto().includes(senha), 'senha encontrada no log');
});

test('CIT-68 CA9: a senha não aparece em job.data, failedReason nem stacktrace de um job que falhou depois do POST da caixa', { tag: '@CIT-68', timeout: 60_000 }, async (t) => {
  const pedido = await semearElegivel();
  const reais = montarFilasReais(t, { pool: poolComFalhaNoEvento() });
  const job = await reais.enfileirar(pedido.pedidoId);

  await esperarAte(async () => await job.getState() === 'failed', 'job falhar depois do POST');

  const senha = await senhaEnviada();
  const falhado = await reais.aux.filas.jobs.getJob(job.id);
  const bruto = JSON.stringify({
    data: falhado.data, failedReason: falhado.failedReason, stacktrace: falhado.stacktrace, opts: falhado.opts,
  });
  assert.ok(!bruto.includes(senha), 'senha no job da fila');
  assert.ok(!reais.aux.captura.texto().includes(senha), 'senha no log do worker');
  for (const alerta of reais.alertas) assert.ok(!JSON.stringify(alerta).includes(senha), 'senha no alerta');
});

// ---------------------------------------------------------------------------
// CA10: licença
// ---------------------------------------------------------------------------

test('CIT-68 CA10: sem licença livre (amount 2, count 2) não há POST de caixa nem compra, o pedido vai a sem_licenca e o alerta sai', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.semearLicenca({ productId: PRODUTO_50GB, amount: 2, count: 2 });

  await esperarIrrecuperavel(pedido.pedidoId);

  assert.equal(posts('/mailbox'), 0);
  assert.equal(comprasDeProduto(), 0);
  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'sem_licenca');
  const alertas = alertasDe('provisionamento', pedido.pedidoId);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].data.codigo, 'sem_licenca');
});

test('CIT-68 CA10: dois pedidos em paralelo com 1 licença livre fazem 1 POST de caixa e o outro termina em sem_licenca', { tag: '@CIT-68' }, async () => {
  const pedidoA = await semearElegivel();
  const pedidoB = await semearElegivel({ dominio: 'outro-cliente.com.br' });
  stub.definir(ROTULO_LICENCA, { atrasoMs: 100 });

  const resultados = await Promise.allSettled([executar(pedidoA.pedidoId), executar(pedidoB.pedidoId)]);

  assert.equal(posts('/mailbox'), 1, 'a licença livre é consumida uma vez só');
  assert.equal(resultados.filter((r) => r.status === 'fulfilled').length, 1);
  const perdedor = resultados[0].status === 'fulfilled' ? pedidoB : pedidoA;
  const vencedor = perdedor === pedidoA ? pedidoB : pedidoA;
  // Trava de licença ocupada pode devolver erro repetível na 1ª vez; a nova execução já vê count == amount.
  const resultadoDoPerdedor = resultados[perdedor === pedidoA ? 0 : 1];
  if (!(resultadoDoPerdedor.reason instanceof UnrecoverableError)) await esperarIrrecuperavel(perdedor.pedidoId);
  assert.equal(posts('/mailbox'), 1);
  assert.equal((await pedidoDoBanco(vencedor.pedidoId)).estado, 'ativo');
  const linha = await pedidoDoBanco(perdedor.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'sem_licenca');
});

test('CIT-68 CA10: trava de licença ocupada lança erro repetível sem consultar a licença nem enviar o POST da caixa', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  const token = await ctx.trava.adquirir(PRODUTO_50GB, 60_000, 'provisionamento_licenca');
  assert.equal(typeof token, 'string');

  await esperarRepetivel(pedido.pedidoId);

  assert.equal(licencasConsultadas(), 0);
  assert.equal(posts('/mailbox'), 0);
  assert.equal(comprasDeProduto(), 0);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
});

test('CIT-68 CA10: trava de licença ocupada na última tentativa para em esgotado com 1 alerta, sem consultar a licença', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  assert.equal(typeof await ctx.trava.adquirir(PRODUTO_50GB, 60_000, 'provisionamento_licenca'), 'string');

  const erro = await esperarRepetivel(pedido.pedidoId, { tentativa: { feita: 2, maxima: 3 } });

  assert.equal(erro.code, 'trava_licenca_ocupada');
  assert.equal(licencasConsultadas(), 0);
  assert.equal(posts('/mailbox'), 0);
  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'esgotado');
  const alertas = alertasDe('provisionamento', pedido.pedidoId);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].data.codigo, 'esgotado');
});

test('CIT-68 CA10: POST da caixa com 4xx e consulta 404 vira recusado', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.definir('POST /mailbox', { status: 400 });

  await esperarIrrecuperavel(pedido.pedidoId);

  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.estado, 'falha_no_provisionamento');
  assert.equal(linha.falha_motivo, 'recusado');
});

test('CIT-68 CA10: caixa deste pedido já criada com a licença esgotada termina ativo sem nova consulta de licença', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.definir('POST /mailbox', { criaESemResposta: true });
  await esperarRepetivel(pedido.pedidoId);
  const consultasAntes = licencasConsultadas();
  stub.definir('POST /mailbox', undefined);
  await relogioFalso.dormir(30_000);

  await executar(pedido.pedidoId);

  assert.equal(licencasConsultadas(), consultasAntes, 'sem nova consulta: a licença já foi consumida por este pedido');
  assert.equal(posts('/mailbox'), 1);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
});

test('CIT-68 CA10: retry que para de novo com o mesmo código (sem_licenca) gera um segundo alerta', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.semearLicenca({ productId: PRODUTO_50GB, amount: 2, count: 2 });
  await esperarIrrecuperavel(pedido.pedidoId);
  await relogioFalso.dormir(1000);

  await esperarIrrecuperavel(pedido.pedidoId);

  const alertas = alertasDe('provisionamento', pedido.pedidoId);
  assert.equal(alertas.length, 2);
  assert.deepEqual(alertas.map((a) => a.data.codigo), ['sem_licenca', 'sem_licenca']);
  assert.notEqual(alertas[0].opts.jobId, alertas[1].opts.jobId);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).falha_motivo, 'sem_licenca');
});

test('CIT-68 CA10: retry depois de sem_licenca, com a licença liberada, leva o pedido a ativo e limpa o motivo da falha', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  stub.semearLicenca({ productId: PRODUTO_50GB, amount: 2, count: 2 });
  await esperarIrrecuperavel(pedido.pedidoId);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).falha_motivo, 'sem_licenca');
  stub.semearLicenca({ productId: PRODUTO_50GB, amount: 3, count: 2 });

  await executar(pedido.pedidoId);

  const linha = await pedidoDoBanco(pedido.pedidoId);
  assert.equal(linha.estado, 'ativo');
  assert.equal(linha.falha_motivo, null);
  assert.equal(posts('/domain'), 1, 'o domínio criado na 1ª execução não é recriado');
  assert.equal(posts('/mailbox'), 1);
  assert.equal((await eventoContaAtivada(pedido.pedidoId)).length, 1);
});

// ---------------------------------------------------------------------------
// CA11: flag desligada e config
// ---------------------------------------------------------------------------

test('CIT-68 CA11: com a flag desligada o registro de consumidores não tem os de provisionamento', { tag: '@CIT-68' }, () => {
  for (const painelHabilitado of [false, true]) {
    const registro = consumidoresDoAmbiente({ painelHabilitado, filas, servicoEmailHabilitado: false });
    assert.deepEqual(Object.keys(registro).filter((nome) => nome.startsWith('provisionamento')), []);
  }
});

test('CIT-68 CA11: com a flag ligada o registro tem consumidores para pedido_pago e para conta_titular_criada', { tag: '@CIT-68' }, () => {
  const registro = consumidoresDoAmbiente({ painelHabilitado: false, filas, servicoEmailHabilitado: true });

  const eventos = Object.entries(registro).filter(([nome]) => nome.startsWith('provisionamento')).flatMap(([, c]) => c.eventos);
  assert.ok(eventos.includes('pedido_pago'));
  assert.ok(eventos.includes('conta_titular_criada'));
});

test('CIT-68 CA11: com a flag desligada, pedido_pago não gera job de provisionamento nem marca em evento_processado', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  const registro = consumidoresDoAmbiente({ painelHabilitado: false, filas, servicoEmailHabilitado: false });
  const eventoId = await emitirEvento(
    'pedido_pago', { tipo: 'pedido', id: pedido.pedidoId },
    { pedidoId: pedido.pedidoId, clienteId: pedido.clienteId, assinaturaId: pedido.assinaturaContasId, ciclo: 'mensal', temDominioNovo: false },
    `pedido_pago-${pedido.pedidoId}`,
  );
  for (const [consumidor, definicao] of Object.entries(registro)) {
    if (definicao.eventos.includes('pedido_pago') && consumidor.startsWith('provisionamento')) {
      await processarEvento({ pool: banco.app, consumidor, tratar: definicao.tratar, log }, { eventoId });
    }
  }

  assert.equal(filas.estado.jobs.length, 0);
  const marcas = (await banco.admin.query("SELECT count(*)::int AS n FROM evento_processado WHERE consumidor LIKE 'provisionamento%'")).rows[0].n;
  assert.equal(marcas, 0);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-68 CA11: flag desligada não lê as variáveis novas (valor inválido não derruba a config)', { tag: '@CIT-68' }, () => {
  assert.doesNotThrow(() => carregarConfigWorker({
    ...AMBIENTE_BASE_WORKER,
    CITMAIL_SERVICO_EMAIL_HABILITADO: 'false',
    CITMAIL_SERVICO_EMAIL_CLIENT_ID: 'abc def',
    CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB: 'abc def',
  }));
});

for (const nome of [
  'CITMAIL_SERVICO_EMAIL_CLIENT_ID',
  'CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB',
  'CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_25GB',
  'CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_50GB',
]) {
  test(`CIT-68 CA11: flag ligada sem ${nome} falha na carga da config citando o nome`, { tag: '@CIT-68' }, () => {
    const ambiente = ambienteSkymail(stub.baseUrl, AMBIENTE_PROVISIONAMENTO);
    delete ambiente[nome];

    assert.throws(() => carregarConfigWorker(ambiente), (erro) => erro.message.includes(nome));
  });
}

test('CIT-68 CA11: valor inválido em ACCOUNTTYPE_25GB falha na carga da config citando o nome e sem o valor', { tag: '@CIT-68' }, () => {
  assert.throws(
    () => configDeTeste({ CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_25GB: 'abc def' }),
    (erro) => erro.message.includes('CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_25GB') && !erro.message.includes('abc def'),
  );
});

// ---------------------------------------------------------------------------
// CA13: retomada pelo conta_titular_criada
// ---------------------------------------------------------------------------

test('CIT-68 CA13: pedido pago com titular ausente fica em pago sem requisições e conta_titular_criada leva o pedido a ativo com 1 POST de cada', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel({ titular: false });
  await publicarPedidoPago(pedido);
  await drenarJobs();
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
  const contaId = await adicionarTitular(pedido);

  await publicarContaTitularCriada(pedido, contaId);
  await drenarJobs();

  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
  assert.equal(posts('/domain'), 1);
  assert.equal(posts('/mailbox'), 1);
});

test('CIT-68 CA13: conta_titular_criada de pedido já ativo não faz nenhuma requisição', { tag: '@CIT-68' }, async () => {
  const pedido = await semearElegivel();
  await executar(pedido.pedidoId);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
  stub.chamadas.length = 0;

  await publicarContaTitularCriada(pedido, pedido.contaId);
  await drenarJobs();

  assert.equal(stub.chamadas.length, 0);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
});

test('CIT-68 pedido_pago e conta_titular_criada do mesmo pedido enfileiram um único job e produzem 1 POST de domínio e 1 de caixa', { tag: '@CIT-68', timeout: 60_000 }, async (t) => {
  const pedido = await semearElegivel();
  const aux = criarFilasTeste();
  t.after(() => aux.fechar());

  await publicarPedidoPago(pedido, { filasUsadas: aux.filas });
  await publicarContaTitularCriada(pedido, pedido.contaId, aux.filas);
  const enfileirados = await aux.filas.jobs.getJobs(['waiting', 'delayed', 'prioritized', 'paused']);
  assert.equal(enfileirados.length, 1);
  assert.equal(enfileirados[0].name, JOB_PROVISIONAMENTO);
  assert.equal(enfileirados[0].id, `provisionar-${pedido.pedidoId}`);
  await executar(enfileirados[0].data.pedidoId);

  assert.equal(posts('/domain'), 1);
  assert.equal(posts('/mailbox'), 1);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
});

// ---------------------------------------------------------------------------
// CIT-472: domínio novo registrado pela equipe
// ---------------------------------------------------------------------------

const TAG_472 = { tag: '@CIT-472' };
const NOVO = { nome: 'novo-ficticio.com.br', tipo: 'novo', papel: 'principal' };
const NOVO_EXTRA = { nome: 'novo-extra-ficticio.com.br', tipo: 'novo', papel: 'extra' };
const EXISTENTE = { nome: DOMINIO, tipo: 'existente', papel: 'principal' };

/** Pedido com as tarefas `registro` abertas, uma por domínio novo, na ordem de `dominios`. */
async function semearComNovos(dominios, opcoes = {}) {
  const pedido = await semearElegivel({ estado: 'aguardando_registro_de_dominio', dominios, ...opcoes });
  const tarefas = [];
  for (const { nome } of dominios.filter((d) => d.tipo === 'novo')) {
    tarefas.push((await banco.admin.query(
      `INSERT INTO tarefa_dominio (pedido_dominio_id, tipo)
       SELECT id, 'registro' FROM pedido_dominio WHERE pedido_id = $1 AND nome = $2 RETURNING id`, [pedido.pedidoId, nome],
    )).rows[0].id);
  }
  return { ...pedido, tarefas };
}

const darBaixa = (tarefaId) => marcarRegistrado({
  pool: banco.app, tarefaId, expiraEm: '2028-01-10', operador: 'equipe_teste', usuarioSistema: 'operador_teste',
});

/** Roda os consumidores do `dominio_registrado` gravado pelo emissor real. Devolve quantos eventos havia. */
async function consumirDominioRegistrado(pedidoId, filasUsadas = filas) {
  const { rows } = await banco.admin.query("SELECT id FROM evento WHERE nome = 'dominio_registrado' AND agregado_id = $1", [pedidoId]);
  for (const { id } of rows) await rodarConsumidores('dominio_registrado', id, filasUsadas);
  return rows.length;
}

const motivosDoLog = () => captura.linhas().map((linha) => linha.motivo).filter(Boolean);

for (const [rotulo, dominios, principal] of [
  ['um domínio novo', [NOVO], NOVO.nome],
  ['dois domínios novos', [NOVO, NOVO_EXTRA], NOVO.nome],
  ['principal existente e extra novo', [EXISTENTE, NOVO_EXTRA], EXISTENTE.nome],
]) {
  test(`CIT-472: ${rotulo}: só provisiona com todos registrados, e só o domínio principal`, TAG_472, async () => {
    const pedido = await semearComNovos(dominios);

    for (const [indice, tarefaId] of pedido.tarefas.entries()) {
      assert.equal(await consumirDominioRegistrado(pedido.pedidoId), 0, 'sem evento com domínio pendente');
      // Outro gatilho com domínio pendente: nada é enfileirado.
      await publicarContaTitularCriada(pedido, pedido.contaId);
      await drenarJobs();
      assert.equal(stub.chamadas.length, 0);
      assert.equal(motivosDoLog().at(-1), 'dominio_novo_sem_registro');
      assert.equal((await darBaixa(tarefaId)).pendentes, pedido.tarefas.length - indice - 1);
    }
    assert.equal(await consumirDominioRegistrado(pedido.pedidoId), 1);
    await drenarJobs();

    assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
    assert.deepEqual(chamadasDe('POST', '/domain').map((c) => c.corpo.domain), [principal]);
    assert.deepEqual(chamadasDe('POST', '/mailbox').map((c) => c.corpo.mail), [`contato@${principal}`]);
    assert.equal((await eventoContaAtivada(pedido.pedidoId))[0].payload.dominio, principal);
  });
}

test('CIT-472: pedido em pago com um dos domínios novos ainda sem registro não é provisionado nem pelo job', TAG_472, async () => {
  const pedido = await semearComNovos([NOVO, NOVO_EXTRA], { estado: 'pago' });
  await banco.admin.query("UPDATE pedido_dominio SET registrado_em = now() WHERE pedido_id = $1 AND papel = 'principal'", [pedido.pedidoId]);

  await executar(pedido.pedidoId);

  assert.equal(stub.chamadas.length, 0);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
  assert.deepEqual(motivosDoLog(), ['dominio_novo_sem_registro']);
});

test('CIT-472: motivoInelegivel aceita domínio novo só com o registro e distingue a falta de domínio principal', TAG_472, async () => {
  const pedido = await semearElegivel({ dominios: [NOVO] });
  const motivo = async () => motivoInelegivel(await lerPedidoParaProvisionar(banco.app, pedido.pedidoId), ['pago']);

  assert.equal(await motivo(), 'dominio_novo_sem_registro');
  await banco.admin.query('UPDATE pedido_dominio SET registrado_em = now() WHERE pedido_id = $1', [pedido.pedidoId]);
  assert.equal(await motivo(), null);
  await banco.admin.query('DELETE FROM pedido_dominio WHERE pedido_id = $1', [pedido.pedidoId]);
  assert.equal(await motivo(), 'sem_dominio_principal');
});

test('CIT-472: pedido_pago, dominio_registrado e conta_titular_criada juntos ou repetidos enfileiram um só job e criam a conta uma vez', { ...TAG_472, timeout: 60_000 }, async (t) => {
  const pedido = await semearComNovos([NOVO]);
  await darBaixa(pedido.tarefas[0]);
  const aux = criarFilasTeste();
  t.after(() => aux.fechar());

  await publicarPedidoPago(pedido, { temDominioNovo: true, filasUsadas: aux.filas });
  await consumirDominioRegistrado(pedido.pedidoId, aux.filas);
  await consumirDominioRegistrado(pedido.pedidoId, aux.filas);
  await publicarContaTitularCriada(pedido, pedido.contaId, aux.filas);
  const enfileirados = await aux.filas.jobs.getJobs(['waiting', 'delayed', 'prioritized', 'paused']);
  assert.deepEqual(enfileirados.map((job) => job.id), [`provisionar-${pedido.pedidoId}`]);
  await executar(pedido.pedidoId);
  await executar(pedido.pedidoId);

  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
  assert.equal(posts('/domain'), 1);
  assert.equal(posts('/mailbox'), 1);
  assert.equal((await eventoContaAtivada(pedido.pedidoId)).length, 1);
});

test('CIT-472: dominio_registrado com pedidoId diferente do agregado é recusado sem enfileirar', TAG_472, async () => {
  const pedido = await semearElegivel();
  const eventoId = await emitirEvento(
    'dominio_registrado', { tipo: 'pedido', id: pedido.pedidoId }, { pedidoId: pedido.clienteId }, `dominio_registrado-${pedido.pedidoId}`,
  );

  await assert.rejects(rodarConsumidores('dominio_registrado', eventoId, filas), UnrecoverableError);
  assert.equal(filas.estado.jobs.length, 0);
});

/** Assinatura `contas` em `cancelamento_solicitado` com `encerra_em` a `dias` de hoje em Brasília (null: sem data). */
async function pedirCancelamento(pedido, dias) {
  const solicitacao = (await banco.admin.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
     VALUES ($1, $2, 'CAN-20270101-0A1B2C3D', 'preco', (now() AT TIME ZONE 'America/Sao_Paulo')::date + $3::int) RETURNING id, encerra_em::text`,
    [pedido.contaId, pedido.clienteId, dias],
  )).rows[0];
  await banco.admin.query(
    `UPDATE assinatura SET estado = 'cancelamento_solicitado', solicitacao_cancelamento_id = $2, encerra_em = $3::date
      WHERE pedido_id = $1 AND tipo = 'contas'`, [pedido.pedidoId, solicitacao.id, solicitacao.encerra_em],
  );
}

for (const [rotulo, preparar, vigente] of [
  ['ativa', async () => {}, true],
  ['com cancelamento solicitado ainda sem data', (pedido) => pedirCancelamento(pedido, null), true],
  ['com encerramento futuro', (pedido) => pedirCancelamento(pedido, 1), true],
  ['com encerramento hoje', (pedido) => pedirCancelamento(pedido, 0), true],
  ['com encerramento passado', (pedido) => pedirCancelamento(pedido, -1), false],
  ['cancelada', (pedido) => banco.admin.query("UPDATE assinatura SET estado = 'cancelada' WHERE pedido_id = $1 AND tipo = 'contas'", [pedido.pedidoId]), false],
]) {
  test(`CIT-472: assinatura de contas ${rotulo}: domínio novo e existente ${vigente ? 'são provisionados' : 'não são provisionados'}`, TAG_472, async () => {
    for (const dominio of [NOVO, EXISTENTE]) {
      const pedido = await semearElegivel({ dominios: [dominio] });
      await banco.admin.query("UPDATE pedido_dominio SET registrado_em = now() WHERE pedido_id = $1 AND tipo = 'novo'", [pedido.pedidoId]);
      // A assinatura de domínios segue ativa: não vale pela de contas.
      await banco.admin.query(
        `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, asaas_assinatura_id)
         VALUES ($1, $2, 'dominios', 'anual', 4000, $3)`, [pedido.pedidoId, pedido.clienteId, `sub_ficticio_dom_${sequencia}`],
      );
      await preparar(pedido);
      const antes = stub.chamadas.length;
      stub.semearLicenca({ productId: PRODUTO_50GB, amount: 3, count: 0 });

      await publicarContaTitularCriada(pedido, pedido.contaId);
      assert.equal(filas.estado.jobs.some((job) => job.data.pedidoId === pedido.pedidoId), vigente, 'consumidor');
      await executar(pedido.pedidoId);

      assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, vigente ? 'ativo' : 'pago', dominio.tipo);
      if (!vigente) {
        assert.equal(stub.chamadas.length, antes);
        assert.deepEqual(motivosDoLog().slice(-2), ['assinatura_encerrada', 'assinatura_encerrada']);
      }
      await banco.admin.query('TRUNCATE solicitacao_cancelamento CASCADE');
    }
  });
}

test('CIT-472: job falho com o pedido ainda em pago é reenfileirado pelo gatilho seguinte, com as tentativas zeradas', { ...TAG_472, timeout: 60_000 }, async (t) => {
  const pedido = await semearComNovos([NOVO]);
  const aux = criarFilasTeste({ tentativas: 1, backoffMs: 50 });
  t.after(() => aux.fechar());
  // Worker sem o handler (flag desligada): o job vai a `failed` sem tocar no pedido.
  const semHandler = aux.criarWorkers({ handlers: {} });
  const jobId = `provisionar-${pedido.pedidoId}`;
  await aux.filas.jobs.add(JOB_PROVISIONAMENTO, { pedidoId: pedido.pedidoId }, { jobId, removeOnComplete: true });
  await esperarAte(async () => (await (await aux.filas.jobs.getJob(jobId)).getState()) === 'failed', 'job falho');
  await semHandler.close();
  await darBaixa(pedido.tarefas[0]);

  await consumirDominioRegistrado(pedido.pedidoId, aux.filas);

  const job = await aux.filas.jobs.getJob(jobId);
  assert.equal(await job.getState(), 'waiting');
  assert.equal(job.attemptsMade, 0);
  aux.criarWorkers({ handlers: { [JOB_PROVISIONAMENTO]: montarHandler({ filasUsadas: aux.filas }) } });
  await esperarAte(async () => (await pedidoDoBanco(pedido.pedidoId)).estado === 'ativo', 'pedido ativo depois do retry');
  assert.equal(posts('/domain'), 1);
  assert.equal(posts('/mailbox'), 1);
});

test('CIT-472: com a flag desligada nenhum consumidor assina dominio_registrado; com ela ligada, um', TAG_472, () => {
  const assinantes = (servicoEmailHabilitado) => Object.entries(consumidoresDoAmbiente({ painelHabilitado: true, filas, servicoEmailHabilitado }))
    .filter(([, c]) => c.eventos.includes('dominio_registrado')).map(([nome]) => nome);

  assert.deepEqual(assinantes(false), []);
  assert.deepEqual(assinantes(true), ['provisionamento_dominio']);
});

// ---------------------------------------------------------------------------
// CIT-481: pedido retido por estorno ou contestação
// ---------------------------------------------------------------------------

const TAG_481 = { tag: '@CIT-481' };
const reter = (pedidoId) => banco.admin.query(
  "UPDATE pedido SET retido_em = now(), retido_motivo = 'contestacao', retencao_id = gen_random_uuid() WHERE id = $1", [pedidoId],
);
const liberar = async (pedidoId) => {
  const { rows: [{ retencao_id: retencaoId }] } = await banco.admin.query('SELECT retencao_id FROM pedido WHERE id = $1', [pedidoId]);
  return liberarPedido({ pool: banco.app, pedidoId, retencaoId, operador: 'equipe_teste', usuarioSistema: 'teste' });
};
const eventoDe = async (nome, pedidoId) => (await banco.admin.query(
  'SELECT id FROM evento WHERE nome = $1 AND agregado_id = $2', [nome, pedidoId],
)).rows.map((linha) => linha.id);

for (const estado of ['pago', 'falha_no_provisionamento']) {
  test(`CIT-481: pedido retido em ${estado} não chama a Skymail, não vira falha nem alerta de novo`, TAG_481, async () => {
    const pedido = await semearElegivel({ estado });
    await reter(pedido.pedidoId);
    await executar(pedido.pedidoId, { tentativa: { feita: 2, maxima: 3 } });
    assert.equal(stub.chamadas.length, 0);
    assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, estado);
    assert.deepEqual(filas.estado.alertas, []);
  });
}

test('CIT-481: com o pedido retido, nenhum gatilho enfileira o provisionamento', TAG_481, async () => {
  const pedido = await semearElegivel();
  await reter(pedido.pedidoId);
  await publicarPedidoPago(pedido);
  await publicarContaTitularCriada(pedido, pedido.contaId);
  const registrado = await emitirEvento(
    'dominio_registrado', { tipo: 'pedido', id: pedido.pedidoId }, { pedidoId: pedido.pedidoId, clienteId: pedido.clienteId },
    `dominio_registrado-${pedido.pedidoId}`,
  );
  await rodarConsumidores('dominio_registrado', registrado, filas);
  assert.deepEqual(filas.estado.jobs, []);
});

// Duas transações ao mesmo tempo, cada uma na sua conexão: a 2ª só começa a esperar depois que a 1ª tem a trava do pedido.
async function disputar(primeira, segunda) {
  const [c1, c2] = [await banco.app.connect(), await banco.app.connect()];
  try {
    const pid = async (c) => (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const [pid1, pid2] = [await pid(c1), await pid(c2)];
    await c1.query('BEGIN');
    await c2.query('BEGIN');
    const resultado1 = await primeira(c1);
    const espera = segunda(c2);
    espera.catch(() => {});
    await esperarAte(async () => (await banco.admin.query(
      'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS presa', [pid1, pid2],
    )).rows[0].presa, 'a 2ª transação esperar a 1ª');
    await c1.query('COMMIT');
    const resultado2 = await espera;
    await c2.query('COMMIT');
    return [resultado1, resultado2];
  } finally {
    // Conexões descartadas: uma falha no meio não devolve transação aberta ao pool.
    c1.release(true);
    c2.release(true);
  }
}

// Como no webhook: trava, relê o estado e só retém sem conta ativa.
async function reterComoWebhook(cliente, pedidoId) {
  const pedido = await travarPedido(cliente, pedidoId);
  if (pedido.estado !== 'ativo') await reterPedido(cliente, pedidoId, 'estorno');
  return pedido.estado;
}

const estadoERetencao = async (pedidoId) => (await banco.admin.query(
  'SELECT estado, retido_motivo FROM pedido WHERE id = $1', [pedidoId],
)).rows[0];

test('CIT-481: ativação que espera a retenção em curso não ativa o pedido', TAG_481, async () => {
  const { pedidoId } = await semearElegivel();
  const resultado = await disputar((c) => reterComoWebhook(c, pedidoId), (c) => ativarPedido(c, pedidoId));
  assert.deepEqual(resultado, ['pago', false]);
  assert.deepEqual(await estadoERetencao(pedidoId), { estado: 'pago', retido_motivo: 'estorno' });
});

test('CIT-481: retenção que espera a ativação em curso encontra a conta ativa e não retém', TAG_481, async () => {
  const { pedidoId } = await semearElegivel();
  const resultado = await disputar((c) => ativarPedido(c, pedidoId), (c) => reterComoWebhook(c, pedidoId));
  assert.deepEqual(resultado, [true, 'ativo']);
  assert.deepEqual(await estadoERetencao(pedidoId), { estado: 'ativo', retido_motivo: null });
});

for (const [momento, rotulo, dominios, caixas] of [
  ['antes de criar o domínio', 'GET /domain/{d}', 0, 0],
  ['antes de criar a caixa', ROTULO_LICENCA, 1, 0],
  ['durante a criação da caixa', 'POST /mailbox', 1, 1],
]) {
  test(`CIT-481: retenção que chega ${momento} não deixa o pedido ativo; liberado, ele conclui sem duplicar`, TAG_481, async () => {
    const pedido = await semearElegivel();
    // O stub espera a retenção gravada antes de responder: a ordem é determinística.
    stub.definir(rotulo, async () => {
      await reter(pedido.pedidoId);
      return {};
    });
    await executar(pedido.pedidoId, { tentativa: { feita: 2, maxima: 3 } });
    assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
    assert.equal(posts('/domain'), dominios);
    assert.equal(posts('/mailbox'), caixas);
    assert.deepEqual(await eventoDe('conta_ativada', pedido.pedidoId), []);
    assert.deepEqual(filas.estado.alertas, []);

    stub.definir(rotulo, {});
    await liberar(pedido.pedidoId);
    const [eventoId] = await eventoDe('pedido_liberado', pedido.pedidoId);
    await rodarConsumidores('pedido_liberado', eventoId, filas);
    await drenarJobs();
    assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
    assert.equal(posts('/domain'), 1);
    assert.equal(posts('/mailbox'), 1);
    assert.equal((await eventoDe('conta_ativada', pedido.pedidoId)).length, 1);
  });
}

test('CIT-481: a liberação de pedido em falha_no_provisionamento também retoma a criação', TAG_481, async () => {
  const pedido = await semearElegivel({ estado: 'falha_no_provisionamento' });
  await reter(pedido.pedidoId);
  await liberar(pedido.pedidoId);
  const [eventoId] = await eventoDe('pedido_liberado', pedido.pedidoId);
  await rodarConsumidores('pedido_liberado', eventoId, filas);
  await drenarJobs();
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
});

// Bruto de estorno ou contestação gravado e ainda `pendente`: o worker de jobs processa um por vez, então o job do webhook
// espera o provisionamento em curso.
const asaasIdDe = async (pedidoId) => (await banco.admin.query(
  "SELECT asaas_assinatura_id FROM assinatura WHERE pedido_id = $1 AND tipo = 'contas'", [pedidoId],
)).rows[0].asaas_assinatura_id;
const brutoPendente = async (pedidoId, extras = {}) => semearBruto(banco.admin, {
  evento: 'PAYMENT_CHARGEBACK_REQUESTED', status: 'CHARGEBACK_REQUESTED', assinaturaId: await asaasIdDe(pedidoId), ...extras,
});
const resolverBruto = (brutoId) => banco.admin.query(
  "UPDATE asaas_webhook_evento SET situacao = 'ignorado', codigo = 'estorno_nao_confirmado', processado_em = now() WHERE id = $1",
  [brutoId],
);

for (const [rotulo, extras] of [
  ['contestação pela assinatura', () => ({})],
  ['estorno pela assinatura', () => ({ evento: 'PAYMENT_REFUNDED', status: 'REFUNDED' })],
  ['estorno só com a referência externa', (id) => ({ evento: 'PAYMENT_REFUNDED', assinaturaId: null, referenciaExterna: `pedido:${id}:dominios` })],
]) {
  test(`CIT-481: ${rotulo}, ainda pendente, adia a criação sem chamar a Skymail; resolvida, a conta sai`, TAG_481, async () => {
    const pedido = await semearElegivel();
    const brutoId = await brutoPendente(pedido.pedidoId, extras(pedido.pedidoId));
    await publicarPedidoPago(pedido);
    assert.equal(filas.estado.jobs.length, 1, 'o consumidor continua enfileirando');

    const erro = await esperarRepetivel(pedido.pedidoId);
    assert.deepEqual([erro.name, erro.code], ['ProvisionamentoAdiado', 'estorno_pendente']);
    assert.equal(stub.chamadas.length, 0);
    assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
    assert.deepEqual(filas.estado.alertas, []);

    await resolverBruto(brutoId);
    await drenarJobs();
    assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
  });
}

test('CIT-481: estorno que segue pendente até a última tentativa para o pedido e alerta a equipe', TAG_481, async () => {
  const pedido = await semearElegivel();
  await brutoPendente(pedido.pedidoId);
  await esperarRepetivel(pedido.pedidoId, { tentativa: { feita: 2, maxima: 3 } });
  const { estado, falha_motivo: motivo } = await pedidoDoBanco(pedido.pedidoId);
  assert.deepEqual([estado, motivo], ['falha_no_provisionamento', 'esgotado']);
  assert.equal(alertasDe('provisionamento', pedido.pedidoId).length, 1);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-481: não segura o pedido o estorno de outro pedido, o já processado nem outro evento pendente', TAG_481, async () => {
  const pedido = await semearElegivel();
  await semearBruto(banco.admin, { evento: 'PAYMENT_REFUNDED', assinaturaId: 'sub_de_outro_pedido' });
  await resolverBruto(await brutoPendente(pedido.pedidoId));
  await brutoPendente(pedido.pedidoId, { evento: 'PAYMENT_RECEIVED', status: 'RECEIVED' });
  await executar(pedido.pedidoId);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
});

for (const [momento, rotulo, dominios, caixas] of [
  ['antes de criar o domínio', 'GET /domain/{d}', 0, 0],
  ['antes de criar a caixa', ROTULO_LICENCA, 1, 0],
  ['durante a criação da caixa', 'POST /mailbox', 1, 1],
]) {
  test(`CIT-481: estorno pendente que chega ${momento} adia o job; resolvido, conclui sem duplicar`, TAG_481, async () => {
    const pedido = await semearElegivel();
    let brutoId;
    stub.definir(rotulo, async () => {
      brutoId ??= await brutoPendente(pedido.pedidoId);
      return {};
    });
    const erro = await esperarRepetivel(pedido.pedidoId);
    assert.equal(erro.code, 'estorno_pendente');
    assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
    assert.deepEqual([posts('/domain'), posts('/mailbox')], [dominios, caixas]);
    assert.deepEqual(await eventoDe('conta_ativada', pedido.pedidoId), []);

    stub.definir(rotulo, {});
    await resolverBruto(brutoId);
    await executar(pedido.pedidoId);
    assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'ativo');
    assert.deepEqual([posts('/domain'), posts('/mailbox')], [1, 1]);
  });
}

test('CIT-481: na nova tentativa, com o POST da caixa já marcado, a retenção que chega no meio impede outro POST', TAG_481, async () => {
  const pedido = await semearElegivel();
  stub.definir('POST /mailbox', { status: 500 });
  await esperarRepetivel(pedido.pedidoId);
  const antes = posts('/mailbox');
  stub.definir('POST /mailbox', {});
  await banco.admin.query(
    'UPDATE pedido SET provisionamento_incerto_em = NULL, provisionamento_incerto_recurso = NULL WHERE id = $1', [pedido.pedidoId],
  );
  stub.definir('GET /domain/{d}', async () => {
    await reter(pedido.pedidoId);
    return {};
  });
  await executar(pedido.pedidoId);
  assert.equal(posts('/mailbox'), antes);
  assert.equal((await pedidoDoBanco(pedido.pedidoId)).estado, 'pago');
  stub.definir('GET /domain/{d}', {});
});

// ---------------------------------------------------------------------------
// Trava: escopos novos (plano, Riscos)
// ---------------------------------------------------------------------------

for (const escopo of ['provisionamento', 'provisionamento_licenca']) {
  test(`CIT-68 trava: o escopo ${escopo} adquire e libera a própria trava`, { tag: '@CIT-68' }, async () => {
    const token = await ctx.trava.adquirir('id-ficticio', 10_000, escopo);

    assert.equal(typeof token, 'string');
    assert.equal(await ctx.trava.adquirir('id-ficticio', 10_000, escopo), null, 'segunda aquisição recusada');
    assert.equal(await ctx.trava.liberar('id-ficticio', token, escopo), true);
  });
}

test('CIT-68 trava: escopo fora da lista fechada dá TypeError ao adquirir e ao liberar', { tag: '@CIT-68' }, async () => {
  const trava = criarTrava({ redis: ctx.redis, prefixo: ctx.prefixo });

  await assert.rejects(trava.adquirir('id-ficticio', 10_000, 'provisionamento_inexistente'), TypeError);
  await assert.rejects(trava.liberar('id-ficticio', 'token', 'provisionamento_inexistente'), TypeError);
});
