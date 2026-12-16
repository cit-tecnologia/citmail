// CIT-79 CA2 a CA13 (CA1, migração e GRANT, ficam em `inadimplencia-banco.test.js`): suspensão e reativação da caixa
// do titular por inadimplência. Asaas falso injetado (sequência de respostas por pagamento, com contador), stub HTTP da
// Skymail com cliente novo por teste, relógio injetado (T = 2026-11-30T03:00:00Z, o 1º instante elegível com vencimento
// 2026-11-20 e tolerância 10), banco temporário migrado (papel da aplicação), trava real no Redis de teste e filas
// falsas que capturam jobs e alertas. O CA2 e o CA6 usam o handler real do webhook contra o stub HTTP do Asaas. Só dados
// fictícios.
//
// SUPOSIÇÕES DE API (plano `.omc/plans/CIT-79.md`, seção "Ajustes de aprovação" prevalece; ajustar aqui quando o código
// de produção fechar):
// 1. `src/inadimplencia/job.js` exporta `JOB_INADIMPLENCIA = 'ajustar_inadimplencia'`, `FOLGA_MS` (60 000),
//    `travaInadimplenciaMs(config)` e `criarHandlerInadimplencia({ pool, adaptador, asaas, trava, filas, log, relogio,
//    dormir, config })` → `async ({ log, tentativa: { feita, maxima }, jobId }, { contaId })`. `adaptador` é o resultado de
//    `criarAdaptadorSkymail(config, { pool, relogio, dormir })`; `asaas` é `{ buscarPagamento(id) }` (resolve
//    `{ status, dueDate, subscription }` ou rejeita `ErroAsaas`); `relogio()` devolve ms; `dormir(ms)` é o do 429 do
//    Asaas (injetado e registrado). `config` é o de `carregarConfigWorker` com a flag ligada (`asaasTimeoutMs`,
//    `skymailLogSegredo`, `inadimplenciaToleranciaDias`). Trava: `trava.adquirir(contaId, ttl, 'inadimplencia')`.
//    Última tentativa = `{ feita: 1, maxima: 2 }`; "não é a última" = `{ feita: 0, maxima: 3 }`.
// 2. Erros: o repetível não é `UnrecoverableError`; o irrecuperável é `UnrecoverableError`. O código sai em `erro.code`
//    ou `erro.codigo` (ou na mensagem): `trava_ocupada`, `aguardando_incerto`, `prazo`, `limite` (repetíveis);
//    `config_invalida`, `recusado`, `caixa_inexistente`, `dados_invalidos` (irrecuperáveis).
// 3. `src/inadimplencia/consumidor.js` exporta `criarConsumidoresInadimplencia({ filas, relogio })` → registro
//    `{ inadimplencia_vencida: { eventos: ['cobranca_vencida'], tratar }, inadimplencia_paga: { eventos:
//    ['cobranca_paga'], tratar } }`. `filas.jobs.add(nome, dados, opts)` com `opts` exatamente `{ jobId, removeOnComplete:
//    true, removeOnFail: true }`.
// 4. `src/inadimplencia/laco.js` exporta `executarCicloInadimplencia({ pool, filas, log, relogio, toleranciaDias })`
//    (um ciclo da varredura; usa `filas.jobs.addBulk([{ name, data, opts }])`; nunca lança) e `montarInadimplencia({
//    config, pool, adaptador, asaas, trava, filas, log, relogio, dormir })` → `{ handlers, iniciarLaco }` (`handlers` vazio
//    e `iniciarLaco: null` com a flag desligada, como `montarVerificacaoDns`).
// 5. `consumidoresDoAmbiente({ painelHabilitado, filas, servicoEmailHabilitado, dnsHabilitado, inadimplenciaHabilitado })`
//    registra `inadimplencia_vencida` e `inadimplencia_paga` só com `inadimplenciaHabilitado` e `filas`.
// 6. Config do worker: `inadimplenciaHabilitado`, `inadimplenciaToleranciaDias`, `inadimplenciaIntervaloMs`
//    (`config.js:471-486`, já escrito).
// 7. Esquema (plano P1): `inadimplencia_cobranca (cobranca_asaas_id, assinatura_id, conta_titular_id, tipo, vencimento,
//    situacao, motivo_resolucao, resolvida_em, conferida_em)` e `inadimplencia_conta (conta_titular_id, cobranca_suspensao,
//    caixa_alvo, put_enviado_em, incerto_em, tentada_em, conferida_em, falha_codigo, falha_em)`. `banco.limpar()` limpa as
//    duas por CASCADE de `conta_titular`.
// 8. Alerta: `filas.alertas.add('inadimplencia', { tipo: 'inadimplencia', contaId, codigo }, { jobId: 'alerta-inadimplencia-
//    <contaId>-<codigo>-<feita>-<instante em ms>' })`; `montarTextoAlerta(dados)` aceita esse formato.
// 9. Logs: a corrida revertida grava uma linha com `inadimplencia: corrida revertida`; a baixa por assinatura encerrada
//    grava uma linha com `assinatura_encerrada` (código ou mensagem).
// 10. A flag desligada não exige nenhum valor novo; a ordem das chamadas ao Asaas é a das pendências abertas em
//    `conferida_em NULLS FIRST, vencimento`; o rodízio das suspensas é de 24 h por `inadimplencia_conta.conferida_em`.
// 11. O CA6 não usa o publicador real: os eventos gravados pelo webhook são consumidos com `processarEvento` e os
//    consumidores reais (a ponte outbox → consumidor é coberta em `eventos-banco.test.js`).
// 12. CA8(g) variante "rede antes do envio": o stub não recusa conexão no meio do login; a variante usa 429 no `PUT
//    active` (erro `limite`, que com certeza não saiu), e a variante de efeito incerto usa 503.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { UnrecoverableError } from 'bullmq';
import { criarClienteAsaas, ErroAsaas } from '../src/asaas/cliente.js';
import { criarHandlerWebhook } from '../src/asaas/webhook-processamento.js';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { carregarConfigWorker } from '../src/config.js';
import { consumidoresDoAmbiente, processarEvento } from '../src/eventos/consumidores.js';
import { registrarEvento } from '../src/eventos/servico.js';
import {
  criarHandlerInadimplencia, FOLGA_MS, JOB_INADIMPLENCIA, travaInadimplenciaMs,
} from '../src/inadimplencia/job.js';
import { criarConsumidoresInadimplencia } from '../src/inadimplencia/consumidor.js';
import { executarCicloInadimplencia, montarInadimplencia } from '../src/inadimplencia/laco.js';
import { criarLogger } from '../src/log.js';
import { orcamentoChamadaMs, PIOR_CASO_BANCO_MS } from '../src/provisionamento/job.js';
import { hmacRecurso } from '../src/provisionamento/repositorio.js';
import { criarAdaptadorSkymail } from '../src/skymail/index.js';
import { criarCapturaDeLog, criarSessoesTeste } from './auxiliares.js';
import { ambienteSkymail, criarRelogioFalso } from './skymail-fixtures.js';
import { criarStubAsaas } from './stub-asaas.js';
import { criarStubSkymail } from './stub-skymail.js';
import {
  criarBancoWebhook, leituraDoBruto, semearBruto, semearCliente, semearPagamentoNoStub, semearPedido,
} from './webhook-fixtures.js';

const TAG = { tag: '@CIT-79' };
const DOMINIO = 'exemplo-cliente.com.br';
const OUTRO_DOMINIO = 'outro-exemplo-cliente.com.br';
const CAIXA = `contato@${DOMINIO}`;
const OUTRA_CAIXA = `contato@${OUTRO_DOMINIO}`;
const CHAVE_PRIVADA = Buffer.from('CHAVE-MARCADOR-32-bytes-de-teste!').toString('base64');
const VENCIMENTO = '2026-11-20';
const COBRANCA = 'pay_venc_0001';
const T = Date.parse('2026-11-30T03:00:00Z');
const T0 = T - 1;
const SEGUNDO = 1000;
const HORA = 3_600_000;
const DIA = 24 * HORA;
const AMBIENTE_INADIMPLENCIA = {
  WEBHOOK_ASAAS_HABILITADO: 'true',
  ASAAS_API_KEY: 'CHAVE-FICTICIA-ASAAS',
  ASAAS_BASE_URL: 'https://sandbox.asaas.com/api/v3',
  CITMAIL_INADIMPLENCIA_HABILITADO: 'true',
  FILA_BACKOFF_MS: '30000',
};
const ROTULO_PUT = 'PUT /mailbox/{m}';
const PADRAO_VAZAMENTO = /exemplo-cliente|contato@|titular-inad/;

let banco;
let stub;
let stubAsaas;
let ctx;
let relogioFalso;
let dormidosAsaas;
let captura;
let log;
let filas;
let auditoriaAntes;
let skymailAntes;
let sequencia = 0;

before(async () => {
  banco = await criarBancoWebhook();
  stub = await criarStubSkymail({ chavePrivada: CHAVE_PRIVADA });
  stubAsaas = await criarStubAsaas();
  ctx = criarSessoesTeste();
  await ctx.pronta();
});

after(async () => {
  await ctx?.fechar();
  await stubAsaas?.fechar();
  await stub?.fechar();
  await banco?.fechar();
});

beforeEach(async () => {
  await reiniciarAmbiente();
});

// ---------------------------------------------------------------------------
// Auxiliares
// ---------------------------------------------------------------------------

async function reiniciarAmbiente() {
  await ctx.limparTravas();
  stub.limpar();
  stubAsaas.limpar();
  await banco.limpar();
  relogioFalso = criarRelogioFalso(T);
  dormidosAsaas = [];
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'debug', stream: captura.stream });
  filas = criarFilasFalsas();
  auditoriaAntes = (await banco.admin.query('SELECT COALESCE(max(id), 0) AS id FROM auditoria')).rows[0].id;
  // Nunca `TRUNCATE skymail_chamada`: conta o delta de id.
  skymailAntes = (await banco.admin.query('SELECT COALESCE(max(id), 0) AS id FROM skymail_chamada')).rows[0].id;
}

/** Filas falsas: `add` deduplica por `jobId`, como o BullMQ; `addBulk` guarda cada item. */
function criarFilasFalsas() {
  const estado = { jobs: [], alertas: [], falharAddBulk: false, falharAlertas: false };
  const adicionar = (lista) => async (name, data, opts) => {
    if (opts?.jobId !== undefined && lista.some((item) => item.opts?.jobId === opts.jobId)) return;
    lista.push({ name, data, opts });
  };
  return {
    estado,
    jobs: {
      add: adicionar(estado.jobs),
      async addBulk(itens) {
        if (estado.falharAddBulk) throw new Error('redis fora (teste)');
        for (const item of itens) estado.jobs.push({ name: item.name, data: item.data, opts: item.opts });
      },
    },
    alertas: {
      async add(name, data, opts) {
        if (estado.falharAlertas) throw new Error('redis fora (teste)');
        await adicionar(estado.alertas)(name, data, opts);
      },
    },
  };
}

function configDeTeste(extras = {}) {
  return carregarConfigWorker(ambienteSkymail(stub.baseUrl, { ...AMBIENTE_INADIMPLENCIA, ...extras }));
}

/**
 * Asaas falso: `tabela` = `{ <pagamento>: [resposta, ...] }`. Cada chamada a `buscarPagamento(id)` consome a próxima
 * resposta da sequência (a última se repete). Resposta `Error` é lançada; objeto é devolvido. `aoChamar(id, n)` roda antes
 * da resposta (permite avançar o relógio). Pagamento fora da tabela → `ErroAsaas('nao_encontrado', 404)`. Sem
 * `subscription` na resposta, vale a `asaas_assinatura_id` da pendência gravada (a do próprio pagamento).
 */
function criarAsaasFalso(tabela = {}, { aoChamar } = {}) {
  const contagem = new Map();
  const chamadas = [];
  return {
    chamadas,
    contagem: (id) => contagem.get(id) ?? 0,
    total: () => chamadas.length,
    async buscarPagamento(id) {
      chamadas.push(id);
      const n = (contagem.get(id) ?? 0) + 1;
      contagem.set(id, n);
      await aoChamar?.(id, n);
      const sequencia = tabela[id];
      if (sequencia === undefined) throw new ErroAsaas('nao_encontrado', 404);
      const resposta = sequencia[Math.min(n, sequencia.length) - 1];
      if (resposta instanceof Error) throw resposta;
      const { rows } = await banco.admin.query(
        `SELECT a.asaas_assinatura_id FROM inadimplencia_cobranca ic JOIN assinatura a ON a.id = ic.assinatura_id
          WHERE ic.cobranca_asaas_id = $1`,
        [id],
      );
      return { subscription: rows[0]?.asaas_assinatura_id ?? 'sub_ficticia', value: 49.9, ...resposta };
    },
  };
}

const overdue = (dueDate = VENCIMENTO) => ({ status: 'OVERDUE', dueDate });
const recebida = (dueDate = VENCIMENTO) => ({ status: 'RECEIVED', dueDate });
const asaasOverdue = () => criarAsaasFalso({ [COBRANCA]: [overdue()] });

function criarAdaptador(config, pool = banco.app, timeoutMs = 5000) {
  return criarAdaptadorSkymail(
    { ...config, skymailTimeoutMs: timeoutMs, skymailIntervaloMs: 0 },
    { pool, relogio: relogioFalso.relogio, dormir: relogioFalso.dormir },
  );
}

