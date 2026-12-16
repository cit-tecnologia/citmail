// CIT-82: POST /api/painel/caixas/senha. Login real para o cookie, banco e Redis de teste e a Skymail pelo stub HTTP
// (`stub-skymail.js`). Um teste por linha da tabela de erros do CA4. Só dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import diagnosticos from 'node:diagnostics_channel';
import { construirApp } from '../src/app.js';
import { carregarConfig, carregarConfigWorker } from '../src/config.js';
import { LIMITES } from '../src/limite/limitador.js';
import { criarFachadaTrocaSenha, PRAZO_TROCA_SENHA_MS } from '../src/skymail/index.js';
import { trocarSenhaDaCaixa } from '../src/painel/senha-caixa.js';
import { hmacCaixa } from '../src/skymail/registro.js';
import { construirAppTeste, criarConfigTeste, criarSessoesTeste, semearContaPainel, semearPedidoPainel } from './auxiliares.js';
import {
  ambienteSkymail, CHAVE_BASE64, contexto, criarPoolFalso, criarTransporteDeTeste, erroDe, SEGREDO_LOG_BYTES,
} from './skymail-fixtures.js';
import { criarStubSkymail, MARCADOR_CORPO } from './stub-skymail.js';

const ORIGEM = 'http://localhost:4200';
const SENHA_PAINEL = 'Senha-de-teste-123';
const NOVA = 'MARCA-CIT82-nova-senha';
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /;
const PUT = 'PUT /mailbox/{m}';
const TAG = { tag: '@CIT-82' };

let ctx;
let stub;
let teste;
let contador = 0;

function configSkymail(extras = {}) {
  const config = carregarConfigWorker(ambienteSkymail(stub.baseUrl));
  const skymail = Object.fromEntries(Object.entries(config).filter(([chave]) => chave.startsWith('skymail')));
  return { ...skymail, skymailTimeoutMs: 400, skymailIntervaloMs: 0, ...extras };
}

const montarApp = (extras = {}) => construirAppTeste({
  sobrescritasConfig: { corsOrigens: [ORIGEM], painelOrigens: [ORIGEM], logLevel: 'trace', ...configSkymail(), ...extras },
  painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava },
});

// Conta com sessão e uma caixa `contato@<dominio>` (pedido ativo), já criada no stub.
async function titular({ alvo = teste, naSkymail = true } = {}) {
  const n = contador++;
  const email = `senhacaixa${n}@exemplo.com.br`;
  const conta = await semearContaPainel(alvo.pool, { email, senha: SENHA_PAINEL });
  const login = await alvo.app.inject({
    method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM }, payload: { email, senha: SENHA_PAINEL },
  });
  assert.equal(login.statusCode, 204, login.body);
  const dominio = `senha-caixa-${n}.com.br`;
  await semearPedidoPainel(alvo.pool, {
    clienteId: conta.clienteId,
    itens: { itens: [{ tipo: 'conta', chave: '5gb', quantidade: 1 }], avulsos: [] },
    dominios: [{ nome: dominio, tipo: 'existente', papel: 'principal' }],
    assinaturas: [{ tipo: 'contas', asaasId: `sub_stub_senha${n}` }],
  });
  const endereco = `contato@${dominio}`;
  if (naSkymail) stub.semearCaixa({ endereco });
  return { ...conta, cookie: COOKIE.exec(login.headers['set-cookie'])[1], endereco };
}

const trocar = (conta, { alvo = teste, origem = ORIGEM, cookie = conta.cookie, endereco = conta.endereco, senha = NOVA, senhaAtual = SENHA_PAINEL } = {}) =>
  alvo.app.inject({
    method: 'POST',
    url: '/api/painel/caixas/senha',
    headers: origem ? { origin: origem } : {},
    ...(cookie ? { cookies: { '__Host-citmail_sessao': cookie } } : {}),
    payload: { endereco, senha, senhaAtual },
  });

