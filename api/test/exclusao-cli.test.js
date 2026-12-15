// CIT-101 CA5 e CIT-382 CA1: CLI `npm run exclusao` (listar, mostrar, aprovar, recusar) pelo núcleo `executarExclusao`, com banco migrado
// e papel da aplicação, relógio, saídas, log e auditoria injetados. Só dados fictícios; a auditoria é só de
// inclusão, então as conferências filtram pelos ids semeados em cada teste.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { executarExclusao } from '../src/cli/exclusao.js';
import { registrarAuditoria } from '../src/auditoria/servico.js';
import { criarLogCapturado, criarSaida } from './dominio-fixtures.js';
import { semearContaPainel, semearPedidoPainel } from './auxiliares.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-101' };
const TAG_382 = { tag: '@CIT-382' };
const AGORA = '2026-12-14T15:00:00Z';
const OPERADOR = 'equipe_teste';
const USUARIO = 'operador_teste';
const EMAIL = 'titular@exemplo.com.br';
const EMAIL_2 = 'segunda@exemplo.com.br';
const NOME = 'Titular Ficticio';
const TELEFONE = '11999990000';
const PROTOCOLO = 'EXC-20261214-0A1B2C3D';
const PROTOCOLO_2 = 'EXC-20261204-7K3M9QX2';
const PROTOCOLO_3 = 'EXC-20261201-ZZZZZZZZ';
const TRUNCAR = 'TRUNCATE evento, solicitacao_exclusao, solicitacao_cancelamento, assinatura, pedido_dominio, pedido, conta_titular, cliente CASCADE';

let banco;
let log;

before(async () => {
  banco = await criarBancoWebhook();
});

after(async () => {
  await banco.fechar();
});

beforeEach(async () => {
  await banco.admin.query(TRUNCAR);
  log = criarLogCapturado();
});

async function rodar(args, extras = {}) {
  const saida = criarSaida();
  const erro = criarSaida();
  const codigo = await executarExclusao({
    pool: banco.app, args, saida, erro, log, agora: () => new Date(AGORA), usuarioSistema: USUARIO, ...extras,
  });
  return { codigo, saida: saida.texto(), erro: erro.texto() };
}

// Conta com solicitação (aberta por padrão), `dias` antes de AGORA.
async function semear({ email = EMAIL, protocolo = PROTOCOLO, dias = 0, estado = 'aberta' } = {}) {
  const { contaId, clienteId } = await semearContaPainel(banco.admin, { email });
  const decidido = estado === 'aberta' ? [null, null] : ['2026-12-10T12:00:00Z', 'outra_pessoa'];
  const { rows: [{ id }] } = await banco.admin.query(
    `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, solicitado_em, estado, decidido_em, decidido_por)
     VALUES ($1, $2, $3, $4::timestamptz - make_interval(days => $5), $6, $7, $8) RETURNING id`,
    [contaId, clienteId, protocolo, AGORA, dias, estado, decidido[0], decidido[1]],
  );
  return { contaId, clienteId, solicitacaoId: id, protocolo };
}

const linhaDe = async (protocolo) =>
  (await banco.admin.query('SELECT estado, decidido_em, decidido_por FROM solicitacao_exclusao WHERE protocolo = $1', [protocolo])).rows[0];

const auditoriaDe = async (alvoIds, acao) =>
  (await banco.admin.query(
    `SELECT acao, autor_tipo, autor_id, alvo_tipo, alvo_id, host(ip) AS ip, resultado, detalhes, row_to_json(auditoria)::text AS texto
       FROM auditoria WHERE alvo_id = ANY($1::text[]) AND acao = $2 ORDER BY id`,
    [alvoIds, acao],
  )).rows;

const DADOS_PESSOAIS = [EMAIL, EMAIL_2, NOME, TELEFONE];

function semDadoPessoal(texto, rotulo) {
  for (const dado of DADOS_PESSOAIS) assert.ok(!texto.includes(dado), `${rotulo}: ${dado}`);
}

