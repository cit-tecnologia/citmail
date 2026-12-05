// CIT-233: limite de taxa por IP em POST /api/pedidos (regra `pedido` do limitador do painel, ADR 0013
// item 4 e ADR 0014 decisão 7). Limitador real sobre o Redis de teste com prefixo único POR TESTE; banco
// temporário migrado e stub HTTP local do Asaas (`stub-asaas.js`) como espião de chamadas. O IP do cliente
// chega em `x-forwarded-for` com `remoteAddress` 127.0.0.1 (caminho real atrás do proxy). Só dados
// fictícios; IPs de documentação (203.0.113.0/24, 2001:db8::/32).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createHmac } from 'node:crypto';
import { Pool } from 'pg';
import { construirApp } from '../src/app.js';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { criarConexaoProdutor } from '../src/fila/conexao.js';
import { criarLimitador, normalizarIp } from '../src/limite/limitador.js';
import { calcularOrcamento } from '../src/precos/servico.js';
import { VERSAO } from '../src/precos/tabela.js';
import { tipoPessoa } from '../src/pedidos/documento.js';
import { VERSAO_PRIVACIDADE, VERSAO_TERMOS } from '../src/pedidos/aceite.js';
import {
  aplicarMigracoes, criarBancoTemporario, criarCapturaDeLog, criarConfigTeste, removerBancoTemporario,
  SEGREDO_LIMITE_TESTE, urlRedisTeste,
} from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';

const CHAVE_API = 'CHAVE-FICTICIA-ASAAS';
const AGORA = new Date('2026-11-30T23:30:00-03:00');
const IP = '203.0.113.10';
const OUTRO_IP = '203.0.113.20';
const LIMITE_IP = 10;
const LIMITE_GLOBAL = 300;
const JANELA_MS = 15 * 60_000;
const ROTA_PAGAMENTOS = 'GET /subscriptions/{id}/payments';
const PADRAO_CHAVE_IP = (prefixo) => new RegExp(`^${prefixo}:limite:pedido:ip:[0-9a-f]{64}$`);

let stub;
let nomeBanco;
let pool;
let contadorPrefixo = 0;

before(async () => {
  stub = await criarStubAsaas();
  const banco = await criarBancoTemporario();
  nomeBanco = banco.nomeBanco;
  await aplicarMigracoes(banco.url);
  pool = new Pool({ connectionString: banco.url, max: 5 });
});

after(async () => {
  await pool.end();
  await removerBancoTemporario(nomeBanco);
  await stub.fechar();
});

beforeEach(() => {
  stub.limpar();
  stub.definir(ROTA_PAGAMENTOS, { corpo: { data: [{ invoiceUrl: 'https://stub.test/f/1' }] } });
});

// ---------------------------------------------------------------------------
// Dados
// ---------------------------------------------------------------------------

let sequenciaCpf = 0;

// CPF válido e único por chamada (os vetores fixos do CPF ficam em `documento.test.js`).
function cpfUnico() {
  sequenciaCpf += 1;
  const digitos = [...String(223456000 + sequenciaCpf * 17)].map(Number);
  for (const tamanho of [9, 10]) {
    let soma = 0;
    for (let i = 0; i < tamanho; i++) soma += digitos[i] * (tamanho + 1 - i);
    const resto = (soma * 10) % 11;
    digitos.push(resto === 10 ? 0 : resto);
  }
  const cpf = digitos.join('');
  assert.equal(tipoPessoa(cpf), 'fisica', 'o gerador de CPF do teste precisa produzir CPF válido');
  return cpf;
}

// Pedido válido: mensal, 5×5 GB + 1×50 GB, domínio existente. CPF e chave novos por chamada.
function montarCorpo(sobre = {}) {
  const corpo = {
    chave_idempotencia: randomUUID(),
    versao_tabela: VERSAO,
    ciclo: 'mensal',
    contas: { '5gb': 5, '50gb': 1 },
    addons: {},
    dominio: { tipo: 'existente', nome: 'exemplo-ficticio.com' },
    cliente: { nome: 'Fulana de Teste', email: 'fulana@exemplo.test', telefone: '11999990000', documento: cpfUnico() },
    aceite: { termos: true, versao_termos: VERSAO_TERMOS, versao_privacidade: VERSAO_PRIVACIDADE },
    ...sobre,
  };
  if (corpo.total_exibido_centavos === undefined) {
    const { ciclo, contas, addons, dominio } = corpo;
    const { totais } = calcularOrcamento({ ciclo, contas, addons, dominio });
    corpo.total_exibido_centavos = totais.recorrente_ciclo_centavos + totais.avulso_centavos;
  }
  return corpo;
}

