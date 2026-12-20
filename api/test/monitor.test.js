// CIT-96: monitor de disponibilidade (núcleo, regra das 2 checagens, percentual do mês, CLI ponta a ponta
// e imports restritos). Sem rede externa: servidor HTTP fake em 127.0.0.1 e Telegram mockado.
//
// CONTRATO (conforme a implementação commitada):
//  - alvo `{ nome, tipo, ambiente, url, urlSimulada }`; `agora` é função que devolve `Date`;
//  - `executarMonitor` devolve `{ estado, transicoes, resultados }`; estado `{ incidentes: { [nome]: { inicio, codigo, simulado } } }`;
//  - `calcularDisponibilidade(historico, { mes, agora, alvo })` devolve `99,50%`; histórico aceita `{ alvo, inicio, fim, simulado }`;
//  - `principal({ env, fetch, fetchTelegram, diretorioEstado, agora, intervaloMs, origens, stderr })` devolve o código de saída;
//    `origens` aponta cada alvo para o servidor fake; `estado.json` e `historico/AAAA-MM.jsonl` só são gravados em transição.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { montarTextoAlerta } from '../src/alertas/telegram.js';
import { calcularDisponibilidade, checarAlvo, executarMonitor } from '../src/monitor/disponibilidade.js';
import { principal } from '../src/cli/monitor.js';

const TAG = { tag: '@CIT-96' };
const MIN = 60_000;
const TOKEN = 'TOKEN-FICTICIO-96:AAAAbbbbCCCC';
const CHAT_ID = '-100987654321';
const CORPO_SECRETO = 'CORPO-SECRETO-96';

// ---------- contrato isolado em helpers ----------

const estadoVazio = () => ({ incidentes: {} });
const alvoApi = (base) => ({ nome: 'api-homologacao', tipo: 'api', ambiente: 'homologacao', url: `${base}/api/health`, urlSimulada: `${base}/api/inexistente-cit96` });
const alvoLanding = (base) => ({ nome: 'landing-homologacao', tipo: 'landing', ambiente: 'homologacao', url: `${base}/`, urlSimulada: `${base}/inexistente-cit96` });
const incidente = (alvo, inicio, fim, simulado = false) => ({ alvo, inicio, fim, simulado });
const percentual = (historico, { mes, agora, alvo = 'api-homologacao' }) =>
  calcularDisponibilidade(historico, { mes, agora: new Date(agora), alvo });

// ---------- apoio ----------

function relogio(inicioIso) {
  let t = Date.parse(inicioIso);
  return { agora: () => new Date(t), avancar: (minutos) => { t += minutos * MIN; } };
}

