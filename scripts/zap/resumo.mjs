// CIT-98: classifica o JSON do zap-baseline.py. Uso: node scripts/zap/resumo.mjs <zap.json> [host esperado]
// Imprime e escreve em $GITHUB_STEP_SUMMARY só id, nome, risco e contagem por regra (nunca URL, evidence, param nem otherinfo).
// Saída: 1 com alerta de riskcode 3 (High); 2 com JSON ausente, inválido, de estrutura inesperada ou sem nenhum site analisado
// (com o host esperado, sem nenhum site desse host); 0 nos demais casos. Relatório vazio nunca é verde.
import { appendFileSync, readFileSync } from 'node:fs';

const RISCOS = { 0: 'Informational', 1: 'Low', 2: 'Medium', 3: 'High' };

function falhar(mensagem) {
  console.error(`::error::${mensagem}`);
  process.exit(2);
}

const caminho = process.argv[2];
if (!caminho) falhar('uso: node scripts/zap/resumo.mjs <zap.json>');

let json;
try {
  json = JSON.parse(readFileSync(caminho, 'utf8'));
} catch {
  falhar('relatório do ZAP ausente ou inválido');
}
if (!json || !Array.isArray(json.site)) falhar('relatório do ZAP com estrutura inesperada');

const esperado = process.argv[3];
const analisados = json.site.filter((s) => s && (!esperado || s['@host'] === esperado || String(s['@name'] ?? '').includes(`//${esperado}`)));
if (analisados.length === 0) falhar('relatório do ZAP sem nenhum site analisado (varredura vazia ou bloqueada)');

const regras = new Map();
for (const site of json.site) {
  if (!site || !Array.isArray(site.alerts)) falhar('relatório do ZAP com estrutura inesperada');
  for (const alerta of site.alerts) {
    const risco = Number(alerta?.riskcode);
    const id = String(alerta?.pluginid ?? '');
    if (!Number.isInteger(risco) || risco < 0 || risco > 3 || !/^\d+$/.test(id)) falhar('alerta do ZAP com estrutura inesperada');
    const quantidade = Number(alerta.count) || (Array.isArray(alerta.instances) ? alerta.instances.length : 1);
    const nome = String(alerta.alert ?? alerta.name ?? '').replace(/[|\r\n]/g, ' ');
    const atual = regras.get(id) ?? { id, nome, risco, quantidade: 0 };
    atual.quantidade += quantidade;
    regras.set(id, atual);
  }
}

const lista = [...regras.values()].sort((a, b) => b.risco - a.risco || Number(a.id) - Number(b.id));
const porRisco = [3, 2, 1, 0].map((r) => `${RISCOS[r]}: ${lista.filter((x) => x.risco === r).length}`);
const linhas = [
  '### OWASP ZAP baseline (passivo)',
  '',
  `Regras por risco: ${porRisco.join(', ')}`,
  '',
  '| id | nome | risco | quantidade |',
  '|---|---|---|---|',
  ...lista.map((x) => `| ${x.id} | ${x.nome} | ${RISCOS[x.risco]} | ${x.quantidade} |`),
];
const texto = `${linhas.join('\n')}\n`;
console.log(texto);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, texto);

for (const x of lista.filter((r) => r.risco === 2)) {
  console.log(`::warning::ZAP: regra ${x.id} (${x.nome}) com risco Medium, ${x.quantidade} ocorrência(s)`);
}
const altos = lista.filter((r) => r.risco === 3);
if (altos.length > 0) {
  console.log(`::error::ZAP: ${altos.length} regra(s) com risco High (${altos.map((x) => x.id).join(', ')})`);
  process.exit(1);
}
