// Testes de unidade da PoC Skymail (CIT-48, passos 1a e 1c). Sem rede (sem-rede.js),
// `fetch` simulado e dados fictícios curtos ou montados por concatenação, para
// não casar as regras do .gitleaks.toml.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formasDoDocumento, MASCARA, redigir, registrarMarcador, registrarSegredo } from '../poc/skymail/redacao.js';
import { assinarHS256, gerarToken } from '../poc/skymail/jwt.js';
import { BASE_PADRAO, criarCliente, esperaDoReset } from '../poc/skymail/cliente.js';
import {
  allowlistDoEstoque,
  CAMINHOS_PERMITIDOS,
  confirmarDono,
  confirmarDonoExistente,
  dominioDoAlvo,
  exigirCaixaExistente,
  exigirCaixaTeste,
  exigirCompraPermitida,
  exigirDominioTeste,
  exigirDominioValido,
  exigirIdCliente,
  exigirIdPoc,
  exigirLicencaLivre,
  exigirLicencaPremium,
  exigirTeto,
  licencaLivre,
  caixaNossa,
  motivosDeBloqueioDns,
  produtoPremiumDoEstoque,
  produtoPremiumDosMailProducts,
  produtosDoDominioDoEstoque,
  recusarSegredoEmArgumento,
  registroDominioExistente,
  TETO_REAIS,
  verificarRequisicao,
} from '../poc/skymail/travas.js';
import { variacoes } from '../poc/skymail/limpeza.js';
import { ESCRITAS, executar, hojeLocal, processoDaPoc, SUBCOMANDOS, SUBCOMANDOS_DOMINIO_EXISTENTE } from '../poc/skymail/comandos.js';

const PASTA_API = join(dirname(fileURLToPath(import.meta.url)), '..');
const REDACAO = pathToFileURL(join(PASTA_API, 'poc', 'skymail', 'redacao.js')).href;
const COMANDOS = pathToFileURL(join(PASTA_API, 'poc', 'skymail', 'comandos.js')).href;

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
    const chamada = { url, metodo: opcoes.method, cabecalhos: opcoes.headers ?? {}, corpo: opcoes.body, redirect: opcoes.redirect };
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

test('compra: com repetir=false, nem 429 nem 401 repetem o envio', async () => {
  for (const status of [429, 401]) {
    const { cliente, fetch } = novoCliente((chamada) =>
      chamada.url.endsWith('/auth/login') ? loginOk() : respostaJson(status, { success: false }),
    );
    const resposta = await cliente.requisitar('POST', '/client/7/product', { corpo: { product: '1', amount: '1' }, repetir: false });
    assert.equal(resposta.status, status);
    assert.equal(fetch.chamadas.filter((c) => c.url.endsWith('/product')).length, 1);
  }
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
  assert.equal(exigirDominioTeste('poc48.citmail.com.br'), 'poc48.citmail.com.br');
  for (const dominio of ['citmail.com.br', 'POC48.citmail.com.br', 'poc48.citmail.com.br.exemplo.com', 'x.poc48.citmail.com.br']) {
    assert.throws(() => exigirDominioTeste(dominio), { name: 'ErroDeTrava' });
  }
  assert.equal(exigirCaixaTeste('poc48-cx1@poc48.citmail.com.br'), 'poc48-cx1@poc48.citmail.com.br');
  for (const caixa of ['joao@poc48.citmail.com.br', 'poc48-a@citmail.com.br', 'poc48-A@poc48.citmail.com.br', 'poc48-@poc48.citmail.com.br']) {
    assert.throws(() => exigirCaixaTeste(caixa), { name: 'ErroDeTrava' });
  }
  assert.equal(dominioDoAlvo('poc48-cx1@poc48.citmail.com.br'), 'poc48.citmail.com.br');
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

  assert.equal(await confirmarDono(clienteFalso(77), 'poc48-cx1@poc48.citmail.com.br', manifesto), '77');
  assert.deepEqual(pedidos, ['GET /domain/poc48.citmail.com.br']);
  await assert.rejects(confirmarDono(clienteFalso(1), 'poc48.citmail.com.br', manifesto), /dono do domínio diferente/);
  await assert.rejects(confirmarDono(clienteFalso(77), 'joao@poc48.citmail.com.br', manifesto), { name: 'ErroDeTrava' });
  await assert.rejects(confirmarDono(clienteFalso(77), 'poc48.citmail.com.br', {}), /ausente no manifesto/);
});

test('CA9: lista branca do dry-run recusa GET /client, escrita, domínio alheio e confirm_purchase', () => {
  const contextoDry = { idRevenda: '7' };
  verificarRequisicao('dry-run', 'GET', '/client/7/product', null, contextoDry);
  verificarRequisicao('dry-run', 'GET', '/cloud/billing?client=7', null, contextoDry);
  verificarRequisicao('dry-run', 'GET', '/domain/poc48.citmail.com.br/mail-products', null, contextoDry);
  // id fora da revenda e do poc48 não é lido
  assert.throws(() => verificarRequisicao('dry-run', 'GET', '/client/8/product', null, contextoDry), /fora da lista branca/);
  for (const [metodo, caminho] of [
    ['GET', '/client'],
    ['GET', '/client?page=2'],
    ['POST', '/domain'],
    ['POST', '/client/7/product'],
    ['GET', '/domain/citmail.com.br'],
    ['DELETE', '/mailbox/poc48-a@poc48.citmail.com.br'],
  ]) {
    assert.throws(() => verificarRequisicao('dry-run', metodo, caminho, null, contextoDry), /fora da lista branca/);
  }
  assert.throws(() => verificarRequisicao('dry-run', 'POST', '/auth/login', { CONFIRM_PURCHASE: '1' }), /confirm_purchase/);
  assert.throws(() => verificarRequisicao('create-group', 'POST', '/group'), /sem lista branca/);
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
  assert.deepEqual(manifesto.produtosPermitidos, { '25gb': { productId: 7, nome: 'SkyMail 25GB', precoUnitario: 1 / 3 } });

  const [arquivoLog] = readdirSync(pasta).filter((nome) => nome.startsWith('execucao-'));
  assert.equal(statSync(join(pasta, arquivoLog)).mode & 0o777, 0o600);
  const log = readFileSync(join(pasta, arquivoLog), 'utf8');
  assert.equal(log.trim().split('\n').length, fetch.chamadas.length);
  assert.match(log, /GET \/client\/<clientId-revenda>\/product 200 /);
  for (const valor of ['4321', JTI_FICTICIO, SENHA_FICTICIA, USUARIO_FICTICIO]) assert.ok(!log.includes(valor));
  assert.ok(!saida.includes('4321'));
  assert.match(saida, /7 \| SkyMail 25GB \| 3 \| 1 \| 25gb/);
  assert.match(saida, /"SkyMail 5GB" não achado/);
});

test('dry-run: sem id da revenda, aborta antes de qualquer chamada', async (t) => {
  const fetch = fetchFalso(() => loginOk());
  await assert.rejects(
    executar(['dry-run'], { ambiente: { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: pastaTemporaria(t) }, fetch }),
    /--revenda/,
  );
  assert.equal(fetch.chamadas.length, 0);
});

test('poc: subcomando desconhecido (grupo, DNS, listagem de clientes) é recusado', async (t) => {
  const ambiente = { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: pastaTemporaria(t) };
  for (const subcomando of ['create-group', 'create-dns', 'list-clients', undefined]) {
    await assert.rejects(executar(subcomando ? [subcomando] : [], { ambiente }), /subcomando desconhecido/);
  }
});

test('CA8: check-secrets conta 0 em texto limpo e > 0 com segredo fictício, sem imprimir o valor', async (t) => {
  const raiz = pastaTemporaria(t);
  const limpo = join(raiz, 'limpo.txt');
  const sujo = join(raiz, 'sujo.txt');
  writeFileSync(limpo, 'nada aqui\n');
  writeFileSync(sujo, `vazou ${encodeURIComponent(SENHA_FICTICIA)} e ${JTI_FICTICIO}\n`);
  const pasta = join(pastaTemporaria(t), 'estado');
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

// --- Passo 1c: travas de escrita, compra e limpeza (CA9) ---

const POC = '9876';
const REVENDA = '4321';
const P5 = '55';
const P25 = '66';
const DOMINIO = 'poc48.citmail.com.br';
const CAIXA_5 = `poc48-5gb-1@${DOMINIO}`;
const CNPJ_FICTICIO = ['11', '222', '333', '0001', '81'].join('');
const CONTEXTO = { idPoc: POC, idRevenda: REVENDA, allowlist: [55, 66] };

function manifestoPronto(extras = {}) {
  return {
    base: BASE_PADRAO,
    revenda: { clientId: REVENDA },
    produtosPermitidos: {
      '5gb': { productId: 55, nome: 'SkyMail 5GB', precoUnitario: 3 },
      '25gb': { productId: 66, nome: 'SkyMail 25GB', precoUnitario: 5 },
    },
    poc48: { clientId: POC, nome: 'poc48', conferido: true },
    respostaSuporteContratacao: true,
    estoqueRevendaAntes: { produtos: [{ productId: 55, amount: 17 }, { productId: 66, amount: 1 }] },
    ...extras,
  };
}

// Skymail falsa com estado: clientes, contratos, período aberto, domínio, caixas,
// caixas deletadas e features. `sobrescrever` devolve uma Response para desviar
// uma rota (falhas e anomalias).
function skymailFalsa({ sobrescrever = () => null, semCount = false, multiplicador = 1, donoDoDominio } = {}) {
  const estado = {
    clientes: new Map([[REVENDA, { name: 'CIT', client_status: 'ACTIVE' }], [POC, { name: 'poc48', client_status: 'ACTIVE' }]]),
    contratos: new Map([
      [REVENDA, new Map([[P5, { amount: 17, total: 51, name: 'SkyMail 5GB' }], [P25, { amount: 1, total: 5, name: 'SkyMail 25GB' }]])],
      [POC, new Map()],
    ]),
    idNovo: POC,
    periodo: { total: 0, items: [] },
    precos: { [P5]: 3, [P25]: 5 },
    dominios: new Map(),
    caixas: new Map(),
    deletadas: new Map(),
    features: new Set(),
    posse: false,
    bloqueio: null,
  };
  const ok = (status, data) => respostaJson(status, data === undefined ? { success: true } : { success: true, data });
  const falha = (status, message) => respostaJson(status, { success: false, message });
  const responder = (chamada) => {
    const url = new URL(chamada.url);
    const caminho = url.pathname.replace(/^\/v1/, '');
    const corpo = Object.fromEntries(new URLSearchParams(chamada.corpo ?? ''));
    const m = chamada.metodo;
    const desvio = sobrescrever({ metodo: m, caminho, corpo, url, estado });
    if (desvio) return desvio;
    let r;
    if (caminho === '/auth/login') return loginOk();
    if (m === 'POST' && caminho === '/client') {
      estado.clientes.set(estado.idNovo, { name: corpo.name, client_status: 'ACTIVE' });
      if (!estado.contratos.has(estado.idNovo)) estado.contratos.set(estado.idNovo, new Map());
      return ok(201, { clientId: Number(estado.idNovo), name: corpo.name, status: 'active' });
    }
    if ((r = /^\/client\/([^/]+)$/.exec(caminho))) {
      const cliente = estado.clientes.get(r[1]);
      return cliente ? ok(200, { client_id: Number(r[1]), ...cliente }) : falha(404, 'Client not found');
    }
    if ((r = /^\/client\/([^/]+)\/product$/.exec(caminho))) {
      const contratos = estado.contratos.get(r[1]) ?? new Map();
      if (m === 'GET') {
        return ok(200, [...contratos].map(([id, c]) => ({ productId: Number(id), name: c.name, amount: c.amount, total: c.total ?? 0 })));
      }
      if (contratos.has(corpo.product)) return falha(409, 'produto já contratado');
      contratos.set(corpo.product, { amount: Number(corpo.amount) * multiplicador, name: `produto ${corpo.product}` });
      estado.periodo.total += estado.precos[corpo.product] ?? 0;
      estado.periodo.items.push({ produto: corpo.product });
      return ok(201, { productId: Number(corpo.product), amount: Number(corpo.amount) * multiplicador });
    }
    if ((r = /^\/client\/([^/]+)\/product\/([^/]+)$/.exec(caminho))) {
      const contratos = estado.contratos.get(r[1]) ?? new Map();
      const contrato = contratos.get(r[2]);
      if (!contrato) return m === 'GET' ? falha(400, 'produto não contratado') : falha(404, 'Produto ou cliente não encontrado');
      if (m === 'GET') {
        const items = [...estado.caixas].filter(([, caixa]) => caixa.accounttype === r[2]).map(([item]) => ({ item }));
        return ok(200, { productId: Number(r[2]), amount: contrato.amount, ...(semCount ? {} : { count: items.length }), items });
      }
      if (m === 'PUT') {
        contrato.amount = Number(corpo.amount);
        return ok(200, { productId: Number(r[2]), amount: contrato.amount });
      }
      contratos.delete(r[2]);
      return ok(200);
    }
    if ((r = /^\/client\/([^/]+)\/block$/.exec(caminho))) {
      estado.bloqueio = corpo.reason;
      return ok(200);
    }
    if (/^\/cloud\/usage\/client\/[^/]+\/open-period-statement$/.test(caminho)) {
      return ok(200, { total: estado.periodo.total, count: estado.periodo.items.length, items: [...estado.periodo.items] });
    }
    if (m === 'POST' && caminho === '/domain') {
      estado.dominios.set(corpo.domain, { clientId: Number(donoDoDominio ?? corpo.clientId), status: 'active' });
      return ok(201, { domain: corpo.domain });
    }
    if ((r = /^\/domain\/([^/]+)\/property$/.exec(caminho))) {
      return m === 'POST' ? ok(200, { type: 'TXT', key: 'sky-domain-verification', value: 'v3r1f' }) : respostaJson(200, { success: estado.posse });
    }
    if ((r = /^\/domain\/([^/]+)$/.exec(caminho))) {
      const dominio = estado.dominios.get(r[1]);
      if (!dominio) return falha(404, 'Item não encontrado');
      if (m === 'GET') return ok(200, { domain: r[1], ...dominio });
      if (m === 'PUT') dominio.status = corpo.status;
      if (m === 'DELETE') estado.dominios.delete(r[1]);
      return ok(200);
    }
    if (m === 'POST' && caminho === '/mailbox') {
      estado.caixas.set(corpo.mail, { ...corpo });
      return ok(201, { mail: corpo.mail });
    }
    if ((r = /^\/mailbox\/deleted\/([^/]+)$/.exec(caminho))) {
      const deletada = estado.deletadas.get(r[1]);
      if (!deletada) return falha(404, 'Caixa postal não encontrada');
      if (m === 'GET') return ok(200, { mail: r[1], clientId: Number(deletada.clientId) });
      estado.deletadas.delete(r[1]);
      return ok(200);
    }
    if ((r = /^\/mailbox\/([^/]+)\/app-feature\/([^/]+)$/.exec(caminho))) {
      if (m === 'POST') estado.features.add(`${r[1]} ${r[2]}`);
      else if (!estado.features.delete(`${r[1]} ${r[2]}`)) return falha(404, 'Item not found');
      return ok(200, [r[2]]);
    }
    if ((r = /^\/mailbox\/([^/]+)\/app-feature$/.exec(caminho))) return ok(200, {});
    if ((r = /^\/mailbox\/([^/]+)$/.exec(caminho))) {
      const caixa = estado.caixas.get(r[1]);
      if (!caixa) return falha(404, 'Item não encontrado');
      if (m === 'GET') return ok(200, { mail: r[1], accounttype: caixa.accounttype, mailBoxQuotaSize: { used: 0 } });
      if (m === 'PUT') Object.assign(caixa, corpo);
      if (m === 'DELETE') {
        estado.caixas.delete(r[1]);
        estado.deletadas.set(r[1], { clientId: POC });
      }
      return ok(200);
    }
    return falha(404, 'rota falsa');
  };
  return { estado, fetch: fetchFalso(responder) };
}

// Um cenário: pasta de estado com manifesto inicial, Skymail falsa e `rodar`
// (devolve código, saída e erro; erro de trava não derruba o teste).
function cenario(t, { manifesto, servidor = skymailFalsa(), ambiente = {} } = {}) {
  const pasta = join(pastaTemporaria(t), 'estado');
  if (manifesto) {
    mkdirSync(pasta, { recursive: true, mode: 0o700 });
    writeFileSync(join(pasta, 'manifesto.json'), JSON.stringify(manifesto));
  }
  const relogio = relogioFalso();
  const confirmar = `--confirm=${hojeLocal(relogio.agora)}`;
  async function rodar(argumentos, extras = {}) {
    let saida = '';
    try {
      const codigo = await executar(argumentos, {
        ambiente: { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: pasta, ...ambiente },
        fetch: servidor.fetch,
        agora: relogio.ler,
        dormir: relogio.dormir,
        escreverSaida: (texto) => { saida += texto; },
        ...extras,
      });
      return { codigo, saida };
    } catch (erro) {
      return { erro, saida };
    }
  }
  const lerManifestoAtual = () => JSON.parse(readFileSync(join(pasta, 'manifesto.json'), 'utf8'));
  const escritas = () => servidor.fetch.chamadas.filter((c) => c.metodo !== 'GET' && !c.url.endsWith('/auth/login'));
  const logs = () => readdirSync(pasta).filter((nome) => nome.startsWith('execucao-')).map((nome) => readFileSync(join(pasta, nome), 'utf8')).join('');
  return { pasta, servidor, confirmar, rodar, lerManifestoAtual, escritas, logs };
}

const rota = (chamada) => `${chamada.metodo} ${new URL(chamada.url).pathname.replace(/^\/v1/, '')}`;

test('CA9: lista branca de escrita recusa domínio alheio, caixa fora do padrão, clientId alheio e GET /client', () => {
  verificarRequisicao('create-mailbox', 'POST', '/mailbox', { mail: CAIXA_5 }, CONTEXTO);
  verificarRequisicao('create-domain', 'POST', '/domain', { domain: DOMINIO, clientId: POC }, CONTEXTO);
  verificarRequisicao('create-domain', 'POST', `/domain/${DOMINIO}/property?clientId=${POC}`, { clientId: POC }, CONTEXTO);
  assert.throws(() => verificarRequisicao('create-mailbox', 'POST', '/mailbox', { mail: `joao@${DOMINIO}` }, CONTEXTO), /fora do padrão/);
  assert.throws(() => verificarRequisicao('create-domain', 'POST', '/domain', { domain: 'citmail.com.br', clientId: POC }, CONTEXTO), /domínio fora/);
  assert.throws(() => verificarRequisicao('create-domain', 'POST', '/domain', { domain: DOMINIO, clientId: REVENDA }, CONTEXTO), /clientId do corpo/);
  assert.throws(() => verificarRequisicao('create-domain', 'POST', '/domain', { domain: DOMINIO }, {}), /clientId|lista branca/);
  assert.throws(() => verificarRequisicao('verify-ownership', 'GET', `/domain/${DOMINIO}/property?clientId=${REVENDA}`, null, CONTEXTO), /clientId/);
  assert.throws(() => verificarRequisicao('change-password', 'PUT', `/mailbox/joao@${DOMINIO}`, {}, CONTEXTO), /fora da lista branca/);
  assert.throws(() => verificarRequisicao('suspend', 'PUT', '/domain/citmail.com.br', {}, CONTEXTO), /fora da lista branca/);
  assert.throws(() => verificarRequisicao('block-client', 'PUT', `/client/${REVENDA}/block`, {}, CONTEXTO), /fora da lista branca/);
  assert.throws(() => verificarRequisicao('block-client', 'PUT', `/client/${POC}/block`, {}, {}), /fora da lista branca/);
  assert.throws(() => verificarRequisicao('cleanup', 'DELETE', `/client/${REVENDA}/product/55`, null, CONTEXTO), /fora da lista branca/);
  for (const subcomando of Object.keys(CAMINHOS_PERMITIDOS)) {
    assert.throws(() => verificarRequisicao(subcomando, 'GET', '/client', null, CONTEXTO), /fora da lista branca/);
  }
});

test('CA9: compra só no purchase-license, para o poc48, da allowlist e com amount 1; confirm_purchase recusado em todos', () => {
  verificarRequisicao('purchase-license', 'POST', `/client/${POC}/product`, { product: '55', amount: '1' }, CONTEXTO);
  for (const subcomando of Object.keys(CAMINHOS_PERMITIDOS).filter((nome) => nome !== 'purchase-license')) {
    assert.throws(() => verificarRequisicao(subcomando, 'POST', `/client/${POC}/product`, { product: '55', amount: '1' }, CONTEXTO), /fora da lista branca/);
  }
  assert.throws(() => verificarRequisicao('purchase-license', 'POST', `/client/${REVENDA}/product`, { product: '55', amount: '1' }, CONTEXTO), /fora da lista branca/);
  assert.throws(() => verificarRequisicao('purchase-license', 'POST', `/client/${POC}/product`, { product: '77', amount: '1' }, CONTEXTO), /fora da allowlist/);
  assert.throws(() => verificarRequisicao('purchase-license', 'POST', `/client/${POC}/product`, { product: '55', amount: '2' }, CONTEXTO), /diferente de 1/);
  for (const subcomando of Object.keys(CAMINHOS_PERMITIDOS)) {
    assert.throws(() => verificarRequisicao(subcomando, 'POST', '/auth/login', { confirm_purchase: 'true' }, CONTEXTO), /confirm_purchase/);
  }
});

test('CA9: id do poc48 igual ao da revenda é recusado', () => {
  assert.throws(() => exigirIdPoc({ poc48: { clientId: REVENDA }, revenda: { clientId: REVENDA } }), /igual ao da revenda/);
});

test('CA9: trava de licença usa count < amount; sem count, conta as caixas poc48; sem contrato, recusa', () => {
  assert.equal(licencaLivre({ amount: 1, count: 0 }).livre, true);
  assert.equal(licencaLivre({ amount: 1, count: 1 }).livre, false);
  assert.equal(licencaLivre(null).livre, false);
  assert.match(licencaLivre(null).motivo, /sem contrato/);
  assert.equal(licencaLivre({ amount: 1 }, { caixasDoProduto: 0 }).livre, true);
  assert.equal(licencaLivre({ amount: 1 }, { caixasDoProduto: 1 }).livre, false);
  assert.equal(licencaLivre({ amount: 1 }).livre, false);
  // caixa deletada no manifesto conta mesmo se `count` disser 0: max(count, caixas)
  assert.equal(licencaLivre({ amount: 1, count: 0 }, { caixasDoProduto: 1 }).livre, false);
  assert.equal(licencaLivre({ amount: 2, count: 1 }, { caixasDoProduto: 0 }).livre, true);
  assert.throws(() => exigirLicencaLivre({ amount: 2, count: 2 }, '5gb'), /sem licença livre do produto 5gb \(max\(count 2, caixas poc48 -\) = 2 >= amount 2\)/);
});

test('compra: allowlist pelo nome exato e único no estoque; pré-condições e teto', () => {
  const allowlist = allowlistDoEstoque([
    { productId: 55, name: 'SkyMail 5GB', amount: 17, total: 51 },
    { productId: 66, name: 'SkyMail 25GB', amount: 1, total: 5 },
    { productId: 67, name: 'SkyMail 25GB', amount: 1, total: 5 },
    { productId: 70, name: 'SkyMail Premium 50GB', amount: 1, total: 9 },
  ]);
  assert.deepEqual(allowlist, { '5gb': { productId: 55, nome: 'SkyMail 5GB', precoUnitario: 3 } });

  assert.equal(exigirCompraPermitida(manifestoPronto(), '5gb').productId, 55);
  assert.throws(() => exigirCompraPermitida(manifestoPronto(), 'premium'), /fora da allowlist/);
  assert.throws(() => exigirCompraPermitida(manifestoPronto({ poc48: undefined }), '5gb'), /ausente no manifesto/);
  assert.throws(() => exigirCompraPermitida(manifestoPronto({ poc48: { clientId: POC } }), '5gb'), /conferência/);
  assert.throws(() => exigirCompraPermitida(manifestoPronto({ respostaSuporteContratacao: undefined }), '5gb'), /resposta do suporte/);
  assert.throws(() => exigirCompraPermitida(manifestoPronto({ produtosPermitidos: {} , fotografias: [] }), '5gb'), /rode o dry-run/);
  for (const estado of ['pending', 'done']) {
    assert.throws(() => exigirCompraPermitida(manifestoPronto({ compras: { '5gb': { estado } } }), '5gb'), /nunca compra duas vezes/);
  }
  assert.throws(() => exigirCompraPermitida(manifestoPronto(), '25gb'), /compre 5gb antes/);
  assert.throws(() => exigirCompraPermitida(manifestoPronto({ comprasBloqueadas: 'amount 3', compras: { '5gb': { estado: 'done' } } }), '25gb'), /bloqueadas/);

  // Teto único de R$ 16 (duas compras + recompra, um mês cada): período aberto + preço da compra.
  assert.equal(TETO_REAIS, 16);
  exigirTeto({ total: 11 }, { nome: 'SkyMail 25GB', precoUnitario: 5 });
  assert.throws(() => exigirTeto({ total: 11.5 }, { nome: 'SkyMail 25GB', precoUnitario: 5 }), /acima do teto R\$ 16/);
  assert.throws(() => exigirTeto({ total: 0 }, { nome: 'SkyMail 5GB', precoUnitario: null }), /preço unitário/);
  assert.throws(() => exigirTeto({ total: null }, { precoUnitario: 3 }), /ilegível/);
});

test('fotografia: contrato novo, amount diferente e item novo no período aberto são variação', () => {
  const base = { contratos: [{ productId: 55, amount: 1 }], periodo: { total: 3, itens: 1 } };
  assert.deepEqual(variacoes(base, base), { licencas: [], esperadas: [], periodo: [] });
  assert.equal(variacoes(base, { ...base, contratos: [...base.contratos, { productId: 9, amount: 1 }] }).licencas.length, 1);
  assert.equal(variacoes(base, { ...base, contratos: [{ productId: 55, amount: 2 }] }).licencas.length, 1);
  assert.deepEqual(variacoes(base, { ...base, periodo: { total: 4, itens: 2 } }).licencas, []);
  assert.equal(variacoes(base, { ...base, periodo: { total: 4, itens: 2 } }).periodo.length, 2);
  assert.equal(variacoes(base, { ...base, periodo: { total: null, itens: null } }).periodo.length, 1);
});

test('CA9: escrita sem --confirm de hoje é recusada antes de qualquer chamada', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto() });
  for (const argumentos of [['create-mailbox', '5gb'], ['purchase-license', '5gb', '--confirm=2000-01-01'], ['block-client', '--confirm=hoje']]) {
    const { erro } = await c.rodar(argumentos);
    assert.match(erro.message, /exige --confirm=/);
  }
  assert.equal(c.servidor.fetch.chamadas.length, 0);
});