const respostaOk = () => new Response(JSON.stringify({ status: 'ok', banco: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
const resposta503 = () => new Response(JSON.stringify({ status: 'indisponivel', banco: 'indisponivel' }), { status: 503, headers: { 'content-type': 'application/json' } });

// fetch que responde em sequência (a última resposta se repete); conta as chamadas
function fetchEmSequencia(...fabricas) {
  let i = 0;
  const fn = async () => {
    const fabrica = fabricas[Math.min(i, fabricas.length - 1)];
    i += 1;
    return fabrica();
  };
  Object.defineProperty(fn, 'chamadas', { get: () => i });
  return fn;
}

function criarEnviados() {
  const enviados = [];
  return { enviados, enviarAlerta: async (dados) => { enviados.push(dados); } };
}

async function criarFake() {
  const rotas = new Map();
  const chamadas = [];
  const servidor = http.createServer((req, res) => {
    chamadas.push(req.url);
    const rota = rotas.get(req.url) ?? { status: 404, tipo: 'text/plain', corpo: 'nao encontrado' };
    if (rota.travar) return;
    res.writeHead(rota.status, { 'content-type': rota.tipo });
    res.end(rota.corpo);
  });
  await new Promise((resolve) => servidor.listen(0, '127.0.0.1', resolve));
  const { port } = servidor.address();
  let fechado = false;
  const fake = {
    url: `http://127.0.0.1:${port}`,
    rotas,
    chamadas,
    saudavel() {
      rotas.set('/api/health', { status: 200, tipo: 'application/json', corpo: '{"status":"ok","banco":"ok"}' });
      rotas.set('/', { status: 200, tipo: 'text/html; charset=utf-8', corpo: '<!doctype html><title>CITMail</title>' });
    },
    definir(caminho, rota) { rotas.set(caminho, rota); },
    async fechar() {
      if (fechado) return;
      fechado = true;
      servidor.closeAllConnections();
      await new Promise((resolve) => servidor.close(resolve));
    },
  };
  return fake;
}

// fetch da CLI: só conta as chamadas (as origens já apontam para o fake)
function fetchParaFake(_fake, contador = { n: 0 }) {
  const fn = (url, init) => {
    contador.n += 1;
    return fetch(url, init);
  };
  fn.contador = contador;
  return fn;
}

function criarTelegramFalso({ status = 200, erro } = {}) {
  const chamadas = [];
  const fn = async (url, init) => {
    chamadas.push({ url: String(url), corpo: JSON.parse(init.body) });
    if (erro) throw erro;
    return new Response('{"ok":true}', { status });
  };
  return { fetch: fn, chamadas, textos: () => chamadas.map((c) => c.corpo.text) };
}

function capturarStderr(fn) {
  const partes = [];
  const stderr = { write: (texto) => { partes.push(String(texto)); return true; } };
  return fn(stderr).then((resultado) => ({ resultado, stderr: partes.join('') }));
}

let dir;
let fake;
let contadorDirs = 0;

async function novoDir() {
  contadorDirs += 1;
  return mkdtemp(join(tmpdir(), `cit96-${contadorDirs}-`));
}

before(async () => {
  dir = await novoDir();
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await fake?.fechar();
  fake = await criarFake();
  fake.saudavel();
  await rm(dir, { recursive: true, force: true });
  dir = await novoDir();
});

after(async () => {
  await fake?.fechar();
});

async function lerOuNulo(caminho) {
  try {
    return await readFile(caminho, 'utf8');
  } catch (erro) {
    if (erro.code === 'ENOENT') return null;
    throw erro;
  }
}

async function linhasDoHistorico(mes = '2026-12') {
  const texto = await lerOuNulo(join(dir, 'historico', `${mes}.jsonl`));
  return texto ? texto.split('\n').filter((l) => l.trim() !== '') : [];
}

const ORIGENS_FAKE = () => Object.fromEntries(
  ['api-homologacao', 'landing-homologacao', 'api-producao', 'landing-producao'].map((n) => [n, fake.url]),
);

// roda a CLI uma vez; `resumo` é o arquivo de GITHUB_STEP_SUMMARY desta execução
async function rodarCli({ agora, env = {}, telegram, fetchAlvos, nomeResumo = 'resumo.md' }) {
  const resumo = join(dir, nomeResumo);
  const { resultado, stderr } = await capturarStderr((stderr) => principal({
    env: {
      MONITOR_ALVOS: 'api-homologacao',
      TELEGRAM_BOT_TOKEN: TOKEN,
      TELEGRAM_CHAT_ID: CHAT_ID,
      GITHUB_STEP_SUMMARY: resumo,
      ...env,
    },
    fetch: fetchAlvos ?? fetchParaFake(fake),
    fetchTelegram: telegram.fetch,
    diretorioEstado: dir,
    agora: agora.agora ?? agora,
    intervaloMs: 0,
    origens: ORIGENS_FAKE(),
    stderr,
  }));
  return { codigo: resultado, stderr, resumo: await lerOuNulo(resumo) };
}

// ---------- CA1: alerta só após 2 checagens seguidas ----------

for (const [nome, codigo, criarFetch] of [
  ['porta fechada', 'rede', () => async () => { throw new TypeError('fetch failed'); }],
  ['resposta 503', 'http_503', () => fetchEmSequencia(resposta503)],
  ['health com banco indisponivel', 'corpo_invalido', () => fetchEmSequencia(() => new Response('{"status":"ok","banco":"indisponivel"}', { status: 200, headers: { 'content-type': 'application/json' } }))],
  ['timeout', 'timeout', () => async () => { throw new DOMException('limite', 'TimeoutError'); }],
]) {
  test(`CA1: ${nome} gera exatamente 1 alerta depois da 2ª checagem com falha (codigo=${codigo})`, TAG, async () => {
    const { enviados, enviarAlerta } = criarEnviados();
    await executarMonitor({
      alvos: [alvoApi(fake.url)], fetch: criarFetch(), enviarAlerta, estado: estadoVazio(),
      agora: relogio('2026-12-15T12:00:00Z').agora, intervaloMs: 0,
    });
    assert.equal(enviados.length, 1);
    assert.equal(enviados[0].tipo, 'disponibilidade');
    assert.equal(enviados[0].estado, 'fora');
    assert.equal(enviados[0].codigo, codigo);
    assert.equal(enviados[0].alvo, 'api');
    assert.equal(enviados[0].ambiente, 'homologacao');
    assert.equal(enviados[0].minutos, 0);
  });
}

test('CA1: o texto do alerta de porta fechada é o padronizado do ADR 0011', TAG, async () => {
  const { enviados, enviarAlerta } = criarEnviados();
  await executarMonitor({
    alvos: [alvoApi(fake.url)], fetch: async () => { throw new TypeError('fetch failed'); }, enviarAlerta,
    estado: estadoVazio(), agora: relogio('2026-12-15T12:00:00Z').agora, intervaloMs: 0,
  });
  assert.equal(montarTextoAlerta(enviados[0]), 'Disponibilidade: alvo=api ambiente=homologacao estado=fora codigo=rede minutos=0');
});

test('CA1: alvo fora faz exatamente 2 checagens antes de alertar', TAG, async () => {
  const { enviarAlerta } = criarEnviados();
  fake.definir('/api/health', { status: 503, tipo: 'application/json', corpo: '{"status":"indisponivel","banco":"indisponivel"}' });
  await executarMonitor({
    alvos: [alvoApi(fake.url)], fetch, enviarAlerta, estado: estadoVazio(),
    agora: relogio('2026-12-15T12:00:00Z').agora, intervaloMs: 0,
  });
  assert.equal(fake.chamadas.filter((c) => c === '/api/health').length, 2);
});

test('CA1: uma falha seguida de sucesso não gera alerta', TAG, async () => {
  const { enviados, enviarAlerta } = criarEnviados();
  const fetchFalhaDepoisOk = fetchEmSequencia(resposta503, respostaOk);
  await executarMonitor({
    alvos: [alvoApi(fake.url)], fetch: fetchFalhaDepoisOk, enviarAlerta, estado: estadoVazio(),
    agora: relogio('2026-12-15T12:00:00Z').agora, intervaloMs: 0,
  });
  assert.equal(enviados.length, 0);
  assert.equal(fetchFalhaDepoisOk.chamadas, 2);
});

test('CA1: falha de rede seguida de sucesso também não gera alerta', TAG, async () => {
  const { enviados, enviarAlerta } = criarEnviados();
  let n = 0;
  const fetchOscilante = async () => {
    n += 1;
    if (n === 1) throw new TypeError('fetch failed');
    return respostaOk();
  };
  await executarMonitor({
    alvos: [alvoApi(fake.url)], fetch: fetchOscilante, enviarAlerta, estado: estadoVazio(),
    agora: relogio('2026-12-15T12:00:00Z').agora, intervaloMs: 0,
  });
  assert.equal(enviados.length, 0);
});

test('CA1: alvo no ar faz uma checagem só e não alerta', TAG, async () => {
  const { enviados, enviarAlerta } = criarEnviados();
  const fetchOk = fetchEmSequencia(respostaOk);
  await executarMonitor({
    alvos: [alvoApi(fake.url)], fetch: fetchOk, enviarAlerta, estado: estadoVazio(),
    agora: relogio('2026-12-15T12:00:00Z').agora, intervaloMs: 0,
  });
  assert.equal(enviados.length, 0);
  assert.equal(fetchOk.chamadas, 1);
});

// checarAlvo

test('CA1: checarAlvo da API aceita 200 com status e banco ok', TAG, async () => {
  const r = await checarAlvo(alvoApi(fake.url), { fetch, timeoutMs: 1000 });
  assert.equal(r.ok, true);
});

test('CA1: checarAlvo da API com 200 e corpo que não é JSON devolve corpo_invalido', TAG, async () => {
  fake.definir('/api/health', { status: 200, tipo: 'text/plain', corpo: 'ok' });
  const r = await checarAlvo(alvoApi(fake.url), { fetch, timeoutMs: 1000 });
  assert.deepEqual({ ok: r.ok, codigo: r.codigo }, { ok: false, codigo: 'corpo_invalido' });
});

test('CA1: checarAlvo da API com status diferente de ok devolve corpo_invalido', TAG, async () => {
  fake.definir('/api/health', { status: 200, tipo: 'application/json', corpo: '{"status":"indisponivel","banco":"ok"}' });
  const r = await checarAlvo(alvoApi(fake.url), { fetch, timeoutMs: 1000 });
  assert.deepEqual({ ok: r.ok, codigo: r.codigo }, { ok: false, codigo: 'corpo_invalido' });
});

test('CA1: checarAlvo devolve http_<status> para resposta fora de 200', TAG, async () => {
  fake.definir('/api/health', { status: 502, tipo: 'text/plain', corpo: 'bad gateway' });
  const r = await checarAlvo(alvoApi(fake.url), { fetch, timeoutMs: 1000 });
  assert.deepEqual({ ok: r.ok, codigo: r.codigo }, { ok: false, codigo: 'http_502' });
});

test('CA1: checarAlvo da landing aceita 200 com content-type HTML', TAG, async () => {
  const r = await checarAlvo(alvoLanding(fake.url), { fetch, timeoutMs: 1000 });
  assert.equal(r.ok, true);
});

test('CA1: checarAlvo da landing com 200 e content-type que não é HTML devolve corpo_invalido', TAG, async () => {
  fake.definir('/', { status: 200, tipo: 'application/json', corpo: '{}' });
  const r = await checarAlvo(alvoLanding(fake.url), { fetch, timeoutMs: 1000 });
  assert.deepEqual({ ok: r.ok, codigo: r.codigo }, { ok: false, codigo: 'corpo_invalido' });
});

test('CA1: checarAlvo da landing com 404 devolve http_404', TAG, async () => {
  fake.definir('/', { status: 404, tipo: 'text/html', corpo: '<h1>404</h1>' });
  const r = await checarAlvo(alvoLanding(fake.url), { fetch, timeoutMs: 1000 });
  assert.deepEqual({ ok: r.ok, codigo: r.codigo }, { ok: false, codigo: 'http_404' });
});

test('CA1: checarAlvo devolve timeout quando o servidor não responde dentro do limite', TAG, async () => {
  fake.definir('/api/health', { travar: true });
  const r = await checarAlvo(alvoApi(fake.url), { fetch, timeoutMs: 100 });
  assert.deepEqual({ ok: r.ok, codigo: r.codigo }, { ok: false, codigo: 'timeout' });
});

test('CA1: checarAlvo devolve rede quando a porta está fechada', TAG, async () => {
  const alvo = alvoApi(fake.url);
  await fake.fechar();
  const r = await checarAlvo(alvo, { fetch, timeoutMs: 1000 });
  assert.deepEqual({ ok: r.ok, codigo: r.codigo }, { ok: false, codigo: 'rede' });
});

// ---------- CA2: sem alerta repetido; normalização avisada ----------

test('CA2: incidente aberto com o alvo ainda fora não chama o Telegram de novo', TAG, async () => {
  const { enviados, enviarAlerta } = criarEnviados();
  const rel = relogio('2026-12-15T12:00:00Z');
  const base = { alvos: [alvoApi(fake.url)], fetch: async () => resposta503(), enviarAlerta, agora: rel.agora, intervaloMs: 0 };
  const primeira = await executarMonitor({ ...base, estado: estadoVazio() });
  assert.equal(enviados.length, 1);
  rel.avancar(5);
  const segunda = await executarMonitor({ ...base, estado: primeira.estado });
  rel.avancar(5);
  await executarMonitor({ ...base, estado: segunda.estado });
  assert.equal(enviados.length, 1);
});

test('CA2: a 1ª execução com o alvo de volta alerta uma vez, com estado=normalizado e a duração em minutos', TAG, async () => {
  const { enviados, enviarAlerta } = criarEnviados();
  const rel = relogio('2026-12-15T12:00:00Z');
  const comum = { alvos: [alvoApi(fake.url)], enviarAlerta, agora: rel.agora, intervaloMs: 0 };
  const fora = await executarMonitor({ ...comum, fetch: async () => resposta503(), estado: estadoVazio() });
  rel.avancar(5);
  const aindaFora = await executarMonitor({ ...comum, fetch: async () => resposta503(), estado: fora.estado });
  rel.avancar(12);
  await executarMonitor({ ...comum, fetch: async () => respostaOk(), estado: aindaFora.estado });
  assert.equal(enviados.length, 2);
  assert.equal(enviados[1].estado, 'normalizado');
  assert.equal(enviados[1].minutos, 17);
  assert.equal(enviados[1].alvo, 'api');
  assert.equal(enviados[1].ambiente, 'homologacao');
});

test('CA2: depois da normalização, nova execução com o alvo no ar não alerta', TAG, async () => {
  const { enviados, enviarAlerta } = criarEnviados();
  const rel = relogio('2026-12-15T12:00:00Z');
  const comum = { alvos: [alvoApi(fake.url)], enviarAlerta, agora: rel.agora, intervaloMs: 0 };
  const fora = await executarMonitor({ ...comum, fetch: async () => resposta503(), estado: estadoVazio() });
  rel.avancar(5);
  const volta = await executarMonitor({ ...comum, fetch: async () => respostaOk(), estado: fora.estado });
  rel.avancar(5);
  await executarMonitor({ ...comum, fetch: async () => respostaOk(), estado: volta.estado });
  assert.equal(enviados.length, 2);
});

test('CA2: um alvo que cai não alerta pelo outro que segue no ar', TAG, async () => {
  const { enviados, enviarAlerta } = criarEnviados();
  fake.definir('/api/health', { status: 503, tipo: 'application/json', corpo: '{}' });
  await executarMonitor({
    alvos: [alvoApi(fake.url), alvoLanding(fake.url)], fetch, enviarAlerta, estado: estadoVazio(),
    agora: relogio('2026-12-15T12:00:00Z').agora, intervaloMs: 0,
  });
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].alvo, 'api');
});

test('CA2: pela CLI, o incidente aberto some do estado e o histórico ganha a linha de normalização', TAG, async () => {
  const telegram = criarTelegramFalso();
  const rel = relogio('2026-12-15T12:00:00Z');
  fake.definir('/api/health', { status: 503, tipo: 'application/json', corpo: '{}' });

  const r1 = await rodarCli({ agora: rel, telegram });
  assert.equal(r1.codigo, 1);
  assert.equal(telegram.chamadas.length, 1);
  assert.equal((await linhasDoHistorico()).length, 1);

  rel.avancar(5);
  const r2 = await rodarCli({ agora: rel, telegram });
  assert.equal(r2.codigo, 1);
  assert.equal(telegram.chamadas.length, 1);
  assert.equal((await linhasDoHistorico()).length, 1);

  rel.avancar(12);
  fake.saudavel();
  const r3 = await rodarCli({ agora: rel, telegram });
  assert.equal(r3.codigo, 0);
  assert.equal(telegram.chamadas.length, 2);
  assert.equal(telegram.textos()[1], 'Disponibilidade: alvo=api ambiente=homologacao estado=normalizado codigo=http_503 minutos=17');
  assert.equal((await linhasDoHistorico()).length, 2);
  const estado = await readFile(join(dir, 'estado.json'), 'utf8');
  assert.ok(!estado.includes('api-homologacao'), estado);
});

// ---------- CA3: percentual do mês ----------

const FIM_DEZ = '2027-01-01T00:00:00.000Z';

test('CA3: 223 min de queda em dezembro de 2026 (44.640 min) dão 99,50%', TAG, () => {
  const historico = [incidente('api-homologacao', '2026-12-10T08:00:00Z', '2026-12-10T11:43:00Z')];
  assert.equal(percentual(historico, { mes: '2026-12', agora: FIM_DEZ }), '99,50%');
});

test('CA3: sem incidentes o mês fecha em 100,00%', TAG, () => {
  assert.equal(percentual([], { mes: '2026-12', agora: FIM_DEZ }), '100,00%');
});

test('CA3: incidente aberto conta até agora', TAG, () => {
  const agora = '2026-12-31T23:59:59.999Z';
  const inicio = new Date(Date.parse(agora) - 223 * MIN).toISOString();
  assert.equal(percentual([incidente('api-homologacao', inicio, null)], { mes: '2026-12', agora }), '99,50%');
});

test('CA3: incidente que cruza a virada de novembro para dezembro conta só a parte de dezembro', TAG, () => {
  const historico = [incidente('api-homologacao', '2026-11-30T23:00:00Z', '2026-12-01T03:43:00Z')];
  assert.equal(percentual(historico, { mes: '2026-12', agora: FIM_DEZ }), '99,50%');
});

test('CA3: incidente que cruza a virada de dezembro para janeiro conta só a parte de dezembro', TAG, () => {
  const historico = [incidente('api-homologacao', '2026-12-31T20:17:00Z', '2027-01-01T03:00:00Z')];
  assert.equal(percentual(historico, { mes: '2026-12', agora: FIM_DEZ }), '99,50%');
});

test('CA3: incidente simulado de 60 min, somado aos 223 min, mantém 99,50%', TAG, () => {
  const historico = [
    incidente('api-homologacao', '2026-12-10T08:00:00Z', '2026-12-10T11:43:00Z'),
    incidente('api-homologacao', '2026-12-12T08:00:00Z', '2026-12-12T09:00:00Z', true),
  ];
  assert.equal(percentual(historico, { mes: '2026-12', agora: FIM_DEZ }), '99,50%');
});

test('CA3: simulado: true só no registro normalizado também deixa o incidente de fora', TAG, () => {
  const historico = [
    { alvo: 'api-homologacao', evento: 'fora', em: '2026-12-12T08:00:00Z', codigo: 'http_404' },
    { alvo: 'api-homologacao', evento: 'normalizado', em: '2026-12-12T09:00:00Z', simulado: true },
  ];
  assert.equal(percentual(historico, { mes: '2026-12', agora: FIM_DEZ }), '100,00%');
});

test('CA3: só incidente simulado mantém 100,00%', TAG, () => {
  const historico = [incidente('api-homologacao', '2026-12-12T08:00:00Z', '2026-12-12T09:00:00Z', true)];
  assert.equal(percentual(historico, { mes: '2026-12', agora: FIM_DEZ }), '100,00%');
});

test('CA3: incidente de outro alvo não entra no percentual do alvo pedido', TAG, () => {
  const historico = [incidente('landing-homologacao', '2026-12-10T08:00:00Z', '2026-12-10T11:43:00Z')];
  assert.equal(percentual(historico, { mes: '2026-12', agora: FIM_DEZ }), '100,00%');
});

test('CA3: o resumo da execução traz a linha | api-homologacao | 99,50% |', TAG, async () => {
  const telegram = criarTelegramFalso();
  const rel = relogio('2026-12-10T00:00:00Z');
  fake.definir('/api/health', { status: 503, tipo: 'application/json', corpo: '{}' });
  await rodarCli({ agora: rel, telegram, nomeResumo: 'resumo-1.md' });
  rel.avancar(223);
  fake.saudavel();
  await rodarCli({ agora: rel, telegram, nomeResumo: 'resumo-2.md' });
  const fimDoMes = relogio('2026-12-31T23:59:59.999Z');
  const r3 = await rodarCli({ agora: fimDoMes, telegram, nomeResumo: 'resumo-3.md' });
  assert.equal(r3.codigo, 0);
  assert.ok(r3.resumo.includes('| api-homologacao | 99,50% |'), r3.resumo);
});

// ---------- CA4: queda simulada local, ponta a ponta ----------

test('CA4: com o fake no ar, a CLI não alerta e sai 0', TAG, async () => {
  const telegram = criarTelegramFalso();
  const r = await rodarCli({ agora: relogio('2026-12-15T12:00:00Z'), telegram });
  assert.equal(r.codigo, 0);
  assert.equal(telegram.chamadas.length, 0);
  assert.equal((await linhasDoHistorico()).length, 0);
});

test('CA4: com o fake fechado, 2 checagens com codigo=rede, 1 alerta, saída 1, incidente no estado e 1 linha no histórico', TAG, async () => {
  const telegram = criarTelegramFalso();
  const rel = relogio('2026-12-15T12:00:00Z');
  const primeira = await rodarCli({ agora: rel, telegram });
  assert.equal(primeira.codigo, 0);
  assert.equal(telegram.chamadas.length, 0);

  await fake.fechar();
  rel.avancar(5);
  const contador = { n: 0 };
  const segunda = await rodarCli({ agora: rel, telegram, fetchAlvos: fetchParaFake(fake, contador) });

  assert.equal(segunda.codigo, 1);
  assert.equal(contador.n, 2);
  assert.deepEqual(telegram.textos(), ['Disponibilidade: alvo=api ambiente=homologacao estado=fora codigo=rede minutos=0']);
  const estado = await readFile(join(dir, 'estado.json'), 'utf8');
  assert.ok(estado.includes('api-homologacao'), estado);
  assert.ok(!/"simulado":\s*true/.test(estado), estado);
  const linhas = await linhasDoHistorico();
  assert.equal(linhas.length, 1);
  assert.ok(linhas[0].includes('api-homologacao'), linhas[0]);
});

test('CA4: a landing simulada responde 404 no caminho trocado, alerta com http_404 (simulado) e grava simulado: true', TAG, async () => {
  const telegram = criarTelegramFalso();
  const r = await rodarCli({
    agora: relogio('2026-12-15T12:00:00Z'), telegram,
    env: { MONITOR_ALVOS: 'landing-homologacao', MONITOR_SIMULAR_ALVO: 'landing-homologacao' },
  });
  assert.equal(r.codigo, 1);
  assert.deepEqual(telegram.textos(), ['Disponibilidade: alvo=landing ambiente=homologacao estado=fora codigo=http_404 minutos=0 (simulado)']);
  assert.ok(fake.chamadas.includes('/inexistente-cit96'), fake.chamadas.join(','));
  assert.ok(!fake.chamadas.includes('/'), fake.chamadas.join(','));
  const estado = await readFile(join(dir, 'estado.json'), 'utf8');
  assert.match(estado, /"simulado":\s*true/);
  assert.equal((await linhasDoHistorico()).length, 1);
});

test('CA4: a API simulada troca o caminho para /api/inexistente-cit96', TAG, async () => {
  const telegram = criarTelegramFalso();
  const r = await rodarCli({
    agora: relogio('2026-12-15T12:00:00Z'), telegram,
    env: { MONITOR_ALVOS: 'api-homologacao', MONITOR_SIMULAR_ALVO: 'api-homologacao' },
  });
  assert.equal(r.codigo, 1);
  assert.ok(fake.chamadas.includes('/api/inexistente-cit96'), fake.chamadas.join(','));
  assert.ok(!fake.chamadas.includes('/api/health'), fake.chamadas.join(','));
  assert.ok(telegram.textos()[0].endsWith('(simulado)'), telegram.textos()[0]);
});

test('CA4: simular só um alvo deixa o outro alvo habilitado checado normalmente', TAG, async () => {
  const telegram = criarTelegramFalso();
  const r = await rodarCli({
    agora: relogio('2026-12-15T12:00:00Z'), telegram,
    env: { MONITOR_ALVOS: 'api-homologacao,landing-homologacao', MONITOR_SIMULAR_ALVO: 'landing-homologacao' },
  });
  assert.equal(r.codigo, 1);
  assert.ok(fake.chamadas.includes('/api/health'), fake.chamadas.join(','));
  assert.equal(telegram.chamadas.length, 1);
  assert.match(telegram.textos()[0], /alvo=landing /);
});

test('CA4: MONITOR_SIMULAR_ALVO vazio não simula nada', TAG, async () => {
  const telegram = criarTelegramFalso();
  const r = await rodarCli({ agora: relogio('2026-12-15T12:00:00Z'), telegram, env: { MONITOR_SIMULAR_ALVO: '' } });
  assert.equal(r.codigo, 0);
  assert.equal(telegram.chamadas.length, 0);
});

for (const [nome, simular] of [['alvo não habilitado', 'landing-producao'], ['alvo desconhecido', 'servidor-x']]) {
  test(`CA4: MONITOR_SIMULAR_ALVO com ${nome} sai 2 sem checar nem alertar`, TAG, async () => {
    const telegram = criarTelegramFalso();
    const contador = { n: 0 };
    const r = await rodarCli({
      agora: relogio('2026-12-15T12:00:00Z'), telegram, fetchAlvos: fetchParaFake(fake, contador),
      env: { MONITOR_ALVOS: 'api-homologacao', MONITOR_SIMULAR_ALVO: simular },
    });
    assert.equal(r.codigo, 2);
    assert.equal(contador.n, 0);
    assert.equal(telegram.chamadas.length, 0);
  });
}

// ---------- CA5: sem segredo, dado sensível nem dependência instalada ----------

for (const [nome, opcoes] of [
  ['Telegram responde 200', {}],
  ['Telegram responde 500', { status: 500 }],
  ['Telegram falha na rede com o token na mensagem do erro', { erro: new TypeError(`fetch failed https://api.telegram.org/bot${TOKEN}/sendMessage ${CHAT_ID}`) }],
]) {
  test(`CA5: com ${nome}, token, chat id, URL do Telegram e corpo da resposta ficam fora de log, resumo, estado e histórico`, TAG, async () => {
    const telegram = criarTelegramFalso(opcoes);
    fake.definir('/api/health', { status: 503, tipo: 'text/plain', corpo: CORPO_SECRETO });
    const r = await rodarCli({ agora: relogio('2026-12-15T12:00:00Z'), telegram });
    assert.equal(r.codigo, 1);
    assert.equal(telegram.chamadas.length, 1);

    const arquivos = [];
    for (const nome of await readdir(dir, { recursive: true })) {
      const conteudo = await lerOuNulo(join(dir, nome)).catch(() => null);
      if (conteudo) arquivos.push(conteudo);
    }
    const tudo = [r.stderr, r.resumo ?? '', ...arquivos].join('\n');
    assert.ok(tudo.includes('api-homologacao'), 'sanidade: o estado/resumo deveria citar o alvo');
    for (const proibido of [TOKEN, CHAT_ID, 'api.telegram.org', CORPO_SECRETO]) {
      assert.ok(!tudo.includes(proibido), `vazou ${proibido}`);
    }
  });
}

test('CA5: o texto do alerta não traz a URL do alvo nem o corpo da resposta', TAG, async () => {
  const telegram = criarTelegramFalso();
  fake.definir('/api/health', { status: 503, tipo: 'text/plain', corpo: CORPO_SECRETO });
  await rodarCli({ agora: relogio('2026-12-15T12:00:00Z'), telegram });
  const [texto] = telegram.textos();
  assert.ok(!texto.includes(CORPO_SECRETO), texto);
  assert.ok(!/https?:|127\.0\.0\.1|citmail\.com\.br/.test(texto), texto);
});

test('CA5: MONITOR_ALVOS com nome desconhecido sai 2 sem checar nada nem alertar', TAG, async () => {
  const telegram = criarTelegramFalso();
  const contador = { n: 0 };
  const r = await rodarCli({
    agora: relogio('2026-12-15T12:00:00Z'), telegram, fetchAlvos: fetchParaFake(fake, contador),
    env: { MONITOR_ALVOS: 'api-homologacao,servidor-x' },
  });
  assert.equal(r.codigo, 2);
  assert.equal(contador.n, 0);
  assert.equal(telegram.chamadas.length, 0);
});

test('CA5: MONITOR_ALVOS com URL livre sai 2 sem checar nada', TAG, async () => {
  const telegram = criarTelegramFalso();
  const contador = { n: 0 };
  const r = await rodarCli({
    agora: relogio('2026-12-15T12:00:00Z'), telegram, fetchAlvos: fetchParaFake(fake, contador),
    env: { MONITOR_ALVOS: 'https://exemplo.test/health' },
  });
  assert.equal(r.codigo, 2);
  assert.equal(contador.n, 0);
});

// imports restritos (leitura textual dos arquivos-fonte)

async function importsDe(caminhoRelativo) {
  const fonte = await readFile(fileURLToPath(new URL(caminhoRelativo, import.meta.url)), 'utf8');
  const semComentarios = fonte.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*')).join('\n');
  const especificadores = new Set();
  for (const re of [/\bfrom\s+['"]([^'"]+)['"]/g, /\bimport\s+['"]([^'"]+)['"]/g, /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g, /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g]) {
    for (const m of semComentarios.matchAll(re)) especificadores.add(m[1]);
  }
  return [...especificadores].sort();
}

test('CA5: o núcleo do monitor importa só módulos node:', TAG, async () => {
  const imports = await importsDe('../src/monitor/disponibilidade.js');
  assert.deepEqual(imports.filter((i) => !i.startsWith('node:')), []);
});

test('CA5: a CLI importa só node:, ../alertas/telegram.js, ../monitor/disponibilidade.js e ./principal.js', TAG, async () => {
  const imports = await importsDe('../src/cli/monitor.js');
  const permitidos = new Set(['../alertas/telegram.js', '../monitor/disponibilidade.js', './principal.js']);
  assert.deepEqual(imports.filter((i) => !i.startsWith('node:') && !permitidos.has(i)), []);
  assert.ok(imports.includes('../alertas/telegram.js'), 'a CLI deve reaproveitar criarEnvioTelegram');
  // CIT-491: a guarda de módulo principal também roda sem `npm ci`.
  assert.deepEqual((await importsDe('../src/cli/principal.js')).filter((i) => !i.startsWith('node:')), []);
});

for (const proibido of ['log.js', 'config.js', 'pino']) {
  test(`CA5: nem a CLI nem o núcleo importam ${proibido}`, TAG, async () => {
    for (const arquivo of ['../src/cli/monitor.js', '../src/monitor/disponibilidade.js']) {
      const imports = await importsDe(arquivo);
      assert.ok(!imports.some((i) => i.includes(proibido)), `${arquivo} importa ${proibido}`);
    }
  });
}

test('CA5: o telegram.js, que a CLI reaproveita, também só importa módulos node:', TAG, async () => {
  const imports = await importsDe('../src/alertas/telegram.js');
  assert.deepEqual(imports.filter((i) => !i.startsWith('node:')), []);
});

// ---------- alerta que falha: o estado não avança e a próxima execução tenta de novo ----------

test('CA2: se o alerta de queda falha, o incidente não é aberto e a próxima execução alerta de novo', TAG, async () => {
  const rel = relogio('2026-12-15T12:00:00Z');
  const comum = { alvos: [alvoApi(fake.url)], fetch: async () => resposta503(), agora: rel.agora, intervaloMs: 0 };
  const primeira = await executarMonitor({ ...comum, estado: estadoVazio(), enviarAlerta: async () => { throw new Error('telegram fora'); } });
  assert.equal(primeira.transicoes[0].alertaFalhou, true);
  assert.deepEqual(primeira.estado.incidentes, {});
  const { enviados, enviarAlerta } = criarEnviados();
  rel.avancar(5);
  await executarMonitor({ ...comum, estado: primeira.estado, enviarAlerta });
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].estado, 'fora');
});

