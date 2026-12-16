// CIT-74 CA3 a CA11 (CA1 e CA2 ficam em outros arquivos): verificação de DNS do domínio (job `verificar_dns`, laço,
// rotas `GET /api/painel/dns` e `POST /api/painel/dns/verificar`, alerta deduplicado, evento `dominio_verificado`).
// Resolvedor falso injetado (nunca DNS real), relógio injetado (T0), banco temporário migrado (papel da aplicação),
// trava real no Redis de teste, filas falsas e stub HTTP da Skymail. Só dados fictícios.
//
// SUPOSIÇÕES DE API (plano `.omc/plans/CIT-74.md`; ajustar aqui quando o código de produção fechar):
// 1. `src/dns/job-verificacao.js` exporta `JOB_VERIFICAR_DNS = 'verificar_dns'` e `criarHandlerVerificacaoDns({ pool,
//    adaptador, trava, filas, log, relogio, config, resolvedor })` → `async ({ log, tentativa: { feita, maxima }, jobId },
//    { dominioItemId })`. `relogio()` devolve ms. Irrecuperável = `UnrecoverableError` com `code` (ou `message`)
//    `config_invalida`; repetível = outro erro; trava ocupada = erro repetível com `trava_ocupada` no `code`/`message`.
//    A trava é `trava.adquirir(pedidoId, ttlMs, 'dns')`; ttl = `2 * orcamentoChamadaMs(config) + orcamentoResolvedorMs +
//    PIOR_CASO_BANCO_MS`. Última tentativa = `{ feita: 1, maxima: 2 }` (mesma convenção da 333). A marca de início
//    (`ultima_em`/`proxima_em`) é gravada fora da UPDATE de `dns_verificacao_resultado` (usado para simular falha depois
//    das consultas).
// 2. `src/dns/resolvedor.js` exporta `orcamentoResolvedorMs` (20 000). O resolvedor injetado é `{ mx(nome), txt(nome),
//    ns(nome) }`: `mx` → `[{ exchange, priority }]`, `txt` → `string[]` (pedaços já juntados), `ns` → `string[]`. Erros
//    são `Error` com `code` `'ausente'` ou `'indeterminado'` (a classificação do código original é do CA2).
// 3. `src/dns/laco-verificacao.js` exporta `executarCicloVerificacaoDns({ pool, filas, log, agora = () => new Date(),
//    lote })` (molde de `executarCicloDominio`): SELECT de vencidos `ORDER BY dns_verificacao_proxima_em NULLS FIRST
//    LIMIT 50` e `filas.jobs.addBulk([{ name: 'verificar_dns', data: { dominioItemId }, opts: { jobId:
//    'verificar-dns-<id>', ... } }])`. `LOTE_VERIFICACAO_DNS` não é importado: o limite 50 é afirmado por valor.
// 4. App: `construirApp(config, { pool, logStream, painel: { sessoes, limitador, trava, filas, agora, resolvedor } })`
//    com `config.dnsVerificacaoHabilitado`; `painel.agora()` devolve ms; `painel.resolvedor` é o resolvedor falso.
//    `filas.jobs.add(nome, data, opts)` e `filas.jobs.getJob(jobId)` (job com `getState()` → `'active'`).
// 5. Colunas (migração `1796600000000`): `dns_verificado_em`, `dns_verificacao_iniciada_em`, `_ultima_em`, `_proxima_em`,
//    `_solicitada_em`, `dns_verificacao_resultado`, `dns_verificacao_registros` (`[{ tipo, nome, valor, status,
//    obrigatorio }]`), `dns_alerta_estado`. Evento `dominio_verificado`: `agregado_tipo='pedido'`, chave
//    `dominio_verificado-<dominioItemId>`, payload `{ pedidoId, dominioItemId, verificadoEm: <ISO> }`.
// 6. Alerta: `filas.alertas.add('dns', { tipo: 'dns', pedidoId, codigo }, { jobId })` com `codigo` em `dns_divergente`,
//    `dns_regressao`, `dns_nao_verificado`, `verificacao_falha`. A reversão após `add` rejeitado usa CAS.
// 7. Config do worker: `config.dnsVerificacaoHabilitado`; `CITMAIL_DNS_VERIFICACAO_HABILITADO=true` sem
//    `CITMAIL_DNS_HABILITADO` lança na carga. A montagem do worker é coberta por `montarVerificacaoDns` (handler e
//    laço só com a flag) e `iniciarVerificacaoDns` (agendamento e `close`); o `worker.js` em si só sobe como
//    processo, e `carregarConfig` da API não é coberta aqui (a flag lida na API é exercitada pelas rotas 404).
// 8. Sem registro de `registros` para NS: o status do NS só é afirmado pelo resultado (`pendente`), não por linha
//    (desde a CIT-345, o item `NS` gravado é coberto pelos testes `@CIT-345` no fim do arquivo).
import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { UnrecoverableError } from 'bullmq';
import { construirApp } from '../src/app.js';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { carregarConfigWorker } from '../src/config.js';
import { buscarVencidosVerificacao, lerDominioParaVerificacao } from '../src/dns/repositorio.js';
import { criarHandlerDns } from '../src/dns/job.js';
import { JOB_VERIFICAR_DNS, criarHandlerVerificacaoDns } from '../src/dns/job-verificacao.js';
import { executarCicloVerificacaoDns, iniciarVerificacaoDns, montarVerificacaoDns } from '../src/dns/laco-verificacao.js';
import { LIMITES } from '../src/limite/limitador.js';
import { orcamentoResolvedorMs } from '../src/dns/resolvedor.js';
import { criarLogger } from '../src/log.js';
import { hmacRecurso } from '../src/provisionamento/repositorio.js';
import { orcamentoChamadaMs, PIOR_CASO_BANCO_MS } from '../src/provisionamento/job.js';
import { criarAdaptadorSkymail } from '../src/skymail/index.js';
import {
  criarCapturaDeLog, criarConfigTeste, criarSessoesTeste, semearContaPainel,
} from './auxiliares.js';
import { ambienteSkymail } from './skymail-fixtures.js';
import { criarStubSkymail } from './stub-skymail.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-74' };
const DOMINIO = 'exemplo-cliente.com.br';
const CLIENT_ID = '9001';
const CHAVE_PRIVADA = Buffer.from('CHAVE-MARCADOR-32-bytes-de-teste!').toString('base64');
const REGISTRO_DKIM = 'v=DKIM1; k=rsa; p=CHAVE-PUBLICA-STUB';
const MX_PADRAO = 'mx-ha.emailemnuvem.com.br';
const MX_ALHEIO = 'mx.outro.com';
const MX_SO_NO_DNS = 'mx-lido-no-dns.exemplo-publico.net';
const SPF_PADRAO = 'v=spf1 include:spf.emailemnuvem.com.br -all';
const DMARC_PADRAO = 'v=DMARC1; p=none;';
const TXT_POSSE = `sky-domain-verification=TXT-STUB-${DOMINIO}`;
const NOME_DKIM = `skymail._domainkey.${DOMINIO}`;
const NOME_DMARC = `_dmarc.${DOMINIO}`;
const NS = ['ns1.emailemnuvem.com.br', 'ns2.emailemnuvem.com.br', 'ns3.emailemnuvem.com.br'];
const MOTIVO_VALIDO = 'esgotado';
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const HORA = 3_600_000;
const DIA = 24 * HORA;
const ORIGEM = 'http://localhost:4200';
const NOME_COOKIE = '__Host-citmail_sessao';
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /;
const SENHA = 'Senha-de-teste-123';
const R_DKIM_GET = 'GET /smtp-out/dkim/{d}/skymail';
const R_ENTRADAS = 'GET /dns/{d}/entry';
const R_PADRAO = 'POST /dns/{d}/entry/default-entries';
const AMBIENTE = {
  CITMAIL_SERVICO_EMAIL_CLIENT_ID: CLIENT_ID,
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB: '101',
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_25GB: '102',
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_50GB: '103',
  FILA_BACKOFF_MS: '30000',
  CITMAIL_DNS_HABILITADO: 'true',
  CITMAIL_DNS_VERIFICACAO_HABILITADO: 'true',
};

let banco;
let stub;
let ctx;
let relogio;
let captura;
let log;
let filas;
let chamadasAntes;
let sequencia = 0;
const apps = [];

function criarRelogio(inicio) {
  let agora = inicio;
  return {
    relogio: () => agora,
    agora: () => agora,
    definir(ms) { agora = ms; },
    avancar(ms) { agora += ms; },
    dormir: async (ms) => { agora += ms; },
  };
}

before(async () => {
  relogio = criarRelogio(T0);
  banco = await criarBancoWebhook();
  stub = await criarStubSkymail({ chavePrivada: CHAVE_PRIVADA });
  ctx = criarSessoesTeste({ agora: () => relogio.agora() });
  await ctx.pronta();
});

after(async () => {
  await ctx?.fechar();
  await stub?.fechar();
  await banco?.fechar();
});

beforeEach(async () => {
  await ctx.limparTravas();
  await ctx.limparLimites();
  stub.limpar();
  // `skymail_chamada` é só de inclusão (TRUNCATE dispara P0001): conta-se o delta a partir deste id.
  chamadasAntes = (await banco.admin.query('SELECT COALESCE(max(id), 0) AS id FROM skymail_chamada')).rows[0].id;
  await banco.limpar();
  relogio = criarRelogio(T0);
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'debug', stream: captura.stream });
  filas = criarFilasFalsas();
});

afterEach(async () => {
  while (apps.length > 0) await apps.pop().close();
});

// ---------------------------------------------------------------------------
// Auxiliares
// ---------------------------------------------------------------------------

/** Filas falsas: `jobs.add/addBulk/getJob` e `alertas.add`. Não deduplicam: a deduplicação deve ser do banco. */
function criarFilasFalsas() {
  const estado = { jobs: [], alertas: [], ativos: new Set(), jobsFora: false, alertasFora: null };
  return {
    estado,
    jobs: {
      add: async (name, data, opts) => {
        if (estado.jobsFora) throw new Error('fila fora');
        estado.jobs.push({ name, data, opts });
      },
      addBulk: async (itens) => {
        if (estado.jobsFora) throw new Error('fila fora');
        for (const item of itens) estado.jobs.push({ name: item.name, data: item.data, opts: item.opts });
      },
      getJob: async (jobId) => (estado.ativos.has(jobId) ? { id: jobId, getState: async () => 'active', isActive: async () => true } : undefined),
    },
    alertas: {
      add: async (name, data, opts) => {
        if (estado.alertasFora) await estado.alertasFora();
        estado.alertas.push({ name, data, opts });
      },
    },
  };
}

const alertasDe = (codigo, pedidoId) => filas.estado.alertas
  .filter((a) => a.data?.tipo === 'dns' && (codigo === undefined || a.data.codigo === codigo)
    && (pedidoId === undefined || a.data.pedidoId === pedidoId));
const jobsVerificar = () => filas.estado.jobs.filter((j) => j.name === JOB_VERIFICAR_DNS);

function erroDns(codigoOriginal) {
  const classe = ['ENODATA', 'ENOTFOUND'].includes(codigoOriginal) ? 'ausente' : 'indeterminado';
  const erro = new Error('falha de resolução');
  erro.code = classe;
  erro.causa = { code: codigoOriginal };
  return erro;
}

