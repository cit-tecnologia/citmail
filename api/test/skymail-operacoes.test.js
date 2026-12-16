// CIT-67, CA4, CA11 e CA12: operações do adaptador da Skymail (consulta antes de criar,
// exclusão repetível, validação local e isolamento da PoC) contra o stub HTTP local.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErroSkymail } from '../src/skymail/erros.js';
import { SELETOR_DKIM } from '../src/skymail/vocabulario.js';
import { criarStubSkymail, DKIM_PRIVADA_STUB, DKIM_REGISTRO_STUB } from './stub-skymail.js';
import {
  ACCOUNTTYPE, CHAVE_BASE64, CLIENT_ID, DOMINIO, ENDERECO, SENHA_CAIXA,
  contexto, criarAdaptadorDeTeste, erroDe,
} from './skymail-fixtures.js';

const TAG = { tag: '@CIT-67' };
const PASTA_API = fileURLToPath(new URL('..', import.meta.url));
const TARDIA = { respostaTardiaMs: 1800 }; // acima do timeout de teste (1000 ms): efeito aplicado, resposta perdida
let stub;

before(async () => {
  stub = await criarStubSkymail({ chavePrivada: CHAVE_BASE64 });
});
after(() => stub.fechar());
beforeEach(() => stub.limpar());

const novaCaixa = () => ({ endereco: ENDERECO, senha: SENHA_CAIXA, accounttype: ACCOUNTTYPE });

// CA4 -----------------------------------------------------------------------------------------

test('CA4: criarCaixa que estoura o timeout rejeita repetivel com efeito incerto e a repetição devolve jaExistia com 1 POST', TAG, async () => {
  stub.definir('POST /mailbox', TARDIA);
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.criarCaixa(novaCaixa(), contexto()));
  assert.ok(erro instanceof ErroSkymail);
  assert.equal(erro.tipo, 'timeout');
  assert.equal(erro.repetivel, true);
  assert.equal(erro.efeitoIncerto, true);

  const segunda = await adaptador.criarCaixa(novaCaixa(), contexto());
  assert.equal(segunda.jaExistia, true);
  assert.equal(stub.chamadasDe('POST /mailbox').length, 1);
});

test('CA4: criarDominio que estoura o timeout, repetido, devolve jaExistia com 1 POST', TAG, async () => {
  stub.definir('POST /domain', TARDIA);
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.criarDominio({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto()));
  assert.equal(erro.tipo, 'timeout');
  assert.equal(erro.efeitoIncerto, true);

  const segunda = await adaptador.criarDominio({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto());
  assert.equal(segunda.jaExistia, true);
  assert.equal(stub.chamadasDe('POST /domain').length, 1);
});

test('CA4: criarPropriedade que estoura o timeout, repetida, devolve jaExistia com o TXT do GET e 1 POST', TAG, async () => {
  stub.definir('POST /domain/{d}/property', TARDIA);
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.criarPropriedade({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto()));
  assert.equal(erro.tipo, 'timeout');
  assert.equal(erro.efeitoIncerto, true);

  const segunda = await adaptador.criarPropriedade({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto());
  assert.deepEqual(segunda, { jaExistia: true, txt: stub.txtDe(DOMINIO) });
  assert.equal(stub.chamadasDe('POST /domain/{d}/property').length, 1);
});

test('CA4: criarPropriedade com propriedade existente sem TXT no GET rejeita conflito permanente e não faz POST', TAG, async () => {
  stub.semearPropriedade({ dominio: DOMINIO, txt: null });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.criarPropriedade({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto()));
  assert.equal(erro.tipo, 'conflito');
  assert.equal(erro.repetivel, false);
  assert.equal(erro.efeitoIncerto, false);
  assert.equal(stub.chamadasDe('POST /domain/{d}/property').length, 0);
});

test('CA4: criarDominio de domínio existente com o mesmo clientId devolve jaExistia sem POST', TAG, async () => {
  stub.semearDominio({ dominio: DOMINIO, clientId: CLIENT_ID });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const resultado = await adaptador.criarDominio({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto());
  assert.equal(resultado.jaExistia, true);
  assert.equal(stub.chamadasDe('POST /domain').length, 0);
});

test('CA4: criarDominio de domínio de outro clientId rejeita conflito e não faz POST', TAG, async () => {
  stub.semearDominio({ dominio: DOMINIO, clientId: 'outro-cliente' });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.criarDominio({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto()));
  assert.equal(erro.tipo, 'conflito');
  assert.equal(erro.repetivel, false);
  assert.equal(stub.chamadasDe('POST /domain').length, 0);
});

test('CA4: criarCaixa de caixa na lixeira rejeita conflito e não faz POST', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO, excluida: true });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.criarCaixa(novaCaixa(), contexto()));
  assert.equal(erro.tipo, 'conflito');
  assert.equal(stub.chamadasDe('POST /mailbox').length, 0);
});

