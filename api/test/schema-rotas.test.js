// CIT-92 (CA5): inventário de schema das rotas `/api/*` por `onRoute`. Roda sem banco nem Redis:
// só registra as rotas e confere o schema de entrada de cada uma contra a DoD da API
// (api/README.md, "Definition of Done", itens 1 e 2): schema declarado, objeto fechado e todo
// texto limitado. Rota nova obriga a atualizar `INVENTARIO` abaixo (de propósito).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { construirAppTeste } from './auxiliares.js';

// `MÉTODO /caminho` → o que a rota usa como entrada.
const INVENTARIO = new Map([
  ['POST /api/pedidos', 'body'],
  ['POST /api/pedidos/status', 'body'],
  ['POST /api/orcamento', 'body'],
  ['GET /api/dominios/disponibilidade', 'querystring'],
  ['POST /api/asaas/webhook', 'body'],
  ['POST /api/painel/login', 'body'],
  ['POST /api/painel/logout', 'body'],
  ['GET /api/painel/sessao', null],
  ['GET /api/painel/suspensao', 'querystring'],
  ['GET /api/painel/resumo', 'querystring'],
  ['GET /api/painel/faturas', 'querystring'],
  ['GET /api/painel/dados', 'querystring'],
  ['GET /api/painel/caixas', 'querystring'],
  ['POST /api/painel/caixas/senha', 'body'],
  ['GET /api/painel/dns', 'querystring'],
  ['POST /api/painel/dns/verificar', 'body'],
  ['POST /api/painel/dados', 'body'],
  ['GET /api/painel/cancelamento', 'querystring'],
  ['POST /api/painel/cancelamento', 'body'],
  ['GET /api/painel/exclusao', 'querystring'],
  ['POST /api/painel/exclusao', 'body'],
  ['POST /api/painel/senha/esqueci', 'body'],
  ['POST /api/painel/senha/validar', 'body'],
  ['POST /api/painel/senha/definir', 'body'],
]);

// Única exceção a `additionalProperties: false`: o Asaas acrescenta campos ao evento e o
// schema do webhook fica aberto de propósito em todos os níveis (ADR 0015).
const CORPO_ABERTO = new Set(['POST /api/asaas/webhook']);

// Fora do inventário por decisão da CIT-92: saúde e rotas de exemplo (existem só fora de produção).
const FORA_DO_ESCOPO = (url) => url === '/api/health' || url === '/api/exemplos' || url.startsWith('/api/exemplos/');

// Inventário com todas as flags de rota ligadas (hoje só o DNS do painel, `dnsVerificacaoHabilitado`).
async function coletarRotas() {
  const { app, fechar } = await construirAppTeste({ comBanco: false, sobrescritasConfig: { dnsVerificacaoHabilitado: true } });
  const rotas = new Map();
  // Antes do `ready`: as rotas dos plugins só são registradas depois e herdam este hook.
  app.addHook('onRoute', (rota) => {
    for (const metodo of [rota.method].flat()) {
      if (metodo === 'HEAD' || metodo === 'OPTIONS') continue; // HEAD automático dos GET; preflight do CORS
      if (!rota.url.startsWith('/api/') || FORA_DO_ESCOPO(rota.url)) continue;
      rotas.set(`${metodo} ${rota.url}`, rota.schema ?? {});
    }
  });
  await app.ready();
  await fechar();
  return rotas;
}

function tiposDe(schema) {
  return [schema.type].flat().filter(Boolean);
}

// Texto limitado: `maxLength`, `enum`, `const` ou `pattern` ancorado nas duas pontas e de tamanho finito
// (sem `*`, `+` nem `{n,}`: `^\\P{C}*$` sozinho aceita texto de qualquer tamanho).
function limitado(schema) {
  const finito = (pattern) => !/[*+]|\{\d+,\}/.test(pattern);
  return schema.maxLength !== undefined || Array.isArray(schema.enum) || schema.const !== undefined ||
    (typeof schema.pattern === 'string' && schema.pattern.startsWith('^') && schema.pattern.endsWith('$') && finito(schema.pattern));
}