test('create-client: CNPJ só da variável de ambiente; sem ela, recusa sem chamar a API', async (t) => {
  const c = cenario(t, { manifesto: { revenda: { clientId: REVENDA } } });
  const { erro } = await c.rodar(['create-client', c.confirmar, `--tax-number=${CNPJ_FICTICIO}`]);
  assert.match(erro.message, /CITMAIL_POC_TAX_NUMBER/);
  assert.equal(c.servidor.fetch.chamadas.length, 0);
});

test('create-client: cria o poc48 com o CNPJ do ambiente, confere id, name, status e 0 contratos; CNPJ fora do log e da saída', async (t) => {
  const c = cenario(t, { manifesto: { revenda: { clientId: REVENDA } }, ambiente: { CITMAIL_POC_TAX_NUMBER: CNPJ_FICTICIO } });
  const { codigo, saida } = await c.rodar(['create-client', c.confirmar]);

  assert.equal(codigo, 0);
  const post = c.escritas()[0];
  assert.equal(rota(post), 'POST /client');
  assert.equal(new URLSearchParams(post.corpo).get('name'), 'poc48');
  assert.equal(new URLSearchParams(post.corpo).get('taxNumber'), CNPJ_FICTICIO);
  const manifesto = c.lerManifestoAtual();
  assert.deepEqual([manifesto.poc48.clientId, manifesto.poc48.conferido], [POC, true]);
  assert.equal(manifesto.estoqueRevendaAntes.produtos.length, 2);
  for (const texto of [saida, c.logs(), JSON.stringify(manifesto)]) assert.ok(!texto.includes(CNPJ_FICTICIO));
  assert.match((await c.rodar(['create-client', c.confirmar])).erro.message, /já criado/);
});

// O desvio vale depois do POST /client: na resposta (id da revenda) ou na conferência.
for (const [descricao, desviar] of [
  ['id igual ao da revenda', ({ metodo, caminho }) =>
    metodo === 'POST' && caminho === '/client' ? respostaJson(201, { success: true, data: { clientId: Number(REVENDA) } }) : null],
  ['name divergente', ({ caminho }) =>
    caminho === `/client/${POC}` ? respostaJson(200, { success: true, data: { name: 'outro', client_status: 'ACTIVE' } }) : null],
  ['status bloqueado', ({ caminho }) =>
    caminho === `/client/${POC}` ? respostaJson(200, { success: true, data: { name: 'poc48', client_status: 'BLOCKED' } }) : null],
  ['produtos não vazios', ({ metodo, caminho }) =>
    metodo === 'GET' && caminho === `/client/${POC}/product` ? respostaJson(200, { success: true, data: [{ productId: 55, amount: 1 }] }) : null],
]) {
  test(`create-client: ${descricao} → para sem cancelar nada e sem gravar o id como do poc48`, async (t) => {
    const c = cenario(t, {
      manifesto: { revenda: { clientId: REVENDA } },
      servidor: skymailFalsa({ sobrescrever: desviar }),
      ambiente: { CITMAIL_POC_TAX_NUMBER: CNPJ_FICTICIO },
    });
    const { codigo, saida } = await c.rodar(['create-client', c.confirmar]);

    assert.equal(codigo, 1);
    assert.match(saida, /divergente: .*nada foi cancelado/);
    assert.deepEqual(c.escritas().map(rota), ['POST /client']);
    const manifesto = c.lerManifestoAtual();
    assert.equal(manifesto.poc48, undefined);
    assert.equal(manifesto.criacaoCliente.estado, 'divergent');
    assert.match((await c.rodar(['create-client', c.confirmar])).erro.message, /ficou "divergent"/);
  });
}

test('create-client: recusa da API (colisão do CNPJ) → para e registra', async (t) => {
  const servidor = skymailFalsa({
    sobrescrever: ({ metodo, caminho }) => (metodo === 'POST' && caminho === '/client' ? respostaJson(400, { success: false, message: 'cnpj já cadastrado' }) : null),
  });
  const c = cenario(t, { manifesto: { revenda: { clientId: REVENDA } }, servidor, ambiente: { CITMAIL_POC_TAX_NUMBER: CNPJ_FICTICIO } });
  const { codigo, saida } = await c.rodar(['create-client', c.confirmar]);
  assert.equal(codigo, 1);
  assert.match(saida, /recusado \(HTTP 400\).*pergunte ao suporte/);
  assert.equal(c.lerManifestoAtual().criacaoCliente.estado, 'refused');
});

test('purchase-license: grava pending antes do POST, compra 1 do produto e confere 1 contrato com amount 1', async (t) => {
  let estadoNoPost;
  const pastaRef = {};
  const servidor = skymailFalsa({
    sobrescrever: ({ metodo, caminho }) => {
      if (metodo === 'POST' && caminho === `/client/${POC}/product`) {
        estadoNoPost = JSON.parse(readFileSync(join(pastaRef.pasta, 'manifesto.json'), 'utf8')).compras['5gb'].estado;
      }
      return null;
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  pastaRef.pasta = c.pasta;
  const { codigo, saida } = await c.rodar(['purchase-license', '5gb', c.confirmar]);

  assert.equal(codigo, 0, saida);
  assert.equal(estadoNoPost, 'pending');
  const posts = c.escritas();
  assert.deepEqual(posts.map(rota), [`POST /client/${POC}/product`]);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(posts[0].corpo)), { product: P5, amount: '1' });
  assert.equal(c.lerManifestoAtual().compras['5gb'].estado, 'done');
  assert.match((await c.rodar(['purchase-license', '5gb', c.confirmar])).erro.message, /nunca compra duas vezes/);
  assert.equal(c.escritas().length, 1);
});

test('purchase-license: após timeout ou 5xx não repete o POST; a próxima execução só reconcilia por GET', async (t) => {
  for (const falha of ['timeout', '5xx']) {
    let posts = 0;
    const servidor = skymailFalsa({
      sobrescrever: ({ metodo, caminho, corpo, estado }) => {
        if (metodo !== 'POST' || caminho !== `/client/${POC}/product`) return null;
        posts++;
        estado.contratos.get(POC).set(corpo.product, { amount: 1 });
        if (falha === 'timeout') throw new DOMException('tempo esgotado', 'TimeoutError');
        return respostaJson(502, { success: false, message: 'gateway' });
      },
    });
    const c = cenario(t, { manifesto: manifestoPronto(), servidor });
    const primeira = await c.rodar(['purchase-license', '5gb', c.confirmar]);
    if (falha === 'timeout') assert.equal(primeira.erro.name, 'TimeoutError');
    else assert.equal(primeira.codigo, 1);
    assert.equal(c.lerManifestoAtual().compras['5gb'].estado, 'pending');

    const segunda = await c.rodar(['purchase-license', '5gb', c.confirmar]);
    assert.equal(segunda.codigo, 0, segunda.saida);
    assert.match(segunda.saida, /reconciliando só por GET/);
    assert.equal(posts, 1);
    assert.equal(c.lerManifestoAtual().compras['5gb'].estado, 'done');
  }
});

test('purchase-license: pending com resposta (5xx) e sem contrato no GET vira absent, sem POST', async (t) => {
  const pendente = { estado: 'pending', productId: 55, antes: { contratos: [] }, post: { status: 502, sucesso: false } };
  const c = cenario(t, { manifesto: manifestoPronto({ compras: { '5gb': pendente } }) });
  const { codigo, saida } = await c.rodar(['purchase-license', '5gb', c.confirmar]);
  assert.equal(codigo, 1);
  assert.match(saida, /ausente.*compraLiberadaPeloResponsavel/);
  assert.equal(c.escritas().length, 0);
  assert.equal(c.lerManifestoAtual().compras['5gb'].estado, 'absent');
});

test('purchase-license: amount > 1 → PUT amount=1 (ou cancela) e recusa o segundo produto', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: skymailFalsa({ multiplicador: 3 }) });
  const { codigo, saida } = await c.rodar(['purchase-license', '5gb', c.confirmar]);
  assert.equal(codigo, 1);
  assert.match(saida, /PARE: amount 3 em vez de 1; PUT amount=1 HTTP 200/);
  assert.deepEqual(c.escritas().map(rota), [`POST /client/${POC}/product`, `PUT /client/${POC}/product/${P5}`]);
  assert.equal(new URLSearchParams(c.escritas()[1].corpo).get('amount'), '1');
  assert.match((await c.rodar(['purchase-license', '25gb', c.confirmar])).erro.message, /bloqueadas/);

  const recusaPut = skymailFalsa({
    multiplicador: 2,
    sobrescrever: ({ metodo }) => (metodo === 'PUT' ? respostaJson(400, { success: false, message: 'mínimo' }) : null),
  });
  const d = cenario(t, { manifesto: manifestoPronto(), servidor: recusaPut });
  await d.rodar(['purchase-license', '5gb', d.confirmar]);
  assert.deepEqual(d.escritas().map(rota).slice(1), [`PUT /client/${POC}/product/${P5}`, `DELETE /client/${POC}/product/${P5}`]);
});

test('purchase-license: contrato novo não previsto → para e bloqueia a segunda compra', async (t) => {
  const servidor = skymailFalsa({
    sobrescrever: ({ metodo, caminho, estado }) => {
      if (metodo === 'POST' && caminho === `/client/${POC}/product`) estado.contratos.get(POC).set('99', { amount: 1 });
      return null;
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  const { codigo, saida } = await c.rodar(['purchase-license', '5gb', c.confirmar]);
  assert.equal(codigo, 1);
  assert.match(saida, /PARE: contrato não previsto: 99/);
  assert.ok(c.lerManifestoAtual().comprasBloqueadas);
});

test('purchase-license: 25gb só depois do 5gb; teto de R$ 16 conferido antes de cada compra', async (t) => {
  const depoisDoPrimeiro = () =>
    manifestoPronto({ compras: { '5gb': { estado: 'done', productId: 55 } } });
  // 12 + 5 (25gb) e 14 + 3 (5gb) passam de R$ 16.
  for (const [chave, total] of [['25gb', 12], ['5gb', 14]]) {
    const servidor = skymailFalsa();
    if (chave === '25gb') servidor.estado.contratos.get(POC).set(P5, { amount: 1 });
    servidor.estado.periodo.total = total;
    const c = cenario(t, { manifesto: chave === '25gb' ? depoisDoPrimeiro() : manifestoPronto(), servidor });
    assert.match((await c.rodar(['purchase-license', chave, c.confirmar])).erro.message, /acima do teto R\$ 16/);
    assert.equal(c.escritas().length, 0);
  }
  const servidor = skymailFalsa();
  servidor.estado.contratos.get(POC).set(P5, { amount: 1 });
  servidor.estado.periodo.total = 3;
  const c = cenario(t, { manifesto: depoisDoPrimeiro(), servidor });
  assert.equal((await c.rodar(['purchase-license', '25gb', c.confirmar])).codigo, 0);
  assert.equal(new URLSearchParams(c.escritas()[0].corpo).get('product'), P25);
});

test('purchase-license: poc48 que já tem o contrato não compra de novo', async (t) => {
  const servidor = skymailFalsa();
  servidor.estado.contratos.get(POC).set(P5, { amount: 1 });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  assert.match((await c.rodar(['purchase-license', '5gb', c.confirmar])).erro.message, /já tem contrato/);
  assert.equal(c.escritas().length, 0);
});

test('create-domain: POST com o clientId do poc48 e imprime o TXT; dono divergente aborta SEM limpar', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto() });
  const { codigo, saida } = await c.rodar(['create-domain', c.confirmar]);
  assert.equal(codigo, 0, saida);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(c.escritas()[0].corpo)), { domain: DOMINIO, clientId: POC });
  assert.match(saida, /publicar TXT sky-domain-verification = v3r1f/);

  const d = cenario(t, { manifesto: manifestoPronto(), servidor: skymailFalsa({ donoDoDominio: REVENDA }) });
  const divergente = await d.rodar(['create-domain', d.confirmar]);
  assert.match(divergente.erro.message, /SEM limpar/);
  assert.deepEqual(d.escritas().map(rota), ['POST /domain']);
  assert.equal(d.lerManifestoAtual().dominio.estado, 'owner-mismatch');
});

test('verify-ownership: uma leitura por execução, sem espera; registra o instante confirmado', async (t) => {
  const servidor = skymailFalsa();
  servidor.estado.dominios.set(DOMINIO, { clientId: Number(POC) });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  assert.equal((await c.rodar(['verify-ownership', c.confirmar])).codigo, 1);
  servidor.estado.posse = true;
  assert.equal((await c.rodar(['verify-ownership', c.confirmar])).codigo, 0);
  assert.ok(c.lerManifestoAtual().dominio.posseConfirmadaEm);
  assert.equal(c.escritas().length, 0);
});

function servidorComDominio(opcoes) {
  const servidor = skymailFalsa(opcoes);
  servidor.estado.dominios.set(DOMINIO, { clientId: Number(POC), status: 'active' });
  return servidor;
}

test('create-mailbox: sem contrato do produto ou com count >= amount, recusa sem POST /mailbox', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorComDominio() });
  assert.match((await c.rodar(['create-mailbox', '5gb', c.confirmar])).erro.message, /sem licença livre do produto 5gb \(sem contrato/);

  const cheio = servidorComDominio();
  cheio.estado.contratos.get(POC).set(P5, { amount: 1 });
  cheio.estado.caixas.set(`poc48-x@${DOMINIO}`, { accounttype: P5 });
  const d = cenario(t, { manifesto: manifestoPronto(), servidor: cheio });
  assert.match((await d.rodar(['create-mailbox', '5gb', d.confirmar])).erro.message, /= 1 >= amount 1/);

  const semCount = servidorComDominio({ semCount: true });
  semCount.estado.contratos.get(POC).set(P5, { amount: 1 });
  const caixaAntiga = { endereco: `poc48-5gb-1@${DOMINIO}`, produto: '5gb', estado: 'deleted' };
  const e = cenario(t, { manifesto: manifestoPronto({ caixas: [caixaAntiga] }), servidor: semCount });
  assert.match((await e.rodar(['create-mailbox', '5gb', e.confirmar])).erro.message, /count -, caixas poc48 1\) = 1 >= amount 1/);
  for (const cen of [c, d, e]) assert.equal(cen.escritas().length, 0);
});

test('create-mailbox: dono lido do domínio; domínio de outro cliente recusa', async (t) => {
  const servidor = skymailFalsa();
  servidor.estado.dominios.set(DOMINIO, { clientId: Number(REVENDA) });
  servidor.estado.contratos.get(POC).set(P5, { amount: 1 });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  assert.match((await c.rodar(['create-mailbox', '5gb', c.confirmar])).erro.message, /dono do domínio diferente/);
  assert.equal(c.escritas().length, 0);
});

test('create-mailbox: cria poc48-5gb-1 com licença livre; senha só no manifesto (nem saída, nem log)', async (t) => {
  const servidor = servidorComDominio();
  servidor.estado.contratos.get(POC).set(P5, { amount: 1 });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  const { codigo, saida } = await c.rodar(['create-mailbox', '5gb', c.confirmar]);

  assert.equal(codigo, 0, saida);
  const corpo = new URLSearchParams(c.escritas()[0].corpo);
  assert.equal(corpo.get('mail'), CAIXA_5);
  assert.equal(corpo.get('accounttype'), P5);
  const [caixa] = c.lerManifestoAtual().caixas;
  assert.equal(caixa.estado, 'active');
  assert.equal(caixa.senha, corpo.get('password'));
  assert.ok(!saida.includes(caixa.senha));
  assert.ok(!c.logs().includes(caixa.senha));
  assert.equal(c.lerManifestoAtual().latencias.length, 1);
});

test('create-mailbox: variação nas licenças do poc48 → para e chama o cleanup (saída 3)', async (t) => {
  const servidor = servidorComDominio({
    sobrescrever: ({ metodo, caminho, estado }) => {
      if (metodo === 'POST' && caminho === '/mailbox') estado.contratos.get(POC).set('99', { amount: 1 });
      return null;
    },
  });
  servidor.estado.contratos.get(POC).set(P5, { amount: 1 });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  const { codigo, saida } = await c.rodar(['create-mailbox', '5gb', c.confirmar]);
  assert.equal(codigo, 3);
  assert.match(saida, /variação não prevista nas licenças.*chamando cleanup/);
  assert.ok(c.escritas().map(rota).includes(`DELETE /mailbox/${CAIXA_5}`));
  assert.ok(c.escritas().map(rota).includes(`DELETE /client/${POC}/product/${P5}`));
});

test('create-mailbox: item novo só no período aberto → avisa, grava e sai 3, sem cleanup', async (t) => {
  const servidor = servidorComDominio({
    sobrescrever: ({ metodo, caminho, estado }) => {
      if (metodo === 'POST' && caminho === '/mailbox') estado.periodo.items.push({ produto: 'uso' });
      return null;
    },
  });
  servidor.estado.contratos.get(POC).set(P5, { amount: 1 });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  const { codigo, saida } = await c.rodar(['create-mailbox', '5gb', c.confirmar]);
  assert.equal(codigo, 3);
  assert.match(saida, /variação no período aberto.*nada foi cancelado/);
  assert.deepEqual(c.escritas().map(rota), ['POST /mailbox']);
  assert.equal(c.lerManifestoAtual().escritas.at(-1).periodo.length, 1);
});

test('change-quota: sem licença livre do produto de destino, recusa sem PUT', async (t) => {
  const servidor = servidorComDominio();
  servidor.estado.contratos.get(POC).set(P5, { amount: 1 });
  servidor.estado.contratos.get(POC).set(P25, { amount: 1 });
  servidor.estado.caixas.set(CAIXA_5, { accounttype: P5 });
  servidor.estado.caixas.set(`poc48-25gb-1@${DOMINIO}`, { accounttype: P25 });
  const caixas = [{ endereco: CAIXA_5, produto: '5gb', productId: 55, estado: 'active', senha: 'x', nomeExibicao: 'poc48 5gb' }];
  const c = cenario(t, { manifesto: manifestoPronto({ caixas }), servidor });
  assert.match((await c.rodar(['change-quota', CAIXA_5, '25gb', c.confirmar])).erro.message, /sem licença livre do produto 25gb/);
  assert.equal(c.escritas().length, 0);

  servidor.estado.caixas.delete(`poc48-25gb-1@${DOMINIO}`);
  const { codigo, saida } = await c.rodar(['change-quota', CAIXA_5, '25gb', c.confirmar]);
  assert.equal(codigo, 0, saida);
  const put = new URLSearchParams(c.escritas()[0].corpo);
  assert.equal(put.get('accounttype'), P25);
  assert.equal(put.has('confirm_purchase'), false);
});

test('CA4: block-client envia reason=Outros motivos só para o poc48', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto() });
  assert.equal((await c.rodar(['block-client', c.confirmar])).codigo, 0);
  const [put] = c.escritas();
  assert.equal(rota(put), `PUT /client/${POC}/block`);
  assert.equal(new URLSearchParams(put.corpo).get('reason'), 'Outros motivos');
});

test('CA2: password recusa sem TTY; com TTY grava a senha em arquivo 600 e imprime só o caminho', async (t) => {
  const senhaDaCaixa = ['Ab', '1#', 'x'].join('');
  const caixas = [{ endereco: CAIXA_5, produto: '5gb', estado: 'active', senha: senhaDaCaixa }];
  const c = cenario(t, { manifesto: manifestoPronto({ caixas }) });
  assert.match((await c.rodar(['password', CAIXA_5], { tty: false })).erro.message, /TTY/);

  const { codigo, saida } = await c.rodar(['password', CAIXA_5], { tty: true });
  assert.equal(codigo, 0);
  const arquivo = saida.trim();
  assert.equal(arquivo, join(c.pasta, `password-${CAIXA_5}.txt`));
  assert.equal(statSync(arquivo).mode & 0o777, 0o600);
  assert.equal(readFileSync(arquivo, 'utf8').trim(), senhaDaCaixa);
  assert.ok(!saida.includes(senhaDaCaixa));
  assert.equal(c.servidor.fetch.chamadas.length, 0);
});