const dormirAsaas = async (ms) => {
  dormidosAsaas.push(ms);
  await relogioFalso.dormir(ms);
};

function montarHandler({
  asaas = asaasOverdue(), configExtras = {}, filasUsadas = filas, travaUsada = ctx.trava, pool = banco.app,
  adaptadorConfig,
} = {}) {
  const config = configDeTeste(configExtras);
  return criarHandlerInadimplencia({
    pool,
    adaptador: criarAdaptador(adaptadorConfig ?? config, pool),
    asaas,
    trava: travaUsada,
    filas: filasUsadas,
    log,
    relogio: relogioFalso.relogio,
    dormir: dormirAsaas,
    config,
  });
}

/** Roda o job uma vez. `tentativa` padrão: não é a última. */
function executar(contaId, { handler, tentativa = { feita: 0, maxima: 3 }, ...opcoesHandler } = {}) {
  const usado = handler ?? montarHandler(opcoesHandler);
  return usado({ log, tentativa, jobId: `inadimplencia-${contaId}` }, { contaId });
}

async function rejeicaoDe(promessa) {
  try {
    await promessa;
  } catch (erro) {
    return erro;
  }
  throw new Error('o job deveria rejeitar');
}

const codigoDe = (erro) => erro?.code ?? erro?.codigo;
const temCodigo = (erro, codigo) => codigoDe(erro) === codigo || String(erro?.message ?? '').includes(codigo);

async function esperarRepetivel(contaId, codigo, opcoes) {
  const erro = await rejeicaoDe(executar(contaId, opcoes));
  assert.ok(!(erro instanceof UnrecoverableError), `esperava erro repetível, veio UnrecoverableError (${erro.message})`);
  if (codigo !== undefined) assert.ok(temCodigo(erro, codigo), `esperava o código ${codigo}, veio ${codigoDe(erro)} / ${erro.message}`);
  return erro;
}

async function esperarIrrecuperavel(contaId, codigo, opcoes) {
  const erro = await rejeicaoDe(executar(contaId, opcoes));
  assert.ok(erro instanceof UnrecoverableError, `esperava UnrecoverableError, veio ${erro?.name}`);
  if (codigo !== undefined) assert.ok(temCodigo(erro, codigo), `esperava o código ${codigo}, veio ${codigoDe(erro)} / ${erro.message}`);
  return erro;
}

/** Pedido do cliente, com contas e domínios, domínio principal existente e (opcional) caixa e reserva. */
async function semearPedidoDoTitular({
  clienteId, dominio = DOMINIO, estado = 'ativo', assinaturaEstado = 'ativa', encerraEm = null, caixa = true,
  reserva = 'proprio', comDominios = true,
} = {}) {
  sequencia += 1;
  const cliente = clienteId ?? await semearCliente(banco.admin);
  const pedido = await semearPedido(banco.admin, {
    estado,
    clienteId: cliente,
    dominios: [{ nome: dominio, tipo: 'existente', papel: 'principal' }],
    assinaturas: {
      contas: `sub_contas_inad_${sequencia}`,
      ...(comDominios ? { dominios: `sub_dom_inad_${sequencia}` } : {}),
    },
  });
  if (assinaturaEstado !== 'ativa') {
    // `cancelamento_solicitado` exige a conta do titular (solicitação); `cenario` aplica depois de semeá-la.
    if (assinaturaEstado !== 'cancelamento_solicitado') {
      await banco.admin.query(
        'UPDATE assinatura SET estado = $2, encerra_em = $3::date WHERE id = $1',
        [pedido.assinaturaContasId, assinaturaEstado, encerraEm],
      );
    }
  }
  if (caixa) {
    const endereco = `contato@${dominio}`;
    stub.semearCaixa({ endereco });
    const donoDaReserva = reserva === 'proprio'
      ? pedido.pedidoId
      : (await semearPedido(banco.admin, { estado: 'ativo', clienteId: cliente, assinaturas: { contas: `sub_contas_outro_${sequencia}` } })).pedidoId;
    await banco.admin.query(
      `INSERT INTO provisionamento_recurso (recurso_hmac, tipo, pedido_id, post_enviado_em) VALUES ($1, 'caixa', $2, now())`,
      [hmacRecurso(endereco, configDeTeste().skymailLogSegredo), donoDaReserva],
    );
  }
  return { ...pedido, dominio, endereco: `contato@${dominio}` };
}

async function semearConta(clienteId, { estado = 'ativa', senha = true, suspensaEm = null } = {}) {
  sequencia += 1;
  const estadoGravado = estado === 'ativa' && !senha ? 'sem_senha' : estado;
  const { rows } = await banco.admin.query(
    `INSERT INTO conta_titular (cliente_id, email, estado, senha_hash) VALUES ($1, $2, $3, $4) RETURNING id`,
    [clienteId, `titular-inad-${sequencia}@exemplo-cliente.com.br`, estadoGravado, senha ? 'hash-ficticio-do-titular' : null],
  );
  if (estado === 'suspensa') {
    await banco.admin.query(
      `UPDATE conta_titular SET suspensa_em = $2::timestamptz, motivo_suspensao = 'inadimplencia' WHERE id = $1`,
      [rows[0].id, new Date(suspensaEm ?? T - DIA)],
    );
  }
  return rows[0].id;
}

async function semearPendencia({
  assinaturaId, contaId, cobranca = COBRANCA, vencimento = VENCIMENTO, tipo = 'contas', situacao = 'aberta',
  resolvidaEm = null, conferidaEm = null,
}) {
  await banco.admin.query(
    `INSERT INTO inadimplencia_cobranca (cobranca_asaas_id, assinatura_id, conta_titular_id, tipo, vencimento)
     VALUES ($1, $2, $3, $4, $5::date)`,
    [cobranca, assinaturaId, contaId, tipo, vencimento],
  );
  if (situacao !== 'aberta') {
    await banco.admin.query(
      `UPDATE inadimplencia_cobranca SET situacao = $2, motivo_resolucao = 'paga', resolvida_em = $3::timestamptz WHERE cobranca_asaas_id = $1`,
      [cobranca, situacao, new Date(resolvidaEm ?? T - HORA)],
    );
  }
  if (conferidaEm !== null) {
    await banco.admin.query(
      'UPDATE inadimplencia_cobranca SET conferida_em = $2::timestamptz WHERE cobranca_asaas_id = $1',
      [cobranca, new Date(conferidaEm)],
    );
  }
}

async function semearMarca(contaId, {
  caixaAlvo = null, putEnviadoEm = null, cobrancaSuspensao = null, conferidaEm = null, incertoEm = null,
} = {}) {
  await banco.admin.query(
    `INSERT INTO inadimplencia_conta (conta_titular_id, cobranca_suspensao, caixa_alvo, put_enviado_em, incerto_em, conferida_em)
     VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz)
     ON CONFLICT (conta_titular_id) DO UPDATE SET cobranca_suspensao = EXCLUDED.cobranca_suspensao,
       caixa_alvo = EXCLUDED.caixa_alvo, put_enviado_em = EXCLUDED.put_enviado_em, incerto_em = EXCLUDED.incerto_em,
       conferida_em = EXCLUDED.conferida_em`,
    [
      contaId, cobrancaSuspensao, caixaAlvo, putEnviadoEm === null ? null : new Date(putEnviadoEm),
      incertoEm === null ? null : new Date(incertoEm), conferidaEm === null ? null : new Date(conferidaEm),
    ],
  );
}

/**
 * Cenário padrão do plano: cliente com conta do titular, pedido `ativo` com domínio principal, reserva da caixa do próprio
 * pedido com `post_enviado_em`, caixa `active` no stub e a pendência `pay_venc_0001` aberta (vencimento 2026-11-20).
 * `contaEstado: 'suspensa'` põe a caixa do stub em `disabled`.
 */
async function cenario({
  contaEstado = 'ativa', senha = true, pendencia = true, tipoPendencia = 'contas', ...opcoesPedido
} = {}) {
  const pedido = await semearPedidoDoTitular(opcoesPedido);
  const contaId = await semearConta(pedido.clienteId, { estado: contaEstado, senha });
  if (opcoesPedido.assinaturaEstado === 'cancelamento_solicitado') {
    // O CHECK assinatura_cancelamento_check exige solicitação e data de encerramento.
    const { rows: [solicitacao] } = await banco.admin.query(
      `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
       VALUES ($1, $2, $3, 'preco', $4::date) RETURNING id`,
      [contaId, pedido.clienteId, `CAN-${String(10000000 + sequencia)}-ABCDEFGH`, opcoesPedido.encerraEm],
    );
    await banco.admin.query(
      `UPDATE assinatura SET estado = 'cancelamento_solicitado', encerra_em = $2::date, solicitacao_cancelamento_id = $3 WHERE id = $1`,
      [pedido.assinaturaContasId, opcoesPedido.encerraEm, solicitacao.id],
    );
  }
  if (pendencia) {
    await semearPendencia({
      assinaturaId: tipoPendencia === 'contas' ? pedido.assinaturaContasId : pedido.assinaturaDominiosId,
      contaId,
      tipo: tipoPendencia,
    });
  }
  if (contaEstado === 'suspensa' && opcoesPedido.caixa !== false) stub.caixa(pedido.endereco).accountstatus = 'disabled';
  return { ...pedido, contaId };
}

async function contaDoBanco(contaId) {
  return (await banco.admin.query(
    'SELECT estado, suspensa_em, motivo_suspensao FROM conta_titular WHERE id = $1', [contaId],
  )).rows[0];
}

async function marcaDoBanco(contaId) {
  return (await banco.admin.query(
    `SELECT cobranca_suspensao, caixa_alvo, put_enviado_em, incerto_em, falha_codigo, falha_em, conferida_em
       FROM inadimplencia_conta WHERE conta_titular_id = $1`,
    [contaId],
  )).rows[0];
}

async function pendenciaDoBanco(cobranca = COBRANCA) {
  return (await banco.admin.query(
    `SELECT situacao, motivo_resolucao, resolvida_em, conferida_em, tipo, vencimento::text AS vencimento,
            conta_titular_id, assinatura_id
       FROM inadimplencia_cobranca WHERE cobranca_asaas_id = $1`,
    [cobranca],
  )).rows[0];
}

async function eventosDe(nome) {
  return (await banco.admin.query(
    'SELECT chave_idempotencia, agregado_tipo, agregado_id, payload FROM evento WHERE nome = $1 ORDER BY chave_idempotencia', [nome],
  )).rows;
}

async function auditoriasDe(acao) {
  return (await banco.admin.query(
    'SELECT autor_tipo, autor_id, alvo_tipo, alvo_id, resultado, ip, detalhes FROM auditoria WHERE acao = $1 AND id > $2',
    [acao, auditoriaAntes],
  )).rows;
}

async function operacoesSkymail() {
  return (await banco.admin.query(
    'SELECT operacao FROM skymail_chamada WHERE id > $1 ORDER BY id', [skymailAntes],
  )).rows.map((r) => r.operacao);
}

const putsDoStub = () => stub.chamadasDe(ROTULO_PUT);
const statusDosPuts = () => putsDoStub().map((c) => c.corpo.accountstatus);
const alertasDe = (codigo) => filas.estado.alertas.filter((a) => a.data?.tipo === 'inadimplencia' && (codigo === undefined || a.data.codigo === codigo));
const quantosEventos = async (nome) => (await eventosDe(nome)).length;

async function avancar(ms) {
  await relogioFalso.dormir(ms);
}

function usarRelogio(instante) {
  relogioFalso = criarRelogioFalso(instante);
}

/** Alvo do `FOLGA_MS`/`PIOR_CASO_BANCO_MS`: o tempo útil da trava de uma conta com 1 caixa, contado do início do job. */
function tempoUtilMs(config) {
  return travaInadimplenciaMs(config, 1) - FOLGA_MS - PIOR_CASO_BANCO_MS;
}

async function emitirEvento(nome, agregado, payload, chave) {
  const cliente = await banco.admin.connect();
  try {
    if (typeof payload.cobrancaAsaasId === 'string' && !/^[A-Za-z0-9_]+$/.test(payload.cobrancaAsaasId)) {
      // Payload que `registrarEvento` recusaria: grava direto para provar a validação do consumidor.
      const { rows: [linha] } = await cliente.query(
        `INSERT INTO evento (nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload, request_id)
         VALUES ($1, 1, $2, $3, $4, $5::jsonb, 'req-ficticio-cit79') RETURNING id`,
        [nome, agregado.tipo, agregado.id, chave.replace(/[^A-Za-z0-9_-]/g, '_'), payload],
      );
      return linha.id;
    }
    const { id } = await registrarEvento(cliente, {
      nome, agregado, chaveIdempotencia: chave, payload, requestId: 'req-ficticio-cit79',
    });
    return id;
  } finally {
    cliente.release();
  }
}

const emitirVencida = (pedido, cobranca = COBRANCA, extras = {}) => emitirEvento(
  'cobranca_vencida',
  { tipo: 'assinatura', id: extras.assinaturaId ?? pedido.assinaturaContasId },
  {
    clienteId: extras.clienteId ?? pedido.clienteId,
    assinaturaId: extras.assinaturaId ?? pedido.assinaturaContasId,
    cobrancaAsaasId: cobranca,
    vencimento: extras.vencimento ?? VENCIMENTO,
  },
  `cobranca_vencida-${cobranca}-${(sequencia += 1)}`,
);