// ---- listar -------------------------------------------------------------------------------

test('CIT-101 CA5: listar mostra as abertas e as aprovadas, da mais antiga para a mais nova, com protocolo, conta e idade em dias', TAG, async () => {
  const nova = await semear({ email: EMAIL, protocolo: PROTOCOLO, dias: 1 });
  const antiga = await semear({ email: EMAIL_2, protocolo: PROTOCOLO_2, dias: 10 });
  await semear({ email: 'terceira@exemplo.com.br', protocolo: PROTOCOLO_3, dias: 20, estado: 'recusada' });
  const { codigo, saida, erro } = await rodar(['listar']);
  assert.equal(codigo, 0, erro);
  assert.ok(!saida.includes(PROTOCOLO_3), 'recusada fora da lista');
  assert.ok(saida.indexOf(PROTOCOLO_2) >= 0 && saida.indexOf(PROTOCOLO) >= 0);
  assert.ok(saida.indexOf(PROTOCOLO_2) < saida.indexOf(PROTOCOLO), 'a mais antiga primeiro');
  const linhaAntiga = saida.split('\n').find((l) => l.includes(PROTOCOLO_2));
  const linhaNova = saida.split('\n').find((l) => l.includes(PROTOCOLO));
  assert.ok(linhaAntiga.includes(antiga.contaId), 'id da conta na linha');
  assert.ok(linhaNova.includes(nova.contaId), 'id da conta na linha');
  assert.match(linhaAntiga, /\b10\b/, 'idade em dias da antiga');
  assert.match(linhaNova, /\b1\b/, 'idade em dias da nova');
});

test('CIT-382 CA1: listar mostra a aprovada com o estado e a data da anonimização, e a executada não', TAG_382, async () => {
  await semear({ estado: 'aprovada', dias: 6 });
  await semear({ email: EMAIL_2, protocolo: PROTOCOLO_2 });
  await semear({ email: 'terceira@exemplo.com.br', protocolo: PROTOCOLO_3, estado: 'executada' });
  const { codigo, saida, erro } = await rodar(['listar']);
  assert.equal(codigo, 0, erro);
  const linhas = saida.trimEnd().split('\n').map((l) => l.split('\t'));
  assert.deepEqual(linhas[0].slice(4), ['estado', 'anonimiza a partir de']);
  assert.deepEqual(linhas.slice(1).map((l) => [l[0], ...l.slice(4)]), [
    [PROTOCOLO, 'aprovada', '2027-01-09'], [PROTOCOLO_2, 'aberta', '-'],
  ]);
});

test('CIT-101 CA5: listar sem pedidos abertos devolve 0', TAG, async () => {
  await semear({ estado: 'recusada' });
  const { codigo, saida } = await rodar(['listar']);
  assert.equal(codigo, 0);
  assert.ok(!saida.includes(PROTOCOLO));
});

test('CIT-101 CA5: listar não mostra e-mail, nome nem telefone, e o log também não', TAG, async () => {
  await semear();
  await semear({ email: EMAIL_2, protocolo: PROTOCOLO_2, dias: 3 });
  const { codigo, saida, erro } = await rodar(['listar']);
  assert.equal(codigo, 0);
  semDadoPessoal(saida, 'stdout');
  semDadoPessoal(erro, 'stderr');
  semDadoPessoal(log.texto(), 'log');
});

test('CIT-101 CA5: listar não grava auditoria', TAG, async () => {
  const { clienteId, contaId } = await semear();
  await rodar(['listar']);
  assert.equal((await auditoriaDe([clienteId, contaId], 'dados_titular_consultados')).length, 0);
});

// ---- mostrar ------------------------------------------------------------------------------

