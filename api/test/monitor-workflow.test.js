// CIT-96, CA6: workflow `monitorar-disponibilidade.yml`. Sem parser YAML: o arquivo é lido como texto,
// comentários são descartados e as asserções sobre comandos valem só dentro de blocos `run:`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const TAG = { tag: '@CIT-96' };
const caminho = fileURLToPath(new URL('../../.github/workflows/monitorar-disponibilidade.yml', import.meta.url));
const bruto = await readFile(caminho, 'utf8');

const recuo = (linha) => linha.length - linha.trimStart().length;
const linhas = bruto.split('\n').filter((linha) => !linha.trim().startsWith('#'));

// bloco de uma chave de topo (recuo 0): até a próxima chave de topo
function blocoDeTopo(chave) {
  const inicio = linhas.findIndex((linha) => linha === `${chave}:` || linha.startsWith(`${chave}: `));
  assert.ok(inicio !== -1, `era esperada a chave ${chave}`);
  let fim = linhas.length;
  for (let i = inicio + 1; i < linhas.length; i += 1) {
    if (/^\S/.test(linhas[i])) { fim = i; break; }
  }
  return linhas.slice(inicio, fim);
}

// o workflow tem um job só; o bloco vai da chave com 2 espaços até o fim de `jobs:`
const jobs = blocoDeTopo('jobs');
const nomesDosJobs = jobs.filter((linha) => /^ {2}\S[^:]*:\s*$/.test(linha));
const bloco = jobs.slice(1);

// passos: cada `- ` no recuo dos itens de `steps:`
function passos(blocoDoJob) {
  const idx = blocoDoJob.findIndex((linha) => /^\s*steps:\s*$/.test(linha));
  assert.ok(idx !== -1, 'era esperado `steps:` no job');
  const recuoItem = blocoDoJob.slice(idx + 1).map((l) => (l.trim().startsWith('- ') ? recuo(l) : -1)).find((r) => r !== -1);
  const resultado = [];
  let atual = null;
  for (const linha of blocoDoJob.slice(idx + 1)) {
    if (linha.trim().startsWith('- ') && recuo(linha) === recuoItem) {
      atual = [];
      resultado.push(atual);
    }
    if (atual) atual.push(linha);
  }
  return resultado;
}

function blocosRun(blocoLinhas) {
  const resultado = [];
  for (let i = 0; i < blocoLinhas.length; i += 1) {
    const m = /^(\s*(?:- )?)run:\s*(.*)$/.exec(blocoLinhas[i]);
    if (!m) continue;
    const recuoChave = m[1].length;
    const valor = m[2].trim();
    if (valor && !/^[|>][+-]?$/.test(valor)) {
      resultado.push(valor);
      continue;
    }
    const corpo = [];
    for (let j = i + 1; j < blocoLinhas.length; j += 1) {
      if (blocoLinhas[j].trim() !== '' && recuo(blocoLinhas[j]) <= recuoChave) break;
      corpo.push(blocoLinhas[j]);
    }
    resultado.push(corpo.join('\n'));
  }
  return resultado;
}

const todosOsPassos = passos(bloco);
const runs = blocosRun(bloco);
const textoRuns = runs.join('\n');
const passoDoPush = todosOsPassos.find((p) => blocosRun(p).some((r) => /git push/.test(r)));

test('CA6: o workflow tem um job só', TAG, () => {
  assert.equal(nomesDosJobs.length, 1, nomesDosJobs.join(','));
});