const emitirPaga = (pedido, cobranca = COBRANCA, assinaturaId = pedido.assinaturaContasId) => emitirEvento(
  'cobranca_paga',
  { tipo: 'assinatura', id: assinaturaId },
  { clienteId: pedido.clienteId, assinaturaId, cobrancaAsaasId: cobranca },
  `cobranca_paga-${cobranca}-${(sequencia += 1)}`,
);

async function rodarConsumidores(nomeEvento, eventoId, filasUsadas = filas) {
  const registro = criarConsumidoresInadimplencia({ filas: filasUsadas, relogio: relogioFalso.relogio });
  for (const [consumidor, definicao] of Object.entries(registro)) {
    if (!definicao.eventos.includes(nomeEvento)) continue;
    await processarEvento({ pool: banco.app, consumidor, tratar: definicao.tratar, log }, { eventoId });
  }
}

/** Consome com os consumidores reais todo evento `nome` já gravado (a marca de `evento_processado` evita repetir). */
async function consumirEventosGravados(nomeEvento) {
  const { rows } = await banco.admin.query('SELECT id FROM evento WHERE nome = $1 ORDER BY id', [nomeEvento]);
  for (const evento of rows) await rodarConsumidores(nomeEvento, evento.id);
}

function ciclo(opcoes = {}) {
  return executarCicloInadimplencia({
    pool: banco.app, filas, log, relogio: relogioFalso.relogio, toleranciaDias: 10, ...opcoes,
  });
}

const contasEnfileiradas = () => filas.estado.jobs.map((j) => j.data.contaId);

// ---------------------------------------------------------------------------
// CA2: cobranca_paga no webhook (handler real, stub HTTP do Asaas)
// ---------------------------------------------------------------------------

function handlerDoWebhook() {
  return criarHandlerWebhook({
    pool: banco.app,
    asaas: criarClienteAsaas({ baseUrl: stubAsaas.baseUrl, apiKey: 'CHAVE-FICTICIA', timeoutMs: 1000 }),
    filas: { jobs: { async addBulk() {} }, alertas: { async add() {}, async addBulk() {} } },
    log,
  });
}

async function processarBruto(brutoId) {
  await handlerDoWebhook()({ log }, { brutoId, requestId: 'req-teste-cit79' });
  return leituraDoBruto(banco.admin, brutoId);
}

/** Bruto + pagamento do stub do Asaas para a assinatura `contas` do pedido. */
async function brutoDeContas(pedido, {
  evento = 'PAYMENT_CONFIRMED', status = 'CONFIRMED', pagamentoId, assinatura, valor = 49.9, vencimento = '2026-12-10',
}) {
  const referencia = `pedido:${pedido.pedidoId}:contas`;
  semearPagamentoNoStub(stubAsaas, {
    id: pagamentoId, subscription: assinatura, status, value: valor, dueDate: vencimento, externalReference: referencia,
  });
  return semearBruto(banco.admin, {
    evento, pagamentoId, assinaturaId: assinatura, status, valorCentavos: Math.round(valor * 100), vencimento,
    referenciaExterna: referencia,
  });
}

async function brutoDeDominios(pedido, { pagamentoId, assinatura, evento = 'PAYMENT_CONFIRMED', status = 'CONFIRMED' }) {
  const referencia = `pedido:${pedido.pedidoId}:dominios`;
  semearPagamentoNoStub(stubAsaas, {
    id: pagamentoId, subscription: assinatura, status, value: 40, dueDate: '2026-12-10', externalReference: referencia,
  });
  return semearBruto(banco.admin, {
    evento, pagamentoId, assinaturaId: assinatura, status, valorCentavos: 4000, vencimento: '2026-12-10', referenciaExterna: referencia,
  });
}

/** Pedido recém-criado (aguardando pagamento) cujo 1º pagamento das contas já foi processado, depois `ativo`. */
async function pedidoComPrimeiroPagamento({ comDominios = false } = {}) {
  sequencia += 1;
  const assinaturas = { contas: `sub_contas_cob_${sequencia}`, ...(comDominios ? { dominios: `sub_dom_cob_${sequencia}` } : {}) };
  const pedido = await semearPedido(banco.admin, {
    estado: 'aguardando_pagamento',
    dominios: [{ nome: 'exemplo-novo.com.br', tipo: 'novo', papel: 'principal' }],
    assinaturas,
  });
  const bruto = await brutoDeContas(pedido, { pagamentoId: `pay_prim_${sequencia}`, assinatura: assinaturas.contas });
  await processarBruto(bruto);
  await banco.admin.query("UPDATE pedido SET estado = 'ativo' WHERE id = $1", [pedido.pedidoId]);
  return { ...pedido, assinaturas };
}

test('CIT-79 CA2: pagamento seguinte das contas emite um único cobranca_paga com o payload exato e bruto processado', TAG, async () => {
  const pedido = await pedidoComPrimeiroPagamento();
  const bruto = await brutoDeContas(pedido, { pagamentoId: 'pay_seg_0002', assinatura: pedido.assinaturas.contas });

  const leitura = await processarBruto(bruto);

  assert.equal(leitura.situacao, 'processado');
  assert.equal(leitura.codigo, 'cobranca_paga');
  const eventos = await eventosDe('cobranca_paga');
  assert.equal(eventos.length, 1);
  assert.equal(eventos[0].agregado_tipo, 'assinatura');
  assert.equal(eventos[0].agregado_id, pedido.assinaturaContasId);
  assert.equal(eventos[0].chave_idempotencia, 'cobranca_paga-pay_seg_0002');
  assert.deepEqual(eventos[0].payload, {
    clienteId: pedido.clienteId, assinaturaId: pedido.assinaturaContasId, cobrancaAsaasId: 'pay_seg_0002',
  });
});

test('CIT-79 CA2: PAYMENT_RECEIVED do mesmo pagamento fica ignorado como pagamento_repetido e o total segue 1 evento', TAG, async () => {
  const pedido = await pedidoComPrimeiroPagamento();
  await processarBruto(await brutoDeContas(pedido, { pagamentoId: 'pay_seg_0002', assinatura: pedido.assinaturas.contas }));
  const repetido = await brutoDeContas(pedido, {
    pagamentoId: 'pay_seg_0002', assinatura: pedido.assinaturas.contas, evento: 'PAYMENT_RECEIVED', status: 'RECEIVED',
  });

  const leitura = await processarBruto(repetido);

  assert.equal(leitura.situacao, 'ignorado');
  assert.equal(leitura.codigo, 'pagamento_repetido');
  assert.equal(await quantosEventos('cobranca_paga'), 1);
});

test('CIT-79 CA2: pagamento seguinte da assinatura de domínios emite um cobranca_paga com o assinaturaId dela', TAG, async () => {
  const pedido = await pedidoComPrimeiroPagamento({ comDominios: true });
  await processarBruto(await brutoDeDominios(pedido, { pagamentoId: 'pay_dom_prim', assinatura: pedido.assinaturas.dominios }));
  const seguinte = await brutoDeDominios(pedido, { pagamentoId: 'pay_dom_seg', assinatura: pedido.assinaturas.dominios });

  const leitura = await processarBruto(seguinte);

  assert.equal(leitura.codigo, 'cobranca_paga');
  const eventos = await eventosDe('cobranca_paga');
  assert.equal(eventos.length, 1);
  assert.equal(eventos[0].payload.assinaturaId, pedido.assinaturaDominiosId);
  assert.equal(eventos[0].chave_idempotencia, 'cobranca_paga-pay_dom_seg');
});

test('CIT-79 CA2: valor fora dos aceitos fica divergente com valor_divergente e sem evento', TAG, async () => {
  const pedido = await pedidoComPrimeiroPagamento();
  const bruto = await brutoDeContas(pedido, { pagamentoId: 'pay_seg_0003', assinatura: pedido.assinaturas.contas, valor: 10 });

  const leitura = await processarBruto(bruto);

  assert.equal(leitura.situacao, 'divergente');
  assert.equal(leitura.codigo, 'valor_divergente');
  assert.equal(await quantosEventos('cobranca_paga'), 0);
});

test('CIT-79 CA2: o 1º pagamento do pedido continua com pedido_pago e sem cobranca_paga', TAG, async () => {
  sequencia += 1;
  const assinatura = `sub_contas_prim_${sequencia}`;
  const pedido = await semearPedido(banco.admin, { estado: 'aguardando_pagamento', assinaturas: { contas: assinatura } });
  const bruto = await brutoDeContas(pedido, { pagamentoId: 'pay_prim_unico', assinatura });

  const leitura = await processarBruto(bruto);

  assert.equal(leitura.situacao, 'processado');
  assert.equal(await quantosEventos('cobranca_paga'), 0);
  assert.equal((await eventosDe('pedido_pago')).length, 1);
});

// ---------------------------------------------------------------------------
// CA3: pendência por cobranca_vencida
// ---------------------------------------------------------------------------

async function pendenciasGravadas() {
  return (await banco.admin.query('SELECT count(*)::int AS n FROM inadimplencia_cobranca')).rows[0].n;
}

test('CIT-79 CA3: cobranca_vencida de contas com pedido ativo grava uma pendência aberta com os valores do evento', TAG, async () => {
  const pedido = await cenario({ pendencia: false });
  const eventoId = await emitirVencida(pedido);

  await rodarConsumidores('cobranca_vencida', eventoId);

  const linha = await pendenciaDoBanco();
  assert.equal(linha.situacao, 'aberta');
  assert.equal(linha.tipo, 'contas');
  assert.equal(linha.vencimento, '2026-11-20');
  assert.equal(linha.conta_titular_id, pedido.contaId);
  assert.equal(linha.assinatura_id, pedido.assinaturaContasId);
});

test('CIT-79 CA3: o mesmo evento reprocessado (marca apagada) mantém uma única linha', TAG, async () => {
  const pedido = await cenario({ pendencia: false });
  const eventoId = await emitirVencida(pedido);
  await rodarConsumidores('cobranca_vencida', eventoId);
  await banco.admin.query('DELETE FROM evento_processado');

  await rodarConsumidores('cobranca_vencida', eventoId);

  assert.equal(await pendenciasGravadas(), 1);
});

test('CIT-79 CA3: cobranca_vencida da assinatura de domínios grava tipo dominios', TAG, async () => {
  const pedido = await cenario({ pendencia: false });
  const eventoId = await emitirVencida(pedido, 'pay_dom_venc_0001', { assinaturaId: pedido.assinaturaDominiosId });

  await rodarConsumidores('cobranca_vencida', eventoId);

  assert.equal((await pendenciaDoBanco('pay_dom_venc_0001')).tipo, 'dominios');
});

test('CIT-79 CA3: cliente sem conta do titular não grava pendência e só registra log', TAG, async () => {
  const pedido = await semearPedidoDoTitular();
  const eventoId = await emitirVencida(pedido);

  await rodarConsumidores('cobranca_vencida', eventoId);

  assert.equal(await pendenciasGravadas(), 0);
  assert.match(captura.texto(), /sem_conta/);
});

test('CIT-79 CA3: evento da 1ª fatura de um pedido novo em aguardando_pagamento não grava pendência (log pedido_inativo)', TAG, async () => {
  const antigo = await cenario({ pendencia: false });
  const novo = await semearPedidoDoTitular({ clienteId: antigo.clienteId, estado: 'aguardando_pagamento', dominio: OUTRO_DOMINIO, caixa: false });
  const eventoId = await emitirVencida(novo, 'pay_novo_0001');

  await rodarConsumidores('cobranca_vencida', eventoId);

  assert.equal(await pendenciasGravadas(), 0);
  assert.match(captura.texto(), /pedido_inativo/);
});

for (const [rotulo, extras, cobranca] of [
  ['assinaturaId de outro cliente', 'OUTRO_CLIENTE', COBRANCA],
  ['cobrancaAsaasId fora do formato', {}, 'pay venc/0001'],
  ['vencimento fora de AAAA-MM-DD', { vencimento: '20/11/2026' }, COBRANCA],
]) {
  test(`CIT-79 CA3: payload inválido (${rotulo}) rejeita com UnrecoverableError e sem linha`, TAG, async () => {
    const pedido = await cenario({ pendencia: false });
    const extrasUsados = extras === 'OUTRO_CLIENTE' ? { clienteId: await semearCliente(banco.admin) } : extras;
    const eventoId = await emitirVencida(pedido, cobranca, extrasUsados);

    const erro = await rejeicaoDe(rodarConsumidores('cobranca_vencida', eventoId));

    assert.ok(erro instanceof UnrecoverableError, `veio ${erro?.name}`);
    assert.equal(await pendenciasGravadas(), 0);
  });
}

// ---------------------------------------------------------------------------
// CA4: suspensão
// ---------------------------------------------------------------------------

test('CIT-79 CA4: varredura em T enfileira um job por conta com jobId, data e opções exatos', TAG, async () => {
  const { contaId } = await cenario();

  await ciclo();

  assert.deepEqual(filas.estado.jobs, [{
    name: 'ajustar_inadimplencia',
    data: { contaId },
    opts: { jobId: `inadimplencia-${contaId}`, removeOnComplete: true, removeOnFail: true },
  }]);
});

test('CIT-79 CA4: varredura um milissegundo antes da tolerância (T0) não enfileira job', TAG, async () => {
  await cenario();
  usarRelogio(T0);

  await ciclo();

  assert.equal(filas.estado.jobs.length, 0);
});

