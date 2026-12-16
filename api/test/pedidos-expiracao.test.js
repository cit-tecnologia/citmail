// CIT-291 CA1 a CA8: varredura do worker que expira o pedido nunca pago (1ª cobrança vencida há 7 dias corridos
// + 3 dias úteis): remove no Asaas, cobrança a cobrança, as cobranças em aberto e depois as assinaturas, e só
// então grava o pedido `expirado` com 1 auditoria. Banco temporário migrado (papel da aplicação), stub HTTP do
// Asaas com estado, trava real no Redis de teste (escopo `expiracao`, chave pelo id do pedido) e filas falsas que
// capturam os alertas. Pedidos semeados direto (superusuário); `hoje` injetado na varredura; o recuo de 10 min
// e o de 24 h são simulados por UPDATE em `expiracao_tentada_em`. Só dados fictícios.
// Contrato assumido (plano CIT-291, no padrão de `src/painel/efetivacao-cancelamento.js`), em
// `src/pedidos/expiracao.js`: `expirarPedidos({ pool, asaas, trava, filas, log, timeoutMs, hoje })` e
// `iniciarExpiracaoPedidos({ ..., intervaloMs, aoCiclo })` com `close()`; `travaExpiracaoMs(timeoutMs)`.
// Alertas pela fila `alertas`: `{ tipo: 'expiracao_pedido' | 'expiracao_fatura_paga' | 'expiracao_pagamento_parcial',
// pedidoId, ... }` com `jobId` `alerta-exp-<pedidoId>-<AAAA-MM-DD>` e `alerta-exp-paga-<pedidoId>-<AAAA-MM-DD>`.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { criarLogger } from '../src/log.js';
import * as modulo from '../src/pedidos/expiracao.js';
import {
  aplicarMigracoes, criarBancoTemporario, criarCapturaDeLog, criarSessoesTeste, removerBancoTemporario,
} from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';
import { semearBruto, semearCliente, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-291' };
const SUB = { contas: 'sub_ficticio_contas', dominios: 'sub_ficticio_dominios' };
const DELETE_ASSINATURA = 'DELETE /subscriptions/{id}';
const DELETE_COBRANCA = 'DELETE /payments/{id}';
const GET_PAGAMENTO = 'GET /payments/{id}';
// Vencimento V da 1ª cobrança (sexta) e o 1º dia em que o pedido expira (limite 2026-11-18, quarta).
const V = '2026-11-06';
const HOJE = '2026-11-19';

let nomeBanco;
let admin;
let poolApp;
let ctx;
let stub;
let clienteId;
let filas;
let captura;
let log;
let auditoriaAntes;

/** Fila de alertas falsa: aceita sem duplicar `jobId` (como o BullMQ), conta as tentativas e pode falhar. */
function criarFilasFalsas() {
  const estado = { alertas: [], tentativas: [] };
  return {
    estado,
    alertas: {
      async add(name, data, opts) {
        estado.tentativas.push({ name, data, opts });
        if (!estado.alertas.some((a) => a.opts?.jobId === opts?.jobId)) estado.alertas.push({ name, data, opts });
      },
    },
  };
}

// Meio-dia de São Paulo da data: o relógio injetado (`agora`) da varredura.
const instanteDe = (data) => new Date(`${data}T15:00:00Z`);

const adaptador = () => criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 1000 });

/** Um ciclo da varredura com `hoje` (padrão: o 1º dia em que o pedido de V expira). */
function ciclo(hoje = HOJE, opcoes = {}) {
  return modulo.expirarPedidos({
    pool: poolApp, asaas: adaptador(), trava: ctx.trava, filas, log, timeoutMs: 1000, agora: instanteDe(hoje), ...opcoes,
  });
}

/** Recuo da retentativa de 10 min (o intervalo não é injetável). */
const recuar = () => admin.query("UPDATE pedido SET expiracao_tentada_em = expiracao_tentada_em - interval '11 minutes'");
/** Recuo de 24 h (`nao_vencido`, `fatura_paga` e `em_analise_de_risco`). */
const recuarDia = () => admin.query("UPDATE pedido SET expiracao_tentada_em = expiracao_tentada_em - interval '25 hours'");

/**
 * Pedido com as assinaturas de `tipos`, criado há `idadeDias` dias, cada uma semeada no stub. `sufixo` separa os
 * ids do Asaas entre pedidos do mesmo cenário. Devolve `{ pedidoId, subs: { <tipo>: idAsaas } }`.
 */
async function semear({ tipos = ['contas'], estado = 'aguardando_pagamento', idadeDias = 30, sufixo = '', ...resto } = {}) {
  const subs = Object.fromEntries(tipos.map((tipo) => [tipo, `${SUB[tipo]}${sufixo}`]));
  const pedido = await semearPedido(admin, { estado, assinaturas: subs, clienteId, ...resto });
  await admin.query("UPDATE pedido SET criado_em = $3::timestamptz - $2 * interval '1 day' WHERE id = $1", [pedido.pedidoId, idadeDias, instanteDe(HOJE)]);
  for (const tipo of tipos) stub.semearAssinatura({ id: subs[tipo], externalReference: `pedido:${pedido.pedidoId}:${tipo}` });
  return { pedidoId: pedido.pedidoId, subs };
}

const cobranca = (id, assinaturaId, vencimento, status = 'PENDING') => stub.semearCobranca({
  id, assinaturaId, status, value: 49.9, dateCreated: vencimento, dueDate: vencimento,
});

/** Pedido elegível em `HOJE`: contas com a 1ª cobrança vencida (V) e a 2ª já gerada; domínios com 1 cobrança. */
async function semearElegivel(tipos) {
  const pedido = await semear({ tipos });
  cobranca('pay_ficticio_contas_1', pedido.subs.contas, V, 'OVERDUE');
  cobranca('pay_ficticio_contas_2', pedido.subs.contas, '2026-12-06');
  if (tipos.includes('dominios')) cobranca('pay_ficticio_dominios_1', pedido.subs.dominios, V);
  return pedido;
}

async function pedido(id) {
  return (await admin.query(
    `SELECT estado, to_char(expiracao_vencimento, 'YYYY-MM-DD') AS expiracao_vencimento, expiracao_tentada_em, expiracao_falha,
            expiracao_falhas, expiracao_cobrancas_removidas, expiracao_alertada_em, expiracao_parcial_alertada_em, dominio_pago_em
       FROM pedido WHERE id = $1`,
    [id],
  )).rows[0];
}

