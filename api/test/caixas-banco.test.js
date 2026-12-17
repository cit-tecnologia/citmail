// CIT-84 (dados): `caixa_adicional` e `caixa_operacao` (migração 1797300000000), contra banco temporário migrado: índices únicos
// parciais, CHECKs (já com os valores da CIT-85), grants por coluna do papel `<banco>_aplicacao` (sem DELETE) e a guarda do down.
// Só dados fictícios.
//
// SUPOSIÇÕES DE CONTRATO (plano CIT-84, seção Dados; ajustar aqui se a migração gravada divergir):
// - `caixa_adicional (id, cliente_id, pedido_id, endereco, tamanho, estado, criada_em, encerrada_em)`; estado em
//   `criando|ativa|excluindo|excluida|falhou`; tamanho `5gb|25gb|50gb`; índice único de `endereco` só nos estados
//   `criando`, `ativa` e `excluindo`.
// - `caixa_operacao (id, cliente_id, pedido_id, assinatura_id, caixa_id, acao, estado, tipo, de, para,
//   valor_esperado_centavos, post_enviado_em, incerto_em, tentativas, proxima_tentativa_em, alertado_em, codigo, autor_id,
//   ip, request_id, criado_em, concluida_em)`; `acao` em `criar|excluir`; índice único parcial: uma operação aberta
//   (estado fora de `concluida|falhou`) por `cliente_id`.
// - O papel da aplicação tem SELECT, INSERT e UPDATE nas duas tabelas (UPDATE por coluna), nunca DELETE.
// - O down é recusado (P0001) com qualquer linha em qualquer das duas tabelas.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import {
  aplicarMigracoes, criarBancoTemporario, removerBancoTemporario, semearContaPainel, semearPedidoPainel,
} from './auxiliares.js';

const TAG = { tag: '@CIT-84' };
let banco;
let admin;
let app;
let cliente;
let pedidoId;
let sequencia = 0;

before(async () => {
  banco = await criarBancoTemporario();
  await aplicarMigracoes(banco.url);
  admin = new Pool({ connectionString: banco.url, max: 3 });
  app = new Pool({ connectionString: banco.url, max: 3, options: `-c role=${banco.nomeBanco}_aplicacao` });
  cliente = await semearContaPainel(admin, { email: 'caixas-banco@exemplo.com.br', senha: 'Senha-de-teste-123' });
  ({ pedidoId } = await semearPedidoPainel(admin, {
    clienteId: cliente.clienteId,
    dominios: [{ nome: 'caixas-banco.com.br', tipo: 'existente', papel: 'principal' }],
    assinaturas: [{ tipo: 'contas', asaasId: 'sub_stub_banco84' }],
  }));
});

after(async () => {
  await app?.end();
  await admin?.end();
  if (banco) await removerBancoTemporario(banco.nomeBanco);
});

async function limpar() {
  await admin.query('TRUNCATE caixa_operacao, caixa_adicional CASCADE');
}

const FECHADOS = ['concluida', 'falhou'];

// Superusuário: grava o estado e satisfaz os CHECKs de coerência (`encerrada_em` só em `excluida` e `falhou`). O papel da
// aplicação só insere o estado padrão (`estado` fora do GRANT): `comEstado: false`.
async function inserirCaixa(pool, { endereco, estado = 'ativa', tamanho = '5gb', comEstado = true }) {
  const sql = comEstado
    ? `INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho, estado, encerrada_em)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 IN ('excluida', 'falhou') THEN now() END) RETURNING id`
    : 'INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho) VALUES ($1, $2, $3, $4) RETURNING id';
  const parametros = comEstado ? [cliente.clienteId, pedidoId, endereco, tamanho, estado] : [cliente.clienteId, pedidoId, endereco, tamanho];
  return (await pool.query(sql, parametros)).rows[0].id;
}

// `caixa_id` é obrigatório (cria a caixa da operação). Operação fechada: `ip` nulo, `concluida_em` e, em `falhou`, `codigo`.
async function inserirOperacao(pool, { estado = 'pendente', acao = 'criar', tipo = '5gb', de = 1, para = 2, comEstado = true } = {}) {
  sequencia += 1;
  const { rows: [assinatura] } = await admin.query('SELECT id FROM assinatura WHERE pedido_id = $1', [pedidoId]);
  const caixaId = await inserirCaixa(admin, { endereco: `op${sequencia}@caixas-banco.com.br`, estado: 'criando' });
  const colunas = 'cliente_id, pedido_id, assinatura_id, caixa_id, acao, tipo, de, para, valor_esperado_centavos, autor_id, request_id';
  const base = [cliente.clienteId, pedidoId, assinatura.id, caixaId, acao, tipo, de, para, cliente.contaId, `req-banco-${sequencia}`];
  if (!comEstado) {
    return (await pool.query(
      `INSERT INTO caixa_operacao (${colunas}, ip) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 4750, $9, $10, '127.0.0.1') RETURNING id`, base,
    )).rows[0].id;
  }
  const fechada = FECHADOS.includes(estado);
  return (await pool.query(
    `INSERT INTO caixa_operacao (${colunas}, estado, ip, concluida_em, codigo)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 4750, $9, $10, $11, ${fechada ? 'NULL' : "'127.0.0.1'"}, ${fechada ? 'now()' : 'NULL'},
             ${estado === 'falhou' ? "'cobranca_recusada'" : 'NULL'}) RETURNING id`,
    [...base, estado],
  )).rows[0].id;
}

