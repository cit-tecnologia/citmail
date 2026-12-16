// CA3 — reprocessamento. Contrato real:
// - `../src/cli/reprocessar.js`: `reprocessar({ filas, jobId, saida =
//   process.stdout }) → Promise<number>` (0 reenfileirado; 1 não encontrado;
//   2 fora de `failed`); nunca escreve `job.data` em `saida`.
// - `./auxiliares.js`: `criarFilasTeste(opcoesFila)` (síncrono).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as esperar } from 'node:timers/promises';
import { urlRedisTeste, criarFilasTeste } from './auxiliares.js';
import { reprocessar } from '../src/cli/reprocessar.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const CAMINHO_API = fileURLToPath(new URL('..', import.meta.url));

async function aguardarCondicao(condicao, { timeoutMs = 6000, intervaloMs = 20 } = {}) {
  const prazo = Date.now() + timeoutMs;
  for (;;) {
    const valor = await condicao();
    if (valor) return valor;
    if (Date.now() >= prazo) throw new Error('aguardarCondicao: tempo esgotado');
    await esperar(intervaloMs);
  }
}

function saidaDeTeste() {
  const linhas = [];
  return { linhas, write(texto) { linhas.push(texto); } };
}

async function esgotarJob(aux, dados = {}) {
  const workers = aux.criarWorkers({ handlers: { sempreFalha: async () => { throw new Error('falha proposital'); } } });
  const job = await aux.filas.jobs.add('sempreFalha', dados);
  await aguardarCondicao(async () => {
    const atual = await aux.filas.jobs.getJob(job.id);
    return atual ? (await atual.getState()) === 'failed' : false;
  });
  // Fecha o worker antes de devolver: senão ele continua ativo e, ao
  // `reprocessar()` mover o job de volta para "waiting", pega o job de novo
  // (e volta a falhar) antes do teste conseguir observar o estado esperado.
  await workers.close();
  return job;
}

test('CA3: reprocessar() devolve um job esgotado para waiting com o mesmo id e attemptsMade zerado', async (t) => {
  const aux = criarFilasTeste({ tentativas: 3, backoffMs: 300 });
  t.after(aux.fechar);

  const job = await esgotarJob(aux);
  const saida = saidaDeTeste();
  const codigo = await reprocessar({ filas: aux.filas, jobId: job.id, saida });

  assert.equal(codigo, 0);
  const atualizado = await aux.filas.jobs.getJob(job.id);
  assert.equal(atualizado.id, job.id);
  assert.equal(await atualizado.getState(), 'waiting');
  assert.equal(atualizado.attemptsMade, 0);
  assert.ok(saida.linhas.join('').includes(job.id));
});

test('CA3: reprocessar() com jobId inexistente devolve código 1 e não cria chave nova', async (t) => {
  const aux = criarFilasTeste({ tentativas: 3, backoffMs: 300 });
  t.after(aux.fechar);

  await Promise.all([aux.filas.jobs.waitUntilReady(), aux.filas.alertas.waitUntilReady()]);
  const chavesAntes = new Set(await aux.conexao.keys(`${aux.prefixo}:*`));

  const codigo = await reprocessar({ filas: aux.filas, jobId: 'job-inexistente-ficticio', saida: saidaDeTeste() });
  assert.equal(codigo, 1);

  const chavesDepois = new Set(await aux.conexao.keys(`${aux.prefixo}:*`));
  assert.deepEqual(chavesDepois, chavesAntes);
});

/** Banco migrado com um pedido `pago` de domínio novo, elegível só depois de `registrar()`. */
async function pedidoComDominioNovo(t, { estado = 'pago' } = {}) {
  const banco = await criarBancoWebhook();
  t.after(() => banco.fechar());
  const { pedidoId, clienteId } = await semearPedido(banco.admin, {
    estado, dominios: [{ nome: 'novo-ficticio.com.br', tipo: 'novo', papel: 'principal' }],
  });
  await banco.admin.query("INSERT INTO conta_titular (cliente_id, email) VALUES ($1, 'titular@exemplo.test')", [clienteId]);
  const registrar = () => banco.admin.query('UPDATE pedido_dominio SET registrado_em = now() WHERE pedido_id = $1', [pedidoId]);
  return { banco, pedidoId, jobId: `provisionar-${pedidoId}`, registrar };
}

