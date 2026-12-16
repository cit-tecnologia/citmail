// CIT-84 CA1, CA3, CA5 e CA9: `GET /api/painel/caixas/previa` e `POST /api/painel/caixas`, a lista com `podeCriar` e os estados
// novos. Login real, banco e Redis de teste, fila falsa que captura os jobs. Cada recusa confere que NADA foi gravado (zero linhas
// em `caixa_adicional` e `caixa_operacao`, zero jobs). Só dados fictícios; sem Asaas nem Skymail (a API só calcula e grava).
//
// CONTRATO (README, "Caixas adicionais"): prévia 200 `{ acao, tamanho, ciclo, de, para, mudaValor, valorAtualCentavos,
// valorNovoCentavos, minimoAplicado, minimo }`; POST `{ local, tamanho, valorEsperado, senhaAtual }` -> 202 `{ estado: 'criando' }`;
// recusas 400 `dados_invalidos|nome_reservado`, 403 `reautenticacao`, 409 `caixa_existente|operacao_em_andamento|mais_de_um_pedido|cobranca_bloqueada|valor_mudou`,
// 422 `limite_de_caixas`; flag desligada -> 404; lista com `id`, `podeCriar`, `criacao`.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { calcularOrcamento } from '../src/precos/servico.js';
import { construirAppTeste, criarSessoesTeste, semearContaPainel, semearPedidoPainel } from './auxiliares.js';

const TAG = { tag: '@CIT-84' };
const ORIGEM = 'http://localhost:4200';
const SENHA = 'Senha-de-teste-123';
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /;

let ctx;
let ligado;
let desligado;
let jobs;
let contador = 0;

const recorrente = (pagas, ciclo = 'mensal') => calcularOrcamento({ ciclo, contas: { '5gb': pagas }, addons: {} }).totais.recorrente_ciclo_centavos;

const montar = (habilitado) => construirAppTeste({
  sobrescritasConfig: { corsOrigens: [ORIGEM], painelOrigens: [ORIGEM], caixaCriarHabilitado: habilitado },
  painel: {
    sessoes: ctx.sessoes,
    limitador: ctx.limitador,
    trava: ctx.trava,
    filas: {
      jobs: { add: async (name, data, opts) => { if (jobs.falhar) throw new Error('redis fora'); jobs.lista.push({ name, data, opts }); } },
      alertas: { add: async () => {} },
    },
  },
});

before(async () => {
  ctx = criarSessoesTeste();
  await ctx.pronta();
  ligado = await montar(true);
  desligado = await montar(false);
});

after(async () => {
  await ligado?.fechar();
  await desligado?.fechar();
  await ctx?.fechar();
});

beforeEach(async () => {
  await ctx.limparLimites();
  jobs = { lista: [], falhar: false };
});

/** Cliente com sessão e `pagas` contas de 5 GB num pedido ativo (domínio principal), mais `adicionais` caixas `ativa`. */
async function cliente({ alvo = ligado, pagas = 2, adicionais = 0, assinatura = 'ativa', ciclo = 'mensal', pedidos = 1 } = {}) {
  contador += 1;
  const email = `rotas-caixa-${contador}@exemplo.com.br`;
  const conta = await semearContaPainel(alvo.pool, { email, senha: SENHA });
  const login = await alvo.app.inject({ method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM }, payload: { email, senha: SENHA } });
  assert.equal(login.statusCode, 204, login.body);
  const orcamento = calcularOrcamento({ ciclo, contas: { '5gb': pagas }, addons: {} });
  const dominio = `rotas-caixa-${contador}.com.br`;
  let pedido;
  for (let i = 0; i < pedidos; i += 1) {
    pedido = await semearPedidoPainel(alvo.pool, {
      clienteId: conta.clienteId, ciclo, itens: { itens: orcamento.itens, avulsos: [] },
      dominios: [{ nome: i === 0 ? dominio : `outro-${contador}.com.br`, tipo: 'existente', papel: 'principal' }],
      assinaturas: [{ tipo: 'contas', asaasId: `sub_stub_rotas${contador}_${i}`, estado: assinatura, valorCentavos: recorrente(pagas, ciclo) }],
    });
  }
  for (let i = 1; i <= adicionais; i += 1) {
    await alvo.pool.query(
      "INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho, estado) VALUES ($1, $2, $3, '5gb', 'ativa')",
      [conta.clienteId, pedido.pedidoId, `extra${i}@${dominio}`],
    );
  }
  return { ...conta, ...pedido, dominio, cookie: COOKIE.exec(login.headers['set-cookie'])[1], alvo, pagas };
}