// Linhas de resultado; as de intenção (gravadas antes do PUT) ficam em `intencoes`.
const trilha = async (conta, pool) => (await trilhaInteira(conta, pool)).filter((l) => l.detalhes.etapa !== 'intencao');
const intencoes = async (conta, pool) => (await trilhaInteira(conta, pool)).filter((l) => l.detalhes.etapa === 'intencao');
const trilhaInteira = async (conta, pool = teste.pool) => (await pool.query(
  `SELECT autor_tipo, autor_id, acao, alvo_tipo, alvo_id, resultado, detalhes, request_id
     FROM auditoria WHERE autor_id = $1 AND alvo_tipo = 'caixa' ORDER BY id`, [conta.clienteId],
)).rows;

async function esperarErro(conta, status, corpo, erroTipo) {
  const resposta = await trocar(conta);
  assert.equal(resposta.statusCode, status, resposta.body);
  assert.deepEqual(resposta.json(), corpo);
  assert.equal(stub.chamadasDe(PUT).length, 1, 'uma tentativa só');
  assert.ok(!resposta.body.includes(NOVA) && !resposta.body.includes(MARCADOR_CORPO));
  const linhas = await trilha(conta);
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].resultado, 'falha');
  assert.deepEqual(linhas[0].detalhes, { erro_tipo: erroTipo, ...(corpo.incerto ? { incerto: true } : {}) });
  assert.equal((await intencoes(conta)).length, 1);
  assert.equal(linhas[0].alvo_id, hmacCaixa(conta.endereco, SEGREDO_LOG_BYTES));
  return resposta;
}

before(async () => {
  stub = await criarStubSkymail({ chavePrivada: CHAVE_BASE64 });
  ctx = criarSessoesTeste();
  await ctx.pronta();
  teste = await montarApp();
});

after(async () => {
  await teste?.fechar();
  await ctx?.fechar();
  await stub?.fechar();
});

beforeEach(async () => {
  await ctx.limparLimites();
  stub.limpar();
});

test('CIT-82 CA1/CA5: troca → 204, 1 PUT com a senha e auditoria com o caixa_hmac do log de chamadas', TAG, async () => {
  const conta = await titular();
  const resposta = await trocar(conta);
  assert.equal(resposta.statusCode, 204, resposta.body);
  assert.equal(resposta.body, '');
  assert.equal(resposta.headers['cache-control'], 'no-store');

  const puts = stub.chamadasDe(PUT);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].caminho, `/mailbox/${conta.endereco}`);
  assert.deepEqual(puts[0].corpo, { password: NOVA });

  const requestId = resposta.headers['x-request-id'];
  const { rows: chamadas } = await teste.pool.query(
    "SELECT caixa_hmac, resultado FROM skymail_chamada WHERE operacao = 'trocarSenha' AND correlacao_id = $1", [requestId],
  );
  assert.equal(chamadas.length, 1);
  assert.equal(chamadas[0].resultado, 'sucesso');
  assert.deepEqual(await trilha(conta), [{
    autor_tipo: 'cliente', autor_id: conta.clienteId, acao: 'senha_trocada', alvo_tipo: 'caixa',
    alvo_id: chamadas[0].caixa_hmac, resultado: 'sucesso', detalhes: {}, request_id: requestId,
  }]);
});

test('CIT-82 CA2: senha fora da política → 400 senha_invalida, sem Skymail; 12 e 128 code points passam', TAG, async () => {
  const conta = await titular();
  for (const senha of ['', 'a'.repeat(11), 'a'.repeat(129), '😀'.repeat(11), conta.endereco, ` ${conta.endereco.toUpperCase()} `]) {
    const resposta = await trocar(conta, { senha });
    assert.equal(resposta.statusCode, 400, senha);
    assert.deepEqual(resposta.json(), { erro: 'senha_invalida' });
  }
  assert.equal(stub.chamadas.length, 0);
  assert.deepEqual(await trilha(conta), []);
  for (const senha of ['b'.repeat(12), '😀'.repeat(128)]) assert.equal((await trocar(conta, { senha })).statusCode, 204);
});