test('CIT-472: provisionar-<pedidoId> sem job na fila só cria o job de pedido elegível, e repetir não duplica', async (t) => {
  const aux = criarFilasTeste({ tentativas: 3, backoffMs: 300 });
  t.after(aux.fechar);
  const { banco, pedidoId, jobId, registrar } = await pedidoComDominioNovo(t);
  const rodar = async (id) => {
    const saida = saidaDeTeste();
    const codigo = await reprocessar({ filas: aux.filas, pool: banco.app, jobId: id, saida });
    return [codigo, saida.linhas.join('')];
  };

  assert.deepEqual(await rodar('provisionar-00000000-0000-4000-8000-000000000472'), [1, 'pedido inexistente\n']);
  assert.deepEqual(await rodar(jobId), [2, 'pedido não elegível (motivo: dominio_novo_sem_registro): nada enfileirado\n']);
  await registrar();
  await banco.admin.query("UPDATE pedido SET estado = 'ativo' WHERE id = $1", [pedidoId]);
  assert.deepEqual(await rodar(jobId), [2, 'pedido não elegível (motivo: estado ativo): nada enfileirado\n']);
  assert.equal(await aux.filas.jobs.getJob(jobId), undefined);

  await banco.admin.query("UPDATE pedido SET estado = 'pago' WHERE id = $1", [pedidoId]);
  assert.deepEqual(await rodar(jobId), [0, `job ${jobId} criado\n`]);
  const job = await aux.filas.jobs.getJob(jobId);
  assert.equal(job.name, 'provisionar_pedido');
  assert.deepEqual(job.data, { pedidoId });
  assert.equal(job.opts.removeOnComplete, true);
  assert.deepEqual(await rodar(jobId), [2, 'job não está em failed (estado: waiting)\n']);
  assert.deepEqual(await rodar('provisionar-nao-e-uuid'), [1, 'job não encontrado\n']);
});

