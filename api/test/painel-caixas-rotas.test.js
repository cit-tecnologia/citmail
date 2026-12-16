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
let exclusao;
let jobs;
let contador = 0;

const recorrente = (pagas, ciclo = 'mensal') => calcularOrcamento({ ciclo, contas: { '5gb': pagas }, addons: {} }).totais.recorrente_ciclo_centavos;

const montar = (habilitado, excluirHabilitado = false) => construirAppTeste({
  sobrescritasConfig: { corsOrigens: [ORIGEM], painelOrigens: [ORIGEM], caixaCriarHabilitado: habilitado, caixaExcluirHabilitado: excluirHabilitado },
  painel: {
    sessoes: ctx.sessoes,
    limitador: ctx.limitador,
    trava: ctx.trava,
    filas: {
      jobs: { add: async (name, data, opts) => { if (jobs.falhar) throw new Error('redis fora'); jobs.lista.push({ name, data, opts }); } },
      alertas: { add: async (name, data, opts) => { jobs.alertas.push({ name, data, opts }); } },
    },
  },
});

before(async () => {
  ctx = criarSessoesTeste();
  await ctx.pronta();
  ligado = await montar(true);
  desligado = await montar(false);
  exclusao = await montar(false, true);
});

after(async () => {
  await ligado?.fechar();
  await desligado?.fechar();
  await exclusao?.fechar();
  await ctx?.fechar();
});

beforeEach(async () => {
  await ctx.limparLimites();
  jobs = { lista: [], alertas: [], falhar: false };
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

// --- CIT-85: excluir ------------------------------------------------------------------------------------------------
// Contrato: prévia `?acao=excluir&caixa=<id>` -> valores ou `bloqueio`; `POST /caixas/:id/exclusao` `{ confirmacao,
// valorEsperado, senhaAtual }` -> 202; recusas 400, 403, 404, 409 `valor_mudou`, 422 `exclusao_bloqueada` com `motivo`.

const TAG85 = { tag: '@CIT-85' };
const clienteExclusao = async (opcoes = {}) => {
  const c = await cliente({ alvo: exclusao, pagas: 3, adicionais: 2, ...opcoes });
  const { rows } = await c.alvo.pool.query('SELECT id, endereco FROM caixa_adicional WHERE cliente_id = $1 ORDER BY endereco', [c.clienteId]);
  return { ...c, caixa: rows[0], outra: rows[1] };
};
const previaExclusao = (c, id = c.caixa.id) => chamar(c, { url: `/api/painel/caixas/previa?acao=excluir&caixa=${id}` });
const excluir = (c, corpo = {}, { id = c.caixa.id, ...opcoes } = {}) => chamar(c, {
  metodo: 'POST', url: `/api/painel/caixas/${id}/exclusao`,
  payload: { confirmacao: c.caixa.endereco, valorEsperado: recorrente(c.pagas - 1), senhaAtual: SENHA, ...corpo }, ...opcoes,
});

async function nadaExcluido(c, resposta, status, corpo) {
  assert.equal(resposta.statusCode, status, resposta.body);
  if (corpo !== undefined) assert.deepEqual(resposta.json(), corpo);
  const { rows } = await c.alvo.pool.query("SELECT count(*)::int AS n FROM caixa_adicional WHERE cliente_id = $1 AND estado <> 'ativa'", [c.clienteId]);
  assert.equal(rows[0].n, 0, 'as caixas seguem ativas');
  assert.equal((await contagens(c)).operacoes, 0);
  assert.equal(jobs.lista.length, 0);
  const eventos = await c.alvo.pool.query("SELECT 1 FROM evento WHERE nome = 'caixa_exclusao_solicitada' AND agregado_id = $1", [c.contaId]);
  assert.equal(eventos.rowCount, 0, 'sem e-mail ao titular');
}

test('CIT-85 CA1: com a flag desligada, prévia e exclusão dão 404 e a lista não traz podeExcluir; com a de criar, só a de criar vale', TAG85, async () => {
  const c = await clienteExclusao({ alvo: desligado });
  assert.equal((await previaExclusao(c)).statusCode, 404);
  await nadaExcluido(c, await excluir(c), 404);
  const d = await clienteExclusao({ alvo: ligado });
  assert.equal((await previaExclusao(d)).statusCode, 400);
  await nadaExcluido(d, await excluir(d), 404);
  for (const x of [c, d]) assert.equal((await chamar(x, { url: '/api/painel/caixas' })).json().podeExcluir, undefined);
});

test('CIT-85 CA1: só com a flag de excluir, a lista traz podeExcluir sem podeCriar, e criar segue 404', TAG85, async () => {
  const c = await clienteExclusao();
  const lista = (await chamar(c, { url: '/api/painel/caixas' })).json();
  assert.deepEqual([lista.podeExcluir, lista.podeCriar], [true, undefined]);
  assert.equal((await criar(c, corpoValido(c))).statusCode, 404);
});

test('CIT-85 CA3: prévia de 5 para 4 contas no mensal: de R$ 47,50 para R$ 40,00', TAG85, async () => {
  const c = await clienteExclusao({ pagas: 5, adicionais: 4 });
  const r = await previaExclusao(c);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), {
    acao: 'excluir', tamanho: '5gb', minimo: 2, ciclo: 'mensal', de: 5, para: 4, mudaValor: true, valorAtualCentavos: 4750, valorNovoCentavos: 4000,
  });
});

