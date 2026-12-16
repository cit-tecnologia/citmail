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

// CIT-404: jobs `publicar-site` e `smoke-site` (site em https://citmail.com.br, modo local)
const jobSite = blocoDoJob('publicar-site');
const textoJobSite = jobSite.join('\n');
const runsSite = blocosRun(jobSite);
const textoRunsSite = runsSite.join('\n');
const jobSmoke = blocoDoJob('smoke-site');
const textoJobSmoke = jobSmoke.join('\n');
const runsSmoke = blocosRun(jobSmoke);
const GATE_API = /^\s+if: vars\.API_PRODUCAO_HABILITADA == 'true'\s*$/m;
const GATE_SITE = /^\s+if: vars\.SITE_PRODUCAO_HABILITADA == 'true'\s*$/m;

test('CIT-404 CA1: publicar-api expõe o output publicado, gravado só depois do smoke e com a variable ligada', () => {
  assert.match(textoJobApi, /^ {4}outputs:\s*\n\s+publicado: \$\{\{ steps\.[\w-]+\.outputs\.publicado \}\}\s*$/m);
  const steps = stepsDoJob(jobApi);
  const ultimo = steps[steps.length - 1].join('\n');
  assert.match(ultimo, GATE_API);
  assert.ok(ultimo.includes('publicado=true'));
  assert.ok(ultimo.includes('GITHUB_OUTPUT'));
  const iSmoke = steps.findIndex((s) => s.join('\n').includes(URL_HEALTH) && s.join('\n').includes('curl -fsS'));
  assert.ok(iSmoke !== -1 && iSmoke < steps.length - 1, 'o output vem depois do smoke da API');
});

test('CIT-404 CA1: publicar-site depende do publicar-api pelo output publicado e usa o environment producao com a url do site', () => {
  assert.match(textoJobSite, /^ {4}needs: publicar-api\s*$/m);
  assert.match(textoJobSite, /^ {4}if: needs\.publicar-api\.outputs\.publicado == 'true'\s*$/m);
  assert.match(textoJobSite, /name:\s*producao\s*$/m);
  assert.match(textoJobSite, /url: https:\/\/citmail\.com\.br\/\s*$/m);
  const m = /^ {4}timeout-minutes:\s*(\d+)\s*$/m.exec(textoJobSite);
  assert.ok(m && Number(m[1]) > 0 && Number(m[1]) <= 15, 'timeout-minutes até 15');
  for (const linha of jobSite.filter((l) => /^ {4}if:/.test(l))) {
    assert.ok(!linha.includes('vars.'), `if: do job com vars: ${linha.trim()}`);
  }
});

test('CIT-404 CA1: variable desligada avisa no resumo e todos os demais steps do publicar-site têm o gate SITE_PRODUCAO_HABILITADA', () => {
  const [primeiro, ...demais] = stepsDoJob(jobSite);
  assert.match(primeiro.join('\n'), /^\s+if: vars\.SITE_PRODUCAO_HABILITADA != 'true'\s*$/m);
  assert.ok(primeiro.join('\n').includes('GITHUB_STEP_SUMMARY'));
  assert.ok(demais.length >= 6, 'esperados checkout, tag, checkout do sha, dist, sshpass, envio e output');
  for (const step of demais) {
    assert.match(step.join('\n'), GATE_SITE, `step sem o gate: ${step[0].trim()}`);
  }
  assert.ok(!textoJobSite.includes('API_PRODUCAO_HABILITADA'), 'o site não depende da variable da API');
});

