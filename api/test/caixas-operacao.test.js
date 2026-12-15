// CIT-84 CA3, CA4, CA6, CA7 e CA8: o job `caixa_operacao` (`criarHandlerCaixaOperacao`) e o laço, F1 a F14 da tabela de
// falhas. Banco temporário migrado (papel da aplicação), Redis de teste (trava real), stub HTTP do Asaas e da Skymail com
// estado e relógio falso. Cada teste confere o estado final nos TRÊS lugares: o Asaas (valor da assinatura e os `PUT`), a Skymail
// (`POST` e existência da caixa) e o banco (operação, caixa, quantidade paga, auditoria). As variantes "na repetição"
// interrompem a execução de verdade (timeout sem resposta, `criaESemResposta`, falha injetada no banco entre dois passos) e a
// retomam com uma 2ª execução do handler. Só dados fictícios.
//
// CONTRATO (conferido em `api/src/caixas/operacao.js`): `criarHandlerCaixaOperacao({ pool, adaptador, asaas, trava, filas, log,
// config, relogio })` -> `async (ctx, { operacaoId })`, que nunca lança por falha da operação; códigos de `falhou`:
// `conta_indisponivel`, `valor_mudou`, `caixa_existente`, `sem_licenca`, `servico_recusou`, `cobranca_recusada`,
// `cobranca_sem_caixa`, `assinatura_encerrada`; códigos abertos: `cobranca_indisponivel`, `cobranca_pendente`,
// `caixa_na_lixeira`, `caixa_sem_leitura`, `aguardando_incerto`, `trava_ocupada`.
import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { avaliarCriacao } from '../src/caixas/calculo.js';
import { executarCicloCaixas } from '../src/caixas/laco.js';
import { criarHandlerCaixaOperacao, REALERTA_MS } from '../src/caixas/operacao.js';
import { JOB_CAIXA_OPERACAO } from '../src/caixas/vocabulario.js';
import { carregarConfigWorker } from '../src/config.js';
import { JOB_INADIMPLENCIA } from '../src/inadimplencia/vocabulario.js';
import { criarLogger } from '../src/log.js';
import { calcularOrcamento } from '../src/precos/servico.js';
import { criarAdaptadorSkymail } from '../src/skymail/index.js';
import { criarCapturaDeLog, criarSessoesTeste, semearContaPainel, semearPedidoPainel } from './auxiliares.js';
import { ambienteSkymail, criarRelogioFalso } from './skymail-fixtures.js';
import { criarStubAsaas } from './stub-asaas.js';
import { criarStubSkymail } from './stub-skymail.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-84' };
const SUB = 'sub_stub_caixa84';
const DOMINIO = 'caixa-operacao.com.br';
const TITULAR = `contato@${DOMINIO}`;
const PRODUTO = '101';
const CHAVE_PRIVADA = Buffer.from('CHAVE-MARCADOR-32-bytes-de-teste!').toString('base64');
const PUT = 'PUT /subscriptions/{id}';
const GET_ASSINATURA = 'GET /subscriptions/{id}';
const POST_CAIXA = 'POST /mailbox';
const GET_CAIXA = 'GET /mailbox/{m}';
const GET_LIXEIRA = 'GET /mailbox/deleted/{m}';
const GET_LICENCA = 'GET /client/{id}/product/{p}';
const ESPERA_INCERTO_MS = 31000;
const UMA_HORA_MS = 61 * 60000;

let banco;
let sky;
let asaas;
let ctx;
let relogio;
let captura;
let log;
let filas;
let auditoriaAntes;
let sequencia = 0;

before(async () => {
  banco = await criarBancoWebhook();
  sky = await criarStubSkymail({ chavePrivada: CHAVE_PRIVADA });
  asaas = await criarStubAsaas();
  ctx = criarSessoesTeste();
  await ctx.pronta();
});

after(async () => {
  await ctx?.fechar();
  await sky?.fechar();
  await asaas?.fechar();
  await banco?.fechar();
});

beforeEach(async () => {
  await ctx.limparTravas();
  sky.limpar();
  asaas.limpar();
  await banco.limpar();
  await banco.admin.query('TRUNCATE caixa_operacao, caixa_adicional CASCADE');
  sky.semearLicenca({ productId: PRODUTO, amount: 20, count: 2 });
  relogio = criarRelogioFalso(Date.now());
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'debug', stream: captura.stream });
  filas = criarFilasFalsas();
  auditoriaAntes = (await banco.admin.query('SELECT COALESCE(max(id), 0) AS id FROM auditoria')).rows[0].id;
});

afterEach(() => {
  asaas.definir(PUT, undefined);
  asaas.definir(GET_ASSINATURA, undefined);
});

// ---------------------------------------------------------------------------
// Auxiliares
// ---------------------------------------------------------------------------

function criarFilasFalsas() {
  const estado = { jobs: [], alertas: [] };
  const aceitar = (lista) => async (name, data, opts) => {
    if (opts?.jobId !== undefined && lista.some((item) => item.opts?.jobId === opts.jobId)) return;
    lista.push({ name, data, opts });
  };
  return {
    estado,
    jobs: { add: aceitar(estado.jobs), addBulk: async (itens) => { for (const i of itens) await aceitar(estado.jobs)(i.name, i.data, i.opts); } },
    alertas: { add: aceitar(estado.alertas) },
  };
}

const recorrente = (pagas) => calcularOrcamento({ ciclo: 'mensal', contas: { '5gb': pagas }, addons: {} }).totais.recorrente_ciclo_centavos;

function config(extras = {}) {
  return {
    ...carregarConfigWorker(ambienteSkymail(sky.baseUrl, { CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB: PRODUTO, FILA_BACKOFF_MS: '30000' })),
    skymailTimeoutMs: 200,
    skymailIntervaloMs: 0,
    ...extras,
  };
}