// ---------------------------------------------------------------------------
// Montagem: um app, um prefixo Redis e um limitador real por teste
// ---------------------------------------------------------------------------

async function esperarPronto(redis) {
  if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));
}

async function chaves(redis, padrao) {
  const achadas = [];
  let cursor = '0';
  do {
    const [proximo, lote] = await redis.scan(cursor, 'MATCH', padrao, 'COUNT', 1000);
    cursor = proximo;
    achadas.push(...lote);
  } while (cursor !== '0');
  return achadas;
}

async function apagarPrefixo(redis, prefixo) {
  const achadas = await chaves(redis, `${prefixo}:*`);
  if (achadas.length > 0) await redis.del(...achadas);
}

function adaptadorAsaas() {
  return criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: CHAVE_API, timeoutMs: 1000 });
}

// Chave Redis calculada como o limitador: HMAC-SHA256 do segredo sobre `<tipo>:<valor normalizado>`.
function chaveDe(prefixo, tipo, valor) {
  const normalizado = tipo === 'global' ? String(valor) : normalizarIp(valor);
  const hmac = createHmac('sha256', SEGREDO_LIMITE_TESTE).update(`${tipo}:${normalizado}`, 'utf8').digest('hex');
  return `${prefixo}:limite:pedido:${tipo}:${hmac}`;
}

// `opcoes.limitador`: substitui o limitador real (`null` não é usado: "sem limitador" é o CA4 com construirApp direto).
async function montar(t, opcoes = {}) {
  const prefixo = `teste-ped-${process.pid}-${contadorPrefixo++}`;
  const redis = criarConexaoProdutor(urlRedisTeste());
  redis.on('error', () => {});
  await esperarPronto(redis);
  const limitador = opcoes.limitador ?? criarLimitador({ redis, prefixo, segredo: SEGREDO_LIMITE_TESTE });
  const captura = criarCapturaDeLog();
  const app = construirApp(criarConfigTeste({ asaasTimeoutMs: 1000 }), {
    pool,
    logStream: captura.stream,
    filas: {},
    asaas: adaptadorAsaas(),
    pedidos: { agora: () => AGORA, limitador },
  });
  t.after(async () => {
    await app.close();
    try {
      await apagarPrefixo(redis, prefixo);
    } finally {
      redis.disconnect();
    }
  });
  await app.ready();

  const cpfs = [];
  // Envia um pedido (corpo novo por padrão) do `ip` (via x-forwarded-for pelo loopback).
  async function enviar({ ip = IP, corpo, rede } = {}) {
    const payload = corpo ?? montarCorpo();
    if (payload?.cliente?.documento) cpfs.push(payload.cliente.documento);
    return app.inject({
      method: 'POST',
      url: '/api/pedidos',
      payload,
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': ip },
      ...rede,
    });
  }
  async function pedidosGravados() {
    if (cpfs.length === 0) return 0;
    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM pedido p JOIN cliente c ON c.id = p.cliente_id WHERE c.documento = ANY($1)',
      [cpfs],
    );
    return rows[0].n;
  }
  const avisosDeLimite = () => captura.linhas().filter((linha) => linha.msg === 'limite de tentativas excedido');
  return { app, redis, prefixo, limitador, captura, enviar, pedidosGravados, avisosDeLimite };
}

const chamadasAoAsaas = () => stub.chamadas.length;

// ---------------------------------------------------------------------------
// CA1: limite por IP
// ---------------------------------------------------------------------------

test('CA1: do mesmo IP os envios 1 a 10 respondem 201 e o 11º responde 429 com a espera, sem chamar o Asaas', async (t) => {
  const { enviar, pedidosGravados, avisosDeLimite } = await montar(t);
  for (let i = 1; i <= LIMITE_IP; i++) {
    const resposta = await enviar();
    assert.equal(resposta.statusCode, 201, `envio ${i}`);
  }
  const chamadasAntes = chamadasAoAsaas();

  const resposta = await enviar();

  assert.equal(resposta.statusCode, 429);
  const corpo = resposta.json();
  assert.equal(corpo.erro, 'muitas_tentativas');
  assert.ok(Number.isInteger(corpo.esperaSegundos) && corpo.esperaSegundos >= 1 && corpo.esperaSegundos <= JANELA_MS / 1000,
    `esperaSegundos: ${corpo.esperaSegundos}`);
  assert.equal(resposta.headers['retry-after'], String(corpo.esperaSegundos));
  assert.equal(chamadasAoAsaas(), chamadasAntes, 'o 11º envio não pode chegar ao Asaas');
  assert.equal(await pedidosGravados(), LIMITE_IP);
  assert.equal(avisosDeLimite().length, 1);
});

