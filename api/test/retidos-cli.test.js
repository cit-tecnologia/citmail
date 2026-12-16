// CIT-481: CLI `npm run retidos` pelo núcleo `executarRetidos`, migração `pedido-retido` (grants, CHECK e guarda do
// down) e a marca do pedido retido na CLI de domínio. Banco migrado, papel da aplicação. Só dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { executarDominio } from '../src/cli/dominio.js';
import { executarRetidos } from '../src/cli/retidos.js';
import { aplicarMigracoes, criarBancoTemporario, removerBancoTemporario } from './auxiliares.js';
import { criarSaida, semearComTarefas } from './dominio-fixtures.js';
import { criarBancoWebhook, eventosPublicados, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-481' };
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
    "UPDATE pedido SET retido_em = '2026-12-16T12:00:00Z', retido_motivo = 'contestacao' WHERE id = $1", [pedidoId],
  );
  return pedidoId;
}

const retidoEm = async (pedidoId) =>
  (await banco.admin.query('SELECT retido_em, retido_motivo FROM pedido WHERE id = $1', [pedidoId])).rows[0];
const liberar = (pedidoId, extras) => rodar(['liberar', pedidoId, '--operador', 'equipe_teste'], extras);

test('CIT-481: listar mostra só o pedido retido em aberto, sem dado do titular', TAG, async () => {
  assert.deepEqual(await rodar(['listar']), { codigo: 0, saida: 'nenhum pedido retido\n', erro: '' });
  const pedidoId = await semearRetido();
  await semearRetido({ estado: 'cancelado', assinaturas: {} });
  const { codigo, saida } = await rodar(['listar']);
  assert.equal(codigo, 0);
  assert.equal(saida, `pedido\testado\tmotivo\tretido em\n${pedidoId}\tpago\tcontestacao\t2026-12-16\n`);
});

test('CIT-481: liberar tira a retenção, audita e emite pedido_liberado; repetir devolve 2 sem novo efeito', TAG, async () => {
  const pedidoId = await semearRetido();
  const primeira = await liberar(pedidoId);
  assert.deepEqual([primeira.codigo, primeira.erro], [0, '']);
  assert.match(primeira.saida, /criação da conta retomada/);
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
  const pedidoId = await semearRetido();
  const { codigo, erro } = await liberar(pedidoId, { auditoria: async () => { throw new Error('texto que não pode sair'); } });
  assert.equal(codigo, 1);
  assert.equal(erro, 'falha: nada gravado (Error)\n');
  assert.notEqual((await retidoEm(pedidoId)).retido_em, null);
});

for (const [rotulo, args] of [
  ['sem subcomando', []], ['subcomando desconhecido', ['soltar']], ['listar com sobra', ['listar', 'x']],
  ['liberar sem operador', ['liberar', randomUUID()]], ['pedido fora do formato', ['liberar', 'x', '--operador', 'equipe_teste']],
  ['operador com e-mail', ['liberar', randomUUID(), '--operador', 'a@exemplo.test']],
  ['pedido inexistente', ['liberar', randomUUID(), '--operador', 'equipe_teste']],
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
  await banco.admin.query("UPDATE pedido SET retido_em = now(), retido_motivo = 'estorno' WHERE id = $1", [pedidoId]);
  assert.match(await dominio(['listar']), /\(retido: não registrar\)/);
  assert.match(await dominio(['mostrar', tarefaIds[0], '--operador', 'equipe_teste']), /\(retido: não registrar\)/);
});

test('CIT-481: o banco recusa motivo fora da lista e data sem motivo (23514)', TAG, async () => {
  const { pedidoId } = await semearPedido(banco.admin, { estado: 'pago' });
  for (const atribuicao of ["retido_em = now(), retido_motivo = 'outro'", 'retido_em = now()', "retido_motivo = 'estorno'"]) {
    await assert.rejects(banco.app.query(`UPDATE pedido SET ${atribuicao} WHERE id = $1`, [pedidoId]), { code: '23514' });
  }
});

test('CIT-481: o down é recusado com pedido retido ou liberação auditada; limpo, desce e sobe', TAG, async () => {
  const { nomeBanco, url } = await criarBancoTemporario();
  const pool = new Pool({ connectionString: url, max: 2 });
  const recusado = () => assert.rejects(aplicarMigracoes(url, 'down', 1), /pedido retido: down recusado/);
  const colunas = async () => (await pool.query(
    "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'pedido' AND column_name LIKE 'retido%'",
  )).rows[0].n;
  try {
    await aplicarMigracoes(url);
    await aplicarMigracoes(url, 'down', 1);
    assert.equal(await colunas(), 0);
    await aplicarMigracoes(url, 'up', 1);
    assert.equal(await colunas(), 2);
    const { pedidoId } = await semearPedido(pool, { estado: 'pago' });
    await pool.query("UPDATE pedido SET retido_em = now(), retido_motivo = 'estorno' WHERE id = $1", [pedidoId]);
    await recusado();
    assert.equal((await executarRetidos({
      pool, args: ['liberar', pedidoId, '--operador', 'equipe_teste'], saida: criarSaida(), erro: criarSaida(),
    })), 0);
    await recusado();
  } finally {
    await pool.end();
    await removerBancoTemporario(nomeBanco);
  }
});
