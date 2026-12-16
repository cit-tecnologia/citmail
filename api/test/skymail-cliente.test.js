// CIT-67, CA1, CA3, CA5, CA8 e CA9: transporte e adaptador da Skymail contra o stub HTTP local
// (`stub-skymail.js`), sem rede externa. Relógio e `dormir` falsos; timeout de teste de 1000 ms.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { ErroSkymail } from '../src/skymail/erros.js';
import { criarLogger } from '../src/log.js';
import { criarClienteSkymail, LIMITE_CORPO_BYTES } from '../src/skymail/cliente.js';
import { criarCapturaDeLog } from './auxiliares.js';
import { criarStubSkymail, DKIM_REGISTRO_STUB, ID_A_RAIZ_STUB, MARCADOR_CORPO } from './stub-skymail.js';
import {
  ACCOUNTTYPE, CHAVE_BASE64, CHAVE_TEXTO, CLIENT_ID, DOMINIO, ENDERECO, JTI_1, SENHA, SENHA_CAIXA, USUARIO,
  contexto, criarAdaptadorDeTeste, criarPoolFalso, criarRelogioFalso, criarTransporteDeTeste, erroDe,
} from './skymail-fixtures.js';

const TAG = { tag: '@CIT-67' };
let stub;

before(async () => {
  stub = await criarStubSkymail({ chavePrivada: CHAVE_BASE64 });
});
after(() => stub.fechar());
beforeEach(() => stub.limpar());

const FORM = 'application/x-www-form-urlencoded';

// CA1 -----------------------------------------------------------------------------------------