const codigoDe = async (promessa) => {
  try {
    await promessa;
  } catch (erro) {
    return erro.code;
  }
  return null;
};

test('CIT-84 dados: o mesmo endereço em dois estados abertos viola o índice único (23505)', TAG, async () => {
  await limpar();
  await inserirCaixa(admin, { endereco: 'dup@caixas-banco.com.br', estado: 'criando' });
  assert.equal(await codigoDe(inserirCaixa(admin, { endereco: 'dup@caixas-banco.com.br', estado: 'ativa' })), '23505');
  assert.equal(await codigoDe(inserirCaixa(admin, { endereco: 'dup@caixas-banco.com.br', estado: 'excluindo' })), '23505');
});

test('CIT-84 dados: endereço de caixa excluida ou falhou pode ser reaproveitado', TAG, async () => {
  await limpar();
  await inserirCaixa(admin, { endereco: 'reuso@caixas-banco.com.br', estado: 'excluida' });
  await inserirCaixa(admin, { endereco: 'reuso@caixas-banco.com.br', estado: 'falhou' });
  await inserirCaixa(admin, { endereco: 'reuso@caixas-banco.com.br', estado: 'ativa' });
  const { rows } = await admin.query("SELECT count(*)::int AS n FROM caixa_adicional WHERE endereco = 'reuso@caixas-banco.com.br'");
  assert.equal(rows[0].n, 3);
});

test('CIT-84 dados: o CHECK de estado e de tamanho da caixa recusam valor fora da lista (23514)', TAG, async () => {
  await limpar();
  assert.equal(await codigoDe(inserirCaixa(admin, { endereco: 'a@caixas-banco.com.br', estado: 'inventado' })), '23514');
  assert.equal(await codigoDe(inserirCaixa(admin, { endereco: 'b@caixas-banco.com.br', tamanho: '10gb' })), '23514');
});

test('CIT-84 dados: o CHECK da operação aceita as ações e estados da CIT-85 e recusa os desconhecidos', TAG, async () => {
  await limpar();
  await inserirOperacao(admin, { acao: 'excluir', estado: 'concluida', de: 3, para: 2 });
  assert.equal(await codigoDe(inserirOperacao(admin, { acao: 'trocar', estado: 'concluida' })), '23514');
  assert.equal(await codigoDe(inserirOperacao(admin, { estado: 'inventado' })), '23514');
  assert.equal(await codigoDe(inserirOperacao(admin, { de: 3, para: 2 })), '23514', 'criar não reduz a quantidade');
});

test('CIT-84 dados: duas operações abertas do mesmo cliente violam o índice único parcial (23505)', TAG, async () => {
  await limpar();
  await inserirOperacao(admin, { estado: 'cobrando' });
  assert.equal(await codigoDe(inserirOperacao(admin, { estado: 'pendente' })), '23505');
});

test('CIT-84 dados: operação concluida ou falhou não impede uma nova aberta', TAG, async () => {
  await limpar();
  await inserirOperacao(admin, { estado: 'concluida' });
  await inserirOperacao(admin, { estado: 'falhou' });
  await inserirOperacao(admin, { estado: 'pendente' });
  const { rows } = await admin.query('SELECT count(*)::int AS n FROM caixa_operacao');
  assert.equal(rows[0].n, 3);
});

test('CIT-84 dados: o papel da aplicação lê, insere e atualiza, mas não apaga', TAG, async () => {
  await limpar();
  const caixaId = await inserirCaixa(app, { endereco: 'grant@caixas-banco.com.br', comEstado: false });
  const operacaoId = await inserirOperacao(app, { comEstado: false });
  await app.query("UPDATE caixa_adicional SET estado = 'ativa' WHERE id = $1", [caixaId]);
  assert.equal(await codigoDe(inserirCaixa(app, { endereco: 'estado@caixas-banco.com.br', estado: 'ativa' })), '42501', 'INSERT com estado');
  await app.query("UPDATE caixa_operacao SET estado = 'cobrando', tentativas = 1 WHERE id = $1", [operacaoId]);
  assert.equal(await codigoDe(app.query('DELETE FROM caixa_adicional WHERE id = $1', [caixaId])), '42501');
  assert.equal(await codigoDe(app.query('DELETE FROM caixa_operacao WHERE id = $1', [operacaoId])), '42501');
});

