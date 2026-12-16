// CIT-83 CA10 (varredura): `reconciliarAssinaturas` e o laço `iniciarReconciliacaoAssinaturas`
// do worker contra um banco temporário (papel da aplicação), o stub HTTP do Asaas, a trava no
// Redis de teste e filas falsas que capturam os alertas. Pendentes semeadas direto
// (superusuário) com `criado_em` recuado. Dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { iniciarReconciliacaoAssinaturas, reconciliarAssinaturas } from '../src/assinaturas/reconciliacao.js';
import { criarLogger } from '../src/log.js';
import { calcularOrcamento } from '../src/precos/servico.js';
import { VERSAO } from '../src/precos/tabela.js';
import {
  aplicarMigracoes, criarBancoTemporario, criarCapturaDeLog, criarSessoesTeste, removerBancoTemporario, semearContaPainel,
  semearPedidoPainel,
} from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';

const TAG = { tag: '@CIT-83' };
const SUB = 'sub_stub_contas';
const GET = 'GET /subscriptions/{id}';

let nomeBanco;
let admin;
let poolApp;
let ctx;
let stub;
let conta;
let filas;
let captura;
let log;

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

function ciclo(opcoes = {}) {
  return reconciliarAssinaturas({
    pool: poolApp,
    asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 1000 }),
    trava: ctx.trava,
    filas,
    log,
    timeoutMs: 1000,
    ...opcoes,
  });
}

// Pedido `ativo` com 5 GB × 4 (4000) e uma pendente 4 → 5 (4750) criada há `recuo`.
async function semearPendente(recuo, { alertadoHa = null, sub = SUB } = {}) {
  const orcamento = calcularOrcamento({ ciclo: 'mensal', contas: { '5gb': 4 } });
  const { assinaturaIds } = await semearPedidoPainel(admin, {
    clienteId: conta.clienteId,
    itens: { itens: orcamento.itens, avulsos: [] },
    assinaturas: [{ tipo: 'contas', asaasId: sub, valorCentavos: 4000 }],
  });
  stub.semearAssinatura({ id: sub, externalReference: 'pedido:x', nextDueDate: '2027-01-10', value: 40 });
  const { rows: [linha] } = await admin.query(
    `INSERT INTO assinatura_alteracao (assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos,
                                       versao_tabela, autor_tipo, autor_id, criado_em, alertado_em)
     VALUES ($1, '5gb', 4, 5, 4000, 4750, $2, 'cliente', $3, now() - $4::interval, now() - $5::interval) RETURNING id`,
    [assinaturaIds.contas, VERSAO, conta.contaId, recuo, alertadoHa],
  );
  return { assinaturaId: assinaturaIds.contas, alteracaoId: linha.id };
}

async function alteracao(id) {
  return (await admin.query(
    'SELECT estado, falha_motivo, geracao, alertado_em FROM assinatura_alteracao WHERE id = $1', [id],
  )).rows[0];
}

before(async () => {
  const banco = await criarBancoTemporario();
  nomeBanco = banco.nomeBanco;
  const { url } = banco;
  await aplicarMigracoes(url);
  admin = new Pool({ connectionString: url, max: 2 });
  poolApp = new Pool({ connectionString: url, max: 3, options: `-c role=${nomeBanco}_aplicacao` });
  ctx = criarSessoesTeste();
  await ctx.pronta();
  stub = await criarStubAsaas();
  conta = await semearContaPainel(admin, { email: 'titular@exemplo.com.br' });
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
  await admin.query('TRUNCATE assinatura_alteracao, assinatura_quantidade');
  await admin.query('DELETE FROM assinatura');
  await admin.query('DELETE FROM pedido');
  filas = criarFilasFalsas();
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'info', stream: captura.stream });
});

test('CIT-83 CA10: pendente mais nova que idadeMin não é tocada', TAG, async () => {
  const { alteracaoId } = await semearPendente('10 seconds');
  stub.assinatura(SUB).value = 47.5;
  const resultado = await ciclo();
  assert.deepStrictEqual(resultado, { aplicadas: 0, falhas: 0, pendentes: 0, puladas: 0, alertadas: 0 });
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await alteracao(alteracaoId)).estado, 'pendente');
});