test('CIT-404 CA1: tag validada com as mesmas regras do publicar-api e sha entregue por output', () => {
  const run = runsSite.find((r) => r.includes('merge-base --is-ancestor'));
  assert.ok(run, 'era esperado o run de validação da tag');
  assert.ok(run.includes('^v([0-9]+)\\.([0-9]+)\\.([0-9]+)$'), 'regex da tag');
  assert.ok(run.includes('^[0-9a-f]{40}$'), 'regex do sha');
  assert.match(run, /1\.1\.0/, 'piso v1.1.0');
  assert.match(run, /merge-base --is-ancestor "\$SHA" origin\/main/);
  assert.match(run, /sha=\$SHA" >> "\$GITHUB_OUTPUT"/);
  const stepTag = stepsDoJob(jobSite).find((s) => s.join('\n').includes('merge-base')).join('\n');
  assert.match(stepTag, /^\s+id: tag\s*$/m);
  assert.match(stepTag, /TAG: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.tag \|\| github\.ref_name \}\}/);
  // as mesmas conferências do trecho de validação do publicar-api
  const validacaoApi = runsApi.find((r) => r.includes('merge-base --is-ancestor'));
  for (const trecho of ['-lt 1', '-gt 9', '"::error::tag abaixo do piso v1.1.0"', '"::error::o commit da tag não pertence à main"', '"::error::tag inexistente no repositório"']) {
    assert.ok(validacaoApi.includes(trecho.replaceAll('"', '')) && run.includes(trecho.replaceAll('"', '')), `regra ausente em um dos jobs: ${trecho}`);
  }
});

test('CIT-404 CA1: histórico completo para a tag e checkout final no sha validado, sem credenciais persistidas', () => {
  const steps = stepsDoJob(jobSite).map((s) => s.join('\n'));
  const checkouts = steps.filter((s) => s.includes('actions/checkout@'));
  assert.equal(checkouts.length, 2);
  assert.match(checkouts[0], /fetch-depth: 0/);
  assert.match(checkouts[1], /ref: \$\{\{ steps\.tag\.outputs\.sha \}\}/);
  for (const c of checkouts) assert.match(c, /persist-credentials: false/);
  const iTag = steps.findIndex((s) => s.includes('id: tag'));
  const iSha = steps.findIndex((s) => s.includes('steps.tag.outputs.sha'));
  const iDist = steps.findIndex((s) => s.includes('Monta dist/'));
  assert.ok(iTag < iSha && iSha < iDist, 'ordem: tag, checkout do sha, dist');
});