/** Tabela padrão: tudo publicado corretamente. Valor `{ erro: 'ETIMEOUT' }` programa o erro da consulta. */
function tabelaPadrao() {
  return {
    [`MX ${DOMINIO}`]: [{ exchange: MX_PADRAO, priority: 10 }],
    [`TXT ${DOMINIO}`]: [SPF_PADRAO],
    [`TXT ${NOME_DKIM}`]: [REGISTRO_DKIM],
    [`TXT ${NOME_DMARC}`]: [DMARC_PADRAO],
    [`NS ${DOMINIO}`]: [...NS],
  };
}

function criarResolvedorFalso(sobrescritas = {}, { atrasoMs = 0 } = {}) {
  const resolvedor = { tabela: { ...tabelaPadrao(), ...sobrescritas }, chamadas: [] };
  const consultar = (tipo) => async (nome) => {
    resolvedor.chamadas.push(`${tipo} ${nome}`);
    if (atrasoMs > 0) await new Promise((resolver) => setTimeout(resolver, atrasoMs));
    const valor = resolvedor.tabela[`${tipo} ${nome}`];
    if (valor === undefined) throw erroDns('ENODATA');
    if (valor.erro) throw erroDns(valor.erro);
    return valor;
  };
  resolvedor.mx = consultar('MX');
  resolvedor.txt = consultar('TXT');
  resolvedor.ns = consultar('NS');
  return resolvedor;
}

const publicar = (resolvedor, chave, valor) => { resolvedor.tabela[chave] = valor; };
const remover = (resolvedor, chave) => { delete resolvedor.tabela[chave]; };

function instrucoesPadrao({
  dkim = true, ns = true, posse = true, extras = [], mx = MX_PADRAO,
} = {}) {
  return {
    ...(ns ? { ns: [...NS] } : {}),
    registros: [
      { tipo: 'MX', nome: DOMINIO, valor: mx, prioridade: 10 },
      { tipo: 'TXT', nome: DOMINIO, valor: SPF_PADRAO },
      ...(dkim ? [{ tipo: 'TXT', nome: NOME_DKIM, valor: REGISTRO_DKIM }] : []),
      { tipo: 'TXT', nome: NOME_DMARC, valor: DMARC_PADRAO },
      ...(posse ? [{ tipo: 'TXT', nome: DOMINIO, valor: TXT_POSSE }] : []),
      ...extras,
    ],
    origem: 'zona',
  };
}

function configDeTeste(extras = {}) {
  return carregarConfigWorker(ambienteSkymail(stub.baseUrl, { ...AMBIENTE, ...extras }));
}

// O timeout do adaptador fica bem acima de qualquer atraso do stub.
function criarAdaptador(pool = banco.app) {
  const config = { ...configDeTeste(), skymailTimeoutMs: 2000, skymailIntervaloMs: 0 };
  return criarAdaptadorSkymail(config, { pool, relogio: relogio.relogio, dormir: relogio.dormir });
}

function montarHandler({
  resolvedor, pool = banco.app, trava = ctx.trava, filasUsadas = filas, relogioHandler = relogio.relogio,
} = {}) {
  return criarHandlerVerificacaoDns({
    pool, adaptador: criarAdaptador(pool), trava, filas: filasUsadas, log, relogio: relogioHandler, config: configDeTeste(), resolvedor,
  });
}

/** Handler novo (cliente Skymail novo, sem token) a cada execução. */
function verificar(dominioItemId, { resolvedor, tentativa = { feita: 0, maxima: 2 }, ...opcoes } = {}) {
  return montarHandler({ resolvedor, ...opcoes })({ log, tentativa, jobId: `verificar-dns-${dominioItemId}` }, { dominioItemId });
}

async function rejeicaoDe(promessa) {
  try {
    await promessa;
  } catch (erro) {
    return erro;
  }
  throw new Error('o job deveria rejeitar');
}

const codigoDe = (erro) => String(erro?.code ?? erro?.message);

const dataDe = (ms) => (ms === null ? null : new Date(ms));

/**
 * Pedido `ativo` com domínio principal existente e desfecho da 333 gravado. Instantes em ms (ou null).
 * `reserva: true` insere a reserva do domínio (necessária só ao `configurar_dns` real).
 */
async function semear({
  clienteId, dominio = DOMINIO, estadoPedido = 'ativo', dnsEstado = 'configurado', dkim = 'configurado',
  instrucoes = instrucoesPadrao(), iniciadaEm = null, proximaEm = null, verificadoEm = null, alertaEstado = null,
  motivo = null, reserva = false, tipo = 'existente',
} = {}) {
  sequencia += 1;
  const pedido = await semearPedido(banco.admin, {
    estado: estadoPedido, clienteId, dominios: [{ nome: dominio, tipo, papel: 'principal' }],
    assinaturas: { contas: `sub_ficticio_ver_${sequencia}` },
  });
  const dominioItemId = (await banco.admin.query('SELECT id FROM pedido_dominio WHERE pedido_id = $1', [pedido.pedidoId])).rows[0].id;
  await banco.admin.query(
    `UPDATE pedido_dominio
        SET dns_estado = $2, dkim_estado = $3, dns_instrucoes = $4::jsonb, dns_falha_motivo = $9,
            dns_verificacao_iniciada_em = $5::timestamptz, dns_verificacao_proxima_em = $6::timestamptz,
            dns_verificado_em = $7::timestamptz, dns_alerta_estado = $8
      WHERE id = $1`,
    [dominioItemId, dnsEstado, dnsEstado === null ? null : dkim, instrucoes === null ? null : JSON.stringify(instrucoes),
      dataDe(iniciadaEm), dataDe(proximaEm), dataDe(verificadoEm), alertaEstado, motivo ?? (dnsEstado === 'falha' ? MOTIVO_VALIDO : null)],
  );
  if (reserva) {
    await banco.admin.query(
      `INSERT INTO provisionamento_recurso (recurso_hmac, tipo, pedido_id, post_enviado_em) VALUES ($1, 'dominio', $2, now())`,
      [hmacRecurso(dominio, configDeTeste().skymailLogSegredo), pedido.pedidoId],
    );
  }
  return { ...pedido, dominioItemId };
}

async function linha(dominioItemId) {
  const { rows: [l] } = await banco.admin.query(
    `SELECT dns_estado, dkim_estado, dns_instrucoes, dns_verificado_em, dns_verificacao_iniciada_em, dns_verificacao_ultima_em,
            dns_verificacao_proxima_em, dns_verificacao_solicitada_em, dns_verificacao_resultado, dns_verificacao_registros,
            dns_alerta_estado
       FROM pedido_dominio WHERE id = $1`,
    [dominioItemId],
  );
  return l;
}

const ms = (valor) => (valor === null ? null : valor.getTime());

async function eventosVerificado(pedidoId) {
  return (await banco.admin.query(
    "SELECT payload, chave_idempotencia, agregado_tipo FROM evento WHERE nome = 'dominio_verificado' AND payload->>'pedidoId' = $1",
    [pedidoId],
  )).rows;
}

const totalEventos = async () => Number((await banco.admin.query("SELECT count(*) AS n FROM evento WHERE nome = 'dominio_verificado'")).rows[0].n);

async function operacoesDeChamada() {
  return (await banco.admin.query('SELECT operacao FROM skymail_chamada WHERE id > $1 ORDER BY id', [chamadasAntes])).rows.map((r) => r.operacao);
}

const statusDe = (registros, tipo, nome, valor) => registros.find((r) => r.tipo === tipo && r.nome === nome && r.valor === valor)?.status;

/** Lê o resultado e os registros gravados depois de uma verificação. */
async function resultadoDe(dominioItemId) {
  const l = await linha(dominioItemId);
  return { ...l, registros: l.dns_verificacao_registros ?? [] };
}

// --- painel ---------------------------------------------------------------

function appPainel({ dnsVerificacaoHabilitado = true, painelHabilitado = true, resolvedor = criarResolvedorFalso(), filasUsadas = filas } = {}) {
  const capturaApp = criarCapturaDeLog();
  const app = construirApp(
    criarConfigTeste({
      databaseUrl: banco.url, corsOrigens: [ORIGEM], painelOrigens: [ORIGEM], painelHabilitado, dnsVerificacaoHabilitado,
    }),
    {
      pool: banco.app,
      logStream: capturaApp.stream,
      painel: {
        sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava, filas: filasUsadas, agora: relogio.agora, resolvedor,
      },
    },
  );
  apps.push(app);
  return { app, resolvedor };
}

async function contaComSessao(app, prefixo = 'titular') {
  sequencia += 1;
  const email = `${prefixo}-${sequencia}@exemplo.com.br`;
  const conta = await semearContaPainel(banco.admin, { email, senha: SENHA });
  const resposta = await app.inject({ method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM }, payload: { email, senha: SENHA } });
  assert.equal(resposta.statusCode, 204, resposta.body);
  return { ...conta, cookie: COOKIE.exec(resposta.headers['set-cookie'])[1] };
}

const obterDns = (app, cookie, url = '/api/painel/dns') => app.inject({
  method: 'GET', url, ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}),
});

const pedirVerificacao = (app, cookie, { origin = ORIGEM, payload = {} } = {}) => app.inject({
  method: 'POST',
  url: '/api/painel/dns/verificar',
  ...(cookie ? { cookies: { [NOME_COOKIE]: cookie } } : {}),
  headers: { ...(origin ? { origin } : {}), 'content-type': 'application/json' },
  payload: JSON.stringify(payload),
});

async function dnsOk(app, cookie) {
  const resposta = await obterDns(app, cookie);
  assert.equal(resposta.statusCode, 200, resposta.body);
  return resposta.json();
}

// ---------------------------------------------------------------------------
// CA3: GET /api/painel/dns
// ---------------------------------------------------------------------------

test('CIT-74 CA3: devolve 401 sem sessão', TAG, async () => {
  const { app } = appPainel();
  assert.equal((await obterDns(app)).statusCode, 401);
});

test('CIT-74 CA3: devolve 400 com qualquer query', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId });
  assert.equal((await obterDns(app, cookie, '/api/painel/dns?x=1')).statusCode, 400);
});

test('CIT-74 CA3: devolve 404 com CITMAIL_DNS_VERIFICACAO_HABILITADO desligada', TAG, async () => {
  const { app } = appPainel({ dnsVerificacaoHabilitado: false });
  assert.equal((await obterDns(app)).statusCode, 404);
});

test('CIT-74 CA3: devolve 404 com PAINEL_HABILITADO desligada', TAG, async () => {
  const { app } = appPainel({ painelHabilitado: false });
  assert.equal((await obterDns(app)).statusCode, 404);
});

test('CIT-74 CA3: limite por conta (LIMITES.dns); a leitura seguinte é 429 com Retry-After, sem banco', TAG, async (t) => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  const outra = await contaComSessao(app, 'outra');
  await semear({ clienteId });
  assert.equal(LIMITES.dns.conta, 120);
  for (let n = 1; n <= LIMITES.dns.conta; n += 1) assert.equal((await obterDns(app, cookie)).statusCode, 200, `leitura ${n}`);
  let consultas = 0;
  const original = banco.app.query;
  banco.app.query = function contar(texto, ...resto) {
    if (typeof texto === 'string' && texto.includes('FROM pedido p JOIN pedido_dominio')) consultas += 1;
    return original.call(this, texto, ...resto);
  };
  t.after(() => { banco.app.query = original; });

  const excedida = await obterDns(app, cookie);

  assert.equal(excedida.statusCode, 429);
  assert.equal(excedida.json().erro, 'muitas_tentativas');
  assert.equal(excedida.headers['retry-after'], String(excedida.json().esperaSegundos));
  assert.equal(consultas, 0, 'o 429 não consulta o banco');
  assert.equal((await obterDns(app, outra.cookie)).statusCode, 200, 'a outra conta tem a própria vaga');
});

