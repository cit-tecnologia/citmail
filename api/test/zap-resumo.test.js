// CIT-98: scripts/zap/resumo.mjs roda como processo contra a fixture fictícia (CA1, CA2, CA3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/zap/resumo.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/zap-exemplo.json', import.meta.url));
const dados = JSON.parse(readFileSync(fixture, 'utf8'));

function rodar(arquivo, host) {
  const pasta = mkdtempSync(join(tmpdir(), 'zap-'));
  const summary = join(pasta, 'summary.md');
  writeFileSync(summary, '');
  const r = spawnSync(process.execPath, [script, arquivo, ...(host ? [host] : [])], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
  });
  const resumo = readFileSync(summary, 'utf8');
  rmSync(pasta, { recursive: true });
  return { ...r, resumo };
}

function semAlerta(riskcode) {
  const pasta = mkdtempSync(join(tmpdir(), 'zap-'));
  const copia = structuredClone(dados);
  copia.site[0].alerts = copia.site[0].alerts.filter((a) => a.riskcode !== riskcode);
  const arquivo = join(pasta, 'zap.json');
  writeFileSync(arquivo, JSON.stringify(copia));
  return { arquivo, pasta };
}

test('CIT-98 CA1: sai 1 com um alerta High', () => {
  const r = rodar(fixture);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /::error::ZAP: 1 regra\(s\) com risco High \(40012\)/);
});

test('CIT-98 CA1/CA2: sem High, sai 0 e o Medium vira ::warning::', () => {
  const { arquivo, pasta } = semAlerta('3');
  const r = rodar(arquivo);
  rmSync(pasta, { recursive: true });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /::warning::ZAP: regra 10038 .*Medium/);
  assert.doesNotMatch(r.stdout, /::error::/);
});

test('CIT-98 CA1: sem High nem Medium, sai 0 sem aviso', () => {
  const { arquivo, pasta } = semAlerta('3');
  const copia = JSON.parse(readFileSync(arquivo, 'utf8'));
  copia.site[0].alerts = copia.site[0].alerts.filter((a) => a.riskcode === '1');
  writeFileSync(arquivo, JSON.stringify(copia));
  const r = rodar(arquivo);
  rmSync(pasta, { recursive: true });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stdout, /::warning::/);
});

test('CIT-98 CA1: JSON ausente, inválido ou de estrutura inesperada sai 2 (falha fechada)', () => {
  const pasta = mkdtempSync(join(tmpdir(), 'zap-'));
  assert.equal(rodar(join(pasta, 'nao-existe.json')).status, 2);
  const invalido = join(pasta, 'invalido.json');
  writeFileSync(invalido, '{nao e json');
  assert.equal(rodar(invalido).status, 2);
  const inesperado = join(pasta, 'inesperado.json');
  writeFileSync(inesperado, JSON.stringify({ site: [{ alerts: [{ pluginid: '1', riskcode: 'x' }] }] }));
  assert.equal(rodar(inesperado).status, 2);
  rmSync(pasta, { recursive: true });
});

test('CIT-98 CA3: saída e summary só trazem id, nome, risco e contagem (sem URL, evidence, param nem otherinfo)', () => {
  const r = rodar(fixture);
  assert.match(r.resumo, /\| 40012 \| Cross Site Scripting \(Reflected\) \| High \| 1 \|/);
  assert.match(r.resumo, /\| 10038 \| .* \| Medium \| 2 \|/);
  assert.match(r.resumo, /\| 10049 \| Non-Storable Content \| Low \| 3 \|/);
  for (const proibido of ['exemplo.invalid', 'segredo-uri-fixture', 'param-fixture', 'evidencia-fixture', 'otherinfo-fixture']) {
    assert.ok(!r.stdout.includes(proibido), `stdout vazou ${proibido}`);
    assert.ok(!r.resumo.includes(proibido), `summary vazou ${proibido}`);
  }
});

test('CIT-98 CA1: relatório sem nenhum site analisado sai 2, nunca verde', () => {
  const pasta = mkdtempSync(join(tmpdir(), 'zap-'));
  const vazio = join(pasta, 'vazio.json');
  writeFileSync(vazio, JSON.stringify({ site: [] }));
  assert.equal(rodar(vazio).status, 2);
  rmSync(pasta, { recursive: true });
});

test('CIT-98 CA1: com o host esperado, só vale site desse host (página do Access vira outro host)', () => {
  assert.equal(rodar(fixture, 'exemplo.invalid').status, 1);
  const r = rodar(fixture, 'novo.exemplo.test');
  assert.equal(r.status, 2);
  assert.match(r.stderr + r.stdout, /sem nenhum site analisado/);
});

function comAlertas(alertas, site = {}) {
  const pasta = mkdtempSync(join(tmpdir(), 'zap-'));
  const arquivo = join(pasta, 'zap.json');
  writeFileSync(arquivo, JSON.stringify({ site: [{ '@name': 'https://exemplo.invalid', '@host': 'exemplo.invalid', ...site, alerts: alertas }] }));
  return { arquivo, pasta };
}

test('CIT-98 CA1: mesma regra com risco diferente não esconde o High (agrupa por id, risco e nome)', () => {
  const { arquivo, pasta } = comAlertas([
    { pluginid: '10055', alert: 'CSP', riskcode: '2', count: '1' },
    { pluginid: '10055', alert: 'CSP', riskcode: '3', count: '1' },
  ]);
  const r = rodar(arquivo);
  rmSync(pasta, { recursive: true });
  assert.equal(r.status, 1);
  assert.match(r.resumo, /\| 10055 \| CSP \| High \| 1 \|/);
  assert.match(r.resumo, /\| 10055 \| CSP \| Medium \| 1 \|/);
});

test('CIT-98 CA1: o host esperado é comparado por hostname, não por prefixo', () => {
  const { arquivo, pasta } = comAlertas([{ pluginid: '1', alert: 'x', riskcode: '1', count: '1' }], { '@host': 'outro.test', '@name': 'https://exemplo.invalid.atacante.test' });
  assert.equal(rodar(arquivo, 'exemplo.invalid').status, 2);
  rmSync(pasta, { recursive: true });
});

test('CIT-98 CA2: regra IGNORE de regras.tsv aparece como aceita e não gera ::warning::; High nunca é aceito', () => {
  const { arquivo, pasta } = comAlertas([
    { pluginid: '10049', alert: 'Storable', riskcode: '2', count: '1' },
    { pluginid: '10096', alert: 'Timestamp', riskcode: '3', count: '1' },
  ]);
  const r = rodar(arquivo);
  rmSync(pasta, { recursive: true });
  assert.match(r.resumo, /\| 10049 \| Storable \| Medium \| 1 \| aceito \|/);
  assert.doesNotMatch(r.stdout, /::warning::/);
  assert.match(r.resumo, /\| 10096 \| Timestamp \| High \| 1 \| +\|/);
  assert.equal(r.status, 1);
});