test('CIT-82 CA3: caixa de outra conta ou inexistente → 404 caixa_nao_encontrada, sem Skymail', TAG, async () => {
  const a = await titular();
  const b = await titular();
  for (const endereco of [b.endereco, 'contato@inexistente.com.br', a.endereco.replace('contato', 'outra')]) {
    const resposta = await trocar(a, { endereco });
    assert.equal(resposta.statusCode, 404);
    assert.deepEqual(resposta.json(), { erro: 'caixa_nao_encontrada' });
    const reqId = resposta.headers['x-request-id'];
    const aviso = teste.captura.linhas().find((l) => l.reqId === reqId && l.msg === 'troca de senha pedida para caixa fora da conta');
    assert.equal(aviso.contaId, a.contaId);
    assert.ok(!teste.captura.texto().includes(endereco), 'endereço no log');
  }
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-82 CA3: sem sessão → 401; Origin errado ou ausente → 403 origem_recusada', TAG, async () => {
  const conta = await titular();
  assert.equal((await trocar(conta, { cookie: null })).statusCode, 401);
  for (const origem of ['https://outra.example', null]) {
    const resposta = await trocar(conta, { origem });
    assert.equal(resposta.statusCode, 403);
    assert.deepEqual(resposta.json(), { erro: 'origem_recusada' });
  }
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-82 CA3: conta suspensa por inadimplência → 403 conta_suspensa, sem Skymail', TAG, async () => {
  const conta = await titular();
  await teste.pool.query(
    "UPDATE conta_titular SET estado = 'suspensa', motivo_suspensao = 'inadimplencia' WHERE id = $1", [conta.contaId],
  );
  const resposta = await trocar(conta);
  assert.equal(resposta.statusCode, 403);
  assert.deepEqual(resposta.json(), { erro: 'conta_suspensa' });
  assert.equal(stub.chamadas.length, 0);
});

test('CIT-82 CA3: 11ª troca na janela → 429 com Retry-After, sem Skymail', TAG, async () => {
  const conta = await titular();
  assert.deepEqual(LIMITES.senhaCaixa, { conta: 10 });
  for (let n = 0; n < 10; n += 1) assert.equal((await trocar(conta)).statusCode, 204);
  const resposta = await trocar(conta);
  assert.equal(resposta.statusCode, 429);
  assert.equal(resposta.json().erro, 'muitas_tentativas');
  assert.equal(resposta.headers['retry-after'], String(resposta.json().esperaSegundos));
  assert.equal(stub.chamadasDe(PUT).length, 10);
});

test('CIT-82 CA4: http_4xx → 400 senha_recusada', TAG, async () => {
  const conta = await titular();
  stub.definir(PUT, { status: 422 });
  await esperarErro(conta, 400, { erro: 'senha_recusada' }, 'http_4xx');
});

test('CIT-82 CA4: 400 da Skymail → 400 senha_recusada', TAG, async () => {
  const conta = await titular();
  stub.definir(PUT, { status: 400 });
  await esperarErro(conta, 400, { erro: 'senha_recusada' }, 'http_4xx');
});

test('CIT-82 CA4: outro 4xx (403) não fala da senha → 502', TAG, async () => {
  const conta = await titular();
  stub.definir(PUT, { status: 403 });
  await esperarErro(conta, 502, { erro: 'skymail_indisponivel' }, 'http_4xx');
});

test('CIT-82 CA4: 2xx com success false → 502 incerto, nunca 204', TAG, async () => {
  const conta = await titular();
  stub.definir(PUT, { status: 200, corpo: { success: false, message: MARCADOR_CORPO } });
  await esperarErro(conta, 502, { erro: 'skymail_indisponivel', incerto: true }, 'resposta_invalida');
});

