// CIT-481: CLI `npm run retidos` pelo núcleo `executarRetidos`, migração `pedido-retido` (grants, CHECK e guarda do
// down) e a marca do pedido retido na CLI de domínio. Banco migrado, papel da aplicação. Só dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { reterPedido } from '../src/asaas/webhook-repositorio.js';
import { executarDominio } from '../src/cli/dominio.js';
import { executarRetidos } from '../src/cli/retidos.js';
import { aplicarMigracoes, criarBancoTemporario, removerBancoTemporario } from './auxiliares.js';
import { criarSaida, semearComTarefas } from './dominio-fixtures.js';
import { criarBancoWebhook, eventosPublicados, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-481' };
const RETER_SQL = "UPDATE pedido SET retido_em = now(), retido_motivo = 'estorno', retencao_id = gen_random_uuid() WHERE id = $1";
let banco;

before(async () => { banco = await criarBancoWebhook(); });
after(() => banco.fechar());
beforeEach(() => banco.limpar());

async function rodar(args, extras = {}) {
  const saida = criarSaida();
  const erro = criarSaida();
  const codigo = await executarRetidos({ pool: banco.app, args, saida, erro, usuarioSistema: 'operador_teste', ...extras });
  return { codigo, saida: saida.texto(), erro: erro.texto() };
}

async function semearRetido(opcoes = {}) {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago', ...opcoes });
  await banco.admin.query(
    `UPDATE pedido SET retido_em = '2026-12-16T12:00:00Z', retido_motivo = 'contestacao', retencao_id = gen_random_uuid()
      WHERE id = $1`, [pedidoId],
  );
  return pedidoId;
}

const retidoEm = async (pedidoId) =>
  (await banco.admin.query('SELECT retido_em, retido_motivo FROM pedido WHERE id = $1', [pedidoId])).rows[0];
const marcaDe = async (pedidoId) =>
  (await banco.admin.query('SELECT retencao_id FROM pedido WHERE id = $1', [pedidoId])).rows[0].retencao_id;
const liberar = async (pedidoId, extras, marca) =>
  rodar(['liberar', pedidoId, '--retencao', marca ?? await marcaDe(pedidoId) ?? randomUUID(), '--operador', 'equipe_teste'], extras);
const reter = (pedidoId, motivo = 'contestacao') =>
  rodar(['reter', pedidoId, '--motivo', motivo, '--operador', 'equipe_teste']);
const auditorias = async (pedidoId) => (await banco.admin.query(
  'SELECT acao, autor_tipo, autor_id, alvo_tipo, detalhes FROM auditoria WHERE alvo_id = $1 ORDER BY id', [pedidoId],
)).rows;

// Pedido que o provisionamento aceita: domínio existente, assinatura ativa e conta do titular.
async function semearRetidoElegivel(opcoes) {
  const pedidoId = await semearRetido({ dominios: [{ nome: 'ficticio.exemplo.test', tipo: 'existente', papel: 'principal' }], ...opcoes });
  await banco.admin.query(
    "INSERT INTO conta_titular (cliente_id, email) SELECT cliente_id, 'titular@exemplo.test' FROM pedido WHERE id = $1", [pedidoId],
  );
  return pedidoId;
}

test('CIT-481: listar mostra só o pedido retido em aberto, sem dado do titular', TAG, async () => {
  assert.deepEqual(await rodar(['listar']), { codigo: 0, saida: 'nenhum pedido retido\n', erro: '' });
  const pedidoId = await semearRetido();
  await semearRetido({ estado: 'cancelado', assinaturas: {} });
  const { codigo, saida } = await rodar(['listar']);
  assert.equal(codigo, 0);
  assert.equal(saida, `pedido\testado\tmotivo\tretido em\tretenção\n${pedidoId}\tpago\tcontestacao\t2026-12-16\t${await marcaDe(pedidoId)}\n`);
});

test('CIT-481: liberar tira a retenção, audita e emite pedido_liberado; repetir devolve 2 sem novo efeito', TAG, async () => {
  const pedidoId = await semearRetidoElegivel();
  const primeira = await liberar(pedidoId);
  assert.deepEqual([primeira.codigo, primeira.erro], [0, '']);
  assert.match(primeira.saida, /liberado \(motivo: contestacao\): retomada da criação da conta solicitada/);
  assert.deepEqual(await retidoEm(pedidoId), { retido_em: null, retido_motivo: null });
  const segunda = await liberar(pedidoId);
  assert.equal(segunda.codigo, 2);
  assert.match(segunda.erro, /não está retido/);

  assert.deepEqual((await eventosPublicados(banco.admin)).map((e) => [e.nome, e.agregado_id]), [['pedido_liberado', pedidoId]]);
  const { rows } = await banco.admin.query(
    "SELECT autor_tipo, autor_id, alvo_tipo, detalhes FROM auditoria WHERE acao = 'pedido_liberado' AND alvo_id = $1", [pedidoId],
  );
  assert.deepEqual(rows, [{
    autor_tipo: 'equipe', autor_id: 'equipe_teste', alvo_tipo: 'pedido',
    detalhes: { motivo: 'contestacao', estado: 'pago', usuarioSistema: 'operador_teste' },
  }]);
});

test('CIT-481: liberar pedido que ainda espera pagamento ou registro não emite evento', TAG, async () => {
  const pedidoId = await semearRetido({ estado: 'aguardando_registro_de_dominio' });
  const { codigo, saida } = await liberar(pedidoId);
  assert.equal(codigo, 0);
  assert.match(saida, /segue em aguardando_registro_de_dominio/);
  assert.deepEqual(await eventosPublicados(banco.admin), []);
});

test('CIT-481: auditoria que falha desfaz a liberação', TAG, async () => {
  const pedidoId = await semearRetidoElegivel();
  const { codigo, erro } = await liberar(pedidoId, { auditoria: async () => { throw new Error('texto que não pode sair'); } });
  assert.equal(codigo, 1);
  assert.equal(erro, 'falha: nada gravado (Error)\n');
  assert.notEqual((await retidoEm(pedidoId)).retido_em, null);
});

for (const [rotulo, args] of [
  ['sem subcomando', []], ['subcomando desconhecido', ['soltar']], ['listar com sobra', ['listar', 'x']],
  ['liberar sem operador', ['liberar', randomUUID(), '--retencao', randomUUID()]],
  ['liberar sem a marca da retenção', ['liberar', randomUUID(), '--operador', 'equipe_teste']],
  ['marca fora do formato', ['liberar', randomUUID(), '--retencao', 'x', '--operador', 'equipe_teste']],
  ['pedido fora do formato', ['liberar', 'x', '--retencao', randomUUID(), '--operador', 'equipe_teste']],
  ['operador com e-mail', ['liberar', randomUUID(), '--retencao', randomUUID(), '--operador', 'a@exemplo.test']],
  ['pedido inexistente', ['liberar', randomUUID(), '--retencao', randomUUID(), '--operador', 'equipe_teste']],
  ['reter sem motivo', ['reter', randomUUID(), '--operador', 'equipe_teste']],
  ['reter com motivo fora da lista', ['reter', randomUUID(), '--motivo', 'outro', '--operador', 'equipe_teste']],
  ['reter com opção repetida', ['reter', randomUUID(), '--motivo', 'estorno', '--motivo', 'estorno']],
  ['reter com a marca', ['reter', randomUUID(), '--retencao', randomUUID(), '--operador', 'equipe_teste']],
  ['reter pedido inexistente', ['reter', randomUUID(), '--motivo', 'estorno', '--operador', 'equipe_teste']],
]) {
  test(`CIT-481: ${rotulo} devolve 1`, TAG, async () => {
    const { codigo, saida, erro } = await rodar(args);
    assert.deepEqual([codigo, saida], [1, '']);
    assert.notEqual(erro, '');
  });
}

test('CIT-481: a CLI de domínio marca o pedido retido em listar e mostrar', TAG, async () => {
  const { pedidoId, tarefaIds } = await semearComTarefas(banco.admin);
  const dominio = async (args) => {
    const saida = criarSaida();
    await executarDominio({ pool: banco.app, args, saida, erro: criarSaida(), usuarioSistema: 'operador_teste' });
    return saida.texto();
  };
  assert.doesNotMatch(await dominio(['listar']), /retido/);
  await banco.admin.query(RETER_SQL, [pedidoId]);
  assert.match(await dominio(['listar']), /\(retido: não registrar\)/);
  assert.match(await dominio(['mostrar', tarefaIds[0], '--operador', 'equipe_teste']), /\(retido: não registrar\)/);
});

test('CIT-481: registrado em pedido retido grava a baixa e avisa', TAG, async () => {
  for (const retido of [false, true]) {
    await banco.limpar();
    const { pedidoId, tarefaIds } = await semearComTarefas(banco.admin);
    if (retido) await banco.admin.query(RETER_SQL, [pedidoId]);
    const saida = criarSaida();
    const codigo = await executarDominio({
      pool: banco.app, saida, erro: criarSaida(), usuarioSistema: 'operador_teste', agora: () => new Date('2026-12-16T15:00:00Z'),
      args: ['registrado', tarefaIds[0], '--expira-em', '2027-12-16', '--operador', 'equipe_teste'],
    });
    assert.equal(codigo, 0);
    assert.match(saida.texto(), /concluída/);
    assert.equal(/atenção: pedido retido por estorno ou contestação/.test(saida.texto()), retido);
  }
});

test('CIT-481: liberar com a marca de antes de um 2º evento do mesmo tipo é recusado, e nada muda', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago' });
  await reterPedido(banco.app, pedidoId, 'estorno');
  const conferida = await marcaDe(pedidoId);
  await reterPedido(banco.app, pedidoId, 'estorno');
  const { codigo, saida, erro } = await liberar(pedidoId, {}, conferida);
  assert.deepEqual([codigo, saida], [2, '']);
  assert.match(erro, /a retenção mudou desde a conferência/);
  assert.notEqual((await retidoEm(pedidoId)).retido_em, null);
  assert.deepEqual(await auditorias(pedidoId), []);
  assert.equal((await liberar(pedidoId)).codigo, 0);
});

