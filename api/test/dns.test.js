// CIT-333 CA1 a CA11 (o CA12 é manual, em homologação): DNS e DKIM do domínio provisionado (CIT-68b). Stub HTTP da
// Skymail, banco temporário migrado (papel da aplicação), trava real no Redis de teste e relógio falso injetado no
// adaptador e no job. Os casos de parada e de alerta usam filas e workers reais do BullMQ (Redis de teste); os demais
// chamam o handler do job direto, com filas falsas que capturam jobs e alertas. Só dados fictícios.
//
// SUPOSIÇÕES DE API (plano `.omc/plans/CIT-333.md`; ajustar aqui quando o código de produção fechar):
// 1. `src/dns/job.js` exporta `JOB_DNS = 'configurar_dns'` e `criarHandlerDns({ pool, adaptador, trava, filas, log,
//    relogio, config })`, que devolve `async ({ log, tentativa: { feita, maxima }, jobId }, { pedidoId })` (mesmo contrato
//    do handler da 68). Erro irrecuperável = `UnrecoverableError` do BullMQ; repetível = qualquer outro. Trava ocupada
//    lança erro repetível cujo `code` (ou `message`) contém `trava_ocupada`.
// 2. `src/dns/consumidor.js` exporta `criarConsumidoresDns({ filas })` → `{ dns_dominio: { eventos: ['conta_ativada'],
//    tratar } }`, que enfileira `filas.jobs.add('configurar_dns', { pedidoId }, { jobId: 'dns-<pedidoId>', removeOnComplete })`.
// 3. `consumidoresDoAmbiente({ painelHabilitado, filas, servicoEmailHabilitado, dnsHabilitado })`: o consumidor
//    `dns_dominio` só entra com `dnsHabilitado` verdadeiro. O handler `configurar_dns` do `src/worker.js` não é coberto
//    aqui (o worker só sobe como processo); a montagem fica a cargo do teste de processo/revisão.
// 4. Config: `CITMAIL_DNS_HABILITADO=true` com `CITMAIL_SERVICO_EMAIL_HABILITADO=false` lança na carga, citando o nome
//    `CITMAIL_DNS_HABILITADO`; a flag nova desligada com a da 68 ligada carrega normalmente.
// 5. Stub: os rótulos novos são `GET /dns/{d}/entry`, `POST /dns/{d}/entry/default-entries`,
//    `GET /smtp-out/dkim/{d}/skymail` e `POST /smtp-out/dkim/{d}/skymail/configuration` (o rótulo do stub e o
//    `rota_modelo` do log são o mesmo texto). Para não depender da forma final do estado de zona e de DKIM do stub, este
//    arquivo instala o comportamento dessas 4 rotas por `stub.definir` com função (estado local em `prepararDns`):
//    `GET` da lista → `200 { success, count, data: [{ id, name, type, value, ttl, priority }] }` paginado por
//    `page`/`per_page`; nome da raiz = o FQDN do domínio; DKIM como no plano (`200 { success: true, data: { selector,
//    record, privateKey } }`). "Timeout" do `default-entries` e do DKIM é simulado com `destruirSocket` depois de aplicar
//    o efeito (o timeout do `default-entries` é fixo em 30 s, caro demais para o teste); o adaptador classifica como
//    `rede` com `efeitoIncerto`, igual ao timeout. A propriedade (`POST /domain/{d}/property`) usa o stub existente.
// 6. Migração (P1): `pedido_dominio.dns_estado|dns_falha_motivo|dkim_estado|dns_instrucoes|dns_tentado_em|
//    dns_configurado_em|dns_incerto_em|dns_incerto_recurso|dns_post_entradas_em|dns_post_dkim_em` e
//    `skymail_chamada.operacao` com `consultarEntradasDns|criarEntradasPadrao|consultarDkim|configurarDkim`.
//    `dns_instrucoes` = `{ ns?, registros: [{ tipo, nome, valor, prioridade? }], origem }`; o nome do registro do DKIM
//    contém `skymail._domainkey`; `tipo` pode vir em qualquer caixa. Evento `dns_processado`: `agregado_tipo='pedido'`,
//    `chave_idempotencia='dns_processado-<pedidoId>'`, payload `{ pedidoId, dominioItemId, estado, dkim }`.
// 7. Alerta: `filas.alertas.add('dns', { tipo: 'dns', pedidoId, codigo }, { jobId })`; `montarTextoAlerta` aceita `tipo: 'dns'`.
// 8. Trava: escopo `dns` (id = pedido), em `src/painel/trava.js`.
// 9. `pedido` fica `ativo` em toda falha do DNS (nunca é tocado pelo job).
import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { UnrecoverableError } from 'bullmq';
import { Pool } from 'pg';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { carregarConfigWorker } from '../src/config.js';
import { criarConsumidoresDns } from '../src/dns/consumidor.js';
import { instrucoesDaZona } from '../src/dns/instrucoes.js';
import { criarHandlerDns, JOB_DNS } from '../src/dns/job.js';
import { consumidoresDoAmbiente, processarEvento } from '../src/eventos/consumidores.js';
import { registrarEvento } from '../src/eventos/servico.js';
import { NOMES_EVENTOS } from '../src/eventos/vocabulario.js';
import { criarLogger } from '../src/log.js';
import { hmacRecurso } from '../src/provisionamento/repositorio.js';
import { ErroSkymail } from '../src/skymail/erros.js';
import { criarAdaptadorSkymail } from '../src/skymail/index.js';
import { criarCapturaDeLog, criarFilasTeste, criarSessoesTeste } from './auxiliares.js';
import {
  ambienteSkymail, contexto, criarRelogioFalso, criarTransporteDeTeste, erroDe,
} from './skymail-fixtures.js';
import { criarStubSkymail, MARCADOR_CORPO } from './stub-skymail.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const DOMINIO = 'exemplo-cliente.com.br';
const CLIENT_ID = '9001';
const CHAVE_PRIVADA = Buffer.from('CHAVE-MARCADOR-32-bytes-de-teste!').toString('base64');
const CHAVE_PRIVADA_DKIM = 'CHAVE-PRIVADA-MARCADOR';
const REGISTRO_DKIM = 'v=DKIM1; k=rsa; p=CHAVE-PUBLICA-STUB';
const TXT_POSSE = `sky-domain-verification=TXT-STUB-${DOMINIO}`;
const MX_PADRAO = 'mx-ha.emailemnuvem.com.br';
const SPF_PADRAO = 'v=spf1 include:spf.emailemnuvem.com.br -all';
const DMARC_PADRAO = 'v=DMARC1; p=none;';
const MX_OUTRO = 'mx.outro-provedor.com.br';
const SPF_OUTRO = 'v=spf1 include:_spf.outro.com ~all';
const NS = ['ns1.emailemnuvem.com.br', 'ns2.emailemnuvem.com.br', 'ns3.emailemnuvem.com.br'];
const ID_A_DA_RAIZ = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const IP_A_DA_RAIZ = '192.0.2.10';
const T0 = 1_800_000_000_000;
const AMBIENTE_DNS = {
  CITMAIL_SERVICO_EMAIL_CLIENT_ID: CLIENT_ID,
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB: '101',
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_25GB: '102',
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_50GB: '103',
  FILA_BACKOFF_MS: '30000',
  CITMAIL_DNS_HABILITADO: 'true',
};
const R_ENTRADAS = 'GET /dns/{d}/entry';
const R_PADRAO = 'POST /dns/{d}/entry/default-entries';
const R_DKIM_GET = 'GET /smtp-out/dkim/{d}/skymail';
const R_DKIM_POST = 'POST /smtp-out/dkim/{d}/skymail/configuration';
const R_PROP_GET = 'GET /domain/{d}/property';
const R_PROP_POST = 'POST /domain/{d}/property';
const ROTULOS_NOVOS = [R_ENTRADAS, R_PADRAO, R_DKIM_GET, R_DKIM_POST];
const OPERACOES_NOVAS = ['consultarEntradasDns', 'criarEntradasPadrao', 'consultarDkim', 'configurarDkim'];

let banco;
let stub;
let ctx;
let relogioFalso;
let captura;
let log;
let filas;
let chamadasAntes;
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
  // `skymail_chamada` é só de inclusão (TRUNCATE dispara P0001): os testes contam o delta a partir deste id.
  chamadasAntes = (await banco.admin.query('SELECT COALESCE(max(id), 0) AS id FROM skymail_chamada')).rows[0].id;
  await banco.limpar();
  relogioFalso = criarRelogioFalso(T0);
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'debug', stream: captura.stream });
  filas = criarFilasFalsas();
});

afterEach(async () => {
  while (poolsExtras.length > 0) await poolsExtras.pop().end();
});

// ---------------------------------------------------------------------------
// Auxiliares
// ---------------------------------------------------------------------------

/** Filas falsas: `jobs.add` e `alertas.add` deduplicam por `jobId`, como o BullMQ. */
function criarFilasFalsas() {
  const estado = { jobs: [], alertas: [] };
  const aceitar = (lista) => async (name, data, opts) => {
    if (opts?.jobId !== undefined && lista.some((item) => item.opts?.jobId === opts.jobId)) return;
    lista.push({ name, data, opts });
  };
  return { estado, jobs: { add: aceitar(estado.jobs) }, alertas: { add: aceitar(estado.alertas) } };
}