test('CIT-82 CA4: nao_encontrado → 409 caixa_nao_provisionada', TAG, async () => {
  await esperarErro(await titular({ naSkymail: false }), 409, { erro: 'caixa_nao_provisionada' }, 'nao_encontrado');
});

test('CIT-82 CA4: timeout → 502 skymail_indisponivel incerto', TAG, async () => {
  const conta = await titular();
  stub.definir(PUT, { semResposta: true });
  await esperarErro(conta, 502, { erro: 'skymail_indisponivel', incerto: true }, 'timeout');
});

test('CIT-82 CA4: http_5xx → 502 skymail_indisponivel incerto', TAG, async () => {
  const conta = await titular();
  stub.definir(PUT, { status: 500 });
  await esperarErro(conta, 502, { erro: 'skymail_indisponivel', incerto: true }, 'http_5xx');
});

test('CIT-82 CA4: rede → 502 skymail_indisponivel incerto', TAG, async () => {
  const conta = await titular();
  stub.definir(PUT, { destruirSocket: true });
  await esperarErro(conta, 502, { erro: 'skymail_indisponivel', incerto: true }, 'rede');
});

test('CIT-82 CA4: limite (429) → 503 skymail_ocupada com o Retry-After da Skymail, sem repetir', TAG, async () => {
  const conta = await titular();
  stub.definir(PUT, { status: 429, limiteReset: 2 });
  const resposta = await esperarErro(conta, 503, { erro: 'skymail_ocupada' }, 'limite');
  assert.equal(resposta.headers['retry-after'], '2');
});

test('CIT-82 CA4: flag desligada → 503 troca_senha_indisponivel, sem Skymail nem auditoria', TAG, async (t) => {
  const desligado = await montarApp({ skymailHabilitado: false });
  t.after(() => desligado.fechar());
  const conta = await titular({ alvo: desligado });
  const resposta = await trocar(conta, { alvo: desligado });
  assert.equal(resposta.statusCode, 503);
  assert.deepEqual(resposta.json(), { erro: 'troca_senha_indisponivel' });
  assert.equal(stub.chamadas.length, 0);
  assert.deepEqual(await trilha(conta, desligado.pool), []);
});

test('CIT-82 CA4: login da revenda recusado (4xx) → 502 sem incerto, nunca senha_recusada', TAG, async () => {
  const conta = await titular();
  stub.recusarAteGeracao(9999);
  stub.definir('POST /auth/login', { status: 422 });
  const resposta = await trocar(conta);
  assert.equal(resposta.statusCode, 502, resposta.body);
  assert.deepEqual(resposta.json(), { erro: 'skymail_indisponivel' });
});

test('CIT-82: senha do painel errada → 403 reautenticacao sem Skymail; 5 falhas bloqueiam; o acerto zera', TAG, async () => {
  const conta = await titular();
  const errar = () => trocar(conta, { senhaAtual: 'Senha-errada-456' });
  for (let n = 0; n < 4; n += 1) {
    const resposta = await errar();
    assert.equal(resposta.statusCode, 403);
    assert.deepEqual(resposta.json(), { erro: 'reautenticacao' });
  }
  assert.equal(stub.chamadas.length, 0);
  assert.deepEqual(await trilhaInteira(conta), []);
  assert.equal((await trocar(conta)).statusCode, 204, 'a 5ª tentativa, certa, passa e zera a contagem');
  await ctx.limitador.limpar('senhaCaixa', 'conta', conta.contaId);
  for (let n = 0; n < 5; n += 1) assert.equal((await errar()).statusCode, 403);
  const bloqueada = await trocar(conta);
  assert.equal(bloqueada.statusCode, 429, 'bloqueada até com a senha certa');
  assert.equal(bloqueada.headers['retry-after'], String(bloqueada.json().esperaSegundos));
  assert.equal(stub.chamadasDe(PUT).length, 1);
  const sem = await teste.app.inject({
    method: 'POST', url: '/api/painel/caixas/senha', headers: { origin: ORIGEM },
    cookies: { '__Host-citmail_sessao': conta.cookie }, payload: { endereco: conta.endereco, senha: NOVA },
  });
  assert.equal(sem.statusCode, 400);
});