test('CIT-481: liberar pedido que não pode ser provisionado diz o motivo e não promete a conta', TAG, async () => {
  const pedidoId = await semearRetidoElegivel({ faturaRetida: true });
  const { codigo, saida } = await liberar(pedidoId);
  assert.equal(codigo, 0);
  assert.match(saida, /a conta não será criada agora \(motivo: fatura_retida\)/);
  assert.doesNotMatch(saida, /solicitada/);
  assert.deepEqual(await eventosPublicados(banco.admin), []);
});

for (const estado of ['pago', 'falha_no_provisionamento', 'aguardando_pagamento', 'aguardando_registro_de_dominio']) {
  test(`CIT-481: reter à mão pedido em ${estado} segura e audita; repetir devolve 2`, TAG, async () => {
    const { pedidoId } = await semearPedido(banco.admin, { estado });
    const { codigo, saida, erro } = await reter(pedidoId);
    assert.deepEqual([codigo, erro], [0, '']);
    assert.match(saida, /retido \(motivo: contestacao\)/);
    const marca = await marcaDe(pedidoId);
    assert.ok(saida.includes(marca));
    assert.equal((await retidoEm(pedidoId)).retido_motivo, 'contestacao');
    assert.deepEqual(await auditorias(pedidoId), [{
      acao: 'pedido_retido', autor_tipo: 'equipe', autor_id: 'equipe_teste', alvo_tipo: 'pedido',
      detalhes: { motivo: 'contestacao', estado, usuarioSistema: 'operador_teste' },
    }]);

    const segunda = await reter(pedidoId, 'estorno');
    assert.equal(segunda.codigo, 2);
    assert.match(segunda.erro, /já está retido/);
    assert.equal(await marcaDe(pedidoId), marca);
  });
}