function configDeTeste(extras = {}) {
  return carregarConfigWorker(ambienteSkymail(stub.baseUrl, { ...AMBIENTE_DNS, ...extras }));
}

// O timeout do adaptador fica bem acima de qualquer atraso do stub (os testes de atraso usam até 200 ms).
function criarAdaptador(pool = banco.app, relogio = relogioFalso, timeoutMs = 1000) {
  const config = { ...configDeTeste(), skymailTimeoutMs: timeoutMs, skymailIntervaloMs: 0 };
  return criarAdaptadorSkymail(config, { pool, relogio: relogio.relogio, dormir: relogio.dormir });
}

function montarHandler({
  pool = banco.app, relogio = relogioFalso, filasUsadas = filas, logUsado = log, timeoutMs = 1000, travaUsada = ctx.trava,
} = {}) {
  return criarHandlerDns({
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
  return handler({ log, tentativa, jobId: `dns-${pedidoId}` }, { pedidoId });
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

/**
 * Pedido `ativo` com o domínio principal existente. `reserva`: `propria` (com `post_enviado_em`), `sem_post`,
 * `outro_pedido` (reserva do domínio no nome de outro pedido) ou `nenhuma`.
 */
async function semearAtivo({ estado = 'ativo', dominio = DOMINIO, reserva = 'propria', tipo = 'existente' } = {}) {
  sequencia += 1;
  const pedido = await semearPedido(banco.admin, {
    estado, dominios: [{ nome: dominio, tipo, papel: 'principal' }], assinaturas: { contas: `sub_ficticio_dns_${sequencia}` },
  });
  const dominioItemId = (await banco.admin.query('SELECT id FROM pedido_dominio WHERE pedido_id = $1', [pedido.pedidoId])).rows[0].id;
  if (reserva !== 'nenhuma') {
    let dono = pedido.pedidoId;
    if (reserva === 'outro_pedido') {
      sequencia += 1;
      dono = (await semearPedido(banco.admin, {
        estado: 'ativo', dominios: [{ nome: 'outro-cliente.com.br', tipo: 'existente', papel: 'principal' }],
        assinaturas: { contas: `sub_ficticio_dns_${sequencia}` },
      })).pedidoId;
    }
    await banco.admin.query(
      `INSERT INTO provisionamento_recurso (recurso_hmac, tipo, pedido_id, post_enviado_em) VALUES ($1, 'dominio', $2, $3)`,
      [hmacRecurso(dominio, configDeTeste().skymailLogSegredo), dono, reserva === 'sem_post' ? null : new Date()],
    );
  }
  return { ...pedido, dominioItemId };
}

async function linhaDns(pedidoId) {
  return (await banco.admin.query(
    `SELECT dns_estado, dns_falha_motivo, dkim_estado, dns_instrucoes, dns_tentado_em, dns_configurado_em, dns_incerto_em,
            dns_incerto_recurso, dns_post_entradas_em, dns_post_dkim_em
       FROM pedido_dominio WHERE pedido_id = $1`,
    [pedidoId],
  )).rows[0];
}

async function estadoDoPedido(pedidoId) {
  return (await banco.admin.query('SELECT estado FROM pedido WHERE id = $1', [pedidoId])).rows[0].estado;
}

async function eventosDns(pedidoId) {
  return (await banco.admin.query(
    "SELECT payload, chave_idempotencia, agregado_tipo FROM evento WHERE nome = 'dns_processado' AND chave_idempotencia = $1",
    [`dns_processado-${pedidoId}`],
  )).rows;
}

async function logDeChamadas() {
  return (await banco.admin.query(
    'SELECT operacao, metodo, rota_modelo, recurso_tipo, recurso_ref FROM skymail_chamada WHERE id > $1 ORDER BY id', [chamadasAntes],
  )).rows;
}

const chamadasDe = (rotulo) => stub.chamadasDe(rotulo);
const quantas = (rotulo) => stub.chamadasDe(rotulo).length;
const rotulosDeNegocio = (de = 0) => stub.rotulos().slice(de).filter((r) => r !== 'POST /auth/login');
const alertasDe = (tipo = 'dns', pedidoId) => filas.estado.alertas
  .filter((a) => a.data?.tipo === tipo && (pedidoId === undefined || a.data.pedidoId === pedidoId));
const escritasEmDns = () => stub.chamadas.filter((c) => c.metodo !== 'GET' && c.caminho.startsWith('/dns'));

const registroDe = (instrucoes, tipo, teste) => instrucoes.registros
  .find((r) => String(r.tipo).toUpperCase() === tipo && teste(String(r.valor)));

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
 * Filas e workers reais (Redis de teste) com o handler do DNS. `alertas` junta o que o worker de alertas entregaria
 * ao Telegram.
 */
function montarFilasReais(t, { tentativas = 1, backoffMs = 50, pool = banco.app } = {}) {
  const aux = criarFilasTeste({ tentativas, backoffMs });
  const alertas = [];
  const handler = criarHandlerDns({
    pool,
    adaptador: criarAdaptador(pool),
    trava: ctx.trava,
    filas: aux.filas,
    log: aux.log,
    relogio: relogioFalso.relogio,
    config: configDeTeste(),
  });
  aux.criarWorkers({
    handlers: { [JOB_DNS]: handler },
    enviarAlerta: async (dados) => { alertas.push(dados); },
  });
  t.after(() => aux.fechar());
  const enfileirar = (pedidoId) => aux.filas.jobs.add(JOB_DNS, { pedidoId }, { jobId: `dns-${pedidoId}` });
  return {
    aux,
    alertas,
    enfileirar,
    deDns: () => alertas.filter((a) => a.tipo === 'dns'),
    esgotados: () => alertas.filter((a) => a.job === JOB_DNS),
  };
}

/**
 * Zona e DKIM da Skymail no stub (ver suposição 5). Devolve o estado, que o teste pode mudar entre execuções:
 * `existe` (false = 404 sem zona), `entradas`, `count` (força o total anunciado), `postEntradas`
 * (`ok|destruir|erro503|erro400|erro429`), `dkim` (`ausente|sem_sucesso|sem_registro|configurado`), `dkimAposPost`,
 * `postDkim` (`ok|destruir|erro503|erro400|erro429|erro401`), `atrasoMs`, `mx` (valor do MX que o `default-entries` cria).
 */
function prepararDns({
  zona = true, divergente = false, entradas, mx = MX_PADRAO, postEntradas = 'ok', dkim = 'ausente',
  dkimAposPost = 'configurado', postDkim = 'ok', atrasoMs, count,
} = {}) {
  let proximoId = 1;
  const id = () => (proximoId++).toString(16).padStart(32, '0');
  const raiz = (type, value, extras = {}) => ({ id: id(), name: DOMINIO, type, value, ttl: 3600, ...extras });
  const inicial = entradas ?? [
    { id: ID_A_DA_RAIZ, name: DOMINIO, type: 'A', value: IP_A_DA_RAIZ, ttl: 3600 },
    ...(divergente ? [raiz('MX', MX_OUTRO, { priority: 10 }), raiz('TXT', SPF_OUTRO)] : []),
  ];
  const dns = {
    existe: zona, entradas: inicial, count, postEntradas, dkim, dkimAposPost, postDkim, atrasoMs, mx,
  };
  const atraso = (resposta) => (dns.atrasoMs ? { ...resposta, atrasoMs: dns.atrasoMs } : resposta);
  const tem = (type, teste = () => true) => dns.entradas.some((e) => e.type === type && e.name === DOMINIO && teste(String(e.value)));

  stub.definir(R_ENTRADAS, ({ query }) => {
    if (!dns.existe) return atraso({ status: 404 });
    const porPagina = Number(query.per_page ?? 500);
    const pagina = Number(query.page ?? 1);
    const inicio = (pagina - 1) * porPagina;
    if (dns.count !== undefined) {
      const quantidade = Math.max(0, Math.min(porPagina, dns.count - inicio));
      const data = Array.from({ length: quantidade }, (_, i) => ({
        id: (inicio + i + 1000).toString(16).padStart(32, '0'), name: `h${inicio + i}.${DOMINIO}`, type: 'CNAME', value: 'x.emailemnuvem.com.br', ttl: 300,
      }));
      return atraso({ status: 200, corpo: { success: true, count: dns.count, data } });
    }
    return atraso({ status: 200, corpo: { success: true, count: dns.entradas.length, data: dns.entradas.slice(inicio, inicio + porPagina) } });
  });

  stub.definir(R_PADRAO, () => {
    if (!dns.existe) return { status: 404 };
    if (dns.postEntradas === 'erro503') return { status: 503 };
    if (dns.postEntradas === 'erro400') return { status: 400 };
    if (dns.postEntradas === 'erro429') return { status: 429 };
    // Como a Skymail: não sobrescreve MX nem TXT v=spf1 existentes e troca os NS.
    if (!tem('MX')) dns.entradas.push(raiz('MX', dns.mx, { priority: 10 }));
    if (!tem('TXT', (v) => v.startsWith('v=spf1'))) dns.entradas.push(raiz('TXT', SPF_PADRAO));
    if (!dns.entradas.some((e) => String(e.value).startsWith('v=DMARC1'))) {
      dns.entradas.push({ id: id(), name: `_dmarc.${DOMINIO}`, type: 'TXT', value: DMARC_PADRAO, ttl: 3600 });
    }
    for (let i = 1; i <= 3; i += 1) dns.entradas.push({ id: id(), name: `c${i}.${DOMINIO}`, type: 'CNAME', value: `c${i}.emailemnuvem.com.br`, ttl: 3600 });
    dns.entradas = dns.entradas.filter((e) => e.type !== 'NS');
    for (const servidor of NS) dns.entradas.push(raiz('NS', servidor));
    if (dns.postEntradas === 'destruir') return { destruirSocket: true };
    return atraso({ status: 201, corpo: { success: true, data: { created: dns.entradas.length } } });
  });

  stub.definir(R_DKIM_GET, () => {
    if (dns.dkim === 'configurado') {
      return atraso({ status: 200, corpo: { success: true, data: { selector: 'skymail', record: REGISTRO_DKIM, privateKey: CHAVE_PRIVADA_DKIM } } });
    }
    if (dns.dkim === 'sem_sucesso') return atraso({ status: 200, corpo: { success: false, message: 'DKIM configuration' } });
    if (dns.dkim === 'sem_registro') return atraso({ status: 200, corpo: { success: true, data: { selector: 'skymail' } } });
    return atraso({ status: 404 });
  });

  stub.definir(R_DKIM_POST, () => {
    if (dns.postDkim === 'erro503') return { status: 503, corpo: { error: MARCADOR_CORPO, privateKey: CHAVE_PRIVADA_DKIM } };
    if (dns.postDkim === 'erro400') return { status: 400 };
    if (dns.postDkim === 'erro429') return { status: 429 };
    if (dns.postDkim === 'erro401') return { status: 401 };
    dns.dkim = dns.dkimAposPost;
    if (dns.postDkim === 'destruir') return { destruirSocket: true };
    return atraso({ status: 200, corpo: { success: true, data: { selector: 'skymail', record: REGISTRO_DKIM, privateKey: CHAVE_PRIVADA_DKIM } } });
  });

  return dns;
}

function comAtrasoNaPropriedade(ms) {
  stub.definir(R_PROP_GET, { atrasoMs: ms });
  stub.definir(R_PROP_POST, { atrasoMs: ms });
}

// ---------------------------------------------------------------------------
// CA1: com zona
// ---------------------------------------------------------------------------

test('CIT-333 CA1: com zona, lê as entradas, faz um default-entries com force=false e lê de novo, nessa ordem', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();

  await executar(pedido.pedidoId);

  const ordem = rotulosDeNegocio().filter((r) => r === R_ENTRADAS || r === R_PADRAO);
  assert.deepEqual(ordem, [R_ENTRADAS, R_PADRAO, R_ENTRADAS]);
  assert.equal(quantas(R_ENTRADAS), 2);
  const [padrao, ...resto] = chamadasDe(R_PADRAO);
  assert.equal(resto.length, 0);
  assert.equal(padrao.corpo.force, 'false');
  assert.equal(escritasEmDns().length, 1, 'a única escrita em /dns é o default-entries');
});

test('CIT-472: domínio principal novo de pedido ativo tem o DNS e o DKIM configurados como o existente', { tag: '@CIT-472' }, async () => {
  const pedido = await semearAtivo({ tipo: 'novo' });
  const EXTRA = 'extra-ficticio.com.br';
  await banco.admin.query("INSERT INTO pedido_dominio (pedido_id, nome, tipo, papel) VALUES ($1, $2, 'novo', 'extra')", [pedido.pedidoId, EXTRA]);
  prepararDns();

  await executar(pedido.pedidoId);

  const { rows } = await banco.admin.query(
    'SELECT papel, dns_estado, dkim_estado FROM pedido_dominio WHERE pedido_id = $1 ORDER BY papel DESC', [pedido.pedidoId],
  );
  const [linha, extra] = rows;
  assert.deepEqual(extra, { papel: 'extra', dns_estado: null, dkim_estado: null });
  assert.equal(stub.chamadas.some((c) => c.caminho.includes(EXTRA)), false, 'nenhuma requisição do extra');
  assert.equal(linha.dns_estado, 'configurado');
  assert.equal(linha.dkim_estado, 'configurado');
  assert.equal((await eventosDns(pedido.pedidoId)).length, 1);
});

test('CIT-333 CA1: com zona, grava configurado com origem zona, os 3 NS lidos e dns_configurado_em', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();

  await executar(pedido.pedidoId);

  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(linha.dns_estado, 'configurado');
  assert.equal(linha.dns_falha_motivo, null);
  assert.ok(linha.dns_configurado_em instanceof Date);
  assert.equal(linha.dns_instrucoes.origem, 'zona');
  assert.deepEqual([...linha.dns_instrucoes.ns].sort(), NS);
  assert.equal(await estadoDoPedido(pedido.pedidoId), 'ativo');
});

test('CIT-333 CA1: com zona, dns_instrucoes leva o MX, o SPF e o DMARC lidos e deixa o A da raiz fora', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();

  await executar(pedido.pedidoId);

  const { dns_instrucoes: instrucoes } = await linhaDns(pedido.pedidoId);
  assert.ok(registroDe(instrucoes, 'MX', (v) => v.includes(MX_PADRAO)), 'MX lido');
  assert.ok(registroDe(instrucoes, 'TXT', (v) => v === SPF_PADRAO), 'SPF lido');
  assert.ok(registroDe(instrucoes, 'TXT', (v) => v === DMARC_PADRAO), 'DMARC lido');
  assert.ok(!instrucoes.registros.some((r) => String(r.tipo).toUpperCase() === 'A'), 'sem registro A');
  assert.ok(!JSON.stringify(instrucoes).includes(IP_A_DA_RAIZ), 'o IP do A da raiz não vai às instruções');
  assert.ok(!JSON.stringify(instrucoes).includes(ID_A_DA_RAIZ), 'o id da entrada não vai às instruções');
});

