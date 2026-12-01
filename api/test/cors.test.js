import { test } from 'node:test';
import assert from 'node:assert/strict';
import { construirAppTeste } from './auxiliares.js';

const ORIGEM_PERMITIDA = 'http://127.0.0.1:4200';
const ORIGENS_NEGADAS = [
  'https://outra-origem.example',
  'http://localhost:4200',
  'http://127.0.0.1:4200.outra-origem.example',
];

test('CA5: GET com origem permitida traz allow-origin e vary, sem allow-credentials', async (t) => {
  const { app, fechar } = await construirAppTeste();
  t.after(fechar);

  const resposta = await app.inject({
    method: 'GET',
    url: '/api/health',
    headers: { origin: ORIGEM_PERMITIDA },
  });

  assert.equal(resposta.headers['access-control-allow-origin'], ORIGEM_PERMITIDA);
  assert.match(resposta.headers.vary ?? '', /Origin/);
  assert.equal(resposta.headers['access-control-allow-credentials'], undefined);
});

test('CA5: preflight permitido responde 204 com os cabeçalhos exatos', async (t) => {
  const { app, fechar } = await construirAppTeste();
  t.after(fechar);

  const resposta = await app.inject({
    method: 'OPTIONS',
    url: '/api/exemplos',
    headers: {
      origin: ORIGEM_PERMITIDA,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    },
  });

  assert.equal(resposta.statusCode, 204);
  assert.equal(resposta.headers['access-control-allow-origin'], ORIGEM_PERMITIDA);
  assert.equal(resposta.headers['access-control-allow-methods'], 'GET, POST');
  assert.equal(resposta.headers['access-control-allow-headers'], 'Content-Type');
  assert.match(resposta.headers.vary ?? '', /Origin/);
});

for (const origemNegada of ORIGENS_NEGADAS) {
  test(`CA5: GET com origem negada "${origemNegada}" não traz access-control-allow-origin`, async (t) => {
    const { app, fechar } = await construirAppTeste();
    t.after(fechar);

    const resposta = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: origemNegada },
    });

    assert.equal(resposta.headers['access-control-allow-origin'], undefined);
  });

  test(`CA5: preflight com origem negada "${origemNegada}" não traz access-control-allow-origin`, async (t) => {
    const { app, fechar } = await construirAppTeste();
    t.after(fechar);

    const resposta = await app.inject({
      method: 'OPTIONS',
      url: '/api/exemplos',
      headers: {
        origin: origemNegada,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });

    assert.equal(resposta.headers['access-control-allow-origin'], undefined);
  });
}

test('CA5: requisição sem Origin é atendida sem access-control-allow-origin', async (t) => {
  const { app, fechar } = await construirAppTeste();
  t.after(fechar);

  const resposta = await app.inject({ method: 'GET', url: '/api/health' });

  assert.equal(resposta.statusCode, 200);
  assert.equal(resposta.headers['access-control-allow-origin'], undefined);
});

// CIT-87: o POST de /api/painel/dados (JSON com credenciais) passa por preflight.
const ORIGEM_PAINEL = 'http://localhost:4200';

test('CIT-87 CA7: preflight de POST /api/painel/dados com origem de PAINEL_ORIGENS → 204 com allow-origin e allow-credentials', { tag: '@CIT-87' }, async (t) => {
  const { app, fechar } = await construirAppTeste({ comBanco: false, sobrescritasConfig: { painelOrigens: [ORIGEM_PAINEL] } });
  t.after(fechar);

  const resposta = await app.inject({
    method: 'OPTIONS',
    url: '/api/painel/dados',
    headers: { origin: ORIGEM_PAINEL, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });

  assert.equal(resposta.statusCode, 204);
  assert.equal(resposta.headers['access-control-allow-origin'], ORIGEM_PAINEL);
  assert.equal(resposta.headers['access-control-allow-credentials'], 'true');
  assert.equal(resposta.headers['access-control-allow-methods'], 'GET, POST');
});

test('CIT-87 CA7: preflight de POST /api/painel/dados com origem estranha não traz allow-origin nem allow-credentials', { tag: '@CIT-87' }, async (t) => {
  const { app, fechar } = await construirAppTeste({ comBanco: false, sobrescritasConfig: { painelOrigens: [ORIGEM_PAINEL] } });
  t.after(fechar);

  for (const origem of ['https://outra-origem.example', ORIGEM_PERMITIDA]) {
    const resposta = await app.inject({
      method: 'OPTIONS',
      url: '/api/painel/dados',
      headers: { origin: origem, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    assert.equal(resposta.headers['access-control-allow-origin'], undefined, origem);
    assert.equal(resposta.headers['access-control-allow-credentials'], undefined, origem);
  }
});

// CIT-88: o POST de /api/painel/cancelamento também passa por preflight.
test('CIT-88 CA6: preflight de POST /api/painel/cancelamento com origem de PAINEL_ORIGENS → 204 com credenciais; origem estranha sem allow-origin', { tag: '@CIT-88' }, async (t) => {
  const { app, fechar } = await construirAppTeste({ comBanco: false, sobrescritasConfig: { painelOrigens: [ORIGEM_PAINEL] } });
  t.after(fechar);

  const preflight = (origem) => app.inject({
    method: 'OPTIONS',
    url: '/api/painel/cancelamento',
    headers: { origin: origem, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });

  const resposta = await preflight(ORIGEM_PAINEL);
  assert.equal(resposta.statusCode, 204);
  assert.equal(resposta.headers['access-control-allow-origin'], ORIGEM_PAINEL);
  assert.equal(resposta.headers['access-control-allow-credentials'], 'true');
  assert.equal(resposta.headers['access-control-allow-methods'], 'GET, POST');
  for (const origem of ['https://outra-origem.example', ORIGEM_PERMITIDA]) {
    const negada = await preflight(origem);
    assert.equal(negada.headers['access-control-allow-origin'], undefined, origem);
    assert.equal(negada.headers['access-control-allow-credentials'], undefined, origem);
  }
});