/** `pool`: o do handler (pode ser o com gancho); o adaptador da Skymail usa sempre o pool real. */
function montarHandler({ pool = banco.app, extras = {} } = {}) {
  const cfg = config(extras);
  return criarHandlerCaixaOperacao({
    pool,
    adaptador: criarAdaptadorSkymail(cfg, { pool: banco.app, relogio: relogio.relogio, dormir: relogio.dormir }),
    asaas: criarClienteAsaas({ baseUrl: asaas.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 300 }),
    trava: ctx.trava,
    filas,
    log,
    config: cfg,
    relogio: relogio.relogio,
  });
}

/** Pool que roda `aoPassar` (e lança, se `lancar`) na 1ª consulta que casar com `quando(texto, parametros)`. */
function comGancho(regras) {
  const pendentes = regras.map((regra) => ({ vezes: 1, ...regra }));
  async function interceptar(texto, parametros) {
    for (const regra of pendentes) {
      if (regra.vezes > 0 && regra.quando(texto, parametros ?? [])) {
        regra.vezes -= 1;
        await regra.aoPassar?.();
        if (regra.lancar) throw new Error('banco indisponível (teste)');
      }
    }
  }
  const envolver = (alvo) => new Proxy(alvo, {
    get(destino, propriedade) {
      if (propriedade === 'query') return async (texto, parametros) => { await interceptar(String(texto?.text ?? texto), parametros); return destino.query(texto, parametros); };
      if (propriedade === 'connect') return async () => envolver(await destino.connect());
      const valor = destino[propriedade];
      return typeof valor === 'function' ? valor.bind(destino) : valor;
    },
  });
  return envolver(banco.app);
}

const paraEstado = (estado) => (texto, parametros) => /UPDATE caixa_operacao SET estado = \$3/.test(texto) && parametros[2] === estado;
const fechamento = (estado) => (texto, parametros) => /UPDATE caixa_operacao SET estado = \$3.*ip = NULL/s.test(texto) && parametros[2] === estado;

/**
 * Semeia cliente, pedido ativo com `pagas` contas de 5 GB, o titular (já na Skymail) e `adicionais` caixas `ativa`.
 * Devolve o mundo `m`. Asaas e banco começam no valor de `pagas`.
 */
async function semear({ pagas = 2, adicionais = 0, assinatura = 'ativa' } = {}) {
  sequencia += 1;
  const conta = await semearContaPainel(banco.admin, { email: `caixa-op-${sequencia}@exemplo.com.br`, senha: 'Senha-de-teste-123' });
  const orcamento = calcularOrcamento({ ciclo: 'mensal', contas: { '5gb': pagas }, addons: {} });
  const { pedidoId, assinaturaIds } = await semearPedidoPainel(banco.admin, {
    clienteId: conta.clienteId,
    itens: { itens: orcamento.itens, avulsos: [] },
    dominios: [{ nome: DOMINIO, tipo: 'existente', papel: 'principal' }],
    assinaturas: [{ tipo: 'contas', asaasId: SUB, estado: assinatura, valorCentavos: recorrente(pagas) }],
  });
  const dia = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  asaas.semearAssinatura({ id: SUB, externalReference: `pedido:${pedidoId}:contas`, nextDueDate: dia, value: recorrente(pagas) / 100 });
  sky.semearCaixa({ endereco: TITULAR, accounttype: PRODUTO });
  const m = { ...conta, pedidoId, assinaturaId: assinaturaIds.contas, pagasInicial: pagas, adicionais: 0 };
  for (let i = 0; i < adicionais; i += 1) await semearAdicional(m);
  return m;
}

async function semearAdicional(m, { naSkymail = true } = {}) {
  m.adicionais += 1;
  const endereco = `extra${m.adicionais}@${DOMINIO}`;
  await banco.admin.query(
    "INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho, estado) VALUES ($1, $2, $3, '5gb', 'ativa')",
    [m.clienteId, m.pedidoId, endereco],
  );
  if (naSkymail) sky.semearCaixa({ endereco, accounttype: PRODUTO });
}

/**
 * Operação de criar, como a rota a deixa: caixa `criando` + operação. `de`/`para` padrão: a regra do plano
 * (`para = max(caixas do tipo + 1, pagas, 2)`, com o titular contado e a própria caixa não).
 */
async function abrirOperacao(m, {
  local = 'nova84', estado = 'pendente', de = m.pagasInicial, para, valorErrado = false, postEnviado = false, tentativas = 0,
} = {}) {
  const alvo = para ?? Math.max(1 + m.adicionais + 1, de, 2);
  const endereco = `${local}@${DOMINIO}`;
  const { rows: [caixa] } = await banco.admin.query(
    "INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho) VALUES ($1, $2, $3, '5gb') RETURNING id",
    [m.clienteId, m.pedidoId, endereco],
  );
  const { rows: [op] } = await banco.admin.query(
    `INSERT INTO caixa_operacao (cliente_id, pedido_id, assinatura_id, caixa_id, acao, estado, tipo, de, para, valor_esperado_centavos,
                                 post_enviado_em, tentativas, autor_id, ip, request_id)
     VALUES ($1, $2, $3, $4, 'criar', $5, '5gb', $6, $7, $8, $9::timestamptz, $10, $11, '127.0.0.1', 'req-cit84') RETURNING id`,
    [m.clienteId, m.pedidoId, m.assinaturaId, caixa.id, estado, de, alvo, recorrente(alvo) + (valorErrado ? 100 : 0),
      postEnviado ? new Date(relogio.relogio() - 60000).toISOString() : null, tentativas, m.contaId],
  );
  return { id: op.id, caixaId: caixa.id, endereco, de, para: alvo };
}

const executar = (op, handler = montarHandler()) => handler({ log, tentativa: { feita: 0, maxima: 1 } }, { operacaoId: op.id });
const avancar = (ms) => relogio.dormir(ms);

