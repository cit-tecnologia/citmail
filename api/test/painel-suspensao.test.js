// #355: modo restrito do painel para conta suspensa por inadimplência (ADR 0018). Login e sessão em modo
// restrito, 403 `conta_suspensa` fora da allowlist (sem limitador nem Asaas), motivo NULL fora (401), volta ao
// modo completo pela reativação e `GET /api/painel/suspensao`. Postgres e Redis de teste; Asaas espião; só
// dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { construirAppTeste, criarSessoesTeste, semearContaPainel, semearPedidoPainel, semearSolicitacao } from './auxiliares.js';
import { registrarAuditoria } from '../src/auditoria/servico.js';
import { ErroAsaas } from '../src/asaas/cliente.js';
import { reativarConta } from '../src/inadimplencia/repositorio.js';
import { emitirToken } from '../src/senhas/servico.js';

const TAG = { tag: '@CIT-355' };
const ORIGEM_PAINEL = 'http://localhost:4200';
const SENHA = 'Senha-de-teste-123';
const NOME_COOKIE = '__Host-citmail_sessao';
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /;
const URL_SANDBOX = 'https://sandbox.asaas.com/i/abc123';
const URL_PRODUCAO = 'https://www.asaas.com/i/abc123';

// Asaas espião: `pagamentos[id]` é o pagamento devolvido, um `ErroAsaas` (lançado) ou `'pendurar'` (só termina
// pelo abort do prazo comum).
const espiao = { chamadas: [], pagamentos: {} };
const asaas = {
  async buscarPagamento(id, { signal } = {}) {
    espiao.chamadas.push(id);
    const resposta = espiao.pagamentos[id];
    if (resposta === 'pendurar') {
      return new Promise((_, rejeitar) => signal.addEventListener('abort', () => rejeitar(new ErroAsaas('timeout')), { once: true }));
    }
    if (resposta instanceof Error) throw resposta;
    if (!resposta) throw new ErroAsaas('nao_encontrado', 404);
    return { id, subscription: null, dueDate: null, externalReference: null, ...resposta };
  },
};

// Limitador espião: delega ao de teste e conta o consumo por rota.
const consumos = new Map();
let ctx;
let teste;
let contador = 0;
const rotasRegistradas = new Set(); // `MÉTODO /caminho` de todas as rotas `/api/*` do app (hook `onRoute`)

before(async () => {
  ctx = criarSessoesTeste();
  await ctx.pronta();
  const limitador = {
    ...ctx.limitador,
    pronto: () => ctx.limitador.pronto(),
    async consumir(regras) {
      for (const { rota } of regras) consumos.set(rota, (consumos.get(rota) ?? 0) + 1);
      return ctx.limitador.consumir(regras);
    },
  };
  teste = await construirAppTeste({
    sobrescritasConfig: {
      corsOrigens: [ORIGEM_PAINEL], painelOrigens: [ORIGEM_PAINEL], asaasBaseUrl: 'https://api-sandbox.asaas.com/v3',
      // CA4: todas as flags que registram rotas `/api/*`, para a enumeração ver o app inteiro.
      painelHabilitado: true, dominiosHabilitado: true, pedidosHabilitado: true, webhookAsaasHabilitado: true,
      dnsVerificacaoHabilitado: true,
    },
    asaas,
    painel: {
      sessoes: ctx.sessoes, limitador, trava: ctx.trava, faturaTimeoutMs: 300,
      auditoria: (dados) => registrarAuditoria(teste.pool, dados),
    },
  });
  // Antes do `ready`: as rotas dos plugins só são registradas depois e herdam este hook.
  teste.app.addHook('onRoute', (rota) => {
    for (const metodo of [rota.method].flat()) {
      if (metodo === 'HEAD' || metodo === 'OPTIONS') continue; // HEAD automático dos GET; preflight do CORS
      if (rota.url.startsWith('/api/')) rotasRegistradas.add(`${metodo} ${rota.url}`);
    }
  });
  await teste.app.ready();
});

