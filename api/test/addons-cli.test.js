// CIT-76 CA4: CLI `npm run addons` (listar, concluir) pelo núcleo `executarAddons`, com banco migrado e papel da
// aplicação. Só dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executarAddons } from '../src/cli/addons.js';
import { registrarAuditoria } from '../src/auditoria/servico.js';
import { criarLogCapturado, criarSaida } from './dominio-fixtures.js';
import { criarFilasTeste, semearPedidoPainel } from './auxiliares.js';
import { criarBancoWebhook, semearCliente } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-76' };
const OPERADOR = 'equipe_teste';

let banco;

before(async () => {
  banco = await criarBancoWebhook();
});

after(() => banco.fechar());

beforeEach(() => banco.limpar());

const DOMINIO = 'ficticio-um.exemplo.test';

async function rodar(args, extras = {}) {
  const saida = criarSaida();
  const erro = criarSaida();
  const log = criarLogCapturado();
  const codigo = await executarAddons({ pool: banco.app, args, saida, erro, log, usuarioSistema: 'operador_teste', ...extras });
  return { codigo, saida: saida.texto(), erro: erro.texto(), log };
}

async function semear(estado = 'pendente_manual', chave = 'grupoEmail', quantidade = 3, { pedidoEstado = 'ativo', dominio = DOMINIO } = {}) {
  const clienteId = await semearCliente(banco.admin);
  const { pedidoId } = await semearPedidoPainel(banco.admin, {
    clienteId, estado: pedidoEstado, dominios: [{ nome: dominio, papel: 'principal', tipo: 'existente' }],
  });
  await banco.admin.query(
    'INSERT INTO pedido_addon (pedido_id, chave, quantidade, estado) VALUES ($1, $2, $3, $4)',
    [pedidoId, chave, quantidade, estado],
  );
  return pedidoId;
}

const concluir = (pedidoId, chave = 'grupoEmail', dominio = DOMINIO, operador = OPERADOR) =>
  ['concluir', pedidoId, chave, '--dominio', dominio, '--operador', operador];

const estadoDe = async (pedidoId, chave = 'grupoEmail') => (await banco.admin.query(
  'SELECT estado FROM pedido_addon WHERE pedido_id = $1 AND chave = $2', [pedidoId, chave],
)).rows[0].estado;

const auditorias = async (pedidoId) => (await banco.admin.query(
  "SELECT autor_tipo, autor_id, acao, alvo_tipo, resultado, detalhes FROM auditoria WHERE alvo_id = $1 AND acao = 'addon_ativado' ORDER BY id",
  [pedidoId],
)).rows;

test('CIT-76 CA4: concluir muda pendente_manual → ativo, imprime o que concluiu e grava 1 auditoria addon_ativado', TAG, async () => {
  const pedidoId = await semear();
  const r = await rodar(concluir(pedidoId));
  assert.equal(r.codigo, 0, r.erro);
  assert.match(r.saida, new RegExp(`add-on concluído: pedido=${pedidoId} domínio=${DOMINIO} chave=grupoEmail quantidade=3 estado=ativo`));
  assert.equal(await estadoDe(pedidoId), 'ativo');
  const linhas = await auditorias(pedidoId);
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].autor_tipo, 'equipe');
  assert.equal(linhas[0].autor_id, OPERADOR);
  assert.equal(linhas[0].alvo_tipo, 'pedido');
  assert.equal(linhas[0].resultado, 'sucesso');
  assert.deepStrictEqual(linhas[0].detalhes, { operacao: 'concluir', chave: 'grupoEmail', quantidade: 3, usuarioSistema: 'operador_teste' });
});

test('CIT-76 item 6: usuarioSistema fora do formato vira "-" na auditoria', TAG, async () => {
  const pedidoId = await semear();
  const r = await rodar(concluir(pedidoId), { usuarioSistema: 'Fulano@Exemplo' });
  assert.equal(r.codigo, 0, r.erro);
  assert.equal((await auditorias(pedidoId))[0].detalhes.usuarioSistema, '-');
});

test('CIT-76 CA4: concluir de novo, ou de outro estado, sai com código 1 sem nova auditoria', TAG, async () => {
  const pedidoId = await semear();
  assert.equal((await rodar(concluir(pedidoId))).codigo, 0);
  const repetido = await rodar(concluir(pedidoId));
  assert.equal(repetido.codigo, 1);
  assert.match(repetido.erro, /nada gravado/);
  assert.equal((await auditorias(pedidoId)).length, 1);

  for (const estado of ['incluso', 'nao_suportado']) {
    const outro = await semear(estado, 'talk', 1);
    const r = await rodar(concluir(outro, 'talk'));
    assert.equal(r.codigo, 1);
    assert.equal(await estadoDe(outro, 'talk'), estado);
    assert.equal((await auditorias(outro)).length, 0);
  }
});