/** Executa, espera o intervalo e repete até a operação fechar (no máximo `max` vezes). */
async function ateFechar(op, { handler = montarHandler(), max = 6, passo = UMA_HORA_MS } = {}) {
  for (let i = 0; i < max; i += 1) {
    await executar(op, handler);
    if (['concluida', 'falhou'].includes((await lerOp(op)).estado)) return;
    await avancar(passo);
  }
}

const lerOp = async (op) => (await banco.admin.query('SELECT * FROM caixa_operacao WHERE id = $1', [op.id])).rows[0];
const lerCaixa = async (op) => (await banco.admin.query('SELECT * FROM caixa_adicional WHERE id = $1', [op.caixaId])).rows[0];
const pagoNoBanco = async (m) => {
  const { rows } = await banco.admin.query("SELECT quantidade FROM assinatura_quantidade WHERE assinatura_id = $1 AND tipo = '5gb'", [m.assinaturaId]);
  return rows[0]?.quantidade ?? m.pagasInicial;
};
const valorNoAsaas = () => Math.round(asaas.assinatura(SUB).value * 100);
const puts = () => asaas.chamadasDe(PUT).map((c) => Math.round(c.corpo.value * 100));
const posts = () => sky.chamadasDe(POST_CAIXA).length;
const auditorias = async (m) => (await banco.admin.query(
  "SELECT * FROM auditoria WHERE id > $1 AND acao = 'caixa_criada' AND autor_id = $2", [auditoriaAntes, m.contaId],
)).rows;

/**
 * O estado final nos três lugares. `pago`: contas pagas (Asaas e banco concordam); `posts`: `POST /mailbox` recebidos;
 * `naSkymail`: a caixa nova existe na Skymail.
 */
async function confere(m, op, { operacao, caixa, codigo, pago, nPosts, naSkymail }) {
  const o = await lerOp(op);
  assert.equal(o.estado, operacao, `operação: ${o.estado} (${o.codigo})`);
  if (codigo !== undefined) assert.equal(o.codigo, codigo, 'código da operação');
  assert.equal((await lerCaixa(op)).estado, caixa, 'caixa no banco');
  assert.equal(await pagoNoBanco(m), pago, 'contas pagas no banco');
  assert.equal(valorNoAsaas(), recorrente(pago), 'valor da assinatura no Asaas');
  assert.equal(posts(), nPosts, 'POST /mailbox na Skymail');
  assert.equal(Boolean(sky.caixa(op.endereco)), naSkymail, 'caixa na Skymail');
}

const alertasDe = (op) => filas.estado.alertas.filter((a) => a.data.operacaoId === op.id);

// ---------------------------------------------------------------------------
// Sucesso, contagem e dados sensíveis (CA3, CA4, CA8)
// ---------------------------------------------------------------------------

test('CIT-84 CA4: quem paga 2 x 5 GB e tem só o titular cria a 2ª caixa sem nenhum PUT (licença a nomear)', TAG, async () => {
  const m = await semear({ pagas: 2 });
  const op = await abrirOperacao(m);
  assert.equal(op.para, 2);
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 2, nPosts: 1, naSkymail: true });
  assert.equal(asaas.chamadasDe(PUT).length, 0);
  assert.equal(sky.caixa(op.endereco).accounttype, PRODUTO);
});

test('CIT-84 CA3: com 2 x 5 GB pagas e 2 caixas, a 3ª cobra 3 contas e o PUT leva o valor esperado da operação', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  assert.equal(op.para, 3);
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.deepEqual(puts(), [(await lerOp(op)).valor_esperado_centavos]);
  assert.equal(puts()[0], recorrente(3));
});

test('CIT-84 e CIT-100: 1ª cobrança com cupom: a prévia e o PUT usam o valor cheio, e a cobrança do cupom fica como está', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const { rows: [cupom] } = await banco.admin.query(
    `INSERT INTO cupom (codigo, tipo, valor) VALUES ('TESTE-CAIXA', 'fixo', 500)
     ON CONFLICT (codigo) DO UPDATE SET valor = 500 RETURNING id`,
  );
  await banco.admin.query('UPDATE pedido SET cupom_id = $2, primeira_fatura_contas_centavos = 1500 WHERE id = $1', [m.pedidoId, cupom.id]);
  await banco.admin.query("UPDATE assinatura SET cobranca_com_cupom_id = 'pay_com_cupom' WHERE id = $1", [m.assinaturaId]);
  const { previa } = await avaliarCriacao(banco.app, { clienteId: m.clienteId, tipo: '5gb' });
  assert.equal(previa.valorAtualCentavos, recorrente(2));
  assert.equal(previa.valorNovoCentavos, recorrente(3));
  const op = await abrirOperacao(m);
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  const [put] = asaas.chamadasDe(PUT);
  assert.equal(Math.round(put.corpo.value * 100), recorrente(3));
  assert.equal(put.corpo.updatePendingPayments, false);
  const { rows: [depois] } = await banco.admin.query(
    `SELECT a.valor_centavos, a.cobranca_com_cupom_id, p.primeira_fatura_contas_centavos
       FROM assinatura a JOIN pedido p ON p.id = a.pedido_id WHERE a.id = $1`, [m.assinaturaId],
  );
  assert.deepEqual(depois, { valor_centavos: recorrente(3), cobranca_com_cupom_id: 'pay_com_cupom', primeira_fatura_contas_centavos: 1500 });
});