test('CA1: o login envia usuário e senha em form-urlencoded e as demais rotas levam bearer com JWT HS256 da chave decodificada', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  await adaptador.obterCaixa({ endereco: ENDERECO }, contexto());

  const [login, leitura] = stub.chamadas;
  assert.equal(login.rotulo, 'POST /auth/login');
  assert.equal(login.cabecalhos['content-type'], FORM);
  assert.deepEqual(login.corpo, { username: USUARIO, password: SENHA });

  const [cabecalho, payload, assinatura] = leitura.cabecalhos.authorization.replace(/^bearer /i, '').split('.');
  assert.match(leitura.cabecalhos.authorization, /^bearer /i);
  assert.deepEqual(JSON.parse(Buffer.from(cabecalho, 'base64url')), { alg: 'HS256', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url')), { jti: JTI_1 });
  const esperada = (chave) => createHmac('sha256', chave).update(`${cabecalho}.${payload}`).digest('base64url');
  assert.equal(assinatura, esperada(Buffer.from(CHAVE_BASE64, 'base64')));
  assert.notEqual(assinatura, esperada(CHAVE_BASE64)); // com a chave como texto base64 a Skymail responde 403
});

const OPERACOES = [
  {
    nome: 'criarDominio',
    preparar: () => {},
    chamar: (a) => a.criarDominio({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto()),
    rotulo: 'POST /domain',
    conferir: (c) => assert.deepEqual(c.corpo, { domain: DOMINIO, clientId: CLIENT_ID }),
  },
  {
    nome: 'criarPropriedade',
    preparar: () => {},
    chamar: (a) => a.criarPropriedade({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto()),
    rotulo: 'POST /domain/{d}/property',
    conferir: (c) => {
      assert.equal(c.caminho, `/domain/${DOMINIO}/property`);
      assert.equal(c.query.clientId, CLIENT_ID);
    },
    resultado: (r) => assert.deepEqual(r, { jaExistia: false, txt: stub.txtDe(DOMINIO) }),
  },
  {
    nome: 'criarCaixa',
    preparar: () => {},
    chamar: (a) => a.criarCaixa({ endereco: ENDERECO, senha: SENHA_CAIXA, accounttype: ACCOUNTTYPE }, contexto()),
    rotulo: 'POST /mailbox',
    conferir: (c) => {
      assert.equal(c.corpo.mail, ENDERECO);
      assert.equal(c.corpo.accounttype, ACCOUNTTYPE);
      assert.equal(c.corpo.password, SENHA_CAIXA);
    },
  },
  {
    nome: 'suspenderCaixa',
    preparar: () => stub.semearCaixa({ endereco: ENDERECO }),
    chamar: (a) => a.suspenderCaixa({ endereco: ENDERECO }, contexto()),
    rotulo: 'PUT /mailbox/{m}',
    conferir: (c) => {
      assert.equal(c.caminho, `/mailbox/${ENDERECO}`);
      assert.equal(c.corpo.accountstatus, 'disabled');
    },
  },
  {
    nome: 'reativarCaixa',
    preparar: () => stub.semearCaixa({ endereco: ENDERECO }),
    chamar: (a) => a.reativarCaixa({ endereco: ENDERECO }, contexto()),
    rotulo: 'PUT /mailbox/{m}',
    conferir: (c) => assert.equal(c.corpo.accountstatus, 'active'),
  },
  {
    nome: 'trocarSenha',
    preparar: () => stub.semearCaixa({ endereco: ENDERECO }),
    chamar: (a) => a.trocarSenha({ endereco: ENDERECO, senha: SENHA_CAIXA }, contexto()),
    rotulo: 'PUT /mailbox/{m}',
    conferir: (c) => assert.equal(c.corpo.password, SENHA_CAIXA),
  },
  {
    nome: 'excluirCaixa',
    preparar: () => stub.semearCaixa({ endereco: ENDERECO }),
    chamar: (a) => a.excluirCaixa({ endereco: ENDERECO }, contexto()),
    rotulo: 'DELETE /mailbox/{m}',
    conferir: (c) => assert.equal(c.caminho, `/mailbox/${ENDERECO}`),
  },
  // DNS e DKIM (CIT-333).
  {
    nome: 'consultarEntradasDns',
    preparar: () => stub.semearZona({ dominio: DOMINIO }),
    chamar: (a) => a.consultarEntradasDns({ dominio: DOMINIO }, contexto()),
    rotulo: 'GET /dns/{d}/entry',
    conferir: (c) => assert.deepEqual(c.query, { page: '1', per_page: '500' }),
    resultado: (r) => assert.deepEqual(r, [
      { id: ID_A_RAIZ_STUB, tipo: 'A', nome: DOMINIO, valor: '192.0.2.10', ttl: 3600, prioridade: null },
    ]),
  },
  {
    nome: 'criarEntradasPadrao',
    preparar: () => stub.semearZona({ dominio: DOMINIO }),
    chamar: (a) => a.criarEntradasPadrao({ dominio: DOMINIO }, contexto()),
    rotulo: 'POST /dns/{d}/entry/default-entries',
    conferir: (c) => assert.deepEqual(c.corpo, { force: 'false' }),
    resultado: (r) => assert.deepEqual(r, {}),
  },
  {
    nome: 'consultarDkim',
    preparar: () => stub.semearDkim({ dominio: DOMINIO, configurado: true }),
    chamar: (a) => a.consultarDkim({ dominio: DOMINIO }, contexto()),
    rotulo: 'GET /smtp-out/dkim/{d}/skymail',
    conferir: (c) => assert.equal(c.caminho, `/smtp-out/dkim/${DOMINIO}/skymail`),
    resultado: (r) => assert.deepEqual(r, { configurado: true, seletor: 'skymail', registro: DKIM_REGISTRO_STUB }),
  },
  {
    nome: 'configurarDkim',
    preparar: () => {},
    chamar: (a) => a.configurarDkim({ dominio: DOMINIO }, contexto()),
    rotulo: 'POST /smtp-out/dkim/{d}/skymail/configuration',
    conferir: (c) => assert.equal(c.corpo, undefined),
    resultado: (r) => assert.deepEqual(r, {}),
  },
];

for (const operacao of OPERACOES) {
  test(`CA1: ${operacao.nome} usa método, rota e corpo form-urlencoded da OpenAPI`, TAG, async () => {
    operacao.preparar();
    const { adaptador } = criarAdaptadorDeTeste(stub);
    const resultado = await operacao.chamar(adaptador);
    const chamada = stub.chamadasDe(operacao.rotulo).at(-1);
    assert.ok(chamada, `esperava ${operacao.rotulo}`);
    if (chamada.metodo !== 'GET' && chamada.metodo !== 'DELETE' && chamada.corpo !== undefined) {
      assert.equal(chamada.cabecalhos['content-type'], FORM);
    }
    operacao.conferir(chamada);
    operacao.resultado?.(resultado);
  });
}

test('CA1: excluirCaixa definitiva envia DELETE /mailbox/{m} e DELETE /mailbox/deleted/{m}', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  await adaptador.excluirCaixa({ endereco: ENDERECO, definitiva: true }, contexto());
  const delecoes = stub.rotulos().filter((r) => r.startsWith('DELETE'));
  assert.deepEqual(delecoes, ['DELETE /mailbox/{m}', 'DELETE /mailbox/deleted/{m}']);
  assert.equal(stub.estaNaLixeira(ENDERECO), false);
});

test('CA1: 401 em POST /mailbox faz 1 relogin e 1 repetição, com 2 POST /mailbox e sucesso', TAG, async () => {
  stub.definir('POST /mailbox', ({ n }) => (n === 1 ? { status: 401 } : undefined));
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const resultado = await adaptador.criarCaixa({ endereco: ENDERECO, senha: SENHA_CAIXA, accounttype: ACCOUNTTYPE }, contexto());
  assert.equal(resultado.jaExistia, false);
  assert.equal(stub.chamadasDe('POST /mailbox').length, 2);
  assert.equal(stub.chamadasDe('POST /auth/login').length, 2);
  assert.equal(stub.chamadasDe('POST /mailbox')[1].geracaoDoToken, 2);
});

test('CA1: 3 chamadas fazem um único login', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  for (let i = 0; i < 3; i += 1) await adaptador.obterCaixa({ endereco: ENDERECO }, contexto());
  assert.equal(stub.chamadasDe('POST /auth/login').length, 1);
});

test('CA1: 5 chamadas juntas com token da geração 1 recusado fazem 1 relogin e as 5 dão certo', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  stub.recusarAteGeracao(1);
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const resultados = await Promise.all(Array.from({ length: 5 }, () => adaptador.obterCaixa({ endereco: ENDERECO }, contexto())));
  assert.equal(resultados.length, 5);
  assert.equal(stub.chamadasDe('POST /auth/login').length, 2);
});

