// CIT-93: job `publicar-api` do workflow de produção. Sem parser YAML: o arquivo é lido como texto,
// comentários são descartados e as asserções sobre comandos valem só dentro de blocos `run:` (e as
// de condição só na linha `if:` do job), localizados por texto e recuo (mesmo método de
// `homologacao-workflow.test.js`). Sem rede.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const caminho = fileURLToPath(new URL('../../.github/workflows/publicar-producao.yml', import.meta.url));
const bruto = await readFile(caminho, 'utf8');

const recuo = (linha) => linha.length - linha.trimStart().length;
const ehComentario = (linha) => linha.trim().startsWith('#');

// linhas sem os comentários de linha inteira
const linhas = bruto.split('\n').filter((linha) => !ehComentario(linha));
const indiceJobs = linhas.findIndex((linha) => linha === 'jobs:');
assert.ok(indiceJobs !== -1, 'era esperada a chave jobs:');
const topo = linhas.slice(0, indiceJobs).join('\n');

// bloco de um job: da chave com 2 espaços até a próxima chave com 2 espaços
function blocoDoJob(nome) {
  const inicio = linhas.findIndex((linha) => linha === `  ${nome}:`);
  assert.ok(inicio !== -1, `era esperado o job ${nome}`);
  let fim = linhas.length;
  for (let i = inicio + 1; i < linhas.length; i += 1) {
    if (/^ {2}\S[^:]*:\s*$/.test(linhas[i]) || /^\S/.test(linhas[i])) {
      fim = i;
      break;
    }
  }
  return linhas.slice(inicio, fim);
}

// conteúdo de cada `run:` do bloco (texto multilinha ou valor na própria linha)
function blocosRun(bloco) {
  const resultado = [];
  for (let i = 0; i < bloco.length; i += 1) {
    const m = /^(\s*(?:- )?)run:\s*(.*)$/.exec(bloco[i]);
    if (!m) continue;
    const recuoChave = m[1].length;
    const valor = m[2].trim();
    if (valor && !/^[|>][+-]?$/.test(valor)) {
      resultado.push(valor);
      continue;
    }
    const corpo = [];
    for (let j = i + 1; j < bloco.length; j += 1) {
      if (bloco[j].trim() !== '' && recuo(bloco[j]) <= recuoChave) break;
      corpo.push(bloco[j]);
    }
    resultado.push(corpo.join('\n'));
  }
  return resultado;
}

// steps do job: cada um começa numa linha com `      - `
function stepsDoJob(job) {
  const inicioSteps = job.findIndex((linha) => linha === '    steps:');
  assert.ok(inicioSteps !== -1, 'era esperado steps: no job');
  const steps = [];
  for (const linha of job.slice(inicioSteps + 1)) {
    if (/^ {6}- /.test(linha)) steps.push([linha]);
    else if (steps.length) steps[steps.length - 1].push(linha);
  }
  return steps;
}

const jobApi = blocoDoJob('publicar-api');
const jobTestes = blocoDoJob('testes');
const textoJobApi = jobApi.join('\n');
const runsApi = blocosRun(jobApi);
const textoRunsApi = runsApi.join('\n');

const URL_HEALTH = 'https://api.citmail.com.br/api/health';
const SUDO_INSTALADOR = 'sudo -n /usr/local/lib/citmail/implantar';