test('CIT-79 CA4: job com o Asaas OVERDUE nas duas releituras suspende a caixa uma única vez e conclui o estado', TAG, async () => {
  const { contaId, endereco } = await cenario();

  await executar(contaId);

  const puts = putsDoStub();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].caminho, `/mailbox/${endereco}`);
  assert.equal(puts[0].corpo.accountstatus, 'disabled');
  assert.deepEqual((await operacoesSkymail()).sort(), ['login', 'suspenderCaixa']);
  const conta = await contaDoBanco(contaId);
  assert.equal(conta.estado, 'suspensa');
  assert.equal(conta.suspensa_em.getTime(), T);
  assert.equal(conta.motivo_suspensao, 'inadimplencia');
  const marca = await marcaDoBanco(contaId);
  assert.equal(marca.caixa_alvo, null);
  assert.equal(marca.put_enviado_em, null);
  assert.equal(stub.caixa(endereco).accountstatus, 'disabled');
});

test('CIT-79 CA4: a suspensão grava um conta_suspensa com chave e payload exatos', TAG, async () => {
  const { contaId } = await cenario();

  await executar(contaId);

  const eventos = await eventosDe('conta_suspensa');
  assert.equal(eventos.length, 1);
  assert.equal(eventos[0].agregado_tipo, 'conta_titular');
  assert.equal(eventos[0].agregado_id, contaId);
  assert.equal(eventos[0].chave_idempotencia, `conta_suspensa-${contaId}-${T}`);
  // CIT-80: `suspensaEm` ISO igual ao `suspensa_em` gravado.
  const { suspensa_em: suspensaEm } = await contaDoBanco(contaId);
  assert.deepEqual(eventos[0].payload, {
    contaId, cobrancaAsaasId: 'pay_venc_0001', motivo: 'inadimplencia', suspensaEm: suspensaEm.toISOString(),
  });
});

test('CIT-79 CA4: a suspensão grava uma auditoria conta_suspensa do sistema com detalhes exatos', TAG, async () => {
  const { contaId } = await cenario();

  await executar(contaId);

  const auditorias = await auditoriasDe('conta_suspensa');
  assert.equal(auditorias.length, 1);
  assert.equal(auditorias[0].autor_tipo, 'sistema');
  assert.equal(auditorias[0].autor_id, null);
  assert.equal(auditorias[0].alvo_tipo, 'conta');
  assert.equal(auditorias[0].alvo_id, contaId);
  assert.equal(auditorias[0].resultado, 'sucesso');
  assert.equal(auditorias[0].ip, null);
  assert.deepEqual(auditorias[0].detalhes, { motivo: 'inadimplencia', cobrancaAsaasId: 'pay_venc_0001' });
});

test('CIT-79 CA4: job chamado direto em T0 não envia PUT e deixa a conta ativa', TAG, async () => {
  const { contaId } = await cenario();
  usarRelogio(T0);

  await executar(contaId);

  assert.equal(putsDoStub().length, 0);
  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
});

test('CIT-79 CA4: cobrança já paga na 1ª releitura não envia PUT e quita a pendência com paga e resolvida_em = T', TAG, async () => {
  const { contaId } = await cenario();

  await executar(contaId, { asaas: criarAsaasFalso({ [COBRANCA]: [recebida()] }) });

  assert.equal(putsDoStub().length, 0);
  const pendencia = await pendenciaDoBanco();
  assert.equal(pendencia.situacao, 'quitada');
  assert.equal(pendencia.motivo_resolucao, 'paga');
  assert.equal(pendencia.resolvida_em.getTime(), T);
  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
});

test('CIT-79 CA4: conta sem_senha também é suspensa', TAG, async () => {
  const { contaId } = await cenario({ senha: false });

  await executar(contaId);

  assert.equal((await contaDoBanco(contaId)).estado, 'suspensa');
  assert.equal(putsDoStub().length, 1);
});

test('CIT-79 CA4: tolerância 15 em T não envia PUT', TAG, async () => {
  const { contaId } = await cenario();

  await executar(contaId, { configExtras: { CITMAIL_INADIMPLENCIA_TOLERANCIA_DIAS: '15' } });

  assert.equal(putsDoStub().length, 0);
  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
});

test('CIT-79 CA4: assinatura em cancelamento_solicitado ainda vigente (encerra_em 2026-12-31) é suspensa', TAG, async () => {
  const { contaId } = await cenario({ assinaturaEstado: 'cancelamento_solicitado', encerraEm: '2026-12-31' });

  await executar(contaId);

  assert.equal((await contaDoBanco(contaId)).estado, 'suspensa');
  assert.equal(putsDoStub().length, 1);
});

// ---------------------------------------------------------------------------
// CA5: reativação
// ---------------------------------------------------------------------------

async function cenarioSuspensa(opcoes = {}) {
  const dados = await cenario({ contaEstado: 'suspensa', ...opcoes });
  await semearMarca(dados.contaId, { cobrancaSuspensao: COBRANCA });
  return dados;
}

test('CIT-79 CA5: consumidor de cobranca_paga quita a pendência e enfileira o job com jobId -pago-<cobrança>', TAG, async () => {
  const pedido = await cenarioSuspensa();
  const eventoId = await emitirPaga(pedido);

  await rodarConsumidores('cobranca_paga', eventoId);

  assert.equal((await pendenciaDoBanco()).situacao, 'quitada');
  assert.deepEqual(filas.estado.jobs, [{
    name: 'ajustar_inadimplencia',
    data: { contaId: pedido.contaId },
    opts: { jobId: `inadimplencia-${pedido.contaId}-pago-pay_venc_0001`, removeOnComplete: true, removeOnFail: true },
  }]);
});

for (const [rotulo, senha, estadoFinal] of [['com senha', true, 'ativa'], ['sem senha', false, 'sem_senha']]) {
  test(`CIT-79 CA5: job com o Asaas RECEIVED reativa a caixa e devolve a conta ${rotulo} a ${estadoFinal}`, TAG, async () => {
    const { contaId, endereco } = await cenarioSuspensa({ senha });

    await executar(contaId, { asaas: criarAsaasFalso({ [COBRANCA]: [recebida()] }) });

    assert.deepEqual(statusDosPuts(), ['active']);
    const conta = await contaDoBanco(contaId);
    assert.equal(conta.estado, estadoFinal);
    assert.equal(conta.suspensa_em, null);
    assert.equal(conta.motivo_suspensao, null);
    const marca = await marcaDoBanco(contaId);
    assert.equal(marca.cobranca_suspensao, null);
    assert.equal(marca.caixa_alvo, null);
    assert.equal(marca.put_enviado_em, null);
    assert.equal(stub.caixa(endereco).accountstatus, 'active');
  });
}

test('CIT-79 CA5: a reativação grava um conta_reativada com chave e payload exatos e uma auditoria do sistema', TAG, async () => {
  const { contaId } = await cenarioSuspensa();
  // CIT-80: `suspensaEm` ISO igual ao `suspensa_em` gravado antes da reativação (que o zera).
  const { suspensa_em: suspensaEm } = await contaDoBanco(contaId);

  await executar(contaId, { asaas: criarAsaasFalso({ [COBRANCA]: [recebida()] }) });

  const eventos = await eventosDe('conta_reativada');
  assert.equal(eventos.length, 1);
  assert.equal(eventos[0].chave_idempotencia, `conta_reativada-${contaId}-${T - DIA}`);
  assert.deepEqual(eventos[0].payload, { contaId, cobrancaAsaasId: 'pay_venc_0001', suspensaEm: suspensaEm.toISOString() });
  const auditorias = await auditoriasDe('conta_reativada');
  assert.equal(auditorias.length, 1);
  assert.equal(auditorias[0].autor_tipo, 'sistema');
  assert.equal(auditorias[0].alvo_id, contaId);
  assert.deepEqual(auditorias[0].detalhes, { motivo: 'inadimplencia', cobrancaAsaasId: 'pay_venc_0001' });
});

test('CIT-79 CA5: outra cobrança de contas ainda OVERDUE mantém a conta suspensa e sem PUT', TAG, async () => {
  const pedido = await cenarioSuspensa();
  await semearPendencia({ assinaturaId: pedido.assinaturaContasId, contaId: pedido.contaId, cobranca: 'pay_venc_0002', vencimento: '2026-11-22' });
  const asaas = criarAsaasFalso({ [COBRANCA]: [recebida()], pay_venc_0002: [overdue('2026-11-22')] });

  await executar(pedido.contaId, { asaas });

  assert.equal(putsDoStub().length, 0);
  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'suspensa');
  assert.equal(await quantosEventos('conta_reativada'), 0);
});

test('CIT-79 CA5: cobranca_paga da assinatura de domínios não enfileira job', TAG, async () => {
  const pedido = await cenarioSuspensa();
  await semearPendencia({
    assinaturaId: pedido.assinaturaDominiosId, contaId: pedido.contaId, cobranca: 'pay_dom_venc_0001', tipo: 'dominios',
  });
  const eventoId = await emitirPaga(pedido, 'pay_dom_venc_0001', pedido.assinaturaDominiosId);

  await rodarConsumidores('cobranca_paga', eventoId);

  assert.equal(filas.estado.jobs.length, 0);
});

// ---------------------------------------------------------------------------
// CA6: ciclo completo e idempotência (handlers reais do webhook e dos consumidores)
// ---------------------------------------------------------------------------

test('CIT-79 CA6: vencida, varredura em T, suspensão, pagamento e reativação sem chamada manual e sem duplicar', TAG, async () => {
  const pedido = await cenario({ pendencia: false });
  const referencia = `pedido:${pedido.pedidoId}:contas`;
  const assinatura = (await banco.admin.query('SELECT asaas_assinatura_id FROM assinatura WHERE id = $1', [pedido.assinaturaContasId])).rows[0].asaas_assinatura_id;
  const asaasReal = criarClienteAsaas({ baseUrl: stubAsaas.baseUrl, apiKey: 'CHAVE-FICTICIA', timeoutMs: 1000 });
  const semearNoStub = (status) => semearPagamentoNoStub(stubAsaas, {
    id: COBRANCA, subscription: assinatura, status, value: 49.9, dueDate: VENCIMENTO, externalReference: referencia,
  });
  const entregar = async (evento, status) => processarBruto(await semearBruto(banco.admin, {
    evento, pagamentoId: COBRANCA, assinaturaId: assinatura, status, valorCentavos: 4990, vencimento: VENCIMENTO,
    referenciaExterna: referencia,
  }));
  const rodarJobs = async () => {
    for (const job of filas.estado.jobs) await executar(job.data.contaId, { asaas: asaasReal });
  };

  semearNoStub('OVERDUE');
  await entregar('PAYMENT_OVERDUE', 'OVERDUE');
  await entregar('PAYMENT_OVERDUE', 'OVERDUE');
  await consumirEventosGravados('cobranca_vencida');
  await ciclo();
  await rodarJobs();
  await rodarJobs();
  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'suspensa');

  semearNoStub('RECEIVED');
  await entregar('PAYMENT_CONFIRMED', 'CONFIRMED');
  await entregar('PAYMENT_RECEIVED', 'RECEIVED');
  await consumirEventosGravados('cobranca_paga');
  await rodarJobs();
  await rodarJobs();

  for (const nome of ['cobranca_vencida', 'cobranca_paga', 'conta_suspensa', 'conta_reativada']) {
    assert.equal(await quantosEventos(nome), 1, `exatamente 1 ${nome}`);
  }
  const contagem = { disabled: 0, active: 0 };
  for (const status of statusDosPuts()) contagem[status] += 1;
  assert.deepEqual(contagem, { disabled: 1, active: 1 });
  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'ativa');
  assert.equal((await marcaDoBanco(pedido.contaId)).caixa_alvo, null);
});

// ---------------------------------------------------------------------------
// CA7: corrida e concorrência
// ---------------------------------------------------------------------------

test('CIT-79 CA7: pagamento entre as duas releituras desfaz o PUT, deixa a conta ativa e não emite evento nem auditoria', TAG, async () => {
  const { contaId } = await cenario();
  const asaas = criarAsaasFalso({ [COBRANCA]: [overdue(), recebida()] });

  await executar(contaId, { asaas });

  assert.deepEqual(statusDosPuts(), ['disabled', 'active']);
  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
  assert.equal(await quantosEventos('conta_suspensa'), 0);
  assert.equal(await quantosEventos('conta_reativada'), 0);
  assert.equal((await auditoriasDe('conta_suspensa')).length + (await auditoriasDe('conta_reativada')).length, 0);
  assert.match(captura.texto(), /corrida revertida/);
  assert.equal((await pendenciaDoBanco()).situacao, 'quitada');
  assert.equal((await marcaDoBanco(contaId)).caixa_alvo, null);
  assert.equal(stub.caixa(`contato@${DOMINIO}`).accountstatus, 'active');
});

test('CIT-79 CA7: dois jobs da mesma conta em paralelo resolvem um e rejeitam o outro com trava_ocupada, com um único PUT', TAG, async () => {
  for (let repeticao = 0; repeticao < 3; repeticao += 1) {
    await reiniciarAmbiente();
    const { contaId } = await cenario();
    stub.definir(ROTULO_PUT, { atrasoMs: 300 });

    const resultados = await Promise.allSettled([executar(contaId), executar(contaId)]);

    assert.equal(resultados.filter((r) => r.status === 'fulfilled').length, 1, `repetição ${repeticao}`);
    const rejeitado = resultados.find((r) => r.status === 'rejected');
    assert.ok(rejeitado, `repetição ${repeticao}`);
    assert.ok(!(rejeitado.reason instanceof UnrecoverableError), 'trava ocupada é repetível');
    assert.ok(temCodigo(rejeitado.reason, 'trava_ocupada'));
    assert.equal(putsDoStub().length, 1, `repetição ${repeticao}`);
  }
});