for (const [nome, pagas, adicionais, para] of [['pagar 5 e ter 3 leva a 4', 5, 2, 4], ['pagar 3 e ter 2 é permitido', 3, 1, 2]]) {
  test(`CIT-85 CA3: ${nome}`, TAG85, async () => {
    assert.equal((await previaExclusao(await clienteExclusao({ pagas, adicionais }))).json().para, para);
  });
}

test('CIT-85 CA2: 202, caixa excluindo, operação com autor e IP da sessão, job só com o id; a lista mostra excluindo', TAG85, async () => {
  const c = await clienteExclusao();
  const r = await excluir(c, { confirmacao: ` ${c.caixa.endereco.toUpperCase()} ` });
  assert.equal(r.statusCode, 202, r.body);
  assert.deepEqual(r.json(), { estado: 'excluindo' });
  const { rows: [op] } = await c.alvo.pool.query('SELECT *, host(ip) AS ip_texto FROM caixa_operacao WHERE cliente_id = $1', [c.clienteId]);
  assert.deepEqual([op.acao, op.estado, op.caixa_id, op.de, op.para, op.valor_esperado_centavos, op.autor_id], ['excluir', 'pendente', c.caixa.id, 3, 2, recorrente(2), c.contaId]);
  assert.ok(op.ip_texto);
  assert.deepEqual(jobs.lista.map((j) => j.data), [{ operacaoId: op.id }]);
  const { rows: eventos } = await c.alvo.pool.query("SELECT * FROM evento WHERE nome = 'caixa_exclusao_solicitada' AND agregado_id = $1", [c.contaId]);
  assert.equal(eventos.length, 1);
  assert.deepEqual([eventos[0].agregado_tipo, eventos[0].payload], ['conta_titular', { contaId: c.contaId, operacaoId: op.id }]);
  const { caixas } = (await chamar(c, { url: '/api/painel/caixas' })).json();
  assert.equal(caixas.find((x) => x.id === c.caixa.id).estado, 'excluindo');
  assert.equal(caixas.find((x) => x.id === c.outra.id).estado, 'ativa');
});

test('CIT-85 X1: fila fora depois do commit: 202 e a operação fica para o laço', TAG85, async () => {
  const c = await clienteExclusao();
  jobs.falhar = true;
  assert.equal((await excluir(c)).statusCode, 202);
  assert.equal((await contagens(c)).operacoes, 1);
});

test('CIT-85 CA2: valor diferente do esperado: 409 valor_mudou com a prévia, nada gravado', TAG85, async () => {
  const c = await clienteExclusao();
  const r = await excluir(c, { valorEsperado: 1 });
  await nadaExcluido(c, r, 409);
  assert.equal(r.json().erro, 'valor_mudou');
  assert.equal(r.json().previa.valorNovoCentavos, recorrente(2));
});