test('CIT-93 CA1: dispara por push de tag v*.*.* (sem branches) e por workflow_dispatch com input tag obrigatório', () => {
  assert.match(topo, /^on:\s*$/m);
  assert.match(topo, /^ {2}push:\s*$/m);
  assert.match(topo, /^ {4}tags:\s*(\[\s*['"]?v\*\.\*\.\*['"]?\s*\]|\n\s+- ['"]?v\*\.\*\.\*['"]?)\s*$/m);
  assert.doesNotMatch(topo, /^\s*branches:/m, 'o push não pode filtrar por branches');
  assert.match(topo, /^ {2}workflow_dispatch:\s*$/m);
  assert.match(topo, /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+tag:[\s\S]*?required: true/);
});

test('CIT-93 CA1: testes reaproveita testes.yml e permissões do workflow são só de leitura', () => {
  assert.ok(jobTestes.join('\n').includes('uses: ./.github/workflows/testes.yml'));
  assert.match(topo, /^permissions:\s*\n\s+contents: read\s*$/m);
});

test('CIT-93 CA1: publicar-api depende de testes, usa o environment producao e timeout de no máximo 15', () => {
  assert.match(textoJobApi, /^ {4}needs: testes\s*$/m);
  assert.match(textoJobApi, /name:\s*producao\s*$/m);
  assert.ok(textoJobApi.includes(URL_HEALTH), 'a url do environment deve ser o health público');
  const m = /^ {4}timeout-minutes:\s*(\d+)\s*$/m.exec(textoJobApi);
  assert.ok(m, 'era esperado timeout-minutes no job');
  assert.ok(Number(m[1]) > 0 && Number(m[1]) <= 15, `timeout-minutes ${m[1]} deve ser ≤ 15`);
});

test('CIT-93 CA1: o if: do job não depende de vars (avaliado antes do environment)', () => {
  for (const linha of jobApi.filter((l) => /^ {4}if:/.test(l))) {
    assert.ok(!linha.includes('vars.'), `if: do job com vars: ${linha.trim()}`);
  }
});

test('CIT-93 CA1: com a variable desligada só o 1º step roda e avisa no resumo', () => {
  const [primeiro] = stepsDoJob(jobApi);
  const texto = primeiro.join('\n');
  assert.match(texto, /^\s+if: vars\.API_PRODUCAO_HABILITADA != 'true'\s*$/m);
  assert.ok(texto.includes('GITHUB_STEP_SUMMARY'));
});

test('CIT-93 CA1: todos os demais steps só rodam com a variable ligada', () => {
  const [, ...demais] = stepsDoJob(jobApi);
  assert.ok(demais.length >= 4, 'esperados checkout, resolução da tag, sshpass, implantação e smoke');
  for (const step of demais) {
    assert.match(step.join('\n'), /^\s+if: vars\.API_PRODUCAO_HABILITADA == 'true'\s*$/m, `step sem o gate: ${step[0].trim()}`);
  }
});

test('CIT-93 CA1: checkout com histórico completo para a conferência com origin/main', () => {
  assert.match(textoJobApi, /actions\/checkout@[\s\S]*?fetch-depth: 0/);
});

test('CIT-93 CA1: tag, piso v1.1.0, sha e ancestralidade com origin/main validados antes de chamar o instalador', () => {
  const iChamada = runsApi.findIndex((run) => run.includes(SUDO_INSTALADOR));
  assert.ok(iChamada !== -1, `era esperado um run: com ${SUDO_INSTALADOR}`);
  const anteriores = runsApi.slice(0, iChamada).join('\n');
  const ate = `${anteriores}\n${runsApi[iChamada].slice(0, runsApi[iChamada].indexOf(SUDO_INSTALADOR))}`;
  const regexTag = ['^v[0-9]+\\.[0-9]+\\.[0-9]+$', '^v([0-9]+)\\.([0-9]+)\\.([0-9]+)$'];
  assert.ok(regexTag.some((r) => ate.includes(r)), 'regex da tag antes da chamada');
  assert.ok(ate.includes('^[0-9a-f]{40}$'), 'regex do sha antes da chamada');
  assert.match(ate, /\$\(\(10#\$maior\)\)" -lt 1\b[\s\S]*?\$\(\(10#\$maior\)\)" -eq 1\b[\s\S]*?\$\(\(10#\$menor\)\)" -lt 1\b/, 'piso v1.1.0 comparado (maior < 1, ou maior = 1 e menor < 1) antes da chamada');
  assert.match(ate, /merge-base --is-ancestor [^\n]*origin\/main/, 'ancestralidade com origin/main antes da chamada');
});

test('CIT-93 CA1: o instalador é chamado só por sudo -n com a tag e o sha', () => {
  const chamadas = textoRunsApi.split('\n').filter((l) => l.includes('/usr/local/lib/citmail/implantar'));
  assert.ok(chamadas.length >= 1);
  for (const linha of chamadas) {
    assert.ok(linha.includes(SUDO_INSTALADOR), `chamada sem sudo -n: ${linha.trim()}`);
    assert.match(linha, /"\$TAG"\s+"\$SHA"/, `esperados "$TAG" "$SHA": ${linha.trim()}`);
  }
});

test('CIT-93 CA1: smoke público por HTTPS conferindo status e banco', () => {
  const bloco = runsApi.find((run) => run.includes(URL_HEALTH));
  assert.ok(bloco, 'era esperado um run: com a URL pública do health');
  assert.ok(bloco.includes('curl -fsS'));
  assert.ok(bloco.includes('"status":"ok"'));
  assert.ok(bloco.includes('"banco":"ok"'));
});

test('CIT-93 CA1: smoke de CORS com a origem de produção e com a de homologação', () => {
  assert.ok(textoRunsApi.includes('Origin: https://citmail.com.br'));
  assert.ok(textoRunsApi.includes('Origin: https://novo.citmail.com.br'));
  assert.match(textoRunsApi, /access-control-allow-origin/i);
});

test('CIT-93 CA1: nenhum run do publicar-api usa rsync, -k, --insecure, set -x, printenv nem cita homolog', () => {
  assert.doesNotMatch(textoRunsApi, /\brsync\b/);
  assert.doesNotMatch(textoRunsApi, /(^|\s)-k\s/);
  assert.ok(!textoRunsApi.includes('--insecure'));
  assert.doesNotMatch(textoRunsApi, /homolog/i);
  assert.doesNotMatch(textoRunsApi, /StrictHostKeyChecking=no|UserKnownHostsFile=\/dev\/null/);
  for (const linha of textoRunsApi.split('\n')) {
    assert.doesNotMatch(linha, /\bset -[a-z]*x/);
    assert.doesNotMatch(linha, /^\s*(printenv|env)\s*$/);
  }
});

test('CIT-93 CA1: secrets e inputs só chegam ao shell por env:, nunca interpolados em run:', () => {
  assert.ok(!textoRunsApi.includes('${{ secrets.'));
  assert.ok(!textoRunsApi.includes('${{ inputs.'));
  assert.ok(!textoRunsApi.includes('${{ github.event.inputs'));
  assert.ok(!textoRunsApi.includes('${{ github.ref_name'));
  const comSecrets = linhas.filter((linha) => linha.includes('secrets.'));
  assert.ok(comSecrets.length > 0);
  for (const linha of comSecrets) {
    assert.match(linha, /^\s*[A-Z_][A-Z0-9_]*:\s*\$\{\{\s*secrets\.[A-Z_]+\s*\}\}\s*$/, `secret fora de env: ${linha.trim()}`);
  }
});

test('CIT-93 CA1: SSH_HOST, SSH_PORT, SSH_USER, USER_PASSWORD (SSHPASS) e SSH_KNOWN_HOSTS vêm de secrets, nunca de vars (o log público mostra variables)', () => {
  for (const [variavel, secret] of [['SSH_HOST', 'SSH_HOST'], ['SSH_PORT', 'SSH_PORT'], ['SSH_USER', 'SSH_USER'], ['SSHPASS', 'USER_PASSWORD'], ['SSH_KNOWN_HOSTS', 'SSH_KNOWN_HOSTS']]) {
    assert.match(textoJobApi, new RegExp(`^\\s+${variavel}:\\s*\\$\\{\\{\\s*secrets\\.${secret}\\s*\\}\\}\\s*$`, 'm'), `${variavel} fora de secrets.${secret}`);
  }
  assert.ok(!/\bvars\.SSH_/.test(textoJobApi), 'SSH_* não pode vir de vars');
});

test('CIT-93 CA1: toda action fixada por SHA com comentário de versão', () => {
  const usos = linhas.filter((linha) => /^\s*(- )?uses:/.test(linha) && !/uses:\s*\.\//.test(linha));
  assert.ok(usos.length > 0);
  for (const linha of usos) {
    assert.match(linha, /uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+# v/, `action sem SHA fixado: ${linha.trim()}`);
  }
});

test('CIT-93 CA1: concurrency publicar-producao no workflow, sem cancelar implantação em curso', () => {
  assert.match(topo, /^concurrency:\s*$/m);
  assert.match(topo, /group: publicar-producao\b/);
  assert.match(topo, /cancel-in-progress: false/);
  assert.ok(!textoJobApi.includes('concurrency:'));
});