test('CIT-404 CA1: dist/ montado só com *.html e assets, sem symlink nem arquivo oculto', () => {
  const run = runsSite.find((r) => r.includes('mkdir -p dist'));
  assert.ok(run, 'era esperado o run que monta dist/');
  assert.match(run, /find \.\/\*\.html assets -type l/);
  assert.match(run, /cp \.\/\*\.html dist\//);
  assert.match(run, /cp -r assets dist\//);
  assert.match(run, /find dist -name '\.\*' -exec rm -rf \{\} \+/);
  assert.equal(run.split('\n').filter((l) => /^\s*cp /.test(l)).length, 2, 'só dois cp');
  for (const arquivo of ['index.html', 'checkout.html', 'painel.html', 'assets/icons.svg', 'assets/checkout.js']) {
    assert.ok(run.includes(`dist/${arquivo}`), `conferência de dist/${arquivo}`);
  }
});

test('CIT-404 CA1: rsync para /var/www/citmail.com.br/ com um único --filter (P /.well-known/)', () => {
  const run = runsSite.find((r) => /\brsync\b/.test(r));
  assert.ok(run, 'era esperado o run com rsync');
  assert.match(run, /--delete-delay --delay-updates/);
  const filtros = run.split('\n').filter((l) => l.includes('--filter'));
  assert.equal(filtros.length, 1);
  assert.ok(filtros[0].includes("--filter 'P /.well-known/'"));
  assert.ok(run.includes('dist/ "$SSH_USER@$SSH_HOST:/var/www/citmail.com.br/"'));
  assert.ok(!run.includes('novo.citmail.com.br'));
  assert.ok(!run.includes('api-homolog'));
  assert.match(run, /StrictHostKeyChecking=yes/);
  assert.doesNotMatch(textoRunsSite, /StrictHostKeyChecking=no|UserKnownHostsFile=\/dev\/null|--insecure/);
});

test('CIT-404 CA1: secrets do publicar-site só em env:, nunca dentro de run:', () => {
  assert.ok(!textoRunsSite.includes('${{'), 'nenhuma expressão ${{ }} dentro de run:');
  const comSecrets = jobSite.filter((linha) => linha.includes('secrets.'));
  assert.ok(comSecrets.length >= 3);
  for (const linha of comSecrets) {
    assert.match(linha, /^\s*[A-Z_][A-Z0-9_]*:\s*\$\{\{\s*secrets\.[A-Z_]+\s*\}\}\s*$/, `secret fora de env: ${linha.trim()}`);
  }
  for (const linha of textoRunsSite.split('\n')) {
    assert.doesNotMatch(linha, /\bset -[a-z]*x/);
  }
});

test('CIT-404 CA1: smoke-site depende do publicar-site, confere o sha256 e roda paginas.spec.js em citmail.com.br', () => {
  assert.match(textoJobSmoke, /^ {4}needs: publicar-site\s*$/m);
  assert.match(textoJobSmoke, /^ {4}if: needs\.publicar-site\.outputs\.publicado == 'true'\s*$/m);
  assert.match(textoJobSmoke, /CITMAIL_BASE_URL: https:\/\/citmail\.com\.br\/\s*$/m);
  assert.match(textoJobSmoke, /actions\/checkout@[\s\S]*?ref: \$\{\{ needs\.publicar-site\.outputs\.sha \}\}[\s\S]*?persist-credentials: false/);
  const comparacao = runsSmoke.find((r) => r.includes('sha256sum'));
  assert.ok(comparacao, 'era esperada a comparação de sha256');
  assert.match(comparacao, /curl -fsS[^\n]*"\$\{CITMAIL_BASE_URL\}\$\{arquivo\}"/);
  assert.match(comparacao, /\[ "\$esperado" = "\$publicado" \]/);
  assert.ok(runsSmoke.some((r) => r.includes('npx playwright test tests/paginas.spec.js --retries=0')));
  assert.ok(!textoJobSmoke.includes('secrets.'), 'o smoke não usa secrets');
});

test('CIT-404 CA1: o site só roda depois da API: o publicar-site é o único job que depende do publicar-api', () => {
  const dependentes = ['testes', 'publicar-api', 'publicar-site', 'smoke-site'].filter((nome) => /^ {4}needs: publicar-api\s*$/m.test(blocoDoJob(nome).join('\n')));
  assert.deepEqual(dependentes, ['publicar-site']);
});

test('CIT-404 CA1: publicar-site usa SSH_PORT e SSH_USER de secrets (repositório público), nunca de vars', () => {
  assert.match(textoJobSite, /SSH_PORT: \$\{\{ secrets\.SSH_PORT \}\}/);
  assert.match(textoJobSite, /SSH_USER: \$\{\{ secrets\.SSH_USER \}\}/);
  assert.ok(!/vars\.SSH_/.test(textoJobSite));
});

test('CIT-404 CA1: rsync do site com -rtp --chmod=D755,F644', () => {
  const run = runsSite.find((r) => /\brsync\b/.test(r));
  assert.match(run, /rsync -rtp --chmod=D755,F644 /);
});

test('CIT-404 CA1: smoke-site compara todos os arquivos de git ls-files e falha se a lista vier vazia', () => {
  const run = runsSmoke.find((r) => r.includes('sha256sum'));
  assert.ok(run.includes("done < <(git ls-files '*.html' assets)"));
  assert.match(run, /\[ "\$total" -gt 0 \]/);
  assert.doesNotMatch(run, /for arquivo in/);
});

test('CIT-404 CA1: publicar-api expõe o sha validado e o publicar-site falha se o dele for diferente', () => {
  assert.match(textoJobApi, /^ {6}sha: \$\{\{ steps\.implantar\.outputs\.sha \}\}\s*$/m);
  const stepApi = stepsDoJob(jobApi).map((s) => s.join('\n')).find((s) => s.includes('id: implantar'));
  assert.ok(stepApi && stepApi.includes('sha=$SHA" >> "$GITHUB_OUTPUT"'));
  const stepSite = stepsDoJob(jobSite).map((s) => s.join('\n')).find((s) => s.includes('id: tag'));
  assert.match(stepSite, /SHA_API: \$\{\{ needs\.publicar-api\.outputs\.sha \}\}/);
  assert.match(stepSite, /\[ "\$SHA" != "\$SHA_API" \]/);
});