test('CIT-79 CA7: job do pagamento com a trava ocupada falha repetível e, depois da liberação, reativa', TAG, async () => {
  const { contaId } = await cenarioSuspensa();
  const asaas = criarAsaasFalso({ [COBRANCA]: [recebida()] });
  const token = await ctx.trava.adquirir(contaId, 60_000, 'inadimplencia');
  assert.ok(token, 'a trava do teste deveria ser adquirida');

  await esperarRepetivel(contaId, 'trava_ocupada', { asaas });
  assert.equal(putsDoStub().length, 0);
  await ctx.trava.liberar(contaId, token, 'inadimplencia');
  await executar(contaId, { asaas });

  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
  assert.deepEqual(statusDosPuts(), ['active']);
  assert.equal(await quantosEventos('conta_reativada'), 1);
});

test('CIT-79 CA7: sem orçamento para o PUT disabled mais a volta o job adia por prazo antes de qualquer requisição à Skymail', TAG, async () => {
  const { contaId } = await cenario();
  const config = configDeTeste();
  const orcamento = orcamentoChamadaMs(config);
  // Na 1ª releitura o relógio avança até sobrar `2 × orçamento`: cabe o PUT disabled (1 × orçamento), mas não ele mais a
  // 2ª releitura mais o PUT active (2 × orçamento + timeout do Asaas).
  const asaas = criarAsaasFalso({ [COBRANCA]: [overdue()] }, {
    aoChamar: async (_id, n) => { if (n === 1) await avancar(tempoUtilMs(config) - 2 * orcamento); },
  });

  const erro = await esperarRepetivel(contaId, 'prazo', { asaas });

  assert.equal(codigoDe(erro), 'prazo');
  assert.equal(stub.chamadas.length, 0, 'nenhuma requisição à Skymail, nem login');
  assert.equal((await marcaDoBanco(contaId))?.caixa_alvo ?? null, null, 'marca nascida nesta execução limpa');
  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
});

// ---------------------------------------------------------------------------
// CA8: padrões da #68 e máquina da marca
// ---------------------------------------------------------------------------

test('CIT-79 CA8: 503 no PUT disabled grava incerto_em, mantém a marca e a conta ativa', TAG, async () => {
  const { contaId } = await cenario();
  stub.definir(ROTULO_PUT, { status: 503 });

  await esperarRepetivel(contaId);

  const marca = await marcaDoBanco(contaId);
  assert.equal(marca.incerto_em.getTime(), T);
  assert.equal(marca.caixa_alvo, 'disabled');
  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
});

test('CIT-79 CA8: reexecução 29 s depois do efeito incerto adia sem nenhuma requisição ao Asaas ou à Skymail', TAG, async () => {
  const { contaId } = await cenario();
  const asaas = asaasOverdue();
  stub.definir(ROTULO_PUT, { status: 503 });
  await esperarRepetivel(contaId, undefined, { asaas });
  const requisicoesAntes = stub.chamadas.length;
  const leiturasAntes = asaas.total();
  await avancar(29 * SEGUNDO);

  await esperarRepetivel(contaId, 'aguardando_incerto', { asaas });

  assert.equal(stub.chamadas.length, requisicoesAntes);
  assert.equal(asaas.total(), leiturasAntes);
});

test('CIT-79 CA8: reexecução 30 s depois envia novo PUT disabled, conclui a suspensão e zera incerto_em', TAG, async () => {
  const { contaId } = await cenario();
  stub.definir(ROTULO_PUT, { status: 503 });
  await esperarRepetivel(contaId);
  stub.definir(ROTULO_PUT, undefined);
  await avancar(30 * SEGUNDO);

  await executar(contaId);

  assert.equal((await contaDoBanco(contaId)).estado, 'suspensa');
  const marca = await marcaDoBanco(contaId);
  assert.equal(marca.incerto_em, null);
  assert.equal(marca.caixa_alvo, null);
});

for (const [rotulo, preparar] of [
  ['rede antes do envio', () => ({ adaptadorConfig: { ...configDeTeste(), skymailBaseUrl: 'http://127.0.0.1:1' } })],
  ['limite (429) no PUT', () => { stub.definir(ROTULO_PUT, { status: 429 }); return {}; }],
]) {
  test(`CIT-79 CA8: erro que com certeza não saiu (${rotulo}) com marca nascida na execução e zero PUT aplicado limpa a marca`, TAG, async () => {
    const { contaId } = await cenario();
    const opcoes = preparar();

    await esperarRepetivel(contaId, undefined, opcoes);

    assert.equal((await marcaDoBanco(contaId))?.caixa_alvo ?? null, null);
    assert.equal((await marcaDoBanco(contaId))?.put_enviado_em ?? null, null);
    assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
  });
}

test('CIT-79 CA8: a mesma falha com marca herdada de execução anterior mantém a marca', TAG, async () => {
  const { contaId } = await cenario();
  await semearMarca(contaId, { caixaAlvo: 'disabled', putEnviadoEm: T - HORA });
  stub.definir(ROTULO_PUT, { status: 429 });

  await esperarRepetivel(contaId);

  assert.equal((await marcaDoBanco(contaId)).caixa_alvo, 'disabled');
});

test('CIT-79 CA8: na última tentativa um 5xx deixa a conta ativa e dispara um único alerta esgotado com o jobId do plano', TAG, async () => {
  const { contaId } = await cenario();
  stub.definir(ROTULO_PUT, { status: 503 });

  await esperarRepetivel(contaId, undefined, { tentativa: { feita: 1, maxima: 2 } });

  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
  const alertas = alertasDe('esgotado');
  assert.equal(alertas.length, 1);
  assert.deepEqual(alertas[0].data, { tipo: 'inadimplencia', contaId, codigo: 'esgotado' });
  assert.equal(alertas[0].opts.jobId, `alerta-inadimplencia-${contaId}-esgotado-1-${T}`);
});

test('CIT-79 CA8: a mesma falha na execução seguinte não gera alerta novo e o sucesso posterior zera falha_codigo', TAG, async () => {
  const { contaId } = await cenario();
  stub.definir(ROTULO_PUT, { status: 503 });
  await esperarRepetivel(contaId, undefined, { tentativa: { feita: 1, maxima: 2 } });
  await avancar(30 * SEGUNDO);

  await esperarRepetivel(contaId, undefined, { tentativa: { feita: 1, maxima: 2 } });

  assert.equal(alertasDe().length, 1, 'o CAS de falha_codigo não gravou, então não há alerta novo');
  assert.equal((await marcaDoBanco(contaId)).falha_codigo, 'esgotado');
  stub.definir(ROTULO_PUT, undefined);
  await avancar(30 * SEGUNDO);

  await executar(contaId);

  assert.equal((await marcaDoBanco(contaId)).falha_codigo, null);
});

test('CIT-79 CA8: 404 no PUT é irrecuperável com caixa_inexistente e um alerta', TAG, async () => {
  const { contaId } = await cenario();
  stub.definir(ROTULO_PUT, { status: 404 });

  await esperarIrrecuperavel(contaId, 'caixa_inexistente');

  assert.equal(alertasDe('caixa_inexistente').length, 1);
});

test('CIT-79 CA8: nao_autorizado da Skymail é irrecuperável com config_invalida e um alerta', TAG, async () => {
  const { contaId } = await cenario();
  stub.definir('POST /auth/login', { status: 401 });

  await esperarIrrecuperavel(contaId, 'config_invalida');

  assert.equal(alertasDe('config_invalida').length, 1);
});

test('CIT-79 CA8: marca disabled com a conta ativa e a pendência quitada envia PUT active, limpa a marca e não emite evento', TAG, async () => {
  const { contaId, endereco } = await cenario({ pendencia: false });
  await semearPendencia({ assinaturaId: (await banco.admin.query('SELECT id FROM assinatura WHERE tipo = $1', ['contas'])).rows[0].id, contaId, situacao: 'quitada' });
  await semearMarca(contaId, { caixaAlvo: 'disabled', putEnviadoEm: T - HORA });
  stub.caixa(endereco).accountstatus = 'disabled';

  await executar(contaId);

  assert.deepEqual(statusDosPuts(), ['active']);
  assert.equal((await marcaDoBanco(contaId)).caixa_alvo, null);
  assert.equal(stub.caixa(endereco).accountstatus, 'active');
  assert.equal(await quantosEventos('conta_suspensa'), 0);
  assert.equal(await quantosEventos('conta_reativada'), 0);
});

for (const adicionais of [0, 3]) {
  test(`CIT-79 CA8: a trava do job vive travaInadimplenciaMs(config, caixas), com as ${adicionais + 1} caixas da conta`, TAG, async () => {
    const pedido = await cenario();
    await semearAdicionais(pedido, adicionais);
    const config = configDeTeste();
    // CIT-84: as caixas são as da conta, não o teto de 20.
    const esperado = (1 + 2 * (adicionais + 1)) * orcamentoChamadaMs(config) + (10 + 1) * config.asaasTimeoutMs + 60_000 + FOLGA_MS + PIOR_CASO_BANCO_MS;
    let ttlLido;
    stub.aoReceber((chamada) => {
      if (chamada.rotulo === 'POST /auth/login') ttlLido = ctx.redis.pttl(`${ctx.prefixo}:trava:inadimplencia:${pedido.contaId}`);
    });

    await executar(pedido.contaId);

    assert.equal(travaInadimplenciaMs(config, adicionais + 1), esperado);
    const ttl = await ttlLido;
    assert.ok(ttl > esperado - 5000 && ttl <= esperado, `ttl da trava ${ttl} fora de (${esperado - 5000}, ${esperado}]`);
  });
}

test('CIT-79 CA8: sobrar menos que o custo reservado antes do limite adia por prazo com zero requisições', TAG, async () => {
  const { contaId } = await cenario();
  const config = configDeTeste();
  const orcamento = orcamentoChamadaMs(config);
  const asaas = criarAsaasFalso({ [COBRANCA]: [overdue()] }, {
    aoChamar: async (_id, n) => { if (n === 1) await avancar(tempoUtilMs(config) - Math.floor(orcamento / 2)); },
  });

  await esperarRepetivel(contaId, 'prazo', { asaas });

  assert.equal(stub.chamadas.length, 0);
});

for (const [rotulo, falha] of [
  ['efeito incerto (503)', { status: 503 }],
  ['erro que não saiu (429)', { status: 429 }],
]) {
  test(`CIT-79 CA8: cenário A, corrida com PUT active falhando (${rotulo}) deixa a marca em active e a execução seguinte restaura`, TAG, async () => {
    const { contaId, endereco } = await cenario();
    const asaas = criarAsaasFalso({ [COBRANCA]: [overdue(), recebida()] });
    stub.definir(ROTULO_PUT, ({ corpo }) => (corpo.accountstatus === 'active' ? falha : undefined));

    await esperarRepetivel(contaId, undefined, { asaas });

    const marca = await marcaDoBanco(contaId);
    assert.equal(marca.caixa_alvo, 'active', 'nunca limpa em erro no sentido active');
    assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
    stub.definir(ROTULO_PUT, undefined);
    await avancar(30 * SEGUNDO);

    await executar(contaId, { asaas });

    assert.equal(stub.caixa(endereco).accountstatus, 'active');
    assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
    assert.equal((await marcaDoBanco(contaId)).caixa_alvo, null);
    assert.equal(await quantosEventos('conta_suspensa'), 0);
  });
}

test('CIT-79 CA8: cenário B, execução interrompida depois do PUT disabled, pagamento e PUT active que falha antes de sair terminam ativos', TAG, async () => {
  const pedido = await cenario();
  await semearMarca(pedido.contaId, { caixaAlvo: 'disabled', putEnviadoEm: T - HORA });
  stub.caixa(pedido.endereco).accountstatus = 'disabled';
  await rodarConsumidores('cobranca_paga', await emitirPaga(pedido));
  assert.equal(filas.estado.jobs.length, 1, 'o consumidor enfileira o job porque há marca pendente');
  assert.equal((await pendenciaDoBanco()).situacao, 'quitada');
  stub.definir(ROTULO_PUT, { status: 429 });

  await esperarRepetivel(pedido.contaId);

  assert.equal((await marcaDoBanco(pedido.contaId)).caixa_alvo, 'active');
  stub.definir(ROTULO_PUT, undefined);

  await executar(pedido.contaId);

  assert.equal(stub.caixa(pedido.endereco).accountstatus, 'active');
  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'ativa');
  assert.equal((await marcaDoBanco(pedido.contaId)).caixa_alvo, null);
});

test('CIT-79 CA8: limpeza por CAS com put_enviado_em reescrito por outra execução altera zero linha e preserva a marca', TAG, async () => {
  const { contaId, endereco } = await cenario({ pendencia: false });
  await semearPendencia({ assinaturaId: (await banco.admin.query("SELECT id FROM assinatura WHERE tipo = 'contas'")).rows[0].id, contaId, situacao: 'quitada' });
  await semearMarca(contaId, { caixaAlvo: 'disabled', putEnviadoEm: T - HORA });
  stub.caixa(endereco).accountstatus = 'disabled';
  stub.definir(ROTULO_PUT, { atrasoMs: 100 });
  const reescrita = new Date(T + 5);
  let escrita;
  stub.aoReceber((chamada) => {
    if (chamada.rotulo === ROTULO_PUT) {
      escrita = banco.admin.query('UPDATE inadimplencia_conta SET put_enviado_em = $2::timestamptz WHERE conta_titular_id = $1', [contaId, reescrita]);
    }
  });

  await executar(contaId);
  await escrita;

  const marca = await marcaDoBanco(contaId);
  assert.equal(marca.caixa_alvo, 'active');
  assert.equal(marca.put_enviado_em.getTime(), reescrita.getTime());
});