async function assinaturas(pedidoId) {
  const { rows } = await admin.query(
    'SELECT tipo, estado, asaas_encerrada_em, asaas_encerramento, expiracao_cobrancas, expiracao_cobrancas_confirmadas FROM assinatura WHERE pedido_id = $1',
    [pedidoId],
  );
  return Object.fromEntries(rows.map((linha) => [linha.tipo, linha]));
}

async function auditorias() {
  return (await admin.query(
    `SELECT autor_tipo, acao, alvo_tipo, alvo_id, resultado, detalhes, detalhes::text AS texto
       FROM auditoria WHERE acao = 'pedido_expirado' AND id > $1 ORDER BY id`,
    [auditoriaAntes],
  )).rows;
}

const todosDeletes = () => stub.chamadas.filter((c) => c.metodo === 'DELETE');
const deletesDeAssinatura = (idAsaas) => stub.chamadasDe(DELETE_ASSINATURA)
  .filter((c) => idAsaas === undefined || c.caminho.endsWith(`/${idAsaas}`));
const alertasDo = (tipo) => filas.estado.alertas.filter((a) => a.data?.tipo === tipo);
const jobsExpiracao = () => alertasDo('expiracao_pedido').map((a) => a.opts.jobId);
const jobsFaturaPaga = () => alertasDo('expiracao_fatura_paga').map((a) => a.opts.jobId);
const regexJob = (prefixo, pedidoId) => new RegExp(`^${prefixo}-${pedidoId}-\\d{4}-\\d{2}-\\d{2}$`);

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
  clienteId = await semearCliente(admin);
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
  await admin.query('DELETE FROM asaas_webhook_evento');
  await admin.query('DELETE FROM assinatura_alteracao');
  await admin.query('DELETE FROM assinatura');
  await admin.query('DELETE FROM pedido_dominio');
  await admin.query('DELETE FROM pedido');
  await admin.query('DELETE FROM evento');
  auditoriaAntes = (await admin.query('SELECT COALESCE(max(id), 0) AS id FROM auditoria')).rows[0].id;
  filas = criarFilasFalsas();
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'info', stream: captura.stream });
});

// ---------------------------------------------------------------------------
// CA1: expiração feliz, cobrança antes da assinatura
// ---------------------------------------------------------------------------

for (const [rotulo, tipos] of [['1 assinatura', ['contas']], ['2 assinaturas', ['contas', 'dominios']]]) {
  test(`CIT-291 CA1: com ${rotulo}, cada cobrança em aberto é removida antes do DELETE da assinatura dela, com 1 DELETE por assinatura`, TAG, async () => {
    const { subs } = await semearElegivel(tipos);

    await ciclo();

    const caminhos = todosDeletes().map((c) => c.caminho);
    for (const [tipo, idAsaas] of Object.entries(subs)) {
      const doTipo = tipo === 'contas' ? ['pay_ficticio_contas_1', 'pay_ficticio_contas_2'] : ['pay_ficticio_dominios_1'];
      for (const cobrancaId of doTipo) {
        assert.ok(caminhos.includes(`/payments/${cobrancaId}`), `DELETE de ${cobrancaId}`);
        assert.ok(caminhos.indexOf(`/payments/${cobrancaId}`) < caminhos.indexOf(`/subscriptions/${idAsaas}`), `${cobrancaId} antes da assinatura`);
      }
      assert.equal(deletesDeAssinatura(idAsaas).length, 1, `1 DELETE de ${idAsaas}`);
    }
    assert.equal(deletesDeAssinatura().length, tipos.length);
  });

  test(`CIT-291 CA1: com ${rotulo}, nenhuma cobrança PENDING ou OVERDUE sobra no Asaas`, TAG, async () => {
    const { subs } = await semearElegivel(tipos);

    await ciclo();

    for (const idAsaas of Object.values(subs)) {
      assert.deepEqual(stub.cobrancasDe(idAsaas).filter((c) => ['PENDING', 'OVERDUE'].includes(c.status)), []);
    }
  });

  test(`CIT-291 CA1: com ${rotulo}, o pedido vira expirado com V gravado e as assinaturas canceladas com encerramento removida`, TAG, async () => {
    const { pedidoId } = await semearElegivel(tipos);

    await ciclo();

    const linha = await pedido(pedidoId);
    assert.equal(linha.estado, 'expirado');
    assert.equal(linha.expiracao_vencimento, V);
    assert.equal(linha.expiracao_falha, null);
    const porTipo = await assinaturas(pedidoId);
    assert.equal(Object.keys(porTipo).length, tipos.length);
    for (const assinatura of Object.values(porTipo)) {
      assert.equal(assinatura.estado, 'cancelada');
      assert.equal(assinatura.asaas_encerramento, 'removida');
      assert.ok(assinatura.asaas_encerrada_em);
    }
  });

  test(`CIT-291 CA1: com ${rotulo}, grava 1 auditoria pedido_expirado do sistema com o vencimento e o número de cobranças removidas`, TAG, async () => {
    const { pedidoId } = await semearElegivel(tipos);

    await ciclo();

    const [auditoria, ...maisAuditorias] = await auditorias();
    assert.equal(maisAuditorias.length, 0);
    assert.equal(auditoria.autor_tipo, 'sistema');
    assert.equal(auditoria.acao, 'pedido_expirado');
    assert.equal(auditoria.alvo_tipo, 'pedido');
    assert.equal(auditoria.alvo_id, pedidoId);
    assert.equal(auditoria.resultado, 'sucesso');
    assert.equal(auditoria.detalhes.vencimento, V);
    assert.equal(auditoria.detalhes.cobrancasRemovidas, stub.cobrancasRemovidas().length);
    assert.equal(stub.cobrancasRemovidas().length, tipos.length === 1 ? 2 : 3);
    for (const proibido of ['sub_', 'pay_', 'exemplo.test']) assert.ok(!auditoria.texto.includes(proibido), `sem ${proibido}`);
  });
}

test('CIT-291 CA1: o ciclo seguinte não chama o Asaas nem grava nova auditoria para o pedido já expirado', TAG, async () => {
  await semearElegivel(['contas']);
  await ciclo();
  const antes = stub.chamadas.length;

  await ciclo();

  assert.equal(stub.chamadas.length, antes);
  assert.equal((await auditorias()).length, 1);
});

test('CIT-291 CA1: a trava do pedido é liberada ao fim do ciclo', TAG, async () => {
  const { pedidoId } = await semearElegivel(['contas']);

  await ciclo();

  assert.equal(await ctx.redis.exists(`${ctx.prefixo}:trava:expiracao:${pedidoId}`), 0);
});

test('CIT-291 CA1: o log do ciclo não leva id do Asaas, e-mail nem o id da cobrança', TAG, async () => {
  await semearElegivel(['contas', 'dominios']);

  await ciclo();

  const texto = captura.texto();
  for (const proibido of ['sub_ficticio', 'pay_ficticio', 'exemplo.test', 'Titular@']) assert.ok(!texto.includes(proibido), proibido);
});