test('CA1: a linha de log do 429 traz rota "pedido" e tipo "ip" e não contém o IP', async (t) => {
  const { enviar, avisosDeLimite } = await montar(t);
  for (let i = 0; i <= LIMITE_IP; i++) await enviar();

  const [aviso] = avisosDeLimite();
  assert.equal(aviso.rota, 'pedido');
  assert.equal(aviso.tipo, 'ip');
  assert.ok(!JSON.stringify(aviso).includes(IP), 'a linha do 429 não pode conter o IP');
});

// ---------------------------------------------------------------------------
// CA2: IP e chave
// ---------------------------------------------------------------------------

test('CA2: outro IP segue aceito (201) enquanto o primeiro está limitado', async (t) => {
  const { enviar } = await montar(t);
  for (let i = 0; i <= LIMITE_IP; i++) await enviar({ ip: IP });
  assert.equal((await enviar({ ip: IP })).statusCode, 429);

  const resposta = await enviar({ ip: OUTRO_IP });

  assert.equal(resposta.statusCode, 201);
});

test('CA2: a chave do IP é <prefixo>:limite:pedido:ip:<hmac hex 64> com PTTL de 1 a 900000 ms', async (t) => {
  const { enviar, redis, prefixo } = await montar(t);
  await enviar();

  const achadas = await chaves(redis, `${prefixo}:limite:pedido:ip:*`);

  assert.equal(achadas.length, 1);
  assert.match(achadas[0], PADRAO_CHAVE_IP(prefixo));
  const pttl = await redis.pttl(achadas[0]);
  assert.ok(pttl > 0 && pttl <= JANELA_MS, `PTTL: ${pttl}`);
});

test('CA2: dois IPv6 do mesmo /64 dividem a cota (a chave é uma só)', async (t) => {
  const { enviar, redis, prefixo } = await montar(t);
  for (let i = 0; i < LIMITE_IP; i++) {
    const resposta = await enviar({ ip: i % 2 === 0 ? '2001:db8::1' : '2001:db8::2' });
    assert.equal(resposta.statusCode, 201, `envio ${i + 1}`);
  }

  const resposta = await enviar({ ip: '2001:db8::1' });

  assert.equal(resposta.statusCode, 429);
  assert.equal((await chaves(redis, `${prefixo}:limite:pedido:ip:*`)).length, 1);
});

// ---------------------------------------------------------------------------
// CA3: teto global
// ---------------------------------------------------------------------------

test('CA3: com o contador global em 300 o envio de um IP novo responde 429 "global", sem chamar o Asaas', async (t) => {
  const { enviar, redis, prefixo, avisosDeLimite } = await montar(t);
  const chaveGlobal = chaveDe(prefixo, 'global', 'pedido');
  await redis.set(chaveGlobal, LIMITE_GLOBAL);
  await redis.pexpire(chaveGlobal, JANELA_MS);

  const resposta = await enviar({ ip: OUTRO_IP });

  assert.equal(resposta.statusCode, 429);
  assert.equal(avisosDeLimite().at(-1).tipo, 'global');
  assert.equal(chamadasAoAsaas(), 0);
});

test('CA3: IP já limitado responde 429 "ip" e não gasta o teto global', async (t) => {
  const { enviar, redis, prefixo, avisosDeLimite } = await montar(t);
  const chaveGlobal = chaveDe(prefixo, 'global', 'pedido');
  await redis.set(chaveGlobal, LIMITE_GLOBAL);
  await redis.pexpire(chaveGlobal, JANELA_MS);
  const chaveIp = chaveDe(prefixo, 'ip', IP);
  await redis.set(chaveIp, LIMITE_IP);
  await redis.pexpire(chaveIp, JANELA_MS);

  const resposta = await enviar({ ip: IP });

  assert.equal(resposta.statusCode, 429);
  assert.equal(avisosDeLimite().at(-1).tipo, 'ip');
  assert.equal(await redis.get(chaveGlobal), String(LIMITE_GLOBAL));
  assert.equal(chamadasAoAsaas(), 0);
});