// ---------------------------------------------------------------------------
// CA9: elegibilidade
// ---------------------------------------------------------------------------

for (const [rotulo, opcoes] of [
  ['conta cancelada', { contaEstado: 'cancelada' }],
  ['pedido pago, sem provisionar', { estado: 'pago' }],
  ['assinatura cancelada', { assinaturaEstado: 'cancelada' }],
]) {
  test(`CIT-79 CA9: ${rotulo} não envia PUT e não altera a conta`, TAG, async () => {
    const { contaId } = await cenario(opcoes);

    await executar(contaId);

    assert.equal(putsDoStub().length, 0);
    assert.equal((await contaDoBanco(contaId)).estado, opcoes.contaEstado ?? 'ativa');
  });
}

test('CIT-79 CA9: reserva da caixa de outro pedido não envia PUT', TAG, async () => {
  const { contaId } = await cenario({ reserva: 'outro' });

  await executar(contaId);

  assert.equal(putsDoStub().length, 0);
  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
});

test('CIT-79 CA9: dois pedidos ativos com caixas reservadas geram dois PUT disabled e depois dois PUT active', TAG, async () => {
  const pedido = await cenario();
  await semearPedidoDoTitular({ clienteId: pedido.clienteId, dominio: OUTRO_DOMINIO });

  await executar(pedido.contaId);

  assert.deepEqual(statusDosPuts(), ['disabled', 'disabled']);
  assert.deepEqual(putsDoStub().map((c) => c.caminho).sort(), [`/mailbox/${OUTRA_CAIXA}`, `/mailbox/${CAIXA}`].sort());
  await executar(pedido.contaId, { asaas: criarAsaasFalso({ [COBRANCA]: [recebida()] }) });
  assert.deepEqual(statusDosPuts(), ['disabled', 'disabled', 'active', 'active']);
});

test('CIT-79 CA9: conta suspensa sem pendência OVERDUE (cobranca_paga perdido) entra na varredura e o job reativa', TAG, async () => {
  const pedido = await cenario({ contaEstado: 'suspensa', pendencia: false });
  await semearPendencia({
    assinaturaId: pedido.assinaturaContasId, contaId: pedido.contaId, situacao: 'quitada', resolvidaEm: T - HORA,
  });
  await semearMarca(pedido.contaId, { cobrancaSuspensao: COBRANCA, conferidaEm: T - 2 * HORA });

  await ciclo();

  assert.deepEqual(contasEnfileiradas(), [pedido.contaId]);
  await executar(pedido.contaId);
  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'ativa');
  assert.deepEqual(statusDosPuts(), ['active']);
});

test('CIT-79 CA9: pendência de assinatura cujo pedido está aguardando_pagamento vira descartada por pedido_inativo, sem PUT', TAG, async () => {
  const antigo = await cenario({ pendencia: false });
  const novo = await semearPedidoDoTitular({ clienteId: antigo.clienteId, estado: 'aguardando_pagamento', dominio: OUTRO_DOMINIO, caixa: false });
  await semearPendencia({ assinaturaId: novo.assinaturaContasId, contaId: antigo.contaId });

  await executar(antigo.contaId);

  const pendencia = await pendenciaDoBanco();
  assert.equal(pendencia.situacao, 'descartada');
  assert.equal(pendencia.motivo_resolucao, 'pedido_inativo');
  assert.equal(putsDoStub().length, 0);
  assert.equal((await contaDoBanco(antigo.contaId)).estado, 'ativa');
});

for (const [rotulo, opcoes, reativa] of [
  ['assinatura cancelada', { assinaturaEstado: 'cancelada' }, false],
  ['cancelamento_solicitado com encerra_em 2026-11-29 (antes de hoje em T)', { assinaturaEstado: 'cancelamento_solicitado', encerraEm: '2026-11-29' }, false],
  ['cancelamento_solicitado com encerra_em 2026-12-31 (ainda vigente)', { assinaturaEstado: 'cancelamento_solicitado', encerraEm: '2026-12-31' }, true],
]) {
  test(`CIT-79 CA9: conta suspensa com pagamento e ${rotulo} ${reativa ? 'reativa' : 'continua suspensa sem PUT active'}`, TAG, async () => {
    const { contaId } = await cenarioSuspensa(opcoes);

    await executar(contaId, { asaas: criarAsaasFalso({ [COBRANCA]: [recebida()] }) });

    assert.equal((await contaDoBanco(contaId)).estado, reativa ? 'ativa' : 'suspensa');
    assert.deepEqual(statusDosPuts(), reativa ? ['active'] : []);
    assert.equal(await quantosEventos('conta_reativada'), reativa ? 1 : 0);
    if (!reativa) assert.match(captura.texto(), /assinatura_encerrada/);
  });
}

/** Conta suspensa com 12 pendências de contas abertas (vencimentos crescentes); `status[i]` é o do Asaas de cada uma. */
async function cenarioDozePendencias(statusDe) {
  const pedido = await cenarioSuspensa({ pendencia: false });
  const tabela = {};
  for (let i = 1; i <= 12; i += 1) {
    const id = `pay_mult_${String(i).padStart(2, '0')}`;
    const vencimento = `2026-10-${String(i).padStart(2, '0')}`;
    await semearPendencia({ assinaturaId: pedido.assinaturaContasId, contaId: pedido.contaId, cobranca: id, vencimento });
    tabela[id] = [{ status: statusDe(i), dueDate: vencimento }];
  }
  return { pedido, asaas: criarAsaasFalso(tabela) };
}

test('CIT-79 CA9: com 12 pendências pagas a 1ª execução relê 10 e mantém a conta suspensa sem job de continuação', TAG, async () => {
  const { pedido, asaas } = await cenarioDozePendencias(() => 'RECEIVED');

  await executar(pedido.contaId, { asaas });

  assert.equal(asaas.total(), 10);
  assert.equal(putsDoStub().length, 0);
  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'suspensa');
  assert.equal(filas.estado.jobs.length, 0, 'sem job de continuação: o resto fica para o próximo ciclo da varredura');
});

test('CIT-79 CA9: a 2ª execução relê as 2 pendências restantes e reativa com um PUT active', TAG, async () => {
  const { pedido, asaas } = await cenarioDozePendencias(() => 'RECEIVED');
  await executar(pedido.contaId, { asaas });
  const antes = asaas.total();

  await executar(pedido.contaId, { asaas });

  assert.equal(asaas.total() - antes, 2);
  assert.deepEqual(statusDosPuts(), ['active']);
  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'ativa');
});

test('CIT-79 CA9: com a 11ª pendência OVERDUE a 2ª execução mantém a conta suspensa', TAG, async () => {
  const { pedido, asaas } = await cenarioDozePendencias((i) => (i === 11 ? 'OVERDUE' : 'RECEIVED'));
  await executar(pedido.contaId, { asaas });

  await executar(pedido.contaId, { asaas });

  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'suspensa');
  assert.equal(putsDoStub().length, 0);
});

test('CIT-79 CA9: 2 pendências OVERDUE relidas no ciclo anterior e 10 relidas agora pagas não reativam a conta', TAG, async () => {
  const pedido = await cenarioSuspensa({ pendencia: false });
  const tabela = {};
  for (let i = 1; i <= 12; i += 1) {
    const id = `pay_mult_${String(i).padStart(2, '0')}`;
    const vencimento = `2026-10-${String(i).padStart(2, '0')}`;
    const anterior = i > 10;
    await semearPendencia({
      assinaturaId: pedido.assinaturaContasId, contaId: pedido.contaId, cobranca: id, vencimento,
      conferidaEm: anterior ? T - HORA : null,
    });
    tabela[id] = [{ status: anterior ? 'OVERDUE' : 'RECEIVED', dueDate: vencimento }];
  }
  const asaas = criarAsaasFalso(tabela);

  await executar(pedido.contaId, { asaas });

  assert.equal(asaas.total(), 10);
  assert.ok(!asaas.chamadas.includes('pay_mult_11') && !asaas.chamadas.includes('pay_mult_12'), 'as 2 do ciclo anterior não são relidas');
  assert.equal(putsDoStub().length, 0);
  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'suspensa');
  assert.equal(await quantosEventos('conta_reativada'), 0);
  assert.equal((await pendenciaDoBanco('pay_mult_11')).situacao, 'aberta');
  assert.match(captura.texto(), /releitura_incompleta/);
});

test('CIT-79 CA6: o 2º ciclo suspende, reativa e suspende de novo com eventos novos (instante da suspensão na chave)', TAG, async () => {
  const pedido = await cenario();
  const { contaId } = pedido;
  const segunda = 'pay_venc_0002';

  await executar(contaId);
  await avancar(HORA);
  await executar(contaId, { asaas: criarAsaasFalso({ [COBRANCA]: [recebida()] }) });
  await semearPendencia({ assinaturaId: pedido.assinaturaContasId, contaId, cobranca: segunda });
  await avancar(HORA);
  await executar(contaId, { asaas: criarAsaasFalso({ [segunda]: [overdue()] }) });
  await avancar(HORA);
  await executar(contaId, { asaas: criarAsaasFalso({ [segunda]: [recebida()] }) });

  assert.deepEqual(statusDosPuts(), ['disabled', 'active', 'disabled', 'active']);
  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
  const segundaSuspensao = T + 2 * HORA;
  assert.deepEqual((await eventosDe('conta_suspensa')).map((e) => [e.chave_idempotencia, e.payload.cobrancaAsaasId]), [
    [`conta_suspensa-${contaId}-${T}`, COBRANCA],
    [`conta_suspensa-${contaId}-${segundaSuspensao}`, segunda],
  ]);
  assert.deepEqual((await eventosDe('conta_reativada')).map((e) => [e.chave_idempotencia, e.payload.cobrancaAsaasId]), [
    [`conta_reativada-${contaId}-${T}`, COBRANCA],
    [`conta_reativada-${contaId}-${segundaSuspensao}`, segunda],
  ]);
  assert.equal((await auditoriasDe('conta_suspensa')).length, 2);
  assert.equal((await auditoriasDe('conta_reativada')).length, 2);
});

test('CIT-79 CA7: o login da Skymail entra na reserva da 1ª chamada: sobrar só ida, 2ª releitura e volta adia por prazo', TAG, async () => {
  const { contaId } = await cenario();
  const config = configDeTeste();
  const orcamento = orcamentoChamadaMs(config);
  // Sobra exatamente PUT disabled + PUT active (2 × orçamento) + 2ª releitura: sem o login na reserva, o PUT sairia.
  const asaas = criarAsaasFalso({ [COBRANCA]: [overdue()] }, {
    aoChamar: async (_id, n) => { if (n === 1) await avancar(tempoUtilMs(config) - 2 * orcamento - config.asaasTimeoutMs); },
  });

  await esperarRepetivel(contaId, 'prazo', { asaas });

  assert.equal(stub.chamadas.length, 0, 'nenhuma requisição à Skymail, nem login');
  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
});

test('CIT-79 CA13: pagamento de outra assinatura na releitura é irrecuperável com recusado, sem PUT e com a pendência intocada', TAG, async () => {
  const { contaId } = await cenario();
  const asaas = criarAsaasFalso({ [COBRANCA]: [{ ...overdue(), subscription: 'sub_de_outra_assinatura' }] });

  await esperarIrrecuperavel(contaId, 'recusado', { asaas });

  assert.equal(putsDoStub().length, 0);
  assert.equal((await contaDoBanco(contaId)).estado, 'ativa');
  const pendencia = await pendenciaDoBanco();
  assert.equal(pendencia.situacao, 'aberta');
  assert.equal(pendencia.conferida_em, null);
  assert.equal(alertasDe('recusado').length, 1);
  assert.match(captura.texto(), /assinatura_divergente/);
});

test('CIT-79 CA9: conta suspensa sem motivo de inadimplência não é revista pela varredura nem reativada pelo job', TAG, async () => {
  const { contaId } = await cenarioSuspensa();
  await banco.admin.query('UPDATE conta_titular SET suspensa_em = NULL, motivo_suspensao = NULL WHERE id = $1', [contaId]);
  await banco.admin.query(
    "UPDATE inadimplencia_cobranca SET situacao = 'quitada', motivo_resolucao = 'paga', resolvida_em = $2::timestamptz WHERE conta_titular_id = $1",
    [contaId, new Date(T - HORA)],
  );

  await ciclo();
  const asaas = criarAsaasFalso({ [COBRANCA]: [recebida()] });
  await executar(contaId, { asaas });

  assert.deepEqual(contasEnfileiradas(), []);
  assert.equal(asaas.total(), 0);
  assert.equal(putsDoStub().length, 0);
  assert.equal((await contaDoBanco(contaId)).estado, 'suspensa');
  assert.match(captura.texto(), /outra_suspensao/);
});

test('CIT-79 CA5: cobranca_paga com a cobrança de outra assinatura não quita a pendência', TAG, async () => {
  const pedido = await cenarioSuspensa();
  const eventoId = await emitirPaga(pedido, COBRANCA, pedido.assinaturaDominiosId);

  await rodarConsumidores('cobranca_paga', eventoId);

  assert.equal((await pendenciaDoBanco()).situacao, 'aberta');
});

