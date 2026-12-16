// CIT-290 CA1 a CA10 e CA12: varredura do worker que efetiva o cancelamento por assinatura, em duas fases
// (fase A no Asaas na véspera de `encerra_em`: remove as cobranças futuras e põe o `endDate`; fase B no dia
// seguinte a `encerra_em`: assinatura `cancelada`, evento, auditoria, pendências financeiras). Banco temporário
// migrado (papel da aplicação), stub HTTP do Asaas com estado, trava real no Redis de teste e filas falsas
// que capturam os alertas. Solicitações semeadas direto (superusuário); `hoje` injetado na varredura, datas
// relativas ao hoje do banco (America/Sao_Paulo); a retentativa de 10 min e os 24 h recuam colunas por UPDATE.
// Contrato assumido (plano CIT-290): `efetivarCancelamentos({ pool, asaas, trava, filas, log, timeoutMs, hoje })`
// → `{ puladas, ... }` e `iniciarEfetivacaoCancelamentos({ ..., intervaloMs, aoCiclo })` com `close()`, em
// `src/painel/efetivacao-cancelamento.js`. Só dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { criarLogger } from '../src/log.js';
import * as modulo from '../src/painel/efetivacao-cancelamento.js';
import {
  aplicarMigracoes, criarBancoTemporario, criarCapturaDeLog, criarSessoesTeste, removerBancoTemporario, semearContaPainel,
  semearPedidoPainel,
} from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';

const TAG = { tag: '@CIT-290' };
const EMAIL = 'titular@exemplo.com.br';
const COMENTARIO = 'Comentario-ficticio-do-titular';
const MOTIVO = 'encerrou_atividade';
const PROTOCOLO = 'CAN-20261201-7K3M9QX2';
const SUB_CONTAS = 'sub_ficticio_contas';
const SUB_DOMINIOS = 'sub_ficticio_dominios';
const PUT = 'PUT /subscriptions/{id}';
const GET_ASSINATURA = 'GET /subscriptions/{id}';
const DELETE_ASSINATURA = 'DELETE /subscriptions/{id}';
const DELETE_COBRANCA = 'DELETE /payments/{id}';
const LISTA = 'GET /subscriptions/{id}/payments';
const ALERTA_EFETIVACAO = 'cancelamento_efetivacao';
const ALERTA_PENDENCIA = 'cancelamento_pendencia_financeira';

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
let base;

/** Data `AAAA-MM-DD` do hoje do banco somado a `n` dias. */
const D = (n) => {
  const data = new Date(`${base}T00:00:00Z`);
  data.setUTCDate(data.getUTCDate() + n);
  return data.toISOString().slice(0, 10);
};
// `H`: data de encerramento das contas na maioria dos casos.
const H = 10;

/**
 * Fila de alertas falsa: guarda as aceitas (sem duplicar `jobId`, como o BullMQ), conta todas as tentativas e
 * rejeita as `falhasRestantes` primeiras (ou todas, com `falhar`).
 */
function criarFilasFalsas() {
  const estado = { alertas: [], tentativas: [], falhar: false, falhasRestantes: 0 };
  return {
    estado,
    alertas: {
      async add(name, data, opts) {
        estado.tentativas.push({ name, data, opts });
        if (estado.falhar || estado.falhasRestantes > 0) {
          if (estado.falhasRestantes > 0) estado.falhasRestantes -= 1;
          throw Object.assign(new Error('redis fora 127.0.0.1:6379'), { name: 'MaxRetriesPerRequestError' });
        }
        if (!estado.alertas.some((a) => a.opts?.jobId === opts?.jobId)) estado.alertas.push({ name, data, opts });
      },
    },
  };
}

const adaptador = () => criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 1000 });

/** Um ciclo da varredura com `hoje = D(n)` (sem `n`, o hoje real). */
function ciclo(n, opcoes = {}) {
  return modulo.efetivarCancelamentos({
    pool: poolApp, asaas: adaptador(), trava: ctx.trava, filas, log, timeoutMs: 1000, ...(n === undefined ? {} : { hoje: D(n) }), ...opcoes,
  });
}

const chaveTrava = () => `${ctx.prefixo}:trava:cancelamento:${conta.clienteId}`;

/** Recuo da retentativa de 10 min (o intervalo não é injetável). */
const recuar = () => admin.query(
  "UPDATE solicitacao_cancelamento SET efetivacao_tentada_em = efetivacao_tentada_em - interval '11 minutes'",
);
/** Recuo de 24 h: retentativa, alerta e PUT do plano B com dívida. */
const recuarDia = () => admin.query(
  `UPDATE solicitacao_cancelamento SET efetivacao_tentada_em = efetivacao_tentada_em - interval '25 hours',
          efetivacao_alertada_em = efetivacao_alertada_em - interval '25 hours'`,
).then(() => admin.query("UPDATE assinatura SET asaas_put_recusado_em = asaas_put_recusado_em - interval '25 hours'"));

/**
 * Pedido com as assinaturas de `assinaturas` (`{ tipo, asaasId, encerraEm, fora?, semStub? }`): as que não são `fora`
 * ficam em `cancelamento_solicitado` na solicitação `aberta` (com a maior `encerraEm`); `fora` fica `ativa`.
 * Cada uma é semeada no stub. Devolve `{ solicitacaoId, pedidoId, ids: { <tipo>: id } }`.
 */