after(async () => {
  await teste?.fechar();
  await ctx?.fechar();
});

beforeEach(async () => {
  await ctx.limparLimites();
  consumos.clear();
  espiao.chamadas = [];
  espiao.pagamentos = {};
});

async function novaConta({ suspensa = true, motivo = 'inadimplencia' } = {}) {
  const email = `titular${contador++}@exemplo.com.br`;
  const conta = await semearContaPainel(teste.pool, { email, senha: SENHA });
  if (suspensa) await suspender(conta.contaId, motivo);
  return { ...conta, email };
}

function suspender(contaId, motivo = 'inadimplencia') {
  return teste.pool.query(
    `UPDATE conta_titular SET estado = 'suspensa', suspensa_em = CASE WHEN $2::text IS NULL THEN NULL ELSE date_trunc('milliseconds', now()) END,
            motivo_suspensao = $2 WHERE id = $1`,
    [contaId, motivo],
  );
}

function login(email, senha = SENHA) {
  return teste.app.inject({ method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM_PAINEL }, payload: { email, senha } });
}

async function entrar(email) {
  const resposta = await login(email);
  assert.equal(resposta.statusCode, 204);
  return COOKIE.exec(resposta.headers['set-cookie'])[1];
}

const get = (url, id) => teste.app.inject({ method: 'GET', url, cookies: { [NOME_COOKIE]: id } });
const postSenha = (url, id, payload) => teste.app.inject({ method: 'POST', url, headers: { origin: ORIGEM_PAINEL }, payload });
const post = (url, id, payload) => teste.app.inject({ method: 'POST', url, headers: { origin: ORIGEM_PAINEL }, cookies: { [NOME_COOKIE]: id }, payload });

// Pendências abertas da conta: `[{ cobranca, tipo, vencimento }]`, numa assinatura de cada tipo de um pedido ativo.
async function semearPendencias(conta, pendencias) {
  const n = contador++;
  const { assinaturaIds } = await semearPedidoPainel(teste.pool, {
    clienteId: conta.clienteId,
    assinaturas: [{ tipo: 'contas', asaasId: `sub_c${n}` }, { tipo: 'dominios', asaasId: `sub_d${n}` }],
  });
  for (const { cobranca, tipo = 'contas', vencimento } of pendencias) {
    await teste.pool.query(
      `INSERT INTO inadimplencia_cobranca (cobranca_asaas_id, assinatura_id, conta_titular_id, tipo, vencimento)
       VALUES ($1, $2, $3, $4, $5::date)`,
      [cobranca, assinaturaIds[tipo], conta.contaId, tipo, vencimento],
    );
  }
}

test('CIT-355 CA1: conta suspensa por inadimplência entra em modo restrito, auditado; ativa → completo; senha errada → 401', TAG, async () => {
  const suspensa = await novaConta();
  const id = await entrar(suspensa.email);
  const sessao = await get('/api/painel/sessao', id);
  assert.equal(sessao.statusCode, 200);
  assert.deepEqual(sessao.json(), { email: suspensa.email, modo: 'restrito' });
  assert.equal(sessao.headers['cache-control'], 'no-store');
  const { rows } = await teste.pool.query(
    "SELECT detalhes FROM auditoria WHERE acao = 'login' AND resultado = 'sucesso' AND alvo_id = $1", [suspensa.contaId],
  );
  assert.deepEqual(rows.map((r) => r.detalhes), [{ modo: 'restrito' }]);

  const errada = await login(suspensa.email, 'senha-errada');
  assert.equal(errada.statusCode, 401);
  assert.equal(errada.body, '{"erro":"credenciais_invalidas"}');

  const ativa = await novaConta({ suspensa: false });
  assert.deepEqual((await get('/api/painel/sessao', await entrar(ativa.email))).json(), { email: ativa.email, modo: 'completo' });
});