function servidorSujo(opcoes) {
  const servidor = servidorComDominio(opcoes);
  servidor.estado.contratos.get(POC).set(P5, { amount: 1 });
  servidor.estado.contratos.get(POC).set(P25, { amount: 1 });
  servidor.estado.caixas.set(CAIXA_5, { accounttype: P5 });
  servidor.estado.caixas.set(`poc48-25gb-1@${DOMINIO}`, { accounttype: P25 });
  servidor.estado.features.add(`${CAIXA_5} skybox.enabletalk`);
  return servidor;
}

const MANIFESTO_SUJO = () =>
  manifestoPronto({
    caixas: [{ endereco: CAIXA_5, produto: '5gb', estado: 'active' }],
    features: [{ caixa: CAIXA_5, chave: 'skybox.enabletalk', ligada: true }],
    compras: { '5gb': { estado: 'done', productId: 55 } },
  });

test('CA9: cleanup na ordem do plano, cancela todo produto da allowlist (inclusive o não registrado) e é idempotente', async (t) => {
  const c = cenario(t, { manifesto: MANIFESTO_SUJO(), servidor: servidorSujo() });
  writeFileSync(join(c.pasta, `password-${CAIXA_5}.txt`), 'x\n');
  const { codigo, saida } = await c.rodar(['cleanup']);

  assert.equal(codigo, 0, saida);
  const caixa25 = `poc48-25gb-1@${DOMINIO}`;
  assert.deepEqual(c.escritas().map(rota), [
    `DELETE /mailbox/${CAIXA_5}`,
    `DELETE /mailbox/${caixa25}`,
    `DELETE /mailbox/deleted/${CAIXA_5}`,
    `DELETE /mailbox/deleted/${caixa25}`,
    `DELETE /mailbox/${CAIXA_5}/app-feature/skybox.enabletalk`,
    `DELETE /client/${POC}/product/${P5}`,
    `DELETE /client/${POC}/product/${P25}`,
    `DELETE /domain/${DOMINIO}`,
    `PUT /client/${POC}/block`,
  ]);
  assert.match(saida, /0 recursos de teste restantes/);
  assert.equal(c.servidor.estado.contratos.get(REVENDA).size, 2);
  assert.ok(!readdirSync(c.pasta).some((nome) => nome.startsWith('password-')));
  assert.ok(c.servidor.fetch.chamadas.every((chamada) => !/\/client(\?|$)/.test(chamada.url)));

  const escritasAntes = c.escritas().length;
  const segunda = await c.rodar(['cleanup']);
  assert.equal(segunda.codigo, 0, segunda.saida);
  assert.equal(c.escritas().length, escritasAntes);
});

test('CA9: cleanup com DELETE de produto recusado (400) sai ≠ 0 sem laço e registra a mensagem', async (t) => {
  let deletes = 0;
  const recusa = servidorSujo({
    sobrescrever: ({ metodo, caminho }) => {
      if (metodo !== 'DELETE' || caminho !== `/client/${POC}/product/${P5}`) return null;
      deletes++;
      return respostaJson(400, { success: false, message: 'contratação mínima definida' });
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: recusa });
  const { codigo, saida } = await c.rodar(['cleanup']);

  assert.equal(codigo, 1);
  assert.equal(deletes, 1);
  assert.match(saida, /FALHA: cancelamento do produto 5gb recusado \(HTTP 400\) contratação mínima definida/);
  assert.match(saida, /RESTA: contrato 5gb/);
  assert.equal(c.lerManifestoAtual().cancelamentosRecusados[0].mensagem, 'contratação mínima definida');
});

test('CA9: cleanup não toca caixa nem domínio de outro dono; contrato fora da allowlist fica como resto', async (t) => {
  const servidor = servidorSujo();
  servidor.estado.dominios.set(DOMINIO, { clientId: Number(REVENDA) });
  servidor.estado.contratos.get(POC).set('99', { amount: 1 });
  const c = cenario(t, { manifesto: MANIFESTO_SUJO(), servidor });
  const { codigo, saida } = await c.rodar(['cleanup']);

  assert.equal(codigo, 1);
  const rotas = c.escritas().map(rota);
  assert.ok(rotas.every((item) => !item.includes('/mailbox') && !item.startsWith('DELETE /domain')));
  assert.ok(!rotas.includes(`DELETE /client/${POC}/product/99`));
  assert.match(saida, /RESTA: contrato 99/);
  assert.match(saida, /não confirmado como do poc48/);
});

test('CA9: cleanup sem id do poc48 no manifesto aborta sem chamar a API', async (t) => {
  const c = cenario(t, { manifesto: { revenda: { clientId: REVENDA } } });
  assert.match((await c.rodar(['cleanup'])).erro.message, /ausente no manifesto/);
  assert.equal(c.servidor.fetch.chamadas.length, 0);
});

test('CA8: check-secrets procura também senhas de caixa e o CNPJ do poc48; redação mascara taxNumber', async (t) => {
  const raiz = pastaTemporaria(t);
  const senhaDaCaixa = ['Zz', '9!', 'q'].join('');
  const sujo = join(raiz, 'sujo.txt');
  writeFileSync(sujo, `caixa ${senhaDaCaixa} e documento ${CNPJ_FICTICIO}\n`);
  const pasta = join(pastaTemporaria(t), 'estado');
  mkdirSync(pasta);
  writeFileSync(join(pasta, 'manifesto.json'), JSON.stringify({ caixas: [{ senhasAnteriores: [senhaDaCaixa] }] }));
  let saida = '';
  const codigo = await executar(['check-secrets', sujo], {
    ambiente: { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: pasta, CITMAIL_POC_TAX_NUMBER: CNPJ_FICTICIO },
    executarGit: (argumentos) => (argumentos[0] === 'rev-parse' ? `${raiz}\n` : ''),
    escreverSaida: (texto) => { saida += texto; },
  });
  assert.equal(codigo, 1);
  assert.match(saida, /2 ocorrência\(s\)/);
  assert.ok(!redigir(`{"taxNumber":"${CNPJ_FICTICIO}"}`).includes(CNPJ_FICTICIO));
});

// --- Revisão do passo 1c ---

test('revisão: todo subcomando que chama a API tem lista branca (delete-mailbox e existing-domain incluídos)', () => {
  const comApi = [
    ...SUBCOMANDOS.filter((nome) => !['check-secrets', 'password', 'existing-domain'].includes(nome)),
    ...SUBCOMANDOS_DOMINIO_EXISTENTE,
    ...ESCRITAS,
  ];
  for (const subcomando of comApi) {
    assert.ok(CAMINHOS_PERMITIDOS[subcomando], `${subcomando} sem lista branca`);
  }
  assert.equal(SUBCOMANDOS_DOMINIO_EXISTENTE.length, 11);
  verificarRequisicao('delete-mailbox', 'DELETE', `/mailbox/deleted/${CAIXA_5}`, null, CONTEXTO);
  assert.throws(() => verificarRequisicao('delete-mailbox', 'DELETE', `/mailbox/joao@${DOMINIO}`, null, CONTEXTO), /fora da lista branca/);
});

test('revisão: purchase-license, cleanup e block-client confirmam GET /client/{poc48} com name poc48 antes de escrever', async (t) => {
  const outro = () => skymailFalsa({
    sobrescrever: ({ caminho }) => (caminho === `/client/${POC}` ? respostaJson(200, { success: true, data: { name: 'Cliente Real' } }) : null),
  });
  for (const argumentos of [['purchase-license', '5gb'], ['cleanup'], ['block-client']]) {
    const c = cenario(t, { manifesto: manifestoPronto(), servidor: outro() });
    const { erro } = await c.rodar([...argumentos, c.confirmar]);
    assert.match(erro.message, /não confirma o cliente poc48/, argumentos[0]);
    assert.equal(c.escritas().length, 0);
  }
  const semRevenda = cenario(t, { manifesto: manifestoPronto({ revenda: undefined }) });
  assert.match((await semRevenda.rodar(['cleanup'])).erro.message, /revenda ausente/);
  assert.equal(semRevenda.servidor.fetch.chamadas.length, 0);
});

test('revisão: POST da compra 2xx com contrato ainda invisível fica pending; absent só volta com a marca do responsável', async (t) => {
  let posts = 0;
  const servidor = skymailFalsa({
    sobrescrever: ({ metodo, caminho }) => {
      if (metodo !== 'POST' || caminho !== `/client/${POC}/product`) return null;
      posts++;
      return respostaJson(201, { success: true, data: {} });
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  assert.equal((await c.rodar(['purchase-license', '5gb', c.confirmar])).codigo, 1);
  assert.equal(c.lerManifestoAtual().compras['5gb'].estado, 'pending');
  const segunda = await c.rodar(['purchase-license', '5gb', c.confirmar]);
  assert.match(segunda.saida, /fica pending/);
  assert.equal(posts, 1);

  const ausente = manifestoPronto({ compras: { '5gb': { estado: 'absent', productId: 55 } } });
  const d = cenario(t, { manifesto: ausente });
  assert.match((await d.rodar(['purchase-license', '5gb', d.confirmar])).erro.message, /compraLiberadaPeloResponsavel/);
  assert.equal(d.escritas().length, 0);
  const liberado = cenario(t, { manifesto: { ...ausente, compraLiberadaPeloResponsavel: '5gb' } });
  assert.equal((await liberado.rodar(['purchase-license', '5gb', liberado.confirmar])).codigo, 0);
  assert.equal(liberado.lerManifestoAtual().compraLiberadaPeloResponsavel, undefined);
});

test('revisão: amount ausente na resposta da compra → para sem PUT e bloqueia a segunda', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: skymailFalsa({ multiplicador: NaN }) });
  const { codigo, saida } = await c.rodar(['purchase-license', '5gb', c.confirmar]);
  assert.equal(codigo, 1);
  assert.match(saida, /amount ausente/);
  assert.deepEqual(c.escritas().map(rota), [`POST /client/${POC}/product`]);
  assert.ok(c.lerManifestoAtual().comprasBloqueadas);
});

test('revisão: cleanup só trata 404 como ausente; outro status vira FALHA/RESTA e a checagem não diz 0', async (t) => {
  const servidor = servidorSujo({
    sobrescrever: ({ metodo, caminho }) => (metodo === 'GET' && caminho === `/mailbox/${CAIXA_5}` ? respostaJson(500, { success: false }) : null),
  });
  const c = cenario(t, { manifesto: MANIFESTO_SUJO(), servidor });
  const { codigo, saida } = await c.rodar(['cleanup']);
  assert.equal(codigo, 1);
  assert.ok(!c.escritas().map(rota).includes(`DELETE /mailbox/${CAIXA_5}`));
  assert.match(saida, /FALHA: caixa poc48-5gb-1@poc48\.citmail\.com\.br ilegível \(HTTP 500\)/);
  assert.match(saida, /RESTA: caixa poc48-5gb-1@poc48\.citmail\.com\.br \(HTTP 500\)/);
  assert.doesNotMatch(saida, /0 recursos de teste restantes/);
});

const PID_INEXISTENTE = () => Number(readFileSync('/proc/sys/kernel/pid_max', 'utf8').trim()) + 1;

test('revisão: manifesto gravado por .tmp + rename com .bak 600; lock de processo da PoC recusa com caminho e comando', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto() });
  await c.rodar(['block-client', c.confirmar]);
  const arquivos = readdirSync(c.pasta);
  assert.ok(arquivos.includes('manifesto.json.bak'));
  assert.ok(!arquivos.includes('manifesto.json.tmp'));
  assert.ok(!arquivos.includes('manifesto.lock'));
  assert.equal(statSync(join(c.pasta, 'manifesto.json.bak')).mode & 0o777, 0o600);

  const lock = join(c.pasta, 'manifesto.lock');
  writeFileSync(lock, '4242\n');
  const antes = c.servidor.fetch.chamadas.length;
  const { erro } = await c.rodar(['cleanup'], { processoDaPoc: (pid) => pid === 4242 });
  assert.match(erro.message, /outra execução da PoC em andamento \(pid 4242/);
  assert.ok(erro.message.includes(lock));
  assert.ok(erro.message.includes(`rm ${lock}`));
  assert.equal(c.servidor.fetch.chamadas.length, antes);
});

test('revisão: lock velho (pid inexistente ou que não é da PoC) é renomeado e retomado', async (t) => {
  for (const pid of [PID_INEXISTENTE(), process.pid]) {
    const c = cenario(t, { manifesto: manifestoPronto() });
    writeFileSync(join(c.pasta, 'manifesto.lock'), `${pid}\n`);
    assert.equal((await c.rodar(['cleanup'])).codigo, 0);
    const arquivos = readdirSync(c.pasta);
    assert.ok(!arquivos.includes('manifesto.lock'));
    assert.equal(arquivos.filter((nome) => nome.startsWith('manifesto.lock.velho-')).length, 1);
  }
});

test('revisão: processoDaPoc confere poc.js em /proc/<pid>/cmdline', async (t) => {
  assert.equal(processoDaPoc(PID_INEXISTENTE()), false);
  assert.equal(processoDaPoc(process.pid), false);
  const pasta = pastaTemporaria(t);
  writeFileSync(join(pasta, 'poc.js'), 'setTimeout(() => {}, 20000)\n');
  const filho = spawn(process.execPath, [join(pasta, 'poc.js')], { stdio: 'ignore' });
  t.after(() => filho.kill('SIGKILL'));
  await new Promise((resolve) => filho.once('spawn', resolve));
  assert.equal(processoDaPoc(filho.pid), true);
});

test('revisão: base do manifesto fora das duas da Skymail é recusada; fetch sem seguir redirecionamento', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto({ base: 'https://exemplo.invalid/v1' }) });
  assert.match((await c.rodar(['cleanup'])).erro.message, /base do manifesto/);
  assert.equal(c.servidor.fetch.chamadas.length, 0);

  const d = cenario(t, { manifesto: manifestoPronto() });
  await d.rodar(['block-client', d.confirmar]);
  assert.ok(d.servidor.fetch.chamadas.every((chamada) => chamada.redirect === 'error'));
});

test('revisão: CNPJ formatado também é segredo; segredo partido entre duas escritas não escapa', () => {
  const formatado = '11.222.333/0001-81';
  assert.deepEqual(formasDoDocumento(formatado), [formatado, CNPJ_FICTICIO]);
  assert.ok(formasDoDocumento(CNPJ_FICTICIO).includes(formatado));

  const resultado = rodarFilho(
    `import { instalar } from ${JSON.stringify(REDACAO)};
     instalar();
     const s = process.env.CITMAIL_ADMIN_PASSWORD;
     process.stdout.write('a ' + s.slice(0, 4));
     process.stdout.write(s.slice(4) + ' b\\n');
     process.stdout.write('doc ' + ${JSON.stringify(formatado)} + ' sem fim de linha');`,
    { ...AMBIENTE_FICTICIO, CITMAIL_POC_TAX_NUMBER: CNPJ_FICTICIO },
  );
  assert.equal(resultado.status, 0);
  assert.ok(!resultado.stdout.includes(SENHA_FICTICIA));
  assert.ok(!resultado.stdout.includes(formatado));
  assert.match(resultado.stdout, /a \[redigido\] b\ndoc \[redigido\] sem fim de linha/);
});

test('revisão: CITMAIL_POC_ESTADO dentro do repositório é recusado', async () => {
  const dentro = join(PASTA_API, 'estado-poc-teste');
  await assert.rejects(
    executar(['cleanup'], { ambiente: { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: dentro }, fetch: fetchFalso(() => loginOk()) }),
    /dentro do repositório/,
  );
  assert.throws(() => statSync(dentro), { code: 'ENOENT' });
});

test('revisão: endereço de caixa não se repete depois de change-quota', async (t) => {
  const servidor = servidorComDominio();
  servidor.estado.contratos.get(POC).set(P5, { amount: 2 });
  const caixas = [{ endereco: CAIXA_5, produto: '25gb', productId: 66, estado: 'purged' }];
  const c = cenario(t, { manifesto: manifestoPronto({ caixas }), servidor });
  assert.equal((await c.rodar(['create-mailbox', '5gb', c.confirmar])).codigo, 0);
  assert.equal(new URLSearchParams(c.escritas()[0].corpo).get('mail'), `poc48-5gb-2@${DOMINIO}`);
});

test('revisão: create-domain com domínio e TXT já registrados não refaz o POST da propriedade', async (t) => {
  const servidor = servidorComDominio();
  const dominio = { nome: DOMINIO, verificacao: { status: 200, type: 'TXT', key: 'sky-domain-verification', value: 'v3r1f' } };
  const c = cenario(t, { manifesto: manifestoPronto({ dominio }), servidor });
  const { codigo, saida } = await c.rodar(['create-domain', c.confirmar]);
  assert.equal(codigo, 0);
  assert.match(saida, /TXT já registrado/);
  assert.equal(c.escritas().length, 0);
});

test('revisão: dry-run lê ID_CLIENTE do ambiente injetado; create-client só lê /client do id devolvido', async (t) => {
  const c = cenario(t, { ambiente: { ID_CLIENTE: REVENDA } });
  assert.equal((await c.rodar(['dry-run'])).codigo, 0);
  assert.equal(c.lerManifestoAtual().revenda.clientId, REVENDA);

  verificarRequisicao('create-client', 'GET', `/client/${POC}`, null, { idRevenda: REVENDA, idNovo: POC });
  assert.throws(() => verificarRequisicao('create-client', 'GET', '/client/123', null, { idRevenda: REVENDA, idNovo: POC }), /fora da lista branca/);
  assert.throws(() => verificarRequisicao('create-client', 'GET', `/client/${POC}`, null, { idRevenda: REVENDA }), /fora da lista branca/);
});

function cenarioComCaixa(t) {
  const servidor = servidorComDominio();
  servidor.estado.contratos.get(POC).set(P5, { amount: 1 });
  servidor.estado.caixas.set(CAIXA_5, { accounttype: P5 });
  const caixas = [{ endereco: CAIXA_5, produto: '5gb', productId: 55, estado: 'active', senha: ['Ol', 'd1#'].join(''), nomeExibicao: 'poc48 5gb' }];
  return cenario(t, { manifesto: manifestoPronto({ caixas }), servidor });
}

test('change-password: troca a senha, guarda a anterior e não imprime nenhuma das duas', async (t) => {
  const c = cenarioComCaixa(t);
  const { codigo, saida } = await c.rodar(['change-password', CAIXA_5, c.confirmar]);
  assert.equal(codigo, 0, saida);
  const nova = new URLSearchParams(c.escritas()[0].corpo).get('password');
  const [caixa] = c.lerManifestoAtual().caixas;
  assert.equal(caixa.senha, nova);
  assert.deepEqual(caixa.senhasAnteriores, ['Old1#']);
  assert.ok(!saida.includes(nova) && !saida.includes('Old1#'));
});

test('suspend/reactivate: caixa com accountstatus e domínio com status', async (t) => {
  const c = cenarioComCaixa(t);
  assert.equal((await c.rodar(['suspend', CAIXA_5, c.confirmar])).codigo, 0);
  assert.equal((await c.rodar(['reactivate', CAIXA_5, c.confirmar])).codigo, 0);
  assert.equal((await c.rodar(['suspend', 'domain', c.confirmar])).codigo, 0);
  assert.equal((await c.rodar(['reactivate', DOMINIO, c.confirmar])).codigo, 0);
  const corpos = c.escritas().map((chamada) => `${rota(chamada)} ${new URLSearchParams(chamada.corpo).get('accountstatus') ?? new URLSearchParams(chamada.corpo).get('status')}`);
  assert.deepEqual(corpos, [
    `PUT /mailbox/${CAIXA_5} disabled`,
    `PUT /mailbox/${CAIXA_5} active`,
    `PUT /domain/${DOMINIO} blocked`,
    `PUT /domain/${DOMINIO} active`,
  ]);
  assert.equal(c.lerManifestoAtual().caixas[0].estado, 'active');
});

test('feature on|off: liga e desliga talk na caixa; o manifesto acompanha', async (t) => {
  const c = cenarioComCaixa(t);
  assert.equal((await c.rodar(['feature', 'on', CAIXA_5, 'talk', c.confirmar])).codigo, 0);
  assert.equal(c.lerManifestoAtual().features[0].ligada, true);
  assert.equal((await c.rodar(['feature', 'off', CAIXA_5, 'talk', c.confirmar])).codigo, 0);
  assert.equal(c.lerManifestoAtual().features[0].ligada, false);
  assert.deepEqual(c.escritas().map(rota), [
    `POST /mailbox/${CAIXA_5}/app-feature/skybox.enabletalk`,
    `DELETE /mailbox/${CAIXA_5}/app-feature/skybox.enabletalk`,
  ]);
});

test('delete-mailbox: exclusão lógica e definitiva; caixa fica purged', async (t) => {
  const c = cenarioComCaixa(t);
  const { codigo, saida } = await c.rodar(['delete-mailbox', CAIXA_5, c.confirmar]);
  assert.equal(codigo, 0, saida);
  assert.deepEqual(c.escritas().map(rota), [`DELETE /mailbox/${CAIXA_5}`, `DELETE /mailbox/deleted/${CAIXA_5}`]);
  assert.equal(c.lerManifestoAtual().caixas[0].estado, 'purged');
});

// --- Revisão do passo 1c, ciclo 2 ---