test('CA1: 401 também na geração 2 rejeita nao_autorizado sem terceiro login', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  stub.recusarAteGeracao(2);
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.obterCaixa({ endereco: ENDERECO }, contexto()));
  assert.ok(erro instanceof ErroSkymail);
  assert.equal(erro.tipo, 'nao_autorizado');
  assert.equal(stub.chamadasDe('POST /auth/login').length, 2);
});

// CA3 -----------------------------------------------------------------------------------------

function exigirSemCorpo(erro) {
  assert.ok(erro instanceof ErroSkymail);
  assert.equal(erro.code, erro.tipo);
  for (const texto of [erro.message, erro.stack, JSON.stringify(erro), JSON.stringify(Object.fromEntries(Object.getOwnPropertyNames(erro).map((p) => [p, String(erro[p])])))]) {
    assert.ok(!texto.includes(MARCADOR_CORPO), 'o corpo da resposta vazou para o erro');
  }
}

const CENARIOS_HTTP = [
  { nome: '400 vira http_4xx', rotulo: 'GET /mailbox/{m}', comportamento: { status: 400 }, tipo: 'http_4xx', repetivel: false, status: 400 },
  { nome: '404 vira nao_encontrado', rotulo: 'GET /mailbox/{m}', comportamento: { status: 404 }, tipo: 'nao_encontrado', repetivel: false, status: 404 },
  { nome: '500 vira http_5xx', rotulo: 'GET /mailbox/{m}', comportamento: { status: 500 }, tipo: 'http_5xx', repetivel: true, status: 500 },
  { nome: '502 com HTML vira http_5xx', rotulo: 'GET /mailbox/{m}', comportamento: { status: 502, html: true }, tipo: 'http_5xx', repetivel: true, status: 502 },
  { nome: '302 vira resposta_invalida', rotulo: 'GET /mailbox/{m}', comportamento: { redirecionarPara: 'https://outro.exemplo/' }, tipo: 'resposta_invalida', repetivel: false },
  { nome: '200 com texto não JSON vira resposta_invalida', rotulo: 'GET /mailbox/{m}', comportamento: { texto: true }, tipo: 'resposta_invalida', repetivel: false },
];

