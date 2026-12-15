// CIT-57: job `publicar-api` do workflow de homologação. Sem parser YAML: o arquivo é lido como
// texto, comentários são descartados e as asserções sobre comandos valem só dentro de blocos
// `run:` (e as de condição só na linha `if:` do job), localizados por texto e recuo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const caminho = fileURLToPath(new URL('../../.github/workflows/publicar-homologacao.yml', import.meta.url));
const bruto = await readFile(caminho, 'utf8');

const recuo = (linha) => linha.length - linha.trimStart().length;
const ehComentario = (linha) => linha.trim().startsWith('#');

// linhas sem os comentários de linha inteira
const linhas = bruto.split('\n').filter((linha) => !ehComentario(linha));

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

const jobApi = blocoDoJob('publicar-api');
const jobSite = blocoDoJob('publicar');
const runsApi = blocosRun(jobApi);
const runsSite = blocosRun(jobSite);
const textoRunsApi = runsApi.join('\n');
const textoRunsSite = runsSite.join('\n');

test('CIT-57 CA1: publicar-api depende de testes, só na develop, no environment homologacao, timeout 10', () => {
  const linhaIf = jobApi.find((linha) => /^ {4}if:/.test(linha));
  assert.ok(linhaIf, 'era esperada a linha if: do job');
  assert.ok(linhaIf.includes("github.ref == 'refs/heads/develop'"));
  // a variable é do environment: o if: do job não a enxerga, então fica no if: de cada step
  assert.ok(!linhaIf.includes('vars.'), 'o if: do job não pode depender de vars (avaliado antes do environment)');
  const texto = jobApi.join('\n');
  assert.ok(texto.includes('needs: testes'));
  assert.match(texto, /^ {6}name: homologacao\s*$/m);
  assert.ok(texto.includes('timeout-minutes: 10'));
});

// steps do job: cada um começa numa linha com `      - `
function stepsDoJob() {
  const inicioSteps = jobApi.findIndex((linha) => linha === '    steps:');
  assert.ok(inicioSteps !== -1);
  const steps = [];
  for (const linha of jobApi.slice(inicioSteps + 1)) {
    if (/^ {6}- /.test(linha)) steps.push([linha]);
    else if (steps.length) steps[steps.length - 1].push(linha);
  }
  return steps;
}

test('CIT-57 CA1: com a variable desligada só o 1º step roda e avisa no resumo', () => {
  const [primeiro] = stepsDoJob();
  const texto = primeiro.join('\n');
  assert.match(texto, /name: Publicação da API desligada/);
  assert.match(texto, /^\s+if: vars\.API_HOMOLOG_HABILITADA != 'true'\s*$/m);
  assert.ok(texto.includes('GITHUB_STEP_SUMMARY'));
});

test('CIT-57 CA1: todos os demais steps só rodam com a variable ligada', () => {
  const [, ...demais] = stepsDoJob();
  assert.ok(demais.length >= 3, 'esperados checkout, sshpass e envio/implantação');
  for (const step of demais) {
    assert.match(step.join('\n'), /^\s+if: vars\.API_HOMOLOG_HABILITADA == 'true'\s*$/m, `step sem o gate: ${step[0].trim()}`);
  }
});

test('CIT-57 CA1: smoke público por HTTPS conferindo status e banco', () => {
  const bloco = runsApi.find((run) => run.includes('https://apihomol.citmail.com.br/api/health'));
  assert.ok(bloco, 'era esperado um run: com a URL pública do health');
  assert.ok(bloco.includes('curl -fsS'));
  assert.ok(bloco.includes('"status":"ok"'));
  assert.ok(bloco.includes('"banco":"ok"'));
});

test('CIT-57 CA1: nenhum run do publicar-api usa -k nem --insecure', () => {
  assert.doesNotMatch(textoRunsApi, /(^|\s)-k\s/);
  assert.ok(!textoRunsApi.includes('--insecure'));
});

test('CIT-57 CA1: sha e run_id validados antes de chamar o implantar.sh', () => {
  const bloco = runsApi.find((run) => run.includes('implantar.sh'));
  assert.ok(bloco, 'era esperado um run: que chama implantar.sh');
  const posChamada = bloco.indexOf('implantar.sh');
  const posSha = bloco.indexOf('^[0-9a-f]{40}$');
  const posRun = bloco.indexOf('^[0-9]+$');
  assert.ok(posSha !== -1 && posSha < posChamada, 'validação do sha antes da chamada');
  assert.ok(posRun !== -1 && posRun < posChamada, 'validação do run_id antes da chamada');
});