test('revisão 2: POST 200 com success:false vira refused (sem pending) e só volta com a marca, guardando o histórico', async (t) => {
  const servidor = skymailFalsa({
    sobrescrever: ({ metodo, caminho }) =>
      metodo === 'POST' && caminho === `/client/${POC}/product` ? respostaJson(200, { success: false, message: 'sem saldo' }) : null,
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  const { codigo, saida } = await c.rodar(['purchase-license', '5gb', c.confirmar]);
  assert.equal(codigo, 1);
  assert.match(saida, /recusada \(HTTP 200\) sem saldo/);
  assert.equal(c.lerManifestoAtual().compras['5gb'].estado, 'refused');
  assert.match((await c.rodar(['purchase-license', '5gb', c.confirmar])).erro.message, /ficou refused.*compraLiberadaPeloResponsavel/);
  assert.equal(c.escritas().length, 1);

  const liberado = cenario(t, { manifesto: { ...c.lerManifestoAtual(), compraLiberadaPeloResponsavel: '5gb' } });
  assert.equal((await liberado.rodar(['purchase-license', '5gb', liberado.confirmar])).codigo, 0);
  const compra = liberado.lerManifestoAtual().compras['5gb'];
  assert.equal(compra.estado, 'done');
  assert.deepEqual(compra.anteriores.map((item) => item.estado), ['refused']);
});

test('revisão 2: POST sem resposta e contrato ausente vira absent-sem-resposta; só volta com compraConferidaNoPainel', async (t) => {
  const pendente = { estado: 'pending', productId: 55, antes: { contratos: [] }, semResposta: { erro: 'TimeoutError' } };
  const c = cenario(t, { manifesto: manifestoPronto({ compras: { '5gb': pendente } }) });
  const { codigo, saida } = await c.rodar(['purchase-license', '5gb', c.confirmar]);
  assert.equal(codigo, 1);
  assert.match(saida, /confira no painel/);
  assert.equal(c.lerManifestoAtual().compras['5gb'].estado, 'absent-sem-resposta');

  const soLiberado = cenario(t, { manifesto: { ...c.lerManifestoAtual(), compraLiberadaPeloResponsavel: '5gb' } });
  assert.match((await soLiberado.rodar(['purchase-license', '5gb', soLiberado.confirmar])).erro.message, /compraConferidaNoPainel/);
  assert.equal(soLiberado.escritas().length, 0);

  const conferido = cenario(t, { manifesto: { ...c.lerManifestoAtual(), compraConferidaNoPainel: '5gb' } });
  assert.equal((await conferido.rodar(['purchase-license', '5gb', conferido.confirmar])).codigo, 0);
  assert.equal(conferido.lerManifestoAtual().compraConferidaNoPainel, undefined);
});

test('revisão 2: pasta de estado via symlink para dentro do repositório é recusada (git -C + realpath)', async (t) => {
  const link = join(pastaTemporaria(t), 'atalho');
  symlinkSync(PASTA_API, link);
  const pasta = join(link, 'estado-poc-teste');
  await assert.rejects(
    executar(['cleanup'], { ambiente: { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: pasta }, fetch: fetchFalso(() => loginOk()) }),
    /dentro do repositório/,
  );
  assert.throws(() => statSync(join(PASTA_API, 'estado-poc-teste')), { code: 'ENOENT' });
});

test('revisão 2: SIGTERM esvazia o buffer de redação e sai com 143', () => {
  const resultado = rodarFilho(
    `import { instalar } from ${JSON.stringify(REDACAO)};
     instalar();
     process.stdout.write('parcial ' + process.env.CITMAIL_ADMIN_PASSWORD);
     setTimeout(() => {}, 5000);
     process.kill(process.pid, 'SIGTERM');`,
    AMBIENTE_FICTICIO,
  );
  assert.equal(resultado.status, 143);
  assert.equal(resultado.stdout, 'parcial [redigido]');
});

test('revisão 2: delete-mailbox não tem PUT /mailbox na lista branca', () => {
  assert.throws(() => verificarRequisicao('delete-mailbox', 'PUT', `/mailbox/${CAIXA_5}`, {}, CONTEXTO), /fora da lista branca/);
});

test('revisão 2: cleanup com 500 em /mailbox/deleted vira FALHA e RESTA, sem DELETE dessa caixa e sem dizer 0', async (t) => {
  const servidor = servidorSujo({
    sobrescrever: ({ metodo, caminho }) =>
      metodo === 'GET' && caminho === `/mailbox/deleted/${CAIXA_5}` ? respostaJson(500, { success: false }) : null,
  });
  const c = cenario(t, { manifesto: MANIFESTO_SUJO(), servidor });
  const { codigo, saida } = await c.rodar(['cleanup']);
  assert.equal(codigo, 1);
  assert.ok(!c.escritas().map(rota).includes(`DELETE /mailbox/deleted/${CAIXA_5}`));
  assert.match(saida, /FALHA: caixa deletada poc48-5gb-1@poc48\.citmail\.com\.br ilegível \(HTTP 500\)/);
  assert.match(saida, /RESTA: caixa deletada poc48-5gb-1@poc48\.citmail\.com\.br \(HTTP 500\)/);
  assert.doesNotMatch(saida, /0 recursos de teste restantes/);
});

// --- Retomada da janela (decisão de 2026-10-19) ---

const P_DOMINIO = '1';
const P_QUARENTENA = '12';
const PRODUTOS_DOMINIO = { dominio: { productId: 1, nome: 'Domínio' }, quarentena: { productId: 12, nome: 'E-mail Quarentena' } };

function comContratosDoDominio(servidor) {
  servidor.estado.contratos.get(POC).set(P_DOMINIO, { amount: 1, name: 'Domínio' });
  servidor.estado.contratos.get(POC).set(P_QUARENTENA, { amount: 1, name: 'E-mail Quarentena' });
  return servidor;
}

test('retomada: dry-run grava produtosDoDominio pelo nome exato e único do estoque da revenda', async (t) => {
  assert.deepEqual(
    produtosDoDominioDoEstoque([
      { productId: 1, name: 'Domínio' },
      { productId: 12, name: 'E-mail Quarentena' },
      { productId: 13, name: 'E-mail Quarentena Plus' },
      { productId: 252, name: 'Registro de domínio nacional' },
    ]),
    PRODUTOS_DOMINIO,
  );
  assert.deepEqual(produtosDoDominioDoEstoque([{ productId: 1, name: 'Domínio' }, { productId: 2, name: 'Domínio' }]), {});

  const servidor = skymailFalsa();
  servidor.estado.contratos.get(REVENDA).set(P_DOMINIO, { amount: 3, total: 0, name: 'Domínio' });
  servidor.estado.contratos.get(REVENDA).set(P_QUARENTENA, { amount: 3, total: 0, name: 'E-mail Quarentena' });
  const c = cenario(t, { manifesto: { revenda: { clientId: REVENDA } }, servidor });
  const { codigo, saida } = await c.rodar(['dry-run']);
  assert.equal(codigo, 0, saida);
  assert.deepEqual(c.lerManifestoAtual().produtosDoDominio, PRODUTOS_DOMINIO);
  assert.match(saida, /acompanha o domínio: 1 \| Domínio/);
});

test('retomada: create-domain com Domínio e E-mail Quarentena novos é esperado (contratosDoDominio, sem cleanup); outro contrato novo dispara', async (t) => {
  const aoCriar = (extras) => ({ metodo, caminho, estado }) => {
    if (metodo === 'POST' && caminho === '/domain') {
      for (const id of [P_DOMINIO, P_QUARENTENA, ...extras]) estado.contratos.get(POC).set(id, { amount: 1, name: `produto ${id}` });
    }
    return null;
  };
  const c = cenario(t, { manifesto: manifestoPronto({ produtosDoDominio: PRODUTOS_DOMINIO }), servidor: skymailFalsa({ sobrescrever: aoCriar([]) }) });
  const { codigo, saida } = await c.rodar(['create-domain', c.confirmar]);
  assert.equal(codigo, 0, saida);
  assert.match(saida, /acompanham o domínio \(esperados/);
  assert.deepEqual(c.escritas().map(rota), ['POST /domain', `POST /domain/${DOMINIO}/property`]);
  const manifesto = c.lerManifestoAtual();
  assert.deepEqual(manifesto.contratosDoDominio.map((item) => item.productId).sort(), [P_DOMINIO, P_QUARENTENA]);
  assert.deepEqual(manifesto.escritas.at(-1).licencas, []);

  const d = cenario(t, { manifesto: manifestoPronto({ produtosDoDominio: PRODUTOS_DOMINIO }), servidor: skymailFalsa({ sobrescrever: aoCriar(['99']) }) });
  const outro = await d.rodar(['create-domain', d.confirmar]);
  assert.equal(outro.codigo, 3);
  assert.match(outro.saida, /variação não prevista nas licenças do poc48: contrato 99/);
  assert.ok(d.escritas().map(rota).includes(`DELETE /domain/${DOMINIO}`));
  assert.ok(!d.escritas().map(rota).some((item) => /product\/(1|12)$/.test(item)));
});

test('retomada: contrato sem amount nas duas leituras não é variação', () => {
  const base = { contratos: [{ productId: 1 }], periodo: { total: 0, itens: 0 } };
  assert.deepEqual(variacoes(base, base).licencas, []);
  assert.equal(variacoes({ ...base, contratos: [] }, base, { esperados: new Set(['1']) }).esperadas.length, 1);
});

test('retomada: cleanup lista os contratos do domínio como RESTA (acompanha o domínio), não os cancela e não conta como pendência', async (t) => {
  const c = cenario(t, { manifesto: { ...MANIFESTO_SUJO(), produtosDoDominio: PRODUTOS_DOMINIO }, servidor: comContratosDoDominio(servidorSujo()) });
  const { codigo, saida } = await c.rodar(['cleanup']);
  assert.equal(codigo, 0, saida);
  assert.match(saida, /RESTA \(acompanha o domínio\): contrato 1 Domínio \(amount 1\)/);
  assert.match(saida, /RESTA \(acompanha o domínio\): contrato 12 E-mail Quarentena \(amount 1\)/);
  assert.doesNotMatch(saida, /RESTA: contrato/);
  assert.ok(!c.escritas().map(rota).some((item) => /product\/(1|12)$/.test(item)));
  assert.equal(c.lerManifestoAtual().limpezas.at(-1).acompanhamDominio.length, 2);
});

test('retomada: 404 no DELETE de produto reconcilia por GET: some → cancelado-com-404; continua → FALHA', async (t) => {
  const com404 = (remover) => servidorSujo({
    sobrescrever: ({ metodo, caminho, estado }) => {
      if (metodo !== 'DELETE' || caminho !== `/client/${POC}/product/${P5}`) return null;
      if (remover) estado.contratos.get(POC).delete(P5);
      return respostaJson(404, { success: false, message: 'WebHookClient not found' });
    },
  });
  const c = cenario(t, { manifesto: MANIFESTO_SUJO(), servidor: com404(true) });
  const sumiu = await c.rodar(['cleanup']);
  assert.equal(sumiu.codigo, 0, sumiu.saida);
  assert.match(sumiu.saida, /DELETE produto 5gb 404 → cancelado-com-404 \(sumiu do GET; WebHookClient not found\)/);
  const manifesto = c.lerManifestoAtual();
  assert.deepEqual(
    [manifesto.cancelamentos[0].chave, manifesto.cancelamentos[0].resultado, manifesto.cancelamentos[0].mensagem],
    ['5gb', 'cancelado-com-404', 'WebHookClient not found'],
  );
  assert.equal(manifesto.compras['5gb'].cancelamento.resultado, 'cancelado-com-404');

  const d = cenario(t, { manifesto: MANIFESTO_SUJO(), servidor: com404(false) });
  const ficou = await d.rodar(['cleanup']);
  assert.equal(ficou.codigo, 1);
  assert.match(ficou.saida, /FALHA: cancelamento do produto 5gb recusado \(HTTP 404\) WebHookClient not found/);
  assert.equal(d.lerManifestoAtual().cancelamentos, undefined);
  assert.equal(d.lerManifestoAtual().cancelamentosRecusados[0].status, 404);
});

test('retomada: unblock-client desbloqueia só o poc48 bloqueado, com --confirm, e é idempotente', async (t) => {
  const servidor = skymailFalsa({
    sobrescrever: ({ metodo, caminho, estado }) => {
      if (metodo !== 'PUT' || caminho !== `/client/${POC}/unblock`) return null;
      estado.clientes.get(POC).client_status = 'ACTIVE';
      return respostaJson(200, { success: true });
    },
  });
  servidor.estado.clientes.get(POC).client_status = 'BLOCKED';
  const bloqueado = { clientId: POC, nome: 'poc48', conferido: true, bloqueadoEm: '2026-10-13T19:07:14.583Z' };
  const c = cenario(t, { manifesto: manifestoPronto({ poc48: bloqueado }), servidor });
  assert.match((await c.rodar(['unblock-client'])).erro.message, /exige --confirm=/);

  const { codigo, saida } = await c.rodar(['unblock-client', c.confirmar]);
  assert.equal(codigo, 0, saida);
  assert.deepEqual(c.escritas().map(rota), [`PUT /client/${POC}/unblock`]);
  assert.equal(c.escritas()[0].corpo, undefined);
  const poc48 = c.lerManifestoAtual().poc48;
  assert.equal(poc48.bloqueadoEm, undefined);
  assert.equal(poc48.desbloqueios[0].statusAntes, 'blocked');

  const segunda = await c.rodar(['unblock-client', c.confirmar]);
  assert.match(segunda.saida, /já ativo; nada a fazer/);
  assert.equal(c.escritas().length, 1);

  assert.throws(() => verificarRequisicao('unblock-client', 'PUT', `/client/${REVENDA}/unblock`, null, CONTEXTO), /fora da lista branca/);
  assert.throws(() => verificarRequisicao('unblock-client', 'PUT', `/client/${POC}/block`, null, CONTEXTO), /fora da lista branca/);
});

test('retomada: recompra só com recompraLiberadaPeloResponsavel e o contrato ausente; registro anterior em anteriores; marca consumida', async (t) => {
  const feitas = { '5gb': { estado: 'done', productId: 55 }, '25gb': { estado: 'done', productId: 66 } };
  const manifesto = manifestoPronto({ compras: feitas, produtosDoDominio: PRODUTOS_DOMINIO });
  // Sem a marca: recusa, mesmo com o contrato ausente.
  const semMarca = cenario(t, { manifesto, servidor: comContratosDoDominio(skymailFalsa()) });
  assert.match((await semMarca.rodar(['purchase-license', '5gb', semMarca.confirmar])).erro.message, /nunca compra duas vezes sem recompraLiberadaPeloResponsavel/);
  assert.equal(semMarca.escritas().length, 0);

  // Com a marca e o contrato presente: recusa sempre, sem POST.
  const presente = comContratosDoDominio(skymailFalsa());
  presente.estado.contratos.get(POC).set(P5, { amount: 1 });
  const comContrato = cenario(t, { manifesto: { ...manifesto, recompraLiberadaPeloResponsavel: '5gb' }, servidor: presente });
  assert.match((await comContrato.rodar(['purchase-license', '5gb', comContrato.confirmar])).erro.message, /já tem contrato/);
  assert.equal(comContrato.escritas().length, 0);

  // Com a marca (lista) e o contrato ausente: recompra 5gb e depois 25gb; período 8 + 3 + 5 = 16 (teto).
  const servidor = comContratosDoDominio(skymailFalsa());
  servidor.estado.periodo.total = 8;
  const c = cenario(t, { manifesto: { ...manifesto, recompraLiberadaPeloResponsavel: ['5gb', '25gb'] }, servidor });
  const cinco = await c.rodar(['purchase-license', '5gb', c.confirmar]);
  assert.equal(cinco.codigo, 0, cinco.saida);
  let atual = c.lerManifestoAtual();
  assert.deepEqual(atual.recompraLiberadaPeloResponsavel, ['25gb']);
  assert.deepEqual([atual.compras['5gb'].estado, atual.compras['5gb'].anteriores.map((item) => item.estado)], ['done', ['done']]);
  const vinteECinco = await c.rodar(['purchase-license', '25gb', c.confirmar]);
  assert.equal(vinteECinco.codigo, 0, vinteECinco.saida);
  atual = c.lerManifestoAtual();
  assert.equal(atual.recompraLiberadaPeloResponsavel, undefined);
  assert.deepEqual(atual.compras['25gb'].anteriores.map((item) => item.estado), ['done']);
  assert.deepEqual(c.escritas().map((chamada) => new URLSearchParams(chamada.corpo).get('product')), [P5, P25]);
  assert.match((await c.rodar(['purchase-license', '5gb', c.confirmar])).erro.message, /nunca compra duas vezes/);
  assert.equal(c.escritas().length, 2);
});

test('retomada: status só lê (sem --confirm), imprime cliente, contratos, domínio, caixas e período e não grava o manifesto', async (t) => {
  const servidor = comContratosDoDominio(servidorComDominio());
  servidor.estado.contratos.get(POC).set(P5, { amount: 1, name: 'Mail 5GB' });
  servidor.estado.periodo.total = 8;
  const caixas = [{ endereco: CAIXA_5, produto: '5gb', estado: 'active' }];
  const c = cenario(t, { manifesto: manifestoPronto({ caixas, produtosDoDominio: PRODUTOS_DOMINIO }), servidor });
  const antes = readFileSync(join(c.pasta, 'manifesto.json'), 'utf8');
  const { codigo, saida } = await c.rodar(['status']);
  assert.equal(codigo, 0, saida);
  assert.match(saida, /poc48: HTTP 200, name poc48, status ACTIVE/);
  assert.match(saida, /<productId-5gb> \| Mail 5GB \| 1 \(allowlist 5gb\)/);
  assert.match(saida, /1 \| Domínio \| 1 \(acompanha o domínio\)/);
  assert.match(saida, /domínio poc48\.citmail\.com\.br: existe \(dono poc48/);
  assert.match(saida, new RegExp(`${CAIXA_5} \\| 5gb \\| active`));
  assert.match(saida, /período aberto: HTTP 200, total R\$ 8/);
  assert.ok(!saida.includes(POC));
  assert.equal(readFileSync(join(c.pasta, 'manifesto.json'), 'utf8'), antes);
  assert.ok(!readdirSync(c.pasta).includes('manifesto.json.bak'));
  assert.ok(c.servidor.fetch.chamadas.every((chamada) => chamada.metodo === 'GET' || chamada.url.endsWith('/auth/login')));
  assert.ok(c.logs().length > 0);
});

test('retomada: a checagem da pasta de estado fora de repositório não deixa "fatal: not a git repository" no stderr', (t) => {
  const fora = pastaTemporaria(t);
  const resultado = rodarFilho(
    `const { executarGitReal, exigirPastaForaDoRepositorio } = await import(${JSON.stringify(COMANDOS)});
     exigirPastaForaDoRepositorio(${JSON.stringify(join(fora, 'estado'))}, executarGitReal);
     process.stdout.write('ok');`,
    { GIT_CEILING_DIRECTORIES: dirname(fora) },
  );
  assert.equal(resultado.status, 0, resultado.stderr);
  assert.equal(resultado.stdout, 'ok');
  assert.equal(resultado.stderr, '');
});

const ALHEIO = 'cliente-x.com.br';
const DONO_ALHEIO = '70707';
const ErroDeTravaRegex = /ErroDeTrava: trava: /;

test('inspect-domain: lista branca só com login, o domínio do argumento, mail-products e o dono conferido', () => {
  const contexto = { ...CONTEXTO, dominioAlvo: ALHEIO, idDono: DONO_ALHEIO };
  for (const [metodo, caminho] of [
    ['POST', '/auth/login'],
    ['GET', `/domain/${ALHEIO}`],
    ['GET', `/domain/${ALHEIO}/mail-products`],
    ['GET', `/client/${DONO_ALHEIO}`],
    ['GET', `/client/${DONO_ALHEIO}/product`],
    ['GET', `/client/${DONO_ALHEIO}/product/${P5}`],
  ]) assert.doesNotThrow(() => verificarRequisicao('inspect-domain', metodo, caminho, null, contexto), caminho);
  for (const [metodo, caminho] of [
    ['GET', '/client'],
    ['GET', `/domain/outro.com.br`],
    ['GET', `/domain/${ALHEIO}/app-feature`],
    ['GET', `/domain/${ALHEIO}/property`],
    ['GET', `/mailbox/joao@${ALHEIO}`],
    ['GET', `/client/${POC}/product`],
    ['GET', `/client/${DONO_ALHEIO}/app-feature`],
    ['GET', `/cloud/usage/client/${DONO_ALHEIO}/open-period-statement`],
    ['PUT', `/client/${DONO_ALHEIO}/block`],
    ['DELETE', `/domain/${ALHEIO}`],
    ['POST', `/client/${DONO_ALHEIO}/product`],
  ]) assert.throws(() => verificarRequisicao('inspect-domain', metodo, caminho, null, contexto), /fora da lista branca/, caminho);
  // Sem o dono conferido (antes de GET /domain/{d}), nenhuma rota de cliente casa.
  assert.throws(() => verificarRequisicao('inspect-domain', 'GET', `/client/${DONO_ALHEIO}`, null, { dominioAlvo: ALHEIO }), /fora da lista branca/);
  assert.throws(() => verificarRequisicao('inspect-domain', 'GET', `/domain/${ALHEIO}`, null, {}), /fora da lista branca/);
});

test('inspect-domain: domínio por hostname estrito e dono só [A-Za-z0-9-]+', () => {
  for (const valido of [ALHEIO, 'poc48.citmail.com.br', 'a1.io', 'x-y.z9.com']) assert.equal(exigirDominioValido(valido), valido);
  for (const invalido of ['Cliente.com.br', 'localhost', 'a/b.com', 'x.com?y=1', 'x.com#a', 'x%2ecom.br', '-a.com', 'a-.com', 'a..com', '.a.com', 'a.com.', 'a b.com', 'a_b.com', '', undefined]) {
    assert.throws(() => exigirDominioValido(invalido), ErroDeTravaRegex, String(invalido));
  }
  assert.equal(exigirIdCliente(707), '707');
  for (const invalido of ['7/../8', '7?x', '7%2f8', '', null, undefined, 'a b']) assert.throws(() => exigirIdCliente(invalido), ErroDeTravaRegex, String(invalido));
});


// Skymail falsa com o domínio de outro cliente (nome e CNPJ fictícios), uma caixa
// dele e contratos SkyMail e Domínio; mail-products por desvio.
function servidorComDominioAlheio({ dono = DONO_ALHEIO } = {}) {
  const servidor = skymailFalsa({
    sobrescrever: ({ caminho }) =>
      caminho === `/domain/${ALHEIO}/mail-products`
        ? respostaJson(200, { success: true, data: [{ name: 'SkyMail 5GB', mail: `joao@${ALHEIO}` }, { name: 'SkyMail 25GB' }] })
        : null,
  });
  servidor.estado.dominios.set(ALHEIO, { clientId: dono, status: 'active' });
  servidor.estado.clientes.set(DONO_ALHEIO, { name: 'Fulano Ltda', taxNumber: CNPJ_FICTICIO, client_status: 'ACTIVE' });
  servidor.estado.contratos.set(DONO_ALHEIO, new Map([[P5, { amount: 5, name: 'SkyMail 5GB' }], ['1', { amount: 1, name: 'Domínio' }]]));
  servidor.estado.caixas.set(`joao@${ALHEIO}`, { accounttype: P5 });
  return servidor;
}

test('inspect-domain: só leituras; dono como <outro cliente>, sem id, nome, CNPJ nem endereço de caixa; manifesto intocado', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorComDominioAlheio() });
  const antes = readFileSync(join(c.pasta, 'manifesto.json'), 'utf8');
  const { codigo, saida } = await c.rodar(['inspect-domain', ALHEIO]);
  assert.equal(codigo, 0, saida);
  assert.match(saida, new RegExp(`domínio ${ALHEIO.replaceAll('.', '\\.')}: existe, status active, dono <outro cliente>`));
  assert.match(saida, /produtos de caixa do domínio: SkyMail 5GB, SkyMail 25GB/);
  assert.match(saida, /dono: HTTP 200, status ACTIVE/);
  assert.match(saida, /<productId-5gb> \| SkyMail 5GB \| 5 \| 1/);
  assert.match(saida, /1 \| Domínio \| 1 \| -/);
  for (const proibido of [DONO_ALHEIO, 'Fulano', CNPJ_FICTICIO, 'joao@']) {
    assert.ok(!saida.includes(proibido), proibido);
    assert.ok(!c.logs().includes(proibido), proibido);
  }
  assert.match(c.logs(), /GET \/client\/<clientId-dono>\/product 200/);
  assert.deepEqual(
    c.servidor.fetch.chamadas.map(rota),
    [
      'POST /auth/login',
      `GET /domain/${ALHEIO}`,
      `GET /domain/${ALHEIO}/mail-products`,
      `GET /client/${DONO_ALHEIO}`,
      `GET /client/${DONO_ALHEIO}/product`,
      `GET /client/${DONO_ALHEIO}/product/${P5}`,
    ],
  );
  assert.equal(readFileSync(join(c.pasta, 'manifesto.json'), 'utf8'), antes);
  assert.ok(!readdirSync(c.pasta).includes('manifesto.json.bak'));
});

test('inspect-domain: dono igual à revenda ou ao poc48 sai pelo papel; domínio inexistente; sem --confirm', async (t) => {
  for (const [dono, papel] of [[REVENDA, 'revenda'], [POC, 'poc48']]) {
    const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorComDominioAlheio({ dono }) });
    const { codigo, saida } = await c.rodar(['inspect-domain', ALHEIO]);
    assert.equal(codigo, 0, saida);
    assert.match(saida, new RegExp(`dono ${papel}\n`));
    assert.ok(!saida.includes(dono));
  }
  const c = cenario(t, { manifesto: manifestoPronto() });
  const { codigo, saida } = await c.rodar(['inspect-domain', ALHEIO]);
  assert.equal(codigo, 0);
  assert.match(saida, /não existe/);
  assert.deepEqual(c.servidor.fetch.chamadas.map(rota), ['POST /auth/login', `GET /domain/${ALHEIO}`]);
});

