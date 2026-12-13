// CIT-74 (revisão): porta do DNS público (`criarResolvedorDns`) com um `Resolver` espião e um agendador falso no
// lugar de `setTimeout`/`clearTimeout`. Nenhuma consulta real: o espião nunca toca a rede (e `test/sem-rede.js`
// bloqueia o DNS real de qualquer forma). Só nomes fictícios.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  criarResolvedorDns, ErroResolucao, orcamentoResolvedorMs, SERVIDORES_DNS, TENTATIVAS_DNS, TIMEOUT_DNS_MS,
} from '../src/dns/resolvedor.js';

const TAG = { tag: '@CIT-74' };
const NOME = 'exemplo-cliente.com.br';

/**
 * `Resolver` espião: cada instância guarda as opções, os servidores e os `cancel()`; `respostas[metodo](nome)`
 * decide o resultado (padrão: promessa que nunca resolve, para o prazo próprio vencer).
 */
function criarEspiao(respostas = {}) {
  const instancias = [];
  class ResolverEspiao {
    constructor(opcoes) {
      this.opcoes = opcoes;
      this.servidores = null;
      this.cancelados = 0;
      this.chamadas = [];
      instancias.push(this);
    }

    setServers(servidores) { this.servidores = servidores; }

    cancel() { this.cancelados += 1; }
  }
  for (const metodo of ['resolveMx', 'resolveTxt', 'resolveNs']) {
    ResolverEspiao.prototype[metodo] = function consultar(nome) {
      this.chamadas.push({ metodo, nome });
      return respostas[metodo] ? respostas[metodo](nome) : new Promise(() => {});
    };
  }
  return { Resolver: ResolverEspiao, instancias };
}

/** Agendador falso: guarda `{ fn, ms, id }`; `cancelados` recebe os ids passados a `cancelarAgendado`. */
function criarAgendador() {
  const agendados = [];
  const cancelados = [];
  return {
    agendados,
    cancelados,
    agendar: (fn, ms) => {
      const id = { id: agendados.length + 1 };
      agendados.push({ fn, ms, id });
      return id;
    },
    cancelarAgendado: (id) => { cancelados.push(id); },
  };
}

const comCodigo = (code) => Object.assign(new Error('falha de resolução simulada'), { code });

function montar(respostas, opcoes = {}) {
  const espiao = criarEspiao(respostas);
  const agendador = criarAgendador();
  const resolvedor = criarResolvedorDns({
    Resolver: espiao.Resolver, agendar: agendador.agendar, cancelarAgendado: agendador.cancelarAgendado, ...opcoes,
  });
  return { resolvedor, espiao, agendador };
}

test('CIT-74 resolvedor: servidores 1.1.1.1 e 8.8.8.8, timeout e tries repassados, um Resolver por consulta', TAG, async () => {
  const { resolvedor, espiao } = montar({
    resolveMx: async () => [{ exchange: 'mx.exemplo.net', priority: 10 }],
    resolveNs: async () => ['ns1.exemplo.net'],
  });

  await resolvedor.mx(NOME);
  await resolvedor.ns(NOME);

  assert.deepEqual(SERVIDORES_DNS, ['1.1.1.1', '8.8.8.8']);
  assert.equal(espiao.instancias.length, 2);
  for (const instancia of espiao.instancias) {
    assert.deepEqual(instancia.opcoes, { timeout: TIMEOUT_DNS_MS, tries: TENTATIVAS_DNS });
    assert.deepEqual(instancia.servidores, ['1.1.1.1', '8.8.8.8']);
    assert.ok(!Object.isFrozen(instancia.servidores), 'setServers recebe uma cópia, não a lista congelada');
  }
  assert.deepEqual(espiao.instancias.map((i) => i.chamadas), [[{ metodo: 'resolveMx', nome: NOME }], [{ metodo: 'resolveNs', nome: NOME }]]);
  assert.deepEqual([TIMEOUT_DNS_MS, TENTATIVAS_DNS], [5000, 2]);
});

test('CIT-74 resolvedor: servidores, timeout e tentativas configuráveis chegam ao Resolver', TAG, async () => {
  const { resolvedor, espiao } = montar({ resolveMx: async () => [] }, { servidores: ['192.0.2.53'], timeoutMs: 100, tentativas: 1 });
  await resolvedor.mx(NOME);
  assert.deepEqual(espiao.instancias[0].opcoes, { timeout: 100, tries: 1 });
  assert.deepEqual(espiao.instancias[0].servidores, ['192.0.2.53']);
});