// ---------------------------------------------------------------------------
// CA4: falha fechada
// ---------------------------------------------------------------------------

test('CA4: limitador com pronto() falso responde 503 "pedido_indisponivel", sem Asaas nem pedido', async (t) => {
  const limitador = { pronto: () => false, consumir: async () => { throw new Error('não deveria ser chamado'); } };
  const { enviar, pedidosGravados } = await montar(t, { limitador });

  const resposta = await enviar();

  assert.equal(resposta.statusCode, 503);
  assert.deepEqual(resposta.json(), { erro: 'pedido_indisponivel' });
  assert.equal(chamadasAoAsaas(), 0);
  assert.equal(await pedidosGravados(), 0);
});

test('CA4: consumir que rejeita responde 503 "pedido_indisponivel" e o log de erro leva só o código', async (t) => {
  const limitador = {
    pronto: () => true,
    consumir: async () => { throw Object.assign(new Error('redis fora em 203.0.113.99'), { code: 'ECONNREFUSED' }); },
  };
  const { enviar, captura, pedidosGravados } = await montar(t, { limitador });

  const resposta = await enviar();

  assert.equal(resposta.statusCode, 503);
  assert.deepEqual(resposta.json(), { erro: 'pedido_indisponivel' });
  assert.equal(chamadasAoAsaas(), 0);
  assert.equal(await pedidosGravados(), 0);
  const [falha] = captura.linhas().filter((linha) => linha.msg === 'falha no limitador de tentativas');
  assert.equal(falha.level, 50);
  assert.equal(falha.codigo, 'ECONNREFUSED');
  assert.ok(!captura.texto().includes('redis fora'), 'a mensagem do erro não pode ir ao log');
});

test('CA4: sem limitador (construirApp direto, sem redisUrl) responde 503 "pedido_indisponivel"', async (t) => {
  const captura = criarCapturaDeLog();
  const app = construirApp(criarConfigTeste({ asaasTimeoutMs: 1000 }), {
    pool, logStream: captura.stream, filas: {}, asaas: adaptadorAsaas(), pedidos: { agora: () => AGORA },
  });
  t.after(() => app.close());
  await app.ready();
  const corpo = montarCorpo();

  const resposta = await app.inject({
    method: 'POST', url: '/api/pedidos', payload: corpo, remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': IP },
  });

  assert.equal(resposta.statusCode, 503);
  assert.deepEqual(resposta.json(), { erro: 'pedido_indisponivel' });
  assert.equal(chamadasAoAsaas(), 0);
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM cliente WHERE documento = $1', [corpo.cliente.documento]);
  assert.equal(rows[0].n, 0);
});

// ---------------------------------------------------------------------------
// CA5: janela vencida
// ---------------------------------------------------------------------------

test('CA5: depois do 429, com a chave do IP apagada (fim da janela), o mesmo IP volta a ser aceito (201) e chama o Asaas', async (t) => {
  const { enviar, limitador } = await montar(t);
  for (let i = 0; i < LIMITE_IP; i++) await enviar();
  assert.equal((await enviar()).statusCode, 429);
  await limitador.limpar('pedido', 'ip', IP);
  const chamadasAntes = chamadasAoAsaas();

  const resposta = await enviar();

  assert.equal(resposta.statusCode, 201);
  assert.ok(chamadasAoAsaas() > chamadasAntes, 'o Asaas deveria ser chamado de novo');
});

// ---------------------------------------------------------------------------
// CA6: ordem e o que consome
// ---------------------------------------------------------------------------

test('CA6: 11 corpos que falham no schema (400) não consomem a cota: um envio válido em seguida responde 201', async (t) => {
  const { enviar, redis, prefixo } = await montar(t);
  for (let i = 0; i < LIMITE_IP + 1; i++) {
    const resposta = await enviar({ corpo: { ...montarCorpo(), campo_extra: 'x' } });
    assert.equal(resposta.statusCode, 400, `corpo inválido ${i + 1}`);
  }
  assert.deepEqual(await chaves(redis, `${prefixo}:limite:pedido:*`), []);

  const resposta = await enviar();

  assert.equal(resposta.statusCode, 201);
});