// Percorre o schema de entrada e devolve os problemas como `caminho: motivo`.
function auditar(schema, caminho, { exigeFechado }) {
  const problemas = [];
  const tipos = tiposDe(schema);
  if (tipos.includes('string') && !limitado(schema)) problemas.push(`${caminho}: string sem maxLength, pattern ancorado ou enum`);
  if (tipos.includes('object') || schema.properties) {
    if (exigeFechado && schema.additionalProperties !== false) problemas.push(`${caminho}: objeto sem additionalProperties:false`);
    for (const [nome, filho] of Object.entries(schema.properties ?? {})) {
      problemas.push(...auditar(filho, `${caminho}.${nome}`, { exigeFechado }));
    }
  }
  if (schema.items && !Array.isArray(schema.items)) problemas.push(...auditar(schema.items, `${caminho}[]`, { exigeFechado }));
  for (const variante of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) {
    problemas.push(...auditar(variante, caminho, { exigeFechado }));
  }
  return problemas;
}

const MSG_INVENTARIO = 'Rota nova ou removida em /api/*: atualize INVENTARIO em api/test/schema-rotas.test.js e confira o schema dela (DoD da API, itens 1 e 2).';

test('CA5 as rotas /api/* registradas são exatamente as 24 do inventário', { tag: '@CIT-92' }, async () => {
  const rotas = await coletarRotas();
  assert.deepEqual([...rotas.keys()].sort(), [...INVENTARIO.keys()].sort(), MSG_INVENTARIO);
});

test('CA5 toda rota declara o schema de entrada que usa (body no POST, querystring no GET com parâmetros)', { tag: '@CIT-92' }, async () => {
  const rotas = await coletarRotas();
  const faltando = [];
  for (const [rota, entrada] of INVENTARIO) {
    const schema = rotas.get(rota);
    if (!schema) { faltando.push(`${rota}: rota ausente`); continue; }
    if (rota.startsWith('POST ') && !schema.body) faltando.push(`${rota}: sem schema.body`);
    if (entrada === 'querystring' && !schema.querystring) faltando.push(`${rota}: sem schema.querystring`);
  }
  assert.deepEqual(faltando, [], MSG_INVENTARIO);
});

test('CA5 todo schema de entrada é fechado com additionalProperties:false, salvo o do webhook do Asaas (ADR 0015)', { tag: '@CIT-92' }, async () => {
  const rotas = await coletarRotas();
  const abertos = [];
  for (const [rota, schema] of rotas) {
    for (const parte of ['body', 'querystring']) {
      if (!schema[parte] || CORPO_ABERTO.has(rota)) continue;
      abertos.push(...auditar(schema[parte], `${rota} ${parte}`, { exigeFechado: true }).filter((p) => p.includes('additionalProperties')));
    }
  }
  assert.deepEqual(abertos, []);
});

test('CA5 o webhook do Asaas continua aberto de propósito (a exceção não vira regra silenciosa)', { tag: '@CIT-92' }, async () => {
  const rotas = await coletarRotas();
  assert.notEqual(rotas.get('POST /api/asaas/webhook').body.additionalProperties, false);
});

test('CA5 todo texto de body e querystring tem maxLength, pattern ancorado ou enum', { tag: '@CIT-92' }, async () => {
  const rotas = await coletarRotas();
  const soltos = [];
  for (const [rota, schema] of rotas) {
    for (const parte of ['body', 'querystring']) {
      if (!schema[parte]) continue;
      soltos.push(...auditar(schema[parte], `${rota} ${parte}`, { exigeFechado: false }).filter((p) => p.includes('string sem')));
    }
  }
  assert.deepEqual(soltos, []);
});