test('CIT-333 CA1: variante com MX mx-ha2 grava o valor lido da zona, não a constante mx-ha', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ mx: 'mx-ha2.emailemnuvem.com.br' });

  await executar(pedido.pedidoId);

  const { dns_instrucoes: instrucoes } = await linhaDns(pedido.pedidoId);
  assert.ok(registroDe(instrucoes, 'MX', (v) => v === 'mx-ha2.emailemnuvem.com.br'), 'o MX lido (mx-ha2) está nas instruções');
  assert.ok(!registroDe(instrucoes, 'MX', (v) => v === MX_PADRAO), 'a constante mx-ha não aparece');
  assert.equal((await linhaDns(pedido.pedidoId)).dns_estado, 'configurado');
});

test('CIT-333 CA1: com zona, registra um evento dns_processado', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();

  await executar(pedido.pedidoId);

  assert.equal((await eventosDns(pedido.pedidoId)).length, 1);
});

// ---------------------------------------------------------------------------
// CA2: sem zona e lista branca
// ---------------------------------------------------------------------------

test('CIT-333 CA2: sem zona (404) não faz nenhuma escrita em /dns e grava aguardando_dns_externo com origem esperado e sem a chave ns', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ zona: false });

  await executar(pedido.pedidoId);

  assert.equal(escritasEmDns().length, 0, '0 POST em /dns/*');
  assert.equal(quantas(R_PADRAO), 0);
  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(linha.dns_estado, 'aguardando_dns_externo');
  assert.equal(linha.dns_instrucoes.origem, 'esperado');
  assert.ok(!('ns' in linha.dns_instrucoes), 'sem a chave ns');
  assert.equal(await estadoDoPedido(pedido.pedidoId), 'ativo');
});

test('CIT-333 CA2: sem zona, as instruções levam MX, SPF e DMARC esperados mais o TXT de posse e o DKIM reais', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ zona: false });

  await executar(pedido.pedidoId);

  const { dns_instrucoes: instrucoes } = await linhaDns(pedido.pedidoId);
  assert.ok(registroDe(instrucoes, 'MX', (v) => v === MX_PADRAO), 'MX esperado');
  assert.ok(registroDe(instrucoes, 'TXT', (v) => v === SPF_PADRAO), 'SPF esperado');
  assert.ok(registroDe(instrucoes, 'TXT', (v) => v === DMARC_PADRAO), 'DMARC esperado');
  assert.ok(registroDe(instrucoes, 'TXT', (v) => v === TXT_POSSE), 'TXT de posse real');
  const dkim = registroDe(instrucoes, 'TXT', (v) => v === REGISTRO_DKIM);
  assert.ok(dkim, 'registro do DKIM real');
  assert.ok(String(dkim.nome).includes('skymail._domainkey'), 'nome do DKIM com o seletor');
});

test('CIT-333 CA2: sem zona o DKIM é configurado mesmo assim', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ zona: false });

  await executar(pedido.pedidoId);

  assert.equal(quantas(R_DKIM_POST), 1);
  assert.equal((await linhaDns(pedido.pedidoId)).dkim_estado, 'configurado');
});