test('CIT-74 CA3: aguardando_publicacao devolve o contrato fixado com nao_verificado antes da 1a verificação', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, instrucoes: instrucoesPadrao({ extras: [{ tipo: 'MX', nome: DOMINIO, valor: MX_ALHEIO, prioridade: 20 }] }) });

  const resposta = await obterDns(app, cookie);

  assert.equal(resposta.statusCode, 200, resposta.body);
  assert.match(resposta.headers['cache-control'], /no-store/);
  assert.deepEqual(resposta.json(), {
    estado: 'aguardando_publicacao',
    dominio: DOMINIO,
    dkim: 'configurado',
    registros: [
      { tipo: 'MX', nome: DOMINIO, valor: MX_PADRAO, prioridade: 10, obrigatorio: true, status: 'nao_verificado' },
      { tipo: 'TXT', nome: DOMINIO, valor: SPF_PADRAO, obrigatorio: true, status: 'nao_verificado' },
      { tipo: 'TXT', nome: NOME_DKIM, valor: REGISTRO_DKIM, obrigatorio: true, status: 'nao_verificado' },
      { tipo: 'TXT', nome: NOME_DMARC, valor: DMARC_PADRAO, obrigatorio: false, status: 'nao_verificado' },
      { tipo: 'TXT', nome: DOMINIO, valor: TXT_POSSE, obrigatorio: false, status: 'nao_verificado' },
      { tipo: 'MX', nome: DOMINIO, valor: MX_ALHEIO, prioridade: 20, obrigatorio: false, status: 'informativo' },
    ],
    ns: NS,
    verificadoEm: null,
    ultimaVerificacaoEm: null,
    aviso48h: true,
    nsStatus: 'nao_verificado',
    situacao: 'aguardando_registros',
  });
});

test('CIT-74 CA3: sem_dominio para cliente sem pedido ativo, com registros vazios e demais campos nulos', TAG, async () => {
  const { app } = appPainel();
  const { cookie } = await contaComSessao(app);

  const { ns, ...corpo } = await dnsOk(app, cookie);

  assert.ok(ns === undefined || ns === null);
  assert.deepEqual(corpo, {
    estado: 'sem_dominio', dominio: null, dkim: null, registros: [], verificadoEm: null, ultimaVerificacaoEm: null, aviso48h: false,
    nsStatus: null, situacao: null,
  });
});

test('CIT-74 CA3: sem_dominio quando o pedido do cliente não está ativo', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, estadoPedido: 'aguardando_pagamento' });
  assert.equal((await dnsOk(app, cookie)).estado, 'sem_dominio');
});

test('CIT-472: domínio principal novo de pedido ativo aparece na aba DNS do painel e entra na verificação', { tag: '@CIT-472' }, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  const { dominioItemId, pedidoId } = await semear({ clienteId, tipo: 'novo' });
  // Extra novo com desfecho gravado: só o papel o deixa fora.
  const extraId = (await banco.admin.query(
    `INSERT INTO pedido_dominio (pedido_id, nome, tipo, papel, dns_estado, dkim_estado, dns_instrucoes)
     SELECT pedido_id, 'extra-ficticio.com.br', 'novo', 'extra', dns_estado, dkim_estado, dns_instrucoes
       FROM pedido_dominio WHERE pedido_id = $1 RETURNING id`, [pedidoId],
  )).rows[0].id;

  assert.equal((await dnsOk(app, cookie)).dominio, DOMINIO);
  assert.deepEqual(await buscarVencidosVerificacao(banco.app, new Date().toISOString(), 50), [dominioItemId]);
  assert.equal((await lerDominioParaVerificacao(banco.app, dominioItemId)).elegivel, true);
  assert.equal((await lerDominioParaVerificacao(banco.app, extraId)).elegivel, false);
});

test('CIT-74 CA3: em_configuracao quando dns_estado é nulo', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, dnsEstado: null });
  const corpo = await dnsOk(app, cookie);
  assert.equal(corpo.estado, 'em_configuracao');
  assert.equal(corpo.dominio, DOMINIO);
});

test('CIT-74 CA3: em_configuracao quando dns_estado é pendente', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, dnsEstado: 'pendente' });
  assert.equal((await dnsOk(app, cookie)).estado, 'em_configuracao');
});

test('CIT-74 CA3: verificado com verificadoEm em ISO e aviso48h falso', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, verificadoEm: T0 - HORA, iniciadaEm: T0 - 2 * HORA });
  const corpo = await dnsOk(app, cookie);
  assert.equal(corpo.estado, 'verificado');
  assert.equal(corpo.verificadoEm, new Date(T0 - HORA).toISOString());
  assert.equal(corpo.aviso48h, false);
});

test('CIT-74 CA3: falha sem expor o motivo', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, dnsEstado: 'falha', motivo: MOTIVO_VALIDO });
  const resposta = await obterDns(app, cookie);
  assert.equal(resposta.json().estado, 'falha');
  assert.ok(!resposta.body.includes(MOTIVO_VALIDO));
});

test('CIT-74 CA3: DKIM pendente devolve em_geracao e nenhum registro DKIM', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });
  const corpo = await dnsOk(app, cookie);
  assert.equal(corpo.dkim, 'em_geracao');
  assert.equal(corpo.registros.some((r) => r.nome === NOME_DKIM), false);
});

test('CIT-74 CA3: omite ns quando dns_instrucoes não tem ns', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, instrucoes: instrucoesPadrao({ ns: false }) });
  assert.equal('ns' in (await dnsOk(app, cookie)), false);
});

test('CIT-74 CA3: o TXT de posse sai com obrigatorio falso', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId });
  const posse = (await dnsOk(app, cookie)).registros.find((r) => r.valor === TXT_POSSE);
  assert.equal(posse.obrigatorio, false);
});

test('CIT-74 CA3: registro alheio da zona sai informativo e não obrigatório', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, instrucoes: instrucoesPadrao({ extras: [{ tipo: 'MX', nome: DOMINIO, valor: MX_ALHEIO, prioridade: 20 }] }) });
  const alheio = (await dnsOk(app, cookie)).registros.find((r) => r.valor === MX_ALHEIO);
  assert.equal(alheio.status, 'informativo');
  assert.equal(alheio.obrigatorio, false);
});

test('CIT-74 CA3: divergente com dois MX de mesmo nome diferencia o da Skymail (incorreto) do alheio (informativo)', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  const pedido = await semear({
    clienteId, dnsEstado: 'divergente',
    instrucoes: instrucoesPadrao({ extras: [{ tipo: 'MX', nome: DOMINIO, valor: MX_ALHEIO, prioridade: 20 }] }),
  });
  const resolvedor = criarResolvedorFalso({ [`MX ${DOMINIO}`]: [{ exchange: MX_ALHEIO, priority: 20 }] });

  await verificar(pedido.dominioItemId, { resolvedor });
  const corpo = await dnsOk(app, cookie);

  const mxs = corpo.registros.filter((r) => r.tipo === 'MX');
  assert.equal(mxs.find((r) => r.valor === MX_PADRAO).status, 'incorreto');
  assert.equal(mxs.find((r) => r.valor === MX_ALHEIO).status, 'informativo');
  assert.equal(corpo.estado, 'aguardando_publicacao');
});

test('CIT-74 CA3: o cliente B nunca recebe o domínio do cliente A', TAG, async () => {
  const { app } = appPainel();
  const a = await contaComSessao(app, 'a');
  const b = await contaComSessao(app, 'b');
  await semear({ clienteId: a.clienteId });
  await semear({ clienteId: b.clienteId, dominio: 'outro-cliente.com.br', instrucoes: null, dnsEstado: 'pendente' });

  const resposta = await obterDns(app, b.cookie);

  assert.equal(resposta.json().dominio, 'outro-cliente.com.br');
  assert.ok(!resposta.body.includes(DOMINIO));
  assert.ok(!resposta.body.includes('emailemnuvem'));
});

test('CIT-74 CA3: aviso48h é verdadeiro 1 ms antes de 48 h da primeira verificação', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, iniciadaEm: T0 - 48 * HORA + 1 });
  assert.equal((await dnsOk(app, cookie)).aviso48h, true);
});

test('CIT-74 CA3: aviso48h é falso a partir de 48 h da primeira verificação', TAG, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  await semear({ clienteId, iniciadaEm: T0 - 48 * HORA });
  assert.equal((await dnsOk(app, cookie)).aviso48h, false);
});

test('CIT-74 CA3: o texto do alerta de cada código não traz o domínio nem emailemnuvem', TAG, () => {
  for (const codigo of ['dns_divergente', 'dns_regressao', 'dns_nao_verificado', 'verificacao_falha']) {
    const texto = montarTextoAlerta({ tipo: 'dns', pedidoId: '11111111-1111-4111-8111-111111111111', codigo });
    assert.ok(!texto.includes('exemplo-cliente'), codigo);
    assert.ok(!texto.includes('emailemnuvem'), codigo);
  }
});

// ---------------------------------------------------------------------------
// CA4: pendente, agenda, parada e laço
// ---------------------------------------------------------------------------

test('CIT-74 CA4: sem MX grava pendente, MX ausente e proxima_em em T + 30 min', TAG, async () => {
  const pedido = await semear({});
  const resolvedor = criarResolvedorFalso();
  remover(resolvedor, `MX ${DOMINIO}`);

  await verificar(pedido.dominioItemId, { resolvedor });

  const l = await resultadoDe(pedido.dominioItemId);
  assert.equal(l.dns_verificacao_resultado, 'pendente');
  assert.equal(statusDe(l.registros, 'MX', DOMINIO, MX_PADRAO), 'ausente');
  assert.equal(ms(l.dns_verificacao_iniciada_em), T0);
  assert.equal(ms(l.dns_verificacao_ultima_em), T0);
  assert.equal(ms(l.dns_verificacao_proxima_em), T0 + 30 * MIN);
});

test('CIT-74 CA4: handler que falha depois das consultas deixa proxima_em em T + 30 min', TAG, async () => {
  const pedido = await semear({});
  const poolQuebrado = {
    query: (...args) => banco.app.query(...args),
    connect: async () => {
      const cliente = await banco.app.connect();
      const original = cliente.query.bind(cliente);
      cliente.query = (sql, ...resto) => (/dns_verificacao_resultado/.test(typeof sql === 'string' ? sql : sql?.text)
        ? Promise.reject(new Error('falha_simulada')) : original(sql, ...resto));
      // `release(true)` destrói a conexão: o cliente adulterado nunca volta ao pool.
      const liberar = cliente.release.bind(cliente);
      cliente.release = () => liberar(true);
      return cliente;
    },
  };

  await rejeicaoDe(verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso(), pool: poolQuebrado }));

  const l = await linha(pedido.dominioItemId);
  assert.equal(ms(l.dns_verificacao_proxima_em), T0 + 30 * MIN);
});

test('CIT-74 CA4: 1 ms antes de 48 h da primeira verificação ainda agenda em 30 min', TAG, async () => {
  const pedido = await semear({ iniciadaEm: T0 - 48 * HORA + 1, proximaEm: T0 - 1 });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } }) });
  assert.equal(ms((await linha(pedido.dominioItemId)).dns_verificacao_proxima_em), T0 + 30 * MIN);
});