// ---------------------------------------------------------------------------
// CA2: prazo (V + 7 dias corridos + 3 dias úteis) e cobrança paga
// ---------------------------------------------------------------------------

/** Roda um ciclo por data de `antes` (nada acontece) e depois em `expira` (o pedido expira). */
async function verificarBorda(vencimento, antes, expira) {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_borda', SUB.contas, vencimento);
  for (const dia of antes) {
    await ciclo(dia);
    assert.equal(todosDeletes().length, 0, `nenhum DELETE em ${dia}`);
    const linha = await pedido(pedidoId);
    assert.equal(linha.estado, 'aguardando_pagamento', `estado em ${dia}`);
    assert.ok(linha.expiracao_tentada_em, `tentativa gravada em ${dia}`);
    assert.equal(linha.expiracao_vencimento, null, `corte não gravado em ${dia}`);
    await recuarDia();
  }
  await ciclo(expira);
  assert.equal((await pedido(pedidoId)).estado, 'expirado', `expira em ${expira}`);
}

test('CIT-291 CA2: V sexta 2026-11-06: nada em 11-13, 11-16 e 11-18 (limite) e expira em 11-19', TAG, async () => {
  await verificarBorda('2026-11-06', ['2026-11-13', '2026-11-16', '2026-11-18'], '2026-11-19');
});

test('CIT-291 CA2: V quarta 2026-11-11: nada em 11-21, 11-22 e 11-23 (limite) e expira em 11-24', TAG, async () => {
  await verificarBorda('2026-11-11', ['2026-11-21', '2026-11-22', '2026-11-23'], '2026-11-24');
});

test('CIT-291 CA2: o pedido não vencido não grava falha nem conta falha', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_borda', SUB.contas, V);

  await ciclo('2026-11-18');

  const linha = await pedido(pedidoId);
  assert.equal(linha.expiracao_falha, null);
  assert.equal(linha.expiracao_falhas, 0);
  assert.equal(alertasDo('expiracao_pedido').length, 0);
});

test('CIT-291 CA2: antes do limite o pedido recua 24 h: o ciclo seguinte no mesmo dia não chama o Asaas', TAG, async () => {
  await semear();
  cobranca('pay_ficticio_borda', SUB.contas, V);
  await ciclo('2026-11-18');
  const antes = stub.chamadas.length;

  await ciclo('2026-11-18');

  assert.equal(stub.chamadas.length, antes);
});

for (const [status, codigo] of [['RECEIVED', 'fatura_paga'], ['AWAITING_RISK_ANALYSIS', 'em_analise_de_risco']]) {
  test(`CIT-291 CA2: cobrança ${status} na assinatura de domínios com o corte não gravado → nenhum DELETE, ${codigo} e 1 alerta do dia`, TAG, async () => {
    const { pedidoId } = await semear({ tipos: ['contas', 'dominios'] });
    cobranca('pay_ficticio_contas_1', SUB.contas, V);
    cobranca('pay_ficticio_dominios_1', SUB.dominios, V, status);

    await ciclo();

    assert.equal(todosDeletes().length, 0, 'nem de cobrança nem de assinatura');
    const linha = await pedido(pedidoId);
    assert.equal(linha.estado, 'aguardando_pagamento');
    assert.equal(linha.expiracao_falha, codigo);
    assert.equal(linha.expiracao_falhas, 0);
    assert.equal(linha.expiracao_vencimento, null);
    assert.equal(jobsFaturaPaga().length, 1);
    assert.match(jobsFaturaPaga()[0], regexJob('alerta-exp-paga', pedidoId));
    assert.equal(jobsExpiracao().length, 0, 'não é o alerta de conflito');
    assert.equal((await auditorias()).length, 0);
  });
}

test('CIT-291 CA2: depois de fatura_paga, novo ciclo no mesmo dia não chama o Asaas (recuo de 24 h) nem repete o alerta', TAG, async () => {
  await semear({ tipos: ['contas'] });
  cobranca('pay_ficticio_contas_1', SUB.contas, V, 'RECEIVED');
  await ciclo();
  const antes = stub.chamadas.length;

  await ciclo();

  assert.equal(stub.chamadas.length, antes);
  assert.equal(jobsFaturaPaga().length, 1);
});

test('CIT-291 CA2: cobrança que fica paga entre a listagem e o 1º DELETE → nenhum DELETE de assinatura e conflito permanente', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  stub.definir(DELETE_COBRANCA, () => {
    stub.mudarStatusCobranca('pay_ficticio_contas_1', 'RECEIVED');
    return { status: 400 };
  });

  await ciclo();

  assert.equal(deletesDeAssinatura().length, 0);
  const linha = await pedido(pedidoId);
  assert.equal(linha.estado, 'aguardando_pagamento');
  assert.equal(linha.expiracao_falha, 'conflito');
  assert.ok(linha.expiracao_vencimento, 'o corte já tinha sido gravado');
  assert.equal(jobsExpiracao().length, 1);
  assert.equal(jobsFaturaPaga().length, 0);
});

// ---------------------------------------------------------------------------
// CA4: falha do Asaas e retomada
// ---------------------------------------------------------------------------

test('CIT-291 CA4: 2 assinaturas, 503 no DELETE da 2ª → a 1ª fica com a marca, o pedido segue aguardando_pagamento e sem auditoria', TAG, async () => {
  const { pedidoId, subs } = await semearElegivel(['contas', 'dominios']);
  stub.definir(DELETE_ASSINATURA, ({ caminho }) => (caminho.endsWith(`/${subs.dominios}`) ? { status: 503 } : undefined));

  await ciclo();

  const porTipo = await assinaturas(pedidoId);
  assert.ok(porTipo.contas.asaas_encerrada_em);
  assert.equal(porTipo.dominios.asaas_encerrada_em, null);
  const linha = await pedido(pedidoId);
  assert.equal(linha.estado, 'aguardando_pagamento');
  assert.equal(linha.expiracao_falha, 'http_5xx');
  assert.equal((await auditorias()).length, 0);
});

test('CIT-291 CA4: após 10 min a retentativa repete só o que falta (1 DELETE bem-sucedido por assinatura) e grava 1 auditoria', TAG, async () => {
  const { pedidoId, subs } = await semearElegivel(['contas', 'dominios']);
  stub.definir(DELETE_ASSINATURA, ({ caminho }) => (caminho.endsWith(`/${subs.dominios}`) ? { status: 503 } : undefined));
  await ciclo();
  stub.definir(DELETE_ASSINATURA, undefined);
  await recuar();

  await ciclo();

  assert.equal(deletesDeAssinatura(subs.contas).length, 1, 'a 1ª não é repetida');
  assert.equal(deletesDeAssinatura(subs.dominios).length, 2, 'a 2ª: a falha e a retentativa');
  assert.equal((await pedido(pedidoId)).estado, 'expirado');
  assert.equal((await auditorias()).length, 1);
});