test('CIT-101 CA5: mostrar grava 1 auditoria dados_titular_consultados exata e imprime os dados do titular', TAG, async () => {
  const { clienteId } = await semear({ dias: 2 });
  const { codigo, saida, erro } = await rodar(['mostrar', PROTOCOLO, '--operador', OPERADOR]);
  assert.equal(codigo, 0, erro);
  const linhas = await auditoriaDe([clienteId], 'dados_titular_consultados');
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].autor_tipo, 'equipe');
  assert.equal(linhas[0].autor_id, OPERADOR);
  assert.equal(linhas[0].alvo_tipo, 'cliente');
  assert.equal(linhas[0].alvo_id, clienteId);
  assert.equal(linhas[0].ip, '127.0.0.1');
  assert.equal(linhas[0].resultado, 'sucesso');
  assert.deepEqual(linhas[0].detalhes, { protocolo: PROTOCOLO, usuarioSistema: USUARIO });
  for (const dado of DADOS_PESSOAIS) assert.ok(!linhas[0].texto.includes(dado), `auditoria: ${dado}`);
  for (const esperado of [PROTOCOLO, 'aberta', EMAIL, NOME]) assert.ok(saida.includes(esperado), esperado);
});

test('CIT-101 CA5: a auditoria é gravada antes de qualquer saída', TAG, async () => {
  await semear();
  const saida = criarSaida();
  let saidaNaAuditoria = null;
  const auditoria = async (pool, dados) => {
    saidaNaAuditoria = saida.texto();
    return registrarAuditoria(pool, dados);
  };
  const codigo = await executarExclusao({
    pool: banco.app, args: ['mostrar', PROTOCOLO, '--operador', OPERADOR], saida, erro: criarSaida(), log,
    agora: () => new Date(AGORA), usuarioSistema: USUARIO, auditoria,
  });
  assert.equal(codigo, 0);
  assert.equal(saidaNaAuditoria, '', 'nada impresso quando a auditoria rodou');
  assert.ok(saida.texto().includes(EMAIL));
});

test('CIT-101 CA5: mostrar informa se há serviço ativo hoje (sim com pedido ativo, não sem)', TAG, async () => {
  await semear({ email: EMAIL, protocolo: PROTOCOLO });
  const comServico = await semear({ email: EMAIL_2, protocolo: PROTOCOLO_2 });
  await semearPedidoPainel(banco.admin, {
    clienteId: comServico.clienteId, estado: 'ativo', assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_ativa' }],
  });
  const sem = await rodar(['mostrar', PROTOCOLO, '--operador', OPERADOR]);
  const com = await rodar(['mostrar', PROTOCOLO_2, '--operador', OPERADOR]);
  assert.equal(sem.codigo, 0);
  assert.equal(com.codigo, 0);
  assert.match(sem.saida, /servi[cç]o ativo[^\n]*n[ãa]o/i);
  assert.match(com.saida, /servi[cç]o ativo[^\n]*sim/i);
});

test('CIT-101 CA5: auditoria que lança → saída 1, nada impresso, só o code no stderr', TAG, async () => {
  const { clienteId } = await semear();
  const falha = async () => { throw Object.assign(new Error(`${NOME} ${EMAIL} ${TELEFONE}`), { code: 'XX000' }); };
  const { codigo, saida, erro } = await rodar(['mostrar', PROTOCOLO, '--operador', OPERADOR], { auditoria: falha });
  assert.equal(codigo, 1);
  assert.equal(saida, '');
  assert.match(erro, /XX000/);
  semDadoPessoal(erro, 'stderr');
  semDadoPessoal(log.texto(), 'log');
  assert.equal((await auditoriaDe([clienteId], 'dados_titular_consultados')).length, 0);
});

test('CIT-101 CA5: mostrar de protocolo inexistente ou fora do formato → saída 1, sem auditoria nem saída', TAG, async () => {
  const { clienteId } = await semear();
  for (const protocolo of ['EXC-20261214-ZZZZZZZZ', 'EXC-1', 'qualquer-coisa']) {
    const { codigo, saida } = await rodar(['mostrar', protocolo, '--operador', OPERADOR]);
    assert.equal(codigo, 1, protocolo);
    assert.equal(saida, '', protocolo);
  }
  assert.equal((await auditoriaDe([clienteId], 'dados_titular_consultados')).length, 0);
});