test('CA6: o envio original e 9 reenvios com a mesma chave de idempotência são aceitos e a 11ª requisição responde 429', async (t) => {
  const { enviar } = await montar(t);
  const corpo = montarCorpo();
  for (let i = 1; i <= LIMITE_IP; i++) {
    const resposta = await enviar({ corpo });
    assert.equal(resposta.statusCode, 201, `requisição ${i}`);
  }

  const resposta = await enviar({ corpo });

  assert.equal(resposta.statusCode, 429);
});

test('CA6: POST /api/pedidos/status depois do 429 responde 404 (token inexistente), não 429', async (t) => {
  const { app, enviar } = await montar(t);
  for (let i = 0; i <= LIMITE_IP; i++) await enviar();

  const resposta = await app.inject({
    method: 'POST',
    url: '/api/pedidos/status',
    payload: { token: 'A'.repeat(43) },
    remoteAddress: '127.0.0.1',
    headers: { 'x-forwarded-for': IP },
  });

  assert.equal(resposta.statusCode, 404);
});

// ---------------------------------------------------------------------------
// CA7: IP inválido (limitador real)
// ---------------------------------------------------------------------------

test('CA7: IP inválido responde 500 "interno" com requestId, sem 503, sem chave no Redis, sem Asaas nem pedido', async (t) => {
  const { app, redis, prefixo, captura } = await montar(t);
  const corpo = montarCorpo();

  const resposta = await app.inject({
    method: 'POST', url: '/api/pedidos', payload: corpo, remoteAddress: 'nao-e-um-ip',
  });

  assert.equal(resposta.statusCode, 500);
  const json = resposta.json();
  assert.equal(json.erro, 'interno');
  assert.equal(typeof json.requestId, 'string');
  const linhas = captura.linhas();
  const aviso = linhas.find((linha) => linha.msg === 'ip inválido');
  assert.ok(aviso, 'deveria logar "ip inválido"');
  assert.ok(!JSON.stringify(aviso).includes('nao-e-um-ip'), 'a linha "ip inválido" não pode conter o valor');
  assert.ok(!linhas.some((linha) => linha.msg === 'falha no limitador de tentativas'), 'não pode ser falha do limitador');
  assert.deepEqual(await chaves(redis, `${prefixo}:*`), []);
  assert.equal(chamadasAoAsaas(), 0);
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM cliente WHERE documento = $1', [corpo.cliente.documento]);
  assert.equal(rows[0].n, 0);
});

// ---------------------------------------------------------------------------
// CA8: config e fiação
// ---------------------------------------------------------------------------

// Conexões ao Redis de teste vistas pelo servidor (CLIENT LIST), como em dominios-disponibilidade.test.js.
async function contarClientes(admin) {
  const lista = await admin.client('LIST');
  return lista.split('\n').filter(Boolean).length;
}

async function esperarClientes(admin, esperado, mensagem) {
  const limite = Date.now() + 3000;
  let atual = await contarClientes(admin);
  while (atual !== esperado && Date.now() < limite) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    atual = await contarClientes(admin);
  }
  assert.equal(atual, esperado, mensagem);
}

// Linha de base estável: o `disconnect()` das conexões dos testes anteriores só some do `CLIENT LIST`
// do servidor um pouco depois; medir cedo demais inflaria a base e falharia `base + 1`.
async function contarClientesEstavel(admin) {
  let anterior = await contarClientes(admin);
  let iguais = 0;
  const limite = Date.now() + 5000;
  while (iguais < 3 && Date.now() < limite) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const atual = await contarClientes(admin);
    iguais = atual === anterior ? iguais + 1 : 0;
    anterior = atual;
  }
  return anterior;
}

async function conectarAdmin(t) {
  const admin = criarConexaoProdutor(urlRedisTeste());
  admin.on('error', () => {});
  await esperarPronto(admin);
  t.after(() => admin.disconnect());
  return admin;
}

// Chama a rota até o limitador interno ficar pronto (a conexão pode ainda estar subindo: 503 até lá).
async function enviarQuandoPronto(app, ip) {
  let resposta;
  const limite = Date.now() + 3000;
  do {
    resposta = await app.inject({
      method: 'POST', url: '/api/pedidos', payload: montarCorpo(), remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': ip },
    });
    if (resposta.statusCode === 503) await new Promise((resolve) => setTimeout(resolve, 50));
  } while (resposta.statusCode === 503 && Date.now() < limite);
  return resposta;
}