test('CIT-74 resolvedor: orcamentoMs = servidores × tentativas × timeout, e é o prazo agendado', TAG, async () => {
  assert.equal(orcamentoResolvedorMs, 20_000);
  const padrao = montar({ resolveMx: async () => [] });
  assert.equal(padrao.resolvedor.orcamentoMs, 20_000);
  await padrao.resolvedor.mx(NOME);
  assert.equal(padrao.agendador.agendados[0].ms, 20_000);

  const curto = montar({ resolveMx: async () => [] }, { servidores: ['192.0.2.53'], timeoutMs: 100, tentativas: 3 });
  assert.equal(curto.resolvedor.orcamentoMs, 300);
  await curto.resolvedor.mx(NOME);
  assert.equal(curto.agendador.agendados[0].ms, 300);
});

test('CIT-74 resolvedor: no prazo próprio chama cancel() e a consulta vira indeterminado', TAG, async () => {
  const { resolvedor, espiao, agendador } = montar();

  const consulta = resolvedor.mx(NOME);
  assert.equal(agendador.agendados.length, 1);
  assert.equal(espiao.instancias[0].cancelados, 0);
  agendador.agendados[0].fn();

  const erro = await consulta.then(() => assert.fail('deveria rejeitar'), (e) => e);
  assert.ok(erro instanceof ErroResolucao);
  assert.equal(erro.code, 'indeterminado');
  assert.equal(erro.causa, 'ECANCELLED');
  assert.equal(espiao.instancias[0].cancelados, 1);
  assert.ok(!erro.message.includes(NOME), 'a mensagem não traz o nome consultado');
  assert.deepEqual(agendador.cancelados, [agendador.agendados[0].id]);
});

test('CIT-74 resolvedor: resposta antes do prazo cancela o agendamento e não chama cancel()', TAG, async () => {
  const { resolvedor, espiao, agendador } = montar({ resolveNs: async () => ['ns1.exemplo.net'] });
  assert.deepEqual(await resolvedor.ns(NOME), ['ns1.exemplo.net']);
  assert.deepEqual(agendador.cancelados, [agendador.agendados[0].id]);
  assert.equal(espiao.instancias[0].cancelados, 0);
});

test('CIT-74 resolvedor: ENOTFOUND e ENODATA → ausente; ETIMEOUT, ESERVFAIL e outros → indeterminado', TAG, async () => {
  const casos = [
    ['ENOTFOUND', 'ausente'], ['ENODATA', 'ausente'],
    ['ETIMEOUT', 'indeterminado'], ['ESERVFAIL', 'indeterminado'], ['ECONNREFUSED', 'indeterminado'],
    ['EREFUSED', 'indeterminado'], [undefined, 'indeterminado'],
  ];
  for (const [codigo, esperado] of casos) {
    for (const metodo of ['mx', 'txt', 'ns']) {
      const resposta = async () => { throw comCodigo(codigo); };
      const { resolvedor } = montar({ resolveMx: resposta, resolveTxt: resposta, resolveNs: resposta });
      const erro = await resolvedor[metodo](NOME).then(() => assert.fail('deveria rejeitar'), (e) => e);
      assert.ok(erro instanceof ErroResolucao, `${metodo} ${codigo}`);
      assert.equal(erro.code, esperado, `${metodo} ${codigo}`);
      assert.equal(erro.causa, codigo, `${metodo} ${codigo}`);
      assert.ok(!erro.message.includes(NOME), `${metodo} ${codigo}: sem o nome na mensagem`);
    }
  }
});

test('CIT-74 resolvedor: TXT em vários pedaços é juntado em um texto por registro', TAG, async () => {
  const { resolvedor } = montar({
    resolveTxt: async () => [['v=spf1 include:spf.exemplo.net', ' -all'], ['v=DKIM1; k=rsa; ', 'p=PARTE1', 'PARTE2'], ['simples']],
  });
  assert.deepEqual(await resolvedor.txt(NOME), ['v=spf1 include:spf.exemplo.net -all', 'v=DKIM1; k=rsa; p=PARTE1PARTE2', 'simples']);
});