async function semear({
  protocolo = PROTOCOLO, dono = conta, assinaturas = [{ tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H) }],
} = {}) {
  const { pedidoId, assinaturaIds } = await semearPedidoPainel(admin, {
    clienteId: dono.clienteId, assinaturas: assinaturas.map(({ tipo, asaasId }) => ({ tipo, asaasId, estado: 'ativa' })),
  });
  const datas = assinaturas.filter((a) => !a.fora && a.encerraEm).map((a) => a.encerraEm).sort();
  const { rows: [{ id: solicitacaoId }] } = await admin.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, comentario, solicitado_em, encerra_em)
     VALUES ($1, $2, $3, $4, $5, now() - interval '3 days', $6) RETURNING id`,
    [dono.contaId, dono.clienteId, protocolo, MOTIVO, COMENTARIO, datas.at(-1) ?? null],
  );
  for (const a of assinaturas) {
    if (!a.fora) {
      await admin.query(
        "UPDATE assinatura SET estado = 'cancelamento_solicitado', solicitacao_cancelamento_id = $2, encerra_em = $3 WHERE id = $1",
        [assinaturaIds[a.tipo], solicitacaoId, a.encerraEm ?? null],
      );
    }
    if (!a.semStub) stub.semearAssinatura({ id: a.asaasId, externalReference: `pedido:${pedidoId}:${a.tipo}` });
  }
  return { solicitacaoId, pedidoId, ids: assinaturaIds };
}

const cobranca = (id, assinaturaId, vencimento, status = 'PENDING') => stub.semearCobranca({
  id, assinaturaId, status, value: 32, dateCreated: D(-20), dueDate: vencimento,
});

async function solicitacao(id) {
  return (await admin.query(
    `SELECT estado, efetivada_em, efetivacao_tentada_em, efetivacao_alertada_em, efetivacao_falha, efetivacao_falhas,
            efetivacao_geracao
       FROM solicitacao_cancelamento WHERE id = $1`,
    [id],
  )).rows[0];
}

async function assinatura(id) {
  return (await admin.query(
    `SELECT estado, to_char(encerra_em, 'YYYY-MM-DD') AS encerra_em, asaas_encerrada_em, asaas_encerramento, pendencia_codigos,
            pendencia_alertada_em FROM assinatura WHERE id = $1`,
    [id],
  )).rows[0];
}

const estadoDoPedido = async (id) => (await admin.query('SELECT estado FROM pedido WHERE id = $1', [id])).rows[0].estado;
const eventos = async () => (await admin.query("SELECT * FROM evento WHERE nome = 'assinatura_cancelada' ORDER BY ocorrido_em, id")).rows;

async function auditorias() {
  return (await admin.query(
    `SELECT autor_tipo, acao, alvo_tipo, alvo_id, resultado, detalhes, detalhes::text AS texto
       FROM auditoria WHERE acao = 'assinatura_cancelada' AND id > $1 ORDER BY id`,
    [auditoriaAntes],
  )).rows;
}

const alertas = (nome) => filas.estado.alertas.filter((a) => nome === undefined || a.name === nome);
const jobIds = (nome) => alertas(nome).map((a) => a.opts.jobId).sort();
const escritasDa = (asaasId) => stub.chamadas.filter((c) => c.metodo !== 'GET' && c.caminho.includes(asaasId));
const putsDe = (asaasId) => stub.chamadasDe(PUT).filter((c) => c.caminho.endsWith(`/${asaasId}`));
const deletesDeAssinatura = () => stub.chamadasDe(DELETE_ASSINATURA);

function semDadoPrivado(texto) {
  for (const proibido of [COMENTARIO, MOTIVO, EMAIL, 'sub_', 'pay_']) assert.ok(!texto.includes(proibido), proibido);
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
  base = (await admin.query("SELECT to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYY-MM-DD') AS data")).rows[0].data;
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
  await admin.query('DELETE FROM assinatura_alteracao');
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
// CA1: efetivação feliz, datas por assinatura
// ---------------------------------------------------------------------------

test('CIT-290 CA1: contas na véspera, domínios 30 dias depois; fase B no dia seguinte a cada data; solicitação e pedido só na última; nenhum DELETE da assinatura', TAG, async () => {
  const { solicitacaoId, pedidoId, ids } = await semear({
    assinaturas: [
      { tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H) },
      { tipo: 'dominios', asaasId: SUB_DOMINIOS, encerraEm: D(H + 30) },
    ],
  });
  cobranca('pay_ficticio_contas_futura', SUB_CONTAS, D(H + 1));
  cobranca('pay_ficticio_dominios_futura', SUB_DOMINIOS, D(H + 31));

  // hoje = H - 1: fase A das contas; domínios intocado.
  await ciclo(H - 1);
  assert.deepStrictEqual(stub.cobrancasRemovidas(), ['pay_ficticio_contas_futura']);
  assert.equal(putsDe(SUB_CONTAS).length, 1);
  assert.deepStrictEqual(putsDe(SUB_CONTAS)[0].corpo, { endDate: D(H) });
  assert.equal(stub.assinatura(SUB_CONTAS).endDate, D(H));
  const contas = await assinatura(ids.contas);
  assert.equal(contas.estado, 'cancelamento_solicitado');
  assert.equal(contas.asaas_encerramento, 'data_fim');
  assert.ok(contas.asaas_encerrada_em);
  assert.ok(!stub.chamadas.some((c) => c.caminho.includes(SUB_DOMINIOS)), 'domínios fora da fase A');
  assert.equal((await assinatura(ids.dominios)).asaas_encerrada_em, null);

  // hoje = H: dia ainda coberto, nada novo; a assinatura segue em cancelamento_solicitado (painel `aberta: true`).
  await recuar();
  const antes = stub.chamadas.length;
  await ciclo(H);
  assert.equal(stub.chamadas.length, antes);
  assert.equal((await assinatura(ids.contas)).estado, 'cancelamento_solicitado');
  assert.equal((await eventos()).length, 0);

  // hoje = H + 1: fase B das contas.
  await recuar();
  await ciclo(H + 1);
  assert.equal((await assinatura(ids.contas)).estado, 'cancelada');
  assert.equal((await eventos()).length, 1);
  const [auditoria, ...maisAuditorias] = await auditorias();
  assert.equal(maisAuditorias.length, 0);
  assert.equal(auditoria.autor_tipo, 'sistema');
  assert.equal(auditoria.alvo_tipo, 'assinatura');
  assert.equal(auditoria.alvo_id, ids.contas);
  assert.equal((await solicitacao(solicitacaoId)).estado, 'aberta');
  assert.equal(await estadoDoPedido(pedidoId), 'ativo');

  // hoje = H + 29 e H + 31: fase A e fase B dos domínios.
  await recuar();
  await ciclo(H + 29);
  assert.deepStrictEqual(stub.cobrancasRemovidas(), ['pay_ficticio_contas_futura', 'pay_ficticio_dominios_futura']);
  assert.equal(stub.assinatura(SUB_DOMINIOS).endDate, D(H + 30));
  await recuar();
  await ciclo(H + 31);
  assert.equal((await assinatura(ids.dominios)).estado, 'cancelada');
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.estado, 'efetivada');
  assert.ok(linha.efetivada_em);
  assert.equal(await estadoDoPedido(pedidoId), 'cancelado');
  assert.equal((await eventos()).length, 2);
  assert.equal((await auditorias()).length, 2);
  assert.equal(deletesDeAssinatura().length, 0, 'nenhum DELETE /subscriptions no caminho normal');

  // Ciclo seguinte: nada a fazer.
  await recuar();
  const depois = stub.chamadas.length;
  await ciclo(H + 32);
  assert.equal(stub.chamadas.length, depois);
  assert.equal(await ctx.redis.exists(chaveTrava()), 0, 'trava liberada');
});

// ---------------------------------------------------------------------------
// CA2: fora da data
// ---------------------------------------------------------------------------

test('CIT-290 CA2: encerra_em além de hoje + 1 → 0 chamadas e nada gravado', TAG, async () => {
  const { solicitacaoId, ids } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  await ciclo(H - 2);
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_tentada_em, null);
  assert.equal((await assinatura(ids.contas)).asaas_encerrada_em, null);
});

test('CIT-290 CA2: encerra_em nula → 0 chamadas e nada gravado', TAG, async () => {
  const { solicitacaoId } = await semear({ assinaturas: [{ tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: null }] });
  await ciclo(H);
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_tentada_em, null);
});

test('CIT-290 CA2: solicitação já efetivada → 0 chamadas e nada gravado', TAG, async () => {
  const { solicitacaoId, ids } = await semear({ assinaturas: [{ tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H - 5) }] });
  await admin.query("UPDATE assinatura SET estado = 'cancelada' WHERE id = $1", [ids.contas]);
  await admin.query("UPDATE solicitacao_cancelamento SET estado = 'efetivada', efetivada_em = now() WHERE id = $1", [solicitacaoId]);
  await ciclo(H);
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_tentada_em, null);
  assert.equal((await eventos()).length, 0);
});

// ---------------------------------------------------------------------------
// CA3: classificação das cobranças e pendências
// ---------------------------------------------------------------------------

test('CIT-290 CA3: remove só as futuras em aberto; dívida, paga após e a conferir ficam; a fase B grava as 3 pendências e alerta 1 job por código', TAG, async () => {
  const { ids } = await semear();
  cobranca('pay_ficticio_divida', SUB_CONTAS, D(H - 20), 'OVERDUE');
  cobranca('pay_ficticio_futura_vencida', SUB_CONTAS, D(H + 1), 'OVERDUE');
  cobranca('pay_ficticio_futura_analise', SUB_CONTAS, D(H + 31), 'AWAITING_RISK_ANALYSIS');
  cobranca('pay_ficticio_paga_apos', SUB_CONTAS, D(H + 1), 'CONFIRMED');
  cobranca('pay_ficticio_a_conferir', SUB_CONTAS, D(H + 1), 'REFUNDED');

  await ciclo(H - 1);
  assert.deepStrictEqual(stub.cobrancasRemovidas().sort(), ['pay_ficticio_futura_analise', 'pay_ficticio_futura_vencida']);
  assert.equal((await assinatura(ids.contas)).asaas_encerramento, 'data_fim');
  assert.equal(alertas().length, 0, 'sem alerta na fase A');

  await recuar();
  await ciclo(H + 1);
  const linha = await assinatura(ids.contas);
  assert.equal(linha.estado, 'cancelada');
  assert.deepStrictEqual([...linha.pendencia_codigos].sort(), ['a_conferir', 'divida_em_aberto', 'paga_apos_encerramento']);
  assert.deepStrictEqual(stub.cobrancasRemovidas().sort(), ['pay_ficticio_futura_analise', 'pay_ficticio_futura_vencida'], 'as demais não foram tocadas');
  assert.deepStrictEqual(jobIds(ALERTA_PENDENCIA), [
    `alerta-${ALERTA_PENDENCIA}-a_conferir-${ids.contas}-1`,
    `alerta-${ALERTA_PENDENCIA}-divida_em_aberto-${ids.contas}-1`,
    `alerta-${ALERTA_PENDENCIA}-paga_apos_encerramento-${ids.contas}-1`,
  ]);
  for (const { data } of alertas(ALERTA_PENDENCIA)) {
    assert.equal(data.tipo, ALERTA_PENDENCIA);
    assert.equal(data.assinaturaId, ids.contas);
  }
  assert.ok(linha.pendencia_alertada_em);
  semDadoPrivado([captura.texto(), ...alertas().map((a) => `${JSON.stringify(a)}${montarTextoAlerta(a.data)}`)].join('\n'));
});

test('CIT-290 CA3: fila falhando no 1º envio → pendencia_alertada_em nula; o próximo ciclo envia os 3 jobs sem duplicar', TAG, async () => {
  const { ids } = await semear();
  cobranca('pay_ficticio_divida', SUB_CONTAS, D(H - 20), 'OVERDUE');
  cobranca('pay_ficticio_paga_apos', SUB_CONTAS, D(H + 1), 'CONFIRMED');
  cobranca('pay_ficticio_a_conferir', SUB_CONTAS, D(H + 1), 'REFUNDED');
  await ciclo(H - 1);
  filas.estado.falhasRestantes = 1;
  await recuar();
  await ciclo(H + 1);
  assert.equal((await assinatura(ids.contas)).estado, 'cancelada', 'a transação não depende da fila');
  assert.equal((await assinatura(ids.contas)).pendencia_alertada_em, null);
  await ciclo(H + 1);
  assert.ok((await assinatura(ids.contas)).pendencia_alertada_em);
  assert.equal(alertas(ALERTA_PENDENCIA).length, 3);
  assert.equal(new Set(jobIds(ALERTA_PENDENCIA)).size, 3);
  // Depois de gravada a marca, nada é reenviado.
  const tentativas = filas.estado.tentativas.length;
  await ciclo(H + 2);
  assert.equal(filas.estado.tentativas.length, tentativas);
});

test('CIT-290 CA3: DELETE da futura recusado (400) com a cobrança já paga na releitura → segue, pendência paga_apos_encerramento', TAG, async () => {
  const { ids } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definir(DELETE_COBRANCA, () => {
    stub.mudarStatusCobranca('pay_ficticio_futura', 'CONFIRMED');
    return { status: 400 };
  });
  await ciclo(H - 1);
  assert.equal((await assinatura(ids.contas)).asaas_encerramento, 'data_fim');
  assert.equal(putsDe(SUB_CONTAS).length, 1);
  await recuar();
  await ciclo(H + 1);
  assert.deepStrictEqual((await assinatura(ids.contas)).pendencia_codigos, ['paga_apos_encerramento']);
});

test('CIT-290 CA3: DELETE da futura recusado (400) e ainda em aberto → remocao_recusada, alerta no 1º ciclo e nova tentativa na retentativa', TAG, async () => {
  const { solicitacaoId, ids } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definir(DELETE_COBRANCA, { status: 400 });
  await ciclo(H - 1);
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.efetivacao_falha, 'remocao_recusada');
  assert.equal((await assinatura(ids.contas)).asaas_encerrada_em, null);
  assert.deepStrictEqual(jobIds(ALERTA_EFETIVACAO), [`alerta-${ALERTA_EFETIVACAO}-remocao_recusada-${solicitacaoId}-1`]);
  await recuar();
  await ciclo(H - 1);
  assert.equal(stub.chamadasDe(DELETE_COBRANCA).length, 2, 'volta a tentar na retentativa');
});

test('CIT-290 CA3: temMais na lista → faturas_demais, sem PUT, alerta no 1º ciclo e nova leitura na retentativa', TAG, async () => {
  const { solicitacaoId } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definirTemMais(SUB_CONTAS, true);
  await ciclo(H - 1);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_falha, 'faturas_demais');
  assert.equal(putsDe(SUB_CONTAS).length, 0);
  assert.deepStrictEqual(jobIds(ALERTA_EFETIVACAO), [`alerta-${ALERTA_EFETIVACAO}-faturas_demais-${solicitacaoId}-1`]);
  await recuar();
  await ciclo(H - 1);
  assert.equal(stub.chamadasDe(LISTA).length, 2, 'volta a listar na retentativa');
});

test('CIT-290 CA3: 6 futuras → 5 removidas e futura_restante (sem alerta); o próximo ciclo conclui', TAG, async () => {
  const { solicitacaoId, ids } = await semear();
  for (let i = 1; i <= 6; i += 1) cobranca(`pay_ficticio_futura_${i}`, SUB_CONTAS, D(H + i));
  await ciclo(H - 1);
  assert.equal(stub.cobrancasRemovidas().length, 5);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_falha, 'futura_restante');
  assert.equal((await assinatura(ids.contas)).asaas_encerrada_em, null);
  assert.equal(alertas(ALERTA_EFETIVACAO).length, 0);
  await recuar();
  await ciclo(H - 1);
  assert.equal(stub.cobrancasRemovidas().length, 6);
  assert.equal((await assinatura(ids.contas)).asaas_encerramento, 'data_fim');
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_falha, null);
});

// ---------------------------------------------------------------------------
// CA4: plano B
// ---------------------------------------------------------------------------

test('CIT-290 CA4: PUT recusado (400) sem dívida → futuras removidas antes, 1 DELETE /subscriptions, removida', TAG, async () => {
  const { ids } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definir(PUT, { status: 400 });
  await ciclo(H - 1);
  assert.deepStrictEqual(stub.cobrancasRemovidas(), ['pay_ficticio_futura']);
  assert.equal(deletesDeAssinatura().length, 1);
  assert.equal((await assinatura(ids.contas)).asaas_encerramento, 'removida');
  const rotulos = stub.rotulos();
  assert.ok(rotulos.indexOf(DELETE_COBRANCA) < rotulos.indexOf(PUT), 'futuras antes do PUT');
  assert.ok(rotulos.indexOf(PUT) < rotulos.indexOf(DELETE_ASSINATURA), 'PUT antes do DELETE da assinatura');
});

test('CIT-290 CA4: PUT recusado com dívida → nunca DELETE da assinatura, encerramento_recusado_com_divida e 1 alerta no 1º ciclo; solicitação aberta', TAG, async () => {
  const { solicitacaoId, ids } = await semear();
  cobranca('pay_ficticio_divida', SUB_CONTAS, D(H - 5), 'OVERDUE');
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definir(PUT, { status: 400 });
  await ciclo(H - 1);
  const linha = await solicitacao(solicitacaoId);
  assert.equal(linha.efetivacao_falha, 'encerramento_recusado_com_divida');
  assert.equal(linha.estado, 'aberta');
  assert.equal(deletesDeAssinatura().length, 0);
  assert.deepStrictEqual(stub.cobrancasRemovidas(), ['pay_ficticio_futura']);
  assert.deepStrictEqual(jobIds(ALERTA_EFETIVACAO), [`alerta-${ALERTA_EFETIVACAO}-encerramento_recusado_com_divida-${solicitacaoId}-1`]);
  assert.equal((await assinatura(ids.contas)).asaas_encerrada_em, null);
});

test('CIT-290 CA4: com dívida, a retentativa remove a futura nova sem repetir o PUT antes de 24 h; depois de 24 h repete o PUT', TAG, async () => {
  await semear();
  cobranca('pay_ficticio_divida', SUB_CONTAS, D(H - 5), 'OVERDUE');
  stub.definir(PUT, { status: 400 });
  await ciclo(H - 1);
  assert.equal(putsDe(SUB_CONTAS).length, 1);
  const nova = 'pay_ficticio_nova';
  cobranca(nova, SUB_CONTAS, D(H + 1));
  await recuar();
  await ciclo(H - 1);
  assert.deepStrictEqual(stub.cobrancasRemovidas(), [nova]);
  assert.equal(putsDe(SUB_CONTAS).length, 1, 'sem novo PUT antes de 24 h');
  assert.equal(deletesDeAssinatura().length, 0);
  await recuarDia();
  await ciclo(H - 1);
  assert.equal(putsDe(SUB_CONTAS).length, 2, 'PUT de novo depois de 24 h');
});

test('CIT-290 CA4: com dívida, a dívida paga no Asaas leva a retentativa ao plano B sem dívida: 1 DELETE da assinatura e conclui', TAG, async () => {
  const { solicitacaoId, ids } = await semear();
  cobranca('pay_ficticio_divida', SUB_CONTAS, D(H - 5), 'OVERDUE');
  stub.definir(PUT, { status: 400 });
  await ciclo(H - 1);
  assert.equal(deletesDeAssinatura().length, 0);
  stub.mudarStatusCobranca('pay_ficticio_divida', 'RECEIVED');
  await recuarDia();
  await ciclo(H - 1);
  assert.equal(deletesDeAssinatura().length, 1);
  assert.equal((await assinatura(ids.contas)).asaas_encerramento, 'removida');
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_falha, null);
});

test('CIT-290 CA4: com dívida, o endDate posto manualmente no Asaas conclui como data_fim, sem DELETE da assinatura', TAG, async () => {
  const { ids } = await semear();
  cobranca('pay_ficticio_divida', SUB_CONTAS, D(H - 5), 'OVERDUE');
  stub.definir(PUT, { status: 400 });
  await ciclo(H - 1);
  stub.definirEndDate(SUB_CONTAS, D(H));
  await recuar();
  await ciclo(H - 1);
  assert.equal((await assinatura(ids.contas)).asaas_encerramento, 'data_fim');
  assert.equal(deletesDeAssinatura().length, 0);
  assert.equal(putsDe(SUB_CONTAS).length, 1, 'sem novo PUT');
});

test('CIT-290 CA4: PUT 200 mas o endDate relido difere → data_fim_divergente, alerta no 1º ciclo, 0 DELETE da assinatura e fase A não gravada', TAG, async () => {
  const { solicitacaoId, ids } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definir(PUT, ({ caminho }) => ({ semEfeito: true, corpo: { id: caminho.split('/').pop() } }));
  await ciclo(H - 1);
  assert.equal(deletesDeAssinatura().length, 0);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_falha, 'data_fim_divergente');
  assert.equal((await assinatura(ids.contas)).asaas_encerrada_em, null);
  assert.deepStrictEqual(jobIds(ALERTA_EFETIVACAO), [`alerta-${ALERTA_EFETIVACAO}-data_fim_divergente-${solicitacaoId}-1`]);
});

test('CIT-290 CA4: PUT recusado com dívida numa assinatura não pula o PUT de outra assinatura da mesma solicitação', TAG, async () => {
  await semear({
    assinaturas: [
      { tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H) },
      { tipo: 'dominios', asaasId: SUB_DOMINIOS, encerraEm: D(H + 1) },
    ],
  });
  cobranca('pay_ficticio_divida_contas', SUB_CONTAS, D(H - 5), 'OVERDUE');
  cobranca('pay_ficticio_divida_dominios', SUB_DOMINIOS, D(H - 5), 'OVERDUE');
  stub.definir(PUT, { status: 400 });
  await ciclo(H - 1);
  assert.equal(putsDe(SUB_CONTAS).length, 1);
  assert.equal(putsDe(SUB_DOMINIOS).length, 0, 'domínios ainda fora da janela');
  await recuar();
  await ciclo(H);
  assert.equal(putsDe(SUB_CONTAS).length, 1, 'contas: PUT recusado há pouco não se repete');
  assert.equal(putsDe(SUB_DOMINIOS).length, 1, 'domínios: o PUT próprio é tentado');
});

test('CIT-290 CA3: cobrança com vencimento igual a encerra_em é futura e removida; paga nesse dia vira paga_apos_encerramento; vencimento anterior é dívida', TAG, async () => {
  const { ids } = await semear();
  cobranca('pay_ficticio_no_dia', SUB_CONTAS, D(H));
  cobranca('pay_ficticio_paga_no_dia', SUB_CONTAS, D(H), 'CONFIRMED');
  cobranca('pay_ficticio_vespera', SUB_CONTAS, D(H - 1), 'OVERDUE');
  await ciclo(H - 1);
  assert.deepStrictEqual(stub.cobrancasRemovidas(), ['pay_ficticio_no_dia']);
  await recuar();
  await ciclo(H + 1);
  assert.deepStrictEqual([...(await assinatura(ids.contas)).pendencia_codigos].sort(), ['divida_em_aberto', 'paga_apos_encerramento']);
});

test('CIT-290 CA5: erro de banco numa assinatura → falha banco no contador, a outra assinatura segue e o alerta sai no 3º ciclo', TAG, async () => {
  const { solicitacaoId, ids } = await semear({
    assinaturas: [
      { tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H) },
      { tipo: 'dominios', asaasId: SUB_DOMINIOS, encerraEm: D(H) },
    ],
  });
  const pool = {
    query: (sql, parametros) => (/UPDATE assinatura SET asaas_encerrada_em/.test(sql) && parametros?.[0] === ids.contas
      ? Promise.reject(Object.assign(new Error('banco fora'), { code: '57014' }))
      : poolApp.query(sql, parametros)),
    connect: () => poolApp.connect(),
  };
  await ciclo(H - 1, { pool });
  let linha = await solicitacao(solicitacaoId);
  assert.equal(linha.efetivacao_falha, 'banco');
  assert.equal(linha.efetivacao_falhas, 1);
  assert.ok((await assinatura(ids.dominios)).asaas_encerrada_em, 'a outra assinatura segue');
  assert.equal(alertas().length, 0);
  for (let i = 0; i < 2; i += 1) {
    await recuar();
    await ciclo(H - 1, { pool });
  }
  linha = await solicitacao(solicitacaoId);
  assert.equal(linha.efetivacao_falhas, 3);
  assert.deepStrictEqual(jobIds(ALERTA_EFETIVACAO), [`alerta-${ALERTA_EFETIVACAO}-banco-${solicitacaoId}-1`]);
  semDadoPrivado(captura.texto());
});

// ---------------------------------------------------------------------------
// CA5: falha e alerta
// ---------------------------------------------------------------------------

test('CIT-290 CA5: 500 no DELETE da futura → http_5xx, contador 1, sem alerta; 3º ciclo com falha → 1 job; 4º em menos de 24 h → nenhum novo; log e texto sem dado privado', TAG, async () => {
  const { solicitacaoId } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definir(DELETE_COBRANCA, { status: 500 });

  await ciclo(H - 1);
  let linha = await solicitacao(solicitacaoId);
  assert.equal(linha.efetivacao_falha, 'http_5xx');
  assert.equal(linha.efetivacao_falhas, 1);
  assert.equal(alertas().length, 0);
  await recuar();
  await ciclo(H - 1);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_falhas, 2);
  assert.equal(alertas().length, 0);
  await recuar();
  await ciclo(H - 1);
  linha = await solicitacao(solicitacaoId);
  assert.equal(linha.efetivacao_falhas, 3);
  assert.deepStrictEqual(jobIds(ALERTA_EFETIVACAO), [`alerta-${ALERTA_EFETIVACAO}-http_5xx-${solicitacaoId}-1`]);
  assert.equal(linha.efetivacao_geracao, 1);
  assert.ok(linha.efetivacao_alertada_em);
  const [{ data }] = alertas(ALERTA_EFETIVACAO);
  assert.equal(data.tipo, ALERTA_EFETIVACAO);
  assert.equal(data.codigo, 'http_5xx');
  assert.equal(data.solicitacaoId, solicitacaoId);
  assert.equal(data.protocolo, PROTOCOLO);
  assert.ok(montarTextoAlerta(data).startsWith(`Cancelamento não efetivado: protocolo=${PROTOCOLO} solicitacao=${solicitacaoId}`));

  await recuar();
  await ciclo(H - 1);
  assert.equal(alertas(ALERTA_EFETIVACAO).length, 1, 'no máximo 1 a cada 24 h');
  assert.equal(filas.estado.tentativas.length, 1);
  semDadoPrivado([captura.texto(), ...alertas().map((a) => `${JSON.stringify(a)}${montarTextoAlerta(a.data)}`)].join('\n'));
});

test('CIT-290 CA5: fila falhando no envio do alerta → efetivacao_geracao inalterada; reenvio no ciclo seguinte', TAG, async () => {
  const { solicitacaoId } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definir(DELETE_COBRANCA, { status: 500 });
  filas.estado.falhar = true;
  for (let i = 0; i < 3; i += 1) {
    await ciclo(H - 1);
    await recuar();
  }
  const sem = await solicitacao(solicitacaoId);
  assert.equal(sem.efetivacao_geracao, 0);
  assert.equal(sem.efetivacao_alertada_em, null);
  assert.equal(alertas().length, 0);
  filas.estado.falhar = false;
  await ciclo(H - 1);
  assert.equal(alertas(ALERTA_EFETIVACAO).length, 1);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_geracao, 1);
});

test('CIT-290 CA5: 2 falhas seguidas e depois sucesso (contas efetivadas, domínio com data futura) → contador e falha zerados e nenhum alerta nos ciclos até a data do domínio', TAG, async () => {
  const { solicitacaoId } = await semear({
    assinaturas: [
      { tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H) },
      { tipo: 'dominios', asaasId: SUB_DOMINIOS, encerraEm: D(H + 300) },
    ],
  });
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definir(DELETE_COBRANCA, ({ n }) => (n <= 2 ? { status: 500 } : undefined));
  await ciclo(H - 1);
  await recuar();
  await ciclo(H - 1);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_falhas, 2);
  await recuar();
  await ciclo(H - 1);
  let linha = await solicitacao(solicitacaoId);
  assert.equal(linha.efetivacao_falhas, 0);
  assert.equal(linha.efetivacao_falha, null);
  for (const dias of [H + 1, H + 2, H + 100, H + 250]) {
    await recuar();
    await ciclo(dias);
  }
  linha = await solicitacao(solicitacaoId);
  assert.equal(linha.efetivacao_falhas, 0);
  assert.equal(linha.efetivacao_alertada_em, null);
  assert.equal(alertas(ALERTA_EFETIVACAO).length, 0);
});

// ---------------------------------------------------------------------------
// CA6: retentativa sem duplicar
// ---------------------------------------------------------------------------

test('CIT-290 CA6: 1ª assinatura fechada e a 2ª com 500 → 1ª com asaas_encerrada_em e 0 eventos; a retentativa não escreve na 1ª; no fim 1 evento e 1 auditoria por assinatura', TAG, async () => {
  const { solicitacaoId, ids } = await semear({
    assinaturas: [
      { tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H) },
      { tipo: 'dominios', asaasId: SUB_DOMINIOS, encerraEm: D(H) },
    ],
  });
  cobranca('pay_ficticio_contas_futura', SUB_CONTAS, D(H + 1));
  cobranca('pay_ficticio_dominios_futura', SUB_DOMINIOS, D(H + 1));
  stub.definir(PUT, ({ caminho }) => (caminho.includes(SUB_DOMINIOS) ? { status: 500 } : undefined));
  await ciclo(H - 1);
  assert.ok((await assinatura(ids.contas)).asaas_encerrada_em);
  assert.equal((await assinatura(ids.dominios)).asaas_encerrada_em, null);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_falha, 'http_5xx');
  assert.equal((await eventos()).length, 0);
  const escritasContas = escritasDa(SUB_CONTAS).length;
  const removidasAntes = stub.cobrancasRemovidas().filter((id) => id.includes('contas')).length;

  stub.definir(PUT, undefined);
  await recuar();
  await ciclo(H - 1);
  assert.equal(escritasDa(SUB_CONTAS).length, escritasContas, 'nenhuma escrita nova para a 1ª');
  assert.equal(stub.cobrancasRemovidas().filter((id) => id.includes('contas')).length, removidasAntes);
  assert.ok((await assinatura(ids.dominios)).asaas_encerrada_em);

  await recuar();
  await ciclo(H + 1);
  await recuar();
  await ciclo(H + 2);
  assert.equal((await eventos()).length, 2);
  assert.equal((await auditorias()).length, 2);
  assert.deepStrictEqual((await eventos()).map((e) => e.agregado_id).sort(), [ids.contas, ids.dominios].sort());
  assert.equal((await solicitacao(solicitacaoId)).estado, 'efetivada');
});

test('CIT-290 CA6: queda depois do DELETE da assinatura no plano B → a retentativa vê deleted: true e não repete o DELETE', TAG, async () => {
  const { solicitacaoId, ids } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definir(PUT, { status: 400 });
  stub.definir(DELETE_ASSINATURA, { criaESemResposta: true });
  await ciclo(H - 1);
  assert.equal(deletesDeAssinatura().length, 1);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_falha, 'timeout');
  assert.equal((await assinatura(ids.contas)).asaas_encerrada_em, null);

  stub.definir(DELETE_ASSINATURA, undefined);
  await recuar();
  await ciclo(H - 1);
  assert.equal(deletesDeAssinatura().length, 1, 'DELETE não repetido');
  assert.ok(stub.chamadasDe(GET_ASSINATURA).length >= 2, 'a retentativa leu a assinatura');
  assert.equal((await assinatura(ids.contas)).asaas_encerramento, 'removida');
});

test('CIT-290 CA6: endDate já gravado no Asaas → sem novo PUT, data_fim', TAG, async () => {
  const { ids } = await semear();
  stub.definirEndDate(SUB_CONTAS, D(H));
  await ciclo(H - 1);
  assert.equal(putsDe(SUB_CONTAS).length, 0);
  assert.equal((await assinatura(ids.contas)).asaas_encerramento, 'data_fim');
});

test('CIT-290 CA6: DELETE da cobrança com 404 (já removida) → conta como removida e conclui', TAG, async () => {
  const { ids } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  stub.definir(DELETE_COBRANCA, () => {
    stub.apagarCobranca('pay_ficticio_futura');
    return { status: 404 };
  });
  await ciclo(H - 1);
  assert.equal((await assinatura(ids.contas)).asaas_encerramento, 'data_fim');
  assert.equal(stub.chamadasDe(DELETE_COBRANCA).length, 1);
});

test('CIT-290 CA6: assinatura removida fora do sistema (deleted antes do 1º ciclo) → removida com a_conferir, sem PUT nem DELETE, e alerta financeiro na fase B', TAG, async () => {
  const { ids } = await semear({ assinaturas: [{ tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H), semStub: true }] });
  stub.semearAssinatura({ id: SUB_CONTAS, externalReference: 'pedido:x:contas', deleted: true });
  await ciclo(H - 1);
  const linha = await assinatura(ids.contas);
  assert.equal(linha.asaas_encerramento, 'removida');
  assert.deepStrictEqual(linha.pendencia_codigos, ['a_conferir']);
  assert.equal(putsDe(SUB_CONTAS).length, 0);
  assert.equal(deletesDeAssinatura().length, 0);
  await recuar();
  await ciclo(H + 1);
  assert.equal((await assinatura(ids.contas)).estado, 'cancelada');
  assert.deepStrictEqual(jobIds(ALERTA_PENDENCIA), [`alerta-${ALERTA_PENDENCIA}-a_conferir-${ids.contas}-1`]);
});

test('CIT-290 CA6: assinatura que o Asaas responde 404 → também removida com a_conferir', TAG, async () => {
  const { ids } = await semear({ assinaturas: [{ tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H), semStub: true }] });
  await ciclo(H - 1);
  const linha = await assinatura(ids.contas);
  assert.equal(linha.asaas_encerramento, 'removida');
  assert.deepStrictEqual(linha.pendencia_codigos, ['a_conferir']);
});

// ---------------------------------------------------------------------------
// CA7: concorrência e trava real
// ---------------------------------------------------------------------------

test('CIT-290 CA7: dois ciclos ao mesmo tempo (trava real) → 1 PUT por assinatura e, na fase B, 1 evento e 1 auditoria', TAG, async () => {
  const { solicitacaoId, ids } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  await Promise.all([ciclo(H - 1), ciclo(H - 1)]);
  assert.equal(putsDe(SUB_CONTAS).length, 1);
  assert.equal(await ctx.redis.exists(chaveTrava()), 0, 'trava liberada');
  await recuar();
  await Promise.all([ciclo(H + 1), ciclo(H + 1)]);
  assert.equal((await eventos()).length, 1);
  assert.equal((await auditorias()).length, 1);
  assert.equal((await assinatura(ids.contas)).estado, 'cancelada');
  assert.equal((await solicitacao(solicitacaoId)).estado, 'efetivada');
  assert.equal(await ctx.redis.exists(chaveTrava()), 0, 'trava liberada');
});

test('CIT-290 CA7: trava do cliente ocupada por outro dono → puladas 1, 0 chamadas, efetivacao_tentada_em intocada e a trava alheia preservada', TAG, async () => {
  const { solicitacaoId } = await semear();
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(H + 1));
  await ctx.redis.set(chaveTrava(), 'do-post', 'PX', 60000);
  const resultado = await ciclo(H - 1);
  assert.equal(resultado.puladas, 1);
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await solicitacao(solicitacaoId)).efetivacao_tentada_em, null);
  assert.equal(await ctx.redis.get(chaveTrava()), 'do-post');
});

test('CIT-290 CA7: alteração de quantidade pendente da assinatura → falhou com falha_motivo assinatura_cancelada na fase B', TAG, async () => {
  const { ids } = await semear();
  const { rows: [{ id: alteracaoId }] } = await admin.query(
    `INSERT INTO assinatura_alteracao (assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos,
                                       versao_tabela, autor_tipo, autor_id)
     VALUES ($1, '5gb', 4, 5, 4000, 4750, '2026-01-01.1', 'cliente', $2) RETURNING id`,
    [ids.contas, conta.contaId],
  );
  await ciclo(H - 1);
  assert.equal((await admin.query('SELECT estado FROM assinatura_alteracao WHERE id = $1', [alteracaoId])).rows[0].estado, 'pendente');
  await recuar();
  await ciclo(H + 1);
  const { rows: [alteracao] } = await admin.query('SELECT estado, falha_motivo, concluida_em FROM assinatura_alteracao WHERE id = $1', [alteracaoId]);
  assert.equal(alteracao.estado, 'falhou');
  assert.equal(alteracao.falha_motivo, 'assinatura_cancelada');
  assert.ok(alteracao.concluida_em);
});

// ---------------------------------------------------------------------------
// CA8: evento
// ---------------------------------------------------------------------------

test('CIT-290 CA8: payload do evento com exatamente as 8 chaves, encerraEm por assinatura, houveReembolso false, versão, agregado e chave', TAG, async () => {
  const { solicitacaoId, pedidoId, ids } = await semear({
    assinaturas: [
      { tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H) },
      { tipo: 'dominios', asaasId: SUB_DOMINIOS, encerraEm: D(H + 5) },
    ],
  });
  for (const hoje of [H - 1, H + 1, H + 4, H + 6]) {
    await ciclo(hoje);
    await recuar();
  }
  const linhas = await eventos();
  assert.equal(linhas.length, 2);
  for (const [tipo, encerraEm] of [['contas', D(H)], ['dominios', D(H + 5)]]) {
    const evento = linhas.find((e) => e.agregado_id === ids[tipo]);
    assert.ok(evento, `evento de ${tipo}`);
    assert.equal(evento.versao, 1);
    assert.equal(evento.agregado_tipo, 'assinatura');
    assert.equal(evento.chave_idempotencia, `assinatura_cancelada-${ids[tipo]}`);
    const { canceladaEm, ...resto } = evento.payload;
    assert.equal(typeof canceladaEm, 'string');
    assert.ok(!Number.isNaN(Date.parse(canceladaEm)), 'canceladaEm é uma data');
    assert.deepStrictEqual(Object.keys(evento.payload).sort(), [
      'assinaturaId', 'canceladaEm', 'contaId', 'encerraEm', 'houveReembolso', 'pedidoId', 'solicitacaoId', 'tipo',
    ]);
    assert.deepStrictEqual(resto, {
      assinaturaId: ids[tipo], pedidoId, contaId: conta.contaId, solicitacaoId, tipo, encerraEm, houveReembolso: false,
    });
  }
});

// ---------------------------------------------------------------------------
// CA9: pedido e solicitação parciais
// ---------------------------------------------------------------------------

test('CIT-290 CA9: assinatura de domínios ativa do mesmo pedido, fora da solicitação → o pedido não vira cancelado', TAG, async () => {
  const { solicitacaoId, pedidoId, ids } = await semear({
    assinaturas: [
      { tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H) },
      { tipo: 'dominios', asaasId: SUB_DOMINIOS, fora: true },
    ],
  });
  await ciclo(H - 1);
  await recuar();
  await ciclo(H + 1);
  assert.equal((await assinatura(ids.contas)).estado, 'cancelada');
  assert.equal((await assinatura(ids.dominios)).estado, 'ativa');
  assert.equal((await solicitacao(solicitacaoId)).estado, 'efetivada');
  assert.equal(await estadoDoPedido(pedidoId), 'ativo');
});

test('CIT-290 CA9: todas as assinaturas saindo → pedido cancelado e solicitação aberta até a última', TAG, async () => {
  const { solicitacaoId, pedidoId, ids } = await semear({
    assinaturas: [
      { tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(H) },
      { tipo: 'dominios', asaasId: SUB_DOMINIOS, encerraEm: D(H + 2) },
    ],
  });
  await ciclo(H - 1);
  await recuar();
  await ciclo(H + 1);
  assert.equal((await assinatura(ids.contas)).estado, 'cancelada');
  assert.equal((await assinatura(ids.dominios)).estado, 'cancelamento_solicitado');
  assert.equal((await solicitacao(solicitacaoId)).estado, 'aberta');
  assert.equal(await estadoDoPedido(pedidoId), 'ativo');
  await recuar();
  await ciclo(H + 3);
  assert.equal((await assinatura(ids.dominios)).estado, 'cancelada');
  assert.equal((await solicitacao(solicitacaoId)).estado, 'efetivada');
  assert.equal(await estadoDoPedido(pedidoId), 'cancelado');
});

// ---------------------------------------------------------------------------
// CA12: ligação, adaptador ausente e robustez do laço
// ---------------------------------------------------------------------------

test('CIT-290 CA12: sem adaptador → 0 chamadas e 1 alerta sem_adaptador no 1º ciclo com item vencido; nenhum novo em menos de 24 h', TAG, async () => {
  const { solicitacaoId } = await semear();
  await ciclo(H - 1, { asaas: null });
  assert.equal(stub.chamadas.length, 0);
  assert.deepStrictEqual(jobIds(ALERTA_EFETIVACAO), [`alerta-${ALERTA_EFETIVACAO}-sem_adaptador-${solicitacaoId}-1`]);
  assert.equal(filas.estado.tentativas.length, 1);
  await recuar();
  await ciclo(H - 1, { asaas: null });
  assert.equal(filas.estado.tentativas.length, 1, 'nenhum envio novo em menos de 24 h');
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-290 CA12: sem adaptador e sem item vencido → nenhum alerta', TAG, async () => {
  await semear();
  await ciclo(H - 5, { asaas: null });
  assert.equal(filas.estado.tentativas.length, 0);
});

test('CIT-290: o laço do worker roda um ciclo ao iniciar e o close() espera o ciclo em curso', TAG, async () => {
  const { ids } = await semear({ assinaturas: [{ tipo: 'contas', asaasId: SUB_CONTAS, encerraEm: D(1) }] });
  cobranca('pay_ficticio_futura', SUB_CONTAS, D(2));
  let resolver;
  const rodou = new Promise((r) => { resolver = r; });
  const laco = modulo.iniciarEfetivacaoCancelamentos({
    pool: poolApp, asaas: adaptador(), trava: ctx.trava, filas, log, timeoutMs: 1000, intervaloMs: 60000, aoCiclo: resolver,
  });
  await rodou;
  await laco.close();
  assert.equal((await assinatura(ids.contas)).asaas_encerramento, 'data_fim');
  assert.equal(await ctx.redis.exists(chaveTrava()), 0, 'trava liberada');
});

test('CIT-290: erro num item da varredura não derruba os outros e a trava é liberada', TAG, async () => {
  const outra = await semearContaPainel(admin, { email: 'outra@exemplo.com.br' });
  const primeira = await semear({ protocolo: 'CAN-20261201-AAAAAAAA' });
  const segunda = await semear({
    protocolo: 'CAN-20261201-BBBBBBBB', dono: outra,
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_ficticio_outra', encerraEm: D(H) }],
  });
  let falhou = false;
  const pool = {
    query: (sql, parametros) => {
      if (!falhou && /UPDATE solicitacao_cancelamento[\s\S]*efetivacao_tentada_em\s*=/.test(sql)) {
        falhou = true;
        return Promise.reject(Object.assign(new Error('banco fora'), { code: '57014' }));
      }
      return poolApp.query(sql, parametros);
    },
    connect: () => poolApp.connect(),
  };
  await ciclo(H - 1, { pool });
  const encerradas = [
    (await assinatura(primeira.ids.contas)).asaas_encerrada_em,
    (await assinatura(segunda.ids.contas)).asaas_encerrada_em,
  ];
  assert.equal(encerradas.filter(Boolean).length, 1, 'só um dos itens falhou');
  assert.equal(await ctx.redis.exists(chaveTrava()), 0, 'trava liberada');
});

// ---------------------------------------------------------------------------
// CA10 (efeito da efetivação nas leituras do banco)
// ---------------------------------------------------------------------------

test('CIT-290 CA10: depois de efetivar, a conta não tem mais assinatura em cancelamento_solicitado nem solicitação aberta', TAG, async () => {
  const { ids } = await semear();
  await ciclo(H - 1);
  await recuar();
  await ciclo(H + 1);
  const { rows } = await admin.query(
    `SELECT (SELECT count(*)::int FROM solicitacao_cancelamento WHERE conta_titular_id = $1 AND estado = 'aberta') AS abertas,
            (SELECT count(*)::int FROM assinatura WHERE cliente_id = $2 AND estado = 'cancelamento_solicitado') AS pendentes`,
    [conta.contaId, conta.clienteId],
  );
  assert.deepStrictEqual(rows[0], { abertas: 0, pendentes: 0 });
  assert.equal((await assinatura(ids.contas)).estado, 'cancelada');
});
