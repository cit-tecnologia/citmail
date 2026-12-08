// CIT-289 CA2, CA3 e CA9: varredura do worker que calcula a data de encerramento das solicitações de
// cancelamento registradas sem data (`calcularDatasCancelamento`) e alerta a equipe quando a data
// não sai. Banco temporário migrado (papel da aplicação), stub HTTP do Asaas, trava no Redis de teste
// e filas falsas que capturam os alertas. Solicitações semeadas direto (superusuário), com
// `solicitado_em` recuado. Datas relativas ao hoje do banco (America/Sao_Paulo). Dados fictícios.
// Os nomes do módulo (`calcularDatasCancelamento`, `iniciarCalculoDatasCancelamento`) e as chaves do
// resultado (`calculadas`, `falhas`, `puladas`, `alertadas`) seguem o padrão de `reconciliacao.js`;
// o e-mail da data calculada é provado em `email-cancelamento.test.js`.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { criarServicoAssinaturas } from '../src/assinaturas/quantidade.js';
import { criarLogger } from '../src/log.js';
import * as modulo from '../src/painel/data-cancelamento.js';
import { calcularOrcamento } from '../src/precos/servico.js';
import {
  aplicarMigracoes, criarBancoTemporario, criarCapturaDeLog, criarSessoesTeste, removerBancoTemporario, semearContaPainel,
  semearPedidoPainel,
} from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';

const TAG = { tag: '@CIT-289' };
const EMAIL = 'titular@exemplo.com.br';
const COMENTARIO = 'Comentario-ficticio-do-titular';
const MOTIVO = 'encerrou_atividade';
const PROTOCOLO = 'CAN-20261201-7K3M9QX2';
const COBRANCAS = 'GET /subscriptions/{id}/payments';
const ASSINATURA = 'GET /subscriptions/{id}';
const ALERTA = 'cancelamento_sem_data';

let nomeBanco;
let admin;
let poolApp;
let ctx;
let stub;
let conta;
let filas;
let captura;
let log;
let auditoriaAntes;
const dias = new Map();
const dia = (n) => dias.get(n);

function criarFilasFalsas() {
  const estado = { alertas: [], falhar: false };
  return {
    estado,
    alertas: {
      async add(name, data, opts) {
        if (estado.falhar) throw Object.assign(new Error('redis fora 127.0.0.1:6379'), { name: 'MaxRetriesPerRequestError' });
        estado.alertas.push({ name, data, opts });
      },
    },
  };
}

const adaptador = () => criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 1000 });

function ciclo(opcoes = {}) {
  return modulo.calcularDatasCancelamento({
    pool: poolApp, asaas: adaptador(), trava: ctx.trava, filas, log, timeoutMs: 1000, ...opcoes,
  });
}

const chaveTrava = () => `${ctx.prefixo}:trava:cancelamento:${conta.clienteId}`;

/**
 * Solicitação `aberta` sem data de `conta`, registrada há `recuo`, com as assinaturas de `especificacoes`
 * (`{ tipo, asaasId, ciclo?, estado? }`; cada uma num pedido `ativo`) em `cancelamento_solicitado` sem data;
 * `estado: 'cancelada'` fica fora do cálculo, mas aponta para a solicitação. Devolve `{ solicitacaoId, assinaturaIds }`.
 */