test('CIT-83 CA10: pendente antiga com o Asaas no valor novo → aplicada (valor, quantidades); trava liberada', TAG, async () => {
  const { assinaturaId, alteracaoId } = await semearPendente('5 minutes');
  stub.assinatura(SUB).value = 47.5;
  const resultado = await ciclo();
  assert.equal(resultado.aplicadas, 1);
  assert.deepStrictEqual(stub.rotulos(), [GET]);
  assert.equal((await alteracao(alteracaoId)).estado, 'aplicada');
  assert.equal((await admin.query('SELECT valor_centavos FROM assinatura WHERE id = $1', [assinaturaId])).rows[0].valor_centavos, 4750);
  assert.deepStrictEqual(
    (await admin.query('SELECT tipo, quantidade FROM assinatura_quantidade WHERE assinatura_id = $1', [assinaturaId])).rows,
    [{ tipo: '5gb', quantidade: 5 }],
  );
  assert.equal(await ctx.redis.exists(`${ctx.prefixo}:trava:cancelamento:${conta.clienteId}`), 0);
});

test('CIT-83 CA10: trava do cliente ocupada → pula, sem Asaas', TAG, async () => {
  const { alteracaoId } = await semearPendente('5 minutes');
  await ctx.redis.set(`${ctx.prefixo}:trava:cancelamento:${conta.clienteId}`, 'de-outro', 'PX', 60000);
  const resultado = await ciclo();
  assert.equal(resultado.puladas, 1);
  assert.equal(stub.chamadas.length, 0);
  assert.equal((await alteracao(alteracaoId)).estado, 'pendente');
});

test('CIT-83 CA10: não resolvida e mais velha que alertaMin → 1 alerta pendente_antiga por geração; 24 h depois, a geração 2', TAG, async () => {
  const { assinaturaId, alteracaoId } = await semearPendente('20 minutes');
  stub.definir(GET, { status: 500 });
  const primeiro = await ciclo();
  assert.equal(primeiro.pendentes, 1);
  assert.equal(primeiro.alertadas, 1);
  assert.deepStrictEqual(filas.estado.alertas, [{
    name: 'assinatura',
    data: { tipo: 'assinatura', codigo: 'pendente_antiga', alteracaoId, assinaturaId },
    opts: { jobId: `alerta-assinatura-pendente_antiga-${alteracaoId}-1` },
  }]);
  let linha = await alteracao(alteracaoId);
  assert.equal(linha.geracao, 1);
  assert.ok(linha.alertado_em instanceof Date);

  // 2º ciclo no mesmo dia: nenhum alerta.
  assert.equal((await ciclo()).alertadas, 0);
  assert.equal(filas.estado.alertas.length, 1);

  await admin.query("UPDATE assinatura_alteracao SET alertado_em = now() - interval '25 hours' WHERE id = $1", [alteracaoId]);
  assert.equal((await ciclo()).alertadas, 1);
  assert.equal(filas.estado.alertas.at(-1).opts.jobId, `alerta-assinatura-pendente_antiga-${alteracaoId}-2`);
  linha = await alteracao(alteracaoId);
  assert.equal(linha.geracao, 2);
});

test('CIT-83 CA10: Redis fora no alerta → só log (sem host), marca e geração não gravadas', TAG, async () => {
  const { alteracaoId } = await semearPendente('20 minutes');
  stub.definir(GET, { status: 500 });
  filas.estado.falhar = true;
  const resultado = await ciclo();
  assert.equal(resultado.alertadas, 0);
  const linha = await alteracao(alteracaoId);
  assert.equal(linha.geracao, 0);
  assert.equal(linha.alertado_em, null);
  assert.ok(captura.linhas().some((l) => l.msg === 'alerta da assinatura não enfileirado'));
  assert.ok(!captura.texto().includes('6379'));
  assert.ok(!captura.texto().includes(SUB));
});

test('CIT-83: o laço do worker roda um ciclo ao iniciar e o close() espera o ciclo em curso', TAG, async () => {
  const { alteracaoId } = await semearPendente('5 minutes');
  stub.assinatura(SUB).value = 40;
  let resolver;
  const rodou = new Promise((r) => { resolver = r; });
  const laco = iniciarReconciliacaoAssinaturas({
    pool: poolApp,
    asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 1000 }),
    trava: ctx.trava,
    filas,
    log,
    intervaloMs: 60000,
    aoCiclo: resolver,
  });
  const resultado = await rodou;
  await laco.close();
  assert.equal(resultado.falhas, 1);
  assert.deepStrictEqual(await alteracao(alteracaoId).then((a) => [a.estado, a.falha_motivo]), ['falhou', 'nao_aplicada']);
});