const chamar = (c, { metodo = 'GET', url, payload, origem = ORIGEM, cookie = c.cookie } = {}) => c.alvo.app.inject({
  method: metodo, url, headers: origem ? { origin: origem } : {}, ...(cookie ? { cookies: { '__Host-citmail_sessao': cookie } } : {}), payload,
});
const previa = (c, tamanho = '5gb') => chamar(c, { url: `/api/painel/caixas/previa?acao=criar&tamanho=${tamanho}` });
const criar = (c, corpo, opcoes = {}) => chamar(c, { metodo: 'POST', url: '/api/painel/caixas', payload: corpo, ...opcoes });
const corpoValido = (c, extras = {}) => ({ local: 'financeiro', tamanho: '5gb', valorEsperado: recorrente(c.pagas + (extras.mais ?? 0)), senhaAtual: SENHA, ...extras.corpo });

const contagens = async (c) => (await c.alvo.pool.query(
  `SELECT (SELECT count(*)::int FROM caixa_adicional WHERE cliente_id = $1 AND estado = 'criando') AS criando,
          (SELECT count(*)::int FROM caixa_operacao WHERE cliente_id = $1) AS operacoes`, [c.clienteId],
)).rows[0];

/** A recusa não grava nada nem enfileira. */
async function semEfeito(c, resposta, status, corpo) {
  assert.equal(resposta.statusCode, status, resposta.body);
  if (corpo !== undefined) assert.deepEqual(resposta.json(), corpo);
  assert.deepEqual(await contagens(c), { criando: 0, operacoes: 0 });
  assert.equal(jobs.lista.length, 0);
}

// --- CA1: flag -----------------------------------------------------------------------------------------------------

test('CIT-84 CA1: com a flag desligada, a prévia e a criação respondem 404 e nada é gravado', TAG, async () => {
  const c = await cliente({ alvo: desligado });
  assert.equal((await previa(c)).statusCode, 404);
  assert.equal((await criar(c, corpoValido(c))).statusCode, 404);
  assert.deepEqual(await contagens(c), { criando: 0, operacoes: 0 });
});

test('CIT-84 CA1: com a flag desligada, a lista não traz podeCriar nem criacao', TAG, async () => {
  const c = await cliente({ alvo: desligado });
  const corpo = (await chamar(c, { url: '/api/painel/caixas' })).json();
  assert.equal(corpo.podeCriar, undefined);
  assert.equal(corpo.criacao, undefined);
});

test('CIT-84 CA1: com a flag ligada, a lista traz podeCriar e os preços unitários do ciclo (R$ 10,00 no mensal, R$ 8,00 no anual)', TAG, async () => {
  const mensal = (await chamar(await cliente(), { url: '/api/painel/caixas' })).json();
  assert.equal(mensal.podeCriar, true);
  assert.equal(mensal.criacao.ciclo, 'mensal');
  assert.equal(mensal.criacao.precos['5gb'], 1000);
  const anual = (await chamar(await cliente({ ciclo: 'anual' }), { url: '/api/painel/caixas' })).json();
  assert.equal(anual.criacao.precos['5gb'], 800);
});

// --- CA2: prévia --------------------------------------------------------------------------------------------------

test('CIT-84 CA2: prévia de licença a nomear (2 x 5 GB pagas, só o titular): de = para, sem mudança de valor', TAG, async () => {
  const c = await cliente({ pagas: 2 });
  const r = await previa(c);
  assert.equal(r.statusCode, 200, r.body);
  const corpo = r.json();
  assert.equal(corpo.de, 2);
  assert.equal(corpo.para, 2);
  assert.equal(corpo.mudaValor, false);
  assert.equal(corpo.valorNovoCentavos, corpo.valorAtualCentavos);
});