test('CIT-291 CA4: 1 assinatura, 503 no DELETE da assinatura depois das cobranças removidas → corte, contador e http_5xx gravados', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V, 'OVERDUE');
  stub.definir(DELETE_ASSINATURA, { status: 503 });

  await ciclo();

  const linha = await pedido(pedidoId);
  assert.equal(linha.estado, 'aguardando_pagamento');
  assert.equal(linha.expiracao_vencimento, V);
  assert.equal(linha.expiracao_cobrancas_removidas, 1);
  assert.equal(linha.expiracao_falha, 'http_5xx');
});

test('CIT-291 CA4: com a listagem vazia na retentativa não vira sem_cobranca: repete o DELETE, conclui e audita vencimento e 1 cobrança', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V, 'OVERDUE');
  stub.definir(DELETE_ASSINATURA, { status: 503 });
  await ciclo();
  stub.definir(DELETE_ASSINATURA, undefined);
  await recuar();

  await ciclo();

  assert.equal(deletesDeAssinatura(SUB.contas).length, 2);
  const linha = await pedido(pedidoId);
  assert.equal(linha.estado, 'expirado');
  assert.equal(linha.expiracao_falha, null);
  const [auditoria, ...maisAuditorias] = await auditorias();
  assert.equal(maisAuditorias.length, 0);
  assert.equal(auditoria.detalhes.vencimento, V);
  assert.equal(auditoria.detalhes.cobrancasRemovidas, 1);
});

test('CIT-291 CA4: queda do worker entre a fase das cobranças e a das assinaturas → o ciclo seguinte conclui com o mesmo corte', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V, 'OVERDUE');
  const queda = { aposFase2: () => { throw new Error('queda simulada do worker'); } };

  await ciclo(HOJE, { ganchos: queda });

  const meio = await pedido(pedidoId);
  assert.equal(meio.estado, 'aguardando_pagamento');
  assert.equal(meio.expiracao_vencimento, V);
  assert.equal(meio.expiracao_cobrancas_removidas, 1);
  assert.equal(deletesDeAssinatura().length, 0);
  await recuar();

  await ciclo();

  assert.equal((await pedido(pedidoId)).estado, 'expirado');
  const [auditoria] = await auditorias();
  assert.equal(auditoria.detalhes.vencimento, V);
  assert.equal(auditoria.detalhes.cobrancasRemovidas, 1);
});

test('CIT-291 CA4: assinatura já removida no Asaas, sem marca local e com cobranças guardadas → DELETE dos ids guardados (404 aceito) e conclusão', TAG, async () => {
  const { pedidoId } = await semear();
  stub.limpar();
  stub.semearAssinatura({ id: SUB.contas, externalReference: `pedido:${pedidoId}:contas`, deleted: true });
  cobranca('pay_ficticio_guardada_viva', SUB.contas, V);
  await admin.query("UPDATE pedido SET expiracao_vencimento = $2, expiracao_tentada_em = $3::timestamptz - interval '11 minutes' WHERE id = $1", [pedidoId, V, instanteDe(HOJE)]);
  await admin.query(
    "UPDATE assinatura SET expiracao_cobrancas = ARRAY['pay_ficticio_guardada_viva', 'pay_ficticio_guardada_sumida'] WHERE pedido_id = $1",
    [pedidoId],
  );

  await ciclo();

  const caminhos = todosDeletes().map((c) => c.caminho);
  assert.ok(caminhos.includes('/payments/pay_ficticio_guardada_viva'));
  assert.ok(caminhos.includes('/payments/pay_ficticio_guardada_sumida'), '404 aceito como removida');
  assert.deepEqual(stub.cobrancasRemovidas(), ['pay_ficticio_guardada_viva']);
  const linha = await pedido(pedidoId);
  assert.equal(linha.estado, 'expirado');
  assert.equal(linha.expiracao_falha, null);
  assert.equal((await assinaturas(pedidoId)).contas.asaas_encerramento, 'removida');
  assert.equal((await auditorias()).length, 1);
});

test('CIT-291 CA4: expiracao_cobrancas nunca diminui: a listagem menor na retentativa não apaga os ids guardados', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  cobranca('pay_ficticio_contas_2', SUB.contas, '2026-12-06');
  stub.definir(DELETE_COBRANCA, { status: 503 });
  await ciclo();
  const guardadas = ['pay_ficticio_contas_1', 'pay_ficticio_contas_2'];
  assert.deepEqual([...(await assinaturas(pedidoId)).contas.expiracao_cobrancas].sort(), guardadas);
  stub.apagarCobranca('pay_ficticio_contas_1');
  stub.definir(DELETE_COBRANCA, undefined);
  await recuar();

  await ciclo();

  assert.deepEqual([...(await assinaturas(pedidoId)).contas.expiracao_cobrancas].sort(), guardadas);
  assert.equal((await pedido(pedidoId)).estado, 'expirado');
});

test('CIT-291 CA4: 3 ciclos seguidos com 503 geram 1 alerta do dia e o 4º não envia outro', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  stub.definir(DELETE_COBRANCA, { status: 503 });

  await ciclo();
  await recuar();
  await ciclo();
  assert.equal(jobsExpiracao().length, 0, 'sem alerta antes da 3ª falha seguida');
  await recuar();
  await ciclo();

  assert.equal(jobsExpiracao().length, 1);
  assert.match(jobsExpiracao()[0], regexJob('alerta-exp', pedidoId));
  assert.equal((await pedido(pedidoId)).expiracao_falhas, 3);
  const tentativas = filas.estado.tentativas.length;
  await recuar();
  await ciclo();
  assert.equal(filas.estado.tentativas.length, tentativas, 'o 4º ciclo do dia não enfileira outro');
});

test('CIT-291 CA4: 400 no DELETE de cobrança não paga → remocao_recusada, alerta no 1º ciclo e pedido fora da seleção seguinte', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  stub.definir(DELETE_COBRANCA, { status: 400 });

  await ciclo();

  const linha = await pedido(pedidoId);
  assert.equal(linha.expiracao_falha, 'remocao_recusada');
  assert.equal(linha.estado, 'aguardando_pagamento');
  assert.equal(jobsExpiracao().length, 1);
  assert.equal(deletesDeAssinatura().length, 0);
  const antes = stub.chamadas.length;
  await recuar();
  await recuarDia();
  await ciclo();
  assert.equal(stub.chamadas.length, antes, 'permanente: o Asaas não é chamado de novo');
});

