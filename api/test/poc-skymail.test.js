// Testes de unidade da PoC Skymail (CIT-48, passo 1a). Sem rede (sem-rede.js),
// `fetch` simulado e dados fictícios curtos ou montados por concatenação, para
// não casar as regras do .gitleaks.toml.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MASCARA, redigir, registrarSegredo } from '../poc/skymail/redacao.js';
import { assinarHS256, gerarToken } from '../poc/skymail/jwt.js';
import { BASE_PADRAO, criarCliente, esperaDoReset } from '../poc/skymail/cliente.js';
import {
  confirmarDono,
  dominioDoAlvo,
  exigirCaixaTeste,
  exigirDominioTeste,
  exigirIdPoc,
  exigirLicencaSobrando,
  licencaSobrando,
  recusarSegredoEmArgumento,
  verificarRequisicao,
} from '../poc/skymail/travas.js';
import { executar } from '../poc/skymail/comandos.js';

const PASTA_API = join(dirname(fileURLToPath(import.meta.url)), '..');
const REDACAO = pathToFileURL(join(PASTA_API, 'poc', 'skymail', 'redacao.js')).href;

// Valores fictícios montados em tempo de execução.
const ficticio = (...partes) => partes.join('-');
const SENHA_FICTICIA = ficticio('s3', 'nh4', 'fic');
const CHAVE_FICTICIA = ficticio('ch', 'av3', 'fic');
const USUARIO_FICTICIO = ficticio('us', 'r', 'fic');
const JTI_FICTICIO = ficticio('jt', 'i0', 'fic');
const AMBIENTE_FICTICIO = Object.fromEntries([
  ['CITMAIL_ADMIN_USERNAME', USUARIO_FICTICIO],
  ['CITMAIL_ADMIN_PASSWORD', SENHA_FICTICIA],
  ['CITMAIL_PRIVATE_KEY', CHAVE_FICTICIA],
]);

function respostaJson(status, corpo, cabecalhos = {}) {
  return new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json', ...cabecalhos } });
}

// Relógio virtual: `dormir` avança o tempo na hora, sem esperar de verdade.
function relogioFalso() {
  const relogio = { agora: 1_000_000, esperas: [] };
  relogio.ler = () => relogio.agora;
  relogio.dormir = async (ms) => {
    relogio.esperas.push(ms);
    relogio.agora += ms;
  };
  return relogio;
}

// `fetch` falso: cada chamada passa pela função `responder`, que devolve uma Response.
function fetchFalso(responder) {
  const chamadas = [];
  const falso = async (url, opcoes = {}) => {
    const chamada = { url, metodo: opcoes.method, cabecalhos: opcoes.headers ?? {}, corpo: opcoes.body };
    chamadas.push(chamada);
    return responder(chamada, chamadas.length);
  };
  falso.chamadas = chamadas;
  return falso;
}

function loginOk() {
  return respostaJson(200, { success: true, data: { jti: JTI_FICTICIO } });
}

function novoCliente(responder, extras = {}) {
  const relogio = relogioFalso();
  const fetch = fetchFalso(responder);
  const cliente = criarCliente({
    usuario: USUARIO_FICTICIO,
    senha: SENHA_FICTICIA,
    chavePrivada: CHAVE_FICTICIA,
    fetch,
    agora: relogio.ler,
    dormir: relogio.dormir,
    ...extras,
  });
  return { cliente, fetch, relogio };
}

function rodarFilho(codigo, ambiente) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', codigo], {
    env: { PATH: process.env.PATH, ...ambiente },
    encoding: 'utf8',
  });
}

// --- Redação (CA8) ---

test('CA8: redigir mascara Authorization, password, jti e token em cabeçalho, JSON e query string', () => {
  const portador = ficticio('abc', 'def');
  const texto = [
    `Authorization: bearer ${portador}`,
    `{"password":"${'pw' + '1'}","jti":"${'j' + 'x9'}"}`,
    `POST /auth/login?username=u&password=${'q' + 'w'}&token=${'t' + 'k'}`,
  ].join('\n');

  const saida = redigir(texto);

  assert.ok(!saida.includes(portador));
  assert.ok(!saida.includes('pw1'));
  assert.ok(!saida.includes('jx9'));
  assert.ok(!saida.includes('password=qw'));
  assert.ok(!saida.includes('token=tk'));
  assert.match(saida, /Authorization: bearer \[redigido\]/);
});