test('CIT-355 CA4: suspensa sem motivo (NULL) → login 401; sessão existente → 401 e apagada', TAG, async () => {
  const conta = await novaConta({ suspensa: false });
  const id = await entrar(conta.email);
  await suspender(conta.contaId, null);
  const resposta = await get('/api/painel/sessao', id);
  assert.equal(resposta.statusCode, 401);
  assert.equal(resposta.body, '{"erro":"sem_sessao"}');
  await teste.pool.query("UPDATE conta_titular SET estado = 'ativa' WHERE id = $1", [conta.contaId]);
  assert.equal((await get('/api/painel/sessao', id)).statusCode, 401, 'sessão apagada');
  await suspender(conta.contaId, null);
  assert.equal((await login(conta.email)).statusCode, 401);
});

test('CIT-355 CA4: fora da allowlist, a sessão da conta suspensa recebe 403 conta_suspensa, sem limitador nem Asaas; logout 204', TAG, async () => {
  const conta = await novaConta();
  const id = await entrar(conta.email);
  consumos.clear();
  const rotas = [
    ['GET', '/api/painel/resumo'], ['GET', '/api/painel/faturas'], ['GET', '/api/painel/dados'],
    ['GET', '/api/painel/caixas'], ['GET', '/api/painel/cancelamento'],
    ['POST', '/api/painel/dados', { nome: 'Titular Ficticio', telefone: '11999990000' }],
    ['POST', '/api/painel/cancelamento', { motivo: 'preco' }],
  ];
  for (const [metodo, url, corpo] of rotas) {
    const resposta = metodo === 'GET' ? await get(url, id) : await post(url, id, corpo);
    assert.equal(resposta.statusCode, 403, `${metodo} ${url}`);
    assert.equal(resposta.body, '{"erro":"conta_suspensa"}', `${metodo} ${url}`);
    assert.equal(resposta.headers['cache-control'], 'no-store');
  }
  assert.deepEqual([...consumos.entries()], [], 'nenhum consumo do limitador');
  assert.deepEqual(espiao.chamadas, [], 'nenhuma chamada ao Asaas');
  assert.equal((await get('/api/painel/sessao', id)).statusCode, 200, 'sessão mantida');

  // Controle positivo: a rota da allowlist consome uma vaga de `suspensao`.
  assert.equal((await get('/api/painel/suspensao', id)).statusCode, 200);
  assert.deepEqual([...consumos.entries()], [['suspensao', 1]]);

  const logout = await post('/api/painel/logout', id, {});
  assert.equal(logout.statusCode, 204);
});

test('CIT-355 CA3: suspensa no meio da sessão → 403 e /sessao restrito; reativada pelo CAS do job → a mesma sessão volta ao completo', TAG, async () => {
  const conta = await novaConta({ suspensa: false });
  const id = await entrar(conta.email);
  assert.equal((await get('/api/painel/resumo', id)).statusCode, 200);
  await suspender(conta.contaId);
  assert.equal((await get('/api/painel/resumo', id)).statusCode, 403);
  assert.deepEqual((await get('/api/painel/sessao', id)).json(), { email: conta.email, modo: 'restrito' });

  const { rows: [{ suspensa_em: suspensaEm }] } = await teste.pool.query('SELECT suspensa_em FROM conta_titular WHERE id = $1', [conta.contaId]);
  assert.equal(await reativarConta(teste.pool, conta.contaId, suspensaEm), true);
  assert.equal((await get('/api/painel/resumo', id)).statusCode, 200);
  assert.deepEqual((await get('/api/painel/sessao', id)).json(), { email: conta.email, modo: 'completo' });
});