for (const cenario of CENARIOS_HTTP) {
  test(`CA3: ${cenario.nome}, sem o corpo da resposta no erro`, TAG, async () => {
    const { cliente } = criarTransporteDeTeste(stub);
    stub.definir(cenario.rotulo, cenario.comportamento);
    const erro = await erroDe(cliente.requisitar('GET', `/mailbox/${ENDERECO}`));
    exigirSemCorpo(erro);
    assert.equal(erro.tipo, cenario.tipo);
    assert.equal(erro.repetivel, cenario.repetivel);
    if (cenario.status !== undefined) assert.equal(erro.status, cenario.status);
  });
}

test('CA3: 3xx não é seguido (nenhuma requisição ao destino do redirecionamento)', TAG, async () => {
  const { cliente } = criarTransporteDeTeste(stub);
  stub.definir('GET /mailbox/{m}', { redirecionarPara: `${stub.baseUrl}/mailbox/destino@exemplo.com.br` });
  await erroDe(cliente.requisitar('GET', `/mailbox/${ENDERECO}`));
  assert.equal(stub.chamadasDe('GET /mailbox/{m}').length, 1);
});

test('CA3: timeout em PUT vira timeout repetível com efeito incerto', TAG, async () => {
  const { cliente } = criarTransporteDeTeste(stub);
  stub.definir('PUT /mailbox/{m}', { semResposta: true });
  const erro = await erroDe(cliente.requisitar('PUT', `/mailbox/${ENDERECO}`, { corpo: { accountstatus: 'disabled' } }));
  exigirSemCorpo(erro);
  assert.equal(erro.tipo, 'timeout');
  assert.equal(erro.repetivel, true);
  assert.equal(erro.efeitoIncerto, true);
});

test('CA3: socket destruído em PUT vira rede repetível com efeito incerto', TAG, async () => {
  const { cliente } = criarTransporteDeTeste(stub);
  stub.definir('PUT /mailbox/{m}', { destruirSocket: true });
  const erro = await erroDe(cliente.requisitar('PUT', `/mailbox/${ENDERECO}`, { corpo: { accountstatus: 'disabled' } }));
  exigirSemCorpo(erro);
  assert.equal(erro.tipo, 'rede');
  assert.equal(erro.repetivel, true);
  assert.equal(erro.efeitoIncerto, true);
});

test('CA3: 500 em DELETE tem efeito incerto', TAG, async () => {
  const { cliente } = criarTransporteDeTeste(stub);
  stub.definir('DELETE /mailbox/{m}', { status: 500 });
  const erro = await erroDe(cliente.requisitar('DELETE', `/mailbox/${ENDERECO}`));
  assert.equal(erro.tipo, 'http_5xx');
  assert.equal(erro.efeitoIncerto, true);
});

test('CA3: requisição a host externo falha pela guarda sem-rede e vira rede sem efeito incerto', TAG, async () => {
  const { cliente } = criarTransporteDeTeste(stub, { baseUrl: 'https://api.skymail.net.br' });
  const erro = await erroDe(cliente.requisitar('GET', `/mailbox/${ENDERECO}`));
  assert.equal(erro.tipo, 'rede');
  assert.equal(erro.efeitoIncerto, false);
  assert.equal(stub.chamadas.length, 0);
});