test('CIT-82: duas trocas simultâneas da mesma conta → uma 204 e a outra 409 troca_em_andamento', TAG, async () => {
  const conta = await titular();
  stub.definir(PUT, { atrasoMs: 200 });
  const primeira = trocar(conta).then((r) => r);
  await stub.esperarChamada(PUT);
  const segunda = await trocar(conta);
  assert.equal(segunda.statusCode, 409);
  assert.deepEqual(segunda.json(), { erro: 'troca_em_andamento' });
  assert.equal((await primeira).statusCode, 204);
  assert.equal((await trocar(conta)).statusCode, 204, 'a trava foi liberada');
  assert.equal(stub.chamadasDe(PUT).length, 2);
});

test('CIT-82: a intenção é auditada antes do PUT; sem ela, nada é enviado', TAG, async (t) => {
  const conta = await titular();
  stub.definir(PUT, { atrasoMs: 200 });
  const pedido = trocar(conta).then((r) => r);
  await stub.esperarChamada(PUT);
  const durante = await trilhaInteira(conta);
  assert.deepEqual(durante.map((l) => [l.resultado, l.detalhes, l.alvo_id]), [
    ['falha', { etapa: 'intencao', incerto: true }, hmacCaixa(conta.endereco, SEGREDO_LOG_BYTES)],
  ]);
  assert.equal((await pedido).statusCode, 204);

  const original = teste.pool.query;
  teste.pool.query = function (texto, ...resto) {
    if (typeof texto === 'string' && texto.includes('INSERT INTO auditoria')) return Promise.reject(new Error('banco fora'));
    return original.call(this, texto, ...resto);
  };
  t.after(() => { teste.pool.query = original; });
  const resposta = await trocar(conta);
  assert.equal(resposta.statusCode, 503);
  assert.deepEqual(resposta.json(), { erro: 'troca_senha_indisponivel' });
  assert.equal(stub.chamadasDe(PUT).length, 1);
});

test('CIT-82: caixa que não está ativa → 409 caixa_nao_ativa, sem Skymail', TAG, async () => {
  const conta = await titular();
  // A rota barra a conta suspensa antes; o serviço direto prova a regra do estado da caixa.
  await teste.pool.query("UPDATE conta_titular SET estado = 'suspensa' WHERE id = $1", [conta.contaId]);
  const { rows: [linha] } = await teste.pool.query('SELECT id, cliente_id, email FROM conta_titular WHERE id = $1', [conta.contaId]);
  const resultado = await trocarSenhaDaCaixa({
    banco: teste.pool, conta: linha, agora: Date.now(), log: contexto().log,
    corpo: { endereco: conta.endereco, senha: NOVA, senhaAtual: SENHA_PAINEL },
    skymail: { trocarSenha: () => assert.fail('não deveria chamar a Skymail') },
    verificarSenha: async () => true, consumirFalha: async () => ({}), zerarFalhas: async () => {},
  });
  assert.deepEqual(resultado, { status: 409, corpo: { erro: 'caixa_nao_ativa' } });
});