for (const [rotulo, metodo, caminho, corpo] of [
  ['POST /dns', 'POST', '/dns', { domain: DOMINIO }],
  ['DELETE /dns/{d}', 'DELETE', `/dns/${DOMINIO}`, undefined],
  ['POST /dns/{d}/entry', 'POST', `/dns/${DOMINIO}/entry`, { type: 'A', name: DOMINIO, value: IP_A_DA_RAIZ }],
  ['POST /smtp-out/spf/{d}', 'POST', `/smtp-out/spf/${DOMINIO}`, { spf: SPF_PADRAO }],
  ['GET /smtp-out/{d}/dkim', 'GET', `/smtp-out/${DOMINIO}/dkim`, undefined],
  ['POST default-entries com force=true', 'POST', `/dns/${DOMINIO}/entry/default-entries`, { force: 'true' }],
  ['POST default-entries sem corpo', 'POST', `/dns/${DOMINIO}/entry/default-entries`, undefined],
]) {
  test(`CIT-333 CA2: ${rotulo} é recusado no transporte sem envio nem login`, { tag: '@CIT-333' }, async () => {
    const { cliente } = criarTransporteDeTeste(stub);

    const erro = await erroDe(cliente.requisitar(metodo, caminho, { corpo }));

    assert.ok(erro instanceof ErroSkymail);
    assert.equal(erro.tipo, 'recusado');
    assert.equal(stub.chamadas.length, 0, '0 requisições no stub, nem login');
  });
}

for (const [metodo, caminho, corpo] of [
  ['GET', `/dns/${DOMINIO}/entry?page=1&per_page=500`, undefined],
  ['POST', `/dns/${DOMINIO}/entry/default-entries`, { force: 'false' }],
  ['GET', `/smtp-out/dkim/${DOMINIO}/skymail`, undefined],
  ['POST', `/smtp-out/dkim/${DOMINIO}/skymail/configuration`, undefined],
]) {
  test(`CIT-333 CA2: ${metodo} ${caminho.replace(DOMINIO, '{d}').split('?')[0]} passa pela lista branca e chega ao stub`, { tag: '@CIT-333' }, async () => {
    prepararDns({ zona: false });
    const { cliente } = criarTransporteDeTeste(stub);

    await cliente.requisitar(metodo, caminho, { corpo }).catch(() => {});

    assert.equal(stub.chamadas.filter((c) => c.rotulo !== 'POST /auth/login').length, 1, 'a rota permitida chegou ao stub');
  });
}

// ---------------------------------------------------------------------------
// CA3: TXT de posse
// ---------------------------------------------------------------------------

test('CIT-333 CA3: sem propriedade, faz um POST da propriedade e grava o TXT de posse em dns_instrucoes', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();

  await executar(pedido.pedidoId);

  assert.equal(quantas(R_PROP_POST), 1);
  const { dns_instrucoes: instrucoes } = await linhaDns(pedido.pedidoId);
  assert.ok(registroDe(instrucoes, 'TXT', (v) => v === TXT_POSSE));
});

test('CIT-333 CA3: propriedade já existente (domínio criado por este pedido) é aceita sem POST e o mesmo TXT vai a dns_instrucoes', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();
  stub.semearPropriedade({ dominio: DOMINIO, txt: stub.txtDe(DOMINIO) });

  await executar(pedido.pedidoId);

  assert.equal(quantas(R_PROP_POST), 0);
  const { dns_instrucoes: instrucoes } = await linhaDns(pedido.pedidoId);
  assert.ok(registroDe(instrucoes, 'TXT', (v) => v === TXT_POSSE));
});

// ---------------------------------------------------------------------------
// CA4: DKIM
// ---------------------------------------------------------------------------

test('CIT-333 CA4: DKIM 404 grava dns_post_dkim_em antes do POST, faz um POST e termina configurado com o registro skymail._domainkey', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();
  let marcaNoPost;
  stub.aoReceber((chamada) => {
    if (chamada.rotulo === R_DKIM_POST) {
      marcaNoPost ??= banco.admin.query('SELECT dns_post_dkim_em FROM pedido_dominio WHERE pedido_id = $1', [pedido.pedidoId]);
    }
  });

  await executar(pedido.pedidoId);

  assert.notEqual((await marcaNoPost).rows[0].dns_post_dkim_em, null, 'marca gravada antes do POST do DKIM');
  assert.equal(quantas(R_DKIM_POST), 1);
  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(linha.dkim_estado, 'configurado');
  const dkim = registroDe(linha.dns_instrucoes, 'TXT', (v) => v === REGISTRO_DKIM);
  assert.ok(dkim && String(dkim.nome).includes('skymail._domainkey'));
});

test('CIT-333 CA4: depois do POST, 200 com success:false deixa o DKIM pendente sem falha', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ dkimAposPost: 'sem_sucesso' });

  await executar(pedido.pedidoId);

  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(quantas(R_DKIM_POST), 1);
  assert.equal(linha.dkim_estado, 'pendente');
  assert.notEqual(linha.dns_estado, 'falha');
});

test('CIT-333 CA4: depois do POST, 404 no GET do DKIM deixa o DKIM pendente sem falha', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ dkimAposPost: 'ausente' });

  await executar(pedido.pedidoId);

  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(quantas(R_DKIM_POST), 1);
  assert.equal(linha.dkim_estado, 'pendente');
  assert.equal(linha.dns_falha_motivo, null);
  assert.notEqual(linha.dns_estado, 'falha');
  assert.equal(alertasDe().length, 0);
});

test('CIT-333 CA4: DKIM já configurado e sem marca é aceito sem POST', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ dkim: 'configurado' });

  await executar(pedido.pedidoId);

  assert.equal(quantas(R_DKIM_POST), 0);
  assert.equal((await linhaDns(pedido.pedidoId)).dkim_estado, 'configurado');
});

test('CIT-333 CA4: com a marca gravada e o GET do DKIM em 404, não repete o POST e deixa pendente', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();
  await banco.admin.query('UPDATE pedido_dominio SET dns_post_dkim_em = now() WHERE pedido_id = $1', [pedido.pedidoId]);

  await executar(pedido.pedidoId);

  assert.equal(quantas(R_DKIM_POST), 0);
  assert.equal((await linhaDns(pedido.pedidoId)).dkim_estado, 'pendente');
});

test('CIT-333 CA4: depois do POST, success:true sem record deixa o DKIM pendente sem falha nem alerta', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ dkimAposPost: 'sem_registro' });

  await executar(pedido.pedidoId);

  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(quantas(R_DKIM_POST), 1);
  assert.equal(linha.dkim_estado, 'pendente');
  assert.equal(linha.dns_estado, 'configurado');
  assert.equal(linha.dns_falha_motivo, null);
  assert.equal(alertasDe().length, 0);
});

for (const [rotulo, coluna, opcao, rota] of [
  ['do DKIM', 'dns_post_dkim_em', 'postDkim', R_DKIM_POST],
  ['default-entries', 'dns_post_entradas_em', 'postEntradas', R_PADRAO],
]) {
  test(`CIT-333 CA5: 429 no POST ${rotulo} limpa a marca; a tentativa seguinte faz o POST e termina configurado`, { tag: '@CIT-333' }, async () => {
    const pedido = await semearAtivo();
    const dns = prepararDns({ [opcao]: 'erro429' });

    await esperarRepetivel(pedido.pedidoId);

    assert.equal(quantas(rota), 1);
    const antes = await linhaDns(pedido.pedidoId);
    assert.equal(antes[coluna], null, 'marca limpa: o POST certamente não teve efeito');
    assert.equal(antes.dns_incerto_em, null, '429 não é efeito incerto');
    dns[opcao] = 'ok';

    await executar(pedido.pedidoId);

    assert.equal(quantas(rota), 2, 'a tentativa seguinte faz o POST');
    const linha = await linhaDns(pedido.pedidoId);
    assert.notEqual(linha[coluna], null);
    assert.equal(linha.dns_estado, 'configurado');
    assert.equal(linha.dkim_estado, 'configurado');
    assert.equal(alertasDe().length, 0);
  });
}

test('CIT-333 CA5: falha de login na vez do POST do DKIM limpa a marca; a tentativa seguinte faz o POST', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  const dns = prepararDns({ postDkim: 'erro401' });
  let loginFalha = false;
  // 401 no POST invalida o token; o relogin, dentro da vez do POST, falha com 503 (o POST não sai de novo).
  stub.aoReceber((chamada) => {
    if (chamada.rotulo === R_DKIM_POST) loginFalha = true;
  });
  stub.definir('POST /auth/login', () => (loginFalha ? { status: 503 } : {}));

  await esperarRepetivel(pedido.pedidoId);

  assert.equal(quantas(R_DKIM_POST), 1);
  const antes = await linhaDns(pedido.pedidoId);
  assert.equal(antes.dns_post_dkim_em, null, 'marca limpa');
  assert.equal(antes.dns_incerto_em, null);
  stub.aoReceber(null);
  loginFalha = false;
  dns.postDkim = 'ok';

  await executar(pedido.pedidoId);

  assert.equal(quantas(R_DKIM_POST), 2);
  const linha = await linhaDns(pedido.pedidoId);
  assert.notEqual(linha.dns_post_dkim_em, null);
  assert.equal(linha.dkim_estado, 'configurado');
});