// CA5 -----------------------------------------------------------------------------------------

test('CA5: 429 com X-RateLimit-Reset em segundos espera esse tempo e repete', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const { cliente, relogioFalso } = criarTransporteDeTeste(stub);
  stub.definir('GET /mailbox/{m}', ({ n }) => (n === 1 ? { status: 429, limiteReset: 2 } : undefined));
  await cliente.requisitar('GET', `/mailbox/${ENDERECO}`);
  assert.ok(relogioFalso.dormidos.includes(2000), `dormidos: ${relogioFalso.dormidos}`);
  assert.equal(stub.chamadasDe('GET /mailbox/{m}').length, 2);
});

test('CA5: 429 com X-RateLimit-Reset como instante Unix espera a diferença para agora', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const { cliente, relogioFalso } = criarTransporteDeTeste(stub);
  const unix = relogioFalso.relogio() / 1000 + 3;
  stub.definir('GET /mailbox/{m}', ({ n }) => (n === 1 ? { status: 429, limiteReset: unix } : undefined));
  await cliente.requisitar('GET', `/mailbox/${ENDERECO}`);
  assert.ok(relogioFalso.dormidos.includes(3000), `dormidos: ${relogioFalso.dormidos}`);
});

test('CA5: 429 com reset acima de 60 s vira limite sem esperar e sem repetir', TAG, async () => {
  const { cliente, relogioFalso } = criarTransporteDeTeste(stub);
  stub.definir('GET /mailbox/{m}', { status: 429, limiteReset: 120 });
  const erro = await erroDe(cliente.requisitar('GET', `/mailbox/${ENDERECO}`));
  assert.equal(erro.tipo, 'limite');
  assert.equal(stub.chamadasDe('GET /mailbox/{m}').length, 1);
  assert.ok(relogioFalso.dormidos.every((ms) => ms < 60_000));
});

test('CA5: três 429 seguidos viram limite após 3 requisições', TAG, async () => {
  const { cliente } = criarTransporteDeTeste(stub);
  stub.definir('GET /mailbox/{m}', { status: 429, limiteReset: 1 });
  const erro = await erroDe(cliente.requisitar('GET', `/mailbox/${ENDERECO}`));
  assert.equal(erro.tipo, 'limite');
  assert.equal(stub.chamadasDe('GET /mailbox/{m}').length, 3);
});

test('CA5: 429 em POST /mailbox não repete e sai repetivel sem efeito incerto', TAG, async () => {
  stub.definir('POST /mailbox', { status: 429, limiteReset: 1 });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.criarCaixa({ endereco: ENDERECO, senha: SENHA_CAIXA, accounttype: ACCOUNTTYPE }, contexto()));
  assert.equal(erro.tipo, 'limite');
  assert.equal(erro.repetivel, true);
  assert.equal(erro.efeitoIncerto, false);
  assert.equal(stub.chamadasDe('POST /mailbox').length, 1);
});

test('CA5: envios consecutivos respeitam o intervalo mínimo entre envios', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const relogioFalso = criarRelogioFalso();
  const instantes = [];
  stub.aoReceber(() => instantes.push(relogioFalso.relogio()));
  const { cliente } = criarTransporteDeTeste(stub, { relogioFalso, intervaloMs: 1000 });
  await cliente.requisitar('GET', `/mailbox/${ENDERECO}`);
  await cliente.requisitar('GET', `/mailbox/${ENDERECO}`);
  assert.equal(instantes.length, 3);
  for (let i = 1; i < instantes.length; i += 1) assert.ok(instantes[i] - instantes[i - 1] >= 1000, `intervalo ${i}: ${instantes[i] - instantes[i - 1]} ms`);
});

// CA8 -----------------------------------------------------------------------------------------