test('CIT-84 CA8: sucesso grava 1 auditoria caixa_criada do cliente, sem IP na operação, e nada sensível em log, fila e alerta', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m, { local: 'segredo84' });
  await executar(op);
  const linhas = await auditorias(m);
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].autor_tipo, 'cliente');
  assert.equal(linhas[0].alvo_tipo, 'caixa');
  assert.equal(linhas[0].resultado, 'sucesso');
  assert.equal(linhas[0].detalhes.plano, '5gb');
  assert.equal((await lerOp(op)).ip, null);
  const senha = sky.chamadasDe(POST_CAIXA)[0].corpo.password;
  assert.ok(senha && senha.length >= 32, 'senha aleatória enviada à Skymail');
  const tudo = [captura.texto(), JSON.stringify(filas.estado), JSON.stringify(linhas)].join('\n');
  for (const proibido of [op.endereco, 'segredo84', senha]) assert.ok(!tudo.includes(proibido), `vazou: ${proibido === senha ? 'senha' : proibido}`);
});

// ---------------------------------------------------------------------------
// F1 e F2: antes de cobrar
// ---------------------------------------------------------------------------

test('CIT-84 F1: operação pendente sem job é enfileirada pelo ciclo do laço, uma vez, só com o operacaoId', TAG, async () => {
  const m = await semear();
  const op = await abrirOperacao(m);
  const depois = () => Date.now() + 5000;
  const r = await executarCicloCaixas({ pool: banco.app, filas, log, relogio: depois });
  assert.equal(r.enfileiradas, 1);
  await executarCicloCaixas({ pool: banco.app, filas, log, relogio: depois });
  assert.equal(filas.estado.jobs.length, 1, 'o jobId fixo impede o 2º');
  assert.equal(filas.estado.jobs[0].name, JOB_CAIXA_OPERACAO);
  assert.deepEqual(filas.estado.jobs[0].data, { operacaoId: op.id });
});

test('CIT-84 F1: operação com proxima_tentativa_em no futuro não é enfileirada', TAG, async () => {
  const m = await semear();
  const op = await abrirOperacao(m);
  await banco.admin.query("UPDATE caixa_operacao SET proxima_tentativa_em = now() + interval '2 hours' WHERE id = $1", [op.id]);
  const r = await executarCicloCaixas({ pool: banco.app, filas, log, relogio: () => Date.now() });
  assert.equal(r.enfileiradas, 0);
});

const RECUSAS_F2 = [
  ['pedido inativo', 'conta_indisponivel', async (m) => banco.admin.query("UPDATE pedido SET estado = 'expirado' WHERE id = $1", [m.pedidoId])],
  ['conta suspensa', 'conta_indisponivel', async (m) => banco.admin.query("UPDATE conta_titular SET estado = 'suspensa' WHERE id = $1", [m.contaId])],
  ['licença sem saldo', 'sem_licenca', async () => sky.semearLicenca({ productId: PRODUTO, amount: 2, count: 2 })],
  ['endereço já na Skymail', 'caixa_existente', async (m, op) => sky.semearCaixa({ endereco: op.endereco })],
  ['endereço na lixeira da Skymail', 'caixa_existente', async (m, op) => sky.semearCaixa({ endereco: op.endereco, excluida: true })],
];
for (const [nome, codigo, preparar] of RECUSAS_F2) {
  test(`CIT-84 F2: pré-checagem recusa (${nome}): falhou, sem PUT e sem POST, e o cliente segue pagando só o que pagava`, TAG, async () => {
    const m = await semear({ pagas: 2, adicionais: 1 });
    const op = await abrirOperacao(m);
    await preparar(m, op);
    await executar(op);
    await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo, pago: 2, nPosts: 0, naSkymail: sky.caixa(op.endereco) !== undefined && codigo === 'caixa_existente' });
    assert.equal(asaas.chamadasDe(PUT).length, 0);
    const [auditoria] = await auditorias(m);
    assert.equal(auditoria.resultado, 'falha');
  });
}

test('CIT-84 F2: valor esperado diferente do recalculado: falhou valor_mudou, sem PUT nem POST', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m, { valorErrado: true });
  await executar(op);
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'valor_mudou', pago: 2, nPosts: 0, naSkymail: false });
  assert.equal(asaas.chamadasDe(PUT).length, 0);
});

test('CIT-84 F2: sem licença alerta a equipe, na pré-checagem e antes do POST, uma vez a cada 24 h por conta', TAG, async () => {
  sky.semearLicenca({ productId: PRODUTO, amount: 2, count: 2 });
  const m = await semear({ pagas: 2 });
  const op = await abrirOperacao(m);
  await executar(op);
  assert.deepEqual(alertasDe(op).map((a) => a.data), [{ tipo: 'caixa_operacao', operacaoId: op.id, codigo: 'sem_licenca' }]);
  const repetida = await abrirOperacao(m, { local: 'repetida' });
  await executar(repetida);
  assert.equal((await lerOp(repetida)).codigo, 'sem_licenca');
  assert.equal(alertasDe(repetida).length, 0);
  await avancar(REALERTA_MS + 60000);
  const antesDoPost = await abrirOperacao(m, { local: 'outra', estado: 'criando_caixa' });
  await executar(antesDoPost);
  await confere(m, antesDoPost, { operacao: 'falhou', caixa: 'falhou', codigo: 'sem_licenca', pago: 2, nPosts: 0, naSkymail: false });
  assert.equal(alertasDe(antesDoPost).length, 1);
});

// ---------------------------------------------------------------------------
// F3 a F5: a cobrança
// ---------------------------------------------------------------------------

test('CIT-84 F3: PUT recusado (4xx): falhou cobranca_recusada, alerta, nenhuma caixa e a quantidade antiga nos três lugares', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  asaas.definir(PUT, { status: 400 });
  await executar(op);
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'cobranca_recusada', pago: 2, nPosts: 0, naSkymail: false });
  assert.equal(alertasDe(op).length, 1);
  assert.equal(alertasDe(op)[0].data.codigo, 'cobranca_recusada');
});

