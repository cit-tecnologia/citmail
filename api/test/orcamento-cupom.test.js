// CIT-100: cupom em `POST /api/orcamento` (CA0, CA1, CA2, CA6). Cenário M = 2× 5 GB mensal (tabela do ciclo
// 2352, normal 2000); Cenário A = 2× 5 GB anual (tabela do ciclo 28224, normal 19200). Cupons fictícios inseridos
// no banco temporário: PROMO030, PROMO010, PROMO040, PROMO090, FIXO0005, VENCIDO1 e ESGOTADO (limite 1, já usado).
// Contrato assumido:
// - a flag é `config.cupomHabilitado` (aqui por `sobrescritasConfig`, nunca por `.env`);
// - ligada, a rota recebe o pool do app e o limitador compartilhado; o limitador do teste é injetado em
//   `pedidos.limitador` e em `dominios.limitador` (o que o app tiver à mão serve);
// - o limitador é consumido via `consumirPorIp` com `rota: 'cupom'` (503/indisponível vira 200 `invalido`/`indisponivel`;
//   estouro vira 429), e só quando o corpo traz `cupom`;
// - desligada, `cupom` no corpo é 400 com `campos: [{ campo: 'cupom', mensagem: 'campo não permitido' }]`, e nem o banco
//   nem o limitador são chamados.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { construirAppTeste, limitadorPermissivo } from './auxiliares.js';
import { LIMITES } from '../src/limite/limitador.js';

const TAG = { tag: '@CIT-100' };
const M = { ciclo: 'mensal', contas: { '5gb': 2 } };
const A = { ciclo: 'anual', contas: { '5gb': 2 } };

let ambiente;

before(async () => {
  ambiente = await construirAppTeste({
    sobrescritasConfig: { cupomHabilitado: true },
    dominios: { limitador: limitadorPermissivo },
  });
  await semearCupom({ codigo: 'PROMO030', valor: 30 });
  await semearCupom({ codigo: 'PROMO010', valor: 10 });
  await semearCupom({ codigo: 'PROMO040', valor: 40 });
  await semearCupom({ codigo: 'PROMO090', valor: 90 });
  await semearCupom({ codigo: 'FIXO0005', tipo: 'fixo', valor: 500 });
  await semearCupom({ codigo: 'VENCIDO1', validoAte: new Date(Date.now() - 3_600_000) });
  const { id } = await semearCupom({ codigo: 'ESGOTADO', limite: 1 });
  await semearPedidoComCupom(id);
});

after(async () => {
  await ambiente.fechar();
});

async function semearCupom({ codigo, tipo = 'percentual', valor = 30, validoAte = null, limite = null }) {
  const { rows } = await ambiente.pool.query(
    'INSERT INTO cupom (codigo, tipo, valor, valido_ate, limite_usos) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [codigo, tipo, valor, validoAte, limite]
  );
  return rows[0];
}

async function semearPedidoComCupom(cupomId) {
  const { rows } = await ambiente.pool.query(
    `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
     VALUES ('fisica', '40000000001', 'Fulana de Teste', 'fulana@exemplo.test', '11999990000') RETURNING id`
  );
  await ambiente.pool.query(
    `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, ciclo, itens, total_centavos,
                         versao_tabela_precos, contato_nome, contato_email, contato_telefone, aceite_em, versao_termos,
                         versao_privacidade, ip_aceite, cupom_id, primeira_fatura_contas_centavos)
     VALUES ($1, $2, repeat('a', 64), 'aguardando_pagamento', 'mensal', '{}'::jsonb, 2000, '2026-12-15.1',
             'Fulana de Teste', 'fulana@exemplo.test', '11999990000', now(), '0.1', 'p1', '127.0.0.1', $3, 1646)`,
    [rows[0].id, randomUUID(), cupomId]
  );
}

function orcar(corpo, app = ambiente.app) {
  return app.inject({ method: 'POST', url: '/api/orcamento', payload: corpo });
}

async function semCupom(corpo) {
  const resposta = await orcar(corpo);
  assert.equal(resposta.statusCode, 200);
  return resposta.json();
}

// ---------------------------------------------------------------------------
// CA1: cupom válido aplicado
// ---------------------------------------------------------------------------

test('CA1: PROMO030 no Cenário M responde 200 com o cupom aplicado (354 de desconto, 1ª fatura 1646)', TAG, async () => {
  const resposta = await orcar({ ...M, cupom: 'PROMO030' });
  assert.equal(resposta.statusCode, 200);
  assert.deepEqual(resposta.json().cupom, {
    codigo: 'PROMO030', situacao: 'aplicado', desconto_centavos: 354, primeira_fatura_centavos: 1646,
  });
});

test('CA1: o código sai normalizado em caixa alta quando vem em minúsculas', TAG, async () => {
  const resposta = await orcar({ ...M, cupom: 'promo030' });
  assert.equal(resposta.statusCode, 200);
  assert.equal(resposta.json().cupom.codigo, 'PROMO030');
  assert.equal(resposta.json().cupom.situacao, 'aplicado');
});

