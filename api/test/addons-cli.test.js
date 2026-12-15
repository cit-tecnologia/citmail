// CIT-76 CA4: CLI `npm run addons` (listar, concluir) pelo núcleo `executarAddons`, com banco migrado e papel da
// aplicação. Só dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executarAddons } from '../src/cli/addons.js';
import { registrarAuditoria } from '../src/auditoria/servico.js';
import { criarLogCapturado, criarSaida } from './dominio-fixtures.js';
import { semearPedidoPainel } from './auxiliares.js';
import { criarBancoWebhook, semearCliente } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-76' };
const OPERADOR = 'equipe_teste';

let banco;

before(async () => {
  banco = await criarBancoWebhook();
});

after(() => banco.fechar());

beforeEach(() => banco.limpar());

async function rodar(args, extras = {}) {
  const saida = criarSaida();
  const erro = criarSaida();
  const log = criarLogCapturado();
  const codigo = await executarAddons({ pool: banco.app, args, saida, erro, log, ...extras });
  return { codigo, saida: saida.texto(), erro: erro.texto(), log };
}

async function semear(estado = 'pendente_manual', chave = 'grupoEmail', quantidade = 3) {
  const clienteId = await semearCliente(banco.admin);
  const { pedidoId } = await semearPedidoPainel(banco.admin, { clienteId });
  await banco.admin.query(
    'INSERT INTO pedido_addon (pedido_id, chave, quantidade, estado) VALUES ($1, $2, $3, $4)',
    [pedidoId, chave, quantidade, estado],
  );
  return pedidoId;
}

const estadoDe = async (pedidoId, chave = 'grupoEmail') => (await banco.admin.query(
  'SELECT estado FROM pedido_addon WHERE pedido_id = $1 AND chave = $2', [pedidoId, chave],
)).rows[0].estado;

const auditorias = async (pedidoId) => (await banco.admin.query(
  "SELECT autor_tipo, autor_id, acao, alvo_tipo, resultado, detalhes FROM auditoria WHERE alvo_id = $1 AND acao = 'addon_ativado'",
  [pedidoId],
)).rows;

test('CIT-76 CA4: concluir muda pendente_manual → ativo e grava 1 auditoria addon_ativado com autor equipe', TAG, async () => {
  const pedidoId = await semear();
  const r = await rodar(['concluir', pedidoId, 'grupoEmail', '--operador', OPERADOR]);
  assert.equal(r.codigo, 0, r.erro);
  assert.equal(await estadoDe(pedidoId), 'ativo');
  const linhas = await auditorias(pedidoId);
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].autor_tipo, 'equipe');
  assert.equal(linhas[0].autor_id, OPERADOR);
  assert.equal(linhas[0].alvo_tipo, 'pedido');
  assert.equal(linhas[0].resultado, 'sucesso');
  assert.deepStrictEqual(linhas[0].detalhes, { chave: 'grupoEmail', quantidade: 3 });
});

test('CIT-76 CA4: concluir de novo, ou de outro estado, sai com código 1 sem nova auditoria', TAG, async () => {
  const pedidoId = await semear();
  assert.equal((await rodar(['concluir', pedidoId, 'grupoEmail', '--operador', OPERADOR])).codigo, 0);
  const repetido = await rodar(['concluir', pedidoId, 'grupoEmail', '--operador', OPERADOR]);
  assert.equal(repetido.codigo, 1);
  assert.match(repetido.erro, /nada gravado/);
  assert.equal((await auditorias(pedidoId)).length, 1);

  for (const estado of ['incluso', 'nao_suportado']) {
    const outro = await semear(estado, 'talk', 1);
    const r = await rodar(['concluir', outro, 'talk', '--operador', OPERADOR]);
    assert.equal(r.codigo, 1);
    assert.equal(await estadoDe(outro, 'talk'), estado);
    assert.equal((await auditorias(outro)).length, 0);
    await banco.admin.query('DELETE FROM pedido_addon WHERE pedido_id = $1', [outro]);
  }
});

test('CIT-76 CA4: pedido ou chave inexistente, argumento inválido e operador com @ saem com código 1', TAG, async () => {
  const pedidoId = await semear();
  const casos = [
    ['concluir', randomUUID(), 'grupoEmail', '--operador', OPERADOR],
    ['concluir', pedidoId, 'outraChave', '--operador', OPERADOR],
    ['concluir', 'nao-e-uuid', 'grupoEmail', '--operador', OPERADOR],
    ['concluir', pedidoId, 'grupoEmail', '--operador', 'fulano@exemplo.com.br'],
    ['concluir', pedidoId, 'grupoEmail'],
    ['concluir', pedidoId, 'grupoEmail', '--operador'],
    ['listar', 'extra'],
    ['apagar'],
    [],
  ];
  for (const args of casos) assert.equal((await rodar(args)).codigo, 1, JSON.stringify(args));
  assert.equal(await estadoDe(pedidoId), 'pendente_manual');
});

test('CIT-76 CA4: falha na auditoria desfaz a conclusão (mesma transação)', TAG, async () => {
  const pedidoId = await semear();
  const r = await rodar(['concluir', pedidoId, 'grupoEmail', '--operador', OPERADOR], {
    auditoria: async () => { throw Object.assign(new Error('x'), { code: 'XX000' }); },
  });
  assert.equal(r.codigo, 1);
  assert.match(r.erro, /XX000/);
  assert.equal(await estadoDe(pedidoId), 'pendente_manual');
});

test('CIT-76 CA4: listar mostra só os pendentes, sem dado pessoal', TAG, async () => {
  const pendente = await semear('pendente_manual', 'grupoEmail', 7);
  await semear('incluso', 'talk', 1);
  await semear('ativo', 'grupoEmail', 1);
  const r = await rodar(['listar']);
  assert.equal(r.codigo, 0);
  const dados = r.saida.trim().split('\n').slice(1);
  assert.equal(dados.length, 1);
  assert.match(dados[0], new RegExp(`^${pendente}\\tgrupoEmail\\t7\\t`));
  assert.doesNotMatch(r.saida, /@|Fulano|exemplo|11999990000/);
});

test('CIT-76 CA4: listar sem pendente informa e sai com 0', TAG, async () => {
  const r = await rodar(['listar']);
  assert.equal(r.codigo, 0);
  assert.match(r.saida, /nenhum add-on pendente/);
});

test('CIT-76 CA4: o papel da aplicação usa o registrarAuditoria real (sem injeção)', TAG, async () => {
  const pedidoId = await semear();
  const r = await rodar(['concluir', pedidoId, 'grupoEmail', '--operador', OPERADOR], { auditoria: registrarAuditoria });
  assert.equal(r.codigo, 0, r.erro);
});