test('CA4: com o Telegram fora, a CLI sai 1 e não grava estado nem histórico', TAG, async () => {
  const telegram = criarTelegramFalso({ status: 500 });
  fake.definir('/api/health', { status: 503, tipo: 'application/json', corpo: '{}' });
  const r = await rodarCli({ agora: relogio('2026-12-15T12:00:00Z'), telegram });
  assert.equal(r.codigo, 1);
  assert.equal(await lerOuNulo(join(dir, 'estado.json')), null);
  assert.equal((await linhasDoHistorico()).length, 0);
});

test('CA4: executarMonitor com simular troca a URL do alvo e marca o incidente como simulado', TAG, async () => {
  const { enviados, enviarAlerta } = criarEnviados();
  const r = await executarMonitor({
    alvos: [alvoLanding(fake.url)], fetch, enviarAlerta, estado: estadoVazio(), simular: 'landing-homologacao',
    agora: relogio('2026-12-15T12:00:00Z').agora, intervaloMs: 0,
  });
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].simulado, true);
  assert.equal(enviados[0].codigo, 'http_404');
  assert.equal(r.estado.incidentes['landing-homologacao'].simulado, true);
});

test('CA4: a CLI sem transição não grava estado.json nem histórico', TAG, async () => {
  const telegram = criarTelegramFalso();
  await rodarCli({ agora: relogio('2026-12-15T12:00:00Z'), telegram });
  assert.equal(await lerOuNulo(join(dir, 'estado.json')), null);
  assert.deepEqual(await readdir(dir), ['resumo.md']);
});