test('CIT-101 CA5: mostrar sem --operador ou com operador inválido (com @) → saída 1, sem auditoria nem saída', TAG, async () => {
  const { clienteId } = await semear();
  for (const args of [['mostrar', PROTOCOLO], ['mostrar', PROTOCOLO, '--operador', 'a@b'], ['mostrar', PROTOCOLO, '--operador', EMAIL]]) {
    const { codigo, saida } = await rodar(args);
    assert.equal(codigo, 1, args.join(' '));
    assert.equal(saida, '', args.join(' '));
  }
  assert.equal((await auditoriaDe([clienteId], 'dados_titular_consultados')).length, 0);
});

test('CIT-101 CA5: o log e o stderr de mostrar e recusar não levam e-mail, nome nem telefone', TAG, async () => {
  await semear();
  const falha = async () => { throw new Error(`${NOME} ${EMAIL} ${TELEFONE}`); };
  const erros = [];
  for (const [args, extras] of [
    [['mostrar', PROTOCOLO, '--operador', OPERADOR], {}],
    [['mostrar', PROTOCOLO, '--operador', OPERADOR], { auditoria: falha }],
    [['recusar', PROTOCOLO, '--motivo', 'recusa', '--operador', 'a@b'], {}],
    [['recusar', PROTOCOLO, '--motivo', 'recusa', '--operador', OPERADOR], {}],
    [['recusar', PROTOCOLO, '--motivo', 'recusa', '--operador', OPERADOR], {}],
  ]) {
    erros.push((await rodar(args, extras)).erro);
  }
  semDadoPessoal(log.texto() + erros.join(''), 'log e stderr');
});

// ---- recusar ------------------------------------------------------------------------------

for (const motivo of ['recusa', 'desistencia']) {
  test(`CIT-101 CA5: recusar --motivo ${motivo} → saída 0, aberta vira recusada com decidido_em e decidido_por, 1 auditoria exata`, TAG, async () => {
    const { contaId } = await semear();
    const { codigo, erro } = await rodar(['recusar', PROTOCOLO, '--motivo', motivo, '--operador', OPERADOR]);
    assert.equal(codigo, 0, erro);
    const linha = await linhaDe(PROTOCOLO);
    assert.equal(linha.estado, 'recusada');
    assert.ok(linha.decidido_em instanceof Date);
    assert.equal(linha.decidido_por, OPERADOR);

    const linhas = await auditoriaDe([contaId], 'exclusao_recusada');
    assert.equal(linhas.length, 1);
    assert.equal(linhas[0].autor_tipo, 'equipe');
    assert.equal(linhas[0].autor_id, OPERADOR);
    assert.equal(linhas[0].alvo_tipo, 'conta');
    assert.equal(linhas[0].alvo_id, contaId);
    assert.equal(linhas[0].ip, '127.0.0.1');
    assert.equal(linhas[0].resultado, 'sucesso');
    assert.deepEqual(linhas[0].detalhes, { protocolo: PROTOCOLO, motivo, usuarioSistema: USUARIO });
    semDadoPessoal(linhas[0].texto, 'auditoria');
  });
}

test('CIT-101 CA5: recusar de protocolo inexistente → saída 1, nada gravado', TAG, async () => {
  const { contaId } = await semear();
  const { codigo } = await rodar(['recusar', 'EXC-20261214-ZZZZZZZZ', '--motivo', 'recusa', '--operador', OPERADOR]);
  assert.equal(codigo, 1);
  assert.equal((await linhaDe(PROTOCOLO)).estado, 'aberta');
  assert.equal((await auditoriaDe([contaId], 'exclusao_recusada')).length, 0);
});