test('CIT-355 CA4: /suspensao lista só as pendências da conta, contas primeiro, com situação, valor e link pelas regras', TAG, async () => {
  const conta = await novaConta();
  await semearPendencias(conta, [
    { cobranca: 'pay_dom1', tipo: 'dominios', vencimento: '2026-10-01' },
    { cobranca: 'pay_a1', vencimento: '2026-12-05' },
    { cobranca: 'pay_b1', vencimento: '2026-11-05' },
    { cobranca: 'pay_c1', vencimento: '2026-11-10' },
    { cobranca: 'pay_d1', vencimento: '2026-11-15' },
    { cobranca: 'pay_e1', vencimento: '2026-11-20' },
    { cobranca: 'pay_f1', vencimento: '2026-11-25' },
  ]);
  const outra = await novaConta();
  await semearPendencias(outra, [{ cobranca: 'pay_outra1', vencimento: '2026-01-01' }]);
  espiao.pagamentos = {
    pay_dom1: { status: 'OVERDUE', value: 40, invoiceUrl: 'https://sandbox.asaas.com/i/dom1' },
    pay_a1: { status: 'PENDING', value: 49.9, invoiceUrl: URL_SANDBOX },
    pay_b1: { status: 'OVERDUE', value: 49.9, invoiceUrl: URL_PRODUCAO }, // host de produção com base sandbox
    pay_c1: { status: 'RECEIVED', value: 49.9, invoiceUrl: URL_SANDBOX },
    // pay_d1 ausente: 404, item omitido
    pay_e1: { status: 'REFUNDED', value: 49.9, invoiceUrl: URL_SANDBOX },
    pay_f1: { status: 'DELETED', value: 49.9, invoiceUrl: URL_SANDBOX },
  };
  const id = await entrar(conta.email);

  const resposta = await get('/api/painel/suspensao', id);

  assert.equal(resposta.statusCode, 200);
  assert.equal(resposta.headers['cache-control'], 'no-store');
  assert.deepEqual(resposta.json(), {
    faturas: [
      { tipo: 'contas', vencimento: '2026-11-05', situacao: 'aberta', valor_centavos: 4990 },
      { tipo: 'contas', vencimento: '2026-11-10', situacao: 'paga' },
      { tipo: 'contas', vencimento: '2026-11-20', situacao: 'aberta', valor_centavos: 4990 },
      { tipo: 'contas', vencimento: '2026-12-05', situacao: 'aberta', valor_centavos: 4990, pagar_url: URL_SANDBOX },
      { tipo: 'dominios', vencimento: '2026-10-01', situacao: 'aberta', valor_centavos: 4000, pagar_url: 'https://sandbox.asaas.com/i/dom1' },
    ],
    indisponivel: true,
  });
  assert.ok(!espiao.chamadas.includes('pay_outra1'), 'pendência de outra conta não é lida');
  assert.doesNotMatch(resposta.body, /pay_|"id"/);
});

test('CIT-355 CA4: /suspensao com 11 contas → 10 por vencimento; prazo de um item → os outros com link e indisponivel', TAG, async () => {
  const conta = await novaConta();
  const pendencias = Array.from({ length: 11 }, (_, i) => ({ cobranca: `pay_lim${i}`, vencimento: `2026-11-${String(20 - i).padStart(2, '0')}` }));
  await semearPendencias(conta, pendencias);
  for (const { cobranca } of pendencias) espiao.pagamentos[cobranca] = { status: 'OVERDUE', value: 10, invoiceUrl: URL_SANDBOX };
  espiao.pagamentos.pay_lim10 = 'pendurar'; // o mais antigo (2026-11-10)
  const id = await entrar(conta.email);

  const corpo = (await get('/api/painel/suspensao', id)).json();

  assert.equal(corpo.faturas.length, 10);
  assert.deepEqual(corpo.faturas.map((f) => f.vencimento), pendencias.slice(1).map((p) => p.vencimento).reverse());
  assert.deepEqual(corpo.faturas[0], { tipo: 'contas', vencimento: '2026-11-10', situacao: 'aberta' });
  assert.ok(corpo.faturas.slice(1).every((f) => f.pagar_url === URL_SANDBOX));
  assert.equal(corpo.indisponivel, true);
  assert.ok(!espiao.chamadas.includes('pay_lim0'), 'a 11ª (mais recente) fica de fora');
});