test('CIT-82 CA5: a senha não aparece no log, em skymail_chamada nem na auditoria', TAG, async () => {
  const conta = await titular();
  assert.equal((await trocar(conta)).statusCode, 204);
  stub.definir(PUT, { status: 500 });
  assert.equal((await trocar(conta)).statusCode, 502);
  assert.equal((await trocar(conta, { senha: 'MARCA-CIT82' })).statusCode, 400);
  assert.equal((await trocar(conta, { senhaAtual: 'MARCA-CIT82-do-painel' })).statusCode, 403);
  assert.equal(stub.chamadasDe(PUT).filter((c) => c.corpo.password === NOVA).length, 2, 'a senha saiu mesmo no PUT');

  const linhas = teste.captura.linhas();
  assert.ok(linhas.some((l) => l.msg === 'falha ao trocar a senha da caixa'), 'o log foi capturado');
  assert.ok(!teste.captura.texto().includes('MARCA-CIT82'), 'senha no log');
  assert.ok(!teste.captura.texto().includes(SENHA_PAINEL), 'senha do painel no log');
  assert.ok(!teste.captura.texto().includes(conta.endereco), 'endereço no log');
  for (const tabela of ['skymail_chamada', 'auditoria']) {
    const { rows } = await teste.pool.query(`SELECT * FROM ${tabela}`);
    assert.ok(rows.length > 0);
    assert.ok(!JSON.stringify(rows).includes('MARCA-CIT82'), `senha em ${tabela}`);
    assert.ok(!JSON.stringify(rows).includes(SENHA_PAINEL), `senha do painel em ${tabela}`);
    assert.ok(!JSON.stringify(rows).includes(conta.endereco), `endereço em ${tabela}`);
  }
});

test('CIT-82: a rota recebe só a fachada com trocarSenha, nunca o adaptador inteiro', TAG, async (t) => {
  // O canal de diagnóstico do Fastify entrega a instância na criação, antes de `construirApp` registrar as rotas.
  const recebidos = [];
  const aoCriar = ({ fastify }) => {
    const registrar = fastify.register;
    fastify.register = function (plugin, opcoes) {
      if (opcoes && typeof opcoes === 'object' && 'skymail' in opcoes) recebidos.push(opcoes);
      return registrar.call(this, plugin, opcoes);
    };
  };
  diagnosticos.subscribe('fastify.initialization', aoCriar);
  t.after(() => diagnosticos.unsubscribe('fastify.initialization', aoCriar));
  const app = construirApp(
    criarConfigTeste({ corsOrigens: [ORIGEM], painelOrigens: [ORIGEM], logLevel: 'silent', ...configSkymail() }),
    { pool: criarPoolFalso(), painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava } },
  );
  t.after(() => app.close());
  await app.ready();
  assert.equal(recebidos.length, 1);
  assert.deepEqual(Reflect.ownKeys(recebidos[0].skymail), ['trocarSenha']);
  assert.ok(Object.isFrozen(recebidos[0].skymail));
  assert.deepEqual(Object.keys(recebidos[0]).filter((chave) => /segredo|chave|config/i.test(chave)), []);
});

test('CIT-82: prazo total da fachada é 15 s e a opção nunca o aumenta', TAG, async (t) => {
  const prazos = [];
  const original = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms) => { prazos.push(ms); return original.call(AbortSignal, ms); });
  stub.semearCaixa({ endereco: 'contato@prazo.com.br' });
  for (const prazoMs of [undefined, 60_000]) {
    prazos.length = 0;
    const fachada = criarFachadaTrocaSenha(configSkymail(), { pool: criarPoolFalso(), prazoMs });
    await fachada.trocarSenha({ endereco: 'contato@prazo.com.br', senha: NOVA }, contexto());
    assert.equal(prazos[0], 15_000);
  }
  assert.equal(PRAZO_TROCA_SENHA_MS, 15_000);
});

test('CIT-82: prazo vencido na fila não envia o PUT (sem incerto); durante o envio, é incerto', TAG, async () => {
  const { cliente } = criarTransporteDeTeste(stub, { timeoutMs: 1500 });
  stub.semearCaixa({ endereco: 'contato@fila.com.br' });
  stub.definir(PUT, { semResposta: true });
  const inicio = Date.now();
  const opcoes = (ms) => ({ corpo: { password: NOVA }, repetir: false, sinal: AbortSignal.timeout(ms) });
  const primeira = erroDe(cliente.requisitar('PUT', '/mailbox/contato@fila.com.br', opcoes(700)));
  const segunda = await erroDe(cliente.requisitar('PUT', '/mailbox/contato@fila.com.br', opcoes(200)));
  assert.ok(Date.now() - inicio < 600, 'a 2ª responde no prazo dela, sem esperar a vez');
  assert.deepEqual([segunda.tipo, segunda.efeitoIncerto], ['timeout', false]);
  const erro = await primeira;
  assert.deepEqual([erro.tipo, erro.efeitoIncerto], ['timeout', true]);
  assert.ok(Date.now() - inicio < 1400, 'o prazo total vence antes do timeout da requisição');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stub.chamadasDe(PUT).length, 1, 'a 2ª nunca saiu');
});