test('CIT-333 CA1: nomes relativos na zona (_dmarc, skymail._domainkey) entram nas instruções, como FQDN e sem duplicar o DKIM real', { tag: '@CIT-333' }, () => {
  const entradas = [
    { tipo: 'MX', nome: '@', valor: MX_PADRAO, prioridade: 10 },
    { tipo: 'TXT', nome: '', valor: SPF_PADRAO },
    { tipo: 'TXT', nome: '_dmarc', valor: DMARC_PADRAO },
    { tipo: 'TXT', nome: 'skymail._domainkey', valor: REGISTRO_DKIM },
  ];

  const { registros } = instrucoesDaZona(entradas, DOMINIO, { dkimRegistro: REGISTRO_DKIM });

  assert.deepEqual(registros.filter((r) => r.nome === `_dmarc.${DOMINIO}`), [{ tipo: 'TXT', nome: `_dmarc.${DOMINIO}`, valor: DMARC_PADRAO }]);
  assert.deepEqual(registros.filter((r) => r.nome === `skymail._domainkey.${DOMINIO}`),
    [{ tipo: 'TXT', nome: `skymail._domainkey.${DOMINIO}`, valor: REGISTRO_DKIM }]);
  assert.ok(registros.every((r) => r.nome === DOMINIO || r.nome.endsWith(`.${DOMINIO}`)));
});

// ---------------------------------------------------------------------------
// CA5: exclusão mútua, marcas e 30 s depois de efeito incerto
// ---------------------------------------------------------------------------

test('CIT-333 CA5: dois jobs do mesmo pedido em Promise.all fazem 1 POST de cada recurso e o segundo lança erro repetível sem requisição', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  const dns = prepararDns();
  dns.atrasoMs = 100;
  comAtrasoNaPropriedade(100);

  const resultados = await Promise.allSettled([executar(pedido.pedidoId), executar(pedido.pedidoId)]);

  assert.equal(quantas(R_PADRAO), 1);
  assert.equal(quantas(R_PROP_POST), 1);
  assert.equal(quantas(R_DKIM_POST), 1);
  assert.equal(resultados.filter((r) => r.status === 'fulfilled').length, 1);
  const rejeitados = resultados.filter((r) => r.status === 'rejected');
  assert.equal(rejeitados.length, 1);
  assert.ok(!(rejeitados[0].reason instanceof UnrecoverableError), 'trava ocupada é erro repetível');
  assert.match(String(rejeitados[0].reason.code ?? rejeitados[0].reason.message), /trava_ocupada/);
  assert.equal((await linhaDns(pedido.pedidoId)).dns_estado, 'configurado');
});

test('CIT-333 CA5: timeout no POST default-entries grava incerto_em, o recurso entradas_padrao e a marca antes do POST', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ postEntradas: 'destruir' });
  let marcaNoPost;
  stub.aoReceber((chamada) => {
    if (chamada.rotulo === R_PADRAO) {
      marcaNoPost ??= banco.admin.query('SELECT dns_post_entradas_em FROM pedido_dominio WHERE pedido_id = $1', [pedido.pedidoId]);
    }
  });

  await esperarRepetivel(pedido.pedidoId);

  assert.notEqual((await marcaNoPost).rows[0].dns_post_entradas_em, null, 'marca gravada antes do POST');
  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(linha.dns_incerto_em.getTime(), T0);
  assert.equal(linha.dns_incerto_recurso, 'entradas_padrao');
  assert.notEqual(linha.dns_post_entradas_em, null);
  assert.equal(await estadoDoPedido(pedido.pedidoId), 'ativo');
});

test('CIT-333 CA5: reexecução 29 s depois de um efeito incerto lança erro repetível sem nenhuma requisição', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ postEntradas: 'destruir' });
  await esperarRepetivel(pedido.pedidoId);
  const antes = stub.chamadas.length;

  await relogioFalso.dormir(29_000);
  await esperarRepetivel(pedido.pedidoId);

  assert.equal(stub.chamadas.length, antes, 'nenhuma requisição, nem login');
});

test('CIT-333 CA5: reexecução 30 s depois lê a zona antes de qualquer POST, não repete o default-entries e decide pelo GET', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ postEntradas: 'destruir' });
  await esperarRepetivel(pedido.pedidoId);
  const antes = stub.chamadas.length;

  await relogioFalso.dormir(30_000);
  await executar(pedido.pedidoId);

  const ordem = rotulosDeNegocio(antes);
  assert.equal(ordem[0], R_ENTRADAS, 'o primeiro pedido de negócio é a leitura da zona');
  assert.equal(quantas(R_PADRAO), 1, 'um default-entries no total');
  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(linha.dns_estado, 'configurado');
  assert.equal(linha.dns_incerto_em, null);
  assert.equal(linha.dns_incerto_recurso, null);
});

test('CIT-333 CA5: zona divergente mais timeout no default-entries, 30 s depois, não repete o POST e termina divergente', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ divergente: true, postEntradas: 'destruir' });
  await esperarRepetivel(pedido.pedidoId);

  await relogioFalso.dormir(30_000);
  await executar(pedido.pedidoId);

  assert.equal(quantas(R_PADRAO), 1, 'o POST com marca nunca se repete');
  assert.equal((await linhaDns(pedido.pedidoId)).dns_estado, 'divergente');
});

test('CIT-333 CA5: zona divergente mais 5xx no DKIM na tentativa 1, a tentativa 2 não repete o default-entries', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  const dns = prepararDns({ divergente: true, postDkim: 'erro503' });
  await esperarRepetivel(pedido.pedidoId);
  assert.equal(quantas(R_PADRAO), 1);
  dns.postDkim = 'ok';

  await relogioFalso.dormir(30_000);
  await executar(pedido.pedidoId);

  assert.equal(quantas(R_PADRAO), 1, 'a tentativa 2 não faz default-entries novo');
  assert.equal(quantas(R_DKIM_POST), 1, 'o POST do DKIM com marca também não se repete na tentativa 2');
});

test('CIT-333 CA5: variante propriedade, timeout no POST com reconsulta 404 grava o recurso propriedade e, 30 s depois, aceita jaExistia sem novo POST', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();
  stub.definir(R_PROP_POST, { semResposta: true });
  const erro = await esperarRepetivel(pedido.pedidoId);
  assert.ok(erro);
  const incerto = await linhaDns(pedido.pedidoId);
  assert.equal(incerto.dns_incerto_recurso, 'propriedade');
  assert.equal(incerto.dns_incerto_em.getTime(), relogioFalso.relogio());
  stub.definir(R_PROP_POST, undefined);
  stub.semearPropriedade({ dominio: DOMINIO, txt: stub.txtDe(DOMINIO) });
  const antes = stub.chamadas.length;

  await relogioFalso.dormir(30_000);
  await executar(pedido.pedidoId);

  assert.equal(quantas(R_PROP_POST), 1, 'um POST da propriedade no total');
  assert.ok(quantas(R_PROP_GET) >= 1);
  assert.ok(rotulosDeNegocio(antes).includes(R_PROP_GET), 'consultou a propriedade antes de decidir');
  assert.equal((await linhaDns(pedido.pedidoId)).dns_estado, 'configurado');
});

test('CIT-333 CA5: variante dkim, timeout no POST grava o recurso dkim e, 30 s depois, não repete o POST e decide pelo GET', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  const dns = prepararDns({ postDkim: 'destruir' });
  await esperarRepetivel(pedido.pedidoId);
  const incerto = await linhaDns(pedido.pedidoId);
  assert.equal(incerto.dns_incerto_recurso, 'dkim');
  assert.notEqual(incerto.dns_post_dkim_em, null);
  dns.postDkim = 'ok';

  await relogioFalso.dormir(30_000);
  await executar(pedido.pedidoId);

  assert.equal(quantas(R_DKIM_POST), 1, 'o POST com marca nunca se repete');
  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(linha.dkim_estado, 'configurado');
  assert.equal(linha.dns_incerto_em, null);
});

test('CIT-333 CA5: com o stub atrasando 200 ms, nenhuma conexão do job fica idle in transaction durante o HTTP (menos de 120 ms)', { tag: '@CIT-333', timeout: 60_000 }, async () => {
  const pedido = await semearAtivo();
  const pool = novoPool({ applicationName: 'cit333-ca5' });
  const dns = prepararDns();
  dns.atrasoMs = 200;
  comAtrasoNaPropriedade(200);
  let terminou = false;
  const execucao = executar(pedido.pedidoId, { handler: montarHandler({ pool, timeoutMs: 3000 }) }).finally(() => { terminou = true; });
  let amostras = 0;
  let maximoIdleEmTransacao = 0;

  while (!terminou) {
    const { rows: [linha] } = await banco.admin.query(
      `SELECT COALESCE(max(extract(epoch FROM clock_timestamp() - state_change) * 1000), 0)::int AS n
         FROM pg_stat_activity
        WHERE state LIKE 'idle in transaction%' AND application_name = 'cit333-ca5'`,
    );
    amostras += 1;
    maximoIdleEmTransacao = Math.max(maximoIdleEmTransacao, linha.n);
    await new Promise((resolver) => setTimeout(resolver, 20));
  }
  await execucao;

  assert.ok(amostras >= 5, `poucas amostras durante o HTTP: ${amostras}`);
  assert.ok(maximoIdleEmTransacao < 120, `conexão idle in transaction por ${maximoIdleEmTransacao} ms`);
  assert.equal((await linhaDns(pedido.pedidoId)).dns_estado, 'configurado');
});