test('CIT-84 F3: cobranca_recusada alerta uma vez a cada 24 h por conta, mesmo com o cliente repetindo o pedido', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  asaas.definir(PUT, { status: 400 });
  const tentar = async (local) => {
    const op = await abrirOperacao(m, { local });
    await executar(op);
    assert.equal((await lerOp(op)).codigo, 'cobranca_recusada');
    return alertasDe(op).length;
  };
  assert.equal(await tentar('primeira'), 1);
  assert.equal(await tentar('segunda'), 0);
  await avancar(REALERTA_MS + 60000);
  assert.equal(await tentar('terceira'), 1);
});

test('CIT-84 F3: valor do PUT diferente do confirmado pelo cliente, já em cobrando: falhou valor_mudou, sem PUT, sem POST e sem alerta', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m, { estado: 'cobrando', valorErrado: true });
  await executar(op);
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'valor_mudou', pago: 2, nPosts: 0, naSkymail: false });
  assert.equal(asaas.chamadasDe(PUT).length, 0);
  assert.equal(alertasDe(op).length, 0);
});

test('CIT-84 F3: com a quantidade já cobrada em para, o valor esperado não fecha a operação: conclui sem novo PUT', TAG, async () => {
  const m = await semear({ pagas: 3, adicionais: 1 });
  const op = await abrirOperacao(m, { estado: 'cobrando', de: 2, para: 3, valorErrado: true });
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.equal(asaas.chamadasDe(PUT).length, 0);
});

test('CIT-84 F4a: PUT sem resposta e o valor não valeu: a 1ª execução fica em cobrando sem POST; a repetição refaz o PUT e cria', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  asaas.definir(PUT, { semResposta: true });
  await executar(op);
  await confere(m, op, { operacao: 'cobrando', caixa: 'criando', pago: 2, nPosts: 0, naSkymail: false });
  asaas.definir(PUT, undefined);
  await avancar(UMA_HORA_MS);
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.equal(asaas.chamadasDe(PUT).length, 2, 'o 2º PUT foi necessário');
});

test('CIT-84 F4b: PUT que valeu mas ficou sem resposta: nenhum POST antes da confirmação e a repetição não faz 2º PUT', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  asaas.definir(PUT, { criaESemResposta: true });
  await executar(op);
  assert.equal(valorNoAsaas(), recorrente(3), 'o Asaas já tem o valor novo');
  assert.equal((await lerOp(op)).estado, 'cobrando');
  assert.equal(posts(), 0);
  asaas.definir(PUT, undefined);
  await avancar(UMA_HORA_MS);
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.equal(asaas.chamadasDe(PUT).length, 1);
});

test('CIT-84 F5 (na repetição): banco falha entre o PUT e a marca; a repetição usa de/para gravados, sem pré-checagem nem valor_mudou, e sem 2º PUT', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  await executar(op, montarHandler({ pool: comGancho([{ quando: paraEstado('criando_caixa'), lancar: true }]) }));
  assert.equal((await lerOp(op)).estado, 'cobrando', 'a marca não foi gravada');
  assert.equal(await pagoNoBanco(m), 3);
  assert.equal(valorNoAsaas(), recorrente(3));
  assert.equal(posts(), 0);
  // Outra caixa nasce no intervalo: uma pré-checagem refeita daria valor_mudou e fecharia com o cliente pagando sem caixa.
  await semearAdicional(m);
  await avancar(UMA_HORA_MS);
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.equal(asaas.chamadasDe(PUT).length, 1, 'sem 2º PUT');
  assert.equal(sky.chamadasDe(GET_LICENCA).length, 2, 'licença: pré-checagem (1ª execução) e antes do POST (2ª)');
  // 1 da pré-checagem (1ª execução) + 2 da repetição (ausência antes do POST e a leitura do próprio `criarCaixa`); refazer a
  // pré-checagem daria 4 (e valor_mudou, pela caixa nova).
  assert.equal(sky.chamadasDe(GET_CAIXA).length, 3, 'GET da caixa');
});

// ---------------------------------------------------------------------------
// F6 e F7: depois da cobrança
// ---------------------------------------------------------------------------

const expirarPedido = (m) => () => banco.admin.query("UPDATE pedido SET estado = 'expirado' WHERE id = $1", [m.pedidoId]);
const suspenderConta = (m) => () => banco.admin.query("UPDATE conta_titular SET estado = 'suspensa' WHERE id = $1", [m.contaId]);

test('CIT-84 F6a: conta suspensa depois da cobrança e antes do POST: sem POST, a quantidade volta e a operação falha com conta_indisponivel', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  const pool = comGancho([{ quando: paraEstado('criando_caixa'), aoPassar: suspenderConta(m) }]);
  await ateFechar(op, { handler: montarHandler({ pool }) });
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'conta_indisponivel', pago: 2, nPosts: 0, naSkymail: false });
  assert.deepEqual(puts(), [recorrente(3), recorrente(2)]);
});

test('CIT-84 F6a (defeito): pedido inativo depois da cobrança: a volta é recusada pelo serviço de assinaturas e a operação fecha com cobranca_sem_caixa e alerta', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  const pool = comGancho([{ quando: paraEstado('criando_caixa'), aoPassar: expirarPedido(m) }]);
  await ateFechar(op, { handler: montarHandler({ pool }) });
  // O plano (F6) pede a volta para `de`; `alterarQuantidadeContas` recusa com o pedido inativo, então a cobrança fica em `para`.
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'cobranca_sem_caixa', pago: 3, nPosts: 0, naSkymail: false });
  assert.ok(alertasDe(op).some((a) => a.data.codigo === 'cobranca_sem_caixa'), 'ao menos o alerta existe');
});

test('CIT-84 F6b (na repetição): POST incerto com a caixa criada e a conta suspensa depois: conclui, sem volta da cobrança', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  sky.definir(POST_CAIXA, { criaESemResposta: true });
  await executar(op);
  assert.equal((await lerOp(op)).estado, 'criando_caixa');
  assert.ok((await lerOp(op)).post_enviado_em);
  await suspenderConta(m)();
  sky.definir(POST_CAIXA, undefined);
  await avancar(ESPERA_INCERTO_MS);
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.equal(asaas.chamadasDe(PUT).length, 1, 'não houve PUT de volta');
});