test('CIT-74 CA4: em 48 h exatas da primeira verificação agenda em 6 h', TAG, async () => {
  const pedido = await semear({ iniciadaEm: T0 - 48 * HORA, proximaEm: T0 - 1 });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } }) });
  assert.equal(ms((await linha(pedido.dominioItemId)).dns_verificacao_proxima_em), T0 + 6 * HORA);
});

test('CIT-74 CA4: a 1 h do fim dos 7 dias a proxima_em é limitada ao fim (iniciada + 7 d)', TAG, async () => {
  const iniciada = T0 - 7 * DIA + HORA;
  const pedido = await semear({ iniciadaEm: iniciada, proximaEm: T0 - 1 });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } }) });
  assert.equal(ms((await linha(pedido.dominioItemId)).dns_verificacao_proxima_em), iniciada + 7 * DIA);
});

test('CIT-74 CA4: 1 ms antes do fim dos 7 dias ainda agenda (proxima_em = fim) e não alerta', TAG, async () => {
  const iniciada = T0 - 7 * DIA + 1;
  const pedido = await semear({ iniciadaEm: iniciada, proximaEm: T0 - 1 });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } }) });
  assert.equal(ms((await linha(pedido.dominioItemId)).dns_verificacao_proxima_em), iniciada + 7 * DIA);
  assert.equal(alertasDe('dns_nao_verificado').length, 0);
});

test('CIT-74 CA4: em 7 dias exatos não verificado para (proxima_em NULL) com exatamente 1 alerta dns_nao_verificado', TAG, async () => {
  const pedido = await semear({ iniciadaEm: T0 - 7 * DIA, proximaEm: T0 - 1 });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } }) });
  assert.equal((await linha(pedido.dominioItemId)).dns_verificacao_proxima_em, null);
  assert.equal(alertasDe('dns_nao_verificado', pedido.pedidoId).length, 1);
});

test('CIT-74 CA4: job manual depois da parada verifica, não alerta de novo e mantém proxima_em NULL', TAG, async () => {
  const pedido = await semear({ iniciadaEm: T0 - 7 * DIA, proximaEm: T0 - 1 });
  const resolvedor = criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } });
  await verificar(pedido.dominioItemId, { resolvedor });
  const antes = resolvedor.chamadas.length;

  relogio.avancar(10 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });

  assert.ok(resolvedor.chamadas.length > antes, 'o resolvedor deve ser consultado');
  assert.equal(alertasDe('dns_nao_verificado').length, 1);
  assert.equal((await linha(pedido.dominioItemId)).dns_verificacao_proxima_em, null);
});

test('CIT-74 CA4: job manual 10 min depois de uma verificação agendada verifica mesmo não vencido', TAG, async () => {
  const pedido = await semear({});
  const resolvedor = criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } });
  await verificar(pedido.dominioItemId, { resolvedor });
  const antes = resolvedor.chamadas.length;

  relogio.avancar(10 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });

  assert.ok(resolvedor.chamadas.length > antes);
});

test('CIT-74 CA4: o laço enfileira só os vencidos, com NULLS FIRST e jobId verificar-dns-<id>', TAG, async () => {
  const nuncaVerificado = await semear({ iniciadaEm: null });
  const venceuHaMuito = await semear({ iniciadaEm: T0 - DIA, proximaEm: T0 - 2 * HORA });
  const venceuAgora = await semear({ iniciadaEm: T0 - DIA, proximaEm: T0 });
  await semear({ iniciadaEm: T0 - DIA, proximaEm: T0 + 1 }); // não vencido
  await semear({ iniciadaEm: T0 - DIA, proximaEm: T0 - HORA, estadoPedido: 'aguardando_pagamento' });
  await semear({ iniciadaEm: T0 - DIA, proximaEm: T0 - HORA, dnsEstado: 'falha' });

  await executarCicloVerificacaoDns({ pool: banco.app, filas, log, agora: () => new Date(T0) });

  assert.deepEqual(
    jobsVerificar().map((j) => j.data.dominioItemId),
    [nuncaVerificado.dominioItemId, venceuHaMuito.dominioItemId, venceuAgora.dominioItemId],
  );
  assert.deepEqual(jobsVerificar().map((j) => j.opts.jobId), jobsVerificar().map((j) => `verificar-dns-${j.data.dominioItemId}`));
});

test('CIT-74 CA4: o laço enfileira no máximo 50 por ciclo', TAG, async () => {
  for (let i = 0; i < 52; i += 1) await semear({ iniciadaEm: null });
  await executarCicloVerificacaoDns({ pool: banco.app, filas, log, agora: () => new Date(T0) });
  assert.equal(jobsVerificar().length, 50);
});

// ---------------------------------------------------------------------------
// CA5: verificado, evento único e regressão
// ---------------------------------------------------------------------------

test('CIT-74 CA5: tudo ok grava dns_verificado_em e exatamente 1 dominio_verificado com o payload fixado', TAG, async () => {
  const pedido = await semear({});

  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso() });

  const l = await linha(pedido.dominioItemId);
  assert.equal(l.dns_verificacao_resultado, 'verificado');
  assert.equal(ms(l.dns_verificado_em), T0);
  const eventos = await eventosVerificado(pedido.pedidoId);
  assert.equal(eventos.length, 1);
  assert.equal(eventos[0].chave_idempotencia, `dominio_verificado-${pedido.dominioItemId}`);
  assert.equal(eventos[0].agregado_tipo, 'pedido');
  assert.deepEqual(eventos[0].payload, {
    pedidoId: pedido.pedidoId, dominioItemId: pedido.dominioItemId, verificadoEm: new Date(T0).toISOString(),
  });
});

test('CIT-74 CA5: a 2a execução verificada não reemite o evento', TAG, async () => {
  const pedido = await semear({});
  const resolvedor = criarResolvedorFalso();
  await verificar(pedido.dominioItemId, { resolvedor });
  relogio.avancar(30 * MIN);

  await verificar(pedido.dominioItemId, { resolvedor });

  assert.equal((await eventosVerificado(pedido.pedidoId)).length, 1);
  assert.equal(ms((await linha(pedido.dominioItemId)).dns_verificado_em), T0);
});

test('CIT-74 CA5: duas execuções em Promise.all resultam em 1 resolvida, 1 rejeitada e 1 evento (3 repetições)', TAG, async () => {
  for (let i = 0; i < 3; i += 1) {
    const pedido = await semear({});
    const resolvedor = criarResolvedorFalso({}, { atrasoMs: 60 });

    const resultados = await Promise.allSettled([
      verificar(pedido.dominioItemId, { resolvedor }),
      verificar(pedido.dominioItemId, { resolvedor }),
    ]);

    assert.equal(resultados.filter((r) => r.status === 'fulfilled').length, 1, `repetição ${i}`);
    const rejeitada = resultados.find((r) => r.status === 'rejected');
    assert.ok(rejeitada, `repetição ${i}`);
    assert.ok(!(rejeitada.reason instanceof UnrecoverableError), 'trava ocupada é repetível');
    assert.match(codigoDe(rejeitada.reason), /trava_ocupada/);
    assert.equal((await eventosVerificado(pedido.pedidoId)).length, 1, `repetição ${i}`);
  }
  assert.equal(await totalEventos(), 3);
});

test('CIT-74 CA5: regressão mantém dns_verificado_em, grava regressao, não emite evento e alerta dns_regressao uma vez', TAG, async () => {
  const pedido = await semear({});
  const resolvedor = criarResolvedorFalso();
  await verificar(pedido.dominioItemId, { resolvedor });
  remover(resolvedor, `MX ${DOMINIO}`);
  relogio.avancar(30 * MIN);

  await verificar(pedido.dominioItemId, { resolvedor });

  const l = await linha(pedido.dominioItemId);
  assert.equal(ms(l.dns_verificado_em), T0);
  assert.equal(l.dns_verificacao_resultado, 'regressao');
  assert.equal(await totalEventos(), 1);
  assert.equal(alertasDe('dns_regressao', pedido.pedidoId).length, 1);
});

test('CIT-74 CA5: a 3a execução ainda regredida não alerta de novo', TAG, async () => {
  const pedido = await semear({});
  const resolvedor = criarResolvedorFalso();
  await verificar(pedido.dominioItemId, { resolvedor });
  remover(resolvedor, `MX ${DOMINIO}`);
  relogio.avancar(30 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });
  relogio.avancar(30 * MIN);

  await verificar(pedido.dominioItemId, { resolvedor });

  assert.equal(alertasDe('dns_regressao').length, 1);
  assert.equal(await totalEventos(), 1);
});

// ---------------------------------------------------------------------------
// CA6: verificar agora
// ---------------------------------------------------------------------------

async function prepararManual(opcoes = {}) {
  const resolvedor = criarResolvedorFalso();
  const { app } = appPainel({ resolvedor, ...opcoes });
  const { cookie, clienteId } = await contaComSessao(app);
  const pedido = await semear({ clienteId });
  return { app, cookie, pedido, resolvedor };
}

test('CIT-74 CA6: 202 enfileira 1 job verificar_dns com jobId fixo e data exatamente { dominioItemId }, sem consultar DNS', TAG, async () => {
  const { app, cookie, pedido, resolvedor } = await prepararManual();

  const resposta = await pedirVerificacao(app, cookie);

  assert.equal(resposta.statusCode, 202, resposta.body);
  assert.deepEqual(resposta.json(), { enfileirado: true });
  assert.equal(jobsVerificar().length, 1);
  assert.deepEqual(jobsVerificar()[0].data, { dominioItemId: pedido.dominioItemId });
  assert.equal(jobsVerificar()[0].opts.jobId, `verificar-dns-${pedido.dominioItemId}`);
  assert.equal(resolvedor.chamadas.length, 0);
});

test('CIT-74 CA6: 2o pedido em T + 59 s devolve 429 com Retry-After 1 e nenhum job novo', TAG, async () => {
  const { app, cookie } = await prepararManual();
  await pedirVerificacao(app, cookie);
  relogio.avancar(59_000);

  const resposta = await pedirVerificacao(app, cookie);

  assert.equal(resposta.statusCode, 429);
  assert.equal(resposta.headers['retry-after'], '1');
  assert.deepEqual(resposta.json(), { erro: 'limite', esperaSegundos: 1 });
  assert.equal(jobsVerificar().length, 1);
});

test('CIT-74 CA6: em T + 60 s o pedido volta a ser aceito', TAG, async () => {
  const { app, cookie } = await prepararManual();
  await pedirVerificacao(app, cookie);
  relogio.avancar(60_000);

  const resposta = await pedirVerificacao(app, cookie);

  assert.equal(resposta.statusCode, 202, resposta.body);
  assert.equal(jobsVerificar().length, 2);
});

test('CIT-74 CA6: com o job fixo ativo o jobId leva o sufixo -m<minuto>', TAG, async () => {
  const { app, cookie, pedido } = await prepararManual();
  filas.estado.ativos.add(`verificar-dns-${pedido.dominioItemId}`);

  const resposta = await pedirVerificacao(app, cookie);

  assert.equal(resposta.statusCode, 202, resposta.body);
  assert.equal(jobsVerificar()[0].opts.jobId, `verificar-dns-${pedido.dominioItemId}-m${Math.floor(T0 / 60000)}`);
});