test('CIT-82: fila segurada por um 429 além do prazo → limite na hora, sem envio', TAG, async () => {
  const { cliente, registros } = criarTransporteDeTeste(stub);
  stub.semearCaixa({ endereco: 'contato@fila.com.br' });
  stub.definir(PUT, ({ n }) => (n === 1 ? { status: 429, limiteReset: 30 } : undefined));
  const pedir = (prazoMs) => cliente.requisitar('PUT', '/mailbox/contato@fila.com.br', {
    corpo: { password: NOVA }, repetir: false, sinal: AbortSignal.timeout(5000), prazoMs,
  });
  assert.equal((await erroDe(pedir(15_000))).esperaMs, 30_000);
  const linhas = registros.length;
  const erro = await erroDe(pedir(15_000));
  assert.deepEqual([erro.tipo, erro.esperaMs, erro.efeitoIncerto], ['limite', 30_000, false]);
  assert.equal(stub.chamadasDe(PUT).length, 1);
  assert.equal(registros.length, linhas, 'sem linha no log de chamadas');
  assert.equal((await pedir(40_000)).status, 200, 'com prazo maior que a espera, aguarda e envia');
});

test('CIT-82: carregarConfig lê a Skymail só com o painel e a flag ligados', TAG, () => {
  const ambiente = { ...ambienteSkymail('http://127.0.0.1:4321'), CORS_ORIGENS: ORIGEM };
  assert.equal(carregarConfig({ ...ambiente, PAINEL_HABILITADO: 'true' }).skymailUsuario, 'USUARIO-MARCADOR');
  const semPainel = carregarConfig({ ...ambiente, PAINEL_HABILITADO: 'false' });
  const semFlag = carregarConfig({ ...ambiente, PAINEL_HABILITADO: 'true', CITMAIL_SERVICO_EMAIL_HABILITADO: 'false' });
  for (const config of [semPainel, semFlag]) {
    assert.equal(config.skymailHabilitado, false);
    assert.deepEqual(Object.keys(config).filter((c) => c.startsWith('skymail')), ['skymailHabilitado']);
  }
  assert.throws(
    () => carregarConfig({ ...ambiente, PAINEL_HABILITADO: 'true', CITMAIL_ADMIN_PASSWORD: '' }), /CITMAIL_ADMIN_PASSWORD não definida/,
  );
});

for (const estado of ['criando', 'excluindo']) {
  test(`CIT-84 CA9: caixa adicional ${estado} não troca a senha: 409 caixa_nao_ativa, sem chamada à Skymail`, { tag: '@CIT-84' }, async () => {
    const conta = await titular();
    const { rows: [pedido] } = await teste.pool.query('SELECT id FROM pedido WHERE cliente_id = $1', [conta.clienteId]);
    const endereco = `extra-${estado}@${conta.endereco.split('@')[1]}`;
    await teste.pool.query(
      "INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho, estado) VALUES ($1, $2, $3, '5gb', $4)",
      [conta.clienteId, pedido.id, endereco, estado],
    );
    stub.semearCaixa({ endereco });
    const resposta = await trocar(conta, { endereco });
    assert.equal(resposta.statusCode, 409, resposta.body);
    assert.deepEqual(resposta.json(), { erro: 'caixa_nao_ativa' });
    assert.equal(stub.chamadasDe(PUT).length, 0);
  });
}