test('CIT-84 F6c (na repetição): POST incerto sem a caixa criada e a conta suspensa depois: a cobrança volta e a operação falha', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  sky.definir(POST_CAIXA, { semResposta: true });
  await executar(op);
  assert.equal((await lerOp(op)).estado, 'criando_caixa');
  await suspenderConta(m)();
  sky.definir(POST_CAIXA, undefined);
  await avancar(ESPERA_INCERTO_MS);
  await ateFechar(op);
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'conta_indisponivel', pago: 2, nPosts: 1, naSkymail: false });
  assert.deepEqual(puts(), [recorrente(3), recorrente(2)]);
});

test('CIT-84 F7a: Skymail recusa de vez o POST: com a caixa ausente, o PUT volta ao valor antigo e a operação falha com servico_recusou', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  sky.definir(POST_CAIXA, { status: 400 });
  await ateFechar(op);
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'servico_recusou', pago: 2, nPosts: 1, naSkymail: false });
  assert.deepEqual(puts(), [recorrente(3), recorrente(2)]);
  assert.equal(alertasDe(op).length >= 1, true);
});

test('CIT-84 F7b (na repetição): a própria caixa usou a última licença; a licença não é consultada de novo e a operação conclui sem volta', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  sky.semearLicenca({ productId: PRODUTO, amount: 3, count: 2 });
  sky.definir(POST_CAIXA, { criaESemResposta: true });
  await executar(op);
  assert.equal(sky.licenca(PRODUTO).count, 3, 'a última licença foi usada pela caixa');
  const consultas = sky.chamadasDe(GET_LICENCA).length;
  sky.definir(POST_CAIXA, undefined);
  await avancar(ESPERA_INCERTO_MS);
  await executar(op);
  assert.equal(sky.chamadasDe(GET_LICENCA).length, consultas, 'licença não consultada na repetição');
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.equal(asaas.chamadasDe(PUT).length, 1);
});

// ---------------------------------------------------------------------------
// F8 e F9: a volta da cobrança
// ---------------------------------------------------------------------------

test('CIT-84 F8: a volta falha com 503 e depois 200: a operação segue em desfazendo e fecha com o valor antigo', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  sky.definir(POST_CAIXA, { status: 400 });
  asaas.definir(PUT, ({ n }) => (n === 2 ? { status: 503 } : undefined));
  await executar(op);
  assert.equal((await lerOp(op)).estado, 'desfazendo');
  assert.equal(valorNoAsaas(), recorrente(3), 'a volta ainda não valeu');
  assert.equal(await pagoNoBanco(m), 3);
  await avancar(UMA_HORA_MS);
  await executar(op);
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'servico_recusou', pago: 2, nPosts: 1, naSkymail: false });
});

test('CIT-84 F9a: a volta é recusada (4xx) com a quantidade gravada em para: cobranca_sem_caixa com alerta, e a nova prévia dá de = para', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  sky.definir(POST_CAIXA, { status: 400 });
  asaas.definir(PUT, ({ n }) => (n >= 2 ? { status: 400 } : undefined));
  await ateFechar(op);
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'cobranca_sem_caixa', pago: 3, nPosts: 1, naSkymail: false });
  assert.ok(alertasDe(op).some((a) => a.data.codigo === 'cobranca_sem_caixa'));
  asaas.definir(PUT, undefined);
  const nova = await avaliarCriacao(banco.app, { clienteId: m.clienteId, tipo: '5gb' });
  assert.equal(nova.previa.de, 3);
  assert.equal(nova.previa.para, 3, 'a conta paga virou licença a nomear: a próxima criação sai sem cobrança');
  assert.equal(nova.previa.mudaValor, false);
});

test('CIT-84 F9b: cancelamento solicitado na volta: cobranca_sem_caixa com alerta, nada alterado no Asaas, e a nova criação fica bloqueada', TAG, async () => {
  const m = await semear({ pagas: 3, adicionais: 1, assinatura: 'cancelamento_solicitado' });
  const op = await abrirOperacao(m, { estado: 'desfazendo', de: 2, para: 3, postEnviado: true });
  await executar(op);
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'cobranca_sem_caixa', pago: 3, nPosts: 0, naSkymail: false });
  assert.equal(asaas.chamadasDe(PUT).length, 0);
  assert.ok(alertasDe(op).some((a) => a.data.codigo === 'cobranca_sem_caixa'));
  const nova = await avaliarCriacao(banco.app, { clienteId: m.clienteId, tipo: '5gb' });
  assert.deepEqual(nova.recusa, { status: 409, corpo: { erro: 'cobranca_bloqueada' } });
});

test('CIT-84 F9: cobranca_sem_caixa volta a alertar a cada 24 h até a baixa da equipe', TAG, async () => {
  const m = await semear({ pagas: 3, adicionais: 1, assinatura: 'cancelamento_solicitado' });
  const op = await abrirOperacao(m, { estado: 'desfazendo', de: 2, para: 3, postEnviado: true });
  const ciclo = () => executarCicloCaixas({ pool: banco.app, filas, log, relogio: relogio.relogio });
  const nAlertas = () => alertasDe(op).filter((a) => a.data.codigo === 'cobranca_sem_caixa').length;
  await executar(op);
  assert.equal(nAlertas(), 1);
  await avancar(REALERTA_MS - 60000);
  await ciclo();
  assert.equal(nAlertas(), 1, 'antes de 24 h');
  await avancar(2 * 60000);
  await ciclo();
  await ciclo();
  assert.equal(nAlertas(), 2, 'um por intervalo');
  await avancar(REALERTA_MS + 60000);
  await ciclo();
  assert.equal(nAlertas(), 3);
  await banco.admin.query('UPDATE caixa_operacao SET baixa_em = now() WHERE id = $1', [op.id]);
  await avancar(REALERTA_MS + 60000);
  await ciclo();
  assert.equal(nAlertas(), 3, 'com a baixa, o alerta para');
});