test('inspect-domain: domínio inválido recusa sem chamar a API; dono fora do padrão recusa antes de GET /client', async (t) => {
  for (const invalido of ['Cliente-X.com.br', 'x.com.br/../client', 'x.com.br?a=1', undefined]) {
    const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorComDominioAlheio() });
    const { erro } = await c.rodar(['inspect-domain', ...(invalido === undefined ? [] : [invalido])]);
    assert.match(erro.message, /domínio inválido/);
    assert.equal(c.servidor.fetch.chamadas.length, 0);
  }
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorComDominioAlheio({ dono: `${REVENDA}/../${POC}` }) });
  const { erro } = await c.rodar(['inspect-domain', ALHEIO]);
  assert.match(erro.message, /clientId do dono fora do padrão/);
  assert.ok(c.servidor.fetch.chamadas.every((chamada) => !rota(chamada).includes('/client/')));
});

test('inspect-domain: marcador de productId só no caminho e na coluna productId, não num amount de mesmo valor', async (t) => {
  const servidor = servidorComDominioAlheio();
  // amount 66 = productId do 25gb: antes da correção virava <productId-25gb>.
  servidor.estado.contratos.get(DONO_ALHEIO).set(P5, { amount: Number(P25), name: 'SkyMail 5GB' });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  const { codigo, saida } = await c.rodar(['inspect-domain', ALHEIO]);
  assert.equal(codigo, 0, saida);
  assert.match(saida, new RegExp(`<productId-5gb> \\| SkyMail 5GB \\| ${P25} \\| 1`));
  assert.doesNotMatch(saida, /\| <productId-25gb>/);
  assert.match(c.logs(), /GET \/client\/<clientId-dono>\/product\/<productId-5gb> 200/);
});

// --- Modo domínio existente (citflow.com.br desde 2026-12-09; antes citmail.com.br) ---

const DOMINIO_EX = 'citflow.com.br';
const CAIXA_EX = `poc48-1@${DOMINIO_EX}`;
const CAIXA_REAL = `joao@${DOMINIO_EX}`;
const P_PREMIUM = '77';
const CONTEXTO_EX = { ...CONTEXTO, idPremium: P_PREMIUM, accounttypePremium: P_PREMIUM };

// Skymail falsa com citflow.com.br da revenda e o Premium 50GB livre (amount 1, count 0);
// mail-products do domínio com o Premium (nome com espaço, como na spec).
function servidorExistente(opcoes = {}, { amount = 1, dono = REVENDA, mailProducts = [{ productId: 77, name: 'SkyMail Premium 50 GB', type: 'email' }] } = {}) {
  const sobrescrever = opcoes.sobrescrever ?? (() => null);
  const servidor = skymailFalsa({
    ...opcoes,
    sobrescrever: (pedido) =>
      sobrescrever(pedido) ?? (pedido.caminho === `/domain/${DOMINIO_EX}/mail-products` ? respostaJson(200, { success: true, data: mailProducts }) : null),
  });
  servidor.estado.contratos.get(REVENDA).set(P_PREMIUM, { amount, total: 9 * amount, name: 'SkyMail Premium 50GB' });
  servidor.estado.dominios.set(DOMINIO_EX, { clientId: Number(dono), status: 'active' });
  return servidor;
}

const comCaixaExistente = (estado = 'active') =>
  manifestoPronto({
    produtoDominioExistente: { productId: 77, nome: 'SkyMail Premium 50GB' },
    dominioExistente: {
      nome: DOMINIO_EX,
      linhaDeBase: { amount: 1, count: 0 },
      caixas: [{ endereco: CAIXA_EX, productId: 77, nomeExibicao: 'poc48 premium50', senha: ['Ex', '1#', 'q'].join(''), estado, livreConferido: true, criacao: { status: 201 }, licencaAntes: { amount: 1, count: 0 } }],
    },
  });

test('domínio existente: alvo fixo citflow.com.br, caixa só poc48-<n>@citflow.com.br e dono = revenda a cada execução', async () => {
  assert.equal(exigirCaixaExistente(CAIXA_EX), CAIXA_EX);
  for (const caixa of ['poc48-a@citflow.com.br', CAIXA_REAL, 'poc48-1@poc48.citmail.com.br', 'poc48-1@citmail.com.br', 'poc48-1@x.citflow.com.br', 'POC48-1@citflow.com.br', 'poc48-1@citflow.com.br.exemplo.com', 'poc48-@citflow.com.br', 'poc48-5gb-1@citflow.com.br']) {
    assert.throws(() => exigirCaixaExistente(caixa), { name: 'ErroDeTrava' }, caixa);
  }
  const pedidos = [];
  const clienteFalso = (status, clientId) => ({
    requisitar: async (metodo, caminho) => {
      pedidos.push(`${metodo} ${caminho}`);
      return { status, corpo: { success: status === 200, data: { clientId } } };
    },
  });
  const manifesto = manifestoPronto();
  assert.equal(await confirmarDonoExistente(clienteFalso(200, Number(REVENDA)), manifesto), REVENDA);
  assert.deepEqual(pedidos, [`GET /domain/${DOMINIO_EX}`]);
  await assert.rejects(confirmarDonoExistente(clienteFalso(200, Number(POC)), manifesto), /diferente da revenda/);
  await assert.rejects(confirmarDonoExistente(clienteFalso(404), manifesto), /não foi possível ler o dono/);
  await assert.rejects(confirmarDonoExistente(clienteFalso(200, Number(REVENDA)), manifestoPronto({ revenda: undefined })), /revenda ausente/);
  assert.equal(pedidos.length, 3);
});

test('domínio existente: Premium 50GB pelo nome exato e único; count obrigatório e max(count, caixas do modo) < amount', () => {
  const premium = { productId: 77, name: 'SkyMail Premium 50GB' };
  assert.deepEqual(produtoPremiumDoEstoque([premium, { productId: 78, name: 'SkyMail Premium 50GB Plus' }, { productId: 55, name: 'SkyMail 5GB' }]), { productId: 77, nome: 'SkyMail Premium 50GB' });
  assert.equal(produtoPremiumDoEstoque([premium, { productId: 79, name: 'SkyMail Premium 50GB' }]), null);
  assert.equal(produtoPremiumDoEstoque([{ productId: 78, name: 'skymail premium 50gb' }]), null);
  exigirLicencaPremium({ amount: 1, count: 0 }, 0);
  assert.throws(() => exigirLicencaPremium({ amount: 1, count: 1 }, 0), /sem licença livre/);
  assert.throws(() => exigirLicencaPremium({ amount: 1, count: 0 }, 1), /caixas poc48 1\) = 1 >= amount 1/);
  for (const count of [undefined, null, 'x']) assert.throws(() => exigirLicencaPremium({ amount: 1, count }, 0), /sem count/);
});

test('existing-domain addons (CIT-60): Talk só GET, Deck GET/POST/DELETE na caixa do modo, leituras de cobrança da revenda e nada de compra', () => {
  const addons = (metodo, caminho, corpo = null) => verificarRequisicao('existing-domain addons', metodo, caminho, corpo, CONTEXTO_EX);
  const feature = (chave, caixa = CAIXA_EX) => `/mailbox/${caixa}/app-feature/skybox.${chave}`;
  addons('GET', feature('enabletalk'));
  addons('GET', feature('enabledeck'));
  addons('POST', feature('enabledeck'));
  addons('DELETE', feature('enabledeck'));
  addons('GET', `/client/${REVENDA}/product`);
  addons('GET', `/cloud/usage/client/${REVENDA}/open-period-statement`);
  const recusadas = [
    ['POST', feature('enabletalk')],
    ['DELETE', feature('enabletalk')],
    ['PUT', feature('enabledeck')],
    ['GET', `/mailbox/${CAIXA_EX}/app-feature`],
    ['POST', feature('enabledeck', CAIXA_REAL)],
    ['POST', feature('enabledeck', CAIXA_5)],
    ['POST', `/mailbox/${CAIXA_EX}/app-feature/skybox.enabledeckX`],
    ['POST', `/domain/${DOMINIO_EX}/app-feature/skybox.enabledeck`],
    ['POST', `/client/${REVENDA}/app-feature/skybox.enabledeck`],
    ['POST', `/client/${REVENDA}/product`],
    ['PUT', `/client/${REVENDA}/product/${P_PREMIUM}`],
    ['GET', `/cloud/usage/client/${POC}/open-period-statement`],
    ['POST', '/backup/client'],
    ['POST', '/group'],
    ['POST', '/domain'],
    ['POST', '/mailbox'],
    ['PUT', `/mailbox/${CAIXA_EX}`],
    ['DELETE', `/mailbox/${CAIXA_EX}`],
  ];
  for (const [metodo, caminho] of recusadas) assert.throws(() => addons(metodo, caminho), /fora da lista branca/, `${metodo} ${caminho}`);
  assert.throws(() => addons('POST', feature('enabledeck'), { confirm_purchase: 'true' }), /confirm_purchase/);
  assert.throws(() => addons('POST', feature('enabledeck'), { value: 'true' }), /campo\(s\) value recusado/);
  assert.throws(() => addons('POST', `${feature('enabledeck')}?clientId=${REVENDA}`), /query string recusada/);
  assert.ok(ESCRITAS.includes('existing-domain addons'));
});

test('domínio existente: lista branca só com as rotas do modo; nenhuma escrita em domínio, cliente, produto, DNS, SMTP, grupo ou feature', () => {
  const escritasPorSubcomando = {
    'existing-domain create-mailbox': ['POST /mailbox'],
    'existing-domain change-password': [`PUT /mailbox/${CAIXA_EX}`],
    'existing-domain suspend': [`PUT /mailbox/${CAIXA_EX}`],
    'existing-domain reactivate': [`PUT /mailbox/${CAIXA_EX}`],
    'existing-domain delete-mailbox': [`DELETE /mailbox/${CAIXA_EX}`, `DELETE /mailbox/deleted/${CAIXA_EX}`],
    'existing-domain status': [],
    'existing-domain cleanup': [`DELETE /mailbox/${CAIXA_EX}`, `DELETE /mailbox/deleted/${CAIXA_EX}`, `DELETE /smtp-out/dkim/${DOMINIO_EX}/skymail`, `DELETE /dns/${DOMINIO_EX}/entry/{id}`],
    'existing-domain dns-baseline': [],
    'existing-domain dns-setup': [`POST /dns/${DOMINIO_EX}/entry/default-entries`, `POST /smtp-out/spf/${DOMINIO_EX}`, `POST /smtp-out/dkim/${DOMINIO_EX}/skymail/configuration`],
    'existing-domain dns-check': [],
    'existing-domain addons': [`POST /mailbox/${CAIXA_EX}/app-feature/skybox.enabledeck`, `DELETE /mailbox/${CAIXA_EX}/app-feature/skybox.enabledeck`],
  };
  assert.deepEqual(Object.keys(escritasPorSubcomando).sort(), [...SUBCOMANDOS_DOMINIO_EXISTENTE].sort());
  const soDns = (subcomando) => / dns-/.test(subcomando);
  const proibidas = [
    ['PUT', `/domain/${DOMINIO_EX}`],
    ['DELETE', `/domain/${DOMINIO_EX}`],
    ['POST', `/domain/${DOMINIO_EX}/property`],
    ['POST', `/domain/${DOMINIO_EX}/app-feature/skybox.enabletalk`],
    ['DELETE', `/domain/${DOMINIO_EX}/app-feature/skybox.enabletalk`],
    ['POST', '/domain'],
    ['POST', `/client/${REVENDA}/product`],
    ['PUT', `/client/${REVENDA}/product/${P_PREMIUM}`],
    ['DELETE', `/client/${REVENDA}/product/${P_PREMIUM}`],
    ['PUT', `/client/${REVENDA}/block`],
    ['PUT', `/client/${REVENDA}`],
    ['POST', `/client/${REVENDA}/app-feature/skybox.enabletalk`],
    ['POST', '/client'],
    ['GET', '/client'],
    ['POST', '/dns'],
    ['POST', `/domain/${DOMINIO_EX}/dns`],
    ['POST', '/smtp-out'],
    ['POST', '/group'],
    ['GET', `/client/${REVENDA}/product/${P5}`],
    ['GET', `/client/${POC}/product`],
    ['GET', `/domain/${DOMINIO}`],
    ['POST', `/mailbox/${CAIXA_EX}/app-feature/skybox.enabletalk`],
    ['DELETE', `/mailbox/${CAIXA_5}`],
    ['DELETE', `/mailbox/${CAIXA_REAL}`],
    ['PUT', `/mailbox/${CAIXA_REAL}`],
    ['PUT', `/mailbox/${CAIXA_EX}/rename`],
  ];
  for (const [subcomando, escritas] of Object.entries(escritasPorSubcomando)) {
    const leituras = soDns(subcomando)
      ? [['POST', '/auth/login']]
      : [['POST', '/auth/login'], ['GET', `/domain/${DOMINIO_EX}`], ['GET', `/domain/${DOMINIO_EX}/mail-products`], ['GET', `/client/${REVENDA}/product`], ['GET', `/client/${REVENDA}/product/${P_PREMIUM}`]];
    for (const [metodo, caminho] of leituras) verificarRequisicao(subcomando, metodo, caminho, null, CONTEXTO_EX);
    // Os subcomandos de DNS não leem produto nem estoque.
    if (soDns(subcomando)) assert.throws(() => verificarRequisicao(subcomando, 'GET', `/client/${REVENDA}/product`, null, CONTEXTO_EX), /fora da lista branca/, subcomando);
    for (const [metodo, caminho] of proibidas) {
      assert.throws(() => verificarRequisicao(subcomando, metodo, caminho, null, CONTEXTO_EX), /fora da lista branca/, `${subcomando}: ${metodo} ${caminho}`);
    }
    // Toda rota que não é GET (salvo o login) está na lista esperada de escritas do subcomando.
    const naoLeitura = CAMINHOS_PERMITIDOS[subcomando].filter((item) => item.metodo !== 'GET' && item.caminho !== '/auth/login');
    assert.equal(naoLeitura.length, new Set(escritas.map((rotaEscrita) => rotaEscrita.replace(CAIXA_EX, '{caixa}'))).size, subcomando);
    for (const rotaEscrita of escritas) {
      const [metodo, modelo] = rotaEscrita.split(' ');
      const caminho = modelo.replace('{id}', '502');
      let corpo = null;
      if (caminho === '/mailbox') corpo = { mail: CAIXA_EX, displayname: 'x', password: 'y', accounttype: P_PREMIUM, accountstatus: 'active' };
      if (caminho.endsWith('/default-entries')) corpo = { force: 'false' };
      verificarRequisicao(subcomando, metodo, caminho, corpo, { ...CONTEXTO_EX, dnsCriadas: ['502'], dnsLinhaDeBase: ['101'] });
    }
    assert.throws(() => verificarRequisicao(subcomando, 'POST', '/auth/login', { confirm_purchase: 'true' }, CONTEXTO_EX), /confirm_purchase/);
  }
  // Sem o id do Premium no manifesto, o detalhe do produto nunca casa.
  assert.throws(() => verificarRequisicao('existing-domain status', 'GET', `/client/${REVENDA}/product/${P_PREMIUM}`, null, CONTEXTO), /fora da lista branca/);
  // Corpo: accounttype só o Premium, nenhum campo fora da rota, caixa no padrão, sem query string.
  const criar = (corpo) => verificarRequisicao('existing-domain create-mailbox', 'POST', '/mailbox', corpo, CONTEXTO_EX);
  assert.throws(() => criar({ mail: CAIXA_EX, accounttype: P5 }), /accounttype 55 diferente/);
  assert.throws(() => criar({ mail: CAIXA_REAL, accounttype: P_PREMIUM }), /fora do padrão/);
  assert.throws(() => criar({ mail: CAIXA_EX, accounttype: P_PREMIUM, clientId: REVENDA }), /campo\(s\) clientId recusado/);
  assert.throws(() => criar({ mail: CAIXA_EX, accounttype: P_PREMIUM, confirm_purchase: 'true' }), /confirm_purchase/);
  const alterar = (corpo, caminho = `/mailbox/${CAIXA_EX}`) => verificarRequisicao('existing-domain change-password', 'PUT', caminho, corpo, CONTEXTO_EX);
  alterar({ displayname: 'x', password: 'y', accountstatus: 'disabled' });
  assert.throws(() => alterar({ accounttype: P_PREMIUM }), /campo\(s\) accounttype recusado/);
  assert.throws(() => alterar({ accountstatus: 'deleted' }), /accountstatus deleted fora/);
  assert.throws(() => alterar({ password: 'y' }, `/mailbox/${CAIXA_EX}?clientId=${REVENDA}`), /query string/);
  assert.throws(() => verificarRequisicao('existing-domain delete-mailbox', 'DELETE', `/mailbox/${CAIXA_EX}`, { password: 'y' }, CONTEXTO_EX), /campo\(s\) password recusado/);
  // O fluxo poc48 não aceita caixa de citflow.com.br.
  assert.throws(() => verificarRequisicao('create-mailbox', 'POST', '/mailbox', { mail: CAIXA_EX }, CONTEXTO), /fora do padrão/);
  assert.throws(() => verificarRequisicao('cleanup', 'DELETE', `/mailbox/${CAIXA_EX}`, null, CONTEXTO), /fora da lista branca/);
});

test('domínio existente: create-mailbox exige --confirm, lê count < amount logo antes do POST, cria poc48-1 com o Premium e confere count + 1', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorExistente() });
  assert.match((await c.rodar(['existing-domain', 'create-mailbox'])).erro.message, /existing-domain create-mailbox escreve na conta real: exige --confirm=/);
  assert.match((await c.rodar(['existing-domain', 'create-group', c.confirmar])).erro.message, /ação desconhecida/);
  assert.equal(c.servidor.fetch.chamadas.length, 0);

  const { codigo, saida } = await c.rodar(['existing-domain', 'create-mailbox', c.confirmar]);
  assert.equal(codigo, 0, saida);
  assert.deepEqual(c.escritas().map(rota), ['POST /mailbox']);
  const chamadas = c.servidor.fetch.chamadas.map(rota);
  const indicePost = chamadas.indexOf('POST /mailbox');
  assert.equal(chamadas[indicePost - 1], `GET /client/${REVENDA}/product/${P_PREMIUM}`);
  assert.ok(chamadas.slice(0, indicePost).includes(`GET /domain/${DOMINIO_EX}`));
  assert.equal(chamadas[indicePost + 2], `GET /client/${REVENDA}/product/${P_PREMIUM}`);
  const corpo = new URLSearchParams(c.escritas()[0].corpo);
  assert.deepEqual([corpo.get('mail'), corpo.get('accounttype'), corpo.get('accountstatus'), corpo.has('confirm_purchase')], [CAIXA_EX, P_PREMIUM, 'active', false]);
  const manifesto = c.lerManifestoAtual();
  assert.deepEqual(manifesto.produtoDominioExistente, { productId: 77, nome: 'SkyMail Premium 50GB', accounttype: P_PREMIUM });
  const [caixa] = manifesto.dominioExistente.caixas;
  assert.deepEqual([caixa.estado, caixa.licencaAntes, caixa.licencaDepois], ['active', { amount: 1, count: 0 }, { amount: 1, count: 1 }]);
  assert.deepEqual(manifesto.dominioExistente.linhaDeBase.count, 0);
  assert.equal(caixa.senha, corpo.get('password'));
  assert.ok(!saida.includes(caixa.senha) && !c.logs().includes(caixa.senha));
  assert.match(manifesto.latencias.at(-1).acao, /POST \/mailbox premium50 citflow\.com\.br/);
  assert.match(saida, /count 0 → 1/);
  assert.match(c.logs(), /GET \/client\/<clientId-revenda>\/product\/<productId-premium50> 200/);
  assert.deepEqual(manifesto.caixas, undefined);

  // No máximo 1 caixa viva do modo no manifesto: recusa antes de qualquer chamada.
  const antes = c.servidor.fetch.chamadas.length;
  assert.match((await c.rodar(['existing-domain', 'create-mailbox', c.confirmar])).erro.message, /limite de 1 caixa viva/);
  assert.equal(c.servidor.fetch.chamadas.length, antes);
});

test('domínio existente: dono diferente da revenda, sem licença livre, sem count ou Premium ausente → recusa sem escrever', async (t) => {
  const casos = [
    ['dono poc48', servidorExistente(undefined, { dono: POC }), /diferente da revenda/],
    ['licença ocupada', (() => { const s = servidorExistente(); s.estado.caixas.set(CAIXA_REAL, { accounttype: P_PREMIUM }); return s; })(), /sem licença livre .*= 1 >= amount 1/],
    ['sem count', servidorExistente({ semCount: true }), /sem count/],
    ['Premium ausente', (() => { const s = servidorExistente(); s.estado.contratos.get(REVENDA).delete(P_PREMIUM); return s; })(), /não achado \(ou repetido\)/],
  ];
  for (const [descricao, servidor, mensagem] of casos) {
    const c = cenario(t, { manifesto: manifestoPronto(), servidor });
    assert.match((await c.rodar(['existing-domain', 'create-mailbox', c.confirmar])).erro.message, mensagem, descricao);
    assert.equal(c.escritas().length, 0, descricao);
  }
  // id gravado no manifesto diferente do estoque atual: para.
  const d = cenario(t, { manifesto: manifestoPronto({ produtoDominioExistente: { productId: 78, nome: 'SkyMail Premium 50GB' } }), servidor: servidorExistente() });
  assert.match((await d.rodar(['existing-domain', 'create-mailbox', d.confirmar])).erro.message, /difere do gravado/);
  assert.equal(d.escritas().length, 0);
  // Escritas na caixa existente também conferem o dono antes.
  for (const acao of ['change-password', 'suspend', 'reactivate', 'delete-mailbox']) {
    const e = cenario(t, { manifesto: comCaixaExistente(), servidor: servidorExistente(undefined, { dono: POC }) });
    assert.match((await e.rodar(['existing-domain', acao, CAIXA_EX, e.confirmar])).erro.message, /diferente da revenda/, acao);
    assert.equal(e.escritas().length, 0, acao);
  }
});

test('domínio existente: count que não sobe exatamente 1 (ou amount que muda) depois do POST → PARE, saída 3', async (t) => {
  for (const desvio of ['count + 2', 'amount']) {
    const servidor = servidorExistente({
      sobrescrever: ({ metodo, caminho, estado }) => {
        if (metodo !== 'POST' || caminho !== '/mailbox') return null;
        if (desvio === 'count + 2') estado.caixas.set(CAIXA_REAL, { accounttype: P_PREMIUM });
        else estado.contratos.get(REVENDA).get(P_PREMIUM).amount = 2;
        return null;
      },
    }, { amount: 1 });
    const c = cenario(t, { manifesto: manifestoPronto(), servidor });
    const { codigo, saida } = await c.rodar(['existing-domain', 'create-mailbox', c.confirmar]);
    assert.equal(codigo, 3, desvio);
    assert.match(saida, /PARE: .*esperado count \+ 1 e amount igual/, desvio);
    assert.ok(c.lerManifestoAtual().dominioExistente.caixas[0].anomalia, desvio);
  }
});

