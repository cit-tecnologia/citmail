// CIT-98: regras, documento, cabeçalhos do Caddy e .gitignore (CA2, CA4, CA6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ler = (rel) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
const regras = ler('scripts/zap/regras.tsv').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
const doc = ler('docs/seguranca/zap-CIT-98.md');
const readme = ler('scripts/zap/README.md');
const caddy = ler('api/deploy/comum/cabecalhos.caddy');

function corpo(nome) {
  const inicio = caddy.search(new RegExp(`^\\(${nome}\\)\\s*\\{`, 'm'));
  assert.ok(inicio >= 0, `snippet ${nome}`);
  let nivel = 0;
  for (let i = caddy.indexOf('{', inicio); i < caddy.length; i += 1) {
    if (caddy[i] === '{') nivel += 1;
    else if (caddy[i] === '}' && --nivel === 0) return caddy.slice(caddy.indexOf('{', inicio) + 1, i);
  }
  throw new Error('sem fechamento');
}

test('CIT-98 CA2: cada regra tem id numérico, ação válida, comentário e consta no documento', () => {
  assert.ok(regras.length > 0);
  for (const linha of regras) {
    const [id, acao, comentario] = linha.split('\t');
    assert.match(id, /^\d+$/);
    assert.ok(['IGNORE', 'WARN', 'FAIL'].includes(acao), `ação inválida: ${linha}`);
    assert.ok(comentario?.trim(), `regra sem comentário: ${id}`);
    assert.ok(doc.includes(`| ${id} |`), `regra ${id} sem linha no documento`);
  }
});

test('CIT-98 CA2: nenhum IGNORE para regra classificada como High no documento', () => {
  for (const linha of doc.split('\n').filter((l) => /^\| \d+ \|/.test(l))) {
    const celulas = linha.split('|').map((c) => c.trim());
    if (celulas[3] === 'High') {
      const regra = regras.find((r) => r.startsWith(`${celulas[1]}\t`));
      assert.ok(!regra || !regra.includes('\tIGNORE\t'), `regra High ignorada: ${celulas[1]}`);
    }
  }
});

for (const nome of ['csp_site', 'csp_api']) {
  test(`CIT-98 CA4: (${nome}) tem HSTS de 1 dia, nosniff, no-referrer e -Server, uma vez cada, fora dos matchers`, () => {
    const c = corpo(nome);
    for (const re of [/Strict-Transport-Security\s+"max-age=86400"/g, /X-Content-Type-Options\s+"nosniff"/g, /Referrer-Policy\s+"no-referrer"/g, /^\s*header\s+-Server\s*$/gm]) {
      assert.equal((c.match(re) ?? []).length, 1, `${nome}: ${re}`);
    }
    assert.doesNotMatch(c, /includeSubDomains|preload/i);
    const bloco = /header\s*\{[^}]*Strict-Transport-Security[^}]*\}/.exec(c);
    assert.ok(bloco, 'bloco de HSTS');
    assert.doesNotMatch(bloco[0], /header\s+@/);
    assert.doesNotMatch(bloco[0], /-Server/, '-Server vai em diretiva própria');
  });
}

test('CIT-98 CA6: documento e README sem dado de ambiente', () => {
  for (const texto of [doc, readme]) {
    const ips = (texto.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []).filter((ip) => ip !== '127.0.0.1');
    assert.deepEqual(ips, []);
    assert.doesNotMatch(texto, /\/var\/www|ssh -p|^Server:/m);
  }
});

test('CIT-98 CA6: .gitignore com zap-relatorios/ e zap-wrk/', () => {
  const linhas = ler('.gitignore').split('\n');
  assert.ok(linhas.includes('zap-relatorios/'));
  assert.ok(linhas.includes('zap-wrk/'));
});

test('CIT-98: o README e o documento registram o service token do Access e as limitações dos cabeçalhos', () => {
  for (const texto of [doc, readme]) {
    assert.match(texto, /Cloudflare Access/);
    assert.match(texto, /CF_ACCESS_CLIENT_ID/);
  }
  assert.match(doc, /Server: Caddy/);
  assert.match(doc, /Referrer-Policy.*duplicad/i);
});