test('CIT-83 CA10: com o Asaas em 33,00, o alerta imediato vale 24 h; o pendente_antiga só dispara depois delas', TAG, async () => {
  const { alteracaoId } = await semearPendente('20 minutes');
  stub.assinatura(SUB).value = 33;
  await ciclo();
  assert.deepStrictEqual(filas.estado.alertas.map((a) => a.opts.jobId), [`alerta-assinatura-valor_desconhecido-${alteracaoId}-1`]);
  const marcada = await alteracao(alteracaoId);
  assert.equal(marcada.geracao, 1);

  // Retentada no mesmo dia (tentado_em vencido): sem alerta novo e sem regravar alertado_em.
  await admin.query("UPDATE assinatura_alteracao SET tentado_em = now() - interval '1 hour' WHERE id = $1", [alteracaoId]);
  await ciclo();
  assert.equal(filas.estado.alertas.length, 1);
  assert.equal((await alteracao(alteracaoId)).alertado_em.getTime(), marcada.alertado_em.getTime());

  await admin.query(
    "UPDATE assinatura_alteracao SET alertado_em = now() - interval '25 hours', tentado_em = now() WHERE id = $1", [alteracaoId],
  );
  const resultado = await ciclo();
  assert.equal(resultado.alertadas, 1);
  assert.equal(filas.estado.alertas.at(-1).opts.jobId, `alerta-assinatura-pendente_antiga-${alteracaoId}-2`);
  assert.equal((await alteracao(alteracaoId)).geracao, 2);
});

test('CIT-83: a pendente tentada há menos de retentativaMs sai do lote; a seguinte é tentada', TAG, async () => {
  const presa = await semearPendente('30 minutes', { sub: 'sub_stub_presa' });
  const outra = await semearPendente('10 minutes', { sub: 'sub_stub_outra' });
  stub.definir(GET, { status: 500 });
  await ciclo({ lote: 1 });
  assert.deepStrictEqual(stub.chamadas.map((c) => c.caminho), ['/subscriptions/sub_stub_presa']);
  await ciclo({ lote: 1 });
  assert.deepStrictEqual(stub.chamadas.map((c) => c.caminho), ['/subscriptions/sub_stub_presa', '/subscriptions/sub_stub_outra']);
  await ciclo({ lote: 1 });
  assert.equal(stub.chamadas.length, 2, 'as duas tentadas há pouco: nenhuma no lote');
  for (const { alteracaoId } of [presa, outra]) assert.equal((await alteracao(alteracaoId)).estado, 'pendente');
});

test('CIT-83: erro num item da varredura não derruba os outros', TAG, async () => {
  const primeira = await semearPendente('5 minutes');
  const segunda = await semearPendente('4 minutes', { sub: 'sub_stub_segunda' });
  stub.assinatura(SUB).value = 47.5;
  stub.assinatura('sub_stub_segunda').value = 47.5;
  // O 1º `tentado_em` lança (banco fora para aquele item); o 2º item segue.
  let falhou = false;
  const pool = {
    query: (sql, parametros) => {
      if (!falhou && sql.includes('SET tentado_em')) {
        falhou = true;
        return Promise.reject(Object.assign(new Error('banco fora'), { code: '57014' }));
      }
      return poolApp.query(sql, parametros);
    },
    connect: () => poolApp.connect(),
  };
  const resultado = await ciclo({ pool });
  assert.equal(resultado.aplicadas, 1);
  assert.equal((await alteracao(primeira.alteracaoId)).estado, 'pendente');
  assert.equal((await alteracao(segunda.alteracaoId)).estado, 'aplicada');
  assert.ok(captura.linhas().some((l) => l.msg === 'reconciliação de uma assinatura falhou'));
  assert.equal(await ctx.redis.exists(`${ctx.prefixo}:trava:cancelamento:${conta.clienteId}`), 0, 'trava liberada');
});