const BLOQUEIOS = [
  ['minimo_do_tipo', { pagas: 2, adicionais: 1 }, async () => {}],
  ['limite_de_addons', {}, async (c) => {
    const o = calcularOrcamento({ ciclo: 'mensal', contas: { '5gb': 3 }, addons: { grupoEmail: 3 } });
    await c.alvo.pool.query('UPDATE pedido SET itens = $2::jsonb WHERE id = $1', [c.pedidoId, JSON.stringify({ itens: o.itens, avulsos: [] })]);
    await c.alvo.pool.query('UPDATE assinatura SET valor_centavos = $2 WHERE pedido_id = $1', [c.pedidoId, o.totais.recorrente_ciclo_centavos]);
  }],
  ['cobranca_em_ajuste', {}, (c) => c.alvo.pool.query(
    `INSERT INTO assinatura_alteracao (assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos, versao_tabela, autor_tipo, autor_id)
     VALUES ($1, '5gb', 3, 4, 3000, 4000, 'teste', 'cliente', $2)`, [c.assinaturaIds.contas, c.contaId])],
  ['cancelamento_solicitado', { assinatura: 'cancelamento_solicitado' }, async () => {}],
  ['exclusao_indisponivel', { adicionais: 4 }, async () => {}],
];
for (const [motivo, opcoes, preparar] of BLOQUEIOS) {
  test(`CIT-85 CA4: ${motivo}: a prévia traz só o bloqueio e o POST dá 422, sem efeito`, TAG85, async () => {
    const c = await clienteExclusao(opcoes);
    await preparar(c);
    assert.deepEqual((await previaExclusao(c)).json(), { acao: 'excluir', tamanho: '5gb', minimo: 2, bloqueio: motivo });
    await nadaExcluido(c, await excluir(c), 422, { erro: 'exclusao_bloqueada', motivo, minimo: 2 });
  });
}

test('CIT-85 CA4: com outra operação aberta, a 2ª exclusão dá 422 cobranca_em_ajuste', TAG85, async () => {
  const c = await clienteExclusao({ pagas: 5, adicionais: 4 });
  assert.equal((await excluir(c)).statusCode, 202);
  const r = await excluir(c, { confirmacao: c.outra.endereco, valorEsperado: recorrente(4) }, { id: c.outra.id });
  assert.equal(r.statusCode, 422, r.body);
  assert.equal(r.json().motivo, 'cobranca_em_ajuste');
  assert.equal((await contagens(c)).operacoes, 1);
});

test('CIT-85 CA4: dois POSTs paralelos de caixas diferentes: um 202 e um 422, com 1 operação e 1 caixa excluindo', TAG85, async () => {
  const c = await clienteExclusao({ pagas: 5, adicionais: 4 });
  const bloqueio = await c.alvo.pool.connect();
  let respostas;
  try {
    await bloqueio.query('BEGIN; LOCK TABLE caixa_adicional IN SHARE MODE');
    const pedidos = [c.caixa, c.outra].map((x) => excluir(c, { confirmacao: x.endereco }, { id: x.id }).then((r) => r));
    const prazo = Date.now() + 5000;
    while ((await bloqueio.query("SELECT count(*)::int AS n FROM pg_locks WHERE relation = 'caixa_adicional'::regclass AND NOT granted")).rows[0].n < 2) {
      assert.ok(Date.now() < prazo, 'os dois POSTs chegam ao UPDATE');
      await new Promise((resolver) => setTimeout(resolver, 10));
    }
    await bloqueio.query('COMMIT');
    respostas = await Promise.all(pedidos);
  } finally {
    await bloqueio.query('ROLLBACK');
    bloqueio.release();
  }
  assert.deepEqual(respostas.map((r) => r.statusCode).sort(), [202, 422]);
  const { rows } = await c.alvo.pool.query("SELECT count(*)::int AS n FROM caixa_adicional WHERE cliente_id = $1 AND estado = 'excluindo'", [c.clienteId]);
  assert.equal(rows[0].n, 1);
  assert.equal((await contagens(c)).operacoes, 1);
});

test('CIT-85 CA6: caixa de outro cliente: 404 na prévia e na exclusão, sem efeito nos dois', TAG85, async () => {
  const a = await clienteExclusao();
  const b = await clienteExclusao();
  assert.equal((await previaExclusao(a, b.caixa.id)).statusCode, 404);
  const r = await excluir(a, { confirmacao: b.caixa.endereco }, { id: b.caixa.id });
  await nadaExcluido(a, r, 404, { erro: 'caixa_nao_encontrada' });
  await nadaExcluido(b, r, 404);
});

test('CIT-85 CA4: uma linha com o endereço do titular não pode ser excluída', TAG85, async () => {
  const c = await clienteExclusao();
  const titular = `contato@${c.dominio}`;
  await c.alvo.pool.query('UPDATE caixa_adicional SET endereco = $2 WHERE id = $1', [c.caixa.id, titular]);
  const r = await excluir(c, { confirmacao: titular });
  await nadaExcluido(c, r, 422);
  assert.equal(r.json().motivo, 'exclusao_indisponivel');
});