test('CIT-84 CA2: prévia de 4 para 5 contas de 5 GB no mensal: de R$ 40,00 para R$ 47,50', TAG, async () => {
  const c = await cliente({ pagas: 4, adicionais: 3 });
  const corpo = (await previa(c)).json();
  assert.equal(corpo.para, 5);
  assert.equal(corpo.valorAtualCentavos, 4000);
  assert.equal(corpo.valorNovoCentavos, 4750);
  assert.equal(corpo.ciclo, 'mensal');
});

test('CIT-84 CA2: prévia da 1ª caixa de 5 GB de quem só tem 25 GB cobra 2 e informa o mínimo', TAG, async () => {
  const c = await cliente({ pagas: 2 });
  const so25 = calcularOrcamento({ ciclo: 'mensal', contas: { '25gb': 1 }, addons: {} });
  await c.alvo.pool.query('UPDATE pedido SET itens = $2::jsonb WHERE id = $1', [c.pedidoId, JSON.stringify({ itens: so25.itens, avulsos: [] })]);
  await c.alvo.pool.query('UPDATE assinatura SET valor_centavos = $2 WHERE pedido_id = $1', [c.pedidoId, so25.totais.recorrente_ciclo_centavos]);
  const corpo = (await previa(c, '5gb')).json();
  assert.equal(corpo.para, 2);
  assert.equal(corpo.minimoAplicado, true);
  assert.equal(corpo.minimo, 2);
});

// --- CA3 e CA4: criação -------------------------------------------------------------------------------------------

test('CIT-84 CA4: POST válido responde 202 criando, grava a caixa e a operação (autor e IP da sessão) e enfileira só o operacaoId', TAG, async () => {
  const c = await cliente({ pagas: 2, adicionais: 1 });
  const r = await criar(c, corpoValido(c, { mais: 1 }));
  assert.equal(r.statusCode, 202, r.body);
  assert.deepEqual(r.json(), { estado: 'criando' });
  const { rows: [op] } = await c.alvo.pool.query('SELECT *, host(ip) AS ip_texto FROM caixa_operacao WHERE cliente_id = $1', [c.clienteId]);
  assert.equal(op.estado, 'pendente');
  assert.equal(op.de, 2);
  assert.equal(op.para, 3);
  assert.equal(op.valor_esperado_centavos, recorrente(3));
  assert.equal(op.autor_id, c.contaId);
  assert.ok(op.ip_texto);
  const { rows: [caixa] } = await c.alvo.pool.query('SELECT * FROM caixa_adicional WHERE id = $1', [op.caixa_id]);
  assert.equal(caixa.estado, 'criando');
  assert.equal(caixa.endereco, `financeiro@${c.dominio}`);
  assert.equal(jobs.lista.length, 1);
  assert.deepEqual(jobs.lista[0].data, { operacaoId: op.id });
});

test('CIT-84 F1: fila fora depois do commit: a resposta segue 202 e a operação fica pendente para o laço', TAG, async () => {
  const c = await cliente({ pagas: 2 });
  jobs.falhar = true;
  const r = await criar(c, corpoValido(c));
  assert.equal(r.statusCode, 202, r.body);
  const { rows } = await c.alvo.pool.query("SELECT estado FROM caixa_operacao WHERE cliente_id = $1", [c.clienteId]);
  assert.deepEqual(rows, [{ estado: 'pendente' }]);
});

test('CIT-84 CA3: valor esperado diferente do recalculado: 409 valor_mudou com a nova prévia e nada gravado', TAG, async () => {
  const c = await cliente({ pagas: 2, adicionais: 1 });
  const r = await criar(c, corpoValido(c, { corpo: { valorEsperado: recorrente(2) } }));
  await semEfeito(c, r, 409);
  assert.equal(r.json().erro, 'valor_mudou');
  assert.equal(r.json().previa.valorNovoCentavos, recorrente(3));
  assert.equal(r.json().previa.para, 3);
});