test('CA6: todo uses: é fixado por SHA de 40 caracteres', TAG, () => {
  const usos = linhas.filter((l) => /^\s*(?:- )?uses:/.test(l)).map((l) => l.replace(/^\s*(?:- )?uses:\s*/, '').trim());
  assert.ok(usos.length > 0, 'era esperado ao menos um uses:');
  for (const uso of usos) {
    assert.match(uso, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}(\s+#.*)?$/, uso);
  }
});

test('CA6: as permissões do topo são só contents: read', TAG, () => {
  const topo = blocoDeTopo('permissions');
  assert.deepEqual(topo.map((l) => l.trim()).filter(Boolean), ['permissions:', 'contents: read']);
});

test('CA6: contents: write aparece só dentro do job', TAG, () => {
  const textoDeTopo = linhas.filter((l) => !bloco.includes(l)).join('\n');
  assert.ok(!/contents:\s*write/.test(textoDeTopo), 'contents: write fora do job');
  const permissoesDoJob = bloco.some((l) => /^\s{4}permissions:\s*$/.test(l));
  assert.ok(permissoesDoJob, 'era esperado `permissions:` no job');
  assert.ok(bloco.some((l) => /^\s+contents:\s*write\s*$/.test(l)), 'era esperado contents: write no job');
});

test('CA6: o step de commit tem if: ${{ !cancelled() }}', TAG, () => {
  assert.ok(passoDoPush, 'era esperado um step com git push');
  assert.ok(
    passoDoPush.some((l) => /^\s*(?:- )?if:\s*\$\{\{\s*!cancelled\(\)\s*\}\}\s*$/.test(l)),
    passoDoPush.join('\n'),
  );
});

test('CA6: nenhum ${{ inputs.* }} dentro de run:', TAG, () => {
  assert.ok(!/\$\{\{[^}]*\binputs\./.test(textoRuns), textoRuns);
  assert.ok(!/\$\{\{[^}]*github\.event\.inputs/.test(textoRuns), textoRuns);
});

test('CA6: nenhum ${{ secrets.* }} nem ${{ github.event.* }} dentro de run:', TAG, () => {
  assert.ok(!/\$\{\{[^}]*\bsecrets\./.test(textoRuns), textoRuns);
  assert.ok(!/\$\{\{[^}]*github\.event/.test(textoRuns), textoRuns);
});

test('CA6: o input simular_alvo chega à CLI só por env:', TAG, () => {
  const linhaEnv = linhas.find((l) => /^\s+MONITOR_SIMULAR_ALVO:/.test(l));
  assert.ok(linhaEnv, 'era esperado MONITOR_SIMULAR_ALVO no env:');
  assert.match(linhaEnv, /inputs\.simular_alvo/);
});

test('CA6: todo git push vai só para monitoramento, sem force', TAG, () => {
  const pushes = textoRuns.split('\n').filter((l) => /git push/.test(l));
  assert.ok(pushes.length > 0, 'era esperado ao menos um git push');
  for (const push of pushes) {
    assert.match(push, /git push origin HEAD:monitoramento\s*$/, push);
    assert.ok(!/(--force|--force-with-lease|\s-f\b|\bmain\b|\bdevelop\b)/.test(push), push);
  }
});

test('CA6: o commit usa o usuário github-actions[bot]', TAG, () => {
  assert.match(textoRuns, /github-actions\[bot\]/);
});

test('CA6: o gatilho agendado é */5 * * * * e há workflow_dispatch com simular_alvo do tipo choice', TAG, () => {
  const texto = linhas.join('\n');
  assert.match(texto, /schedule:\s*\n\s+- cron:\s*['"]\*\/5 \* \* \* \*['"]/);
  assert.match(texto, /workflow_dispatch:/);
  assert.match(texto, /simular_alvo:/);
  assert.match(texto, /type:\s*choice/);
  for (const opcao of ['nenhum', 'api-homologacao', 'landing-homologacao', 'api-producao', 'landing-producao']) {
    assert.ok(new RegExp(`^\\s+- ${opcao}\\s*$`, 'm').test(texto), `faltou a opção ${opcao}`);
  }
});

test('CA6: o job usa o environment monitoramento, timeout de 5 min e concurrency sem cancelamento', TAG, () => {
  const texto = linhas.join('\n');
  assert.match(texto, /environment:\s*(monitoramento|\n\s+name:\s*monitoramento)/);
  assert.match(texto, /timeout-minutes:\s*5\s*$/m);
  assert.match(texto, /concurrency:/);
  assert.ok(!/cancel-in-progress:\s*true/.test(texto), 'a concurrency não pode cancelar execução em andamento');
});

test('CA6: o workflow roda a CLI sem npm ci', TAG, () => {
  assert.ok(!/\bnpm (ci|install)\b/.test(textoRuns), textoRuns);
  assert.match(textoRuns, /src\/cli\/monitor\.js/);
});

test('CA6: os alvos de produção e de homologação são condicionados pelas variables de liga/desliga', TAG, () => {
  const texto = linhas.join('\n');
  assert.match(texto, /MONITOR_PRODUCAO_HABILITADO/);
  assert.match(texto, /MONITOR_HOMOLOGACAO_HABILITADO/);
});

test('CA6: o environment monitoramento é declarado com deployment: false', TAG, () => {
  const texto = linhas.join('\n');
  assert.match(texto, /environment:\s*\n\s+name:\s*monitoramento\s*\n\s+deployment:\s*false/);
});

test('CA6: o step de commit se chama "Grava o histórico"', TAG, () => {
  assert.ok(passoDoPush.some((l) => /name:\s*Grava o histórico\s*$/.test(l)), passoDoPush.join('\n'));
});

test('CA6: o step Monitorar sai 2 quando faltam os secrets do Telegram', TAG, () => {
  const passo = todosOsPassos.find((p) => p.some((l) => /name:\s*Monitorar\s*$/.test(l)));
  assert.ok(passo, 'era esperado o step Monitorar');
  const run = blocosRun(passo).join('\n');
  assert.match(run, /TELEGRAM_BOT_TOKEN/);
  assert.match(run, /exit 2/);
});

test('CA6: os secrets do Telegram aparecem só no env: do step Monitorar', TAG, () => {
  const comSecret = todosOsPassos.filter((p) => p.some((l) => /secrets\./.test(l)));
  assert.equal(comSecret.length, 1);
  assert.ok(comSecret[0].some((l) => /name:\s*Monitorar\s*$/.test(l)));
});

test('CA6: a variable MONITOR_API_HOMOLOGACAO_HABILITADO liga o alvo api-homologacao', TAG, () => {
  assert.match(linhas.join('\n'), /MONITOR_API_HOMOLOGACAO_HABILITADO/);
});