test('CA1: os totais, os itens e os avulsos com cupom são idênticos aos de sem cupom', TAG, async () => {
  const base = await semCupom(M);
  const com = (await orcar({ ...M, cupom: 'PROMO030' })).json();
  const { cupom: _cupom, ...resto } = com;
  assert.deepEqual(resto, base);
  assert.equal(com.totais.recorrente_ciclo_centavos, 2000);
});

test('CA1: sem cupom no corpo a resposta não tem o campo cupom', TAG, async () => {
  assert.equal('cupom' in (await semCupom(M)), false);
});

test('CA1: FIXO0005 no Cenário M dá desconto 148 e 1ª fatura 1852', TAG, async () => {
  const { cupom } = (await orcar({ ...M, cupom: 'FIXO0005' })).json();
  assert.deepEqual(cupom, { codigo: 'FIXO0005', situacao: 'aplicado', desconto_centavos: 148, primeira_fatura_centavos: 1852 });
});

test('CA1: PROMO090 no Cenário M fica no piso de 500 e dá desconto 1500', TAG, async () => {
  const { cupom } = (await orcar({ ...M, cupom: 'PROMO090' })).json();
  assert.deepEqual(cupom, { codigo: 'PROMO090', situacao: 'aplicado', desconto_centavos: 1500, primeira_fatura_centavos: 500 });
});

// ---------------------------------------------------------------------------
// CA6: só o maior desconto
// ---------------------------------------------------------------------------

test('CA6: PROMO010 no Cenário M é nao_vantajoso, sem valores, e os totais não mudam', TAG, async () => {
  const resposta = await orcar({ ...M, cupom: 'PROMO010' });
  assert.equal(resposta.statusCode, 200);
  assert.deepEqual(resposta.json().cupom, { codigo: 'PROMO010', situacao: 'nao_vantajoso' });
  assert.deepEqual(resposta.json().totais, (await semCupom(M)).totais);
});

test('CA6: PROMO030 no Cenário A é nao_vantajoso', TAG, async () => {
  const { cupom } = (await orcar({ ...A, cupom: 'PROMO030' })).json();
  assert.deepEqual(cupom, { codigo: 'PROMO030', situacao: 'nao_vantajoso' });
});

test('CA6: PROMO040 no Cenário A dá 1ª fatura 16934', TAG, async () => {
  const { cupom } = (await orcar({ ...A, cupom: 'PROMO040' })).json();
  assert.equal(cupom.situacao, 'aplicado');
  assert.equal(cupom.primeira_fatura_centavos, 16934);
  assert.equal(cupom.desconto_centavos, 19200 - 16934);
});

// ---------------------------------------------------------------------------
// CA2: cupom recusado com motivo
// ---------------------------------------------------------------------------

for (const [codigo, motivo] of [['NAOEXISTE', 'inexistente'], ['VENCIDO1', 'expirado'], ['ESGOTADO', 'esgotado']]) {
  test(`CA2: ${codigo} responde 200 invalido com motivo ${motivo}, sem desconto e com os totais de sem cupom`, TAG, async () => {
    const resposta = await orcar({ ...M, cupom: codigo });
    assert.equal(resposta.statusCode, 200);
    assert.deepEqual(resposta.json().cupom, { codigo, situacao: 'invalido', motivo });
    assert.deepEqual(resposta.json().totais, (await semCupom(M)).totais);
  });
}

for (const [rotulo, cupom] of [['curto demais', 'ab'], ['com espaço', 'PROMO 30'], ['com ponto', 'PROMO.30'], ['longo demais', 'A'.repeat(33)]]) {
  test(`CA2: código ${rotulo} é recusado pelo schema com 400 no campo cupom`, TAG, async () => {
    const resposta = await orcar({ ...M, cupom });
    assert.equal(resposta.statusCode, 400);
    assert.equal(resposta.json().erro, 'validacao');
    assert.ok(resposta.json().campos.some((c) => c.campo === 'cupom'));
  });
}

test('CA2: cupom que não é texto é recusado com 400 no campo cupom', TAG, async () => {
  for (const cupom of [{ codigo: 'PROMO030' }, 30, null]) {
    const resposta = await orcar({ ...M, cupom });
    assert.equal(resposta.statusCode, 400, JSON.stringify(cupom));
  }
});

// ---------------------------------------------------------------------------
// CA2: limitador
// ---------------------------------------------------------------------------

function limitadorEspiao({ pronto = true, excedida = null, erro = null } = {}) {
  const chamadas = [];
  return {
    chamadas,
    pronto: () => pronto,
    consumir: async (regras) => {
      chamadas.push(regras);
      if (erro) throw erro;
      return { excedida, contagens: [] };
    },
  };
}

function appComLimitador(t, limitador) {
  return construirAppTeste({
    comBanco: false,
    pool: ambiente.pool,
    sobrescritasConfig: { cupomHabilitado: true },
    pedidos: { limitador },
    dominios: { limitador },
  }).then((app) => {
    t.after(app.fechar);
    return app.app;
  });
}