// --- CA5: recusas sem efeito ----------------------------------------------------------------------------------------

for (const [nome, local] of [['maiúscula', 'Financeiro'], ['começa com hífen', '-x'], ['arroba', 'a@b'], ['pontos seguidos', 'a..b'], ['vazio', ''], ['espaço', 'a b'], ['65 caracteres', 'a'.repeat(65)]]) {
  test(`CIT-84 CA5: local inválido (${nome}) → 400 dados_invalidos, nada gravado`, TAG, async () => {
    const c = await cliente();
    await semEfeito(c, await criar(c, corpoValido(c, { corpo: { local } })), 400);
  });
}

for (const campo of ['clienteId', 'quantidade', 'autor']) {
  test(`CIT-84 CA5/CA9: corpo com o campo a mais ${campo} → 400 dados_invalidos, nada gravado`, TAG, async () => {
    const c = await cliente();
    await semEfeito(c, await criar(c, { ...corpoValido(c), [campo]: campo === 'quantidade' ? 9 : c.clienteId }), 400);
  });
}

for (const local of ['admin', 'administrator', 'postmaster', 'hostmaster', 'webmaster', 'abuse']) {
  test(`CIT-84 CA5: local reservado (${local}) → 400 nome_reservado, nada gravado`, TAG, async () => {
    const c = await cliente();
    await semEfeito(c, await criar(c, corpoValido(c, { corpo: { local } })), 400, { erro: 'nome_reservado' });
  });
}

test('CIT-84: senha do painel errada → 403 reautenticacao, nada gravado; 5 falhas bloqueiam até a senha certa; o acerto zera', TAG, async () => {
  const c = await cliente();
  const errar = () => criar(c, corpoValido(c, { corpo: { senhaAtual: 'Senha-errada-456' } }));
  for (let n = 0; n < 5; n += 1) await semEfeito(c, await errar(), 403, { erro: 'reautenticacao' });
  const bloqueada = await criar(c, corpoValido(c));
  await semEfeito(c, bloqueada, 429);
  assert.equal(bloqueada.headers['retry-after'], String(bloqueada.json().esperaSegundos));
  // A contagem é a da troca de senha da caixa (CIT-82).
  await ctx.limitador.limpar('senhaCaixaReautenticacao', 'conta', c.contaId);
  await ctx.limitador.limpar('caixaCriar', 'conta', c.contaId);
  for (let n = 0; n < 4; n += 1) assert.equal((await errar()).statusCode, 403);
  assert.equal((await criar(c, corpoValido(c))).statusCode, 202, 'a 5ª tentativa, certa, passa');
  assert.equal((await errar()).statusCode, 403, 'e zera a contagem');
});

test('CIT-84: sem senhaAtual → 400 dados_invalidos, nada gravado', TAG, async () => {
  const c = await cliente();
  const { senhaAtual: _senha, ...semSenha } = corpoValido(c);
  await semEfeito(c, await criar(c, semSenha), 400);
});

test('CIT-84 CA5: local contato (o titular) → 409 caixa_existente, nada gravado', TAG, async () => {
  const c = await cliente();
  await semEfeito(c, await criar(c, corpoValido(c, { corpo: { local: 'contato' } })), 409, { erro: 'caixa_existente' });
});

test('CIT-84 CA5: endereço de uma caixa adicional já existente → 409 caixa_existente, sem 2ª operação', TAG, async () => {
  const c = await cliente({ pagas: 2, adicionais: 1 });
  const r = await criar(c, corpoValido(c, { corpo: { local: 'extra1' } }));
  assert.equal(r.statusCode, 409, r.body);
  assert.deepEqual(r.json(), { erro: 'caixa_existente' });
  assert.equal((await contagens(c)).operacoes, 0);
  assert.equal(jobs.lista.length, 0);
});