test('CIT-79 CA12: suspensa cuja releitura falhou (4xx do Asaas) grava tentada_em e sai do rodízio por 24 h', TAG, async () => {
  const falha = await contaLeve({ estado: 'suspensa' });
  const outra = await contaLeve({ estado: 'suspensa' });
  const asaas = criarAsaasFalso({ [falha.cobranca]: [new ErroAsaas('http_4xx', 400)] });

  await esperarIrrecuperavel(falha.contaId, 'recusado', { asaas });
  const { rows: [linha] } = await banco.admin.query(
    'SELECT tentada_em, conferida_em FROM inadimplencia_conta WHERE conta_titular_id = $1', [falha.contaId],
  );
  assert.equal(linha.tentada_em.getTime(), T);
  assert.equal(linha.conferida_em, null);

  await avancar(HORA);
  await ciclo();
  assert.deepEqual(contasEnfileiradas(), [outra.contaId]);
  filas.estado.jobs.length = 0;
  await avancar(DIA);
  await ciclo();
  assert.ok(contasEnfileiradas().includes(falha.contaId), 'depois de 24 h volta ao rodízio');
});

// ---------------------------------------------------------------------------
// CA10: flags e config
// ---------------------------------------------------------------------------

test('CIT-79 CA10: com a flag desligada consumidoresDoAmbiente não registra os consumidores da inadimplência', TAG, () => {
  const registro = consumidoresDoAmbiente({
    painelHabilitado: true, filas, servicoEmailHabilitado: true, dnsHabilitado: false, inadimplenciaHabilitado: false,
  });

  assert.ok(!('inadimplencia_vencida' in registro));
  assert.ok(!('inadimplencia_paga' in registro));
});

test('CIT-79 CA10: com a flag ligada consumidoresDoAmbiente registra os dois consumidores', TAG, () => {
  const registro = consumidoresDoAmbiente({
    painelHabilitado: true, filas, servicoEmailHabilitado: true, dnsHabilitado: false, inadimplenciaHabilitado: true,
  });

  assert.ok('inadimplencia_vencida' in registro);
  assert.ok('inadimplencia_paga' in registro);
});

test('CIT-79 CA10: a montagem com a flag desligada não traz handler nem laço', TAG, () => {
  const config = { ...configDeTeste(), inadimplenciaHabilitado: false };

  const montagem = montarInadimplencia({
    config, pool: banco.app, adaptador: {}, asaas: criarAsaasFalso(), trava: ctx.trava, filas, log, relogio: relogioFalso.relogio,
    dormir: dormirAsaas,
  });

  assert.deepEqual(Object.keys(montagem.handlers), []);
  assert.equal(montagem.iniciarLaco, null);
});

test('CIT-79 CA10: a montagem com a flag ligada traz o handler ajustar_inadimplencia e o laço', TAG, () => {
  const montagem = montarInadimplencia({
    config: configDeTeste(), pool: banco.app, adaptador: {}, asaas: criarAsaasFalso(), trava: ctx.trava, filas, log,
    relogio: relogioFalso.relogio, dormir: dormirAsaas,
  });

  assert.deepEqual(Object.keys(montagem.handlers), [JOB_INADIMPLENCIA]);
  assert.equal(typeof montagem.iniciarLaco, 'function');
});

test('CIT-79 CA10: com a flag desligada nenhuma variável da 79 é lida, mesmo inválida', TAG, () => {
  const config = carregarConfigWorker(ambienteSkymail(stub.baseUrl, {
    CITMAIL_INADIMPLENCIA_HABILITADO: 'false', CITMAIL_INADIMPLENCIA_TOLERANCIA_DIAS: 'abc', INADIMPLENCIA_INTERVALO_MS: 'abc',
  }));

  assert.equal(config.inadimplenciaHabilitado, false);
  assert.equal(config.inadimplenciaToleranciaDias, undefined);
});

for (const [rotulo, extras, variavel] of [
  ['serviço de e-mail desligado', { CITMAIL_SERVICO_EMAIL_HABILITADO: 'false' }, /CITMAIL_SERVICO_EMAIL_HABILITADO/],
  ['webhook do Asaas desligado', { WEBHOOK_ASAAS_HABILITADO: 'false' }, /WEBHOOK_ASAAS_HABILITADO/],
  ['sem ASAAS_API_KEY', { ASAAS_API_KEY: '' }, /ASAAS_API_KEY/],
]) {
  test(`CIT-79 CA10: flag ligada com ${rotulo} falha na carga citando a variável`, TAG, () => {
    assert.throws(() => configDeTeste(extras), variavel);
  });
}

test('CIT-79 CA10: tolerância ausente vale 10 e intervalo ausente vale 3 600 000', TAG, () => {
  const config = configDeTeste();

  assert.equal(config.inadimplenciaToleranciaDias, 10);
  assert.equal(config.inadimplenciaIntervaloMs, 3_600_000);
});

for (const valor of ['0', '61', 'abc']) {
  test(`CIT-79 CA10: tolerância ${valor} (fora de 1..60) falha citando o nome da variável`, TAG, () => {
    assert.throws(() => configDeTeste({ CITMAIL_INADIMPLENCIA_TOLERANCIA_DIAS: valor }), /CITMAIL_INADIMPLENCIA_TOLERANCIA_DIAS/);
  });
}

test('CIT-79 CA10: tolerância abc falha sem repetir o valor na mensagem', TAG, () => {
  assert.throws(
    () => configDeTeste({ CITMAIL_INADIMPLENCIA_TOLERANCIA_DIAS: 'abc' }),
    (erro) => /CITMAIL_INADIMPLENCIA_TOLERANCIA_DIAS/.test(erro.message) && !/abc/.test(erro.message),
  );
});

for (const valor of ['59999', '86400001', 'abc']) {
  test(`CIT-79 CA10: intervalo ${valor} (fora de 60 000..86 400 000) falha citando o nome`, TAG, () => {
    assert.throws(() => configDeTeste({ INADIMPLENCIA_INTERVALO_MS: valor }), /INADIMPLENCIA_INTERVALO_MS/);
  });
}

for (const [rotulo, contaId] of [['texto qualquer', 'nao-e-um-uuid'], ['ausente', undefined]]) {
  test(`CIT-79 CA10: contaId inválido (${rotulo}) é irrecuperável e não escreve nem chama ninguém`, TAG, async () => {
    const asaas = asaasOverdue();

    const erro = await rejeicaoDe(executar(contaId, { asaas }));

    assert.ok(erro instanceof UnrecoverableError);
    assert.equal(asaas.total(), 0);
    assert.equal(stub.chamadas.length, 0);
    assert.equal(await quantosEventos('conta_suspensa'), 0);
    assert.equal(filas.estado.alertas.length, 0);
  });
}

// ---------------------------------------------------------------------------
// CA11: redação
// ---------------------------------------------------------------------------

test('CIT-79 CA11: log, alertas, eventos, auditoria, job.data e mensagens de erro não levam domínio, caixa nem e-mail do titular', TAG, async () => {
  const saidas = [];
  const erros = [];
  const coletarErro = async (promessa) => { erros.push((await rejeicaoDe(promessa)).message); };

  // Suspensão e reativação concluídas.
  const feliz = await cenario();
  await executar(feliz.contaId);
  await executar(feliz.contaId, { asaas: criarAsaasFalso({ [COBRANCA]: [recebida()] }) });
  // Última tentativa com 5xx, 404 e 401 (alertas).
  for (const [dominio, definicao, login] of [
    ['falha5xx-exemplo-cliente.com.br', { status: 503 }], ['falha404-exemplo-cliente.com.br', { status: 404 }],
    ['falha401-exemplo-cliente.com.br', undefined, { status: 401 }],
  ]) {
    const falha = await cenario({ dominio, pendencia: false });
    await semearPendencia({ assinaturaId: falha.assinaturaContasId, contaId: falha.contaId, cobranca: `pay_${dominio.slice(0, 8)}` });
    stub.definir(ROTULO_PUT, definicao);
    stub.definir('POST /auth/login', login);
    const asaas = criarAsaasFalso({ [`pay_${dominio.slice(0, 8)}`]: [overdue()] });
    await coletarErro(executar(falha.contaId, { asaas, tentativa: { feita: 1, maxima: 2 } }));
    stub.definir(ROTULO_PUT, undefined);
    stub.definir('POST /auth/login', undefined);
  }

  saidas.push(captura.texto());
  for (const alerta of filas.estado.alertas) {
    saidas.push(montarTextoAlerta(alerta.data), JSON.stringify(alerta));
  }
  for (const job of filas.estado.jobs) saidas.push(JSON.stringify(job));
  for (const nome of ['conta_suspensa', 'conta_reativada']) saidas.push(JSON.stringify(await eventosDe(nome)));
  for (const acao of ['conta_suspensa', 'conta_reativada']) saidas.push(JSON.stringify(await auditoriasDe(acao)));
  saidas.push(...erros);

  assert.ok(filas.estado.alertas.length >= 1, 'o cenário precisa ter produzido alertas');
  for (const texto of saidas) assert.doesNotMatch(texto, PADRAO_VAZAMENTO);
  const alerta = filas.estado.alertas[0].data;
  assert.match(montarTextoAlerta(alerta), new RegExp(alerta.contaId));
  assert.match(montarTextoAlerta(alerta), new RegExp(alerta.codigo));
});

// ---------------------------------------------------------------------------
// CA12: varredura (prioridade, rodízio e starvation); o item (c), de domínios, saiu do escopo na aprovação
// ---------------------------------------------------------------------------

/** Conta de cliente próprio com pedido ativo, assinatura de contas e pendência (sem caixa: a varredura não a usa). */
async function contaLeve({ estado = 'ativa', vencimento = VENCIMENTO, cobranca, marca, quitadaEm = null } = {}) {
  sequencia += 1;
  const id = cobranca ?? `pay_leve_${sequencia}`;
  const pedido = await semearPedidoDoTitular({ dominio: `leve${sequencia}-exemplo-cliente.com.br`, caixa: false, comDominios: false });
  const contaId = await semearConta(pedido.clienteId, { estado });
  await semearPendencia({
    assinaturaId: pedido.assinaturaContasId, contaId, cobranca: id, vencimento,
    ...(quitadaEm === null ? {} : { situacao: 'quitada', resolvidaEm: quitadaEm }),
  });
  if (marca !== undefined) await semearMarca(contaId, marca);
  return { contaId, cobranca: id };
}

test('CIT-79 CA12: 60 suspensas e 1 conta nova em atraso, o 1º ciclo traz a nova e exatamente 10 suspensas', TAG, async () => {
  const suspensas = [];
  for (let i = 0; i < 60; i += 1) suspensas.push((await contaLeve({ estado: 'suspensa' })).contaId);
  const nova = (await contaLeve()).contaId;

  await ciclo();

  const enfileiradas = contasEnfileiradas();
  assert.ok(enfileiradas.includes(nova), 'a conta nova não pode ficar para trás (starvation)');
  assert.equal(enfileiradas.filter((id) => suspensas.includes(id)).length, 10);
  assert.equal(filas.estado.jobs.length, 11);
});

test('CIT-79 CA12: com as 10 suspensas conferidas em T o ciclo seguinte traz outras 10, nenhuma já conferida', TAG, async () => {
  const suspensas = [];
  for (let i = 0; i < 60; i += 1) suspensas.push((await contaLeve({ estado: 'suspensa' })).contaId);
  await contaLeve();
  await ciclo();
  const primeiras = contasEnfileiradas().filter((id) => suspensas.includes(id));
  for (const contaId of primeiras) await semearMarca(contaId, { conferidaEm: T });
  filas.estado.jobs.length = 0;

  await ciclo();

  const segundas = contasEnfileiradas().filter((id) => suspensas.includes(id));
  assert.equal(segundas.length, 10);
  for (const contaId of segundas) assert.ok(!primeiras.includes(contaId), 'rodízio não repete conta conferida');
});

test('CIT-79 CA12: suspensa conferida há menos de 24 h não entra e há 24 h ou mais entra', TAG, async () => {
  const recente = (await contaLeve({ estado: 'suspensa' })).contaId;
  const antiga = (await contaLeve({ estado: 'suspensa' })).contaId;
  await semearMarca(recente, { conferidaEm: T - DIA + SEGUNDO });
  await semearMarca(antiga, { conferidaEm: T - DIA });

  await ciclo();

  assert.deepEqual(contasEnfileiradas(), [antiga]);
});

test('CIT-79 CA12: o grupo prioritário (marca e atraso) vai a 50, com a marca primeiro e a pendência mais antiga depois', TAG, async () => {
  const atrasadas = [];
  for (let i = 0; i < 55; i += 1) {
    // Vencimentos distintos e crescentes, todos além da tolerância em T (o último é 2026-11-17).
    const vencimento = new Date(Date.UTC(2026, 8, 24 + i)).toISOString().slice(0, 10);
    atrasadas.push({ contaId: (await contaLeve({ vencimento })).contaId });
  }
  const comMarca = (await contaLeve({ vencimento: '2026-11-20', marca: { caixaAlvo: 'disabled', putEnviadoEm: T - HORA } })).contaId;
  const suspensas = [];
  for (let i = 0; i < 12; i += 1) suspensas.push((await contaLeve({ estado: 'suspensa' })).contaId);

  await ciclo();

  const enfileiradas = contasEnfileiradas();
  const prioritarias = enfileiradas.filter((id) => !suspensas.includes(id));
  assert.equal(prioritarias.length, 50);
  assert.equal(enfileiradas.filter((id) => suspensas.includes(id)).length, 10);
  assert.ok(enfileiradas.length <= 60);
  assert.ok(prioritarias.includes(comMarca), 'a conta com marca tem prioridade');
  assert.ok(prioritarias.includes(atrasadas[0].contaId), 'a pendência mais antiga entra');
  assert.ok(!prioritarias.includes(atrasadas[54].contaId), 'a pendência mais recente fica para o ciclo seguinte');
});