async function semearSemData({
  recuo = '5 minutes', protocolo = PROTOCOLO, dono = conta,
  especificacoes = [{ tipo: 'contas', asaasId: 'sub_stub_contas' }],
} = {}) {
  const assinaturaIds = [];
  for (const { estado = 'cancelamento_solicitado', ...resto } of especificacoes) {
    const { assinaturaIds: ids } = await semearPedidoPainel(admin, {
      clienteId: dono.clienteId, assinaturas: [{ ...resto, estado: estado === 'cancelada' ? 'cancelada' : 'ativa' }],
    });
    assinaturaIds.push({ id: ids[resto.tipo], estado });
  }
  const { rows: [{ id: solicitacaoId }] } = await admin.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, comentario, solicitado_em)
     VALUES ($1, $2, $3, $4, $5, now() - $6::interval) RETURNING id`,
    [dono.contaId, dono.clienteId, protocolo, MOTIVO, COMENTARIO, recuo],
  );
  for (const { id, estado } of assinaturaIds) {
    await admin.query(
      estado === 'cancelada'
        ? 'UPDATE assinatura SET solicitacao_cancelamento_id = $2 WHERE id = $1'
        : "UPDATE assinatura SET estado = 'cancelamento_solicitado', solicitacao_cancelamento_id = $2, encerra_em = NULL WHERE id = $1",
      [id, solicitacaoId],
    );
  }
  return { solicitacaoId, assinaturaIds: assinaturaIds.map((a) => a.id) };
}

const cobrancaAberta = (assinaturaId, dueDate, dateCreated = dia(0), status = 'PENDING') => stub.semearCobranca({
  assinaturaId, status, value: 32, dateCreated, dueDate,
});

async function solicitacao(id) {
  return (await admin.query(
    `SELECT estado, to_char(encerra_em, 'YYYY-MM-DD') AS encerra_em, data_tentada_em, data_falha, data_alertada_em, data_geracao
       FROM solicitacao_cancelamento WHERE id = $1`,
    [id],
  )).rows[0];
}

async function datasDasAssinaturas(solicitacaoId) {
  return (await admin.query(
    `SELECT tipo, estado, to_char(encerra_em, 'YYYY-MM-DD') AS encerra_em FROM assinatura
      WHERE solicitacao_cancelamento_id = $1 ORDER BY tipo, estado`,
    [solicitacaoId],
  )).rows;
}

const eventos = async () => (await admin.query("SELECT * FROM evento WHERE nome = 'cancelamento_data_calculada' ORDER BY ocorrido_em")).rows;

async function auditorias() {
  return (await admin.query(
    `SELECT autor_tipo, acao, alvo_tipo, alvo_id, resultado, detalhes, detalhes::text AS texto
       FROM auditoria WHERE acao = 'cancelamento_data_calculada' AND id > $1 ORDER BY id`,
    [auditoriaAntes],
  )).rows;
}

const alertas = () => filas.estado.alertas;

function textoDosAlertas() {
  return alertas().map((a) => `${JSON.stringify(a)}\n${montarTextoAlerta(a.data)}`).join('\n');
}

function semDadoPrivado(texto) {
  for (const proibido of [COMENTARIO, MOTIVO, EMAIL, 'sub_stub_', 'sub_']) assert.ok(!texto.includes(proibido), proibido);
}

before(async () => {
  const banco = await criarBancoTemporario();
  nomeBanco = banco.nomeBanco;
  const { url } = banco;
  await aplicarMigracoes(url);
  admin = new Pool({ connectionString: url, max: 3 });
  poolApp = new Pool({ connectionString: url, max: 5, options: `-c role=${nomeBanco}_aplicacao` });
  ctx = criarSessoesTeste();
  await ctx.pronta();
  stub = await criarStubAsaas();
  const { rows } = await admin.query(
    `SELECT n, to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date + n, 'YYYY-MM-DD') AS data
       FROM unnest(ARRAY[-20, -10, -5, -3, 0, 4, 5, 9, 10, 30, 39, 40, 59, 60, 79, 80, 349, 350]) AS n`,
  );
  for (const { n, data } of rows) dias.set(n, data);
  conta = await semearContaPainel(admin, { email: EMAIL });
});

after(async () => {
  await poolApp?.end();
  await admin?.end();
  await ctx?.fechar();
  await stub?.fechar();
  await removerBancoTemporario(nomeBanco);
});

beforeEach(async () => {
  await ctx.limparTravas();
  stub.limpar();
  await admin.query('DELETE FROM assinatura');
  await admin.query('DELETE FROM pedido_dominio');
  await admin.query('DELETE FROM pedido');
  await admin.query('DELETE FROM solicitacao_cancelamento');
  await admin.query('DELETE FROM evento');
  auditoriaAntes = (await admin.query('SELECT COALESCE(max(id), 0) AS id FROM auditoria')).rows[0].id;
  filas = criarFilasFalsas();
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'info', stream: captura.stream });
});

// ---------------------------------------------------------------------------
// CA2: o worker calcula a data
// ---------------------------------------------------------------------------

test('CIT-289 CA2: Asaas ok → grava hoje + 9 (contas) e hoje + 349 (domínios) na solicitação e nas assinaturas, 1 auditoria e 1 evento; o 2º ciclo não faz nada', TAG, async () => {
  const { solicitacaoId, assinaturaIds } = await semearSemData({
    especificacoes: [{ tipo: 'contas', asaasId: 'sub_stub_contas' }, { tipo: 'dominios', asaasId: 'sub_stub_dominios' }],
  });
  cobrancaAberta('sub_stub_contas', dia(10));
  stub.semearAssinatura({ id: 'sub_stub_dominios', externalReference: 'pedido:a', nextDueDate: dia(350) });
  stub.semearCobranca({ assinaturaId: 'sub_stub_dominios', status: 'RECEIVED', value: 79, dateCreated: dia(-15), dueDate: dia(-15) });

  const resultado = await ciclo();
  assert.equal(resultado.calculadas, 1);

  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.estado, 'aberta');
  assert.equal(linha.encerra_em, dia(9));
  assert.deepStrictEqual(await datasDasAssinaturas(solicitacaoId), [
    { tipo: 'contas', estado: 'cancelamento_solicitado', encerra_em: dia(9) },
    { tipo: 'dominios', estado: 'cancelamento_solicitado', encerra_em: dia(349) },
  ]);

  const [auditoria, ...maisAuditorias] = await auditorias();
  assert.equal(maisAuditorias.length, 0);
  assert.equal(auditoria.autor_tipo, 'sistema');
  assert.equal(auditoria.alvo_tipo, 'conta');
  assert.equal(auditoria.alvo_id, conta.contaId);
  assert.equal(auditoria.resultado, 'sucesso');
  assert.deepStrictEqual(auditoria.detalhes, { protocolo: PROTOCOLO, encerra_em: dia(9) });
  assert.ok(!auditoria.texto.includes(COMENTARIO));

  const [evento, ...maisEventos] = await eventos();
  assert.equal(maisEventos.length, 0);
  assert.equal(evento.agregado_tipo, 'conta_titular');
  assert.equal(evento.agregado_id, conta.contaId);
  assert.equal(evento.chave_idempotencia, `cancelamento_data_calculada-${PROTOCOLO}`);
  assert.deepStrictEqual(evento.payload, {
    contaId: conta.contaId, solicitacaoId, protocolo: PROTOCOLO, encerraEm: dia(9), dominiosEncerraEm: dia(349),
  });
  assert.equal(assinaturaIds.length, 2);
  assert.equal(await ctx.redis.exists(chaveTrava()), 0, 'trava liberada');
  assert.equal(alertas().length, 0);

  // 2º ciclo: a solicitação já tem data; nada novo.
  stub.limpar();
  const segundo = await ciclo();
  assert.equal(segundo.calculadas, 0);
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await eventos()).length, 1);
  assert.equal((await auditorias()).length, 1);
});

test('CIT-289 CA2: só contas e sem domínios → o payload do evento não traz dominiosEncerraEm', TAG, async () => {
  const { solicitacaoId } = await semearSemData();
  cobrancaAberta('sub_stub_contas', dia(10));
  await ciclo();
  const [evento] = await eventos();
  assert.ok(!Object.hasOwn(evento.payload, 'dominiosEncerraEm'));
  assert.equal(evento.payload.encerraEm, dia(9));
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, dia(9));
});

test('CIT-289 CA2: base no passado → a data é a do dia do pedido (referência), não a do cálculo', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '3 days' });
  cobrancaAberta('sub_stub_contas', dia(-5), dia(-20), 'OVERDUE');
  await ciclo();
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, dia(-3));
  assert.deepStrictEqual((await datasDasAssinaturas(solicitacaoId)).map((a) => a.encerra_em), [dia(-3)]);
  assert.equal((await eventos())[0].payload.encerraEm, dia(-3));
});

test('CIT-289 CA2: cobrança criada depois do pedido e vencendo além de referência + 1 ciclo é ignorada no cálculo da base', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '3 days' });
  // Emitida antes do pedido, vence em hoje + 10; a outra foi criada depois do pedido (hoje) e vence em hoje + 40,
  // além de referência (hoje - 3) + 1 mês: é do ciclo seguinte e não conta.
  cobrancaAberta('sub_stub_contas', dia(10), dia(-10));
  cobrancaAberta('sub_stub_contas', dia(40), dia(0));
  await ciclo();
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, dia(9));
});

test('CIT-289 CA2: cobrança criada depois do pedido mas vencendo dentro do ciclo vale (cenário A)', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '3 days' });
  cobrancaAberta('sub_stub_contas', dia(10), dia(-10));
  // Criada depois do pedido (hoje) e vence em hoje + 5, dentro de referência (hoje - 3) + 1 mês: é a cobrança do ciclo pago.
  cobrancaAberta('sub_stub_contas', dia(5), dia(0));
  await ciclo();
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, dia(4));
  assert.equal((await solicitacao(solicitacaoId)).data_falha, null);
});

test('CIT-289 CA2: dateCreated com hora é aceito (só o dia conta) e a cobrança do ciclo seguinte segue ignorada', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '3 days' });
  cobrancaAberta('sub_stub_contas', dia(10), `${dia(-10)}T10:30:00`);
  cobrancaAberta('sub_stub_contas', dia(40), `${dia(0)}T10:00:00`);
  const resultado = await ciclo();
  assert.equal(resultado.calculadas, 1);
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.data_falha, null);
  assert.equal(linha.encerra_em, dia(9));
});

test('CIT-289 CA2: base além de um ciclo e da folga de geração depois do pedido → nada gravado, data_falha base_apos_pedido e alerta imediato', TAG, async () => {
  const { solicitacaoId } = await semearSemData();
  // Ciclo mensal, pedido agora: hoje + 80 passa de 1 mês + 40 dias (o cartão foi cobrado durante a indisponibilidade).
  stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:a', nextDueDate: dia(80) });
  await ciclo();
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.encerra_em, null);
  assert.equal(linha.data_falha, 'base_apos_pedido');
  assert.deepStrictEqual((await datasDasAssinaturas(solicitacaoId)).map((a) => a.encerra_em), [null]);
  assert.equal((await eventos()).length, 0);
  assert.equal((await auditorias()).length, 0);
  assert.deepStrictEqual(alertas().map((a) => a.opts.jobId), [`alerta-${ALERTA}-base_apos_pedido-${solicitacaoId}-1`]);
});

test('CIT-289 CA2: ciclo pago antes do pedido (nextDueDate além de referência + 1 ciclo) → guarda estrita: base_apos_pedido, sem gravar, com alerta (cenário B)', TAG, async () => {
  const { solicitacaoId } = await semearSemData();
  stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:a', nextDueDate: dia(60) });
  await ciclo();
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.data_falha, 'base_apos_pedido');
  assert.equal(linha.encerra_em, null);
  assert.equal((await eventos()).length, 0);
  assert.deepStrictEqual(alertas().map((a) => a.opts.jobId), [`alerta-${ALERTA}-base_apos_pedido-${solicitacaoId}-1`]);
});

test('CIT-289 CA2: cartão cobrado durante a indisponibilidade (nextDueDate = referência + 40, mensal) → base_apos_pedido, sem gravar', TAG, async () => {
  const { solicitacaoId } = await semearSemData();
  stub.semearAssinatura({ id: 'sub_stub_contas', externalReference: 'pedido:a', nextDueDate: dia(40) });
  await ciclo();
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.data_falha, 'base_apos_pedido');
  assert.equal(linha.encerra_em, null);
  assert.deepStrictEqual((await datasDasAssinaturas(solicitacaoId)).map((a) => a.encerra_em), [null]);
  assert.equal(alertas().length, 1);
});

test('CIT-289 CA2: só cobrança criada depois do pedido e vencendo além de referência + 1 ciclo → vira a base, sem GET /subscriptions/{id}, e cai em base_apos_pedido', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '3 days' });
  cobrancaAberta('sub_stub_contas', dia(40), dia(0));
  await ciclo();
  assert.equal(stub.chamadasDe(ASSINATURA).length, 0, 'a 2ª rodada não roda');
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.data_falha, 'base_apos_pedido');
  assert.equal(linha.encerra_em, null);
  assert.equal((await eventos()).length, 0);
  assert.equal(alertas().length, 1);
});

test('CIT-289 CA2: mais de 8 assinaturas → calcula em lotes (no máximo 8 consultas ao mesmo tempo) e grava as 10', TAG, async () => {
  const especificacoes = [];
  for (let n = 0; n < 5; n++) {
    especificacoes.push({ tipo: 'contas', asaasId: `sub_stub_c${n}` }, { tipo: 'dominios', asaasId: `sub_stub_d${n}` });
  }
  const { solicitacaoId } = await semearSemData({ especificacoes });
  for (let n = 0; n < 5; n++) {
    cobrancaAberta(`sub_stub_c${n}`, dia(10));
    stub.semearAssinatura({ id: `sub_stub_d${n}`, externalReference: `pedido:d${n}`, nextDueDate: dia(350) });
  }
  const real = adaptador();
  let emVoo = 0;
  let maximo = 0;
  const medir = (funcao) => async (...argumentos) => {
    emVoo += 1;
    maximo = Math.max(maximo, emVoo);
    try {
      return await funcao.apply(real, argumentos);
    } finally {
      emVoo -= 1;
    }
  };
  const asaas = { ...real, proximaCobranca: medir(real.proximaCobranca), consultarAssinatura: medir(real.consultarAssinatura) };

  const resultado = await ciclo({ asaas });
  assert.equal(resultado.calculadas, 1);
  assert.ok(maximo > 0 && maximo <= 8, `consultas simultâneas: ${maximo}`);
  const datas = await datasDasAssinaturas(solicitacaoId);
  assert.equal(datas.length, 10);
  assert.equal(datas.filter((a) => a.encerra_em === dia(9)).length, 5);
  assert.equal(datas.filter((a) => a.encerra_em === dia(349)).length, 5);
  assert.equal((await eventos()).length, 1);
  assert.equal((await auditorias()).length, 1);
});

test('CIT-289 CA2: solicitação mais nova que a idade mínima (ainda no POST) não é tocada', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '1 second' });
  cobrancaAberta('sub_stub_contas', dia(10));
  const resultado = await ciclo();
  assert.equal(resultado.calculadas, 0);
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, null);
});

test('CIT-289 CA2: solicitação já efetivada (com data, pelo CHECK da CIT-290) não é calculada', TAG, async () => {
  const { solicitacaoId } = await semearSemData();
  await admin.query("UPDATE solicitacao_cancelamento SET estado = 'efetivada', efetivada_em = now(), encerra_em = current_date WHERE id = $1", [solicitacaoId]);
  cobrancaAberta('sub_stub_contas', dia(10));
  assert.equal((await ciclo()).calculadas, 0);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-289 CA2: falha do Asaas (500) → nada gravado, data_falha http_5xx, tentada marcada; retentada só depois de 10 min', TAG, async () => {
  const { solicitacaoId } = await semearSemData();
  stub.definir(COBRANCAS, { status: 500 });
  const primeiro = await ciclo();
  assert.equal(primeiro.calculadas, 0);
  assert.equal(primeiro.falhas, 1);
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.encerra_em, null);
  assert.equal(linha.data_falha, 'http_5xx');
  assert.ok(linha.data_tentada_em instanceof Date);
  assert.equal((await eventos()).length, 0);

  // Tentada há pouco: sai do lote.
  stub.limpar();
  cobrancaAberta('sub_stub_contas', dia(10));
  assert.equal((await ciclo()).calculadas, 0);
  assert.equal(stub.chamadas.length, 0);

  // Passados 10 min, o Asaas voltou: calcula.
  await admin.query("UPDATE solicitacao_cancelamento SET data_tentada_em = now() - interval '11 minutes' WHERE id = $1", [solicitacaoId]);
  assert.equal((await ciclo()).calculadas, 1);
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, dia(9));
});

// ---------------------------------------------------------------------------
// CA3: alerta da equipe
// ---------------------------------------------------------------------------

async function esperadoDoAlerta(solicitacaoId, codigo) {
  assert.equal(alertas().length, 1, JSON.stringify(alertas()));
  const [alerta] = alertas();
  assert.equal(alerta.name, ALERTA);
  assert.equal(alerta.opts.jobId, `alerta-${ALERTA}-${codigo}-${solicitacaoId}-1`);
  assert.equal(alerta.data.tipo, ALERTA);
  assert.equal(alerta.data.codigo, codigo);
  assert.equal(alerta.data.solicitacaoId, solicitacaoId);
  assert.equal(
    montarTextoAlerta(alerta.data),
    `Cancelamento sem data de encerramento: protocolo=${PROTOCOLO} solicitacao=${solicitacaoId} conta=${conta.contaId} codigo=${codigo}`,
  );
  semDadoPrivado(textoDosAlertas());
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.data_geracao, 1);
  assert.ok(linha.data_alertada_em instanceof Date);
}

test('CIT-289 CA3: sem data há mais de 24 h e o Asaas com 500 → 1 alerta com o código http_5xx; o 2º ciclo em menos de 24 h não alerta', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '25 hours' });
  stub.definir(COBRANCAS, { status: 500 });
  const primeiro = await ciclo();
  assert.equal(primeiro.alertadas, 1);
  await esperadoDoAlerta(solicitacaoId, 'http_5xx');

  await admin.query("UPDATE solicitacao_cancelamento SET data_tentada_em = now() - interval '11 minutes' WHERE id = $1", [solicitacaoId]);
  assert.equal((await ciclo()).alertadas, 0);
  assert.equal(alertas().length, 1);
});

test('CIT-289 CA3: 24 h depois do alerta, a geração 2 alerta de novo', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '26 hours' });
  stub.definir(COBRANCAS, { status: 500 });
  await ciclo();
  await admin.query(
    "UPDATE solicitacao_cancelamento SET data_alertada_em = now() - interval '25 hours', data_tentada_em = now() - interval '11 minutes' WHERE id = $1",
    [solicitacaoId],
  );
  assert.equal((await ciclo()).alertadas, 1);
  assert.equal(alertas().at(-1).opts.jobId, `alerta-${ALERTA}-http_5xx-${solicitacaoId}-2`);
  assert.equal((await solicitacao(solicitacaoId)).data_geracao, 2);
});

test('CIT-289 CA3: worker sem adaptador do Asaas → o alerta sai mesmo assim, com o código sem_adaptador', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '25 hours' });
  const resultado = await ciclo({ asaas: null });
  assert.equal(resultado.calculadas, 0);
  assert.equal(resultado.alertadas, 1);
  assert.equal(stub.chamadas.length, 0);
  await esperadoDoAlerta(solicitacaoId, 'sem_adaptador');
});

test('CIT-289 CA3: nunca tentada (a tentativa não chegou a gravar) → o alerta sai com o código nunca_tentada', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '25 hours' });
  cobrancaAberta('sub_stub_contas', dia(10));
  // O UPDATE da tentativa falha (banco fora para ele): a solicitação segue sem `data_tentada_em`.
  const pool = {
    query: (sql, parametros) => (/UPDATE solicitacao_cancelamento[\s\S]*data_tentada_em\s*=/.test(sql)
      ? Promise.reject(Object.assign(new Error('banco fora'), { code: '57014' }))
      : poolApp.query(sql, parametros)),
    connect: () => poolApp.connect(),
  };
  const resultado = await ciclo({ pool });
  assert.equal(resultado.alertadas, 1);
  assert.equal((await solicitacao(solicitacaoId)).data_tentada_em, null);
  await esperadoDoAlerta(solicitacaoId, 'nunca_tentada');
});

test('CIT-289 CA3: tentada, sem falha gravada e sem data há mais de 24 h → o alerta sai com o código sem_resultado', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '25 hours' });
  // Tentada há 1 min (fora da retentativa de 10 min): sem `data_falha` e sem data.
  await admin.query("UPDATE solicitacao_cancelamento SET data_tentada_em = now() - interval '1 minute' WHERE id = $1", [solicitacaoId]);
  const resultado = await ciclo();
  assert.equal(resultado.alertadas, 1);
  assert.equal(stub.chamadas.length, 0);
  await esperadoDoAlerta(solicitacaoId, 'sem_resultado');
});

test('CIT-289 CA3: sem data há mais de 24 h e a trava ocupada → alerta sem calcular', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '25 hours' });
  cobrancaAberta('sub_stub_contas', dia(10));
  await ctx.redis.set(chaveTrava(), 'de-outro', 'PX', 60000);
  const resultado = await ciclo();
  assert.equal(resultado.calculadas, 0);
  assert.equal(stub.chamadas.length, 0);
  assert.equal(alertas().length, 1);
  assert.equal(alertas()[0].data.solicitacaoId, solicitacaoId);
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, null);
});

test('CIT-289 CA3: solicitação recente com assinatura inativa no Asaas → alerta já no 1º ciclo (permanente)', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ especificacoes: [{ tipo: 'dominios', asaasId: 'sub_stub_dominios' }] });
  stub.semearAssinatura({ id: 'sub_stub_dominios', externalReference: 'pedido:a', nextDueDate: dia(350), status: 'INACTIVE' });
  await ciclo();
  assert.equal((await solicitacao(solicitacaoId)).data_falha, 'assinatura_inativa');
  await esperadoDoAlerta(solicitacaoId, 'assinatura_inativa');
});

test('CIT-289 CA3: solicitação recente com 404 do Asaas → alerta já no 1º ciclo com o código nao_encontrado', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ especificacoes: [{ tipo: 'dominios', asaasId: 'sub_stub_dominios' }] });
  stub.definir(ASSINATURA, { status: 404 });
  await ciclo();
  assert.equal((await solicitacao(solicitacaoId)).data_falha, 'nao_encontrado');
  await esperadoDoAlerta(solicitacaoId, 'nao_encontrado');
});

test('CIT-289 CA3: solicitação recente sem nenhuma assinatura em cancelamento_solicitado → alerta sem_assinatura no 1º ciclo', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ especificacoes: [{ tipo: 'contas', asaasId: 'sub_stub_contas', estado: 'cancelada' }] });
  await ciclo();
  assert.equal((await solicitacao(solicitacaoId)).data_falha, 'sem_assinatura');
  await esperadoDoAlerta(solicitacaoId, 'sem_assinatura');
});

test('CIT-289 CA3: solicitação recente com 429 do Asaas → data_falha http_429 e nenhum alerta antes de 24 h', TAG, async () => {
  const { solicitacaoId } = await semearSemData();
  stub.definir(COBRANCAS, { status: 429 });
  const resultado = await ciclo();
  assert.equal(resultado.alertadas, 0);
  assert.equal((await solicitacao(solicitacaoId)).data_falha, 'http_429');
  assert.equal(alertas().length, 0);
});

test('CIT-289 CA3: solicitação recente com 500 do Asaas (transitória) → nenhum alerta antes de 24 h', TAG, async () => {
  await semearSemData();
  stub.definir(COBRANCAS, { status: 500 });
  assert.equal((await ciclo()).alertadas, 0);
  assert.equal(alertas().length, 0);
});

test('CIT-289 CA3: solicitação já com data nunca alerta, mesmo antiga', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '30 hours' });
  await admin.query('UPDATE solicitacao_cancelamento SET encerra_em = current_date + 9 WHERE id = $1', [solicitacaoId]);
  await admin.query('UPDATE assinatura SET encerra_em = current_date + 9 WHERE solicitacao_cancelamento_id = $1', [solicitacaoId]);
  const resultado = await ciclo({ asaas: null });
  assert.equal(resultado.alertadas, 0);
  assert.equal(alertas().length, 0);
});

test('CIT-289 CA3: Redis fora no alerta → só log (sem host), geração e marca não gravadas', TAG, async () => {
  const { solicitacaoId } = await semearSemData({ recuo: '25 hours' });
  stub.definir(COBRANCAS, { status: 500 });
  filas.estado.falhar = true;
  const resultado = await ciclo();
  assert.equal(resultado.alertadas, 0);
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.data_geracao, 0);
  assert.equal(linha.data_alertada_em, null);
  assert.ok(!captura.texto().includes('6379'));
  semDadoPrivado(captura.texto());
});

// ---------------------------------------------------------------------------
// CA9: concorrência, assinatura cancelada, quantidade e privacidade
// ---------------------------------------------------------------------------

test('CIT-289 CA9: dois ciclos ao mesmo tempo sobre a mesma solicitação → 1 cálculo, 1 evento, 1 auditoria', TAG, async () => {
  const { solicitacaoId } = await semearSemData();
  cobrancaAberta('sub_stub_contas', dia(10));
  const [a, b] = await Promise.all([ciclo(), ciclo()]);
  assert.equal(a.calculadas + b.calculadas, 1);
  assert.equal((await eventos()).length, 1);
  assert.equal((await auditorias()).length, 1);
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, dia(9));
  assert.equal(await ctx.redis.exists(chaveTrava()), 0, 'trava liberada');
});

test('CIT-289 CA9: trava do cliente ocupada (pelo POST) → pula sem consultar o Asaas e sem gravar', TAG, async () => {
  const { solicitacaoId } = await semearSemData();
  cobrancaAberta('sub_stub_contas', dia(10));
  await ctx.redis.set(chaveTrava(), 'do-post', 'PX', 60000);
  const resultado = await ciclo();
  assert.equal(resultado.puladas, 1);
  assert.equal(resultado.calculadas, 0);
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, null);
  assert.equal((await eventos()).length, 0);
  assert.equal(await ctx.redis.get(chaveTrava()), 'do-post', 'a trava alheia continua');
});

test('CIT-289 CA9: assinatura da solicitação que virou cancelada fica fora do cálculo, sem cas_sem_linha', TAG, async () => {
  const { solicitacaoId } = await semearSemData({
    especificacoes: [
      { tipo: 'contas', asaasId: 'sub_stub_contas' },
      { tipo: 'dominios', asaasId: 'sub_stub_dominios', estado: 'cancelada' },
    ],
  });
  cobrancaAberta('sub_stub_contas', dia(10));
  const resultado = await ciclo();
  assert.equal(resultado.calculadas, 1);
  assert.deepStrictEqual(await datasDasAssinaturas(solicitacaoId), [
    { tipo: 'contas', estado: 'cancelamento_solicitado', encerra_em: dia(9) },
    { tipo: 'dominios', estado: 'cancelada', encerra_em: null },
  ]);
  assert.ok(!captura.linhas().some((l) => l.codigo === 'cas_sem_linha'));
  assert.equal((await solicitacao(solicitacaoId)).data_falha, null);
  assert.ok(!stub.chamadas.some((c) => c.caminho.includes('sub_stub_dominios')), 'a cancelada não é consultada');
});

test('CIT-289 CA9: assinatura cancelada por fora durante o Asaas → nada gravado (cas_sem_linha) e nenhum evento', TAG, async () => {
  const { solicitacaoId } = await semearSemData({
    especificacoes: [{ tipo: 'contas', asaasId: 'sub_stub_contas' }, { tipo: 'dominios', asaasId: 'sub_stub_dominios' }],
  });
  cobrancaAberta('sub_stub_contas', dia(10));
  stub.semearAssinatura({ id: 'sub_stub_dominios', externalReference: 'pedido:a', nextDueDate: dia(350) });
  stub.definir(COBRANCAS, { atrasoMs: 150 });
  const pendente = ciclo();
  await stub.esperarChamada(COBRANCAS);
  await admin.query("UPDATE assinatura SET estado = 'cancelada' WHERE asaas_assinatura_id = 'sub_stub_dominios'");
  const resultado = await pendente;
  assert.equal(resultado.calculadas, 0);
  assert.ok(captura.linhas().some((l) => l.codigo === 'cas_sem_linha'));
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, null);
  assert.equal((await eventos()).length, 0);
  assert.equal((await auditorias()).length, 0);
  assert.equal(await ctx.redis.exists(chaveTrava()), 0, 'trava liberada');
});

test('CIT-289 CA9: alterar a quantidade de assinatura em cancelamento_solicitado sem data → 409 cancelamento_solicitado', TAG, async () => {
  const orcamento = calcularOrcamento({ ciclo: 'mensal', contas: { '25gb': 1 } });
  const { assinaturaIds } = await semearPedidoPainel(admin, {
    clienteId: conta.clienteId,
    itens: { itens: orcamento.itens, avulsos: [] },
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_contas', valorCentavos: orcamento.totais.recorrente_ciclo_centavos }],
  });
  const { rows: [{ id: solicitacaoId }] } = await admin.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo)
     VALUES ($1, $2, $3, 'preco') RETURNING id`,
    [conta.contaId, conta.clienteId, PROTOCOLO],
  );
  await admin.query(
    "UPDATE assinatura SET estado = 'cancelamento_solicitado', solicitacao_cancelamento_id = $2, encerra_em = NULL WHERE id = $1",
    [assinaturaIds.contas, solicitacaoId],
  );
  const servico = criarServicoAssinaturas({ banco: poolApp, asaas: adaptador(), trava: ctx.trava, filas, log, timeoutMs: 1000 });
  const resposta = await servico.alterarQuantidadeContas({
    clienteId: conta.clienteId,
    assinaturaId: assinaturaIds.contas,
    tipo: '25gb',
    quantidade: 2,
    quantidadeEsperada: 1,
    autor: { tipo: 'cliente', id: conta.contaId },
    ip: '127.0.0.1',
    requestId: 'req-cit-289',
  });
  assert.deepStrictEqual(resposta, { status: 409, corpo: { erro: 'cancelamento_solicitado' } });
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-289 CA9: logs, alertas, evento e auditoria da varredura sem comentário, motivo, e-mail nem ids do Asaas', TAG, async () => {
  await semearSemData({ recuo: '25 hours' });
  stub.definir(COBRANCAS, { status: 500 });
  await ciclo();
  assert.equal(alertas().length, 1);
  await admin.query("UPDATE solicitacao_cancelamento SET encerra_em = NULL, data_tentada_em = NULL");
  stub.limpar();
  cobrancaAberta('sub_stub_contas', dia(10), dia(-5));
  await ciclo();
  const [evento] = await eventos();
  const [auditoria] = await auditorias();
  assert.ok(evento, 'o 2º ciclo calculou');
  semDadoPrivado([
    captura.texto(), textoDosAlertas(), JSON.stringify(evento.payload), auditoria.texto,
  ].join('\n'));
});