test('CIT-84 dados: o papel da aplicação não altera as colunas de identidade da operação (cliente_id, para, valor esperado)', TAG, async () => {
  await limpar();
  const operacaoId = await inserirOperacao(app, { comEstado: false });
  assert.equal(await codigoDe(app.query('UPDATE caixa_operacao SET cliente_id = cliente_id WHERE id = $1', [operacaoId])), '42501');
  assert.equal(await codigoDe(app.query('UPDATE caixa_operacao SET para = 9 WHERE id = $1', [operacaoId])), '42501');
  assert.equal(await codigoDe(app.query('UPDATE caixa_operacao SET valor_esperado_centavos = 1 WHERE id = $1', [operacaoId])), '42501');
});

test('CIT-84 dados: a baixa só cabe numa cobranca_sem_caixa e o papel da aplicação não a grava', TAG, async () => {
  await limpar();
  const operacaoId = await inserirOperacao(admin, { estado: 'falhou' });
  const darBaixa = (pool) => pool.query('UPDATE caixa_operacao SET baixa_em = now() WHERE id = $1', [operacaoId]);
  assert.equal(await codigoDe(darBaixa(admin)), '23514', 'outro código');
  await admin.query("UPDATE caixa_operacao SET codigo = 'cobranca_sem_caixa' WHERE id = $1", [operacaoId]);
  assert.equal(await codigoDe(darBaixa(app)), '42501');
  assert.equal((await darBaixa(admin)).rowCount, 1);
});

// Banco próprio; o pool fecha antes de o banco ser removido (ordem do try/finally).
async function comBancoMigrado(fn) {
  const outro = await criarBancoTemporario();
  let pool;
  try {
    await aplicarMigracoes(outro.url);
    pool = new Pool({ connectionString: outro.url, max: 2 });
    await fn(outro.url, pool);
  } finally {
    await pool?.end();
    await removerBancoTemporario(outro.nomeBanco);
  }
}

test('CIT-84 dados: o down com linha em caixa_adicional é recusado (P0001) e a tabela continua', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    const c = await semearContaPainel(pool, { email: 'down-caixa@exemplo.com.br', senha: 'Senha-de-teste-123' });
    const { pedidoId: p } = await semearPedidoPainel(pool, {
      clienteId: c.clienteId, dominios: [{ nome: 'down-caixa.com.br', tipo: 'existente', papel: 'principal' }],
    });
    await pool.query(
      "INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho, estado) VALUES ($1, $2, 'x@down-caixa.com.br', '5gb', 'ativa')",
      [c.clienteId, p],
    );
    assert.equal(await codigoDe(aplicarMigracoes(url, 'down', 2)), 'P0001');
    assert.equal((await pool.query("SELECT to_regclass('caixa_adicional') AS t")).rows[0].t, 'caixa_adicional');
  });
});

test('CIT-84 dados: o down com as duas tabelas vazias as remove e o up seguinte as recria', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    await aplicarMigracoes(url, 'down', 2);
    const resto = async () => (await pool.query("SELECT to_regclass('caixa_adicional') AS a, to_regclass('caixa_operacao') AS o")).rows[0];
    assert.deepEqual(await resto(), { a: null, o: null });
    await aplicarMigracoes(url, 'up', Infinity);
    assert.deepEqual(await resto(), { a: 'caixa_adicional', o: 'caixa_operacao' });
  });
});

test('CIT-84 dados: a migração estende anonimizar_cliente e o down volta à versão da CIT-382, com dono, search_path e grants iguais', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    const funcao = async () => (await pool.query(
      `SELECT pg_get_functiondef(p.oid) AS texto, p.proowner, p.prosecdef, p.proconfig, p.proacl::text AS acl
         FROM pg_proc p WHERE p.oid = 'public.anonimizar_cliente(uuid)'::regprocedure`,
    )).rows[0];
    const { texto: comCaixas, ...atributos } = await funcao();
    assert.match(comCaixas, /UPDATE public\.caixa_adicional/);
    await aplicarMigracoes(url, 'down', 2);
    const { texto: semCaixas, ...atributosDoDown } = await funcao();
    assert.doesNotMatch(semCaixas, /caixa_/);
    assert.deepEqual(atributosDoDown, atributos);
    // Desce cupom (CIT-100) e exclusao-aprovacao (CIT-382) e sobe só a última: a versão original da função.
    await aplicarMigracoes(url, 'down', 2);
    await aplicarMigracoes(url, 'up', 1);
    const { texto: original, ...atributosOriginais } = await funcao();
    assert.equal(semCaixas, original);
    assert.deepEqual(atributosOriginais, atributos);
  });
});
