// CIT-100: `calcularCupom` (D1), função pura em `src/precos/cupom.js`. Só vale o maior desconto, na 1ª fatura de
// contas, com o piso de R$ 5,00 do Asaas. Cenário M = 2× 5 GB mensal (tabela do ciclo 2352, normal 2000);
// Cenário A = 2× 5 GB anual (tabela do ciclo 28224, normal 19200). Dados fictícios.
// Contrato assumido: `calcularCupom({ codigo, tipo, valor }, { ciclo, totais })` devolve
// `{ codigo, situacao: 'aplicado', desconto_centavos, primeira_fatura_centavos }` ou `{ codigo, situacao: 'nao_vantajoso' }`
// (o segundo argumento é o próprio orçamento de `calcularOrcamento`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calcularOrcamento } from '../src/precos/servico.js';
import { calcularCupom, normalizarCupom } from '../src/precos/cupom.js';

const TAG = { tag: '@CIT-100' };

const M = calcularOrcamento({ ciclo: 'mensal', contas: { '5gb': 2 } });
const A = calcularOrcamento({ ciclo: 'anual', contas: { '5gb': 2 } });

const PROMO010 = { codigo: 'PROMO010', tipo: 'percentual', valor: 10 };
const PROMO030 = { codigo: 'PROMO030', tipo: 'percentual', valor: 30 };
const PROMO040 = { codigo: 'PROMO040', tipo: 'percentual', valor: 40 };
const PROMO090 = { codigo: 'PROMO090', tipo: 'percentual', valor: 90 };
const FIXO0005 = { codigo: 'FIXO0005', tipo: 'fixo', valor: 500 };

test('CA1: o Cenário M tem tabela do ciclo de 2352 e normal de 2000', TAG, () => {
  assert.equal(M.totais.tabela_mensal_centavos, 2352);
  assert.equal(M.totais.recorrente_ciclo_centavos, 2000);
});

test('CA6: o Cenário A tem tabela do ciclo de 28224 (2352 × 12) e normal de 19200', TAG, () => {
  assert.equal(A.totais.tabela_mensal_centavos * 12, 28224);
  assert.equal(A.totais.recorrente_ciclo_centavos, 19200);
});

test('CA1: PROMO030 no Cenário M dá 1ª fatura 1646 e desconto exibido 354 (706 de desconto sobre a tabela)', TAG, () => {
  assert.deepEqual(calcularCupom(PROMO030, M), {
    codigo: 'PROMO030', situacao: 'aplicado', desconto_centavos: 354, primeira_fatura_centavos: 1646,
  });
});

test('CA1: FIXO0005 no Cenário M dá 1ª fatura 1852 e desconto 148', TAG, () => {
  assert.deepEqual(calcularCupom(FIXO0005, M), {
    codigo: 'FIXO0005', situacao: 'aplicado', desconto_centavos: 148, primeira_fatura_centavos: 1852,
  });
});

test('CA1: PROMO090 no Cenário M cai no piso de 500 (2352 − 2117 = 235) e dá desconto 1500', TAG, () => {
  assert.deepEqual(calcularCupom(PROMO090, M), {
    codigo: 'PROMO090', situacao: 'aplicado', desconto_centavos: 1500, primeira_fatura_centavos: 500,
  });
});

test('CA6: PROMO010 no Cenário M (235 < 352 da economia padrão) é nao_vantajoso, sem valores', TAG, () => {
  assert.deepEqual(calcularCupom(PROMO010, M), { codigo: 'PROMO010', situacao: 'nao_vantajoso' });
});

test('CA6: PROMO030 no Cenário A (8467 < 9024 da economia padrão) é nao_vantajoso', TAG, () => {
  assert.deepEqual(calcularCupom(PROMO030, A), { codigo: 'PROMO030', situacao: 'nao_vantajoso' });
});

test('CA6: PROMO040 no Cenário A dá 1ª fatura 16934 e desconto 2266', TAG, () => {
  assert.deepEqual(calcularCupom(PROMO040, A), {
    codigo: 'PROMO040', situacao: 'aplicado', desconto_centavos: 2266, primeira_fatura_centavos: 16934,
  });
});

test('CA6: com o cupom igual ao desconto padrão (1ª fatura = normal) o cupom não ganha', TAG, () => {
  // fixo de 352 sobre a tabela 2352 dá exatamente 2000
  assert.equal(calcularCupom({ codigo: 'IGUAL', tipo: 'fixo', valor: 352 }, M).situacao, 'nao_vantajoso');
  assert.equal(calcularCupom({ codigo: 'IGUAL', tipo: 'fixo', valor: 353 }, M).situacao, 'aplicado');
});

test('CA6: com normal ≤ 500 o cupom nunca ganha, nem o de 90%', TAG, () => {
  const baixo = { ciclo: 'mensal', totais: { tabela_mensal_centavos: 588, recorrente_ciclo_centavos: 500 } };
  const menor = { ciclo: 'mensal', totais: { tabela_mensal_centavos: 470, recorrente_ciclo_centavos: 400 } };
  assert.equal(calcularCupom(PROMO090, baixo).situacao, 'nao_vantajoso');
  assert.equal(calcularCupom(PROMO090, menor).situacao, 'nao_vantajoso');
  assert.equal(calcularCupom(FIXO0005, baixo).situacao, 'nao_vantajoso');
});

test('CA1: o piso vale também no cupom fixo maior que a tabela', TAG, () => {
  const resultado = calcularCupom({ codigo: 'ENORME', tipo: 'fixo', valor: 999999 }, M);
  assert.equal(resultado.primeira_fatura_centavos, 500);
  assert.equal(resultado.desconto_centavos, 1500);
});

test('CA1: normalizarCupom tira os espaços das pontas e põe em caixa alta', TAG, () => {
  assert.equal(normalizarCupom('  promo030 '), 'PROMO030');
  assert.equal(normalizarCupom('Fixo_5-a'), 'FIXO_5-A');
});