test('domínio existente: change-password, suspend, reactivate (só accountstatus), status só leitura, password com TTY e delete-mailbox com count de volta', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorExistente() });
  assert.equal((await c.rodar(['existing-domain', 'create-mailbox', c.confirmar])).codigo, 0);
  const senhaInicial = c.lerManifestoAtual().dominioExistente.caixas[0].senha;

  const troca = await c.rodar(['existing-domain', 'change-password', CAIXA_EX, c.confirmar]);
  assert.equal(troca.codigo, 0, troca.saida);
  assert.equal((await c.rodar(['existing-domain', 'suspend', CAIXA_EX, c.confirmar])).codigo, 0);
  assert.equal((await c.rodar(['existing-domain', 'reactivate', CAIXA_EX, c.confirmar])).codigo, 0);
  const puts = c.escritas().slice(1).map((chamada) => [rota(chamada), Object.keys(Object.fromEntries(new URLSearchParams(chamada.corpo))).sort().join(',')]);
  assert.deepEqual(puts, [
    [`PUT /mailbox/${CAIXA_EX}`, 'displayname,password'],
    [`PUT /mailbox/${CAIXA_EX}`, 'accountstatus,displayname'],
    [`PUT /mailbox/${CAIXA_EX}`, 'accountstatus,displayname'],
  ]);
  let caixa = c.lerManifestoAtual().dominioExistente.caixas[0];
  assert.deepEqual(caixa.senhasAnteriores, [senhaInicial]);
  assert.equal(caixa.estado, 'active');
  assert.ok(!troca.saida.includes(caixa.senha));

  const antesDoStatus = readFileSync(join(c.pasta, 'manifesto.json'), 'utf8');
  const escritasAntes = c.escritas().length;
  const status = await c.rodar(['existing-domain', 'status']);
  assert.equal(status.codigo, 0, status.saida);
  assert.match(status.saida, /domínio citflow\.com\.br: existe, status active, dono revenda/);
  assert.match(status.saida, /SkyMail Premium 50GB na revenda: amount 1, count 1/);
  assert.match(status.saida, new RegExp(`${CAIXA_EX}: manifesto active; Skymail ativa`));
  assert.ok(!status.saida.includes(REVENDA));
  assert.equal(readFileSync(join(c.pasta, 'manifesto.json'), 'utf8'), antesDoStatus);
  assert.equal(c.escritas().length, escritasAntes);

  assert.match((await c.rodar(['password', CAIXA_EX], { tty: false })).erro.message, /TTY/);
  const senha = await c.rodar(['password', CAIXA_EX], { tty: true });
  assert.equal(senha.codigo, 0);
  assert.equal(statSync(senha.saida.trim()).mode & 0o777, 0o600);
  assert.equal(readFileSync(senha.saida.trim(), 'utf8').trim(), caixa.senha);

  const exclusao = await c.rodar(['existing-domain', 'delete-mailbox', CAIXA_EX, c.confirmar]);
  assert.equal(exclusao.codigo, 0, exclusao.saida);
  assert.deepEqual(c.escritas().slice(-2).map(rota), [`DELETE /mailbox/${CAIXA_EX}`, `DELETE /mailbox/deleted/${CAIXA_EX}`]);
  assert.match(exclusao.saida, /count 0 \(antes da criação 0\): voltou/);
  caixa = c.lerManifestoAtual().dominioExistente.caixas[0];
  assert.deepEqual([caixa.estado, caixa.licencaDepoisDaExclusao.count], ['purged', 0]);
  // Toda escrita foi em /mailbox de poc48-1@citflow.com.br (nunca domínio, cliente ou produto).
  assert.ok(c.escritas().every((chamada) => rota(chamada) === 'POST /mailbox' || rota(chamada).endsWith(`/mailbox/${CAIXA_EX}`) || rota(chamada).endsWith(`/mailbox/deleted/${CAIXA_EX}`)));
});

test('domínio existente: delete-mailbox com count que não volta ao de antes da criação sai 1', async (t) => {
  const servidor = servidorExistente(undefined, { amount: 2 });
  servidor.estado.caixas.set(CAIXA_EX, { accounttype: P_PREMIUM });
  servidor.estado.caixas.set(CAIXA_REAL, { accounttype: P_PREMIUM });
  const c = cenario(t, { manifesto: comCaixaExistente(), servidor });
  const { codigo, saida } = await c.rodar(['existing-domain', 'delete-mailbox', CAIXA_EX, c.confirmar]);
  assert.equal(codigo, 1);
  assert.match(saida, /count 1 \(antes da criação 0\): NÃO voltou/);
});

test('domínio existente: cleanup remove só a caixa do modo (padrão e dono conferidos), antes do poc48; checagem de zero com o count de antes', async (t) => {
  const servidor = servidorSujo({
    sobrescrever: ({ caminho }) =>
      caminho === `/domain/${DOMINIO_EX}/mail-products` ? respostaJson(200, { success: true, data: [{ productId: 77, name: 'SkyMail Premium 50GB' }] }) : null,
  });
  servidor.estado.contratos.get(REVENDA).set(P_PREMIUM, { amount: 2, total: 18, name: 'SkyMail Premium 50GB' });
  servidor.estado.dominios.set(DOMINIO_EX, { clientId: Number(REVENDA), status: 'active' });
  servidor.estado.caixas.set(CAIXA_REAL, { accounttype: P_PREMIUM });
  // O estoque de antes do create-client (checagem do cleanup do poc48) inclui o Premium.
  const sujo = MANIFESTO_SUJO();
  sujo.estoqueRevendaAntes.produtos.push({ productId: 77, amount: 2 });
  const c = cenario(t, { manifesto: sujo, servidor });
  assert.equal((await c.rodar(['existing-domain', 'create-mailbox', c.confirmar])).codigo, 0);
  // Caixa real adulterada no manifesto do modo: o padrão impede que seja tocada.
  const manifesto = c.lerManifestoAtual();
  manifesto.dominioExistente.caixas.push({ endereco: CAIXA_REAL, estado: 'active' });
  writeFileSync(join(c.pasta, 'manifesto.json'), JSON.stringify(manifesto));
  writeFileSync(join(c.pasta, `password-${CAIXA_EX}.txt`), 'x\n');
  const escritasAntes = c.escritas().length;

  const { codigo, saida } = await c.rodar(['cleanup']);
  assert.equal(codigo, 0, saida);
  const rotas = c.escritas().slice(escritasAntes).map(rota);
  assert.deepEqual(rotas.slice(0, 2), [`DELETE /mailbox/${CAIXA_EX}`, `DELETE /mailbox/deleted/${CAIXA_EX}`]);
  assert.ok(rotas.includes(`PUT /client/${POC}/block`));
  assert.ok(!rotas.some((item) => item.includes(CAIXA_REAL) || item.includes(DOMINIO_EX.replace('citflow', 'x')) || item === `DELETE /domain/${DOMINIO_EX}` || item.includes(`/client/${REVENDA}`)));
  assert.ok(c.servidor.estado.caixas.has(CAIXA_REAL));
  assert.match(saida, /0 caixas poc48-\* em citflow\.com\.br; SkyMail Premium 50GB com o count de antes/);
  assert.match(saida, /0 recursos de teste restantes/);
  assert.equal(c.lerManifestoAtual().dominioExistente.caixas[0].estado, 'purged');
  assert.ok(!readdirSync(c.pasta).some((nome) => nome.startsWith('password-')));

  // Idempotente: nada mais a remover.
  const segunda = await c.rodar(['existing-domain', 'cleanup']);
  assert.equal(segunda.codigo, 0, segunda.saida);
  assert.equal(c.escritas().length, escritasAntes + rotas.length);
});

test('domínio existente: cleanup com dono diferente não toca a caixa; count diferente do de antes fica como RESTA', async (t) => {
  const alheio = servidorExistente(undefined, { dono: POC });
  alheio.estado.caixas.set(CAIXA_EX, { accounttype: P_PREMIUM });
  const c = cenario(t, { manifesto: comCaixaExistente(), servidor: alheio });
  const { codigo, saida } = await c.rodar(['existing-domain', 'cleanup']);
  assert.equal(codigo, 1);
  assert.equal(c.escritas().length, 0);
  assert.match(saida, /FALHA: trava: dono de citflow\.com\.br diferente da revenda.*caixas e DNS não tocados/);

  const outro = servidorExistente(undefined, { amount: 2 });
  outro.estado.caixas.set(CAIXA_EX, { accounttype: P_PREMIUM });
  outro.estado.caixas.set(CAIXA_REAL, { accounttype: P_PREMIUM });
  const d = cenario(t, { manifesto: comCaixaExistente(), servidor: outro });
  const resto = await d.rodar(['existing-domain', 'cleanup']);
  assert.equal(resto.codigo, 1);
  assert.deepEqual(d.escritas().map(rota), [`DELETE /mailbox/${CAIXA_EX}`, `DELETE /mailbox/deleted/${CAIXA_EX}`]);
  assert.match(resto.saida, /RESTA: SkyMail Premium 50GB: amount 2 count 1, antes amount 1 count 0/);
});

test('domínio existente: check-secrets procura também a senha da caixa do modo', async (t) => {
  const raiz = pastaTemporaria(t);
  const senhaDaCaixa = ['Ex', '1#', 'q'].join('');
  const sujo = join(raiz, 'sujo.txt');
  writeFileSync(sujo, `caixa ${senhaDaCaixa}\n`);
  const pasta = join(pastaTemporaria(t), 'estado');
  mkdirSync(pasta);
  writeFileSync(join(pasta, 'manifesto.json'), JSON.stringify(comCaixaExistente()));
  let saida = '';
  const codigo = await executar(['check-secrets', sujo], {
    ambiente: { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: pasta },
    executarGit: (argumentos) => (argumentos[0] === 'rev-parse' ? `${raiz}\n` : ''),
    escreverSaida: (texto) => { saida += texto; },
  });
  assert.equal(codigo, 1);
  assert.match(saida, /1 ocorrência\(s\)/);
});

// --- Revisão de segurança do modo domínio existente ---

test('domínio existente: endereço ocupado (ativo ou deletado) nunca é tocado; tenta o próximo, no máximo 3; livreConferido gravado', async (t) => {
  const servidor = servidorExistente(undefined, { amount: 2 });
  servidor.estado.caixas.set(`poc48-1@${DOMINIO_EX}`, { accounttype: P5 });
  servidor.estado.deletadas.set(`poc48-2@${DOMINIO_EX}`, { clientId: REVENDA });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  const { codigo, saida } = await c.rodar(['existing-domain', 'create-mailbox', c.confirmar]);
  assert.equal(codigo, 0, saida);
  assert.equal(new URLSearchParams(c.escritas()[0].corpo).get('mail'), `poc48-3@${DOMINIO_EX}`);
  assert.deepEqual(c.escritas().map(rota), ['POST /mailbox']);
  const registro = c.lerManifestoAtual().dominioExistente;
  assert.deepEqual(registro.enderecosOcupados.map((item) => [item.endereco, item.ativa, item.deletada]), [[`poc48-1@${DOMINIO_EX}`, 200, 404], [`poc48-2@${DOMINIO_EX}`, 404, 200]]);
  assert.equal(registro.caixas[0].livreConferido, true);
  const chamadas = c.servidor.fetch.chamadas.map(rota);
  assert.ok(chamadas.indexOf(`GET /mailbox/deleted/poc48-3@${DOMINIO_EX}`) < chamadas.indexOf('POST /mailbox'));

  const cheio = servidorExistente();
  for (const n of [1, 2, 3]) cheio.estado.caixas.set(`poc48-${n}@${DOMINIO_EX}`, { accounttype: P5 });
  const d = cenario(t, { manifesto: manifestoPronto(), servidor: cheio });
  assert.match((await d.rodar(['existing-domain', 'create-mailbox', d.confirmar])).erro.message, /nenhum endereço livre em 3 tentativas/);
  assert.equal(d.escritas().length, 0);
  // Status diferente de 404 (ex.: 500) também não é "livre".
  const instavel = servidorExistente({ sobrescrever: ({ metodo, caminho }) => (metodo === 'GET' && caminho.startsWith('/mailbox/deleted/') ? respostaJson(500, { success: false }) : null) });
  const e = cenario(t, { manifesto: manifestoPronto(), servidor: instavel });
  assert.match((await e.rodar(['existing-domain', 'create-mailbox', e.confirmar])).erro.message, /nenhum endereço livre/);
  assert.equal(e.escritas().length, 0);
});

test('domínio existente: caixa sem livreConferido ou sem POST 2xx não é tocada por cleanup, delete-mailbox, troca de senha nem reconciliação', async (t) => {
  assert.equal(caixaNossa({ endereco: CAIXA_EX, livreConferido: true, criacao: { status: 201 }, estado: 'active' }), true);
  assert.equal(caixaNossa({ endereco: CAIXA_EX, livreConferido: true, estado: 'pending' }), true);
  assert.equal(caixaNossa({ endereco: CAIXA_EX, criacao: { status: 201 }, estado: 'active' }), false);
  assert.equal(caixaNossa({ endereco: CAIXA_EX, livreConferido: true, criacao: { status: 500 }, estado: 'active' }), false);
  assert.equal(caixaNossa({ endereco: CAIXA_REAL, livreConferido: true, criacao: { status: 201 }, estado: 'active' }), false);

  const semConferencia = () => {
    const manifesto = comCaixaExistente();
    delete manifesto.dominioExistente.caixas[0].livreConferido;
    return manifesto;
  };
  const servidorComCaixa = () => {
    const servidor = servidorExistente();
    servidor.estado.caixas.set(CAIXA_EX, { accounttype: P_PREMIUM });
    return servidor;
  };
  const c = cenario(t, { manifesto: semConferencia(), servidor: servidorComCaixa() });
  const limpeza = await c.rodar(['existing-domain', 'cleanup']);
  assert.equal(limpeza.codigo, 1);
  assert.match(limpeza.saida, /FALHA: caixa poc48-1@citflow\.com\.br sem a conferência de endereço livre.*não tocada/);
  for (const acao of ['delete-mailbox', 'change-password', 'suspend']) {
    assert.match((await c.rodar(['existing-domain', acao, CAIXA_EX, c.confirmar])).erro.message, /sem a conferência de endereço livre/, acao);
  }
  assert.equal(c.escritas().length, 0);
  assert.ok(c.servidor.estado.caixas.has(CAIXA_EX));

  const pendente = semConferencia();
  pendente.dominioExistente.caixas[0].estado = 'pending';
  delete pendente.dominioExistente.caixas[0].criacao;
  const d = cenario(t, { manifesto: pendente, servidor: servidorComCaixa() });
  assert.match((await d.rodar(['existing-domain', 'create-mailbox', d.confirmar])).erro.message, /pendente .* sem a conferência/);
  assert.equal(d.lerManifestoAtual().dominioExistente.caixas[0].estado, 'pending');
});

test('domínio existente: reconciliação de pending só vira absent com 404; 5xx e 403 mantêm pending e o limite de 1', async (t) => {
  const pendente = () => {
    const manifesto = comCaixaExistente('pending');
    delete manifesto.dominioExistente.caixas[0].criacao;
    return manifesto;
  };
  for (const status of [503, 403]) {
    const servidor = servidorExistente({ sobrescrever: ({ metodo, caminho }) => (metodo === 'GET' && caminho === `/mailbox/${CAIXA_EX}` ? respostaJson(status, { success: false }) : null) });
    const c = cenario(t, { manifesto: pendente(), servidor });
    const { codigo, saida } = await c.rodar(['existing-domain', 'create-mailbox', c.confirmar]);
    assert.equal(codigo, 1, saida);
    assert.match(saida, new RegExp(`HTTP ${status}\\): pending`));
    assert.equal(c.lerManifestoAtual().dominioExistente.caixas[0].estado, 'pending');
    // Segue pending: a próxima execução só reconcilia, sem POST.
    await c.rodar(['existing-domain', 'create-mailbox', c.confirmar]);
    assert.equal(c.escritas().length, 0);
  }
  const c = cenario(t, { manifesto: pendente(), servidor: servidorExistente() });
  assert.equal((await c.rodar(['existing-domain', 'create-mailbox', c.confirmar])).codigo, 1);
  assert.equal(c.lerManifestoAtual().dominioExistente.caixas[0].estado, 'absent');
});

test('domínio existente: accounttype conferido em mail-products do domínio; ausente para sem criar; id diferente usa o de mail-products', async (t) => {
  assert.equal(produtoPremiumDosMailProducts([{ productId: 77, name: 'SkyMail Premium 50GB' }]), '77');
  assert.equal(produtoPremiumDosMailProducts([{ productId: 77, name: 'SkyMail Premium 50 GB' }, { productId: 78, name: 'SkyMail Premium 50GB' }]), null);
  assert.equal(produtoPremiumDosMailProducts([{ productId: 6, name: 'SkyMail 25 GB' }]), null);

  for (const mailProducts of [[], [{ productId: 6, name: 'SkyMail 25 GB' }]]) {
    const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorExistente(undefined, { mailProducts }) });
    assert.match((await c.rodar(['existing-domain', 'create-mailbox', c.confirmar])).erro.message, /ausente \(ou repetido\) em mail-products/);
    assert.equal(c.escritas().length, 0);
  }
  // Sem a conferência de mail-products no manifesto, a lista branca recusa o accounttype.
  assert.throws(
    () => verificarRequisicao('existing-domain create-mailbox', 'POST', '/mailbox', { mail: CAIXA_EX, accounttype: P_PREMIUM }, { ...CONTEXTO, idPremium: P_PREMIUM }),
    /conferido em mail-products/,
  );

  const servidor = servidorExistente(
    {
      sobrescrever: ({ metodo, caminho, corpo, estado }) => {
        if (metodo !== 'POST' || caminho !== '/mailbox') return null;
        // A licença contada continua sendo a do productId do estoque.
        estado.caixas.set(corpo.mail, { accounttype: P_PREMIUM });
        return respostaJson(201, { success: true, data: { mail: corpo.mail } });
      },
    },
    { mailProducts: [{ productId: 7, name: 'SkyMail Premium 50GB' }] },
  );
  const d = cenario(t, { manifesto: manifestoPronto(), servidor });
  const { codigo, saida } = await d.rodar(['existing-domain', 'create-mailbox', d.confirmar]);
  assert.equal(codigo, 0, saida);
  assert.equal(new URLSearchParams(d.escritas()[0].corpo).get('accounttype'), '7');
  assert.match(saida, /accounttype de mail-products \(7\) difere/);
  const [caixa] = d.lerManifestoAtual().dominioExistente.caixas;
  assert.deepEqual([caixa.accounttype, caixa.productId, caixa.licencaDepois.count], ['7', 77, 1]);
});