// ---------------------------------------------------------------------------
// CA6: falha no DNS não desfaz o ativo e alerta uma vez
// ---------------------------------------------------------------------------

const CASOS_IRRECUPERAVEIS = [
  ['nao_autorizado na credencial', 'config_invalida', () => stub.definir('POST /auth/login', { status: 401 })],
  ['resposta_invalida no GET das entradas', 'resposta_invalida', () => stub.definir(R_ENTRADAS, { texto: true })],
  ['3 páginas (count acima de 1000) no GET das entradas', 'resposta_invalida', (dns) => { dns.count = 1500; }],
  ['4xx no POST default-entries', 'recusado', (dns) => { dns.postEntradas = 'erro400'; }],
  ['4xx no POST do DKIM', 'recusado', (dns) => { dns.postDkim = 'erro400'; }],
];

for (const [rotulo, codigo, preparar] of CASOS_IRRECUPERAVEIS) {
  test(`CIT-333 CA6: ${rotulo} marca dns_estado falha (${codigo}), mantém o pedido ativo e dá 1 alerta dns e 1 job_esgotado`, { tag: '@CIT-333', timeout: 60_000 }, async (t) => {
    const pedido = await semearAtivo();
    preparar(prepararDns());
    const reais = montarFilasReais(t);

    await reais.enfileirar(pedido.pedidoId);
    await esperarAte(() => reais.esgotados().length >= 1 && reais.deDns().length >= 1, 'alertas do job parado');
    await new Promise((resolver) => setTimeout(resolver, 200));

    assert.equal(await estadoDoPedido(pedido.pedidoId), 'ativo');
    const linha = await linhaDns(pedido.pedidoId);
    assert.equal(linha.dns_estado, 'falha');
    assert.equal(linha.dns_falha_motivo, codigo);
    assert.equal(reais.deDns().length, 1);
    assert.deepEqual(reais.deDns()[0], { tipo: 'dns', pedidoId: pedido.pedidoId, codigo });
    assert.equal(reais.esgotados().length, 1);
    for (const alerta of reais.alertas) {
      const texto = montarTextoAlerta(alerta);
      for (const proibido of ['exemplo-cliente', 'emailemnuvem', MARCADOR_CORPO]) {
        assert.ok(!texto.includes(proibido), `alerta contém ${proibido}`);
      }
    }
  });
}

test('CIT-333 CA6: count acima de 1000 lê no máximo 2 páginas e não escreve nada em /dns', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ count: 1500 });

  await esperarIrrecuperavel(pedido.pedidoId);

  assert.ok(quantas(R_ENTRADAS) <= 2, `páginas lidas: ${quantas(R_ENTRADAS)}`);
  assert.equal(escritasEmDns().length, 0);
});

test('CIT-333 CA6: 5xx em todas as tentativas (attempts=2) para em esgotado com o pedido ativo, 1 alerta dns e 1 job_esgotado', { tag: '@CIT-333', timeout: 60_000 }, async (t) => {
  const pedido = await semearAtivo();
  prepararDns();
  stub.definir(R_ENTRADAS, { status: 500 });
  const reais = montarFilasReais(t, { tentativas: 2, backoffMs: 50 });

  await reais.enfileirar(pedido.pedidoId);
  await esperarAte(() => reais.esgotados().length >= 1 && reais.deDns().length >= 1, 'esgotamento do job');
  await new Promise((resolver) => setTimeout(resolver, 200));

  assert.equal(await estadoDoPedido(pedido.pedidoId), 'ativo');
  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(linha.dns_estado, 'falha');
  assert.equal(linha.dns_falha_motivo, 'esgotado');
  assert.equal(reais.deDns().length, 1);
  assert.equal(reais.deDns()[0].codigo, 'esgotado');
  assert.equal(reais.esgotados().length, 1);
  assert.ok(quantas(R_ENTRADAS) >= 2, 'as duas tentativas chamaram a Skymail');
});

test('CIT-333 CA6: erro repetível antes da última tentativa não grava falha nem alerta', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();
  stub.definir(R_ENTRADAS, { status: 500 });

  await esperarRepetivel(pedido.pedidoId, { tentativa: { feita: 0, maxima: 2 } });

  assert.notEqual((await linhaDns(pedido.pedidoId))?.dns_estado, 'falha');
  assert.equal(alertasDe().length, 0);
});

test('CIT-333 CA6: erro repetível na última tentativa grava esgotado e enfileira o alerta antes de relançar', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();
  stub.definir(R_ENTRADAS, { status: 500 });

  await esperarRepetivel(pedido.pedidoId, { tentativa: { feita: 1, maxima: 2 } });

  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(linha.dns_estado, 'falha');
  assert.equal(linha.dns_falha_motivo, 'esgotado');
  assert.equal(await estadoDoPedido(pedido.pedidoId), 'ativo');
  const alertas = alertasDe('dns', pedido.pedidoId);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].data.codigo, 'esgotado');
});

test('CIT-333 CA6: trava ocupada na última tentativa com dns_estado ainda nulo grava esgotado e alerta, sem requisições', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  assert.equal(typeof await ctx.trava.adquirir(pedido.pedidoId, 60_000, 'dns'), 'string');

  await esperarRepetivel(pedido.pedidoId, { tentativa: { feita: 1, maxima: 2 } });

  assert.equal(stub.chamadas.length, 0);
  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(linha.dns_estado, 'falha');
  assert.equal(linha.dns_falha_motivo, 'esgotado');
  assert.equal(alertasDe('dns', pedido.pedidoId).length, 1);
});

for (const desfecho of ['configurado', 'aguardando_dns_externo', 'divergente']) {
  test(`CIT-333 CA6: trava ocupada na última tentativa com dns_estado ${desfecho} não grava falha e não alerta (CAS)`, { tag: '@CIT-333' }, async () => {
    const pedido = await semearAtivo();
    await banco.admin.query('UPDATE pedido_dominio SET dns_estado = $2 WHERE pedido_id = $1', [pedido.pedidoId, desfecho]);
    assert.equal(typeof await ctx.trava.adquirir(pedido.pedidoId, 60_000, 'dns'), 'string');

    await esperarRepetivel(pedido.pedidoId, { tentativa: { feita: 1, maxima: 2 } });

    assert.equal(stub.chamadas.length, 0);
    const linha = await linhaDns(pedido.pedidoId);
    assert.equal(linha.dns_estado, desfecho);
    assert.equal(linha.dns_falha_motivo, null);
    assert.equal(alertasDe('dns', pedido.pedidoId).length, 0);
    assert.equal(await estadoDoPedido(pedido.pedidoId), 'ativo');
  });
}

test('CIT-333 CA6: erro do Redis ao adquirir a trava na última tentativa para em esgotado com 1 alerta e sem requisições', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  const travaFora = {
    adquirir: async () => { throw Object.assign(new Error('redis fora do ar (teste)'), { name: 'ReplyError' }); },
    liberar: async () => { throw new Error('liberar não deveria ser chamado sem token'); },
  };

  await esperarRepetivel(pedido.pedidoId, { handler: montarHandler({ travaUsada: travaFora }), tentativa: { feita: 1, maxima: 2 } });

  assert.equal(stub.chamadas.length, 0);
  assert.equal((await linhaDns(pedido.pedidoId)).dns_falha_motivo, 'esgotado');
  assert.equal(alertasDe('dns', pedido.pedidoId).length, 1);
});

// ---------------------------------------------------------------------------
// CA7: redação
// ---------------------------------------------------------------------------

const TABELAS_COM_TEXTO = ['pedido_dominio', 'evento', 'skymail_chamada', 'auditoria', 'pedido', 'provisionamento_recurso', 'evento_processado'];

test('CIT-333 CA7: a chave privada do DKIM não aparece em nenhuma tabela do fluxo nem no log do job', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();

  await executar(pedido.pedidoId);

  assert.equal(quantas(R_DKIM_POST), 1, 'o POST do DKIM aconteceu (o stub devolveu a chave na resposta)');
  for (const tabela of TABELAS_COM_TEXTO) {
    const { rows: [linha] } = await banco.admin.query(`SELECT count(*)::int AS n FROM ${tabela} x WHERE position($1 in x::text) > 0`, [CHAVE_PRIVADA_DKIM]);
    assert.equal(linha.n, 0, `chave privada encontrada em ${tabela}`);
  }
  assert.ok(!captura.texto().includes(CHAVE_PRIVADA_DKIM), 'chave privada no log');
});