test('CA2: LIMITES.cupom é { ip: 20, ip48: 60, global: 600 }', TAG, () => {
  assert.deepEqual(LIMITES.cupom, { ip: 20, ip48: 60, global: 600 });
});

test('CA2: o limitador é consumido uma vez por orçamento com cupom, na rota cupom', TAG, async (t) => {
  const limitador = limitadorEspiao();
  const app = await appComLimitador(t, limitador);
  assert.equal((await orcar({ ...M, cupom: 'PROMO030' }, app)).statusCode, 200);
  assert.equal(limitador.chamadas.length, 1);
  assert.ok(limitador.chamadas[0].every((regra) => regra.rota === 'cupom'));
  assert.ok(limitador.chamadas[0].some((regra) => regra.tipo === 'ip'));
  assert.ok(limitador.chamadas[0].some((regra) => regra.tipo === 'global'));
});

test('CA2: o orçamento sem cupom não consome o limitador do cupom', TAG, async (t) => {
  const limitador = limitadorEspiao();
  const app = await appComLimitador(t, limitador);
  assert.equal((await orcar(M, app)).statusCode, 200);
  assert.equal(limitador.chamadas.length, 0);
});

test('CA2: o estouro de LIMITES.cupom responde 429', TAG, async (t) => {
  const excedida = { regra: { rota: 'cupom', tipo: 'ip' }, pttl: 60_000, janelaMs: 900_000 };
  const app = await appComLimitador(t, limitadorEspiao({ excedida }));
  const resposta = await orcar({ ...M, cupom: 'PROMO030' }, app);
  assert.equal(resposta.statusCode, 429);
});

test('CA2: com o limitador fora do ar (pronto false) o motivo é indisponivel, com 200 e os totais de sem cupom', TAG, async (t) => {
  const app = await appComLimitador(t, limitadorEspiao({ pronto: false }));
  const resposta = await orcar({ ...M, cupom: 'PROMO030' }, app);
  assert.equal(resposta.statusCode, 200);
  assert.deepEqual(resposta.json().cupom, { codigo: 'PROMO030', situacao: 'invalido', motivo: 'indisponivel' });
  assert.deepEqual(resposta.json().totais, (await semCupom(M)).totais);
});

test('CA2: com o limitador lançando erro o motivo é indisponivel', TAG, async (t) => {
  const app = await appComLimitador(t, limitadorEspiao({ erro: new Error('redis fora') }));
  const resposta = await orcar({ ...M, cupom: 'PROMO030' }, app);
  assert.equal(resposta.statusCode, 200);
  assert.equal(resposta.json().cupom.motivo, 'indisponivel');
});

test('CA2: o orçamento sem cupom segue 200 com o limitador fora do ar', TAG, async (t) => {
  const app = await appComLimitador(t, limitadorEspiao({ pronto: false }));
  assert.equal((await orcar(M, app)).statusCode, 200);
});

// ---------------------------------------------------------------------------
// CA0: flag desligada
// ---------------------------------------------------------------------------

function espiaoDePool() {
  const chamadas = [];
  const registra = (nome) => (...args) => { chamadas.push(nome); return Promise.reject(new Error(`pool não deveria ser usado: ${nome} ${args.length}`)); };
  return { chamadas, query: registra('query'), connect: registra('connect'), end: async () => {} };
}

for (const [rotulo, sobrescritasConfig] of [['ausente', {}], ['false', { cupomHabilitado: false }]]) {
  test(`CA0: com a flag ${rotulo}, cupom no corpo recebe 400 campo não permitido em cupom`, TAG, async (t) => {
    const { app, fechar } = await construirAppTeste({ comBanco: false, sobrescritasConfig });
    t.after(fechar);
    const resposta = await orcar({ ...M, cupom: 'PROMO030' }, app);
    assert.equal(resposta.statusCode, 400);
    assert.deepEqual(resposta.json(), {
      erro: 'validacao', campos: [{ campo: 'cupom', mensagem: 'campo não permitido' }],
    });
  });
}

test('CA0: com a flag desligada o banco e o limitador têm zero chamadas no orçamento, com ou sem cupom', TAG, async (t) => {
  const pool = espiaoDePool();
  const limitador = limitadorEspiao();
  const { app, fechar } = await construirAppTeste({
    comBanco: false, pool, pedidos: { limitador }, dominios: { limitador },
  });
  t.after(fechar);
  assert.equal((await orcar(M, app)).statusCode, 200);
  assert.equal((await orcar({ ...M, cupom: 'PROMO030' }, app)).statusCode, 400);
  assert.deepEqual(pool.chamadas, []);
  assert.equal(limitador.chamadas.length, 0);
});

test('CA0: com a flag desligada a resposta do orçamento é a de hoje, sem o campo cupom', TAG, async (t) => {
  const { app, fechar } = await construirAppTeste({ comBanco: false });
  t.after(fechar);
  const resposta = await orcar(M, app);
  assert.equal(resposta.statusCode, 200);
  assert.equal('cupom' in resposta.json(), false);
  assert.deepEqual(resposta.json(), await semCupom(M));
});