test('CA8: falha ao gravar o log não derruba a chamada e o log registra error com a operação, sem segredo', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  const { adaptador } = criarAdaptadorDeTeste(stub, { pool: criarPoolFalso({ falhar: true }) });
  const resultado = await adaptador.obterCaixa({ endereco: ENDERECO }, contexto('req-8', log));
  assert.ok(resultado);
  const erros = captura.linhas().filter((l) => l.level === 50);
  assert.ok(erros.length >= 1);
  assert.ok(erros.some((l) => l.operacao === 'obterCaixa'));
  const texto = captura.texto();
  for (const segredo of [USUARIO, SENHA, CHAVE_TEXTO, CHAVE_BASE64, JTI_1, 'caixa-marcador']) assert.ok(!texto.includes(segredo), `vazou ${segredo}`);
});

// CA9 -----------------------------------------------------------------------------------------

test('CA9: POST /client/{id}/product é recusado sem envio nem login', TAG, async () => {
  const { cliente } = criarTransporteDeTeste(stub);
  const erro = await erroDe(cliente.requisitar('POST', '/client/abc/product', { corpo: { productId: '55' } }));
  assert.ok(erro instanceof ErroSkymail);
  assert.equal(erro.tipo, 'recusado');
  assert.equal(stub.chamadas.length, 0);
});

test('CA9: corpo com confirm_purchase é recusado sem envio nem login', TAG, async () => {
  const { cliente } = criarTransporteDeTeste(stub);
  const erro = await erroDe(cliente.requisitar('POST', '/mailbox', { corpo: { mail: ENDERECO, confirm_purchase: '1' } }));
  assert.equal(erro.tipo, 'recusado');
  assert.equal(stub.chamadas.length, 0);
});

// Correções da revisão (CIT-67, ciclo 1) -------------------------------------------------------

function anotarChegadas(relogioFalso) {
  const chegadas = [];
  stub.aoReceber((c) => chegadas.push({ rotulo: c.rotulo, t: relogioFalso.relogio() }));
  return chegadas;
}

test('CA5: 429 em POST de criação segura a fila: o GET seguinte só sai depois do reset', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const relogioFalso = criarRelogioFalso();
  const chegadas = anotarChegadas(relogioFalso);
  const { cliente } = criarTransporteDeTeste(stub, { relogioFalso });
  stub.definir('POST /mailbox', { status: 429, limiteReset: 5 });
  const [post, get] = await Promise.allSettled([
    cliente.requisitar('POST', '/mailbox', { corpo: { mail: ENDERECO }, repetir: false }),
    cliente.requisitar('GET', `/mailbox/${ENDERECO}`),
  ]);
  assert.equal(post.status, 'rejected');
  assert.equal(get.status, 'fulfilled');
  const t429 = chegadas.find((c) => c.rotulo === 'POST /mailbox').t;
  const tGet = chegadas.find((c) => c.rotulo === 'GET /mailbox/{m}').t;
  assert.ok(tGet - t429 >= 5000, `GET saiu ${tGet - t429} ms depois do 429`);
  assert.ok(relogioFalso.dormidos.includes(5000), `dormidos: ${relogioFalso.dormidos}`);
});

test('CA5: 429 em GET segura a fila: o envio do outro GET só sai depois do reset', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const relogioFalso = criarRelogioFalso();
  const chegadas = anotarChegadas(relogioFalso);
  const { cliente } = criarTransporteDeTeste(stub, { relogioFalso });
  stub.definir('GET /mailbox/{m}', ({ n }) => (n === 1 ? { status: 429, limiteReset: 5 } : undefined));
  await Promise.all([
    cliente.requisitar('GET', `/mailbox/${ENDERECO}`),
    cliente.requisitar('GET', `/mailbox/${ENDERECO}`),
  ]);
  const gets = chegadas.filter((c) => c.rotulo === 'GET /mailbox/{m}');
  assert.equal(gets.length, 3);
  for (const get of gets.slice(1)) assert.ok(get.t - gets[0].t >= 5000, `envio ${get.t - gets[0].t} ms depois do 429`);
});

