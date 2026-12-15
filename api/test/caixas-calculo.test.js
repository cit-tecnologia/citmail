// CIT-84 CA2 e CA3: função única da quantidade-alvo (`para`) e a prévia que a usa. Sem banco nem rede.
//
// SUPOSIÇÕES DE CONTRATO (plano CIT-84, regra 2; ajustar aqui se o módulo gravado divergir):
// - `api/src/caixas/calculo.js` exporta:
//   `calcularQuantidadeAlvo({ tipo, caixasDoTipo, pagas })` -> inteiro `max(caixasDoTipo + 1, pagas, minimo(tipo))`, onde
//   `caixasDoTipo` já inclui o titular (se for do tipo) e as adicionais `criando|ativa|excluindo`, SEM a caixa da própria
//   operação (quem chama é que não a conta); `minimo` vem de `precos/tabela.js` (2 para 5 GB, 1 para 25 e 50 GB);
//   `montarPrevia({ ciclo, contas, addons = {}, tipo, caixasDoTipo })` -> `{ de, para, mudaValor, valorAtualCentavos,
//   valorNovoCentavos, minimoAplicado }` com `contas` = quantidades pagas por tipo, e os valores iguais aos de
//   `calcularOrcamento(...).totais.recorrente_ciclo_centavos` (a mesma conta do `PUT`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calcularQuantidadeAlvo, montarPrevia } from '../src/caixas/calculo.js';
import { calcularOrcamento } from '../src/precos/servico.js';

const TAG = { tag: '@CIT-84' };
const recorrente = (ciclo, contas, addons = {}) => calcularOrcamento({ ciclo, contas, addons }).totais.recorrente_ciclo_centavos;

test('CIT-84 CA2: com licença a nomear (pagas > caixas), para = pagas e não muda a cobrança', TAG, () => {
  assert.equal(calcularQuantidadeAlvo({ tipo: '5gb', caixasDoTipo: 1, pagas: 2 }), 2);
});

test('CIT-84 CA2: quem paga 2 x 5 GB e tem o titular cria a 2ª com para = pagas (sem nova cobrança)', TAG, () => {
  const previa = montarPrevia({ ciclo: 'mensal', contas: { '5gb': 2 }, tipo: '5gb', caixasDoTipo: 1 });
  assert.equal(previa.de, 2);
  assert.equal(previa.para, 2);
  assert.equal(previa.mudaValor, false);
});

test('CIT-84 CA2: com 2 x 5 GB pagas e 2 caixas, a 3ª cobra 3 contas', TAG, () => {
  const previa = montarPrevia({ ciclo: 'mensal', contas: { '5gb': 2 }, tipo: '5gb', caixasDoTipo: 2 });
  assert.equal(previa.de, 2);
  assert.equal(previa.para, 3);
  assert.equal(previa.mudaValor, true);
  assert.equal(previa.valorAtualCentavos, recorrente('mensal', { '5gb': 2 }));
  assert.equal(previa.valorNovoCentavos, recorrente('mensal', { '5gb': 3 }));
});

test('CIT-84 CA2: de 4 para 5 contas de 5 GB no mensal, de R$ 40,00 para R$ 47,50 (volume de 5%)', TAG, () => {
  const previa = montarPrevia({ ciclo: 'mensal', contas: { '5gb': 4 }, tipo: '5gb', caixasDoTipo: 4 });
  assert.equal(previa.para, 5);
  assert.equal(previa.valorAtualCentavos, 4000);
  assert.equal(previa.valorNovoCentavos, 4750);
});

test('CIT-84 CA2: no anual o preço unitário é o do ciclo, sem volume', TAG, () => {
  const previa = montarPrevia({ ciclo: 'anual', contas: { '5gb': 4 }, tipo: '5gb', caixasDoTipo: 4 });
  assert.equal(previa.valorNovoCentavos, recorrente('anual', { '5gb': 5 }));
  assert.equal(previa.valorNovoCentavos - previa.valorAtualCentavos, recorrente('anual', { '5gb': 5 }) - recorrente('anual', { '5gb': 4 }));
});

test('CIT-84 CA2: a 1ª caixa de 5 GB de quem só tem 25 GB cobra 2 (mínimo do tipo) e sinaliza o aviso', TAG, () => {
  const previa = montarPrevia({ ciclo: 'mensal', contas: { '25gb': 1 }, tipo: '5gb', caixasDoTipo: 0 });
  assert.equal(previa.de, 0);
  assert.equal(previa.para, 2);
  assert.equal(previa.minimoAplicado, true);
  assert.equal(previa.valorNovoCentavos, recorrente('mensal', { '25gb': 1, '5gb': 2 }));
});

test('CIT-84 CA2: o mínimo de 25 GB e 50 GB é 1', TAG, () => {
  assert.equal(calcularQuantidadeAlvo({ tipo: '25gb', caixasDoTipo: 0, pagas: 0 }), 1);
  assert.equal(calcularQuantidadeAlvo({ tipo: '50gb', caixasDoTipo: 0, pagas: 0 }), 1);
});

test('CIT-84 CA2: o titular de outro tamanho não conta como caixa do tipo', TAG, () => {
  // titular de 25 GB, paga 1 x 25 GB: a 2ª de 25 GB cobra 2; uma de 5 GB não depende dele
  assert.equal(calcularQuantidadeAlvo({ tipo: '25gb', caixasDoTipo: 1, pagas: 1 }), 2);
  assert.equal(calcularQuantidadeAlvo({ tipo: '5gb', caixasDoTipo: 0, pagas: 0 }), 2);
});

test('CIT-84 CA3: o valor da prévia é o que o PUT envia (mesma conta de calcularOrcamento, com add-ons)', TAG, () => {
  const addons = { grupoEmail: 1 };
  const previa = montarPrevia({ ciclo: 'mensal', contas: { '5gb': 2 }, addons, tipo: '5gb', caixasDoTipo: 2 });
  assert.equal(previa.valorNovoCentavos, recorrente('mensal', { '5gb': 3 }, addons));
});

test('CIT-84 CA2: a função é pura (mesma entrada, mesma saída, sem alterar a entrada)', TAG, () => {
  const entrada = Object.freeze({ tipo: '5gb', caixasDoTipo: 3, pagas: 2 });
  assert.equal(calcularQuantidadeAlvo(entrada), calcularQuantidadeAlvo(entrada));
  assert.equal(calcularQuantidadeAlvo(entrada), 4);
});