test('CIT-291 CA4: 400 seguido de GET /payments 404 também é remocao_recusada, nunca cobrança removida', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  stub.definir(DELETE_COBRANCA, { status: 400 });
  stub.definir(GET_PAGAMENTO, { status: 404 });

  await ciclo();

  const linha = await pedido(pedidoId);
  assert.equal(linha.expiracao_falha, 'remocao_recusada');
  assert.equal(linha.expiracao_cobrancas_removidas, 0);
  assert.equal(deletesDeAssinatura().length, 0);
  assert.equal(jobsExpiracao().length, 1);
});

// ---------------------------------------------------------------------------
// CA5: o que nunca chama o Asaas
// ---------------------------------------------------------------------------

for (const estado of [
  'criando', 'falhou_na_criacao', 'aguardando_pagamento_do_dominio', 'aguardando_registro_de_dominio', 'pago', 'ativo',
  'falha_no_provisionamento', 'cancelado', 'expirado',
]) {
  test(`CIT-291 CA5: pedido ${estado} de criação antiga não chama o Asaas`, TAG, async () => {
    const { pedidoId } = await semear({ estado });
    cobranca('pay_ficticio_contas_1', SUB.contas, V);

    await ciclo();

    assert.equal(stub.chamadas.length, 0);
    assert.equal((await pedido(pedidoId)).estado, estado);
  });
}

test('CIT-291 CA5: aguardando_pagamento criado há 12 dias (antes do pré-filtro de 13) não chama o Asaas', TAG, async () => {
  await semear({ idadeDias: 12 });
  cobranca('pay_ficticio_contas_1', SUB.contas, V);

  await ciclo();

  assert.equal(stub.chamadas.length, 0);
});

test('CIT-291 CA5: pedido com fatura retida não chama o Asaas', TAG, async () => {
  await semear({ faturaRetida: true });
  cobranca('pay_ficticio_contas_1', SUB.contas, V);

  await ciclo();

  assert.equal(stub.chamadas.length, 0);
});

test('CIT-291 CA5: bruto de webhook pendente de uma assinatura do pedido (join pelo id do Asaas) não deixa chamar o Asaas', TAG, async () => {
  await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  await semearBruto(admin, { assinaturaId: SUB.contas });

  await ciclo();

  assert.equal(stub.chamadas.length, 0);
});

for (const codigo of ['sem_cobranca', 'faturas_demais', 'remocao_recusada', 'assinatura_removida_fora', 'conflito']) {
  test(`CIT-291 CA5: falha permanente ${codigo} deixa o pedido fora da seleção, sem chamar o Asaas`, TAG, async () => {
    const { pedidoId } = await semear();
    cobranca('pay_ficticio_contas_1', SUB.contas, V);
    await admin.query("UPDATE pedido SET expiracao_falha = $2, expiracao_tentada_em = $3::timestamptz - interval '30 days' WHERE id = $1", [pedidoId, codigo, instanteDe(HOJE)]);

    await ciclo();

    assert.equal(stub.chamadas.length, 0);
  });
}

test('CIT-291 CA5: pedido pago em parte (dominio_pago_em) não chama o Asaas e gera 1 alerta expiracao_pagamento_parcial', TAG, async () => {
  const { pedidoId } = await semear({ tipos: ['contas', 'dominios'], dominioPagoEm: new Date() });
  cobranca('pay_ficticio_contas_1', SUB.contas, V);

  await ciclo();

  assert.equal(stub.chamadas.length, 0);
  assert.equal(alertasDo('expiracao_pagamento_parcial').length, 1);
  assert.equal(alertasDo('expiracao_pagamento_parcial')[0].data.pedidoId, pedidoId);
  assert.equal((await pedido(pedidoId)).estado, 'aguardando_pagamento');
});

test('CIT-291 CA5: o alerta do pagamento parcial sai uma só vez por pedido', TAG, async () => {
  const { pedidoId } = await semear({ tipos: ['contas', 'dominios'], dominioPagoEm: new Date() });
  await ciclo();
  assert.ok((await pedido(pedidoId)).expiracao_parcial_alertada_em);
  const tentativas = filas.estado.tentativas.length;

  await ciclo();

  assert.equal(filas.estado.tentativas.length, tentativas);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-291 CA5: 12 pedidos em recuo de 24 h (fatura_paga) não impedem o elegível de expirar no 2º ciclo (lote de 10, sem starvation)', TAG, async () => {
  for (let i = 1; i <= 12; i += 1) {
    const { pedidoId } = await semear({ sufixo: `_paga_${i}` });
    cobranca(`pay_ficticio_paga_${i}`, `${SUB.contas}_paga_${i}`, V, 'RECEIVED');
    await admin.query("UPDATE pedido SET criado_em = $3::timestamptz - interval '40 days' + $2 * interval '1 hour' WHERE id = $1", [pedidoId, i, instanteDe(HOJE)]);
  }
  const elegivel = await semear({ sufixo: '_elegivel' });
  cobranca('pay_ficticio_elegivel', `${SUB.contas}_elegivel`, V);
  await admin.query("UPDATE pedido SET criado_em = $2::timestamptz - interval '35 days' WHERE id = $1", [elegivel.pedidoId, instanteDe(HOJE)]);

  await ciclo();
  assert.equal((await pedido(elegivel.pedidoId)).estado, 'aguardando_pagamento', 'ficou fora do 1º lote de 10');
  await ciclo();

  assert.equal((await pedido(elegivel.pedidoId)).estado, 'expirado');
});

// ---------------------------------------------------------------------------
// CA6: corrida e conflito
// ---------------------------------------------------------------------------

for (const [rotulo, sql] of [
  ['vira pago', "UPDATE pedido SET estado = 'pago' WHERE id = $1"],
  ['ganha dominio_pago_em', 'UPDATE pedido SET dominio_pago_em = now() WHERE id = $1'],
]) {
  test(`CIT-291 CA6: pedido que ${rotulo} depois da remoção das cobranças → nenhum DELETE de assinatura e conflito com 1 alerta`, TAG, async () => {
    const { pedidoId } = await semear();
    cobranca('pay_ficticio_contas_1', SUB.contas, V);

    await ciclo(HOJE, { ganchos: { aposFase2: () => admin.query(sql, [pedidoId]) } });

    assert.equal(deletesDeAssinatura().length, 0);
    const linha = await pedido(pedidoId);
    assert.equal(linha.expiracao_falha, 'conflito');
    assert.notEqual(linha.estado, 'expirado');
    assert.equal(jobsExpiracao().length, 1);
    assert.equal(alertasDo('expiracao_pedido')[0].data.codigo, 'conflito');
  });
}