test('CIT-76 item 5: domínio diferente, pedido cancelado e pedido inexistente são recusados sem gravar', TAG, async () => {
  const pedidoId = await semear();
  const outroDominio = await rodar(concluir(pedidoId, 'grupoEmail', 'outro-dominio.exemplo.test'));
  assert.equal(outroDominio.codigo, 1);
  assert.match(outroDominio.erro, /domínio diverge/);
  const cancelado = await semear('pendente_manual', 'grupoEmail', 1, { pedidoEstado: 'cancelado' });
  const rc = await rodar(concluir(cancelado));
  assert.equal(rc.codigo, 1);
  assert.match(rc.erro, /pedido cancelado/);
  assert.equal((await rodar(concluir(randomUUID()))).codigo, 1);
  assert.equal(await estadoDe(pedidoId), 'pendente_manual');
  assert.equal(await estadoDe(cancelado), 'pendente_manual');
  assert.equal((await auditorias(pedidoId)).length + (await auditorias(cancelado)).length, 0);
});

test('CIT-76 item 5: o domínio é comparado sem diferenciar maiúsculas', TAG, async () => {
  const pedidoId = await semear();
  assert.equal((await rodar(concluir(pedidoId, 'grupoEmail', DOMINIO.toUpperCase()))).codigo, 0);
});

test('CIT-76 item 5: reabrir muda ativo → pendente_manual com auditoria addon_ativado e operacao reabrir; só de ativo', TAG, async () => {
  const pedidoId = await semear('ativo');
  const args = ['reabrir', pedidoId, 'grupoEmail', '--dominio', DOMINIO, '--operador', OPERADOR];
  const r = await rodar(args);
  assert.equal(r.codigo, 0, r.erro);
  assert.match(r.saida, /add-on reaberto: .* estado=pendente_manual/);
  assert.equal(await estadoDe(pedidoId), 'pendente_manual');
  assert.equal((await auditorias(pedidoId))[0].detalhes.operacao, 'reabrir');
  const de_novo = await rodar(args);
  assert.equal(de_novo.codigo, 1);
  assert.equal((await auditorias(pedidoId)).length, 1);
});

test('CIT-76 CA4: argumento inválido, operador com @ e uso incompleto saem com código 1', TAG, async () => {
  const pedidoId = await semear();
  const casos = [
    concluir(pedidoId, 'outraChave'),
    concluir('nao-e-uuid'),
    concluir(pedidoId, 'grupoEmail', 'sem espaço'),
    concluir(pedidoId, 'grupoEmail', DOMINIO, 'fulano@exemplo.com.br'),
    ['concluir', pedidoId, 'grupoEmail', '--operador', OPERADOR],
    ['concluir', pedidoId, 'grupoEmail', '--dominio', DOMINIO, '--operador'],
    ['listar', 'extra'],
    ['sync', 'extra'],
    ['apagar'],
    [],
  ];
  for (const args of casos) assert.equal((await rodar(args)).codigo, 1, JSON.stringify(args));
  assert.equal(await estadoDe(pedidoId), 'pendente_manual');
});

test('CIT-76 CA4: falha na auditoria desfaz a conclusão (mesma transação)', TAG, async () => {
  const pedidoId = await semear();
  const r = await rodar(concluir(pedidoId), {
    auditoria: async () => { throw Object.assign(new Error('x'), { code: 'XX000' }); },
  });
  assert.equal(r.codigo, 1);
  assert.match(r.erro, /XX000/);
  assert.equal(await estadoDe(pedidoId), 'pendente_manual');
});

test('CIT-76 item 4: listar mostra pedido, domínio, chave, quantidade e estado do pedido só dos pendentes, sem dado pessoal e com controle neutralizado', TAG, async () => {
  const pendente = await semear('pendente_manual', 'grupoEmail', 7);
  await semear('incluso', 'talk', 1);
  await semear('ativo', 'grupoEmail', 1);
  const r = await rodar(['listar']);
  assert.equal(r.codigo, 0);
  const dados = r.saida.trim().split('\n').slice(1);
  assert.equal(dados.length, 1);
  assert.match(dados[0], new RegExp(`^${pendente}\\t${DOMINIO}\\tgrupoEmail\\t7\\tativo\\t`));
  assert.doesNotMatch(r.saida, /@|Fulano|11999990000/);
  // Caractere de controle no domínio (vindo do banco) é neutralizado.
  await banco.admin.query("UPDATE pedido_dominio SET nome = $1 WHERE pedido_id = $2", ['a\u001b[31mb.exemplo.test', pendente]);
  const r2 = await rodar(['listar']);
  assert.ok(!r2.saida.includes('\u001b'));
  assert.ok(r2.saida.includes('\uFFFD'));
});