test('CIT-74 CA6: 403 sem Origin', TAG, async () => {
  const { app, cookie } = await prepararManual();
  assert.equal((await pedirVerificacao(app, cookie, { origin: null })).statusCode, 403);
  assert.equal(jobsVerificar().length, 0);
});

test('CIT-74 CA6: 403 com Origin não aceito', TAG, async () => {
  const { app, cookie } = await prepararManual();
  assert.equal((await pedirVerificacao(app, cookie, { origin: 'http://invasor.test' })).statusCode, 403);
});

test('CIT-74 CA6: 401 sem sessão', TAG, async () => {
  const { app } = await prepararManual();
  assert.equal((await pedirVerificacao(app, null)).statusCode, 401);
});

test('CIT-74 CA6: 400 com corpo não vazio', TAG, async () => {
  const { app, cookie } = await prepararManual();
  assert.equal((await pedirVerificacao(app, cookie, { payload: { dominioItemId: 'x' } })).statusCode, 400);
  assert.equal(jobsVerificar().length, 0);
});

test('CIT-74 CA6: 404 sem_dominio para cliente sem domínio elegível', TAG, async () => {
  const { app } = appPainel();
  const { cookie } = await contaComSessao(app);
  const resposta = await pedirVerificacao(app, cookie);
  assert.equal(resposta.statusCode, 404);
  assert.equal(resposta.json().erro, 'sem_dominio');
});

test('CIT-74 CA6: fila fora devolve 503 verificacao_indisponivel e reverte a solicitada_em', TAG, async () => {
  const { app, cookie, pedido } = await prepararManual();
  filas.estado.jobsFora = true;

  const resposta = await pedirVerificacao(app, cookie);

  assert.equal(resposta.statusCode, 503);
  assert.equal(resposta.json().erro, 'verificacao_indisponivel');
  assert.equal((await linha(pedido.dominioItemId)).dns_verificacao_solicitada_em, null);
  filas.estado.jobsFora = false;
  assert.equal((await pedirVerificacao(app, cookie)).statusCode, 202);
});

test('CIT-74 CA6: grava dns_verificacao_solicitada_em = T no 202', TAG, async () => {
  const { app, cookie, pedido } = await prepararManual();
  await pedirVerificacao(app, cookie);
  assert.equal(ms((await linha(pedido.dominioItemId)).dns_verificacao_solicitada_em), T0);
});

// ---------------------------------------------------------------------------
// CA7: alerta pela tabela fixa, em transições reais
// ---------------------------------------------------------------------------

/** Zona divergente na Skymail para o `configurar_dns` real da 333 (só o necessário ao desfecho `divergente`). */
function prepararZonaDivergente() {
  const entradas = [
    { id: 'a1'.padEnd(32, '0'), name: DOMINIO, type: 'A', value: '192.0.2.10', ttl: 3600 },
    { id: 'a2'.padEnd(32, '0'), name: DOMINIO, type: 'MX', value: MX_ALHEIO, ttl: 3600, priority: 10 },
    { id: 'a3'.padEnd(32, '0'), name: DOMINIO, type: 'TXT', value: 'v=spf1 include:_spf.outro.com ~all', ttl: 3600 },
  ];
  stub.definir(R_ENTRADAS, ({ query }) => {
    const porPagina = Number(query.per_page ?? 500);
    const inicio = (Number(query.page ?? 1) - 1) * porPagina;
    return { status: 200, corpo: { success: true, count: entradas.length, data: entradas.slice(inicio, inicio + porPagina) } };
  });
  stub.definir(R_PADRAO, () => ({ status: 201, corpo: { success: true, data: { created: 0 } } }));
  stub.definir(R_DKIM_GET, () => ({
    status: 200, corpo: { success: true, data: { selector: 'skymail', record: REGISTRO_DKIM, privateKey: 'CHAVE-PRIVADA-MARCADOR' } },
  }));
}

function executarConfigurarDns(pedidoId) {
  const handler = criarHandlerDns({
    pool: banco.app, adaptador: criarAdaptador(), trava: ctx.trava, filas, log, relogio: relogio.relogio, config: configDeTeste(),
  });
  return handler({ log, tentativa: { feita: 0, maxima: 3 }, jobId: `dns-${pedidoId}` }, { pedidoId });
}

test('CIT-74 CA7: sequência (a) a (g) com transições reais deduplica o alerta por estado', TAG, async () => {
  prepararZonaDivergente();
  const pedido = await semear({ dnsEstado: null, instrucoes: null, reserva: true });
  const resolvedor = criarResolvedorFalso();
  remover(resolvedor, `MX ${DOMINIO}`);
  const total = (codigo) => alertasDe(codigo, pedido.pedidoId).length;

  // (a) configurar_dns com zona divergente 2 vezes: 1 alerta dns_divergente.
  await executarConfigurarDns(pedido.pedidoId);
  await executarConfigurarDns(pedido.pedidoId);
  assert.equal((await linha(pedido.dominioItemId)).dns_estado, 'divergente');
  assert.equal(total('dns_divergente'), 1);

  // (b) 3 verificações pendentes do domínio divergente: 0 alerta novo.
  for (let i = 0; i < 3; i += 1) {
    relogio.avancar(30 * MIN);
    await verificar(pedido.dominioItemId, { resolvedor });
  }
  assert.equal(total('dns_divergente'), 1);
  assert.equal((await linha(pedido.dominioItemId)).dns_alerta_estado, 'dns_divergente');

  // (c) o cliente corrige (instruções reescritas e DNS completo): verificado, marca NULL, 0 alerta.
  await banco.admin.query('UPDATE pedido_dominio SET dns_instrucoes = $2::jsonb, dkim_estado = $3 WHERE id = $1',
    [pedido.dominioItemId, JSON.stringify(instrucoesPadrao()), 'configurado']);
  publicar(resolvedor, `MX ${DOMINIO}`, [{ exchange: MX_PADRAO, priority: 10 }]);
  relogio.avancar(30 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });
  assert.equal((await linha(pedido.dominioItemId)).dns_verificacao_resultado, 'verificado');
  assert.equal((await linha(pedido.dominioItemId)).dns_alerta_estado, null);
  assert.equal(total('dns_regressao'), 0);

  // (d) o MX some: 1 dns_regressao.
  remover(resolvedor, `MX ${DOMINIO}`);
  relogio.avancar(30 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });
  assert.equal(total('dns_regressao'), 1);

  // (e) de novo regredido: 0 alerta novo.
  relogio.avancar(30 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });
  assert.equal(total('dns_regressao'), 1);

  // (f) volta ok: marca NULL.
  publicar(resolvedor, `MX ${DOMINIO}`, [{ exchange: MX_PADRAO, priority: 10 }]);
  relogio.avancar(30 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });
  assert.equal((await linha(pedido.dominioItemId)).dns_alerta_estado, null);

  // (g) o MX some de novo: mais 1 dns_regressao.
  remover(resolvedor, `MX ${DOMINIO}`);
  relogio.avancar(30 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });
  assert.equal(total('dns_regressao'), 2);
});

test('CIT-74 CA7: (h) domínio configurado com pendente não alerta e deixa a marca NULL', TAG, async () => {
  const pedido = await semear({ dnsEstado: 'configurado', alertaEstado: 'dns_divergente' });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } }) });
  assert.equal(alertasDe().length, 0);
  assert.equal((await linha(pedido.dominioItemId)).dns_alerta_estado, null);
});

test('CIT-74 CA7: aguardando_dns_externo com pendente não alerta e deixa a marca NULL', TAG, async () => {
  const pedido = await semear({ dnsEstado: 'aguardando_dns_externo', alertaEstado: 'dns_divergente' });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } }) });
  assert.equal(alertasDe().length, 0);
  assert.equal((await linha(pedido.dominioItemId)).dns_alerta_estado, null);
});

test('CIT-74 CA7: divergente com pendente alerta dns_divergente uma única vez em 2 execuções', TAG, async () => {
  const pedido = await semear({ dnsEstado: 'divergente', alertaEstado: null });
  const resolvedor = criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } });
  await verificar(pedido.dominioItemId, { resolvedor });
  relogio.avancar(30 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });
  assert.equal(alertasDe('dns_divergente').length, 1);
});

test('CIT-74 CA7: (i) indeterminado deixa dns_alerta_estado inalterado e não alerta', TAG, async () => {
  const pedido = await semear({ verificadoEm: T0 - DIA, iniciadaEm: T0 - DIA, alertaEstado: 'dns_regressao' });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ETIMEOUT' } }) });
  assert.equal((await linha(pedido.dominioItemId)).dns_alerta_estado, 'dns_regressao');
  assert.equal(alertasDe().length, 0);
});

test('CIT-74 CA7: domínio já verificado, parado (7 dias) e indeterminado não alerta dns_nao_verificado', TAG, async () => {
  const pedido = await semear({ verificadoEm: T0 - 8 * DIA, iniciadaEm: T0 - 8 * DIA, proximaEm: null });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ETIMEOUT' } }) });
  const l = await linha(pedido.dominioItemId);
  assert.equal(l.dns_verificacao_resultado, 'indeterminado');
  assert.equal(l.dns_alerta_estado, null);
  assert.equal(alertasDe().length, 0);
});

test('CIT-74 CA7: job manual depois da parada de domínio já verificado não alerta dns_nao_verificado', TAG, async () => {
  const pedido = await semear({ verificadoEm: T0 - 8 * DIA, iniciadaEm: T0 - 8 * DIA, proximaEm: null });
  const resolvedor = criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ETIMEOUT' } });
  await verificar(pedido.dominioItemId, { resolvedor });

  relogio.avancar(10 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });
  publicar(resolvedor, `MX ${DOMINIO}`, [{ exchange: MX_PADRAO, priority: 10 }]);
  relogio.avancar(10 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });

  const l = await linha(pedido.dominioItemId);
  assert.equal(l.dns_verificacao_resultado, 'verificado');
  assert.equal(l.dns_alerta_estado, null);
  assert.equal(l.dns_verificacao_proxima_em, null);
  assert.equal(alertasDe().length, 0);
});

test('CIT-74 CA7: domínio em falha não é elegível e mantém a marca, sem consultar DNS', TAG, async () => {
  const pedido = await semear({ dnsEstado: 'falha', alertaEstado: 'dns_divergente' });
  const resolvedor = criarResolvedorFalso();
  await verificar(pedido.dominioItemId, { resolvedor });
  assert.equal(resolvedor.chamadas.length, 0);
  assert.equal((await linha(pedido.dominioItemId)).dns_alerta_estado, 'dns_divergente');
  assert.equal(alertasDe().length, 0);
});

test('CIT-74 CA7: (j) alertas.add rejeitado reverte a marca e a próxima execução alerta', TAG, async () => {
  const pedido = await semear({ verificadoEm: T0 - DIA, iniciadaEm: T0 - DIA });
  const resolvedor = criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } });
  filas.estado.alertasFora = async () => { throw new Error('fila de alertas fora'); };

  await verificar(pedido.dominioItemId, { resolvedor }).catch(() => {});

  assert.equal((await linha(pedido.dominioItemId)).dns_alerta_estado, null);
  assert.equal(alertasDe().length, 0);
  filas.estado.alertasFora = null;
  relogio.avancar(30 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });
  assert.equal(alertasDe('dns_regressao').length, 1);
  assert.equal((await linha(pedido.dominioItemId)).dns_alerta_estado, 'dns_regressao');
});