// ---------------------------------------------------------------------------
// F10 a F12: a Skymail incerta
// ---------------------------------------------------------------------------

test('CIT-84 F10: POST sem resposta: sem nova chamada à Skymail antes de 30 s; depois, a caixa existente conclui a operação', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  sky.definir(POST_CAIXA, { criaESemResposta: true });
  await executar(op);
  const o = await lerOp(op);
  assert.equal(o.estado, 'criando_caixa');
  assert.ok(o.post_enviado_em);
  const chamadas = sky.chamadas.length;
  await avancar(10000);
  await executar(op);
  assert.equal(sky.chamadas.length, chamadas, 'nenhuma chamada em 10 s');
  assert.equal((await lerOp(op)).estado, 'criando_caixa');
  await avancar(ESPERA_INCERTO_MS);
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.equal((await auditorias(m)).length, 1);
});

const RAMOS_F11 = [
  ['a caixa existe: conclui', async (op) => { sky.semearCaixa({ endereco: op.endereco }); }, { operacao: 'concluida', caixa: 'ativa', pago: 3, naSkymail: true }],
  ['a caixa está ausente: a cobrança volta e a operação falha', async () => {}, { operacao: 'falhou', caixa: 'falhou', codigo: 'servico_indisponivel', pago: 2, naSkymail: false }],
  ['a caixa está na lixeira: segue aberta, com alerta', async (op) => { sky.semearCaixa({ endereco: op.endereco, excluida: true }); }, { operacao: 'criando_caixa', caixa: 'criando', pago: 3, naSkymail: false }],
  ['sem leitura: segue aberta, com alerta', async () => { sky.definir(GET_CAIXA, { semResposta: true }); sky.definir(GET_LIXEIRA, { semResposta: true }); }, { operacao: 'criando_caixa', caixa: 'criando', pago: 3, naSkymail: false }],
];
for (const [nome, preparar, esperado] of RAMOS_F11) {
  test(`CIT-84 F11: Skymail sem resposta por 8 execuções, ${nome}`, TAG, async () => {
    const m = await semear({ pagas: 3, adicionais: 1 });
    const op = await abrirOperacao(m, { estado: 'criando_caixa', de: 2, para: 3, postEnviado: true, tentativas: 8 });
    sky.definir(POST_CAIXA, { semResposta: true });
    await preparar(op);
    await ateFechar(op, { max: 3 });
    await confere(m, op, { nPosts: 0, ...esperado });
    if (esperado.operacao === 'criando_caixa') {
      assert.ok(alertasDe(op).length >= 1, 'alerta à equipe');
      assert.equal(asaas.chamadasDe(PUT).length, 0, 'a cobrança não volta com a caixa em dúvida');
    }
  });
}

test('CIT-84 F11: Skymail fora entre a cobrança e o POST: depois de 8 falhas a cobrança volta e a operação falha com servico_indisponivel', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  asaas.definir(PUT, () => { sky.definir(GET_CAIXA, { semResposta: true }); });
  await executar(op);
  const cobrada = await lerOp(op);
  assert.equal(cobrada.estado, 'criando_caixa');
  assert.equal(cobrada.post_enviado_em, null);
  assert.equal(await pagoNoBanco(m), 3);
  await avancar(UMA_HORA_MS);
  await ateFechar(op, { max: 8 });
  await confere(m, op, { operacao: 'falhou', caixa: 'falhou', codigo: 'servico_indisponivel', pago: 2, nPosts: 0, naSkymail: false });
  assert.deepEqual(puts(), [recorrente(3), recorrente(2)]);
  assert.ok(alertasDe(op).some((a) => a.data.codigo === 'servico_indisponivel'));
});

test('CIT-84: duas execuções simultâneas da mesma operação fazem 1 PUT e 1 POST e concluem uma vez', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  await Promise.all([executar(op, montarHandler()), executar(op, montarHandler())]);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.deepEqual(puts(), [recorrente(3)]);
  assert.equal((await auditorias(m)).length, 1);
});

test('CIT-84 F12 (na repetição): caixa criada e o banco falha ao concluir; a repetição conclui com 1 caixa na Skymail e 1 auditoria', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  await executar(op, montarHandler({ pool: comGancho([{ quando: fechamento('concluida'), lancar: true }]) }));
  assert.equal((await lerOp(op)).estado, 'criando_caixa');
  assert.equal((await lerCaixa(op)).estado, 'criando');
  assert.equal((await auditorias(m)).length, 0);
  assert.ok(sky.caixa(op.endereco), 'a caixa já existe na Skymail');
  await avancar(ESPERA_INCERTO_MS);
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.equal((await auditorias(m)).length, 1);
});

// ---------------------------------------------------------------------------
// F13: alteração presa e assinatura cancelada
// ---------------------------------------------------------------------------

async function prenderCobranca() {
  asaas.definir(PUT, { status: 503 });
  asaas.definir(GET_ASSINATURA, { status: 503 });
}

test('CIT-84 F13a: alteração presa em pendente não fecha a operação, sem POST, e conclui depois de resolvida', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  await prenderCobranca();
  for (let i = 0; i < 4; i += 1) {
    await executar(op);
    await avancar(UMA_HORA_MS);
  }
  const preso = await lerOp(op);
  assert.equal(preso.estado, 'cobrando');
  assert.equal(posts(), 0);
  assert.ok(alertasDe(op).length >= 1, 'alerta à equipe');
  assert.equal(await pagoNoBanco(m), 2);
  asaas.definir(PUT, undefined);
  asaas.definir(GET_ASSINATURA, undefined);
  await ateFechar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
});