test('CIT-76 CA4: listar sem pendente informa e sai com 0', TAG, async () => {
  const r = await rodar(['listar']);
  assert.equal(r.codigo, 0);
  assert.match(r.saida, /nenhum add-on pendente/);
});

test('CIT-76 CA4: o papel da aplicação usa o registrarAuditoria real (sem injeção)', TAG, async () => {
  const pedidoId = await semear();
  const r = await rodar(concluir(pedidoId), { auditoria: registrarAuditoria });
  assert.equal(r.codigo, 0, r.erro);
});

// --- sync (item 1)
async function semearAtivoSemLinha(itens, estado = 'ativo') {
  const clienteId = await semearCliente(banco.admin);
  return (await semearPedidoPainel(banco.admin, { clienteId, estado, itens: { itens, avulsos: [] } })).pedidoId;
}

const itemAddon = (chave, quantidade) => ({ tipo: 'addon', chave, quantidade });

test('CIT-76 item 1: sync registra os pedidos ativos com add-on e sem linha, com alerta do pendente; repetir não duplica', TAG, async () => {
  const filasTeste = criarFilasTeste();
  try {
    await filasTeste.filas.alertas.obliterate({ force: true });
    const comAddon = await semearAtivoSemLinha([itemAddon('grupoEmail', 2), itemAddon('talk', 1)]);
    const semAddon = await semearAtivoSemLinha([]);
    const cancelado = await semearAtivoSemLinha([itemAddon('grupoEmail', 1)], 'cancelado');
    const jaTem = await semear();

    const r = await rodar(['sync'], { filas: filasTeste.filas });
    assert.equal(r.codigo, 0, r.erro);
    assert.match(r.saida, /pedidos registrados: 1; com falha: 0/);
    const { rows } = await banco.admin.query('SELECT pedido_id, chave, quantidade, estado FROM pedido_addon WHERE pedido_id = $1 ORDER BY chave', [comAddon]);
    assert.deepStrictEqual(rows.map(({ chave, quantidade, estado }) => ({ chave, quantidade, estado })), [
      { chave: 'grupoEmail', quantidade: 2, estado: 'pendente_manual' },
      { chave: 'talk', quantidade: 1, estado: 'incluso' },
    ]);
    for (const id of [semAddon, cancelado]) {
      assert.equal((await banco.admin.query('SELECT 1 FROM pedido_addon WHERE pedido_id = $1', [id])).rowCount, 0);
    }
    assert.equal((await banco.admin.query('SELECT 1 FROM pedido_addon WHERE pedido_id = $1', [jaTem])).rowCount, 1);
    const jobs = await filasTeste.filas.alertas.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'paused', 'prioritized']);
    assert.deepStrictEqual(jobs.map((j) => j.id), [`alerta-addon-${comAddon}-grupoEmail`]);

    const de_novo = await rodar(['sync'], { filas: filasTeste.filas });
    assert.equal(de_novo.codigo, 0);
    assert.match(de_novo.saida, /pedidos registrados: 0; com falha: 0/);
    assert.equal((await filasTeste.filas.alertas.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'paused', 'prioritized'])).length, 1);
  } finally {
    await filasTeste.fechar();
  }
});

test('CIT-76 item 1: sync sem filas sai com código 1; fila que falha desfaz o pedido e segue com código 1', TAG, async () => {
  assert.equal((await rodar(['sync'])).codigo, 1);
  const pedidoId = await semearAtivoSemLinha([itemAddon('grupoEmail', 1)]);
  const filasQuebradas = { alertas: { add: async () => { throw Object.assign(new Error('x'), { code: 'REDIS' }); } } };
  const r = await rodar(['sync'], { filas: filasQuebradas });
  assert.equal(r.codigo, 1);
  assert.match(r.saida, /com falha: 1/);
  assert.equal((await banco.admin.query('SELECT 1 FROM pedido_addon WHERE pedido_id = $1', [pedidoId])).rowCount, 0);
});
