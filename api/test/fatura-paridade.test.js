// CIT-86 (CA6): paridade da regra da URL de fatura entre a API (`src/pedidos/fatura.js`) e as
// cópias do front (`assets/checkout.js`, `assets/pedido.js` e `assets/painel.js`). O front é
// script clássico sem `export`: o teste extrai `HOSTS_FATURA` (a linha da constante) e
// `urlFaturaSegura` (de `function urlFaturaSegura(` até a `}` na coluna 0) pelo texto e os
// roda em `node:vm`, como em `dominio-paridade.test.js`. Trecho não encontrado → falha clara.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { HOSTS_FATURA, urlFaturaSegura } from '../src/pedidos/fatura.js';

const ARQUIVOS = ['checkout.js', 'pedido.js', 'painel.js'];
const TAG = { tag: '@CIT-86' };

function extrair(arquivo) {
  const codigo = readFileSync(new URL(`../../assets/${arquivo}`, import.meta.url), 'utf8');
  const hosts = codigo.match(/^const HOSTS_FATURA = .*;$/m);
  assert.ok(hosts, `HOSTS_FATURA não encontrada em assets/${arquivo}`);
  const inicio = codigo.indexOf('function urlFaturaSegura(');
  assert.notEqual(inicio, -1, `urlFaturaSegura não encontrada em assets/${arquivo}`);
  const fim = codigo.indexOf('\n}', inicio);
  assert.notEqual(fim, -1, `fim de urlFaturaSegura (} na coluna 0) não encontrado em assets/${arquivo}`);
  const fonte = `${hosts[0]}\n${codigo.slice(inicio, fim + 2)}\n;({ HOSTS_FATURA, urlFaturaSegura })`;
  return vm.runInNewContext(fonte, { URL });
}

const URLS = [
  'https://www.asaas.com/i/stub1', 'https://sandbox.asaas.com/i/stub1', 'https://www.asaas.com/b/pdf/stub1',
  'https://www.asaas.com/comprovantes/stub1', 'https://WWW.ASAAS.COM/i/stub1', 'https://evil.com/i/x',
  'https://www.asaas.com:8443/i/x', 'https://www.asaas.com:443/i/x', 'http://www.asaas.com/i/x',
  'https://usuario:senha@www.asaas.com/i/x', 'https://www.asaas.com.evil.com/i/x', 'https://asaas.com/i/x',
  'javascript:alert(1)', '//www.asaas.com/i/x', '', 'nao-e-url', null, undefined, 42,
];

for (const arquivo of ARQUIVOS) {
  test(`CIT-86 CA6: HOSTS_FATURA e urlFaturaSegura de assets/${arquivo} iguais aos da API`, TAG, () => {
    const front = extrair(arquivo);
    assert.deepEqual([...front.HOSTS_FATURA], HOSTS_FATURA);
    for (const url of URLS) {
      assert.equal(front.urlFaturaSegura(url), urlFaturaSegura(url), `urlFaturaSegura(${JSON.stringify(url)})`);
    }
  });
}