test('CIT-84 F13a: valor desconhecido no Asaas (alteração segue pendente, 409 alteracao_pendente): a operação não fecha nem cria a caixa; corrigido o valor, conclui', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  asaas.definir(PUT, { status: 503 });
  await executar(op);
  assert.equal((await lerOp(op)).estado, 'cobrando');
  asaas.definir(PUT, undefined);
  asaas.assinatura(SUB).value = 99.99;
  for (let i = 0; i < 3; i += 1) {
    await avancar(UMA_HORA_MS);
    await executar(op);
  }
  assert.equal((await lerOp(op)).estado, 'cobrando', 'alteracao_pendente nunca é definitivo');
  assert.equal(posts(), 0);
  assert.equal(await pagoNoBanco(m), 2);
  assert.ok(alertasDe(op).length >= 1);
  asaas.assinatura(SUB).value = recorrente(2) / 100;
  await ateFechar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
});

test('CIT-84 F13b: assinatura cancelada em cobrando, mesmo com a alteração presa: falhou assinatura_encerrada, sem POST', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  await prenderCobranca();
  await executar(op);
  assert.equal((await lerOp(op)).estado, 'cobrando');
  await banco.admin.query("UPDATE assinatura SET estado = 'cancelada' WHERE id = $1", [m.assinaturaId]);
  await avancar(UMA_HORA_MS);
  await executar(op);
  assert.equal((await lerOp(op)).estado, 'falhou');
  assert.equal((await lerOp(op)).codigo, 'assinatura_encerrada');
  assert.equal((await lerCaixa(op)).estado, 'falhou');
  assert.equal(posts(), 0);
  assert.equal(sky.caixa(op.endereco), undefined);
});

test('CIT-84 F13b: assinatura cancelada em desfazendo, mesmo com a alteração presa: falhou assinatura_encerrada', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  sky.definir(POST_CAIXA, { status: 400 });
  asaas.definir(PUT, ({ n }) => (n >= 2 ? { status: 503 } : undefined));
  asaas.definir(GET_ASSINATURA, ({ n }) => (n >= 3 ? { status: 503 } : undefined));
  await executar(op);
  assert.equal((await lerOp(op)).estado, 'desfazendo');
  await banco.admin.query("UPDATE assinatura SET estado = 'cancelada' WHERE id = $1", [m.assinaturaId]);
  await avancar(UMA_HORA_MS);
  await executar(op);
  assert.equal((await lerOp(op)).estado, 'falhou');
  assert.equal((await lerOp(op)).codigo, 'assinatura_encerrada');
  assert.equal(sky.caixa(op.endereco), undefined);
});

// ---------------------------------------------------------------------------
// F14 e CA7: suspensão por inadimplência
// ---------------------------------------------------------------------------

const suspender = (m) => () => banco.admin.query(
  "UPDATE conta_titular SET estado = 'suspensa', suspensa_em = now(), motivo_suspensao = 'inadimplencia' WHERE id = $1", [m.contaId],
);
const marcaDe = async (m) => (await banco.admin.query('SELECT caixa_alvo FROM inadimplencia_conta WHERE conta_titular_id = $1', [m.contaId])).rows[0]?.caixa_alvo;
const depoisDoPost = () => (texto) => /FROM conta_titular/.test(texto) && posts() >= 1;

test('CIT-84 F14: conta suspensa por inadimplência entre o POST e a conclusão: a caixa nova fica ativa com a marca disabled e o ajuste é enfileirado', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  const pool = comGancho([{ quando: depoisDoPost(), aoPassar: suspender(m) }]);
  await executar(op, montarHandler({ pool, extras: { inadimplenciaHabilitado: true } }));
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.equal(await marcaDe(m), 'disabled');
  const ajuste = filas.estado.jobs.filter((j) => j.name === JOB_INADIMPLENCIA);
  assert.equal(ajuste.length, 1);
  assert.equal(ajuste[0].data.contaId, m.contaId);
});

test('CIT-84 F14: sem a flag da inadimplência, a marca é gravada e nenhum ajuste é enfileirado (a varredura cobre)', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  const pool = comGancho([{ quando: depoisDoPost(), aoPassar: suspender(m) }]);
  await executar(op, montarHandler({ pool, extras: { inadimplenciaHabilitado: false } }));
  assert.equal((await lerOp(op)).estado, 'concluida');
  assert.equal(await marcaDe(m), 'disabled');
  assert.equal(filas.estado.jobs.filter((j) => j.name === JOB_INADIMPLENCIA).length, 0);
});

test('CIT-84 F14: conta não suspensa conclui sem marca nem ajuste', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  await executar(op, montarHandler({ extras: { inadimplenciaHabilitado: true } }));
  assert.equal(await marcaDe(m), undefined);
  assert.equal(filas.estado.jobs.length, 0);
});

test('CIT-84 F14: trava inadimplencia ocupada: a transação final não roda (caixa segue criando) e a repetição conclui sem duplicar', TAG, async () => {
  const m = await semear({ pagas: 2, adicionais: 1 });
  const op = await abrirOperacao(m);
  const token = await ctx.trava.adquirir(m.contaId, 600000, 'inadimplencia');
  assert.ok(token, 'a trava do ajuste em curso');
  await executar(op);
  assert.equal((await lerOp(op)).estado, 'criando_caixa');
  assert.equal((await lerCaixa(op)).estado, 'criando', 'a transação final não rodou sob a trava alheia');
  assert.equal((await auditorias(m)).length, 0);
  assert.equal(posts(), 1);
  await ctx.trava.liberar(m.contaId, token, 'inadimplencia');
  await avancar(ESPERA_INCERTO_MS);
  await executar(op);
  await confere(m, op, { operacao: 'concluida', caixa: 'ativa', pago: 3, nPosts: 1, naSkymail: true });
  assert.equal((await auditorias(m)).length, 1);
  assert.equal(sky.chamadasDe(POST_CAIXA).length, 1, 'sem 2º POST');
});