test('CIT-84 CA5: operação já aberta → 409 operacao_em_andamento, sem 2ª operação', TAG, async () => {
  const c = await cliente({ pagas: 2 });
  assert.equal((await criar(c, corpoValido(c))).statusCode, 202);
  const r = await criar(c, corpoValido(c, { corpo: { local: 'segunda' } }));
  assert.equal(r.statusCode, 409);
  assert.deepEqual(r.json(), { erro: 'operacao_em_andamento' });
  assert.equal((await contagens(c)).operacoes, 1);
  assert.equal(jobs.lista.length, 1);
});

test('CIT-84 CA5: dois POSTs paralelos → um 202 e o outro 409 operacao_em_andamento pelo índice único, com 1 operação', TAG, async () => {
  const c = await cliente({ pagas: 2 });
  // O bloqueio segura os dois no 1º INSERT, depois de avaliarem sem operação aberta: só o índice decide.
  const bloqueio = await c.alvo.pool.connect();
  let respostas;
  try {
    await bloqueio.query('BEGIN; LOCK TABLE caixa_adicional IN SHARE MODE');
    const pedidos = ['um', 'dois'].map((local) => criar(c, corpoValido(c, { corpo: { local } })).then((r) => r));
    const esperando = async () => (await bloqueio.query(
      "SELECT count(*)::int AS n FROM pg_locks WHERE relation = 'caixa_adicional'::regclass AND NOT granted",
    )).rows[0].n;
    const prazo = Date.now() + 5000;
    while (await esperando() < 2) {
      assert.ok(Date.now() < prazo, 'os dois POSTs chegam ao INSERT');
      await new Promise((resolver) => setTimeout(resolver, 10));
    }
    await bloqueio.query('COMMIT');
    respostas = await Promise.all(pedidos);
  } finally {
    await bloqueio.query('ROLLBACK');
    bloqueio.release();
  }
  assert.deepEqual(respostas.map((r) => r.statusCode).sort(), [202, 409]);
  assert.deepEqual(respostas.find((r) => r.statusCode === 409).json(), { erro: 'operacao_em_andamento' });
  assert.deepEqual(await contagens(c), { criando: 1, operacoes: 1 });
  assert.equal(jobs.lista.length, 1);
});

test('CIT-84 CA5: 2 pedidos ativos → 409 mais_de_um_pedido, nada gravado', TAG, async () => {
  const c = await cliente({ pedidos: 2 });
  await semEfeito(c, await criar(c, corpoValido(c)), 409, { erro: 'mais_de_um_pedido' });
});

test('CIT-84 CA5: cancelamento solicitado na assinatura → 409 cobranca_bloqueada, nada gravado', TAG, async () => {
  const c = await cliente({ assinatura: 'cancelamento_solicitado' });
  await semEfeito(c, await criar(c, corpoValido(c)), 409, { erro: 'cobranca_bloqueada' });
});

test('CIT-84 CA5: 20 caixas na conta (titular e 19 adicionais) → 422 limite_de_caixas, nada gravado', TAG, async () => {
  const c = await cliente({ pagas: 2, adicionais: 19 });
  await semEfeito(c, await criar(c, corpoValido(c, { mais: 1 })), 422, { erro: 'limite_de_caixas' });
});

test('CIT-84 CA5: caixas de pedido que não está ativo não contam no teto de 20', TAG, async () => {
  const c = await cliente({ pagas: 2, adicionais: 1 });
  const antigo = await semearPedidoPainel(c.alvo.pool, {
    clienteId: c.clienteId, dominios: [{ nome: `antigo-${contador}.com.br`, tipo: 'existente', papel: 'principal' }],
  });
  await c.alvo.pool.query("UPDATE pedido SET estado = 'expirado' WHERE id = $1", [antigo.pedidoId]);
  await c.alvo.pool.query(
    `INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho, estado)
     SELECT $1, $2, 'antiga' || n || $3, '5gb', 'ativa' FROM generate_series(1, 18) n`,
    [c.clienteId, antigo.pedidoId, `@antigo-${contador}.com.br`],
  );
  const r = await criar(c, corpoValido(c, { mais: 1 }));
  assert.equal(r.statusCode, 202, r.body);
});