test('CIT-291 CA6: pedido que vira pago depois do último DELETE e antes da transação final → só a auditoria de falha do conflito, estado pago mantido', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);

  await ciclo(HOJE, {
    ganchos: { antesDaFinal: () => admin.query("UPDATE pedido SET estado = 'pago' WHERE id = $1", [pedidoId]) },
  });

  const [auditoria, ...mais] = await auditorias();
  assert.equal(mais.length, 0);
  assert.equal(auditoria.resultado, 'falha');
  assert.equal(auditoria.detalhes.codigo, 'conflito');
  const linha = await pedido(pedidoId);
  assert.equal(linha.estado, 'pago');
  assert.equal(linha.expiracao_falha, 'conflito');
  assert.equal(jobsExpiracao().length, 1);
});

test('CIT-291 CA6: 2 assinaturas, a cobrança de contas removida e a de domínios paga antes do seu DELETE → conflito (não fatura_paga) com cobrancasRemovidas >= 1', TAG, async () => {
  const { pedidoId } = await semear({ tipos: ['contas', 'dominios'] });
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  cobranca('pay_ficticio_dominios_1', SUB.dominios, V);
  stub.definir(DELETE_COBRANCA, ({ caminho }) => {
    if (!caminho.endsWith('pay_ficticio_dominios_1')) return undefined;
    stub.mudarStatusCobranca('pay_ficticio_dominios_1', 'RECEIVED');
    return { status: 400 };
  });

  await ciclo();

  const linha = await pedido(pedidoId);
  assert.equal(linha.expiracao_falha, 'conflito');
  assert.equal(deletesDeAssinatura().length, 0);
  assert.equal(jobsExpiracao().length, 1);
  assert.match(jobsExpiracao()[0], regexJob('alerta-exp', pedidoId));
  assert.ok(alertasDo('expiracao_pedido')[0].data.cobrancasRemovidas >= 1);
  assert.equal(jobsFaturaPaga().length, 0);
  assert.match(montarTextoAlerta(alertasDo('expiracao_pedido')[0].data), /removid/);
});

// ---------------------------------------------------------------------------
// CA7: trava do pedido
// ---------------------------------------------------------------------------

test('CIT-291 CA7: trava do pedido ocupada por outro dono → o pedido é pulado, sem chamada ao Asaas, sem marca de tentativa e com a trava alheia preservada', TAG, async () => {
  const { pedidoId } = await semearElegivel(['contas']);
  const alheio = await ctx.trava.adquirir(pedidoId, 600000, 'expiracao');
  assert.ok(alheio);

  await ciclo();

  assert.equal(stub.chamadas.length, 0);
  assert.equal((await pedido(pedidoId)).expiracao_tentada_em, null);
  assert.equal(await ctx.redis.get(`${ctx.prefixo}:trava:expiracao:${pedidoId}`), alheio);
});

test('CIT-291 CA7: duas varreduras simultâneas (trava real) → 1 DELETE por assinatura e 1 auditoria', TAG, async () => {
  const { pedidoId, subs } = await semearElegivel(['contas', 'dominios']);
  stub.definir(DELETE_COBRANCA, { atrasoMs: 150 });

  await Promise.all([ciclo(), ciclo()]);

  assert.equal(deletesDeAssinatura(subs.contas).length, 1);
  assert.equal(deletesDeAssinatura(subs.dominios).length, 1);
  assert.equal((await auditorias()).length, 1);
  assert.equal((await pedido(pedidoId)).estado, 'expirado');
});

// ---------------------------------------------------------------------------
// CA8: início do laço e prazo da trava
// ---------------------------------------------------------------------------

test('CIT-291 CA8: iniciarExpiracaoPedidos roda um ciclo ao iniciar, entrega o resultado a aoCiclo e close() para o laço', TAG, async () => {
  const { pedidoId } = await semearElegivel(['contas']);
  let entregar;
  const primeiroCiclo = new Promise((resolve) => { entregar = resolve; });

  const laco = modulo.iniciarExpiracaoPedidos({
    pool: poolApp, asaas: adaptador(), trava: ctx.trava, filas, log, timeoutMs: 1000, intervaloMs: 3600000, aoCiclo: entregar,
    habilitada: true, agora: instanteDe(HOJE),
  });
  await primeiroCiclo;
  await laco.close();

  assert.equal(typeof laco.close, 'function');
  assert.equal((await pedido(pedidoId)).estado, 'expirado');
});

test('CIT-291 CA8: travaExpiracaoMs cresce 24 chamadas por pedido (2 assinaturas x 12) por milissegundo do timeout e cobre ao menos 240 s com o padrão de 10 s', TAG, () => {
  assert.ok(modulo.travaExpiracaoMs(10000) >= 240000);
  assert.equal(modulo.travaExpiracaoMs(20000) - modulo.travaExpiracaoMs(10000), 240000);
});

test('CIT-291 CA8: iniciarExpiracaoPedidos devolve null sem a flag, sem tocar o Asaas', TAG, async () => {
  await semearElegivel(['contas']);

  const laco = modulo.iniciarExpiracaoPedidos({
    pool: poolApp, asaas: adaptador(), trava: ctx.trava, filas, log, habilitada: false, agora: instanteDe(HOJE),
  });

  assert.equal(laco, null);
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-291 CA8: iniciarExpiracaoPedidos devolve null sem adaptador do Asaas e avisa no log', TAG, () => {
  const laco = modulo.iniciarExpiracaoPedidos({ pool: poolApp, asaas: null, trava: ctx.trava, filas, log, habilitada: true });

  assert.equal(laco, null);
  assert.match(captura.texto(), /expiração do pedido sem adaptador do asaas/);
});

test('CIT-291 CA8: iniciarExpiracaoPedidos com a flag e sem PAINEL_HABILITADO liga o laço (a função não lê o painel)', TAG, async () => {
  const laco = modulo.iniciarExpiracaoPedidos({
    pool: poolApp, asaas: adaptador(), trava: ctx.trava, filas, log, habilitada: true, intervaloMs: 3600000, agora: instanteDe(HOJE),
  });
  assert.notEqual(laco, null);
  await laco.close();
});

// ---------------------------------------------------------------------------
// Revisão: falhas permanentes e transitórias pelo fluxo real
// ---------------------------------------------------------------------------