test('CIT-57 CA1: toda action fixada por SHA com comentário de versão', () => {
  const usos = linhas.filter((linha) => /^\s*(- )?uses:/.test(linha) && !/uses:\s*\.\//.test(linha));
  assert.ok(usos.length > 0);
  for (const linha of usos) {
    assert.match(linha, /uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+# v/, `action sem SHA fixado: ${linha.trim()}`);
  }
});

test('CIT-57 CA3: site e API em destinos separados', () => {
  assert.ok(textoRunsSite.includes('/var/www/novo.citmail.com.br/'));
  assert.ok(textoRunsSite.includes('P /.well-known/'));
  assert.ok(textoRunsSite.includes('P /api-homolog/'));
  assert.ok(!textoRunsSite.includes('/srv/citmail-homolog'));
  assert.ok(textoRunsApi.includes('/srv/citmail-homolog/releases/.envio-'));
  assert.ok(!textoRunsApi.includes('/var/www'));
  assert.ok(!textoRunsApi.includes('.well-known'));
});

test('CIT-57 CA3: rsync da API por lista de permissão, sem --delete', () => {
  for (const item of ['src', 'migrations', 'deploy', 'package-lock.json']) {
    assert.ok(textoRunsApi.includes(item), `era esperado ${item} no envio da API`);
  }
  for (const proibido of ['node_modules', 'test/', 'poc', '--delete']) {
    assert.ok(!textoRunsApi.includes(proibido), `não era esperado ${proibido} no envio da API`);
  }
  // `.envio-` contém `.env`: só conta `.env` que não seja o prefixo do diretório de envio
  assert.doesNotMatch(textoRunsApi, /\.env(?!io)/);
});

test('CIT-57 CA4: secrets só em env:, nunca em run:', () => {
  const todosRuns = [...runsApi, ...runsSite].join('\n');
  assert.ok(!todosRuns.includes('${{ secrets.'));
  const comSecrets = linhas.filter((linha) => linha.includes('secrets.'));
  assert.ok(comSecrets.length > 0);
  for (const linha of comSecrets) {
    assert.match(linha, /^\s*[A-Z_][A-Z0-9_]*:\s*\$\{\{\s*secrets\.[A-Z_]+(\s*\|\|\s*vars\.[A-Z_]+)?\s*\}\}\s*$/, `secret fora de env: ${linha.trim()}`);
  }
});

test('CIT-57 CA4: sem set -x, printenv ou env solto nos run do publicar-api', () => {
  for (const linha of textoRunsApi.split('\n')) {
    assert.doesNotMatch(linha, /\bset -[a-z]*x/);
    assert.doesNotMatch(linha, /^\s*(printenv|env)\s*$/);
  }
});

test('CIT-57 CA4: concurrency só no workflow, não no job publicar-api', () => {
  const topo = linhas.slice(0, linhas.findIndex((linha) => linha === 'jobs:')).join('\n');
  assert.ok(topo.includes('group: publicar-homologacao-${{ github.ref }}'));
  assert.ok(topo.includes('cancel-in-progress: false'));
  assert.ok(!jobApi.join('\n').includes('concurrency:'));
});

test('CIT-57 CA3: rsync da API preserva modos com -rtp e --chmod=D755,F644', () => {
  const rsync = runsApi.join('\n').split('\n').filter((l) => l.includes('rsync')).join('\n');
  assert.match(rsync, /rsync -rtp\b/);
  assert.ok(textoRunsApi.includes('--chmod=D755,F644'));
});

// CIT-456: SSH_PORT e SSH_USER são secrets (transição: `secrets.X || vars.X`) e, vindo de variable, são mascarados antes de aparecer
const jobsComSsh = [['publicar', jobSite], ['publicar-api', jobApi]];

function stepsDe(job) {
  const inicio = job.findIndex((linha) => linha === '    steps:');
  const steps = [];
  for (const linha of job.slice(inicio + 1)) {
    if (/^ {6}- /.test(linha)) steps.push([linha]);
    else if (steps.length) steps[steps.length - 1].push(linha);
  }
  return steps.map((s) => s.join('\n'));
}

test('CIT-456: SSH_PORT e SSH_USER lidos de secrets, com variable só como transição', () => {
  const linhasSsh = linhas.filter((linha) => /^\s*SSH_(PORT|USER):/.test(linha));
  assert.ok(linhasSsh.length >= 4, 'esperado o env de cada job (mascara + envio) em publicar e publicar-api');
  for (const linha of linhasSsh) {
    assert.match(linha, /SSH_(PORT|USER): \$\{\{ secrets\.SSH_(PORT|USER) \|\| vars\.SSH_(PORT|USER) \}\}\s*$/, linha.trim());
  }
  assert.doesNotMatch(bruto, /faltando\+=\("variable SSH_/);
});

for (const [nome, job] of jobsComSsh) {
  test(`CIT-456: ${nome} mascara SSH_PORT e SSH_USER antes de qualquer step que os leia em env:`, () => {
    const steps = stepsDe(job);
    const iMask = steps.findIndex((s) => s.includes('::add-mask::$SSH_PORT') && s.includes('::add-mask::$SSH_USER'));
    assert.ok(iMask !== -1, 'era esperado o step de máscara');
    const iPrimeiro = steps.findIndex((s) => /^\s+SSH_(PORT|USER):/m.test(s));
    assert.equal(iPrimeiro, iMask, 'o step de máscara é o primeiro que lê os valores');
    const mascara = steps[iMask];
    assert.ok(!mascara.includes('echo "$SSH_') && !/echo [^\n]*\$SSH_(PORT|USER)(?!")/.test(mascara.replace(/::add-mask::\$SSH_\w+/g, '')), 'o step de máscara só imprime ::add-mask::');
    assert.ok(!steps.some((s) => /^\s+run:.*\$\{\{/m.test(s)), 'nada de ${{ }} em run:');
  });
}

test('CIT-456: nenhum step usa vars.SSH_* fora da forma secrets.X || vars.X, nem em run:', () => {
  for (const linha of linhas) {
    if (linha.includes('vars.SSH_')) assert.match(linha, /secrets\.SSH_(PORT|USER) \|\| vars\.SSH_(PORT|USER)/);
  }
  assert.ok(!textoRunsSite.includes('vars.SSH_') && !textoRunsApi.includes('vars.SSH_'));
});