for (const [estado, mensagem] of [
  ['ativo', /conta já ativa/], ['cancelado', /pedido encerrado/], ['expirado', /pedido encerrado/], ['falhou_na_criacao', /pedido encerrado/],
  ['criando', /ainda em criação/],
]) {
  test(`CIT-481: reter à mão pedido em ${estado} é recusado sem gravar`, TAG, async () => {
    const { pedidoId } = await semearPedido(banco.admin, { estado });
    const { codigo, saida, erro } = await reter(pedidoId);
    assert.deepEqual([codigo, saida], [2, '']);
    assert.match(erro, mensagem);
    assert.equal((await retidoEm(pedidoId)).retido_em, null);
    assert.deepEqual(await auditorias(pedidoId), []);
  });
}

test('CIT-481: auditoria que falha desfaz a retenção à mão', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago' });
  const { codigo, erro } = await rodar(['reter', pedidoId, '--motivo', 'estorno', '--operador', 'equipe_teste'], {
    auditoria: async () => { throw new Error('texto que não pode sair'); },
  });
  assert.deepEqual([codigo, erro], [1, 'falha: nada gravado (Error)\n']);
  assert.equal((await retidoEm(pedidoId)).retido_em, null);
});

test('CIT-481: o banco recusa motivo fora da lista e data sem motivo (23514)', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago' });
  for (const atribuicao of [
    "retido_em = now(), retido_motivo = 'outro', retencao_id = gen_random_uuid()", 'retido_em = now()', "retido_motivo = 'estorno'",
    "retido_em = now(), retido_motivo = 'estorno'", 'retencao_id = gen_random_uuid()',
  ]) {
    await assert.rejects(banco.app.query(`UPDATE pedido SET ${atribuicao} WHERE id = $1`, [pedidoId]), { code: '23514' });
  }
});

test('CIT-481: o down é recusado com pedido retido ou liberação auditada; limpo, desce e sobe', TAG, async () => {
  const { nomeBanco, url } = await criarBancoTemporario();
  const pool = new Pool({ connectionString: url, max: 2 });
  const recusado = () => assert.rejects(aplicarMigracoes(url, 'down', 1), /pedido retido: down recusado/);
  const colunas = async () => (await pool.query(
    "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'pedido' AND column_name IN ('retido_em', 'retido_motivo', 'retencao_id')",
  )).rows[0].n;
  try {
    await aplicarMigracoes(url);
    await aplicarMigracoes(url, 'down', 1);
    assert.equal(await colunas(), 0);
    await aplicarMigracoes(url, 'up', 1);
    assert.equal(await colunas(), 3);
    const { pedidoId } = await semearPedido(pool, { estado: 'pago' });
    await pool.query(RETER_SQL, [pedidoId]);
    await recusado();
    const { rows: [{ retencao_id: marca }] } = await pool.query('SELECT retencao_id FROM pedido WHERE id = $1', [pedidoId]);
    assert.equal((await executarRetidos({
      pool, args: ['liberar', pedidoId, '--retencao', marca, '--operador', 'equipe_teste'], saida: criarSaida(), erro: criarSaida(),
    })), 0);
    await recusado();
  } finally {
    await pool.end();
    await removerBancoTemporario(nomeBanco);
  }
});