test('CIT-74 CA7: (j) a reversão não pisa em escrita alheia feita antes dela', TAG, async () => {
  const pedido = await semear({ verificadoEm: T0 - DIA, iniciadaEm: T0 - DIA });
  const resolvedor = criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } });
  filas.estado.alertasFora = async () => {
    await banco.admin.query("UPDATE pedido_dominio SET dns_alerta_estado = 'dns_nao_verificado' WHERE id = $1", [pedido.dominioItemId]);
    throw new Error('fila de alertas fora');
  };

  await verificar(pedido.dominioItemId, { resolvedor }).catch(() => {});

  assert.equal((await linha(pedido.dominioItemId)).dns_alerta_estado, 'dns_nao_verificado');
});

// ---------------------------------------------------------------------------
// CA8: DKIM pendente relido só por GET
// ---------------------------------------------------------------------------

const DKIM_CONFIGURADO = { status: 200, corpo: { success: true, data: { selector: 'skymail', record: REGISTRO_DKIM, privateKey: 'CHAVE-PRIVADA-MARCADOR' } } };

test('CIT-74 CA8: DKIM pendente gera exatamente 2 linhas em skymail_chamada (login e consultarDkim)', TAG, async () => {
  stub.definir(R_DKIM_GET, DKIM_CONFIGURADO);
  const pedido = await semear({ dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });

  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso() });

  assert.deepEqual(await operacoesDeChamada(), ['login', 'consultarDkim']);
});

test('CIT-74 CA8: com record, grava dkim_estado configurado, acrescenta o DKIM sem duplicar e confere no DNS na mesma execução', TAG, async () => {
  stub.definir(R_DKIM_GET, DKIM_CONFIGURADO);
  const pedido = await semear({ dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });
  const resolvedor = criarResolvedorFalso();

  await verificar(pedido.dominioItemId, { resolvedor });
  relogio.avancar(30 * MIN);
  await verificar(pedido.dominioItemId, { resolvedor });

  const l = await linha(pedido.dominioItemId);
  assert.equal(l.dkim_estado, 'configurado');
  assert.equal(l.dns_instrucoes.registros.filter((r) => r.nome === NOME_DKIM && r.valor === REGISTRO_DKIM).length, 1);
  assert.ok(resolvedor.chamadas.includes(`TXT ${NOME_DKIM}`));
  assert.equal(l.dns_verificacao_resultado, 'verificado');
});

test('CIT-74 CA8: success false mantém pendente e o resultado nunca é verificado', TAG, async () => {
  stub.definir(R_DKIM_GET, { status: 200, corpo: { success: false, message: 'DKIM configuration' } });
  const pedido = await semear({ dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });

  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso() });

  const l = await linha(pedido.dominioItemId);
  assert.equal(l.dkim_estado, 'pendente');
  assert.equal(l.dns_verificacao_resultado, 'pendente');
  assert.equal(l.dns_verificado_em, null);
  assert.equal(await totalEventos(), 0);
});

test('CIT-74 CA8: erro 5xx da Skymail na releitura segue pelo DNS, mantém pendente e não alerta', TAG, async () => {
  stub.definir(R_DKIM_GET, { status: 503 });
  const pedido = await semear({ dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });

  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso() });

  const l = await linha(pedido.dominioItemId);
  assert.equal(l.dkim_estado, 'pendente');
  assert.equal(l.dns_verificacao_resultado, 'pendente');
  assert.equal(alertasDe().length, 0);
});

test('CIT-74 CA8: DKIM pendente não faz POST nem consulta a zona', TAG, async () => {
  stub.definir(R_DKIM_GET, DKIM_CONFIGURADO);
  const pedido = await semear({ dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });

  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso() });

  const operacoes = await operacoesDeChamada();
  for (const proibida of ['configurarDkim', 'criarEntradasPadrao', 'consultarEntradasDns']) assert.ok(!operacoes.includes(proibida), proibida);
  assert.equal(stub.chamadas.filter((c) => c.metodo !== 'GET' && c.caminho !== '/auth/login').length, 0);
});

test('CIT-74 CA8: com relógio que avança 1 ms a cada leitura o DKIM pendente ainda é relido (o prazo tem folga)', TAG, async () => {
  stub.definir(R_DKIM_GET, DKIM_CONFIGURADO);
  const pedido = await semear({ dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });
  let instante = T0;
  const relogioQueAnda = () => { instante += 1; return instante; };

  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso(), relogioHandler: relogioQueAnda });

  assert.deepEqual(await operacoesDeChamada(), ['login', 'consultarDkim']);
  assert.equal((await linha(pedido.dominioItemId)).dkim_estado, 'configurado');
});

test('CIT-74 CA8: dkim_estado configurado não gera nenhuma linha em skymail_chamada', TAG, async () => {
  const pedido = await semear({ dkim: 'configurado' });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso() });
  assert.deepEqual(await operacoesDeChamada(), []);
});

// ---------------------------------------------------------------------------
// CA9: indeterminado, sem evento, sem alerta e sem valores no log
// ---------------------------------------------------------------------------

test('CIT-74 CA9: ETIMEOUT no MX com os demais ok grava indeterminado, sem evento nem alerta, e reagenda', TAG, async () => {
  const pedido = await semear({ alertaEstado: 'dns_divergente' });

  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ETIMEOUT' } }) });

  const l = await linha(pedido.dominioItemId);
  assert.equal(l.dns_verificacao_resultado, 'indeterminado');
  assert.equal(await totalEventos(), 0);
  assert.equal(alertasDe().length, 0);
  assert.equal(l.dns_alerta_estado, 'dns_divergente');
  assert.equal(ms(l.dns_verificacao_proxima_em), T0 + 30 * MIN);
});

test('CIT-74 CA9: MX ausente com SPF em ETIMEOUT resulta pendente (a ausência vence)', TAG, async () => {
  const pedido = await semear({});
  await verificar(pedido.dominioItemId, {
    resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' }, [`TXT ${DOMINIO}`]: { erro: 'ETIMEOUT' } }),
  });
  assert.equal((await linha(pedido.dominioItemId)).dns_verificacao_resultado, 'pendente');
});

test('CIT-74 CA9: o log de várias execuções não traz domínio, emailemnuvem, v=spf1 nem a chave DKIM', TAG, async () => {
  const resolvedores = [
    criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ETIMEOUT' } }),
    criarResolvedorFalso({ [`MX ${DOMINIO}`]: { erro: 'ENODATA' } }),
    criarResolvedorFalso({ [`MX ${DOMINIO}`]: [{ exchange: MX_PADRAO, priority: 10 }, { exchange: MX_SO_NO_DNS, priority: 20 }] }),
  ];
  for (const resolvedor of resolvedores) {
    const pedido = await semear({});
    await verificar(pedido.dominioItemId, { resolvedor });
    relogio.avancar(30 * MIN);
    remover(resolvedor, `MX ${DOMINIO}`);
    await verificar(pedido.dominioItemId, { resolvedor });
  }
  const texto = captura.texto();
  for (const marcador of [DOMINIO, 'exemplo-cliente', 'emailemnuvem', 'v=spf1', 'CHAVE-PUBLICA-STUB', MX_SO_NO_DNS]) {
    assert.ok(!texto.includes(marcador), `o log traz ${marcador}`);
  }
});

test('CIT-74 CA9: dns_verificacao_registros guarda só valores das instruções, nunca o lido do DNS', TAG, async () => {
  const pedido = await semear({});
  await verificar(pedido.dominioItemId, {
    resolvedor: criarResolvedorFalso({ [`MX ${DOMINIO}`]: [{ exchange: MX_PADRAO, priority: 10 }, { exchange: MX_SO_NO_DNS, priority: 20 }] }),
  });
  const registros = (await linha(pedido.dominioItemId)).dns_verificacao_registros;
  assert.ok(registros.length > 0);
  assert.ok(!JSON.stringify(registros).includes(MX_SO_NO_DNS));
  assert.ok(registros.every((r) => Object.keys(r).sort().join() === 'nome,obrigatorio,status,tipo,valor'));
});

// ---------------------------------------------------------------------------
// CA10: flags, releitura na trava, TTL e parada
// ---------------------------------------------------------------------------

test('CIT-74 CA10: CITMAIL_DNS_VERIFICACAO_HABILITADO sem CITMAIL_DNS_HABILITADO lança na carga do worker', TAG, () => {
  assert.throws(
    () => carregarConfigWorker(ambienteSkymail(stub.baseUrl, { ...AMBIENTE, CITMAIL_DNS_HABILITADO: 'false' })),
    /CITMAIL_DNS_VERIFICACAO_HABILITADO/,
  );
});

test('CIT-74 CA10: com as duas flags ligadas a config do worker habilita a verificação', TAG, () => {
  assert.equal(configDeTeste().dnsVerificacaoHabilitado, true);
});

test('CIT-74 CA10: a flag de verificação desligada é o padrão e carrega normalmente', TAG, () => {
  const { CITMAIL_DNS_VERIFICACAO_HABILITADO: _ignorada, ...semFlag } = AMBIENTE;
  assert.equal(carregarConfigWorker(ambienteSkymail(stub.baseUrl, semFlag)).dnsVerificacaoHabilitado, false);
});

test('CIT-74 CA10: dominioItemId inválido lança UnrecoverableError sem escrita', TAG, async () => {
  const pedido = await semear({});
  const antes = await linha(pedido.dominioItemId);

  const erro = await rejeicaoDe(verificar('isto-nao-e-um-uuid', { resolvedor: criarResolvedorFalso() }));

  assert.ok(erro instanceof UnrecoverableError);
  assert.deepEqual(await linha(pedido.dominioItemId), antes);
});

test('CIT-74 CA10: nao_autorizado na releitura do DKIM vira UnrecoverableError config_invalida com 1 alerta verificacao_falha', TAG, async () => {
  stub.definir(R_DKIM_GET, { status: 401 });
  const pedido = await semear({ dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });

  const erro = await rejeicaoDe(verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso() }));

  assert.ok(erro instanceof UnrecoverableError);
  assert.match(codigoDe(erro), /config_invalida/);
  assert.equal(alertasDe('verificacao_falha', pedido.pedidoId).length, 1);
});

test('CIT-74 CA10: a 2a ocorrência de config_invalida não alerta de novo', TAG, async () => {
  stub.definir(R_DKIM_GET, { status: 401 });
  const pedido = await semear({ dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });
  await rejeicaoDe(verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso() }));

  await rejeicaoDe(verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso() }));

  assert.equal(alertasDe('verificacao_falha').length, 1);
});

test('CIT-74 CA10: nome de domínio inválido no banco vira UnrecoverableError dados_invalidos, sem Skymail nem DNS', TAG, async () => {
  const pedido = await semear({ dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });
  await banco.admin.query("UPDATE pedido_dominio SET nome = 'dominio_invalido.com.br' WHERE id = $1", [pedido.dominioItemId]);
  const resolvedor = criarResolvedorFalso();

  const erro = await rejeicaoDe(verificar(pedido.dominioItemId, { resolvedor }));

  assert.ok(erro instanceof UnrecoverableError);
  assert.equal(codigoDe(erro), 'dados_invalidos');
  assert.equal(resolvedor.chamadas.length, 0);
  assert.deepEqual(await operacoesDeChamada(), []);
  assert.equal(alertasDe('verificacao_falha', pedido.pedidoId).length, 1);
  assert.equal((await linha(pedido.dominioItemId)).dns_verificacao_resultado, null);
});