test('CA8: redigir mascara JWT e valores registrados também codificados em URL, em JSON e em stack trace', () => {
  const valor = ficticio('v@l', 'r"eg', 'fic');
  registrarSegredo(valor);
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJqdGkiOiJ4In0', 'c2ln'].join('.');
  const erro = new Error(`falhou com ${valor}`);
  const texto = [
    erro.stack,
    JSON.stringify({ campo: valor }),
    `/caminho?x=${encodeURIComponent(valor)}`,
    `form x=${new URLSearchParams({ v: valor }).toString().slice(2)}`,
    `jwt ${jwt}`,
  ].join('\n');

  const saida = redigir(texto);

  assert.ok(!saida.includes(valor));
  assert.ok(!saida.includes(encodeURIComponent(valor)));
  assert.ok(!saida.includes(JSON.stringify(valor).slice(1, -1)));
  assert.ok(!saida.includes(jwt));
  assert.ok(saida.split(MASCARA).length > 4);
});

test('CA8: instalada, a redação cobre console, stdout, stderr e erro não tratado (uncaughtException)', () => {
  const resultado = rodarFilho(
    `import { instalar } from ${JSON.stringify(REDACAO)};
     instalar();
     console.log('log', process.env.CITMAIL_ADMIN_PASSWORD);
     process.stdout.write('out ' + process.env.CITMAIL_PRIVATE_KEY + '\\n');
     console.error('err', process.env.CITMAIL_ADMIN_USERNAME);
     throw new Error('quebrou com ' + process.env.CITMAIL_ADMIN_PASSWORD);`,
    AMBIENTE_FICTICIO,
  );
  const saida = resultado.stdout + resultado.stderr;

  assert.equal(resultado.status, 1);
  for (const valor of [SENHA_FICTICIA, CHAVE_FICTICIA, USUARIO_FICTICIO]) assert.ok(!saida.includes(valor));
  assert.match(resultado.stdout, /log \[redigido\]/);
  assert.match(resultado.stderr, /erro não tratado: Error: quebrou com \[redigido\]/);
});

test('CA8: instalada, a redação cobre promessa rejeitada sem tratamento (unhandledRejection)', () => {
  const resultado = rodarFilho(
    `import { instalar } from ${JSON.stringify(REDACAO)};
     instalar();
     Promise.reject(new Error('rejeitou com ' + process.env.CITMAIL_PRIVATE_KEY));`,
    AMBIENTE_FICTICIO,
  );

  assert.equal(resultado.status, 1);
  assert.ok(!resultado.stderr.includes(CHAVE_FICTICIA));
  assert.match(resultado.stderr, /promessa rejeitada sem tratamento: Error: rejeitou com \[redigido\]/);
});

// --- JWT ---

test('JWT: assinarHS256 reproduz o vetor HS256 da RFC 7515, apêndice A.1', () => {
  const cabecalho = '{"typ":"JWT",\r\n "alg":"HS256"}';
  const payload = '{"iss":"joe",\r\n "exp":1300819380,\r\n "http://example.com/is_root":true}';
  // Chave (JWK "k") e JWS publicados no RFC, divididos para não casar regras de segredo.
  const k = ['AyM1SysPpbyDfgZld3umj1qzKObwVMkoqQ-EstJQLr_T', '-1qS0gZH75aKtMN3Yj0iPS4hcgUuTwjAzZr1Z9CAow'].join('');
  const esperado = [
    'eyJ0eXAiOiJKV1QiLA0KICJhbGciOiJIUzI1NiJ9',
    'eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ',
    'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
  ].join('.');

  assert.equal(assinarHS256(cabecalho, payload, Buffer.from(k, 'base64url')), esperado);
});