test('CA4: criarCaixa de caixa já ativa devolve jaExistia sem POST', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const resultado = await adaptador.criarCaixa(novaCaixa(), contexto());
  assert.equal(resultado.jaExistia, true);
  assert.equal(stub.chamadasDe('POST /mailbox').length, 0);
});

test('CA4: 409 no POST /mailbox vira jaExistia depois de nova consulta', TAG, async () => {
  stub.definir('POST /mailbox', () => {
    stub.semearCaixa({ endereco: ENDERECO }); // outra tentativa criou a caixa entre a consulta e o POST
    return { status: 409 };
  });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const resultado = await adaptador.criarCaixa(novaCaixa(), contexto());
  assert.equal(resultado.jaExistia, true);
  assert.equal(stub.chamadasDe('POST /mailbox').length, 1);
});

test('CA4: excluirCaixa repetida após timeout no DELETE conclui removendo da lixeira', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  stub.definir('DELETE /mailbox/{m}', ({ n }) => (n === 1 ? TARDIA : undefined));
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.excluirCaixa({ endereco: ENDERECO, definitiva: true }, contexto()));
  assert.equal(erro.tipo, 'timeout');
  assert.equal(erro.efeitoIncerto, true);
  assert.equal(stub.estaNaLixeira(ENDERECO), true);

  await adaptador.excluirCaixa({ endereco: ENDERECO, definitiva: true }, contexto());
  assert.equal(stub.estaNaLixeira(ENDERECO), false);
  assert.equal(stub.chamadasDe('DELETE /mailbox/deleted/{m}').length, 1);
});

test('CA4: excluirCaixa de caixa que não existe em lugar nenhum devolve jaRemovida', TAG, async () => {
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const resultado = await adaptador.excluirCaixa({ endereco: ENDERECO, definitiva: true }, contexto());
  assert.equal(resultado.jaRemovida, true);
});

test('CA4: 404 no DELETE definitivo da lixeira devolve jaRemovida', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO, excluida: true });
  stub.definir('DELETE /mailbox/deleted/{m}', { status: 404 });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const resultado = await adaptador.excluirCaixa({ endereco: ENDERECO, definitiva: true }, contexto());
  assert.equal(resultado.jaRemovida, true);
});

for (const [nome, rota, excluida] of [['lógico', 'DELETE /mailbox/{m}', false], ['definitivo', 'DELETE /mailbox/deleted/{m}', true]]) {
  test(`CIT-85: success:false no DELETE ${nome} é resposta_invalida com efeito incerto`, { tag: '@CIT-85' }, async () => {
    stub.semearCaixa({ endereco: ENDERECO, excluida });
    stub.definir(rota, { semEfeito: true, corpo: { success: false } });
    const { adaptador } = criarAdaptadorDeTeste(stub);
    const erro = await erroDe(adaptador.excluirCaixa({ endereco: ENDERECO, definitiva: true }, contexto()));
    assert.deepEqual([erro.tipo, erro.efeitoIncerto], ['resposta_invalida', true]);
  });
}

test('CA4: GET /domain sem clientId rejeita resposta_invalida e não faz POST', TAG, async () => {
  stub.definir('GET /domain/{d}', { status: 200, corpo: { data: { domain: DOMINIO } } });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.criarDominio({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto()));
  assert.equal(erro.tipo, 'resposta_invalida');
  assert.equal(stub.chamadasDe('POST /domain').length, 0);
});