test('CA3: corpo de resposta acima de 1 MiB vira resposta_invalida', TAG, async () => {
  const { cliente } = criarTransporteDeTeste(stub);
  stub.definir('GET /mailbox/{m}', { status: 200, corpo: { data: { texto: 'a'.repeat(LIMITE_CORPO_BYTES + 1) } } });
  const erro = await erroDe(cliente.requisitar('GET', `/mailbox/${ENDERECO}`));
  assert.ok(erro instanceof ErroSkymail);
  assert.equal(erro.tipo, 'resposta_invalida');
});

test('CA1: chave privada que não é base64 vira nao_autorizado sem efeito incerto e a linha de login é registrada', TAG, async () => {
  const linhas = [];
  const comChaveRuim = criarClienteSkymail({
    baseUrl: stub.baseUrl, usuario: USUARIO, senha: SENHA, chavePrivada: '@@', timeoutMs: 200, intervaloMs: 0,
    registrar: async (linha) => { linhas.push(linha); },
  });
  const erro = await erroDe(comChaveRuim.requisitar('GET', `/mailbox/${ENDERECO}`));
  assert.equal(erro.tipo, 'nao_autorizado');
  assert.equal(erro.efeitoIncerto, false);
  const login = linhas.find((l) => l.operacao === 'login');
  assert.ok(login, 'a linha de login deveria ser registrada');
  assert.equal(login.erroTipo, 'nao_autorizado');
});

test('CA6: o log do pino mascara mail, skymailSenha, skymailChavePrivada e skymailLogSegredo', TAG, () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  log.info({ mail: ENDERECO, skymailSenha: SENHA, corpo: { mail: ENDERECO }, config: { skymailChavePrivada: CHAVE_BASE64, skymailLogSegredo: 'SEGREDO-X' } }, 'chamada');
  const texto = captura.texto();
  for (const valor of [ENDERECO, SENHA, CHAVE_BASE64, 'SEGREDO-X']) assert.ok(!texto.includes(valor), `vazou ${valor}`);
  assert.ok(texto.includes('[mascarado]'));
});

// CIT-333 (P2): rótulos, lista branca de /dns e /smtp-out e timeout por requisição ----------------

const TAG_333 = { tag: '@CIT-333' };

test('CIT-333 P2: as 4 rotas de DNS e DKIM têm rota_modelo fixa, sem o domínio', TAG_333, async () => {
  stub.semearZona({ dominio: DOMINIO });
  const { cliente, registros } = criarTransporteDeTeste(stub);
  await cliente.requisitar('GET', `/dns/${DOMINIO}/entry?page=1&per_page=500`, { operacao: 'consultarEntradasDns', recursoTipo: 'dominio' });
  await cliente.requisitar('POST', `/dns/${DOMINIO}/entry/default-entries`, { operacao: 'criarEntradasPadrao', recursoTipo: 'dominio', corpo: { force: 'false' } });
  await cliente.requisitar('POST', `/smtp-out/dkim/${DOMINIO}/skymail/configuration`, { operacao: 'configurarDkim', recursoTipo: 'dominio' });
  await cliente.requisitar('GET', `/smtp-out/dkim/${DOMINIO}/skymail`, { operacao: 'consultarDkim', recursoTipo: 'dominio' });
  const rotas = registros.filter((r) => r.operacao !== 'login').map((r) => r.rotaModelo);
  assert.deepEqual(rotas, [
    'GET /dns/{d}/entry',
    'POST /dns/{d}/entry/default-entries',
    'POST /smtp-out/dkim/{d}/skymail/configuration',
    'GET /smtp-out/dkim/{d}/skymail',
  ]);
  for (const rota of rotas) assert.ok(!rota.includes(DOMINIO));
});