test('CIT-289: o laço do worker roda um ciclo ao iniciar e o close() espera o ciclo em curso', TAG, async () => {
  const { solicitacaoId } = await semearSemData();
  cobrancaAberta('sub_stub_contas', dia(10));
  let resolver;
  const rodou = new Promise((r) => { resolver = r; });
  const laco = modulo.iniciarCalculoDatasCancelamento({
    pool: poolApp, asaas: adaptador(), trava: ctx.trava, filas, log, timeoutMs: 1000, intervaloMs: 60000, aoCiclo: resolver,
  });
  const resultado = await rodou;
  await laco.close();
  assert.equal(resultado.calculadas, 1);
  assert.equal((await solicitacao(solicitacaoId)).encerra_em, dia(9));
});

test('CIT-289: erro num item da varredura não derruba os outros e a trava é liberada', TAG, async () => {
  const outra = await semearContaPainel(admin, { email: 'outra@exemplo.com.br' });
  const primeira = await semearSemData({ protocolo: 'CAN-20261201-AAAAAAAA', recuo: '6 minutes' });
  const segunda = await semearSemData({
    protocolo: 'CAN-20261201-BBBBBBBB', dono: outra, recuo: '5 minutes',
    especificacoes: [{ tipo: 'contas', asaasId: 'sub_stub_outra' }],
  });
  cobrancaAberta('sub_stub_contas', dia(10));
  cobrancaAberta('sub_stub_outra', dia(10));
  let falhou = false;
  const pool = {
    query: (sql, parametros) => {
      if (!falhou && /UPDATE solicitacao_cancelamento[\s\S]*data_tentada_em\s*=/.test(sql)) {
        falhou = true;
        return Promise.reject(Object.assign(new Error('banco fora'), { code: '57014' }));
      }
      return poolApp.query(sql, parametros);
    },
    connect: () => poolApp.connect(),
  };
  const resultado = await ciclo({ pool });
  assert.equal(resultado.calculadas, 1);
  assert.equal((await solicitacao(primeira.solicitacaoId)).encerra_em, null);
  assert.equal((await solicitacao(segunda.solicitacaoId)).encerra_em, dia(9));
  assert.equal(await ctx.redis.exists(chaveTrava()), 0, 'trava liberada');
});