test('CIT-79 CA12: conta suspensa com pendência resolvida depois da última conferência entra fora do rodízio', TAG, async () => {
  const { contaId } = await contaLeve({
    estado: 'suspensa', quitadaEm: T - HORA, marca: { conferidaEm: T - 2 * HORA },
  });

  await ciclo();

  assert.deepEqual(contasEnfileiradas(), [contaId]);
});

test('CIT-79 CA12: com a fila fora o ciclo não lança e não marca nada', TAG, async () => {
  const { contaId } = await contaLeve();
  filas.estado.falharAddBulk = true;

  await ciclo();

  assert.equal(filas.estado.jobs.length, 0);
  assert.equal(await marcaDoBanco(contaId), undefined);
  assert.equal((await pendenciaDoBanco((await banco.admin.query('SELECT cobranca_asaas_id FROM inadimplencia_cobranca')).rows[0].cobranca_asaas_id)).conferida_em, null);
});

// ---------------------------------------------------------------------------
// CA13: erros do Asaas
// ---------------------------------------------------------------------------

const erro429 = (retryAfterMs) => new ErroAsaas('http_4xx', 429, retryAfterMs === undefined ? undefined : { retryAfterMs });

test('CIT-79 CA13: 429 com Retry-After de 5 s dorme 5000 e repete a mesma leitura uma vez, seguindo normal', TAG, async () => {
  const { contaId } = await cenario();
  const asaas = criarAsaasFalso({ [COBRANCA]: [erro429(5000), overdue()] });

  await executar(contaId, { asaas });

  assert.deepEqual(dormidosAsaas, [5000]);
  assert.equal(asaas.contagem(COBRANCA), 3, '429, repetição e 2ª releitura');
  assert.equal((await contaDoBanco(contaId)).estado, 'suspensa');
});

test('CIT-79 CA13: 429 sem Retry-After dorme a espera padrão de 2000 ms', TAG, async () => {
  const { contaId } = await cenario();
  const asaas = criarAsaasFalso({ [COBRANCA]: [erro429(undefined), overdue()] });

  await executar(contaId, { asaas });

  assert.deepEqual(dormidosAsaas, [2000]);
});

test('CIT-79 CA13: o 2º 429 adia por limite, sem PUT e sem alerta fora da última tentativa', TAG, async () => {
  const { contaId } = await cenario();
  const asaas = criarAsaasFalso({ [COBRANCA]: [erro429(5000), erro429(5000)] });

  await esperarRepetivel(contaId, 'limite', { asaas });

  assert.equal(putsDoStub().length, 0);
  assert.equal(alertasDe().length, 0);
});

test('CIT-79 CA13: o 2º 429 na última tentativa dispara o alerta esgotado', TAG, async () => {
  const { contaId } = await cenario();
  const asaas = criarAsaasFalso({ [COBRANCA]: [erro429(5000), erro429(5000)] });

  await esperarRepetivel(contaId, 'limite', { asaas, tentativa: { feita: 1, maxima: 2 } });

  assert.equal(alertasDe('esgotado').length, 1);
});

test('CIT-79 CA13: Retry-After maior que 60 s adia por limite sem dormir', TAG, async () => {
  const { contaId } = await cenario();
  const asaas = criarAsaasFalso({ [COBRANCA]: [erro429(61_000), overdue()] });

  await esperarRepetivel(contaId, 'limite', { asaas });

  assert.deepEqual(dormidosAsaas, []);
  assert.equal(putsDoStub().length, 0);
});

test('CIT-79 CA13: espera de 429 que estoura o limite adia por limite sem dormir', TAG, async () => {
  const { contaId } = await cenario();
  const config = configDeTeste();
  const asaas = criarAsaasFalso({ [COBRANCA]: [erro429(60_000), overdue()] }, {
    aoChamar: async (_id, n) => { if (n === 1) await avancar(tempoUtilMs(config) - 30_000); },
  });

  await esperarRepetivel(contaId, 'limite', { asaas });

  assert.deepEqual(dormidosAsaas, []);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-79 CA13: 401 do Asaas é irrecuperável com config_invalida e um alerta', TAG, async () => {
  const { contaId } = await cenario();
  const asaas = criarAsaasFalso({ [COBRANCA]: [new ErroAsaas('http_4xx', 401)] });

  await esperarIrrecuperavel(contaId, 'config_invalida', { asaas });

  assert.equal(alertasDe('config_invalida').length, 1);
  assert.equal(putsDoStub().length, 0);
});

for (const status of [403, 400]) {
  test(`CIT-79 CA13: ${status} do Asaas é irrecuperável com recusado`, TAG, async () => {
    const { contaId } = await cenario();
    const asaas = criarAsaasFalso({ [COBRANCA]: [new ErroAsaas('http_4xx', status)] });

    await esperarIrrecuperavel(contaId, 'recusado', { asaas });

    assert.equal(alertasDe('recusado').length, 1);
  });
}

test('CIT-79 CA13: 404 em buscarPagamento descarta a pendência como removida, sem erro e sem PUT', TAG, async () => {
  const { contaId } = await cenario();
  const asaas = criarAsaasFalso({ [COBRANCA]: [new ErroAsaas('nao_encontrado', 404)] });

  await executar(contaId, { asaas });

  const pendencia = await pendenciaDoBanco();
  assert.equal(pendencia.situacao, 'descartada');
  assert.equal(pendencia.motivo_resolucao, 'removida');
  assert.equal(putsDoStub().length, 0);
});

// Cliente do Asaas (CA13 g): `fetch` falso, sem rede.
function clienteComResposta(status, cabecalhos = {}) {
  const fetchFalso = async () => new Response(JSON.stringify({ errors: [{ description: 'texto ficticio' }] }), {
    status, headers: { 'Content-Type': 'application/json', ...cabecalhos },
  });
  return criarClienteAsaas({ baseUrl: 'https://sandbox.asaas.com/api/v3', apiKey: 'CHAVE-FICTICIA', timeoutMs: 1000, fetch: fetchFalso });
}

test('CIT-79 CA13: ErroAsaas do 429 traz retryAfterMs em ms quando o Retry-After é em segundos inteiros', TAG, async () => {
  const erro = await rejeicaoDe(clienteComResposta(429, { 'Retry-After': '5' }).buscarPagamento('pay_x'));

  assert.ok(erro instanceof ErroAsaas);
  assert.equal(erro.tipo, 'http_4xx');
  assert.equal(erro.status, 429);
  assert.equal(erro.retryAfterMs, 5000);
});

test('CIT-79 CA13: ErroAsaas do 429 aceita Retry-After em data HTTP', TAG, async () => {
  const data = new Date(Date.now() + 7000).toUTCString();

  const erro = await rejeicaoDe(clienteComResposta(429, { 'Retry-After': data }).buscarPagamento('pay_x'));

  assert.ok(erro.retryAfterMs > 0 && erro.retryAfterMs <= 7000, `retryAfterMs ${erro.retryAfterMs}`);
});

for (const [rotulo, cabecalhos] of [['ausente', {}], ['inválido', { 'Retry-After': 'abc' }]]) {
  test(`CIT-79 CA13: ErroAsaas do 429 com Retry-After ${rotulo} tem retryAfterMs indefinido`, TAG, async () => {
    const erro = await rejeicaoDe(clienteComResposta(429, cabecalhos).buscarPagamento('pay_x'));

    assert.equal(erro.retryAfterMs, undefined);
    assert.equal(erro.status, 429);
  });
}

test('CIT-79 CA13: os demais 4xx não leem o cabeçalho e mantêm tipo e status', TAG, async () => {
  const erro = await rejeicaoDe(clienteComResposta(400, { 'Retry-After': '5' }).buscarPagamento('pay_x'));

  assert.equal(erro.tipo, 'http_4xx');
  assert.equal(erro.status, 400);
  assert.equal(erro.retryAfterMs, undefined);
});

// ---------------------------------------------------------------------------
// CIT-84 CA7: caixas adicionais na suspensão e na reativação
// ---------------------------------------------------------------------------

/** `n` caixas adicionais no estado dado, já na Skymail (`status` inicial); devolve os endereços. */
async function semearAdicionais(pedido, n, { estado = 'ativa', status = 'active', prefixo = 'extra' } = {}) {
  const enderecos = [];
  for (let i = 1; i <= n; i += 1) {
    const endereco = `${prefixo}${i}@${pedido.dominio}`;
    await banco.admin.query(
      `INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho, estado, encerrada_em)
       VALUES ($1, $2, $3, '5gb', $4, CASE WHEN $4 IN ('excluida', 'falhou') THEN now() END)`,
      [pedido.clienteId, pedido.pedidoId, endereco, estado],
    );
    stub.semearCaixa({ endereco });
    stub.caixa(endereco).accountstatus = status;
    enderecos.push(endereco);
  }
  return enderecos;
}

test('CIT-84 CA7: a suspensão desativa a caixa do titular e as adicionais ativas, e deixa criando e excluindo como estão', TAG, async () => {
  const pedido = await cenario();
  const ativas = await semearAdicionais(pedido, 3);
  const criando = await semearAdicionais(pedido, 1, { estado: 'criando', prefixo: 'criando' });
  const excluindo = await semearAdicionais(pedido, 1, { estado: 'excluindo', prefixo: 'excluindo' });

  await executar(pedido.contaId, { asaas: asaasOverdue() });

  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'suspensa');
  for (const endereco of [pedido.endereco, ...ativas]) assert.equal(stub.caixa(endereco).accountstatus, 'disabled', endereco);
  for (const endereco of [...criando, ...excluindo]) assert.equal(stub.caixa(endereco).accountstatus, 'active', `${endereco} não é tocada`);
  assert.equal(statusDosPuts().length, 4);
});

test('CIT-84 CA7: a reativação reativa o titular e as adicionais ativas', TAG, async () => {
  const pedido = await cenarioSuspensa();
  const ativas = await semearAdicionais(pedido, 3, { status: 'disabled' });

  await executar(pedido.contaId, { asaas: criarAsaasFalso({ [COBRANCA]: [recebida()] }) });

  assert.equal((await contaDoBanco(pedido.contaId)).estado, 'ativa');
  for (const endereco of [pedido.endereco, ...ativas]) assert.equal(stub.caixa(endereco).accountstatus, 'active', endereco);
  assert.equal(statusDosPuts().length, 4);
});

test('CIT-84 CA7: com o titular e 19 adicionais (20 caixas), todas são suspensas', TAG, async () => {
  const pedido = await cenario();
  const ativas = await semearAdicionais(pedido, 19);

  await executar(pedido.contaId, { asaas: asaasOverdue() });

  assert.equal(statusDosPuts().length, 20);
  for (const endereco of [pedido.endereco, ...ativas]) assert.equal(stub.caixa(endereco).accountstatus, 'disabled', endereco);
  assert.equal((await marcaDoBanco(pedido.contaId)).caixa_alvo, null, 'sem marca pendente: tudo confirmado');
});

for (const [nome, montar, pagamento, estado, alvo] of [
  ['suspensão', cenario, () => asaasOverdue(), 'suspensa', 'disabled'],
  ['reativação', cenarioSuspensa, () => criarAsaasFalso({ [COBRANCA]: [recebida()] }), 'ativa', 'active'],
]) {
  test(`CIT-85 B2: na ${nome}, a caixa que sai de ativa depois da leitura da lista e dá 404 é ignorada, sem caixa_inexistente`, { tag: '@CIT-85' }, async () => {
    const pedido = await montar();
    const [saiu, fica] = await semearAdicionais(pedido, 2, { status: alvo === 'disabled' ? 'active' : 'disabled' });
    stub.definir('PUT /mailbox/{m}', async ({ caminho }) => {
      if (!caminho.endsWith(saiu)) return undefined;
      await banco.admin.query("UPDATE caixa_adicional SET estado = 'excluindo' WHERE endereco = $1", [saiu]);
      return { status: 404 };
    });
    await executar(pedido.contaId, { asaas: pagamento() });
    assert.equal((await contaDoBanco(pedido.contaId)).estado, estado);
    for (const endereco of [pedido.endereco, fica]) assert.equal(stub.caixa(endereco).accountstatus, alvo, endereco);
    assert.equal(alertasDe('caixa_inexistente').length, 0);
    assert.equal((await marcaDoBanco(pedido.contaId)).caixa_alvo, null);
  });

  test(`CIT-85 B2: na ${nome}, 404 de uma adicional ainda ativa segue como caixa_inexistente`, { tag: '@CIT-85' }, async () => {
    const pedido = await montar();
    const [some] = await semearAdicionais(pedido, 1);
    stub.definir('PUT /mailbox/{m}', ({ caminho }) => (caminho.endsWith(some) ? { status: 404 } : undefined));
    await assert.rejects(executar(pedido.contaId, { asaas: pagamento() }));
    assert.equal(alertasDe('caixa_inexistente').length, 1);
  });
}