/** Pedido em andamento (corte gravado) com a assinatura de contas já removida no Asaas e `guardadas` em expiracao_cobrancas. */
async function semearRetomada({ guardadas, vivas = [], comCorte = true }) {
  const { pedidoId } = await semear();
  stub.limpar();
  stub.semearAssinatura({ id: SUB.contas, externalReference: `pedido:${pedidoId}:contas`, deleted: true });
  for (const id of vivas) cobranca(id, SUB.contas, V);
  await admin.query(
    `UPDATE pedido SET expiracao_vencimento = CASE WHEN $4::boolean THEN $2::date END,
            expiracao_tentada_em = CASE WHEN $4::boolean THEN $3::timestamptz - interval '11 minutes' END WHERE id = $1`,
    [pedidoId, V, instanteDe(HOJE), comCorte],
  );
  await admin.query('UPDATE assinatura SET expiracao_cobrancas = $2::text[] WHERE pedido_id = $1', [pedidoId, guardadas]);
  return pedidoId;
}

test('CIT-291 CA5: assinatura sem nenhuma cobrança listada e sem corte gravado → sem_cobranca permanente, sem DELETE e com alerta', TAG, async () => {
  const { pedidoId } = await semear();

  await ciclo();

  assert.equal(todosDeletes().length, 0);
  assert.equal((await pedido(pedidoId)).expiracao_falha, 'sem_cobranca');
  assert.equal(jobsExpiracao().length, 1);
  const antes = stub.chamadas.length;
  await recuar();
  await recuarDia();
  await ciclo();
  assert.equal(stub.chamadas.length, antes, 'fora da seleção');
});

test('CIT-291 CA5: lista com temMais → faturas_demais permanente, sem DELETE', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  stub.definirTemMais(SUB.contas, true);

  await ciclo();

  assert.equal(todosDeletes().length, 0);
  assert.equal((await pedido(pedidoId)).expiracao_falha, 'faturas_demais');
  assert.equal(jobsExpiracao().length, 1);
});

test('CIT-291 CA4: mais de 5 cobranças abertas → 5 removidas e cobranca_restante; o ciclo seguinte conclui', TAG, async () => {
  const { pedidoId } = await semear();
  for (let i = 1; i <= 6; i += 1) cobranca(`pay_ficticio_c_${i}`, SUB.contas, V);

  await ciclo();

  assert.equal(stub.cobrancasRemovidas().length, 5);
  assert.equal((await pedido(pedidoId)).expiracao_falha, 'cobranca_restante');
  assert.equal(deletesDeAssinatura().length, 0);
  await recuar();
  await ciclo();
  assert.equal(stub.cobrancasRemovidas().length, 6);
  assert.equal((await pedido(pedidoId)).estado, 'expirado');
});

test('CIT-291 CA4: DELETE da assinatura sem efeito (lerAssinatura ainda viva) → assinatura_nao_removida, sem marca e sem expirar', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  stub.definir(DELETE_ASSINATURA, { semEfeito: true });

  await ciclo();

  const linha = await pedido(pedidoId);
  assert.equal(linha.expiracao_falha, 'assinatura_nao_removida');
  assert.equal(linha.estado, 'aguardando_pagamento');
  assert.equal((await assinaturas(pedidoId)).contas.asaas_encerrada_em, null);
});

test('CIT-291 CA4: retomada com 8 ids guardadas conclui em 2 ciclos sem repetir DELETE (sem livelock pelo teto de 5)', TAG, async () => {
  const ids = Array.from({ length: 8 }, (_, i) => `pay_ficticio_r_${i + 1}`);
  const pedidoId = await semearRetomada({ guardadas: ids, vivas: ids });

  await ciclo();

  assert.equal((await pedido(pedidoId)).expiracao_falha, 'cobranca_restante');
  assert.equal((await assinaturas(pedidoId)).contas.expiracao_cobrancas_confirmadas.length, 5);
  await recuar();
  await ciclo();

  assert.equal((await pedido(pedidoId)).estado, 'expirado');
  assert.equal(stub.chamadasDe(DELETE_COBRANCA).length, 8, 'nenhuma id consultada duas vezes');
  assert.equal(stub.cobrancasRemovidas().length, 8);
});

test('CIT-291 CA4: retomada com 20 ids já removidas (404 não conta no teto) estoura o orçamento no 1º ciclo e conclui no 2º', TAG, async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `pay_ficticio_s_${i + 1}`);
  const pedidoId = await semearRetomada({ guardadas: ids });

  await ciclo();

  assert.equal((await pedido(pedidoId)).expiracao_falha, 'orcamento_esgotado');
  assert.ok(stub.chamadasDe(DELETE_COBRANCA).length < 20);
  await recuar();
  await ciclo();
  assert.equal((await pedido(pedidoId)).estado, 'expirado');
  assert.equal(stub.chamadasDe(DELETE_COBRANCA).length, 20);
});

test('CIT-291 CA4: assinatura já removida no Asaas, sem ids guardadas e com o corte gravado → retoma só a marca e expira', TAG, async () => {
  const pedidoId = await semearRetomada({ guardadas: [] });
  // O corte gravado e nenhuma id: `emAndamento` vem do vencimento gravado.

  await ciclo();

  const linha = await pedido(pedidoId);
  assert.equal(linha.estado, 'expirado');
  assert.equal(linha.expiracao_falha, null);
  assert.equal((await assinaturas(pedidoId)).contas.asaas_encerramento, 'removida');
  assert.equal((await auditorias()).length, 1);
});

test('CIT-291 CA4: assinatura removida no Asaas num pedido sem corte gravado → assinatura_removida_fora permanente, com alerta', TAG, async () => {
  const pedidoId = await semearRetomada({ guardadas: [], comCorte: false });

  await ciclo();

  const linha = await pedido(pedidoId);
  assert.equal(linha.expiracao_falha, 'assinatura_removida_fora');
  assert.equal(linha.estado, 'aguardando_pagamento');
  assert.equal(jobsExpiracao().length, 1);
});

test('CIT-291 CA6: pagamento que aparece na nova listagem depois das remoções → conflito, sem DELETE de assinatura e 1 auditoria de falha', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  stub.definir('GET /subscriptions/{id}/payments', ({ n }) => {
    if (n === 2) cobranca('pay_ficticio_nova_paga', SUB.contas, V, 'RECEIVED');
    return undefined;
  });

  await ciclo();

  assert.equal(deletesDeAssinatura().length, 0);
  assert.equal((await pedido(pedidoId)).expiracao_falha, 'conflito');
  const [auditoria, ...mais] = await auditorias();
  assert.equal(mais.length, 0);
  assert.equal(auditoria.resultado, 'falha');
  assert.equal(auditoria.detalhes.codigo, 'conflito');
  assert.equal(auditoria.detalhes.cobrancasRemovidas, 1);
});