test('CIT-74 CA10: montarVerificacaoDns com a flag desligada não monta handler nem laço', TAG, () => {
  const config = carregarConfigWorker(ambienteSkymail(stub.baseUrl, { ...AMBIENTE, CITMAIL_DNS_VERIFICACAO_HABILITADO: 'false' }));
  assert.deepEqual(
    montarVerificacaoDns({ config, pool: banco.app, adaptador: criarAdaptador(), trava: ctx.trava, filas, log }),
    { handlers: {}, iniciarLaco: null },
  );
});

test('CIT-74 CA10: montarVerificacaoDns com a flag ligada monta verificar_dns e o laço com o relógio do worker', TAG, async () => {
  const vencido = await semear({ iniciadaEm: T0 - DIA, proximaEm: T0 + 1 });
  relogio.definir(T0 + 2);
  const resolvedor = criarResolvedorFalso();
  const montagem = montarVerificacaoDns({
    config: configDeTeste(), pool: banco.app, adaptador: criarAdaptador(), trava: ctx.trava, filas, log, resolvedor, relogio: relogio.relogio,
  });

  assert.deepEqual(Object.keys(montagem.handlers), [JOB_VERIFICAR_DNS]);
  assert.equal(typeof montagem.iniciarLaco, 'function');

  // O laço lê o relógio injetado (T0 + 2): o domínio com proxima_em T0 + 1 está vencido.
  const laco = montagem.iniciarLaco();
  for (let i = 0; i < 200 && jobsVerificar().length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
  await laco.close();
  assert.deepEqual(jobsVerificar().map((j) => j.data.dominioItemId), [vencido.dominioItemId]);

  // O handler montado usa o mesmo relógio e o resolvedor injetado.
  await montagem.handlers[JOB_VERIFICAR_DNS]({ log, tentativa: { feita: 0, maxima: 2 } }, { dominioItemId: vencido.dominioItemId });
  assert.ok(resolvedor.chamadas.length > 0);
  assert.equal(ms((await linha(vencido.dominioItemId)).dns_verificacao_ultima_em), T0 + 2);
});

test('CIT-74 CA10: iniciarVerificacaoDns roda um ciclo ao iniciar, reagenda pelo intervalo e para no close', TAG, async () => {
  await semear({ iniciadaEm: null });
  const ciclos = [];
  const laco = iniciarVerificacaoDns({
    pool: banco.app, filas, log, intervaloMs: 20, agora: () => new Date(T0), aoCiclo: (r) => ciclos.push(r),
  });
  for (let i = 0; i < 300 && ciclos.length < 3; i += 1) await new Promise((r) => setTimeout(r, 10));
  await laco.close();
  const aoFechar = ciclos.length;

  assert.ok(aoFechar >= 3, `ciclos: ${aoFechar}`);
  assert.deepEqual(ciclos[0], { enfileirados: 1 });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ciclos.length, aoFechar, 'nenhum ciclo depois do close');
  assert.ok(captura.linhas().some((l) => l.msg === 'verificação de dns iniciada' && l.intervaloMs === 20));
});

test('CIT-74 CA10: o ciclo que falha no laço só registra nome e código e o laço segue', TAG, async () => {
  const ciclos = [];
  let chamadas = 0;
  const poolQueFalha = {
    query: async (...args) => {
      chamadas += 1;
      if (chamadas === 1) throw Object.assign(new Error('falha simulada do banco'), { code: 'FALHA_SIMULADA' });
      return banco.app.query(...args);
    },
  };
  const laco = iniciarVerificacaoDns({ pool: poolQueFalha, filas, log, intervaloMs: 20, agora: () => new Date(T0), aoCiclo: (r) => ciclos.push(r) });
  for (let i = 0; i < 300 && ciclos.length < 1; i += 1) await new Promise((r) => setTimeout(r, 10));
  await laco.close();

  assert.ok(ciclos.length >= 1);
  const falha = captura.linhas().find((l) => l.msg === 'ciclo da verificação de dns falhou');
  assert.ok(falha);
  assert.equal(falha.codigo, 'FALHA_SIMULADA');
  assert.ok(!JSON.stringify(falha).includes('falha simulada do banco'));
});

test('CIT-74 CA10: trava ocupada é repetível, sem alerta e sem consultar DNS', TAG, async () => {
  const pedido = await semear({});
  const token = await ctx.trava.adquirir(pedido.pedidoId, 60_000, 'dns');
  const resolvedor = criarResolvedorFalso();

  const erro = await rejeicaoDe(verificar(pedido.dominioItemId, { resolvedor }));

  assert.ok(!(erro instanceof UnrecoverableError));
  assert.match(codigoDe(erro), /trava_ocupada/);
  assert.equal(resolvedor.chamadas.length, 0);
  assert.equal(alertasDe().length, 0);
  await ctx.trava.liberar(pedido.pedidoId, token, 'dns');
});

test('CIT-74 CA10: na última tentativa com a trava ocupada grava indeterminado, sem alerta, e relança', TAG, async () => {
  const pedido = await semear({});
  const token = await ctx.trava.adquirir(pedido.pedidoId, 60_000, 'dns');

  const erro = await rejeicaoDe(verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso(), tentativa: { feita: 1, maxima: 2 } }));

  assert.ok(!(erro instanceof UnrecoverableError));
  assert.equal((await linha(pedido.dominioItemId)).dns_verificacao_resultado, 'indeterminado');
  assert.equal(alertasDe().length, 0);
  await ctx.trava.liberar(pedido.pedidoId, token, 'dns');
});

test('CIT-74 CA10: na última tentativa não grava indeterminado se dns_verificacao_ultima_em mudou desde a leitura', TAG, async () => {
  const pedido = await semear({});
  const travaOcupada = {
    adquirir: async () => {
      await banco.admin.query('UPDATE pedido_dominio SET dns_verificacao_ultima_em = $2::timestamptz WHERE id = $1', [pedido.dominioItemId, new Date(T0 - MIN)]);
      return null;
    },
    liberar: async () => true,
  };

  await rejeicaoDe(verificar(pedido.dominioItemId, {
    resolvedor: criarResolvedorFalso(), trava: travaOcupada, tentativa: { feita: 1, maxima: 2 },
  }));

  assert.equal((await linha(pedido.dominioItemId)).dns_verificacao_resultado, null);
});

test('CIT-74 CA10: o TTL da trava é 2 x orcamentoChamadaMs + orcamentoResolvedorMs + PIOR_CASO_BANCO_MS', TAG, async () => {
  const pedido = await semear({});
  const ttls = [];
  const travaEspia = {
    adquirir: async (id, ttl, escopo) => { ttls.push({ ttl, escopo }); return ctx.trava.adquirir(id, ttl, escopo); },
    liberar: (...args) => ctx.trava.liberar(...args),
  };

  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso(), trava: travaEspia });

  assert.deepEqual(ttls, [{ ttl: 2 * orcamentoChamadaMs(configDeTeste()) + orcamentoResolvedorMs + PIOR_CASO_BANCO_MS, escopo: 'dns' }]);
  assert.equal(orcamentoResolvedorMs, 20_000);
});

test('CIT-74 CA10: dns_instrucoes alterada entre a leitura inicial e a trava usa a versão relida', TAG, async () => {
  const pedido = await semear({});
  const novoMx = 'mx-novo.emailemnuvem.com.br';
  const travaQueAltera = {
    adquirir: async (id, ttl, escopo) => {
      await banco.admin.query('UPDATE pedido_dominio SET dns_instrucoes = $2::jsonb WHERE id = $1',
        [pedido.dominioItemId, JSON.stringify(instrucoesPadrao({ mx: novoMx }))]);
      return ctx.trava.adquirir(id, ttl, escopo);
    },
    liberar: (...args) => ctx.trava.liberar(...args),
  };

  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso(), trava: travaQueAltera });

  const { registros } = await resultadoDe(pedido.dominioItemId);
  assert.ok(registros.some((r) => r.valor === novoMx));
  assert.ok(!registros.some((r) => r.valor === MX_PADRAO));
});

// ---------------------------------------------------------------------------
// CA11: critério de "correto" e junção registro x tipo (via handler, resolvedor falso)
// ---------------------------------------------------------------------------

async function rodarCaso({ tabela = {}, instrucoes = instrucoesPadrao(), resolvedor = criarResolvedorFalso(tabela) } = {}) {
  const pedido = await semear({ instrucoes });
  await verificar(pedido.dominioItemId, { resolvedor });
  return { pedido, resolvedor, ...(await resultadoDe(pedido.dominioItemId)) };
}

test('CIT-74 CA11: MX alheio junto com o da Skymail resulta ok', TAG, async () => {
  const caso = await rodarCaso({ tabela: { [`MX ${DOMINIO}`]: [{ exchange: MX_ALHEIO, priority: 5 }, { exchange: MX_PADRAO, priority: 10 }] } });
  assert.equal(statusDe(caso.registros, 'MX', DOMINIO, MX_PADRAO), 'ok');
  assert.equal(caso.dns_verificacao_resultado, 'verificado');
});

test('CIT-74 CA11: só MX alheio resulta incorreto', TAG, async () => {
  const caso = await rodarCaso({ tabela: { [`MX ${DOMINIO}`]: [{ exchange: MX_ALHEIO, priority: 10 }] } });
  assert.equal(statusDe(caso.registros, 'MX', DOMINIO, MX_PADRAO), 'incorreto');
  assert.equal(caso.dns_verificacao_resultado, 'pendente');
});

test('CIT-74 CA11: dois TXT v=spf1 (um com o include) resultam SPF incorreto', TAG, async () => {
  const caso = await rodarCaso({ tabela: { [`TXT ${DOMINIO}`]: [SPF_PADRAO, 'v=spf1 include:_spf.outro.com ~all'] } });
  assert.equal(statusDe(caso.registros, 'TXT', DOMINIO, SPF_PADRAO), 'incorreto');
  assert.equal(caso.dns_verificacao_resultado, 'pendente');
});

test('CIT-74 CA11: DKIM com valor diferente resulta incorreto', TAG, async () => {
  const caso = await rodarCaso({ tabela: { [`TXT ${NOME_DKIM}`]: ['v=DKIM1; k=rsa; p=OUTRA-CHAVE'] } });
  assert.equal(statusDe(caso.registros, 'TXT', NOME_DKIM, REGISTRO_DKIM), 'incorreto');
});

test('CIT-74 CA11: DKIM com espaços diferentes depois de normalizar resulta ok', TAG, async () => {
  const caso = await rodarCaso({ tabela: { [`TXT ${NOME_DKIM}`]: ['v=DKIM1;  k=rsa;   p=CHAVE-PUBLICA-STUB '] } });
  assert.equal(statusDe(caso.registros, 'TXT', NOME_DKIM, REGISTRO_DKIM), 'ok');
});

test('CIT-74 CA11: DMARC ausente com MX, SPF e DKIM ok ainda resulta verificado', TAG, async () => {
  const resolvedor = criarResolvedorFalso();
  remover(resolvedor, `TXT ${NOME_DMARC}`);
  const caso = await rodarCaso({ resolvedor });
  assert.equal(caso.dns_verificacao_resultado, 'verificado');
});

test('CIT-74 CA11: posse ausente não impede verificado', TAG, async () => {
  const caso = await rodarCaso({});
  assert.equal(caso.dns_verificacao_resultado, 'verificado');
  assert.equal(caso.registros.find((r) => r.valor === TXT_POSSE).obrigatorio, false);
});