// --- CA9: posse, origem, limites ------------------------------------------------------------------------------------

test('CIT-84 CA9: Origin errado → 403 e nada gravado', TAG, async () => {
  const c = await cliente();
  await semEfeito(c, await criar(c, corpoValido(c), { origem: 'http://evil.exemplo.com.br' }), 403);
});

test('CIT-84 CA9: sem sessão → 401 na prévia e na criação', TAG, async () => {
  const c = await cliente();
  assert.equal((await chamar(c, { url: '/api/painel/caixas/previa?acao=criar&tamanho=5gb', cookie: null })).statusCode, 401);
  assert.equal((await criar(c, corpoValido(c), { cookie: null })).statusCode, 401);
});

test('CIT-84 CA9: um cliente não enxerga nem toca a operação de outro (cada um só vê as suas)', TAG, async () => {
  const a = await cliente({ pagas: 2 });
  const b = await cliente({ pagas: 2 });
  assert.equal((await criar(a, corpoValido(a))).statusCode, 202);
  assert.deepEqual(await contagens(b), { criando: 0, operacoes: 0 });
  const lista = (await chamar(b, { url: '/api/painel/caixas' })).json();
  assert.ok(lista.caixas.every((x) => !x.endereco.startsWith('financeiro@')));
  assert.equal((await criar(b, corpoValido(b))).statusCode, 202, 'B cria a mesma local no domínio dele');
});

test('CIT-84 CA9: a 11ª criação na janela é limitada por conta (429), a prévia aguenta 60', TAG, async () => {
  const c = await cliente();
  for (let i = 0; i < 10; i += 1) assert.equal((await criar(c, corpoValido(c, { corpo: { local: 'contato' } }))).statusCode, 409);
  assert.equal((await criar(c, corpoValido(c, { corpo: { local: 'contato' } }))).statusCode, 429);
  const p = await cliente();
  for (let i = 0; i < 60; i += 1) assert.equal((await previa(p)).statusCode, 200);
  assert.equal((await previa(p)).statusCode, 429);
});

// --- CA4: lista ---------------------------------------------------------------------------------------------------

test('CIT-84 CA4: depois do 202, a lista mostra a caixa criando com id; a falha das últimas 24 h aparece como nao_criada com o motivo', TAG, async () => {
  const c = await cliente({ pagas: 2 });
  assert.equal((await criar(c, corpoValido(c))).statusCode, 202);
  const criando = (await chamar(c, { url: '/api/painel/caixas' })).json().caixas.find((x) => x.endereco === `financeiro@${c.dominio}`);
  assert.equal(criando.estado, 'criando');
  assert.ok(criando.id);
  await c.alvo.pool.query(
    `UPDATE caixa_operacao SET estado = 'falhou', codigo = 'sem_licenca', ip = NULL, concluida_em = now() WHERE cliente_id = $1`, [c.clienteId],
  );
  await c.alvo.pool.query("UPDATE caixa_adicional SET estado = 'falhou', encerrada_em = now() WHERE cliente_id = $1", [c.clienteId]);
  const falha = (await chamar(c, { url: '/api/painel/caixas' })).json().caixas.find((x) => x.estado === 'nao_criada');
  assert.equal(falha.motivo, 'sem_licenca');
});

test('CIT-84 CA4: a falha com mais de 24 h não aparece na lista', TAG, async () => {
  const c = await cliente({ pagas: 2 });
  assert.equal((await criar(c, corpoValido(c))).statusCode, 202);
  await c.alvo.pool.query(
    `UPDATE caixa_operacao SET estado = 'falhou', codigo = 'sem_licenca', ip = NULL, concluida_em = now() - interval '25 hours' WHERE cliente_id = $1`, [c.clienteId],
  );
  await c.alvo.pool.query("UPDATE caixa_adicional SET estado = 'falhou', encerrada_em = now() - interval '25 hours' WHERE cliente_id = $1", [c.clienteId]);
  const lista = (await chamar(c, { url: '/api/painel/caixas' })).json().caixas;
  assert.ok(lista.every((x) => x.estado !== 'nao_criada'));
});