test('domínio existente: id da revenda e do poc48 mascarados em stdout/stderr (ErroDeApi e lista branca), como no log', async (t) => {
  const servidor = servidorExistente({
    sobrescrever: ({ caminho }) => (caminho === `/client/${REVENDA}/product` ? respostaJson(429, { success: false }) : null),
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  const { erro } = await c.rodar(['existing-domain', 'create-mailbox', c.confirmar]);
  assert.equal(erro.name, 'ErroDeApi');
  assert.ok(erro.message.includes(`/client/${REVENDA}/product`));
  const redigida = redigir(`${erro.name}: ${erro.message}`);
  assert.ok(!redigida.includes(REVENDA), redigida);
  assert.match(redigida, /GET \/client\/<clientId-revenda>\/product após 3 tentativas/);

  let foraDaLista;
  try {
    verificarRequisicao('existing-domain status', 'PUT', `/client/${POC}/block`, null, CONTEXTO_EX);
  } catch (falha) {
    foraDaLista = falha;
  }
  assert.match(redigir(foraDaLista.message), /PUT \/client\/<clientId-poc>\/block fora da lista branca/);
  // Só o valor inteiro: outro número que contém o id fica como está.
  registrarMarcador('5150', '<clientId-teste>');
  assert.equal(redigir('amount 51500 e 5150'), 'amount 51500 e <clientId-teste>');
});

// --- Retarget para citflow.com.br e DNS de e-mail (decisão de 2026-12-09) ---

const A_RAIZ = { id: 101, name: DOMINIO_EX, type: 'A', value: '203.0.113.10', ttl: 3600 };
// Fictícios e de baixa entropia (não casam regras do .gitleaks.toml).
const DKIM_PUBLICA = `v=DKIM1; k=rsa; p=${'pub0'.repeat(30)}`;
const DKIM_PRIVADA = 'priv'.repeat(20);
const ENTRADAS = `/dns/${DOMINIO_EX}/entry`;
const DEFAULT = `${ENTRADAS}/default-entries`;
const SPF = `/smtp-out/spf/${DOMINIO_EX}`;
const DKIM = `/smtp-out/dkim/${DOMINIO_EX}/skymail`;
const POSTS_DNS = [`POST ${DEFAULT}`, `POST ${SPF}`, `POST ${DKIM}/configuration`];

// Skymail falsa com a zona de citflow.com.br (só o A da raiz) e o SPF/DKIM dela.
// Lista paginada com `count` (como na OpenAPI); `porPagina` limita o per_page e
// `contaExtra` infla o total. O DELETE do DKIM remove também a TXT (LDAP e DNS).
// `desvio` (chamado em toda rota) devolve uma Response (ou lança) para desviá-la.
function servidorDns({ desvio = () => null, linhaDeBase = [A_RAIZ], porPagina = Infinity, contaExtra = 0 } = {}) {
  const dns = { entradas: new Map(linhaDeBase.map((entrada) => [String(entrada.id), { ...entrada }])), proximo: 501, dkim: false };
  const criar = (entrada) => {
    const id = dns.proximo++;
    const nova = { id, ttl: 3600, ...entrada };
    dns.entradas.set(String(id), nova);
    return nova;
  };
  const ok = (status, data) => respostaJson(status, data === undefined ? { success: true } : { success: true, data });
  const servidor = servidorExistente({
    sobrescrever: (pedido) => {
      const desviada = desvio({ ...pedido, dns });
      if (desviada) return desviada;
      const { metodo, caminho, url } = pedido;
      if (!caminho.startsWith('/dns') && !caminho.startsWith('/smtp-out')) return null;
      const chave = `${metodo} ${caminho}`;
      if (chave === `GET ${ENTRADAS}`) {
        const pagina = Number(url.searchParams.get('page') ?? 1);
        const tamanho = Math.min(Number(url.searchParams.get('per_page') ?? 20), porPagina);
        const todas = [...dns.entradas.values()];
        return respostaJson(200, { success: true, data: todas.slice((pagina - 1) * tamanho, pagina * tamanho), count: todas.length + contaExtra });
      }
      if (chave === `POST ${DEFAULT}`) {
        return ok(201, [
          criar({ name: DOMINIO_EX, type: 'MX', value: 'mx.skymail.net.br', priority: 10 }),
          criar({ name: `webmail.${DOMINIO_EX}`, type: 'CNAME', value: 'webmail.skymail.net.br' }),
        ]);
      }
      if (chave === `POST ${SPF}`) {
        criar({ name: DOMINIO_EX, type: 'TXT', value: 'v=spf1 include:spf.skymail.net.br ~all' });
        return ok(200);
      }
      if (chave === `POST ${DKIM}/configuration`) {
        dns.dkim = true;
        criar({ name: `skymail._domainkey.${DOMINIO_EX}`, type: 'TXT', value: DKIM_PUBLICA });
        return ok(200);
      }
      if (chave === `DELETE ${DKIM}`) {
        if (!dns.dkim) return respostaJson(404, { success: false, message: 'Not found record on redis' });
        dns.dkim = false;
        for (const [id, entrada] of dns.entradas) if (entrada.name === `skymail._domainkey.${DOMINIO_EX}`) dns.entradas.delete(id);
        return ok(200);
      }
      if (chave === `GET /smtp-out/${DOMINIO_EX}/spf`) return ok(200, { valid: true });
      if (chave === `GET /smtp-out/${DOMINIO_EX}/dkim`) return ok(200, { valid: dns.dkim });
      if (chave === `GET ${DKIM}`) {
        return dns.dkim ? ok(200, { selector: 'skymail', publicKey: DKIM_PUBLICA, privateKey: DKIM_PRIVADA }) : respostaJson(404, { success: false, message: 'Not found record on redis' });
      }
      const entrada = /^\/dns\/[^/]+\/entry\/([0-9]+)$/.exec(caminho);
      if (metodo === 'DELETE' && entrada) {
        return dns.entradas.delete(entrada[1]) ? ok(200) : respostaJson(404, { success: false, message: 'Item não encontrado' });
      }
      return respostaJson(404, { success: false, message: 'rota falsa' });
    },
  });
  servidor.dns = dns;
  return servidor;
}

test('citflow: caixa @citmail.com.br recusada; registro antigo purgado arquivado inteiro; caixa antiga viva trava sem arquivar', async (t) => {
  assert.throws(() => exigirCaixaExistente('poc48-1@citmail.com.br'), { name: 'ErroDeTrava' });
  assert.throws(() => verificarRequisicao('existing-domain delete-mailbox', 'DELETE', '/mailbox/poc48-1@citmail.com.br', null, CONTEXTO_EX), /fora da lista branca/);
  assert.throws(() => verificarRequisicao('existing-domain status', 'GET', '/domain/citmail.com.br', null, CONTEXTO_EX), /fora da lista branca/);
  const senhaAntiga = ['An', '7#', 'x'].join('');
  const antigo = (estado = 'purged') => ({
    nome: 'citmail.com.br',
    linhaDeBase: { amount: 1, count: 0, em: 'antes' },
    caixas: [{ endereco: 'poc48-1@citmail.com.br', estado, senha: senhaAntiga, livreConferido: true, criacao: { status: 201 } }],
    limpezas: [{ em: 'antes', acoes: [] }],
  });

  const c = cenario(t, { manifesto: manifestoPronto({ dominioExistente: antigo() }), servidor: servidorDns() });
  const { codigo, saida } = await c.rodar(['existing-domain', 'dns-baseline']);
  assert.equal(codigo, 0, saida);
  const registro = c.lerManifestoAtual().dominioExistente;
  assert.deepEqual([registro.nome, registro.caixas, registro.linhaDeBase], [DOMINIO_EX, [], undefined]);
  assert.equal(registro.anteriores.length, 1);
  const { arquivadoEm, ...arquivado } = registro.anteriores[0];
  assert.deepEqual(arquivado, antigo());
  assert.ok(arquivadoEm);
  // Já no domínio atual: nada muda.
  const manifesto = { dominioExistente: structuredClone(registro) };
  assert.equal(registroDominioExistente(manifesto), manifesto.dominioExistente);
  assert.deepEqual(manifesto.dominioExistente, registro);

  // A senha da caixa arquivada segue procurada pelo check-secrets.
  const raiz = pastaTemporaria(t);
  const sujo = join(raiz, 'sujo.txt');
  writeFileSync(sujo, `caixa ${senhaAntiga}\n`);
  let contagem = '';
  await executar(['check-secrets', sujo], {
    ambiente: { ...AMBIENTE_FICTICIO, CITMAIL_POC_ESTADO: c.pasta },
    executarGit: (argumentos) => (argumentos[0] === 'rev-parse' ? `${raiz}\n` : ''),
    escreverSaida: (texto) => { contagem += texto; },
  });
  assert.match(contagem, /1 ocorrência\(s\)/);

  for (const estado of ['deleted', 'active', 'pending']) {
    const d = cenario(t, { manifesto: manifestoPronto({ dominioExistente: antigo(estado) }), servidor: servidorDns() });
    for (const acao of [['dns-baseline'], ['create-mailbox', d.confirmar], ['dns-setup', d.confirmar]]) {
      assert.match((await d.rodar(['existing-domain', ...acao])).erro.message, /registro de citmail\.com\.br com caixa não purgada .*nada foi arquivado/, `${estado} ${acao[0]}`);
    }
    const limpeza = await d.rodar(['existing-domain', 'cleanup']);
    assert.equal(limpeza.codigo, 1, estado);
    assert.match(limpeza.saida, /FALHA: trava: registro de citmail\.com\.br com caixa não purgada/);
    assert.equal(d.servidor.fetch.chamadas.length, 0, estado);
    assert.deepEqual(d.lerManifestoAtual().dominioExistente, antigo(estado), estado);
  }
});

test('DNS: lista branca por subcomando; force=true, POST /dns, DELETE de zona, entrada fora de dns.criadas ou da linha de base, outro domínio e query string recusados', () => {
  const contexto = { ...CONTEXTO_EX, dnsCriadas: ['502'], dnsLinhaDeBase: ['101'] };
  const v = (acao, metodo, caminho, corpo = null, ctx = contexto) => verificarRequisicao(`existing-domain ${acao}`, metodo, caminho, corpo, ctx);
  const aceitas = {
    'dns-baseline': [['GET', ENTRADAS], ['GET', `${ENTRADAS}?page=2&per_page=500`], ['GET', `/domain/${DOMINIO_EX}`], ['GET', DKIM]],
    'dns-setup': [['GET', ENTRADAS], ['GET', `/domain/${DOMINIO_EX}`], ['GET', `/cloud/usage/client/${REVENDA}/open-period-statement`], ['POST', DEFAULT, { force: 'false' }], ['POST', SPF], ['POST', `${DKIM}/configuration`]],
    'dns-check': [['GET', ENTRADAS], ['GET', `/smtp-out/${DOMINIO_EX}/spf`], ['GET', `/smtp-out/${DOMINIO_EX}/dkim`], ['GET', DKIM]],
    cleanup: [['GET', ENTRADAS], ['GET', DKIM], ['DELETE', DKIM], ['DELETE', `${ENTRADAS}/502`]],
  };
  const todas = Object.values(aceitas).flat();
  for (const [acao, rotas] of Object.entries(aceitas)) {
    for (const [metodo, caminho, corpo] of rotas) v(acao, metodo, caminho, corpo);
    // Escrita de DNS de outro subcomando: recusada aqui (dns-setup não apaga; cleanup não cria).
    for (const [metodo, caminho, corpo] of todas.filter(([m, c]) => m !== 'GET' && !rotas.some(([m2, c2]) => m2 === m && c2 === c))) {
      assert.throws(() => v(acao, metodo, caminho, corpo), /fora da lista branca/, `${acao}: ${metodo} ${caminho}`);
    }
  }
  // Os subcomandos de caixa não tocam DNS nem SMTP (nem leitura).
  for (const acao of ['create-mailbox', 'change-password', 'suspend', 'reactivate', 'delete-mailbox', 'status']) {
    for (const [metodo, caminho, corpo] of todas.filter(([, c]) => c !== `/domain/${DOMINIO_EX}` && !c.startsWith('/cloud/'))) {
      assert.throws(() => v(acao, metodo, caminho, corpo), /fora da lista branca/, `${acao}: ${metodo} ${caminho}`);
    }
  }
  const proibidas = [
    ['POST', '/dns'],
    ['POST', `/dns/${DOMINIO_EX}`],
    ['DELETE', `/dns/${DOMINIO_EX}`],
    ['PUT', `${ENTRADAS}/502`],
    ['POST', ENTRADAS],
    ['DELETE', ENTRADAS],
    ['GET', '/dns-template'],
    ['POST', '/dns-template'],
    ['POST', `${DKIM}/ldap-validation`],
    ['GET', '/smtp-out/product'],
    ['POST', `/smtp-out/product/${DOMINIO_EX}`],
    ['PUT', `/smtp-out/${DOMINIO_EX}/shared-quota`],
    ['POST', '/smtp-out/message/send'],
    ['POST', `/smtp-out/dkim/${DOMINIO_EX}/outro/configuration`],
    ['DELETE', `/smtp-out/spf/${DOMINIO_EX}`],
    ['DELETE', '/dns/citmail.com.br/entry/502'],
    ['POST', '/dns/citmail.com.br/entry/default-entries'],
    ['POST', '/smtp-out/spf/citmail.com.br'],
    ['DELETE', `${ENTRADAS}/abc`],
  ];
  for (const acao of SUBCOMANDOS_DOMINIO_EXISTENTE.map((nome) => nome.split(' ')[1])) {
    for (const [metodo, caminho] of proibidas) assert.throws(() => v(acao, metodo, caminho), /fora da lista branca/, `${acao}: ${metodo} ${caminho}`);
  }
  // Corpo: default-entries só force=false; SPF e DKIM sem corpo.
  assert.throws(() => v('dns-setup', 'POST', DEFAULT, { force: 'true' }), /force=true recusado/);
  assert.throws(() => v('dns-setup', 'POST', DEFAULT, { force: 'false', template: 'x' }), /campo\(s\) template recusado/);
  assert.throws(() => v('dns-setup', 'POST', SPF, { force: 'false' }), /campo\(s\) force recusado/);
  assert.throws(() => v('dns-setup', 'POST', `${DKIM}/configuration`, { selector: 'outro' }), /campo\(s\) selector recusado/);
  // Query string, em leitura ou escrita.
  assert.throws(() => v('dns-setup', 'POST', `${DEFAULT}?force=true`, { force: 'false' }), /query string/);
  assert.throws(() => v('dns-check', 'GET', `${ENTRADAS}?type=MX`), /query string/);
  assert.throws(() => v('cleanup', 'DELETE', `${ENTRADAS}/502?x=1`), /query string/);
  // A única query aceita: page e per_page numéricos, nessa ordem, só no GET da zona.
  for (const consulta of ['page=1&per_page=500&filters=x', 'per_page=500&page=1', 'page=0&per_page=500', 'page=1&per_page=5000', 'page=1&per_page=500&order_by=x', 'page=a&per_page=500']) {
    assert.throws(() => v('dns-check', 'GET', `${ENTRADAS}?${consulta}`), /query string/, consulta);
  }
  assert.throws(() => v('dns-check', 'GET', `${DKIM}?page=1&per_page=500`), /query string/);
  assert.throws(() => v('cleanup', 'DELETE', `${ENTRADAS}/502?page=1&per_page=500`), /query string/);
  // DELETE de entrada: só id de dns.criadas e nunca da linha de base.
  assert.throws(() => v('cleanup', 'DELETE', `${ENTRADAS}/503`), /não está em dns\.criadas/);
  assert.throws(() => v('cleanup', 'DELETE', `${ENTRADAS}/502`, null, CONTEXTO_EX), /não está em dns\.criadas/);
  assert.throws(() => v('cleanup', 'DELETE', `${ENTRADAS}/101`, null, { ...contexto, dnsCriadas: ['101'] }), /linha de base: nunca apagada/);
});

test('DNS: dns-baseline grava a zona; dns-setup faz entradas padrão (force=false), SPF e DKIM, confere a linha de base depois de cada passo e não repete; dns-check só lê', async (t) => {
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorDns() });
  assert.match((await c.rodar(['existing-domain', 'dns-setup'])).erro.message, /dns-setup escreve na conta real: exige --confirm=/);
  assert.match((await c.rodar(['existing-domain', 'dns-setup', c.confirmar])).erro.message, /rode existing-domain dns-baseline antes/);
  assert.equal(c.servidor.fetch.chamadas.length, 0);

  const base = await c.rodar(['existing-domain', 'dns-baseline']);
  assert.equal(base.codigo, 0, base.saida);
  assert.equal(c.escritas().length, 0);
  let dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual(dns.linhaDeBase, [{ id: '101', name: DOMINIO_EX, type: 'A', value: '203.0.113.10', ttl: 3600, priority: null, weight: null, port: null }]);
  assert.equal(dns.bloqueado, undefined);

  const { codigo, saida } = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
  assert.equal(codigo, 0, saida);
  assert.deepEqual(c.escritas().map(rota), POSTS_DNS);
  assert.deepEqual(c.escritas().map((chamada) => chamada.corpo ?? null), ['force=false', null, null]);
  const chamadas = c.servidor.fetch.chamadas.map(rota);
  assert.ok(chamadas.indexOf(`GET ${ENTRADAS}`) < chamadas.indexOf(POSTS_DNS[0]));
  for (const post of POSTS_DNS) assert.equal(chamadas[chamadas.indexOf(post) + 1], `GET ${ENTRADAS}`, post);
  const manifesto = c.lerManifestoAtual();
  dns = manifesto.dominioExistente.dns;
  assert.deepEqual(dns.criadas.map((entrada) => [entrada.id, entrada.type, entrada.passo]), [['501', 'MX', 'default-entries'], ['502', 'CNAME', 'default-entries'], ['503', 'TXT', 'spf'], ['504', 'TXT', 'dkim']]);
  assert.deepEqual(Object.entries(dns.passos).map(([chave, passo]) => [chave, passo.estado, passo.status, passo.conferido]), [
    ['default-entries', 'done', 201, true],
    ['spf', 'done', 200, true],
    ['dkim', 'done', 200, true],
  ]);
  assert.deepEqual(dns.passos['default-entries'].idsDevolvidos, ['501', '502']);
  assert.deepEqual(manifesto.latencias.map((item) => [`POST ${item.acao.split(' ')[1]}`, item.status, Number.isFinite(item.ms)]), POSTS_DNS.map((post, indice) => [post, indice === 0 ? 201 : 200, true]));
  // Vigia de cobrança antes do primeiro POST e depois do último.
  const periodo = `GET /cloud/usage/client/${REVENDA}/open-period-statement`;
  assert.ok(chamadas.indexOf(periodo) < chamadas.indexOf(POSTS_DNS[0]) && chamadas.lastIndexOf(periodo) > chamadas.indexOf(POSTS_DNS[2]));
  assert.ok(!saida.includes('pub0pub0'));

  // Idempotente: passo concluído não se repete.
  const segunda = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
  assert.equal(segunda.codigo, 0, segunda.saida);
  assert.match(segunda.saida, /default-entries: já concluído/);
  assert.equal(c.escritas().length, 3);
  // Linha de base não é sobrescrita enquanto houver criadas.
  assert.match((await c.rodar(['existing-domain', 'dns-baseline'])).erro.message, /4 entrada\(s\) de dns\.criadas não removida\(s\).*nada foi sobrescrito/);

  const antes = readFileSync(join(c.pasta, 'manifesto.json'), 'utf8');
  const check = await c.rodar(['existing-domain', 'dns-check']);
  assert.equal(check.codigo, 0, check.saida);
  assert.match(check.saida, /SPF: HTTP 200 \{"valid":true\}/);
  assert.match(check.saida, /linha de base \(1 entrada\(s\)\): intacta/);
  assert.match(check.saida, /fora da linha de base: 4 \(4 de dns\.criadas, 0 desconhecida/);
  assert.match(check.saida, /"privateKey":"<omitida>"/);
  assert.ok(!check.saida.includes(DKIM_PRIVADA.slice(0, 12)));
  assert.ok(!check.saida.includes(DKIM_PUBLICA));
  assert.equal(readFileSync(join(c.pasta, 'manifesto.json'), 'utf8'), antes);
  assert.equal(c.escritas().length, 3);
});

test('DNS: entrada da linha de base alterada ou sumida depois de um passo → PARE (saída 3), sem o passo seguinte; entrada desconhecida antes do primeiro passo também para', async (t) => {
  const mudaA = servidorDns({
    desvio: ({ metodo, caminho, dns }) => {
      if (metodo === 'POST' && caminho === SPF) dns.entradas.get('101').value = '198.51.100.7';
      return null;
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: mudaA });
  assert.equal((await c.rodar(['existing-domain', 'dns-baseline'])).codigo, 0);
  const { codigo, saida } = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
  assert.equal(codigo, 3, saida);
  assert.match(saida, /PARE: DNS de citflow\.com\.br divergente \(spf\): mudou: 101 A citflow\.com\.br \(value: 203\.0\.113\.10 → 198\.51\.100\.7\)/);
  assert.deepEqual(c.escritas().map(rota), POSTS_DNS.slice(0, 2));
  let dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.equal(dns.divergencias[0].passo, 'spf');
  assert.deepEqual(dns.criadas.map((entrada) => entrada.passo), ['default-entries', 'default-entries', 'spf']);
  assert.equal(dns.passos.dkim, undefined);
  // Divergência registrada: nova execução recusa sem POST.
  assert.match((await c.rodar(['existing-domain', 'dns-setup', c.confirmar])).erro.message, /divergência do DNS já registrada \(spf\)/);
  assert.equal(c.escritas().length, 2);

  const someA = servidorDns({
    desvio: ({ metodo, caminho, dns }) => {
      if (metodo === 'POST' && caminho === DEFAULT) dns.entradas.delete('101');
      return null;
    },
  });
  const d = cenario(t, { manifesto: manifestoPronto(), servidor: someA });
  await d.rodar(['existing-domain', 'dns-baseline']);
  const sumiu = await d.rodar(['existing-domain', 'dns-setup', d.confirmar]);
  assert.equal(sumiu.codigo, 3, sumiu.saida);
  assert.match(sumiu.saida, /divergente \(default-entries\): sumiu: 101 A citflow\.com\.br/);
  assert.deepEqual(d.escritas().map(rota), POSTS_DNS.slice(0, 1));

  const e = cenario(t, { manifesto: manifestoPronto(), servidor: servidorDns() });
  await e.rodar(['existing-domain', 'dns-baseline']);
  e.servidor.dns.entradas.set('900', { id: 900, name: `outro.${DOMINIO_EX}`, type: 'A', value: '192.0.2.1', ttl: 300 });
  const estranha = await e.rodar(['existing-domain', 'dns-setup', e.confirmar]);
  assert.equal(estranha.codigo, 3, estranha.saida);
  assert.match(estranha.saida, /entrada nova fora do esperado \(antes do próximo passo\): 900 A outro\.citflow\.com\.br/);
  assert.equal(e.escritas().length, 0);
  assert.deepEqual(e.lerManifestoAtual().dominioExistente.dns.criadas, []);
});

test('DNS: POST sem resposta (tempo-limite ou 5xx) não é repetido; a próxima execução só reconcilia por GET e a seguinte segue', async (t) => {
  for (const falha of ['timeout', '5xx']) {
    let posts = 0;
    const servidor = servidorDns({
      desvio: ({ metodo, caminho, dns }) => {
        if (metodo !== 'POST' || caminho !== DEFAULT) return null;
        posts++;
        dns.entradas.set('501', { id: 501, name: DOMINIO_EX, type: 'MX', value: 'mx.skymail.net.br', priority: 10, ttl: 3600 });
        dns.proximo = 502;
        if (falha === 'timeout') throw new DOMException('tempo esgotado', 'TimeoutError');
        return respostaJson(502, { success: false, message: 'gateway' });
      },
    });
    const c = cenario(t, { manifesto: manifestoPronto(), servidor });
    await c.rodar(['existing-domain', 'dns-baseline']);
    const primeira = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
    if (falha === 'timeout') assert.equal(primeira.erro.name, 'TimeoutError');
    else {
      assert.equal(primeira.codigo, 1);
      assert.match(primeira.saida, /default-entries: sem resposta conclusiva \(HTTP 502\).*o POST não é repetido/);
    }
    assert.equal(c.lerManifestoAtual().dominioExistente.dns.passos['default-entries'].estado, 'pending', falha);
    assert.match((await c.rodar(['existing-domain', 'dns-baseline'])).erro.message, /passo\(s\) sem resposta: default-entries/);

    const segunda = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
    assert.equal(segunda.codigo, 1, segunda.saida);
    assert.match(segunda.saida, /default-entries sem resposta reconciliado por GET \(o POST não é repetido\); entradas novas: 501 MX citflow\.com\.br/);
    assert.equal(posts, 1, falha);
    assert.deepEqual(c.escritas().map(rota), POSTS_DNS.slice(0, 1));

    const terceira = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
    assert.equal(terceira.codigo, 0, terceira.saida);
    assert.equal(posts, 1, falha);
    assert.deepEqual(c.escritas().map(rota), POSTS_DNS);
    const dns = c.lerManifestoAtual().dominioExistente.dns;
    assert.equal(dns.passos['default-entries'].estado, 'reconciliado');
    assert.deepEqual(dns.criadas.map((entrada) => [entrada.id, entrada.passo]), [['501', 'default-entries'], ['502', 'spf'], ['503', 'dkim']]);
  }
});

test('DNS: dns-baseline com MX, SPF ou DKIM já na zona grava e marca bloqueado; dns-setup recusa sem POST', async (t) => {
  assert.deepEqual(motivosDeBloqueioDns([A_RAIZ]), []);
  assert.equal(motivosDeBloqueioDns([{ name: DOMINIO_EX, type: 'TXT', value: '"v=spf1 -all"' }]).length, 1);
  assert.equal(motivosDeBloqueioDns([{ name: `x._domainkey.${DOMINIO_EX}`, type: 'TXT', value: 'v=DKIM1' }]).length, 1);
  assert.equal(motivosDeBloqueioDns([{ name: DOMINIO_EX, type: 'TXT', value: 'verificacao=abc' }]).length, 0);
  const mx = { id: 102, name: DOMINIO_EX, type: 'MX', value: 'mx.exemplo.net', priority: 10, ttl: 3600 };
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorDns({ linhaDeBase: [A_RAIZ, mx] }) });
  const base = await c.rodar(['existing-domain', 'dns-baseline']);
  assert.equal(base.codigo, 1, base.saida);
  assert.match(base.saida, /BLOQUEADO: MX citflow\.com\.br já existe/);
  const dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual([dns.linhaDeBase.length, dns.bloqueado], [2, 'MX citflow.com.br já existe']);
  assert.match((await c.rodar(['existing-domain', 'dns-setup', c.confirmar])).erro.message, /bloqueado na linha de base \(MX citflow\.com\.br já existe\)/);
  assert.equal(c.escritas().length, 0);
});