test('CIT-85 CA6: confirmação diferente 400, corpo aberto 400, Origin errado 403, sem sessão 401, sem efeito', TAG85, async () => {
  const c = await clienteExclusao();
  await nadaExcluido(c, await excluir(c, { confirmacao: c.outra.endereco }), 400, { erro: 'confirmacao_invalida' });
  await nadaExcluido(c, await excluir(c, { clienteId: c.clienteId }), 400, { erro: 'dados_invalidos' });
  await nadaExcluido(c, await excluir(c, { senhaAtual: undefined }), 400, { erro: 'dados_invalidos' });
  await nadaExcluido(c, await excluir(c, {}, { id: 'contato' }), 400, { erro: 'dados_invalidos' });
  await nadaExcluido(c, await excluir(c, {}, { origem: 'http://evil.exemplo.com.br' }), 403, { erro: 'origem_recusada' });
  await nadaExcluido(c, await excluir(c, {}, { cookie: null }), 401);
});

test('CIT-85 CA6: senha do painel errada 403; a 6ª tentativa, mesmo certa, 429', TAG85, async () => {
  const c = await clienteExclusao();
  for (let n = 0; n < 5; n += 1) await nadaExcluido(c, await excluir(c, { senhaAtual: 'Senha-errada-456' }), 403, { erro: 'reautenticacao' });
  await nadaExcluido(c, await excluir(c), 429);
});

test('CIT-85 CA6: a 11ª exclusão na janela dá 429', TAG85, async () => {
  const c = await clienteExclusao();
  for (let n = 0; n < 10; n += 1) assert.equal((await excluir(c, { confirmacao: 'x' })).statusCode, 400);
  await nadaExcluido(c, await excluir(c), 429);
});

test('CIT-85 CA5: a lista traz cobrancaEmAjuste com a caixa já fora, e exclusaoFalhou por 24 h na caixa devolvida', TAG85, async () => {
  const c = await clienteExclusao();
  assert.equal((await excluir(c)).statusCode, 202);
  const ler = async () => (await chamar(c, { url: '/api/painel/caixas' })).json();
  await c.alvo.pool.query("UPDATE caixa_operacao SET estado = 'cobranca_pendente' WHERE cliente_id = $1", [c.clienteId]);
  await c.alvo.pool.query("UPDATE caixa_adicional SET estado = 'excluida', encerrada_em = now() WHERE id = $1", [c.caixa.id]);
  const pendente = await ler();
  assert.equal(pendente.cobrancaEmAjuste, true);
  assert.ok(pendente.caixas.every((x) => x.id !== c.caixa.id));
  await c.alvo.pool.query("UPDATE caixa_operacao SET estado = 'falhou', codigo = 'servico_recusou', ip = NULL, concluida_em = now() WHERE cliente_id = $1", [c.clienteId]);
  await c.alvo.pool.query("UPDATE caixa_adicional SET estado = 'ativa', encerrada_em = NULL WHERE id = $1", [c.caixa.id]);
  const falha = await ler();
  assert.equal(falha.cobrancaEmAjuste, undefined);
  assert.equal(falha.caixas.find((x) => x.id === c.caixa.id).exclusaoFalhou, 'servico_recusou');
  await c.alvo.pool.query("UPDATE caixa_operacao SET concluida_em = now() - interval '25 hours' WHERE cliente_id = $1", [c.clienteId]);
  assert.equal((await ler()).caixas.find((x) => x.id === c.caixa.id).exclusaoFalhou, undefined);
});

for (const pagas of [2, 3]) {
  test(`CIT-85 B1: ${pagas} contas pagas e 5 caixas: a divergência vem antes do mínimo, com alerta por conta, um por dia`, TAG85, async () => {
    const c = await clienteExclusao({ pagas, adicionais: 4 });
    assert.equal((await previaExclusao(c)).json().bloqueio, 'exclusao_indisponivel');
    await nadaExcluido(c, await excluir(c), 422, { erro: 'exclusao_bloqueada', motivo: 'exclusao_indisponivel', minimo: 2 });
    assert.equal(jobs.alertas.length, 2);
    assert.equal(new Set(jobs.alertas.map((a) => a.opts.jobId)).size, 1, 'mesmo jobId: a fila guarda um');
    assert.deepEqual(jobs.alertas[0].data, { tipo: 'contas_divergentes', contaId: c.contaId });
  });
}