test('CIT-333 CA7: configurarDkim e consultarDkim do adaptador não devolvem a chave privada nem campo priv ou secret', { tag: '@CIT-333' }, async () => {
  prepararDns();
  const adaptador = criarAdaptador();

  const configurado = await adaptador.configurarDkim({ dominio: DOMINIO }, contexto('req-cit333'));
  const consultado = await adaptador.consultarDkim({ dominio: DOMINIO }, contexto('req-cit333'));

  for (const retorno of [configurado, consultado]) {
    const texto = JSON.stringify(retorno ?? null);
    assert.ok(!texto.includes(CHAVE_PRIVADA_DKIM), 'chave privada no retorno');
    assert.ok(!/priv|secret/i.test(texto), 'campo priv ou secret no retorno');
  }
  assert.equal(consultado.configurado, true);
  assert.equal(consultado.registro, REGISTRO_DKIM);
});

test('CIT-333 CA7: a chave privada e o corpo da Skymail não aparecem em job.data, failedReason, stacktrace, log nem alerta de um job que falhou no POST do DKIM', { tag: '@CIT-333', timeout: 60_000 }, async (t) => {
  const pedido = await semearAtivo();
  prepararDns({ postDkim: 'erro503' });
  const reais = montarFilasReais(t);
  const job = await reais.enfileirar(pedido.pedidoId);

  await esperarAte(async () => await job.getState() === 'failed', 'job falhar no POST do DKIM');
  await esperarAte(() => reais.deDns().length >= 1, 'alerta dns');

  const falhado = await reais.aux.filas.jobs.getJob(job.id);
  const bruto = JSON.stringify({
    data: falhado.data, failedReason: falhado.failedReason, stacktrace: falhado.stacktrace, opts: falhado.opts,
  });
  for (const proibido of [CHAVE_PRIVADA_DKIM, MARCADOR_CORPO]) {
    assert.ok(!bruto.includes(proibido), `${proibido} no job da fila`);
    assert.ok(!reais.aux.captura.texto().includes(proibido), `${proibido} no log do worker`);
    for (const alerta of reais.alertas) assert.ok(!JSON.stringify(alerta).includes(proibido), `${proibido} no alerta`);
  }
});

test('CIT-333 CA7: o log do job e o de chamadas não levam valores de registro DNS', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ divergente: true });
  stub.semearPropriedade({ dominio: DOMINIO, txt: stub.txtDe(DOMINIO) });

  await executar(pedido.pedidoId);

  const texto = captura.texto();
  for (const valor of [MX_OUTRO, SPF_OUTRO, 'v=spf1', 'v=DMARC1', REGISTRO_DKIM, TXT_POSSE, 'TXT-STUB', ...NS]) {
    assert.ok(!texto.includes(valor), `valor de registro DNS no log: ${valor}`);
  }
  const { rows: [linha] } = await banco.admin.query(
    "SELECT count(*)::int AS n FROM skymail_chamada x WHERE x.id > $1 AND (position($2 in x::text) > 0 OR position($3 in x::text) > 0)",
    [chamadasAntes, MX_OUTRO, 'v=spf1'],
  );
  assert.equal(linha.n, 0, 'valor de registro no log de chamadas');
});

test('CIT-333 CA7: o log de chamadas registra as 4 operações novas com rota modelo sem o domínio em claro', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();

  await executar(pedido.pedidoId);

  const linhas = await logDeChamadas();
  for (const rotulo of ROTULOS_NOVOS) {
    assert.ok(linhas.some((l) => l.rota_modelo === rotulo), `rota modelo ${rotulo} no log`);
  }
  for (const operacao of OPERACOES_NOVAS) {
    assert.ok(linhas.some((l) => l.operacao === operacao), `operação ${operacao} no log`);
  }
  for (const linha of linhas) {
    assert.ok(!linha.rota_modelo.includes('exemplo-cliente'), `rota_modelo com o domínio: ${linha.rota_modelo}`);
  }
  for (const linha of linhas.filter((l) => OPERACOES_NOVAS.includes(l.operacao))) {
    assert.equal(linha.recurso_tipo, 'dominio');
  }
});

// ---------------------------------------------------------------------------
// CA8: instruções e evento
// ---------------------------------------------------------------------------

test('CIT-333 CA8: dns_instrucoes só tem as chaves do contrato e cada registro só tipo, nome, valor e prioridade', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();

  await executar(pedido.pedidoId);

  const { dns_instrucoes: instrucoes } = await linhaDns(pedido.pedidoId);
  assert.deepEqual(Object.keys(instrucoes).sort(), ['registros', 'ns', 'origem'].sort());
  assert.ok(Array.isArray(instrucoes.registros) && instrucoes.registros.length > 0);
  for (const registro of instrucoes.registros) {
    assert.ok(Object.keys(registro).every((chave) => ['tipo', 'nome', 'valor', 'prioridade'].includes(chave)), `chaves: ${Object.keys(registro)}`);
    assert.equal(typeof registro.tipo, 'string');
    assert.equal(typeof registro.nome, 'string');
    assert.equal(typeof registro.valor, 'string');
  }
});

test('CIT-333 CA8: o evento dns_processado leva exatamente pedidoId, dominioItemId, estado e dkim, sem domínio nem registro', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();

  await executar(pedido.pedidoId);

  const [evento, ...resto] = await eventosDns(pedido.pedidoId);
  assert.equal(resto.length, 0);
  assert.equal(evento.chave_idempotencia, `dns_processado-${pedido.pedidoId}`);
  assert.equal(evento.agregado_tipo, 'pedido');
  assert.deepEqual(evento.payload, {
    pedidoId: pedido.pedidoId, dominioItemId: pedido.dominioItemId, estado: 'configurado', dkim: 'configurado',
  });
  const texto = JSON.stringify(evento.payload);
  assert.ok(!texto.includes('exemplo-cliente'));
  assert.ok(!texto.includes('v=DKIM1'));
});

test('CIT-333 CA8: sem zona o evento sai com estado aguardando_dns_externo', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ zona: false });

  await executar(pedido.pedidoId);

  const [evento] = await eventosDns(pedido.pedidoId);
  assert.deepEqual(evento.payload, {
    pedidoId: pedido.pedidoId, dominioItemId: pedido.dominioItemId, estado: 'aguardando_dns_externo', dkim: 'configurado',
  });
});

test('CIT-333 CA8: zona divergente emite o evento com estado divergente', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ divergente: true });

  await executar(pedido.pedidoId);

  const [evento] = await eventosDns(pedido.pedidoId);
  assert.equal(evento.payload.estado, 'divergente');
});

test('CIT-333 CA8: reexecução depois do desfecho não faz requisição nem emite evento novo', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns();
  await executar(pedido.pedidoId);
  const antes = stub.chamadas.length;

  await executar(pedido.pedidoId);

  assert.equal(stub.chamadas.length, antes, '0 requisições (nenhum POST)');
  assert.equal(quantas(R_PADRAO), 1);
  assert.equal((await eventosDns(pedido.pedidoId)).length, 1);
});

test('CIT-333 CA8: com o DKIM pendente no primeiro desfecho, a reexecução acompanha o GET sem POST e não emite evento novo', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  const dns = prepararDns({ dkimAposPost: 'ausente' });
  await executar(pedido.pedidoId);
  assert.equal((await linhaDns(pedido.pedidoId)).dkim_estado, 'pendente');
  assert.equal((await eventosDns(pedido.pedidoId))[0].payload.dkim, 'pendente');
  dns.dkim = 'configurado';

  await executar(pedido.pedidoId);

  assert.equal(quantas(R_DKIM_POST), 1, 'o POST com marca não se repete');
  assert.equal(quantas(R_PADRAO), 1);
  assert.equal((await linhaDns(pedido.pedidoId)).dkim_estado, 'configurado');
  assert.equal((await eventosDns(pedido.pedidoId)).length, 1, 'evento só no primeiro desfecho');
});

test('CIT-333 CA8: dns_processado está no vocabulário de eventos e no anexo como primeiro desfecho, e conta_ativada aponta para ele', { tag: '@CIT-333' }, async () => {
  assert.ok(NOMES_EVENTOS.includes('dns_processado'));
  const anexo = await readFile(new URL('../../docs/adr/anexos/eventos-de-dominio.md', import.meta.url), 'utf8');
  const linhaDoEvento = anexo.split('\n').find((linha) => linha.startsWith('| `dns_processado`'));
  assert.ok(linhaDoEvento, 'linha de dns_processado no anexo');
  assert.match(linhaDoEvento, /primeiro desfecho/);
  const linhaContaAtivada = anexo.split('\n').find((linha) => linha.startsWith('| `conta_ativada`'));
  assert.ok(linhaContaAtivada.includes('dns_processado'), 'a linha de conta_ativada aponta para dns_processado');
});

// ---------------------------------------------------------------------------
// CA9: elegibilidade e flag
// ---------------------------------------------------------------------------