test('CIT-101 CA5: recusar de pedido já recusado → saída 2, nada gravado de novo', TAG, async () => {
  const { contaId } = await semear();
  assert.equal((await rodar(['recusar', PROTOCOLO, '--motivo', 'recusa', '--operador', OPERADOR])).codigo, 0);
  const antes = await linhaDe(PROTOCOLO);
  const { codigo } = await rodar(['recusar', PROTOCOLO, '--motivo', 'desistencia', '--operador', 'outra_pessoa']);
  assert.equal(codigo, 2);
  assert.deepEqual(await linhaDe(PROTOCOLO), antes);
  assert.equal((await auditoriaDe([contaId], 'exclusao_recusada')).length, 1);
});

test('CIT-101 CA5: duas recusas concorrentes do mesmo pedido → uma 0 e outra 2, 1 auditoria', TAG, async () => {
  const { contaId } = await semear();
  const codigos = (await Promise.all([
    rodar(['recusar', PROTOCOLO, '--motivo', 'recusa', '--operador', OPERADOR]),
    rodar(['recusar', PROTOCOLO, '--motivo', 'recusa', '--operador', 'outra_pessoa']),
  ])).map((r) => r.codigo).sort();
  assert.deepEqual(codigos, [0, 2]);
  assert.equal((await auditoriaDe([contaId], 'exclusao_recusada')).length, 1);
});

test('CIT-101 CA5: recusar com operador ausente ou com @, sem --motivo ou com motivo fora do vocabulário → saída 1, nada gravado', TAG, async () => {
  const { contaId } = await semear();
  for (const args of [
    ['recusar', PROTOCOLO, '--motivo', 'recusa'],
    ['recusar', PROTOCOLO, '--motivo', 'recusa', '--operador', 'a@b'],
    ['recusar', PROTOCOLO, '--operador', OPERADOR],
    ['recusar', PROTOCOLO, '--motivo', 'outro', '--operador', OPERADOR],
    ['recusar', PROTOCOLO, '--motivo', 'aprovada', '--operador', OPERADOR],
    ['recusar', '--motivo', 'recusa', '--operador', OPERADOR],
  ]) {
    assert.equal((await rodar(args)).codigo, 1, args.join(' '));
  }
  assert.equal((await linhaDe(PROTOCOLO)).estado, 'aberta');
  assert.equal((await auditoriaDe([contaId], 'exclusao_recusada')).length, 0);
});

// ---- aprovar (CIT-382) ---------------------------------------------------------------------

const aprovar = (extras) => rodar(['aprovar', PROTOCOLO, '--operador', OPERADOR], extras);

test('CIT-382 CA1: aprovar → saída 0, aberta vira aprovada com decidido_em e decidido_por, 1 auditoria exata', TAG_382, async () => {
  const { contaId } = await semear();
  const { codigo, erro } = await aprovar();
  assert.equal(codigo, 0, erro);
  const linha = await linhaDe(PROTOCOLO);
  assert.equal(linha.estado, 'aprovada');
  assert.ok(linha.decidido_em instanceof Date);
  assert.equal(linha.decidido_por, OPERADOR);
  const linhas = await auditoriaDe([contaId], 'exclusao_aprovada');
  assert.equal(linhas.length, 1);
  const { texto, ...resto } = linhas[0];
  assert.deepEqual(resto, {
    acao: 'exclusao_aprovada', autor_tipo: 'equipe', autor_id: OPERADOR, alvo_tipo: 'conta', alvo_id: contaId,
    ip: '127.0.0.1', resultado: 'sucesso', detalhes: { protocolo: PROTOCOLO, usuarioSistema: USUARIO },
  });
  semDadoPessoal(texto + erro + log.texto(), 'auditoria, stderr e log');
});