test('CA8: com só pedidos ligado e REDIS_URL, o app abre uma conexão, a rota funciona e o close a encerra', async (t) => {
  const admin = await conectarAdmin(t);
  const base = await contarClientesEstavel(admin);
  const app = construirApp(
    criarConfigTeste({
      pedidosHabilitado: true, painelHabilitado: false, dominiosHabilitado: false, redisUrl: urlRedisTeste(), asaasTimeoutMs: 1000,
    }),
    { pool, logStream: criarCapturaDeLog().stream, filas: {}, asaas: adaptadorAsaas(), pedidos: { agora: () => AGORA } },
  );
  let fechado = false;
  t.after(async () => { if (!fechado) await app.close(); });
  await app.ready();
  await esperarClientes(admin, base + 1, 'o app deveria abrir exatamente uma conexão');

  const resposta = await enviarQuandoPronto(app, '203.0.113.50');
  assert.equal(resposta.statusCode, 201);

  await app.close();
  fechado = true;
  await esperarClientes(admin, base, 'app.close() deveria encerrar a conexão criada');
});

test('CA8: com painel, domínios e pedidos ligados, uma conexão e um limitador só servem as três rotas', async (t) => {
  const admin = await conectarAdmin(t);
  const base = await contarClientesEstavel(admin);
  const app = construirApp(
    criarConfigTeste({
      pedidosHabilitado: true, painelHabilitado: true, dominiosHabilitado: true, redisUrl: urlRedisTeste(), asaasTimeoutMs: 1000,
    }),
    {
      pool,
      logStream: criarCapturaDeLog().stream,
      filas: {},
      asaas: adaptadorAsaas(),
      pedidos: { agora: () => AGORA },
      dominios: { rdap: { consultar: async () => ({ situacao: 'disponivel' }) } },
    },
  );
  let fechado = false;
  t.after(async () => { if (!fechado) await app.close(); });
  await app.ready();
  await esperarClientes(admin, base + 1, 'as três rotas deveriam dividir uma só conexão');

  await app.close();
  fechado = true;
  await esperarClientes(admin, base, 'app.close() deveria encerrar a conexão criada');
});

test('CA8: com pedidos.limitador injetado e demais rotas desligadas o app não abre conexão', async (t) => {
  const admin = await conectarAdmin(t);
  const limitador = { pronto: () => true, consumir: async () => ({ excedida: null, contagens: [] }) };
  const base = await contarClientesEstavel(admin);
  const app = construirApp(
    criarConfigTeste({
      pedidosHabilitado: true, painelHabilitado: false, dominiosHabilitado: false, redisUrl: urlRedisTeste(), asaasTimeoutMs: 1000,
    }),
    { pool, logStream: criarCapturaDeLog().stream, filas: {}, asaas: adaptadorAsaas(), pedidos: { agora: () => AGORA, limitador } },
  );
  t.after(() => app.close());
  await app.ready();

  const resposta = await app.inject({
    method: 'POST', url: '/api/pedidos', payload: montarCorpo(), remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': IP },
  });

  assert.equal(resposta.statusCode, 201);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await contarClientes(admin), base, 'com limitador injetado nenhuma conexão deveria ser criada');
});

test('CA8: o limitador permissivo em pedidos.limitador não vaza para os domínios (sem limitador próprio, a consulta responde 503)', async (t) => {
  const limitador = { pronto: () => true, consumir: async () => ({ excedida: null, contagens: [] }) };
  const app = construirApp(
    criarConfigTeste({ pedidosHabilitado: true, painelHabilitado: false, dominiosHabilitado: true, asaasTimeoutMs: 1000 }),
    {
      pool,
      logStream: criarCapturaDeLog().stream,
      filas: {},
      asaas: adaptadorAsaas(),
      pedidos: { agora: () => AGORA, limitador },
      dominios: { rdap: { consultar: async () => ({ situacao: 'disponivel' }) } },
    },
  );
  t.after(() => app.close());
  await app.ready();

  const resposta = await app.inject({
    method: 'GET', url: '/api/dominios/disponibilidade?nome=exemplo-ficticio', remoteAddress: '203.0.113.60',
  });

  assert.equal(resposta.statusCode, 503);
  assert.deepEqual(resposta.json(), { erro: 'consulta_indisponivel' });
});
