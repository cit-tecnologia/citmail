// CIT-97 CA5: funções puras do gerador de carga (`carga/carga.js`) e o corpo do stub do Asaas pelo adaptador real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { conferirOrcamento, corpoStubPagamentos, percentil, validarDestino } from '../carga/carga.js';

test('CA5: percentil por posição com valores conhecidos', () => {
  const cem = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentil(cem, 50), 50);
  assert.equal(percentil(cem, 95), 95);
  assert.equal(percentil(cem, 99), 99);
  assert.equal(percentil([30, 10, 20], 100), 30);
  assert.equal(percentil([7], 95), 7);
  assert.equal(percentil([], 95), null);
});

test('CA5: conferirOrcamento aceita os padrões e recusa o que estoura LIMITES', () => {
  assert.deepEqual(conferirOrcamento({ duracao: 120, pausaMin: 8 }), { resumo: 16, caixas: 16, faturas: 8 });
  assert.throws(() => conferirOrcamento({ duracao: 120, pausaMin: 8, faturasACada: 1 }), /faturas/);
  assert.throws(() => conferirOrcamento({ duracao: 600, pausaMin: 8 }), /resumo/);
});

test('CA5: validarDestino recusa --base-url e DATABASE_URL fora do loopback', () => {
  assert.doesNotThrow(() => validarDestino({ baseUrl: 'http://127.0.0.1:3200', databaseUrl: 'postgres://postgres@127.0.0.1:55433/citmail_carga' }));
  assert.throws(() => validarDestino({ baseUrl: 'https://homolog.citmail.com.br' }), /base-url/);
  assert.throws(() => validarDestino({ databaseUrl: 'postgres://u@db.exemplo.com:5432/x' }), /DATABASE_URL/);
  assert.throws(() => validarDestino({ baseUrl: 'isto-nao-e-url' }), /base-url/);
});

test('CA5: validarDestino recusa banco com outro nome, host/hostaddr na query, NODE_ENV=production e prefixo que não é de carga', () => {
  assert.throws(() => validarDestino({ databaseUrl: 'postgres://postgres@127.0.0.1:55433/citmail_teste' }), /citmail_carga/);
  assert.throws(() => validarDestino({ databaseUrl: 'postgres://postgres@127.0.0.1:55433/citmail_carga?host=remoto' }), /host/);
  assert.throws(() => validarDestino({ databaseUrl: 'postgres://postgres@127.0.0.1:55433/citmail_carga?hostaddr=10.0.0.5' }), /host/);
  assert.throws(() => validarDestino({ databaseUrl: 'postgres://postgres@127.0.0.1:55433/citmail_carga', nodeEnv: 'production' }), /production/);
  assert.throws(() => validarDestino({ filaPrefixo: 'citmail' }), /FILA_PREFIXO/);
  assert.throws(() => validarDestino({ filaPrefixo: '' }), /FILA_PREFIXO/);
  assert.doesNotThrow(() => validarDestino({ filaPrefixo: 'carga', nodeEnv: 'development' }));
});

test('CA5: o corpo do stub passa por listarFaturas e proximaCobranca do adaptador real', async () => {
  const id = 'sub_carga_001_c';
  const fetchStub = async (url) => {
    const { searchParams } = new URL(url);
    const corpo = corpoStubPagamentos(id, searchParams.get('status') ?? undefined);
    return new Response(JSON.stringify(corpo), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const asaas = criarClienteAsaas({ baseUrl: 'http://127.0.0.1:1', apiKey: 'chave-ficticia', timeoutMs: 1000, fetch: fetchStub });
  const { itens, temMais } = await asaas.listarFaturas(id);
  assert.equal(itens.length, 3);
  assert.equal(temMais, false);
  assert.ok(itens.every((item) => item.subscription === id));
  const abertas = await asaas.proximaCobranca(id);
  assert.deepEqual(abertas.map((c) => c.status).sort(), ['OVERDUE', 'PENDING']);
  assert.ok(abertas.every((c) => c.valorCentavos === 3200));
});