for (const [rotulo, metodo, caminho, corpo] of [
  ['POST /dns (criar zona)', 'POST', '/dns', { domain: DOMINIO }],
  ['DELETE /dns/{d} (apagar zona)', 'DELETE', `/dns/${DOMINIO}`, undefined],
  ['POST /dns/{d}/entry (entrada avulsa)', 'POST', `/dns/${DOMINIO}/entry`, { type: 'MX' }],
  ['DELETE /dns/{d}/entry/{id}', 'DELETE', `/dns/${DOMINIO}/entry/${ID_A_RAIZ_STUB}`, undefined],
  ['POST /smtp-out/spf/{d} (irreversível)', 'POST', `/smtp-out/spf/${DOMINIO}`, undefined],
  ['GET /smtp-out/{d}/dkim', 'GET', `/smtp-out/${DOMINIO}/dkim`, undefined],
  ['default-entries com force=true', 'POST', `/dns/${DOMINIO}/entry/default-entries`, { force: 'true' }],
  ['default-entries sem corpo', 'POST', `/dns/${DOMINIO}/entry/default-entries`, undefined],
  ['default-entries com campo a mais', 'POST', `/dns/${DOMINIO}/entry/default-entries`, { force: 'false', extra: '1' }],
  ['GET /dns/{d}/entry com método trocado (DELETE)', 'DELETE', `/dns/${DOMINIO}/entry`, undefined],
  ['DKIM com outro seletor', 'POST', `/smtp-out/dkim/${DOMINIO}/outro/configuration`, undefined],
  ['DKIM configuration com corpo', 'POST', `/smtp-out/dkim/${DOMINIO}/skymail/configuration`, { privateKey: 'x' }],
  ['prefixo em maiúsculas', 'POST', '/DNS', undefined],
  ['default-entries com query string', 'POST', `/dns/${DOMINIO}/entry/default-entries?force=true`, { force: 'false' }],
  ['DKIM configuration com query string', 'POST', `/smtp-out/dkim/${DOMINIO}/skymail/configuration?x=1`, undefined],
  ['GET com .. no caminho', 'GET', `/dns/outro.com.br/../${DOMINIO}/entry`, undefined],
  ['GET com . no caminho', 'GET', `/dns/${DOMINIO}/./entry`, undefined],
  ['GET com // no caminho', 'GET', `/dns//${DOMINIO}/entry`, undefined],
  ['GET com % no caminho', 'GET', `/dns/${DOMINIO}%2fx/entry`, undefined],
  ['GET com %2e%2e no caminho', 'GET', '/dns/%2e%2e/entry', undefined],
  ['domínio com caractere fora de [a-z0-9.-]', 'GET', '/dns/Exemplo_Cliente.com.br/entry', undefined],
]) {
  test(`CIT-333 P2: ${rotulo} é recusado sem envio nem login`, TAG_333, async () => {
    const { cliente, registros } = criarTransporteDeTeste(stub);
    const erro = await erroDe(cliente.requisitar(metodo, caminho, { corpo, operacao: 'consultarEntradasDns', recursoTipo: 'dominio' }));
    assert.ok(erro instanceof ErroSkymail);
    assert.equal(erro.tipo, 'recusado');
    assert.equal(stub.chamadas.length, 0);
    assert.equal(registros.length, 0);
  });
}

test('CIT-333 P2: timeoutMs por requisição vale só para ela; as demais seguem o do construtor', TAG_333, async () => {
  stub.semearZona({ dominio: DOMINIO });
  stub.definir('GET /dns/{d}/entry', { atrasoMs: 1500 });
  const { cliente } = criarTransporteDeTeste(stub);
  const lenta = await cliente.requisitar('GET', `/dns/${DOMINIO}/entry`, { operacao: 'consultarEntradasDns', recursoTipo: 'dominio', timeoutMs: 10000 });
  assert.equal(lenta.status, 200);
  const erro = await erroDe(cliente.requisitar('GET', `/dns/${DOMINIO}/entry`, { operacao: 'consultarEntradasDns', recursoTipo: 'dominio' }));
  assert.equal(erro.tipo, 'timeout');
});