test('JWT: gerarToken assina com os bytes da chave decodificada de base64, não com o texto', () => {
  const bytes = Buffer.from([1, 2, 3, 250, 251, 252, 9, 8]);
  const chaveBase64 = bytes.toString('base64');
  const token = gerarToken('j1', chaveBase64);

  const cabecalho = JSON.stringify({ alg: 'HS256', typ: 'JWT' });
  const payload = JSON.stringify({ jti: 'j1' });
  assert.equal(token, assinarHS256(cabecalho, payload, bytes));
  assert.notEqual(token, assinarHS256(cabecalho, payload, chaveBase64));
  assert.throws(() => gerarToken('j1', '!!!'), /base64/);
});

// --- Cliente HTTP (CA1) ---

test('CA1: cliente usa a base /v1, corpo x-www-form-urlencoded no login e Authorization bearer nas chamadas', async () => {
  const { cliente, fetch } = novoCliente((chamada) =>
    chamada.url.endsWith('/auth/login') ? loginOk() : respostaJson(200, { success: true, data: [] }),
  );

  await cliente.requisitar('GET', '/client/7/product');

  const [login, leitura] = fetch.chamadas;
  assert.equal(BASE_PADRAO, 'https://api.skymail.net.br/v1');
  assert.equal(login.url, `${BASE_PADRAO}/auth/login`);
  assert.equal(login.metodo, 'POST');
  assert.equal(login.cabecalhos['Content-Type'], 'application/x-www-form-urlencoded');
  const corpo = new URLSearchParams(login.corpo);
  assert.equal(corpo.get('username'), USUARIO_FICTICIO);
  assert.equal(corpo.get('password'), SENHA_FICTICIA);
  assert.equal(login.cabecalhos.Authorization, undefined);
  assert.equal(leitura.url, `${BASE_PADRAO}/client/7/product`);
  assert.match(leitura.cabecalhos.Authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
});

test('CA1: fila serial com no máximo 1 requisição por segundo, sem chamadas sobrepostas', async () => {
  let emAndamento = 0;
  let maximoSimultaneo = 0;
  const instantes = [];
  const { cliente, relogio } = novoCliente(async (chamada) => {
    emAndamento++;
    maximoSimultaneo = Math.max(maximoSimultaneo, emAndamento);
    instantes.push(relogio.agora);
    await new Promise((resolve) => setImmediate(resolve));
    emAndamento--;
    return chamada.url.endsWith('/auth/login') ? loginOk() : respostaJson(200, { success: true });
  });

  await Promise.all([1, 2, 3].map((n) => cliente.requisitar('GET', `/client/${n}/product`)));

  assert.equal(instantes.length, 4);
  assert.equal(maximoSimultaneo, 1);
  for (let i = 1; i < instantes.length; i++) assert.ok(instantes[i] - instantes[i - 1] >= 1000);
});

test('CA1: 429 espera o X-RateLimit-Reset e repete; para após 3 tentativas', async () => {
  let leituras = 0;
  const { cliente, relogio } = novoCliente((chamada) => {
    if (chamada.url.endsWith('/auth/login')) return loginOk();
    leituras++;
    return leituras < 3 ? respostaJson(429, {}, { 'X-RateLimit-Reset': '5' }) : respostaJson(200, { success: true });
  });

  const resposta = await cliente.requisitar('GET', '/client/7/product');
  assert.equal(resposta.status, 200);
  assert.equal(relogio.esperas.filter((ms) => ms === 5000).length, 2);

  const sempre429 = novoCliente((chamada) =>
    chamada.url.endsWith('/auth/login') ? loginOk() : respostaJson(429, {}),
  );
  await assert.rejects(sempre429.cliente.requisitar('GET', '/client/7/product'), (erro) => erro.status === 429);
  assert.equal(sempre429.fetch.chamadas.filter((c) => c.url.endsWith('/product')).length, 3);
  assert.deepEqual(sempre429.relogio.esperas.filter((ms) => ms >= 2000), [2000, 4000]);
});

test('CA1: X-RateLimit-Reset aceita segundos restantes ou instante Unix; sem cabeçalho usa 2/4/8 s', () => {
  assert.equal(esperaDoReset('3', 0, 0), 3000);
  assert.equal(esperaDoReset('1700000010', 1_700_000_000_000, 0), 10_000);
  assert.equal(esperaDoReset(null, 0, 0), 2000);
  assert.equal(esperaDoReset(undefined, 0, 2), 8000);
});

test('CA1: token recusado (401) faz relogin uma única vez; segunda recusa aborta', async () => {
  let leituras = 0;
  const { cliente, fetch } = novoCliente((chamada) => {
    if (chamada.url.endsWith('/auth/login')) return loginOk();
    leituras++;
    return leituras === 1 ? respostaJson(401, { success: false }) : respostaJson(200, { success: true });
  });
  assert.equal((await cliente.requisitar('GET', '/client/7/product')).status, 200);
  assert.equal(fetch.chamadas.filter((c) => c.url.endsWith('/auth/login')).length, 2);

  const sempre401 = novoCliente((chamada) =>
    chamada.url.endsWith('/auth/login') ? loginOk() : respostaJson(401, { success: false }),
  );
  await assert.rejects(sempre401.cliente.requisitar('GET', '/client/7/product'), (erro) => erro.status === 401);
  assert.equal(sempre401.fetch.chamadas.filter((c) => c.url.endsWith('/auth/login')).length, 2);
});

test('CA9: cliente recusa corpo com confirm_purchase antes de qualquer chamada', async () => {
  const { cliente, fetch } = novoCliente(() => loginOk());
  assert.throws(() => cliente.requisitar('POST', '/mailbox', { corpo: { confirm_purchase: 'true' } }), /confirm_purchase/);
  assert.equal(fetch.chamadas.length, 0);
});

// --- Travas (CA9) ---

test('CA9: trava de alvo aceita só o domínio constante exato e caixas poc48 dele', () => {
  assert.equal(exigirDominioTeste('novo.citmail.com.br'), 'novo.citmail.com.br');
  for (const dominio of ['citmail.com.br', 'NOVO.citmail.com.br', 'novo.citmail.com.br.exemplo.com', 'x.novo.citmail.com.br']) {
    assert.throws(() => exigirDominioTeste(dominio), { name: 'ErroDeTrava' });
  }
  assert.equal(exigirCaixaTeste('poc48-cx1@novo.citmail.com.br'), 'poc48-cx1@novo.citmail.com.br');
  for (const caixa of ['joao@novo.citmail.com.br', 'poc48-a@citmail.com.br', 'poc48-A@novo.citmail.com.br', 'poc48-@novo.citmail.com.br']) {
    assert.throws(() => exigirCaixaTeste(caixa), { name: 'ErroDeTrava' });
  }
  assert.equal(dominioDoAlvo('poc48-cx1@novo.citmail.com.br'), 'novo.citmail.com.br');
});

test('CA9: sem id do poc48 no manifesto, aborta (não lista clientes)', () => {
  assert.throws(() => exigirIdPoc({}), /id do cliente poc48 ausente/);
  assert.equal(exigirIdPoc({ poc48: { clientId: 77 } }), '77');
});

test('CA9: dono de caixa é lido do domínio (GET /domain/{d}.clientId) e dono alheio é recusado', async () => {
  const pedidos = [];
  const clienteFalso = (clientId) => ({
    requisitar: async (metodo, caminho) => {
      pedidos.push(`${metodo} ${caminho}`);
      return { status: 200, corpo: { success: true, data: { clientId } } };
    },
  });
  const manifesto = { poc48: { clientId: '77' } };

  assert.equal(await confirmarDono(clienteFalso(77), 'poc48-cx1@novo.citmail.com.br', manifesto), '77');
  assert.deepEqual(pedidos, ['GET /domain/novo.citmail.com.br']);
  await assert.rejects(confirmarDono(clienteFalso(1), 'novo.citmail.com.br', manifesto), /dono do domínio diferente/);
  await assert.rejects(confirmarDono(clienteFalso(77), 'joao@novo.citmail.com.br', manifesto), { name: 'ErroDeTrava' });
  await assert.rejects(confirmarDono(clienteFalso(77), 'novo.citmail.com.br', {}), /ausente no manifesto/);
});

test('CA9: lista branca do dry-run recusa GET /client, escrita, domínio alheio e confirm_purchase', () => {
  verificarRequisicao('dry-run', 'GET', '/client/7/product');
  verificarRequisicao('dry-run', 'GET', '/cloud/billing?client=7');
  verificarRequisicao('dry-run', 'GET', '/domain/novo.citmail.com.br/mail-products');
  for (const [metodo, caminho] of [
    ['GET', '/client'],
    ['GET', '/client?page=2'],
    ['POST', '/domain'],
    ['POST', '/client/7/product'],
    ['GET', '/domain/citmail.com.br'],
    ['DELETE', '/mailbox/poc48-a@novo.citmail.com.br'],
  ]) {
    assert.throws(() => verificarRequisicao('dry-run', metodo, caminho), /fora da lista branca/);
  }
  assert.throws(() => verificarRequisicao('dry-run', 'POST', '/auth/login', { CONFIRM_PURCHASE: '1' }), /confirm_purchase/);
  assert.throws(() => verificarRequisicao('create-mailbox', 'POST', '/mailbox'), /sem lista branca/);
});

test('CA9: licença só sobra com semântica confirmada e amount > total', () => {
  const produtos = [
    { productId: 7, amount: 5, total: 4 },
    { productId: 8, amount: 4, total: 4 },
  ];

  assert.equal(licencaSobrando(produtos, 7).sobrando, false);
  assert.match(licencaSobrando(produtos, 7).motivo, /não confirmada/);
  assert.equal(licencaSobrando(produtos, 7, { semanticaConfirmada: true }).sobrando, true);
  assert.equal(licencaSobrando(produtos, 8, { semanticaConfirmada: true }).sobrando, false);
  assert.equal(licencaSobrando(produtos, 9, { semanticaConfirmada: true }).sobrando, false);
  assert.throws(() => exigirLicencaSobrando(produtos, 7, {}), /sem licença sobrando/);
  assert.throws(() => exigirLicencaSobrando(produtos, 7, { semanticaLicencaConfirmada: 'true' }), /sem licença sobrando/);
  assert.equal(exigirLicencaSobrando(produtos, 7, { semanticaLicencaConfirmada: true }).sobrando, true);
});

test('CA8: segredo em argumento de linha de comando é recusado', () => {
  for (const argumento of ['--senha=x', '--chave', '--token=y', '--password=z', '--jti=w']) {
    assert.throws(() => recusarSegredoEmArgumento(['dry-run', argumento]), { name: 'ErroDeTrava' });
  }
  recusarSegredoEmArgumento(['dry-run', '--revenda=7']);
});

// --- Subcomandos ---

function pastaTemporaria(t) {
  const pasta = mkdtempSync(join(tmpdir(), 'poc48-'));
  t.after(() => rmSync(pasta, { recursive: true, force: true }));
  return pasta;
}

test('dry-run: só leituras, nunca GET /client; grava manifesto 600 em pasta 700 e log com marcadores', async (t) => {
  const pasta = join(pastaTemporaria(t), 'estado');
  const relogio = relogioFalso();
  const fetch = fetchFalso((chamada) => {
    if (chamada.url.endsWith('/auth/login')) return loginOk();
    if (chamada.url.endsWith('/client/4321/product')) {
      return respostaJson(200, { success: true, data: [{ productId: 7, name: 'SkyMail 25GB', amount: 3, total: 1 }] });
    }
    return respostaJson(403, { success: false, message: 'sem permissão' });
  });
  let saida = '';

  const codigo = await executar(['dry-run', '--revenda=4321'], {
    ambiente: { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: pasta },
    fetch,
    agora: relogio.ler,
    dormir: relogio.dormir,
    escreverSaida: (texto) => { saida += texto; },
  });

  assert.equal(codigo, 0);
  assert.ok(fetch.chamadas.every((c) => c.metodo === 'GET' || c.url.endsWith('/auth/login')));
  assert.ok(fetch.chamadas.every((c) => !/\/client(\?|$)/.test(c.url)));
  assert.equal(statSync(pasta).mode & 0o777, 0o700);
  const manifestoArquivo = join(pasta, 'manifesto.json');
  assert.equal(statSync(manifestoArquivo).mode & 0o777, 0o600);
  const manifesto = JSON.parse(readFileSync(manifestoArquivo, 'utf8'));
  assert.equal(manifesto.revenda.clientId, '4321');
  assert.equal(manifesto.fotografias[0].licencasRevenda[0].amount, 3);
  assert.equal(manifesto.semanticaLicencaConfirmada, undefined);

  const [arquivoLog] = readdirSync(pasta).filter((nome) => nome.startsWith('execucao-'));
  assert.equal(statSync(join(pasta, arquivoLog)).mode & 0o777, 0o600);
  const log = readFileSync(join(pasta, arquivoLog), 'utf8');
  assert.equal(log.trim().split('\n').length, fetch.chamadas.length);
  assert.match(log, /GET \/client\/<clientId-revenda>\/product 200 /);
  for (const valor of ['4321', JTI_FICTICIO, SENHA_FICTICIA, USUARIO_FICTICIO]) assert.ok(!log.includes(valor));
  assert.ok(!saida.includes('4321'));
  assert.match(saida, /7 \| SkyMail 25GB \| 3 \| 1 \| não \(semântica de amount\/total não confirmada\)/);
});

test('dry-run: sem id da revenda, aborta antes de qualquer chamada', async (t) => {
  const fetch = fetchFalso(() => loginOk());
  await assert.rejects(
    executar(['dry-run'], { ambiente: { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: pastaTemporaria(t) }, fetch }),
    /--revenda/,
  );
  assert.equal(fetch.chamadas.length, 0);
});

test('poc: subcomando desconhecido (escritas e limpar ainda não existem) é recusado', async (t) => {
  const ambiente = { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: pastaTemporaria(t) };
  for (const subcomando of ['create-mailbox', 'cleanup', undefined]) {
    await assert.rejects(executar(subcomando ? [subcomando] : [], { ambiente }), /subcomando desconhecido/);
  }
});

test('CA8: check-secrets conta 0 em texto limpo e > 0 com segredo fictício, sem imprimir o valor', async (t) => {
  const raiz = pastaTemporaria(t);
  const limpo = join(raiz, 'limpo.txt');
  const sujo = join(raiz, 'sujo.txt');
  writeFileSync(limpo, 'nada aqui\n');
  writeFileSync(sujo, `vazou ${encodeURIComponent(SENHA_FICTICIA)} e ${JTI_FICTICIO}\n`);
  const pasta = join(raiz, 'estado');
  const opcoes = (saida) => ({
    ambiente: { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: pasta },
    executarGit: (argumentos) => (argumentos[0] === 'rev-parse' ? `${raiz}\n` : 'limpo.txt\napagado.txt\n'),
    escreverSaida: (texto) => { saida.texto += texto; },
  });

  const saidaLimpa = { texto: '' };
  assert.equal(await executar(['check-secrets'], opcoes(saidaLimpa)), 0);
  assert.match(saidaLimpa.texto, /^1 arquivo\(s\) verificado\(s\), 0 ocorrência\(s\)/);

  // jti emitido em execução anterior fica no manifesto e também é procurado.
  writeFileSync(join(pasta, 'manifesto.json'), JSON.stringify({ jtisEmitidos: [JTI_FICTICIO] }));
  const saidaSuja = { texto: '' };
  assert.equal(await executar(['check-secrets', sujo], opcoes(saidaSuja)), 1);
  assert.match(saidaSuja.texto, /^2 arquivo\(s\) verificado\(s\), 2 ocorrência\(s\) em 1 arquivo\(s\)/);
  assert.ok(!saidaSuja.texto.includes(SENHA_FICTICIA));
});

test('check-secrets: sem as variáveis do arquivo de credenciais, aborta em vez de dizer 0', async (t) => {
  await assert.rejects(
    executar(['check-secrets'], { ambiente: { CITMAIL_POC_ESTADO: pastaTemporaria(t) }, executarGit: () => '' }),
    /variáveis ausentes/,
  );
});

test('isolamento: nada em api/src importa a PoC (descartável; a #67 não importa daqui)', () => {
  const arquivos = readdirSync(join(PASTA_API, 'src'), { recursive: true }).filter((nome) => nome.endsWith('.js'));
  assert.ok(arquivos.length > 0);
  for (const nome of arquivos) {
    const texto = readFileSync(join(PASTA_API, 'src', nome), 'utf8');
    assert.doesNotMatch(texto, /poc\/skymail|from\s+['"][./]*poc\//, `${nome} importa a PoC`);
  }
});
