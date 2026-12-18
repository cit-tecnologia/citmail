// CIT-62 (CA8 do plano): `VERSAO_TERMOS` e `TERMOS_MINUTA` (api/src/pedidos/aceite.js) em
// paridade com `termos.html`. Padrão de `precos-paridade.test.js`: lê o arquivo do front.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PRIVACIDADE_PROVISORIA, TERMOS_MINUTA, VERSAO_TERMOS } from '../src/pedidos/aceite.js';

const html = readFileSync(new URL('../../termos.html', import.meta.url), 'utf8');

function textoDoParagrafo(id) {
  const encontrado = new RegExp(`<p[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</p>`).exec(html);
  assert.ok(encontrado, `termos.html precisa ter o parágrafo #${id}`);
  return encontrado[1].replace(/<[^>]+>/g, '').trim();
}

for (const id of ['termosVersao', 'termosVersaoFim']) {
  test(`CA8: #${id} de termos.html exibe a versão vigente do servidor`, () => {
    const escapada = VERSAO_TERMOS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(textoDoParagrafo(id), new RegExp(`^Versão ${escapada}(\\s|$)`));
  });
}

test('CA8: TERMOS_MINUTA é verdadeira exatamente quando termos.html traz "(minuta)"', () => {
  assert.equal(TERMOS_MINUTA, /\(minuta\)/.test(html));
});

// CIT-488: o site público (apex ou www) só entra no mapa `ORIGENS_API` do front com os termos e a Política finais.
const ASSETS = new URL('../../assets/', import.meta.url);
const ORIGEM_PUBLICA = /['"`]https:\/\/(?:www\.)?citmail\.com\.br['"`]/;

function mapasDeOrigens() {
  return readdirSync(ASSETS)
    .filter((nome) => nome.endsWith('.js'))
    .map((nome) => ({ nome, codigo: readFileSync(new URL(nome, ASSETS), 'utf8') }))
    .filter(({ codigo }) => codigo.includes('ORIGENS_API'))
    .map(({ nome, codigo }) => {
      const encontrado = /const ORIGENS_API = Object\.freeze\(\{([\s\S]*?)\}\)/.exec(codigo);
      assert.ok(encontrado, `assets/${nome} usa ORIGENS_API fora do formato esperado`);
      return { nome, mapa: encontrado[1] };
    });
}

function mapaPermitido(mapa, { termosMinuta, privacidadeProvisoria }) {
  return !ORIGEM_PUBLICA.test(mapa) || (!termosMinuta && !privacidadeProvisoria);
}

test('CIT-488: apex ou www em ORIGENS_API exige TERMOS_MINUTA e PRIVACIDADE_PROVISORIA falsas', { tag: '@CIT-488' }, () => {
  const mapas = mapasDeOrigens();
  assert.ok(mapas.length > 0, 'nenhum mapa ORIGENS_API encontrado em assets/');
  for (const { nome, mapa } of mapas) {
    assert.ok(
      mapaPermitido(mapa, { termosMinuta: TERMOS_MINUTA, privacidadeProvisoria: PRIVACIDADE_PROVISORIA }),
      `assets/${nome}: site público no mapa com termos em minuta ou Política provisória`,
    );
  }
});

test('CIT-488: a trava do mapa reprova apex e www com qualquer das duas marcas e aceita staging', { tag: '@CIT-488' }, () => {
  for (const origem of ['https://citmail.com.br', 'https://www.citmail.com.br']) {
    const mapa = `'http://localhost:4200': 'http://localhost:4200', '${origem}': 'https://api.citmail.com.br'`;
    assert.equal(mapaPermitido(mapa, { termosMinuta: true, privacidadeProvisoria: false }), false);
    assert.equal(mapaPermitido(mapa, { termosMinuta: false, privacidadeProvisoria: true }), false);
    assert.equal(mapaPermitido(mapa, { termosMinuta: false, privacidadeProvisoria: false }), true);
  }
  const staging = "'https://staging.citmail.com.br': 'https://staging.citmail.com.br'";
  assert.equal(mapaPermitido(staging, { termosMinuta: true, privacidadeProvisoria: true }), true);
});