for (const [rotulo, estado] of [['serviço ativo', 'ativo'], ['pedido em aberto', 'aguardando_pagamento']]) {
  test(`CIT-382 CA1: aprovar com ${rotulo} → saída 2, nada alterado`, TAG_382, async () => {
    const { contaId, clienteId } = await semear();
    await semearPedidoPainel(banco.admin, { clienteId, estado, assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_bloqueio' }] });
    const antes = await linhaDe(PROTOCOLO);
    const { codigo, erro } = await aprovar();
    assert.equal(codigo, 2);
    assert.match(erro, new RegExp(rotulo));
    assert.deepEqual(await linhaDe(PROTOCOLO), antes);
    assert.equal((await auditoriaDe([contaId], 'exclusao_aprovada')).length, 0);
  });
}

test('CIT-382 CA1: aprovar protocolo inexistente, já aprovado, recusado ou sem operador válido → saída 1, nada gravado', TAG_382, async () => {
  const { contaId } = await semear();
  for (const args of [
    ['aprovar', 'EXC-20261214-ZZZZZZZZ', '--operador', OPERADOR], ['aprovar', PROTOCOLO],
    ['aprovar', PROTOCOLO, '--operador', 'a@b'], ['aprovar', PROTOCOLO, '--motivo', 'recusa', '--operador', OPERADOR],
  ]) {
    assert.equal((await rodar(args)).codigo, 1, args.join(' '));
  }
  assert.equal((await linhaDe(PROTOCOLO)).estado, 'aberta');
  assert.equal((await aprovar()).codigo, 0);
  const antes = await linhaDe(PROTOCOLO);
  assert.equal((await rodar(['aprovar', PROTOCOLO, '--operador', 'outra_pessoa'])).codigo, 1, 'já aprovado');
  assert.deepEqual(await linhaDe(PROTOCOLO), antes);
  await semear({ email: EMAIL_2, protocolo: PROTOCOLO_2, estado: 'recusada' });
  assert.equal((await rodar(['aprovar', PROTOCOLO_2, '--operador', OPERADOR])).codigo, 1, 'recusado');
  assert.equal((await auditoriaDe([contaId], 'exclusao_aprovada')).length, 1);
});

test('CIT-382 CA1: auditoria que falha no banco → saída 1, a aprovação é desfeita e só o code sai no stderr', TAG_382, async (t) => {
  await semear();
  await banco.admin.query(`CREATE FUNCTION auditoria_falha() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'falha com ${EMAIL}' USING ERRCODE = 'XX000'; END $$`);
  await banco.admin.query('CREATE TRIGGER auditoria_falha BEFORE INSERT ON auditoria FOR EACH ROW EXECUTE FUNCTION auditoria_falha()');
  t.after(() => banco.admin.query('DROP FUNCTION auditoria_falha() CASCADE'));
  const { codigo, erro } = await aprovar();
  assert.equal(codigo, 1);
  assert.match(erro, /XX000/);
  semDadoPessoal(erro, 'stderr');
  assert.equal((await linhaDe(PROTOCOLO)).estado, 'aberta');
});

test('CIT-382 CA1: recusar desfaz a aprovação (saída 0, 1 auditoria exclusao_recusada); executada não é desfeita (saída 2)', TAG_382, async () => {
  const { contaId } = await semear();
  await aprovar();
  const recusar = (protocolo) => rodar(['recusar', protocolo, '--motivo', 'desistencia', '--operador', 'outra_pessoa']);
  assert.equal((await recusar(PROTOCOLO)).codigo, 0);
  const linha = await linhaDe(PROTOCOLO);
  assert.equal(linha.estado, 'recusada');
  assert.equal(linha.decidido_por, 'outra_pessoa');
  assert.equal((await auditoriaDe([contaId], 'exclusao_recusada')).length, 1);

  await semear({ email: EMAIL_2, protocolo: PROTOCOLO_2, estado: 'executada' });
  assert.equal((await recusar(PROTOCOLO_2)).codigo, 2);
  assert.equal((await linhaDe(PROTOCOLO_2)).estado, 'executada');
});

// ---- uso ----------------------------------------------------------------------------------

test('CIT-101 CA5: sem subcomando ou com subcomando desconhecido → saída 1 com o uso', TAG, async () => {
  for (const args of [[], ['qualquer']]) {
    const { codigo, erro } = await rodar(args);
    assert.equal(codigo, 1);
    assert.match(erro, /uso/i);
  }
});