test('DNS: cleanup remove o DKIM e só as entradas criadas (404 aceito), nunca a linha de base; checagem de zero ok e com resto', async (t) => {
  const servidor = servidorDns({
    desvio: ({ metodo, caminho, dns }) => {
      // Removida por fora no meio do caminho: o DELETE dá 404.
      if (metodo === 'DELETE' && caminho === `${ENTRADAS}/502`) {
        dns.entradas.delete('502');
        return respostaJson(404, { success: false, message: 'Item não encontrado' });
      }
      return null;
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  await c.rodar(['existing-domain', 'dns-baseline']);
  assert.equal((await c.rodar(['existing-domain', 'dns-setup', c.confirmar])).codigo, 0);
  c.servidor.dns.entradas.delete('503');
  const escritasAntes = c.escritas().length;
  const { codigo, saida } = await c.rodar(['existing-domain', 'cleanup']);
  assert.equal(codigo, 0, saida);
  // A TXT do DKIM sai com o DELETE do DKIM (fica `ausente`), conferido por GET 404.
  assert.deepEqual(c.escritas().slice(escritasAntes).map(rota), [`DELETE ${DKIM}`, `DELETE ${ENTRADAS}/501`, `DELETE ${ENTRADAS}/502`]);
  const chamadas = c.servidor.fetch.chamadas.map(rota);
  assert.equal(chamadas[chamadas.indexOf(`DELETE ${DKIM}`) + 1], `GET ${DKIM}`);
  assert.deepEqual([...c.servidor.dns.entradas.keys()], ['101']);
  assert.match(saida, /DNS igual à linha de base/);
  let dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual(dns.criadas.map((entrada) => entrada.removida.status), [200, 404, 'ausente', 'ausente']);
  assert.equal(dns.dkimRemovido.status, 200);
  assert.ok(dns.zeradoEm);
  // Idempotente: zerado, nem chama a API.
  const total = c.servidor.fetch.chamadas.length;
  const segunda = await c.rodar(['existing-domain', 'cleanup']);
  assert.equal(segunda.codigo, 0, segunda.saida);
  assert.equal(c.servidor.fetch.chamadas.length, total);
  // Desfeito pelo cleanup: o dns-setup manda recomeçar pela linha de base.
  assert.match((await c.rodar(['existing-domain', 'dns-setup', c.confirmar])).erro.message, /rode existing-domain dns-baseline para recomeçar/);
  assert.equal(c.escritas().length, escritasAntes + 3);
  // Zerado: nova linha de base é aceita e guarda a anterior.
  assert.equal((await c.rodar(['existing-domain', 'dns-baseline'])).codigo, 0);
  dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual([dns.anteriores.length, dns.criadas, dns.passos], [1, [], {}]);

  // Com resto: entrada alheia e A da raiz alterado ficam como RESTA; criada adulterada
  // (fora da zona ou da linha de base) não é tocada.
  const d = cenario(t, { manifesto: manifestoPronto(), servidor: servidorDns() });
  await d.rodar(['existing-domain', 'dns-baseline']);
  await d.rodar(['existing-domain', 'dns-setup', d.confirmar]);
  d.servidor.dns.entradas.set('900', { id: 900, name: `outro.${DOMINIO_EX}`, type: 'A', value: '192.0.2.1', ttl: 300 });
  d.servidor.dns.entradas.set('901', { id: 901, name: 'exemplo.com', type: 'A', value: '192.0.2.2', ttl: 300 });
  d.servidor.dns.entradas.get('101').ttl = 60;
  const adulterado = d.lerManifestoAtual();
  adulterado.dominioExistente.dns.criadas.push({ id: 901, name: 'exemplo.com', type: 'A', passo: 'spf' }, { id: 101, name: DOMINIO_EX, type: 'A', passo: 'spf' });
  writeFileSync(join(d.pasta, 'manifesto.json'), JSON.stringify(adulterado));
  const antes = d.escritas().length;
  const resto = await d.rodar(['existing-domain', 'cleanup']);
  assert.equal(resto.codigo, 1, resto.saida);
  const apagadas = d.escritas().slice(antes).map(rota);
  assert.deepEqual(apagadas, [`DELETE ${DKIM}`, ...[501, 502, 503].map((id) => `DELETE ${ENTRADAS}/${id}`)]);
  assert.match(resto.saida, /FALHA: entrada DNS 901 A exemplo\.com fora de citflow\.com\.br: não tocada/);
  assert.match(resto.saida, /FALHA: entrada DNS 101 A citflow\.com\.br está na linha de base: não tocada/);
  assert.match(resto.saida, /RESTA: DNS linha de base mudou: 101 A citflow\.com\.br \(ttl: 3600 → 60\)/);
  assert.equal(d.lerManifestoAtual().dominioExistente.dns.zeradoEm, undefined);
  assert.match(resto.saida, /RESTA: DNS entrada fora da linha de base: 900 A outro\.citflow\.com\.br/);
  assert.ok(d.servidor.dns.entradas.has('900') && d.servidor.dns.entradas.has('901') && d.servidor.dns.entradas.has('101'));
});

// --- Correções da revisão do DNS (2026-12-09) ---

test('DNS (1, 11): zona lida com per_page explícito e paginada até o count; total maior que o lido, sem count ou id repetido → trava', async (t) => {
  const muitas = Array.from({ length: 25 }, (_, i) => ({ id: 200 + i, name: `h${i}.${DOMINIO_EX}`, type: 'A', value: `192.0.2.${i}`, ttl: 300 }));
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: servidorDns({ linhaDeBase: muitas, porPagina: 20 }) });
  const base = await c.rodar(['existing-domain', 'dns-baseline']);
  assert.equal(base.codigo, 0, base.saida);
  assert.equal(c.lerManifestoAtual().dominioExistente.dns.linhaDeBase.length, 25);
  const leituras = c.servidor.fetch.chamadas.filter((chamada) => rota(chamada) === `GET ${ENTRADAS}`).map((chamada) => new URL(chamada.url).search);
  assert.deepEqual(leituras, ['?page=1&per_page=500', '?page=2&per_page=500']);

  const lista = (corpo) => ({ desvio: ({ metodo, caminho }) => (metodo === 'GET' && caminho === ENTRADAS ? respostaJson(200, corpo) : null) });
  const casos = [
    ['total maior que o lido', servidorDns({ contaExtra: 1 }), /lidas 1 de 2 entradas DNS/],
    ['sem count', servidorDns(lista({ success: true, data: [A_RAIZ] })), /sem total \(count\) legível/],
    ['id repetido', servidorDns(lista({ success: true, data: [A_RAIZ, { ...A_RAIZ, ttl: 60 }], count: 2 })), /id 101 repetido/],
  ];
  for (const [descricao, servidor, mensagem] of casos) {
    const d = cenario(t, { manifesto: manifestoPronto(), servidor });
    assert.match((await d.rodar(['existing-domain', 'dns-baseline'])).erro.message, mensagem, descricao);
    assert.equal(d.lerManifestoAtual().dominioExistente?.dns, undefined, descricao);
  }

  // Id repetido na conferência depois de um POST: zona ilegível, sai 1 sem divergência gravada.
  let repetir = false;
  const servidor = servidorDns({
    desvio: ({ metodo, caminho, dns }) => {
      if (metodo === 'POST' && caminho === DEFAULT) repetir = true;
      if (repetir && metodo === 'GET' && caminho === ENTRADAS) {
        const todas = [...dns.entradas.values()];
        return respostaJson(200, { success: true, data: [...todas, todas[0]], count: todas.length + 1 });
      }
      return null;
    },
  });
  const e = cenario(t, { manifesto: manifestoPronto(), servidor });
  await e.rodar(['existing-domain', 'dns-baseline']);
  const setup = await e.rodar(['existing-domain', 'dns-setup', e.confirmar]);
  assert.equal(setup.codigo, 1, setup.saida);
  assert.match(setup.saida, /id 101 repetido/);
  const dns = e.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual([dns.passos['default-entries'].estado, dns.passos['default-entries'].conferido, dns.divergencias], ['done', undefined, undefined]);
});

test('DNS (2): zona ilegível logo depois de um POST 2xx não grava divergência; dns-baseline espera a conferência; a próxima execução confere e segue', async (t) => {
  let falhar = false;
  const servidor = servidorDns({
    desvio: ({ metodo, caminho }) => {
      if (metodo === 'POST' && caminho === DEFAULT) falhar = true;
      else if (falhar && metodo === 'GET' && caminho === ENTRADAS) {
        falhar = false;
        return respostaJson(502, { success: false, message: 'gateway' });
      }
      return null;
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  await c.rodar(['existing-domain', 'dns-baseline']);
  const primeira = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
  assert.equal(primeira.codigo, 1, primeira.saida);
  assert.match(primeira.saida, /ilegíveis \(HTTP 502\) \(default-entries\); nada mais é feito nesta execução; a próxima refaz a conferência/);
  let dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual([dns.passos['default-entries'].estado, dns.passos['default-entries'].conferido, dns.divergencias, dns.criadas], ['done', undefined, undefined, []]);
  assert.deepEqual(c.escritas().map(rota), POSTS_DNS.slice(0, 1));
  assert.match((await c.rodar(['existing-domain', 'dns-baseline'])).erro.message, /sem conferência da zona: default-entries/);

  const segunda = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
  assert.equal(segunda.codigo, 0, segunda.saida);
  assert.deepEqual(c.escritas().map(rota), POSTS_DNS);
  dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual(dns.criadas.map((entrada) => [entrada.id, entrada.passo]), [['501', 'default-entries'], ['502', 'default-entries'], ['503', 'spf'], ['504', 'dkim']]);
  assert.equal(dns.passos['default-entries'].conferido, true);
});

test('DNS (3): A da raiz recriado com id novo → PARE; a recriação fica suspeita e o cleanup nunca a apaga', async (t) => {
  const servidor = servidorDns({
    desvio: ({ metodo, caminho, dns }) => {
      if (metodo !== 'POST' || caminho !== DEFAULT) return null;
      dns.entradas.delete('101');
      dns.entradas.set('601', { ...A_RAIZ, id: 601, name: 'CITFLOW.com.br.' });
      dns.entradas.set('602', { id: 602, name: DOMINIO_EX, type: 'MX', value: 'mx.skymail.net.br', priority: 10, ttl: 3600 });
      return respostaJson(201, { success: true, data: [{ id: 601 }, { id: 602 }] });
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  await c.rodar(['existing-domain', 'dns-baseline']);
  const { codigo, saida } = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
  assert.equal(codigo, 3, saida);
  assert.match(saida, /sumiu: 101 A citflow\.com\.br/);
  const dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual(dns.criadas.map((entrada) => [entrada.id, entrada.name, entrada.suspeita ?? false]), [['601', DOMINIO_EX, true], ['602', DOMINIO_EX, false]]);
  const antes = c.escritas().length;
  const limpeza = await c.rodar(['existing-domain', 'cleanup']);
  assert.equal(limpeza.codigo, 1, limpeza.saida);
  assert.deepEqual(c.escritas().slice(antes).map(rota), [`DELETE ${ENTRADAS}/602`]);
  assert.match(limpeza.saida, /FALHA: entrada DNS 601 A citflow\.com\.br coincide com a linha de base \(nome e tipo\): não tocada; conferir no painel/);
  assert.match(limpeza.saida, /RESTA: DNS linha de base sumiu: 101 A/);
  assert.ok(c.servidor.dns.entradas.has('601'));
});

test('DNS (4): só é adotado o que o passo pode criar; na reconciliação e no caminho normal (ids devolvidos), o resto é divergência', async (t) => {
  const servidor = servidorDns({
    desvio: ({ metodo, caminho, dns }) => {
      if (metodo !== 'POST' || caminho !== DEFAULT) return null;
      dns.entradas.set('501', { id: 501, name: DOMINIO_EX, type: 'MX', value: 'mx.skymail.net.br', priority: 10, ttl: 3600 });
      dns.entradas.set('502', { id: 502, name: `www.${DOMINIO_EX}`, type: 'A', value: '192.0.2.9', ttl: 300 });
      throw new DOMException('tempo esgotado', 'TimeoutError');
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  await c.rodar(['existing-domain', 'dns-baseline']);
  assert.equal((await c.rodar(['existing-domain', 'dns-setup', c.confirmar])).erro.name, 'TimeoutError');
  const reconciliacao = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
  assert.equal(reconciliacao.codigo, 3, reconciliacao.saida);
  assert.match(reconciliacao.saida, /entrada nova fora do esperado \(default-entries\): 502 A www\.citflow\.com\.br/);
  let dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual(dns.criadas.map((entrada) => entrada.id), ['501']);
  assert.equal(dns.passos['default-entries'].estado, 'pending');

  const normal = servidorDns({
    desvio: ({ metodo, caminho, dns }) => {
      if (metodo !== 'POST' || caminho !== DEFAULT) return null;
      dns.entradas.set('501', { id: 501, name: DOMINIO_EX, type: 'MX', value: 'mx.skymail.net.br', priority: 10, ttl: 3600 });
      dns.entradas.set('502', { id: 502, name: `autodiscover.${DOMINIO_EX}`, type: 'CNAME', value: 'ad.skymail.net.br', ttl: 3600 });
      return respostaJson(201, { success: true, data: [{ id: 501 }, { id: 999 }] });
    },
  });
  const d = cenario(t, { manifesto: manifestoPronto(), servidor: normal });
  await d.rodar(['existing-domain', 'dns-baseline']);
  const setup = await d.rodar(['existing-domain', 'dns-setup', d.confirmar]);
  assert.equal(setup.codigo, 3, setup.saida);
  assert.match(setup.saida, /fora do esperado \(default-entries\): 502 CNAME autodiscover\.citflow\.com\.br/);
  dns = d.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual([dns.criadas.map((entrada) => entrada.id), dns.passos['default-entries'].idsDevolvidosAusentes], [['501'], ['999']]);
  assert.deepEqual(d.escritas().map(rota), POSTS_DNS.slice(0, 1));
});

test('DNS (5): impasse pending + divergência se resolve no cleanup zerado (encerrado-no-cleanup, zeradoEm); depois nem o cleanup chama a API e a nova linha de base é aceita', async (t) => {
  const servidor = servidorDns({
    desvio: ({ metodo, caminho, dns }) => {
      if (metodo !== 'POST' || caminho !== DEFAULT) return null;
      dns.entradas.set('501', { id: 501, name: DOMINIO_EX, type: 'MX', value: 'mx.skymail.net.br', priority: 10, ttl: 3600 });
      dns.entradas.get('101').ttl = 60;
      throw new DOMException('tempo esgotado', 'TimeoutError');
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor });
  await c.rodar(['existing-domain', 'dns-baseline']);
  await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
  assert.equal((await c.rodar(['existing-domain', 'dns-setup', c.confirmar])).codigo, 3);
  assert.match((await c.rodar(['existing-domain', 'dns-setup', c.confirmar])).erro.message, /divergência do DNS já registrada/);
  assert.match((await c.rodar(['existing-domain', 'dns-baseline'])).erro.message, /passo\(s\) sem resposta: default-entries/);

  const ainda = await c.rodar(['existing-domain', 'cleanup']);
  assert.equal(ainda.codigo, 1, ainda.saida);
  assert.match(ainda.saida, /RESTA: DNS linha de base mudou: 101 A citflow\.com\.br \(ttl: 3600 → 60\)/);
  assert.equal(c.lerManifestoAtual().dominioExistente.dns.passos['default-entries'].estado, 'pending');

  c.servidor.dns.entradas.get('101').ttl = 3600; // o responsável corrige no painel
  const zerou = await c.rodar(['existing-domain', 'cleanup']);
  assert.equal(zerou.codigo, 0, zerou.saida);
  const dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual([dns.passos['default-entries'].estado, Boolean(dns.zeradoEm)], ['encerrado-no-cleanup', true]);

  const total = c.servidor.fetch.chamadas.length;
  assert.equal((await c.rodar(['existing-domain', 'cleanup'])).codigo, 0);
  assert.equal(c.servidor.fetch.chamadas.length, total);
  const nova = await c.rodar(['existing-domain', 'dns-baseline']);
  assert.equal(nova.codigo, 0, nova.saida);
  assert.equal(c.lerManifestoAtual().dominioExistente.dns.anteriores.length, 1);
});

test('DNS (6, 8): DKIM alheio bloqueia a linha de base; DKIM não removido (DELETE recusado ou GET ainda 200) poupa as entradas do passo dkim; depois remove; dns-setup não retoma', async (t) => {
  const alheio = servidorDns();
  alheio.dns.dkim = true;
  const a = cenario(t, { manifesto: manifestoPronto(), servidor: alheio });
  const base = await a.rodar(['existing-domain', 'dns-baseline']);
  assert.equal(base.codigo, 1);
  assert.match(base.saida, /BLOQUEADO: DKIM skymail já configurado na Skymail/);

  for (const falha of ['DELETE 500', 'GET 200']) {
    let ativa = true;
    const servidor = servidorDns({
      desvio: ({ metodo, caminho, dns }) => {
        if (!ativa || caminho !== DKIM) return null;
        if (falha === 'DELETE 500' && metodo === 'DELETE') return respostaJson(500, { success: false, message: 'erro' });
        if (falha === 'GET 200' && metodo === 'DELETE') return respostaJson(200, { success: true });
        if (falha === 'GET 200' && metodo === 'GET' && dns.dkim) return respostaJson(200, { success: true, data: { selector: 'skymail' } });
        return null;
      },
    });
    const c = cenario(t, { manifesto: manifestoPronto(), servidor });
    await c.rodar(['existing-domain', 'dns-baseline']);
    assert.equal((await c.rodar(['existing-domain', 'dns-setup', c.confirmar])).codigo, 0);
    const antes = c.escritas().length;
    const primeira = await c.rodar(['existing-domain', 'cleanup']);
    assert.equal(primeira.codigo, 1, falha);
    assert.deepEqual(c.escritas().slice(antes).map(rota), [`DELETE ${DKIM}`, ...[501, 502, 503].map((id) => `DELETE ${ENTRADAS}/${id}`)], falha);
    assert.match(primeira.saida, falha === 'DELETE 500' ? /FALHA: DKIM skymail não removido \(HTTP 500\)/ : /FALHA: DKIM skymail ainda responde depois do DELETE \(GET HTTP 200\)/);
    let dns = c.lerManifestoAtual().dominioExistente.dns;
    assert.equal(dns.dkimRemovido, undefined, falha);
    assert.equal(dns.criadas.find((entrada) => entrada.passo === 'dkim').removida, undefined, falha);
    assert.ok(c.servidor.dns.entradas.has('504'), falha);
    // Parte já desfeita: dns-setup manda recomeçar.
    assert.match((await c.rodar(['existing-domain', 'dns-setup', c.confirmar])).erro.message, /rode existing-domain dns-baseline para recomeçar/, falha);

    ativa = false;
    if (falha === 'GET 200') c.servidor.dns.dkim = true;
    const segunda = await c.rodar(['existing-domain', 'cleanup']);
    assert.equal(segunda.codigo, 0, segunda.saida);
    dns = c.lerManifestoAtual().dominioExistente.dns;
    assert.equal(dns.criadas.find((entrada) => entrada.passo === 'dkim').removida.status, 'ausente', falha);
    assert.equal(dns.dkimRemovido.status, 200, falha);
  }
});

test('DNS (7): SPF recusado com o TXT v=spf1 já vindo das entradas padrão fica dispensado e segue; outra recusa confere a zona e para', async (t) => {
  const comSpf = servidorDns({
    desvio: ({ metodo, caminho, dns }) => {
      if (metodo === 'POST' && caminho === DEFAULT) {
        dns.entradas.set('501', { id: 501, name: DOMINIO_EX, type: 'MX', value: 'mx.skymail.net.br', priority: 10, ttl: 3600 });
        dns.entradas.set('502', { id: 502, name: DOMINIO_EX, type: 'TXT', value: 'v=spf1 include:spf.skymail.net.br ~all', ttl: 3600 });
        dns.proximo = 503;
        return respostaJson(201, { success: true, data: [{ id: 501 }, { id: 502 }] });
      }
      if (metodo === 'POST' && caminho === SPF) return respostaJson(400, { success: false, message: 'Registration error' });
      return null;
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: comSpf });
  await c.rodar(['existing-domain', 'dns-baseline']);
  const { codigo, saida } = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
  assert.equal(codigo, 0, saida);
  assert.match(saida, /spf: recusado \(HTTP 400\), dispensado/);
  assert.deepEqual(c.escritas().map(rota), POSTS_DNS);
  const dns = c.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual([dns.passos.spf.estado, dns.passos.dkim.estado], ['dispensado', 'done']);

  const meio = servidorDns({
    desvio: ({ metodo, caminho, dns }) => {
      if (metodo !== 'POST' || caminho !== SPF) return null;
      dns.entradas.set('601', { id: 601, name: DOMINIO_EX, type: 'TXT', value: 'v=spf1 -all', ttl: 3600 });
      return respostaJson(400, { success: false, message: 'Registration error' });
    },
  });
  const d = cenario(t, { manifesto: manifestoPronto(), servidor: meio });
  await d.rodar(['existing-domain', 'dns-baseline']);
  const recusa = await d.rodar(['existing-domain', 'dns-setup', d.confirmar]);
  assert.equal(recusa.codigo, 1, recusa.saida);
  assert.match(recusa.saida, /spf: recusado \(HTTP 400\) Registration error; entradas novas: 601 TXT citflow\.com\.br; nada mais é feito/);
  assert.deepEqual(d.escritas().map(rota), POSTS_DNS.slice(0, 2));
  const registro = d.lerManifestoAtual().dominioExistente.dns;
  assert.deepEqual([registro.passos.spf.estado, registro.criadas.map((entrada) => entrada.id)], ['refused', ['501', '502', '601']]);
  assert.match((await d.rodar(['existing-domain', 'dns-setup', d.confirmar])).erro.message, /passo spf recusado pela Skymail \(HTTP 400\)/);
  assert.equal(d.escritas().length, 2);
});

test('DNS (9, 13): POSTs sem reenvio em 429; período aberto da revenda maior depois do dns-setup → PARE (3); ilegível antes → nada é feito', async (t) => {
  let posts429 = 0;
  const limite = servidorDns({
    desvio: ({ metodo, caminho }) => {
      if (metodo === 'POST' && caminho === DEFAULT) {
        posts429++;
        return respostaJson(429, { success: false, message: 'limite' });
      }
      return null;
    },
  });
  const a = cenario(t, { manifesto: manifestoPronto(), servidor: limite });
  await a.rodar(['existing-domain', 'dns-baseline']);
  assert.equal((await a.rodar(['existing-domain', 'dns-setup', a.confirmar])).codigo, 1);
  assert.equal(posts429, 1);

  const cobra = servidorDns({
    desvio: ({ metodo, caminho, estado }) => {
      if (metodo === 'POST' && caminho === `${DKIM}/configuration`) estado.periodo.total += 5;
      return null;
    },
  });
  const c = cenario(t, { manifesto: manifestoPronto(), servidor: cobra });
  await c.rodar(['existing-domain', 'dns-baseline']);
  const { codigo, saida } = await c.rodar(['existing-domain', 'dns-setup', c.confirmar]);
  assert.equal(codigo, 3, saida);
  assert.match(saida, /PARE: período aberto da revenda 0 → 5 depois do dns-setup/);
  assert.deepEqual(c.lerManifestoAtual().dominioExistente.dns.cobranca.map((item) => [item.antes, item.depois]), [[0, 5]]);

  const ilegivel = servidorDns({
    desvio: ({ caminho }) => (caminho === `/cloud/usage/client/${REVENDA}/open-period-statement` ? respostaJson(500, { success: false }) : null),
  });
  const d = cenario(t, { manifesto: manifestoPronto(), servidor: ilegivel });
  await d.rodar(['existing-domain', 'dns-baseline']);
  assert.match((await d.rodar(['existing-domain', 'dns-setup', d.confirmar])).erro.message, /período aberto da revenda ilegível \(HTTP 500\); nada foi feito no DNS/);
  assert.equal(d.escritas().length, 0);
});

test('DNS: id de entrada hexadecimal de 32 caracteres (formato da API real) é aceito no DELETE só se estiver em dns.criadas', () => {
  const criada = 'a'.repeat(16) + '0123456789abcdef';
  const base = 'f'.repeat(32);
  const contexto = { dnsCriadas: [criada], dnsLinhaDeBase: [base] };
  verificarRequisicao('existing-domain cleanup', 'DELETE', `/dns/citflow.com.br/entry/${criada}`, null, contexto);
  assert.throws(() => verificarRequisicao('existing-domain cleanup', 'DELETE', `/dns/citflow.com.br/entry/${base}`, null, contexto), /linha de base/);
  assert.throws(() => verificarRequisicao('existing-domain cleanup', 'DELETE', `/dns/citflow.com.br/entry/${'b'.repeat(32)}`, null, contexto), /dns\.criadas/);
  for (const id of [criada.toUpperCase(), criada.slice(1), `${criada}0`, `${criada.slice(0, 31)}g`, `../${criada}`, `${criada}/`]) {
    assert.throws(() => verificarRequisicao('existing-domain cleanup', 'DELETE', `/dns/citflow.com.br/entry/${id}`, null, { dnsCriadas: [id], dnsLinhaDeBase: [] }), { name: 'ErroDeTrava' });
  }
  assert.throws(() => verificarRequisicao('existing-domain dns-setup', 'DELETE', `/dns/citflow.com.br/entry/${criada}`, null, contexto), { name: 'ErroDeTrava' });
});