for (const estado of ['falha_no_provisionamento', 'pago']) {
  test(`CIT-333 CA9: pedido ${estado} não faz requisições e não escreve nada`, { tag: '@CIT-333' }, async () => {
    const pedido = await semearAtivo({ estado });
    prepararDns();

    await executar(pedido.pedidoId);

    assert.equal(stub.chamadas.length, 0, 'nenhuma requisição, nem login');
    const linha = await linhaDns(pedido.pedidoId);
    assert.equal(linha.dns_estado, null);
    assert.equal(linha.dns_falha_motivo, null);
    assert.equal(linha.dns_tentado_em, null);
    assert.equal((await eventosDns(pedido.pedidoId)).length, 0);
    assert.equal(alertasDe().length, 0);
    assert.equal(await estadoDoPedido(pedido.pedidoId), estado);
  });
}

for (const [rotulo, reserva] of [
  ['sem reserva do domínio', 'nenhuma'],
  ['com a reserva do domínio em nome de outro pedido', 'outro_pedido'],
  ['com a reserva sem post_enviado_em', 'sem_post'],
]) {
  test(`CIT-333 CA9: pedido ativo ${rotulo} vai a inelegivel com 0 requisições e 1 alerta dns`, { tag: '@CIT-333' }, async () => {
    const pedido = await semearAtivo({ reserva });
    prepararDns();

    await esperarIrrecuperavel(pedido.pedidoId);

    assert.equal(stub.chamadas.length, 0, 'nenhuma requisição, nem login');
    const linha = await linhaDns(pedido.pedidoId);
    assert.equal(linha.dns_estado, 'falha');
    assert.equal(linha.dns_falha_motivo, 'inelegivel');
    const alertas = alertasDe('dns', pedido.pedidoId);
    assert.equal(alertas.length, 1);
    assert.equal(alertas[0].data.codigo, 'inelegivel');
    assert.equal(await estadoDoPedido(pedido.pedidoId), 'ativo');
  });
}

test('CIT-333 CA9: o texto do alerta dns inelegivel leva o código e não o domínio', { tag: '@CIT-333' }, () => {
  const texto = montarTextoAlerta({ tipo: 'dns', pedidoId: '00000000-0000-4000-8000-000000000333', codigo: 'inelegivel' });

  assert.match(texto, /inelegivel/);
  assert.ok(!texto.includes('exemplo-cliente'));
});

test('CIT-333 CA9: zona que já tem as entradas da Skymail e sem marca não recebe default-entries e termina configurado pela leitura', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  const entrada = (type, value, extras = {}) => ({ id: `${type.length}${extras.n ?? 0}`.padStart(32, 'f'), name: DOMINIO, type, value, ttl: 3600, ...extras });
  prepararDns({
    entradas: [
      entrada('MX', MX_PADRAO, { priority: 10, n: 1 }),
      entrada('TXT', SPF_PADRAO, { n: 2 }),
      ...NS.map((servidor, i) => entrada('NS', servidor, { n: 3 + i })),
    ],
  });

  await executar(pedido.pedidoId);

  assert.equal(quantas(R_PADRAO), 0);
  assert.equal((await linhaDns(pedido.pedidoId)).dns_estado, 'configurado');
});

test('CIT-333 CA9: CITMAIL_DNS_HABILITADO com a flag do serviço de e-mail desligada falha na carga da config citando o nome da variável', { tag: '@CIT-333' }, () => {
  assert.throws(
    () => carregarConfigWorker(ambienteSkymail(stub.baseUrl, { CITMAIL_SERVICO_EMAIL_HABILITADO: 'false', CITMAIL_DNS_HABILITADO: 'true' })),
    (erro) => erro.message.includes('CITMAIL_DNS_HABILITADO'),
  );
});

test('CIT-333 CA9: com a flag do DNS desligada e a do serviço de e-mail ligada a config carrega normalmente', { tag: '@CIT-333' }, () => {
  assert.doesNotThrow(() => configDeTeste({ CITMAIL_DNS_HABILITADO: 'false' }));
});

test('CIT-333 CA9: com a flag do DNS desligada o registro de consumidores não tem dns_dominio, mesmo com a da 68 ligada', { tag: '@CIT-333' }, () => {
  for (const painelHabilitado of [false, true]) {
    const registro = consumidoresDoAmbiente({ painelHabilitado, filas, servicoEmailHabilitado: true, dnsHabilitado: false });
    assert.deepEqual(Object.keys(registro).filter((nome) => nome.startsWith('dns')), []);
  }
});

test('CIT-333 CA9: com a flag do DNS ligada o registro tem dns_dominio assinando conta_ativada', { tag: '@CIT-333' }, () => {
  const registro = consumidoresDoAmbiente({ painelHabilitado: false, filas, servicoEmailHabilitado: true, dnsHabilitado: true });

  assert.ok(registro.dns_dominio, 'consumidor dns_dominio');
  assert.deepEqual(registro.dns_dominio.eventos, ['conta_ativada']);
});

async function emitirContaAtivada(pedido) {
  const cliente = await banco.admin.connect();
  try {
    const { id } = await registrarEvento(cliente, {
      nome: 'conta_ativada',
      agregado: { tipo: 'pedido', id: pedido.pedidoId },
      chaveIdempotencia: `conta_ativada-${pedido.pedidoId}`,
      payload: {
        pedidoId: pedido.pedidoId, clienteId: pedido.clienteId, dominio: DOMINIO, caixaTitular: `contato@${DOMINIO}`, plano: '50gb',
        licencasANomear: { '5gb': 2, '25gb': 0, '50gb': 0 }, dns: { ns: NS, dkim: 'pendente' },
      },
      requestId: 'req-ficticio-cit333',
    });
    return id;
  } finally {
    cliente.release();
  }
}

test('CIT-333 CA9: com a flag do DNS ligada, conta_ativada enfileira configurar_dns com jobId dns-<pedidoId> e só o pedidoId', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  const eventoId = await emitirContaAtivada(pedido);
  const registro = criarConsumidoresDns({ filas });

  await processarEvento({ pool: banco.app, consumidor: 'dns_dominio', tratar: registro.dns_dominio.tratar, log }, { eventoId });

  assert.equal(filas.estado.jobs.length, 1);
  assert.equal(filas.estado.jobs[0].name, JOB_DNS);
  assert.deepEqual(filas.estado.jobs[0].data, { pedidoId: pedido.pedidoId });
  assert.equal(filas.estado.jobs[0].opts.jobId, `dns-${pedido.pedidoId}`);
  assert.equal(stub.chamadas.length, 0, 'o consumidor não chama a Skymail');
});

test('CIT-333 CA9: com a flag do DNS desligada, conta_ativada não gera job nem marca em evento_processado para o DNS', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  const eventoId = await emitirContaAtivada(pedido);
  const registro = consumidoresDoAmbiente({ painelHabilitado: false, filas, servicoEmailHabilitado: true, dnsHabilitado: false });
  for (const [consumidor, definicao] of Object.entries(registro)) {
    if (definicao.eventos.includes('conta_ativada') && consumidor.startsWith('dns')) {
      await processarEvento({ pool: banco.app, consumidor, tratar: definicao.tratar, log }, { eventoId });
    }
  }

  assert.equal(filas.estado.jobs.length, 0);
  const marcas = (await banco.admin.query("SELECT count(*)::int AS n FROM evento_processado WHERE consumidor LIKE 'dns%'")).rows[0].n;
  assert.equal(marcas, 0);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-333 CA9: o escopo dns da trava adquire e libera a própria trava', { tag: '@CIT-333' }, async () => {
  const token = await ctx.trava.adquirir('id-ficticio', 10_000, 'dns');

  assert.equal(typeof token, 'string');
  assert.equal(await ctx.trava.adquirir('id-ficticio', 10_000, 'dns'), null, 'segunda aquisição recusada');
  assert.equal(await ctx.trava.liberar('id-ficticio', token, 'dns'), true);
});

// ---------------------------------------------------------------------------
// CA10: divergência na zona
// ---------------------------------------------------------------------------

test('CIT-333 CA10: zona com MX e SPF de outro provedor recebe 1 default-entries (force=false) e termina divergente com as duas versões lidas', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ divergente: true });

  await executar(pedido.pedidoId);

  const [padrao, ...resto] = chamadasDe(R_PADRAO);
  assert.equal(resto.length, 0);
  assert.equal(padrao.corpo.force, 'false');
  const linha = await linhaDns(pedido.pedidoId);
  assert.equal(linha.dns_estado, 'divergente');
  assert.equal(linha.dns_instrucoes.origem, 'zona');
  assert.ok(registroDe(linha.dns_instrucoes, 'MX', (v) => v === MX_OUTRO), 'MX do outro provedor lido');
  assert.ok(registroDe(linha.dns_instrucoes, 'TXT', (v) => v === SPF_OUTRO), 'SPF do outro provedor lido');
  assert.equal(await estadoDoPedido(pedido.pedidoId), 'ativo');
});

test('CIT-333 CA10: zona divergente gera 1 alerta dns dns_divergente por execução que grava o estado', { tag: '@CIT-333' }, async () => {
  const pedido = await semearAtivo();
  prepararDns({ divergente: true });

  await executar(pedido.pedidoId);

  const alertas = alertasDe('dns', pedido.pedidoId);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].data.codigo, 'dns_divergente');
});