test('CIT-355 CA4: /suspensao com query → 400; conta ativa → vazia; banco fora → 503; 11ª carga na janela → 429', TAG, async (t) => {
  const ativa = await novaConta({ suspensa: false });
  const idAtiva = await entrar(ativa.email);
  assert.equal((await get('/api/painel/suspensao?x=1', idAtiva)).statusCode, 400);
  const vazia = await get('/api/painel/suspensao', idAtiva);
  assert.equal(vazia.statusCode, 200);
  assert.deepEqual(vazia.json(), { faturas: [] });

  const conta = await novaConta();
  const id = await entrar(conta.email);
  const original = teste.pool.query.bind(teste.pool);
  const mock = t.mock.method(teste.pool, 'query', async (sql, ...resto) => {
    if (typeof sql === 'string' && sql.includes('FROM inadimplencia_cobranca')) throw new Error('banco fora');
    return original(sql, ...resto);
  });
  const fora = await get('/api/painel/suspensao', id);
  assert.equal(fora.statusCode, 503);
  assert.equal(fora.body, '{"erro":"suspensao_indisponivel"}');
  mock.mock.restore();

  for (let i = 2; i <= 10; i++) assert.equal((await get('/api/painel/suspensao', id)).statusCode, 200, `carga ${i}`);
  const excedida = await get('/api/painel/suspensao', id);
  assert.equal(excedida.statusCode, 429);
});

// Enumeração de todas as rotas `/api/*` (todas as flags ligadas): cada uma é pública, da allowlist ou bloqueada
// com 403 para a conta suspensa. Rota nova, de qualquer prefixo, quebra este teste até ser classificada.
const PUBLICAS = [
  'POST /api/pedidos', 'POST /api/pedidos/status', 'POST /api/orcamento', 'GET /api/dominios/disponibilidade',
  'POST /api/asaas/webhook', 'POST /api/painel/login', 'POST /api/painel/logout', 'POST /api/painel/senha/esqueci',
  'POST /api/painel/senha/validar', 'POST /api/painel/senha/definir',
];
const ALLOWLIST = ['GET /api/painel/sessao', 'GET /api/painel/suspensao'];
// Bloqueadas: rota → corpo válido (só nos POST). Rota bloqueada sem entrada aqui falha o teste.
const CORPO_VALIDO = new Map([
  ['GET /api/painel/resumo', undefined], ['GET /api/painel/faturas', undefined], ['GET /api/painel/dados', undefined],
  ['GET /api/painel/caixas', undefined], ['GET /api/painel/cancelamento', undefined], ['GET /api/painel/dns', undefined],
  ['POST /api/painel/dados', { nome: 'Titular Ficticio', telefone: '11999990000' }],
  ['POST /api/painel/cancelamento', { motivo: 'preco' }],
  ['POST /api/painel/dns/verificar', {}],
  ['GET /api/painel/exclusao', undefined], ['POST /api/painel/exclusao', { confirmacao: true }],
  ['POST /api/painel/caixas/senha', { endereco: 'contato@exemplo.com.br', senha: 'Senha-ficticia-123', senhaAtual: 'Senha-do-painel-1' }],
]);
// Fora do inventário (CIT-92): saúde e rotas de exemplo, pelos nomes exatos (`/exemplos/job` só existe com fila).
const ROTAS_FORA_DO_ESCOPO = new Set(['GET /api/health', 'POST /api/exemplos', 'POST /api/exemplos/job']);
const FORA_DO_ESCOPO = (rota) => ROTAS_FORA_DO_ESCOPO.has(rota);