test('CIT-472: provisionar-<pedidoId> em failed é recusado com o pedido inelegível e reenfileirado com ele elegível, pelo processo da CLI', { timeout: 30000 }, async (t) => {
  const aux = criarFilasTeste({ tentativas: 1, backoffMs: 50 });
  t.after(aux.fechar);
  const { banco, pedidoId, jobId, registrar } = await pedidoComDominioNovo(t, { estado: 'falha_no_provisionamento' });
  const workers = aux.criarWorkers({ handlers: { provisionar_pedido: async () => { throw new Error('falha proposital'); } } });
  await aux.filas.jobs.add('provisionar_pedido', { pedidoId }, { jobId, removeOnComplete: true });
  const estadoDoJob = async () => (await aux.filas.jobs.getJob(jobId)).getState();
  await aguardarCondicao(async () => (await estadoDoJob()) === 'failed');
  await workers.close();
  const rodarCli = async (env = {}) => {
    const filho = spawn(process.execPath, ['--import', './test/sem-rede.js', 'src/cli/reprocessar.js', jobId], {
      cwd: CAMINHO_API,
      env: { PATH: process.env.PATH, NODE_ENV: 'test', REDIS_URL: urlRedisTeste(), FILA_PREFIXO: aux.prefixo, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let texto = '';
    filho.stdout.on('data', (p) => { texto += p.toString('utf8'); });
    filho.stderr.on('data', (p) => { texto += p.toString('utf8'); });
    const codigo = await new Promise((resolve) => filho.on('close', resolve));
    return [codigo, texto];
  };
  const comBanco = { DATABASE_URL: banco.url, PGOPTIONS: `-c role=${banco.nomeBanco}_aplicacao` };

  assert.deepEqual(await rodarCli(), [1, 'Configuração inválida: DATABASE_URL não definida\n']);
  assert.deepEqual(await rodarCli(comBanco), [2, 'pedido não elegível (motivo: dominio_novo_sem_registro): nada enfileirado\n']);
  assert.equal(await estadoDoJob(), 'failed');
  await registrar();
  assert.deepEqual(await rodarCli(comBanco), [0, `job ${jobId} reenfileirado\n`]);
  assert.equal(await estadoDoJob(), 'waiting');
});

for (const jobIdInvalido of ['../etc/passwd', 'id com espaço', 'a'.repeat(65), 'id;rm -rf', 'tem:dois-pontos']) {
  test(`CA3: reprocessar() rejeita jobId fora do formato (${JSON.stringify(jobIdInvalido)}) com código 1 e mensagem exata, sem alterar nada`, async (t) => {
    const aux = criarFilasTeste({ tentativas: 3, backoffMs: 300 });
    t.after(aux.fechar);
    await Promise.all([aux.filas.jobs.waitUntilReady(), aux.filas.alertas.waitUntilReady()]);
    const chavesAntes = new Set(await aux.conexao.keys(`${aux.prefixo}:*`));

    const saida = saidaDeTeste();
    const codigo = await reprocessar({ filas: aux.filas, jobId: jobIdInvalido, saida });
    assert.equal(codigo, 1);
    assert.equal(saida.linhas.join(''), 'jobId inválido: use só letras, números, _ e - (até 64 caracteres)\n');

    const chavesDepois = new Set(await aux.conexao.keys(`${aux.prefixo}:*`));
    assert.deepEqual(chavesDepois, chavesAntes, 'jobId inválido não deveria sequer acessar o Redis');
  });
}

test('CA3: reprocessar() com job em waiting devolve código 2 e não altera o job', async (t) => {
  const aux = criarFilasTeste({ tentativas: 3, backoffMs: 300 });
  t.after(aux.fechar);

  const job = await aux.filas.jobs.add('exemplo', {});

  const codigo = await reprocessar({ filas: aux.filas, jobId: job.id, saida: saidaDeTeste() });
  assert.equal(codigo, 2);

  const atualizado = await aux.filas.jobs.getJob(job.id);
  assert.equal(await atualizado.getState(), 'waiting');
  assert.equal(atualizado.attemptsMade, 0);
});

test('CA3: processo da CLI sem DATABASE_URL/CORS_ORIGENS sai 0 e não imprime dados do job', { timeout: 15000 }, async (t) => {
  const aux = criarFilasTeste({ tentativas: 3, backoffMs: 300 });
  t.after(aux.fechar);
  const job = await esgotarJob(aux, { requestId: 'req-ficticio-ca3-cli', pedidoId: '00000000-0000-4000-8000-000000000001' });

  const env = { PATH: process.env.PATH, NODE_ENV: 'test', REDIS_URL: urlRedisTeste(), FILA_PREFIXO: aux.prefixo };
  const filho = spawn(
    process.execPath,
    ['--import', './test/sem-rede.js', 'src/cli/reprocessar.js', job.id],
    { cwd: CAMINHO_API, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let saida = '';
  filho.stdout.on('data', (p) => { saida += p.toString('utf8'); });
  filho.stderr.on('data', (p) => { saida += p.toString('utf8'); });
  t.after(() => { if (filho.exitCode === null) filho.kill('SIGKILL'); });

  const codigo = await new Promise((resolve) => filho.on('exit', resolve));

  assert.equal(codigo, 0);
  assert.ok(saida.includes(job.id));
  assert.ok(!saida.includes('req-ficticio-ca3-cli'), 'não deveria imprimir job.data (requestId)');
  assert.ok(!saida.includes('00000000-0000-4000-8000-000000000001'), 'não deveria imprimir job.data (pedidoId)');
});