test('CA4: 422 no POST /domain com o domínio do mesmo dono na nova consulta devolve jaExistia', TAG, async () => {
  stub.definir('GET /domain/{d}', ({ n }) => (n === 1 ? undefined : { status: 200, corpo: { data: { domain: DOMINIO, clientId: CLIENT_ID } } }));
  stub.definir('POST /domain', { status: 422 });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const resultado = await adaptador.criarDominio({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto());
  assert.equal(resultado.jaExistia, true);
});

test('CA4: 422 no POST /domain sem o domínio na nova consulta rejeita http_4xx com status 422', TAG, async () => {
  stub.definir('POST /domain', { status: 422 });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.criarDominio({ dominio: DOMINIO, clientId: CLIENT_ID }, contexto()));
  assert.equal(erro.tipo, 'http_4xx');
  assert.equal(erro.status, 422);
});

test('CA4: 409 no POST /mailbox com a caixa ausente na nova consulta rejeita conflito repetível com efeito incerto', TAG, async () => {
  stub.definir('POST /mailbox', { status: 409 });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const erro = await erroDe(adaptador.criarCaixa(novaCaixa(), contexto()));
  assert.equal(erro.tipo, 'conflito');
  assert.equal(erro.repetivel, true);
  assert.equal(erro.efeitoIncerto, true);
});

// CA11 ----------------------------------------------------------------------------------------

test('CA11: domínio em maiúsculas é normalizado para a rota e para o log', TAG, async () => {
  stub.semearDominio({ dominio: DOMINIO, clientId: CLIENT_ID });
  const { adaptador, pool } = criarAdaptadorDeTeste(stub);
  await adaptador.obterDominio({ dominio: 'Exemplo.COM.br' }, contexto());
  assert.equal(stub.chamadasDe('GET /domain/{d}')[0].caminho, `/domain/${DOMINIO}`);
  const parametros = pool.consultas.flatMap((c) => c.parametros ?? []);
  assert.ok(parametros.includes(DOMINIO));
  assert.ok(!parametros.includes('Exemplo.COM.br'));
});

test('CA11: endereço em maiúsculas é normalizado para minúsculas na rota', TAG, async () => {
  stub.semearCaixa({ endereco: ENDERECO });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  await adaptador.obterCaixa({ endereco: 'Caixa-Marcador@Exemplo.COM.br' }, contexto());
  assert.equal(stub.chamadasDe('GET /mailbox/{m}')[0].caminho, `/mailbox/${ENDERECO}`);
});

const ENTRADAS_INVALIDAS = [
  ['domínio com pontos seguidos', (a) => a.obterDominio({ dominio: 'Exemplo..com' }, contexto()), 'Exemplo..com'],
  ['endereço sem arroba', (a) => a.obterCaixa({ endereco: 'sem-arroba' }, contexto()), 'sem-arroba'],
  ['clientId com espaço em criarDominio', (a) => a.criarDominio({ dominio: DOMINIO, clientId: 'a b' }, contexto()), 'a b'],
  ['clientId com espaço em criarPropriedade', (a) => a.criarPropriedade({ dominio: DOMINIO, clientId: 'a&b=c' }, contexto()), 'a&b=c'],
  ['domínio com o sinal de Kelvin (U+212A)', (a) => a.obterDominio({ dominio: '\u212Aelvin.com.br' }, contexto()), '\u212Aelvin'],
  ['endereço com o sinal de Kelvin (U+212A)', (a) => a.obterCaixa({ endereco: `\u212Aelvin@${DOMINIO}` }, contexto()), '\u212Aelvin'],
];