test('CIT-355 CA4: enumeração das rotas /api/*: PUBLICAS e ALLOWLIST exatas; as demais dão 403 conta_suspensa sem limitador nem Asaas', TAG, async () => {
  const todas = [...rotasRegistradas].filter((r) => !FORA_DO_ESCOPO(r)).sort();
  const classificadas = new Set([...PUBLICAS, ...ALLOWLIST, ...CORPO_VALIDO.keys()]);
  assert.deepEqual(todas.filter((r) => !classificadas.has(r)), [], 'rota nova sem classificação: entrar em PUBLICAS, ALLOWLIST ou responder 403');
  assert.deepEqual([...classificadas].filter((r) => !todas.includes(r)).sort(), [], 'rota classificada que não existe mais');
  for (const r of [...PUBLICAS, ...ALLOWLIST]) assert.ok(todas.includes(r), `${r} registrada`);
  const bloqueadas = todas.filter((r) => !PUBLICAS.includes(r) && !ALLOWLIST.includes(r));
  assert.deepEqual(bloqueadas, [...CORPO_VALIDO.keys()].sort());
  assert.equal(bloqueadas.length, 12);

  const conta = await novaConta();
  const id = await entrar(conta.email);
  consumos.clear();
  for (const rota of bloqueadas) {
    const [metodo, url] = rota.split(' ');
    const resposta = metodo === 'GET' ? await get(url, id) : await post(url, id, CORPO_VALIDO.get(rota));
    assert.equal(resposta.statusCode, 403, rota);
    assert.equal(resposta.body, '{"erro":"conta_suspensa"}', rota);
    assert.equal((await get('/api/painel/sessao', id)).statusCode, 200, `${rota}: sessão mantida`);
  }
  assert.deepEqual([...consumos.entries()], [], 'nenhum consumo do limitador nas rotas bloqueadas');
  assert.deepEqual(espiao.chamadas, [], 'nenhuma chamada ao Asaas');

  // Controle positivo: a mesma sessão consome 1 vaga de `suspensao` na rota da allowlist.
  assert.equal((await get('/api/painel/suspensao', id)).statusCode, 200);
  assert.deepEqual([...consumos.entries()], [['suspensao', 1]]);
});

test('CIT-355 CA1: conta sem_senha suspensa define a senha (204, sem cookie) e depois entra em modo restrito', TAG, async () => {
  const email = `titular${contador++}@exemplo.com.br`;
  const { contaId } = await semearContaPainel(teste.pool, { email, estado: 'sem_senha' });
  await suspender(contaId);
  assert.equal((await login(email)).statusCode, 401, 'sem senha, o login falha');
  const token = await emitirToken(teste.pool, await semearSolicitacao(teste.pool, { contaId, tipo: 'primeiro_acesso' }));

  const definida = await postSenha('/api/painel/senha/definir', null, { token, senha: SENHA });
  assert.equal(definida.statusCode, 204);
  assert.equal(definida.headers['set-cookie'], undefined, 'definir não cria sessão');
  const { rows: [conta] } = await teste.pool.query('SELECT estado, motivo_suspensao FROM conta_titular WHERE id = $1', [contaId]);
  assert.deepEqual(conta, { estado: 'suspensa', motivo_suspensao: 'inadimplencia' });

  const id = await entrar(email);
  assert.deepEqual((await get('/api/painel/sessao', id)).json(), { email, modo: 'restrito' });
});

test('CIT-355 CA4: motivo NULL nos pontos do plano: login 401 credenciais_invalidas; rota bloqueada e /suspensao → 401', TAG, async () => {
  const conta = await novaConta({ suspensa: false });
  const id = await entrar(conta.email);
  await suspender(conta.contaId, null);
  const bloqueada = await get('/api/painel/resumo', id);
  assert.equal(bloqueada.statusCode, 401);
  assert.equal(bloqueada.body, '{"erro":"sem_sessao"}');

  const outra = await novaConta({ motivo: null });
  const resposta = await login(outra.email);
  assert.equal(resposta.statusCode, 401);
  assert.equal(resposta.body, '{"erro":"credenciais_invalidas"}');

  const terceira = await novaConta({ suspensa: false });
  const idTerceira = await entrar(terceira.email);
  await suspender(terceira.contaId, null);
  assert.equal((await get('/api/painel/suspensao', idTerceira)).statusCode, 401);
});