test('CIT-74 CA11: NS de outro provedor com ns nas instruções resulta pendente e sem evento', TAG, async () => {
  const caso = await rodarCaso({ tabela: { [`NS ${DOMINIO}`]: ['ns1.outro-provedor.net', 'ns2.outro-provedor.net'] } });
  assert.equal(caso.dns_verificacao_resultado, 'pendente');
  assert.equal(await totalEventos(), 0);
});

test('CIT-74 CA11: NS iguais às instruções sem ponto final e em maiúsculas resultam ok', TAG, async () => {
  const caso = await rodarCaso({ tabela: { [`NS ${DOMINIO}`]: NS.map((n) => `${n.toUpperCase()}.`) } });
  assert.equal(caso.dns_verificacao_resultado, 'verificado');
});

test('CIT-74 CA11: sem ns nas instruções o NS não é consultado e não conta', TAG, async () => {
  const caso = await rodarCaso({ instrucoes: instrucoesPadrao({ ns: false }) });
  assert.equal(caso.resolvedor.chamadas.filter((c) => c.startsWith('NS ')).length, 0);
  assert.equal(caso.dns_verificacao_resultado, 'verificado');
});

test('CIT-74 CA11: dois MX de mesmo nome recebem status distintos pela chave tipo + nome + valor', TAG, async () => {
  const caso = await rodarCaso({
    tabela: { [`MX ${DOMINIO}`]: [{ exchange: MX_ALHEIO, priority: 20 }] },
    instrucoes: instrucoesPadrao({ extras: [{ tipo: 'MX', nome: DOMINIO, valor: MX_ALHEIO, prioridade: 20 }] }),
  });
  assert.equal(statusDe(caso.registros, 'MX', DOMINIO, MX_PADRAO), 'incorreto');
  assert.equal(statusDe(caso.registros, 'MX', DOMINIO, MX_ALHEIO), 'informativo');
  assert.equal(caso.registros.find((r) => r.valor === MX_ALHEIO).obrigatorio, false);
});

test('CIT-74 CA11: registro alheio da zona não conta para o resultado', TAG, async () => {
  const caso = await rodarCaso({
    instrucoes: instrucoesPadrao({ extras: [{ tipo: 'TXT', nome: `app.${DOMINIO}`, valor: 'valor-de-outro-provedor' }] }),
  });
  assert.equal(caso.dns_verificacao_resultado, 'verificado');
  assert.equal(statusDe(caso.registros, 'TXT', `app.${DOMINIO}`, 'valor-de-outro-provedor'), 'informativo');
});

test('CIT-74 CA11: DKIM pendente sem registro conhecido nunca resulta verificado', TAG, async () => {
  stub.definir(R_DKIM_GET, { status: 200, corpo: { success: true, data: { selector: 'skymail' } } });
  const pedido = await semear({ dkim: 'pendente', instrucoes: instrucoesPadrao({ dkim: false }) });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso() });
  assert.notEqual((await linha(pedido.dominioItemId)).dns_verificacao_resultado, 'verificado');
});

// ---------------------------------------------------------------------------
// CIT-345 CA7: item `NS` gravado pelo worker; `nsStatus` e `situacao` aditivos no GET
// ---------------------------------------------------------------------------

const TAG_345 = { tag: '@CIT-345' };
const NS_ORDENADOS = [...NS].sort().join(' ');
const itemNsDe = (registros) => registros.filter((r) => r.tipo === 'NS');

test('CIT-345 CA7: a verificação grava o item NS ok quando a delegação confere', TAG_345, async () => {
  const caso = await rodarCaso({ tabela: { [`NS ${DOMINIO}`]: [...NS].reverse() } });
  assert.deepEqual(itemNsDe(caso.registros), [{ tipo: 'NS', nome: DOMINIO, valor: NS_ORDENADOS, status: 'ok', obrigatorio: true }]);
  assert.equal(caso.registros.at(-1).tipo, 'NS', 'o item NS vem depois dos registros das instruções');
});

test('CIT-345 CA7: a verificação grava o item NS ausente sem resposta de NS', TAG_345, async () => {
  const resolvedor = criarResolvedorFalso();
  remover(resolvedor, `NS ${DOMINIO}`);
  const caso = await rodarCaso({ resolvedor });
  assert.deepEqual(itemNsDe(caso.registros), [{ tipo: 'NS', nome: DOMINIO, valor: NS_ORDENADOS, status: 'ausente', obrigatorio: true }]);
});

test('CIT-345 CA7: a verificação grava o item NS incorreto com outra delegação', TAG_345, async () => {
  const caso = await rodarCaso({ tabela: { [`NS ${DOMINIO}`]: ['ns1.outro-provedor.net', 'ns2.outro-provedor.net'] } });
  assert.deepEqual(itemNsDe(caso.registros), [{ tipo: 'NS', nome: DOMINIO, valor: NS_ORDENADOS, status: 'incorreto', obrigatorio: true }]);
  assert.equal(caso.dns_verificacao_resultado, 'pendente');
});

test('CIT-345 CA7: sem ns nas instruções a verificação não grava item NS', TAG_345, async () => {
  const caso = await rodarCaso({ instrucoes: instrucoesPadrao({ ns: false }) });
  assert.deepEqual(itemNsDe(caso.registros), []);
});

/** Grava `dns_verificacao_registros` direto (simula a linha escrita pelo worker, nova ou antiga). */
async function gravarRegistros(dominioItemId, registros) {
  await banco.admin.query('UPDATE pedido_dominio SET dns_verificacao_registros = $2::jsonb WHERE id = $1', [dominioItemId, JSON.stringify(registros)]);
}

test('CIT-345 CA7: GET devolve nsStatus lido do item NS gravado', TAG_345, async () => {
  const { app } = appPainel();
  for (const status of ['ok', 'ausente', 'incorreto', 'indeterminado']) {
    const { cookie, clienteId } = await contaComSessao(app);
    const pedido = await semear({ clienteId });
    await gravarRegistros(pedido.dominioItemId, [{ tipo: 'NS', nome: DOMINIO, valor: NS_ORDENADOS, status, obrigatorio: true }]);
    const corpo = await dnsOk(app, cookie);
    assert.equal(corpo.nsStatus, status);
    assert.equal(corpo.registros.some((r) => r.tipo === 'NS'), false, 'o item NS não vira linha de registro');
  }
});

test('CIT-345 CA7: GET depois da verificação real devolve nsStatus incorreto', TAG_345, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  const pedido = await semear({ clienteId });
  await verificar(pedido.dominioItemId, { resolvedor: criarResolvedorFalso({ [`NS ${DOMINIO}`]: ['ns1.outro-provedor.net'] }) });
  const corpo = await dnsOk(app, cookie);
  assert.equal(corpo.nsStatus, 'incorreto');
  assert.equal(corpo.estado, 'aguardando_publicacao');
});

test('CIT-345 CA7: linha antiga sem item NS: ok se verificado, senão nao_verificado', TAG_345, async () => {
  const { app } = appPainel();
  const antigo = [{ tipo: 'MX', nome: DOMINIO, valor: MX_PADRAO, status: 'ok', obrigatorio: true }];

  const a = await contaComSessao(app);
  const pendente = await semear({ clienteId: a.clienteId });
  await gravarRegistros(pendente.dominioItemId, antigo);
  assert.equal((await dnsOk(app, a.cookie)).nsStatus, 'nao_verificado');

  const b = await contaComSessao(app);
  const verificado = await semear({ clienteId: b.clienteId, verificadoEm: T0 - HORA, iniciadaEm: T0 - 2 * HORA });
  await gravarRegistros(verificado.dominioItemId, antigo);
  const corpo = await dnsOk(app, b.cookie);
  assert.equal(corpo.estado, 'verificado');
  assert.equal(corpo.nsStatus, 'ok');
});

test('CIT-345 CA7: item NS de um conjunto antigo (NS esperados mudados) cai no fallback', TAG_345, async () => {
  const { app } = appPainel();
  const antigo = [{ tipo: 'NS', nome: DOMINIO, valor: 'ns1.antigo-provedor.net ns2.antigo-provedor.net', status: 'incorreto', obrigatorio: true }];

  const a = await contaComSessao(app);
  const pendente = await semear({ clienteId: a.clienteId });
  await gravarRegistros(pendente.dominioItemId, antigo);
  assert.equal((await dnsOk(app, a.cookie)).nsStatus, 'nao_verificado');

  const b = await contaComSessao(app);
  const verificado = await semear({ clienteId: b.clienteId, verificadoEm: T0 - HORA, iniciadaEm: T0 - 2 * HORA });
  await gravarRegistros(verificado.dominioItemId, [{ ...antigo[0], status: 'ausente' }]);
  const corpo = await dnsOk(app, b.cookie);
  assert.equal(corpo.estado, 'verificado');
  assert.equal(corpo.nsStatus, 'ok');
});

test('CIT-345 CA7: nsStatus é null sem ns nas instruções e em sem_dominio', TAG_345, async () => {
  const { app } = appPainel();
  const { cookie, clienteId } = await contaComSessao(app);
  assert.equal((await dnsOk(app, cookie)).nsStatus, null, 'sem_dominio');
  const pedido = await semear({ clienteId, instrucoes: instrucoesPadrao({ ns: false }) });
  await gravarRegistros(pedido.dominioItemId, [{ tipo: 'NS', nome: DOMINIO, valor: NS_ORDENADOS, status: 'ok', obrigatorio: true }]);
  const corpo = await dnsOk(app, cookie);
  assert.equal(corpo.nsStatus, null);
  assert.ok(Object.hasOwn(corpo, 'nsStatus'));
});

test('CIT-345 CA7: situacao distingue os 3 valores em aguardando_publicacao', TAG_345, async () => {
  const { app } = appPainel();
  const casos = { configurado: 'aguardando_registros', aguardando_dns_externo: 'aguardando_dns_externo', divergente: 'divergente' };
  for (const [dnsEstado, situacao] of Object.entries(casos)) {
    const { cookie, clienteId } = await contaComSessao(app);
    await semear({ clienteId, dnsEstado });
    const corpo = await dnsOk(app, cookie);
    assert.equal(corpo.estado, 'aguardando_publicacao');
    assert.equal(corpo.situacao, situacao, dnsEstado);
  }
});

test('CIT-345 CA7: situacao é null fora de aguardando_publicacao e não há campo de motivo', TAG_345, async () => {
  const { app } = appPainel();
  const casos = [
    { estado: 'sem_dominio', semente: null },
    { estado: 'em_configuracao', semente: { dnsEstado: 'pendente' } },
    { estado: 'verificado', semente: { verificadoEm: T0 - HORA, iniciadaEm: T0 - 2 * HORA } },
    { estado: 'falha', semente: { dnsEstado: 'falha', motivo: MOTIVO_VALIDO } },
  ];
  for (const { estado, semente } of casos) {
    const { cookie, clienteId } = await contaComSessao(app);
    if (semente) await semear({ clienteId, ...semente });
    const resposta = await obterDns(app, cookie);
    assert.equal(resposta.statusCode, 200, resposta.body);
    const corpo = resposta.json();
    assert.equal(corpo.estado, estado);
    assert.equal(corpo.situacao, null, estado);
    assert.ok(Object.hasOwn(corpo, 'situacao'));
    assert.equal(Object.keys(corpo).some((k) => /motivo/i.test(k)), false);
    assert.ok(!resposta.body.includes(MOTIVO_VALIDO));
  }
});