for (const [nome, chamar, valor] of ENTRADAS_INVALIDAS) {
  test(`CA11: ${nome} rejeita invalido sem enviar requisição e sem o valor na mensagem`, TAG, async () => {
    const { adaptador } = criarAdaptadorDeTeste(stub);
    const erro = await erroDe(chamar(adaptador));
    assert.ok(erro instanceof ErroSkymail);
    assert.equal(erro.tipo, 'invalido');
    assert.equal(erro.repetivel, false);
    assert.ok(!erro.message.includes(valor));
    assert.equal(stub.chamadas.length, 0);
  });
}

// CA12 ----------------------------------------------------------------------------------------

test('CA12: api/src não importa de api/poc', TAG, () => {
  const arquivos = readdirSync(join(PASTA_API, 'src'), { recursive: true }).filter((nome) => nome.endsWith('.js'));
  assert.ok(arquivos.length > 0);
  assert.ok(arquivos.some((nome) => nome.replaceAll('\\', '/').startsWith('skymail/')), 'api/src/skymail deveria existir');
  for (const nome of arquivos) {
    const texto = readFileSync(join(PASTA_API, 'src', nome), 'utf8');
    assert.doesNotMatch(texto, /poc\/skymail|from\s+['"][./]*poc\/|import\(\s*['"][./]*poc\//, `${nome} importa a PoC`);
  }
});

// CIT-68 (P2): consulta de licença -------------------------------------------------------------

const LICENCA = { clientId: 9001, productId: 103 };

test('CIT-68 P2: consultarLicenca devolve contratadas e emUso lidos de amount e count do produto', { tag: '@CIT-68' }, async () => {
  stub.semearLicenca({ productId: 103, amount: 3, count: 2 });
  const { adaptador } = criarAdaptadorDeTeste(stub);

  const licenca = await adaptador.consultarLicenca(LICENCA, contexto());

  assert.deepEqual(licenca, { contratadas: 3, emUso: 2 });
  assert.equal(stub.chamadasDe('GET /client/{id}/product/{p}').length, 1);
  assert.equal(stub.chamadasDe('GET /client/{id}/product/{p}')[0].caminho, '/client/9001/product/103');
});

for (const [rotulo, corpo] of [
  ['amount não inteiro', { amount: 'três', count: 2 }],
  ['count negativo', { amount: 3, count: -1 }],
  ['count ausente', { amount: 3 }],
  ['amount fracionário', { amount: 2.5, count: 1 }],
]) {
  test(`CIT-68 P2: consultarLicenca com ${rotulo} rejeita resposta_invalida`, { tag: '@CIT-68' }, async () => {
    stub.definir('GET /client/{id}/product/{p}', { status: 200, corpo: { data: corpo } });
    const { adaptador } = criarAdaptadorDeTeste(stub);

    const erro = await erroDe(adaptador.consultarLicenca(LICENCA, contexto()));

    assert.ok(erro instanceof ErroSkymail);
    assert.equal(erro.tipo, 'resposta_invalida');
  });
}

test('CIT-68 P2: consultarLicenca de produto inexistente (404) rejeita nao_encontrado', { tag: '@CIT-68' }, async () => {
  const { adaptador } = criarAdaptadorDeTeste(stub);

  const erro = await erroDe(adaptador.consultarLicenca(LICENCA, contexto()));

  assert.ok(erro instanceof ErroSkymail);
  assert.equal(erro.tipo, 'nao_encontrado');
});

test('CIT-68 P2: consultarLicenca com productId inválido rejeita invalido sem enviar requisição', { tag: '@CIT-68' }, async () => {
  const { adaptador } = criarAdaptadorDeTeste(stub);

  const erro = await erroDe(adaptador.consultarLicenca({ clientId: 9001, productId: '../x' }, contexto()));

  assert.equal(erro.tipo, 'invalido');
  assert.equal(stub.chamadas.length, 0);
});

// CIT-333 (P2): DNS e DKIM -------------------------------------------------------------------

const TAG_333 = { tag: '@CIT-333' };
const entradasFicticias = (n, inicio = 0) => Array.from({ length: n }, (_, i) => ({
  id: (inicio + i + 1).toString(16).padStart(32, '0'), name: `h${inicio + i}.${DOMINIO}.`, type: 'cname', value: 'x.emailemnuvem.com.br', ttl: '300',
}));

test('CIT-333 P2: consultarEntradasDns pagina até count (2 páginas) e normaliza tipo, nome, ttl e prioridade', TAG_333, async () => {
  stub.definir('GET /dns/{d}/entry', ({ query }) => ({
    status: 200, corpo: { count: 600, data: query.page === '1' ? entradasFicticias(500) : entradasFicticias(100, 500) },
  }));
  const { adaptador } = criarAdaptadorDeTeste(stub);
  const entradas = await adaptador.consultarEntradasDns({ dominio: DOMINIO }, contexto());
  assert.equal(entradas.length, 600);
  assert.deepEqual(entradas[0], { id: '1'.padStart(32, '0'), tipo: 'CNAME', nome: `h0.${DOMINIO}`, valor: 'x.emailemnuvem.com.br', ttl: 300, prioridade: null });
  assert.deepEqual(stub.chamadasDe('GET /dns/{d}/entry').map((c) => c.query.page), ['1', '2']);
});

for (const [rotulo, comportamento] of [
  ['count acima de 1000 (3 páginas)', () => ({ status: 200, corpo: { count: 1001, data: entradasFicticias(500) } })],
  ['count ausente', () => ({ status: 200, corpo: { data: entradasFicticias(1) } })],
  ['total que muda entre páginas', ({ query }) => ({ status: 200, corpo: { count: query.page === '1' ? 600 : 601, data: entradasFicticias(500) } })],
  ['id repetido', () => ({ status: 200, corpo: { count: 2, data: [...entradasFicticias(1), ...entradasFicticias(1)] } })],
  ['id fora do formato', () => ({ status: 200, corpo: { count: 1, data: [{ id: 'xyz', type: 'A', name: DOMINIO, value: '192.0.2.1' }] } })],
  ['lista menor que o total', () => ({ status: 200, corpo: { count: 3, data: entradasFicticias(2) } })],
]) {
  test(`CIT-333 P2: consultarEntradasDns com ${rotulo} rejeita resposta_invalida`, TAG_333, async () => {
    stub.definir('GET /dns/{d}/entry', comportamento);
    const { adaptador } = criarAdaptadorDeTeste(stub);
    const erro = await erroDe(adaptador.consultarEntradasDns({ dominio: DOMINIO }, contexto()));
    assert.equal(erro.tipo, 'resposta_invalida');
    assert.ok(stub.chamadasDe('GET /dns/{d}/entry').length <= 2);
  });
}

test('CIT-333 P2: consultarEntradasDns sem zona (404) rejeita nao_encontrado', TAG_333, async () => {
  const { adaptador } = criarAdaptadorDeTeste(stub);
  assert.equal((await erroDe(adaptador.consultarEntradasDns({ dominio: DOMINIO }, contexto()))).tipo, 'nao_encontrado');
});

test('CIT-333 P2: criarEntradasPadrao acrescenta as entradas sem sobrescrever o MX existente e troca os NS', TAG_333, async () => {
  stub.semearZona({ dominio: DOMINIO, entradas: [
    { type: 'MX', name: DOMINIO, value: 'mx.outro-provedor.com.br', priority: 10 },
    { type: 'NS', name: DOMINIO, value: 'ns1.skymail.net.br' },
  ] });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  await adaptador.criarEntradasPadrao({ dominio: DOMINIO }, contexto());
  const entradas = await adaptador.consultarEntradasDns({ dominio: DOMINIO }, contexto());
  assert.deepEqual(entradas.filter((e) => e.tipo === 'MX').map((e) => e.valor), ['mx.outro-provedor.com.br']);
  assert.deepEqual(entradas.filter((e) => e.tipo === 'NS').map((e) => e.valor).sort(),
    ['ns1.emailemnuvem.com.br', 'ns2.emailemnuvem.com.br', 'ns3.emailemnuvem.com.br']);
  assert.equal(stub.chamadasDe('POST /dns/{d}/entry/default-entries').length, 1);
});

test('CIT-333 P2: criarEntradasPadrao com timeout rejeita timeout com efeito incerto, sem repetir o POST', TAG_333, async () => {
  stub.semearZona({ dominio: DOMINIO });
  stub.definir('POST /dns/{d}/entry/default-entries', TARDIA);
  const { adaptador } = criarAdaptadorDeTeste(stub, { extras: { timeoutEntradasPadraoMs: 1000 } });
  const erro = await erroDe(adaptador.criarEntradasPadrao({ dominio: DOMINIO }, contexto()));
  assert.equal(erro.tipo, 'timeout');
  assert.equal(erro.efeitoIncerto, true);
  assert.equal(stub.chamadasDe('POST /dns/{d}/entry/default-entries').length, 1);
});

test('CIT-333 P2: criarEntradasPadrao usa timeout próprio maior que o padrão do transporte', TAG_333, async () => {
  stub.semearZona({ dominio: DOMINIO });
  stub.definir('POST /dns/{d}/entry/default-entries', { atrasoMs: 1500 });
  const { adaptador } = criarAdaptadorDeTeste(stub, { extras: { timeoutEntradasPadraoMs: 10000 } });
  assert.deepEqual(await adaptador.criarEntradasPadrao({ dominio: DOMINIO }, contexto()), {});
});

test('CIT-333 P2: consultarDkim antes do POST é nao_encontrado; depois, configurado sem a chave privada', TAG_333, async () => {
  const { adaptador } = criarAdaptadorDeTeste(stub);
  assert.equal((await erroDe(adaptador.consultarDkim({ dominio: DOMINIO }, contexto()))).tipo, 'nao_encontrado');
  const configurado = await adaptador.configurarDkim({ dominio: DOMINIO }, contexto());
  const lido = await adaptador.consultarDkim({ dominio: DOMINIO }, contexto());
  assert.deepEqual(configurado, {});
  assert.deepEqual(lido, { configurado: true, seletor: SELETOR_DKIM, registro: DKIM_REGISTRO_STUB });
  for (const retorno of [configurado, lido]) {
    assert.ok(!JSON.stringify(retorno).includes(DKIM_PRIVADA_STUB));
    assert.ok(!/priv|secret/i.test(JSON.stringify(retorno)));
  }
});

test('CIT-333 P2: consultarDkim com 200 success:false devolve configurado false', TAG_333, async () => {
  stub.semearDkim({ dominio: DOMINIO, aposPost: 'success_false' });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  await adaptador.configurarDkim({ dominio: DOMINIO }, contexto());
  assert.deepEqual(await adaptador.consultarDkim({ dominio: DOMINIO }, contexto()), { configurado: false, seletor: 'skymail', registro: null });
});

test('CIT-333 P2: consultarDkim com success:true sem registro devolve configurado false com semRegistro', TAG_333, async () => {
  stub.definir('GET /smtp-out/dkim/{d}/skymail', { status: 200, corpo: { success: true, data: {} } });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  assert.deepEqual(await adaptador.consultarDkim({ dominio: DOMINIO }, contexto()),
    { configurado: false, seletor: 'skymail', registro: null, semRegistro: true });
});

test('CIT-333 P2: consultarDkim com success:true e registro vazio rejeita resposta_invalida', TAG_333, async () => {
  stub.definir('GET /smtp-out/dkim/{d}/skymail', { status: 200, corpo: { success: true, data: { record: '' } } });
  const { adaptador } = criarAdaptadorDeTeste(stub);
  assert.equal((await erroDe(adaptador.consultarDkim({ dominio: DOMINIO }, contexto()))).tipo, 'resposta_invalida');
});

test('CIT-333 P2: a chave privada do DKIM não vai ao registro do log de chamadas', TAG_333, async () => {
  const registros = [];
  const { adaptador } = criarAdaptadorDeTeste(stub, { extras: { registrar: async (linha) => { registros.push(linha); } } });
  await adaptador.configurarDkim({ dominio: DOMINIO }, contexto());
  await adaptador.consultarDkim({ dominio: DOMINIO }, contexto());
  assert.ok(registros.length >= 2);
  assert.ok(!JSON.stringify(registros).includes(DKIM_PRIVADA_STUB));
});