test('CIT-291 CA6: conflito grava 1 auditoria de falha por pedido, mesmo com novos ciclos', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  stub.definir(DELETE_COBRANCA, () => {
    stub.mudarStatusCobranca('pay_ficticio_contas_1', 'RECEIVED');
    return { status: 400 };
  });
  await ciclo();
  await recuar();
  await recuarDia();

  await ciclo();

  assert.equal((await auditorias()).length, 1);
  assert.equal((await pedido(pedidoId)).expiracao_falha, 'conflito');
});

test('CIT-291 CA2: status desconhecido (DUNNING_REQUESTED) antes do corte → nenhum DELETE, status_desconhecido e alerta de aborto', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  cobranca('pay_ficticio_contas_2', SUB.contas, V, 'DUNNING_REQUESTED');

  await ciclo();

  assert.equal(todosDeletes().length, 0);
  const linha = await pedido(pedidoId);
  assert.equal(linha.expiracao_falha, 'status_desconhecido');
  assert.equal(linha.expiracao_falhas, 0);
  assert.equal(linha.expiracao_vencimento, null);
  assert.equal(jobsFaturaPaga().length, 1);
  assert.equal(alertasDo('expiracao_fatura_paga')[0].data.codigo, 'status_desconhecido');
  assert.equal(jobsExpiracao().length, 0);
});

test('CIT-291 CA2: status desconhecido que aparece depois do corte → conflito, sem DELETE de assinatura', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  stub.definir('GET /subscriptions/{id}/payments', ({ n }) => {
    if (n === 2) cobranca('pay_ficticio_estranha', SUB.contas, V, 'DUNNING_REQUESTED');
    return undefined;
  });

  await ciclo();

  assert.equal(deletesDeAssinatura().length, 0);
  assert.equal((await pedido(pedidoId)).expiracao_falha, 'conflito');
  assert.equal(jobsFaturaPaga().length, 0);
});

test('CIT-291 CA7: deveParar interrompe o lote entre um pedido e outro', TAG, async () => {
  const ids = [];
  for (const sufixo of ['_a', '_b', '_c']) {
    const { pedidoId } = await semear({ sufixo });
    cobranca(`pay_ficticio${sufixo}`, `${SUB.contas}${sufixo}`, V);
    ids.push(pedidoId);
  }
  let consultas = 0;

  await ciclo(HOJE, { deveParar: () => (consultas += 1) > 1 });

  const estados = await Promise.all(ids.map(async (id) => (await pedido(id)).estado));
  assert.equal(estados.filter((e) => e === 'expirado').length, 1);
  assert.equal(estados.filter((e) => e === 'aguardando_pagamento').length, 2);
});

// ---------------------------------------------------------------------------
// 2º ciclo da revisão: "Dar novo prazo" depois de expiração parcial e assinatura viva com listagem 404
// ---------------------------------------------------------------------------

test('CIT-291 CA4: depois de "Dar novo prazo" numa expiração parcial, a cobrança nova dentro do prazo não é removida e o pedido só expira depois do novo limite', TAG, async () => {
  const { pedidoId, subs } = await semear({ tipos: ['contas', 'dominios'] });
  stub.limpar();
  // `contas` já removida e marcada, com ids guardadas; `dominios` em conflito, com ids guardadas e o corte gravado.
  stub.semearAssinatura({ id: subs.contas, externalReference: `pedido:${pedidoId}:contas`, deleted: true });
  stub.semearAssinatura({ id: subs.dominios, externalReference: `pedido:${pedidoId}:dominios` });
  cobranca('pay_ficticio_dominios_nova', subs.dominios, '2026-11-17');
  await admin.query(
    `UPDATE assinatura SET asaas_encerrada_em = now(), asaas_encerramento = 'removida',
            expiracao_cobrancas = ARRAY['pay_ficticio_contas_velha'], expiracao_cobrancas_confirmadas = ARRAY['pay_ficticio_contas_velha']
      WHERE pedido_id = $1 AND tipo = 'contas'`,
    [pedidoId],
  );
  await admin.query(
    "UPDATE assinatura SET expiracao_cobrancas = ARRAY['pay_ficticio_dominios_velha'] WHERE pedido_id = $1 AND tipo = 'dominios'",
    [pedidoId],
  );
  await admin.query(
    `UPDATE pedido SET expiracao_falha = 'conflito', expiracao_vencimento = $2, expiracao_cobrancas_removidas = 1,
            expiracao_tentada_em = $3::timestamptz - interval '3 days' WHERE id = $1`,
    [pedidoId, V, instanteDe(HOJE)],
  );
  // Procedimento "Dar novo prazo" do ADR 0014.
  await admin.query(
    `UPDATE pedido SET expiracao_falha = NULL, expiracao_falhas = 0, expiracao_vencimento = NULL,
            expiracao_cobrancas_removidas = 0, expiracao_tentada_em = NULL WHERE id = $1`,
    [pedidoId],
  );
  await admin.query(
    "UPDATE assinatura SET expiracao_cobrancas = '{}', expiracao_cobrancas_confirmadas = '{}' WHERE pedido_id = $1 AND asaas_encerrada_em IS NULL",
    [pedidoId],
  );

  await ciclo();

  assert.equal(todosDeletes().length, 0, 'a cobrança nova está dentro do prazo');
  const linha = await pedido(pedidoId);
  assert.equal(linha.estado, 'aguardando_pagamento');
  assert.equal(linha.expiracao_vencimento, null);

  await ciclo('2026-11-28');

  assert.deepEqual(stub.cobrancasRemovidas(), ['pay_ficticio_dominios_nova']);
  assert.equal(deletesDeAssinatura(subs.dominios).length, 1);
  assert.equal((await pedido(pedidoId)).estado, 'expirado');
});

test('CIT-291 CA4: pedido em andamento com a assinatura viva no Asaas e a listagem 404 → resposta_invalida, sem marca e sem expirar', TAG, async () => {
  const { pedidoId } = await semear();
  cobranca('pay_ficticio_contas_1', SUB.contas, V);
  await admin.query(
    "UPDATE pedido SET expiracao_vencimento = $2, expiracao_tentada_em = $3::timestamptz - interval '11 minutes' WHERE id = $1",
    [pedidoId, V, instanteDe(HOJE)],
  );
  stub.definir('GET /subscriptions/{id}/payments', { status: 404 });

  await ciclo();

  const linha = await pedido(pedidoId);
  assert.equal(linha.expiracao_falha, 'resposta_invalida');
  assert.equal(linha.estado, 'aguardando_pagamento');
  assert.equal((await assinaturas(pedidoId)).contas.asaas_encerrada_em, null);
  assert.equal(deletesDeAssinatura().length, 0);
});
