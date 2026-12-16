// Guarda de rede (CA6): carregada com `--import ./test/sem-rede.js` antes da
// suíte. Substitui `net.Socket.prototype.connect` para que qualquer conexão a
// host fora de `127.0.0.1`, `::1` ou `localhost` falhe na hora, antes de
// qualquer resolução de DNS, com o erro `ERR_REDE_BLOQUEADA`. Isso cobre tanto
// `net.connect` direto quanto `fetch`/`http`/clientes que usam sockets TCP por
// baixo. Conexões ao Postgres de teste no loopback continuam funcionando.
//
// DNS (CIT-74): troca, uma vez no import, (1) os métodos `query*` e `getHostByAddr` do protótipo do
// ChannelWrap interno (`new dns.Resolver()._handle`), que atendem `dns.Resolver`, `dns.promises.Resolver`,
// `dns.resolve*`, `dns.promises.resolve*` e o despacho interno de `resolve(nome, tipo)`; (2) `dns.lookup` e
// `dns.promises.lookup` para nomes fora do loopback; (3) `syncBuiltinESMExports()`, para que os imports
// nomeados de `node:dns` e `node:dns/promises` vejam a troca. Todas falham com `ERR_REDE_BLOQUEADA`. Se o
// Node mudar o ChannelWrap (sem `queryMx`), o import lança: a guarda nunca fica desligada em silêncio.

import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

const HOSTS_PERMITIDOS = new Set(['127.0.0.1', '::1', 'localhost']);

function extrairHost(args) {
  let [primeiroArgumento, segundoArgumento] = args;

  // `Socket.prototype.connect` às vezes é chamado já com os argumentos
  // normalizados internamente pelo `net`: um único array `[opcoes, callback]`
  // (é o que `net.connect(porta, host)` produz por baixo). Desembrulha até
  // achar a forma real (objeto de opções, ou porta/host soltos).
  while (Array.isArray(primeiroArgumento)) {
    [primeiroArgumento, segundoArgumento] = primeiroArgumento;
  }

  if (typeof primeiroArgumento === 'object' && primeiroArgumento !== null) {
    return primeiroArgumento.host ?? primeiroArgumento.path ?? 'localhost';
  }

  if (typeof segundoArgumento === 'string') {
    return segundoArgumento;
  }

  // `connect(path)` (socket Unix) ou porta sem host explícito: trata como local.
  return 'localhost';
}

const conectarOriginal = net.Socket.prototype.connect;

net.Socket.prototype.connect = function guardaDeRede(...args) {
  const host = extrairHost(args);

  if (!HOSTS_PERMITIDOS.has(host)) {
    const erro = new Error(
      `sem-rede: conexão bloqueada para o host "${host}" durante os testes da API.`,
    );
    erro.code = 'ERR_REDE_BLOQUEADA';

    queueMicrotask(() => this.emit('error', erro));

    return this;
  }

  return conectarOriginal.apply(this, args);
};

function erroDns(nome) {
  const erro = new Error(`sem-rede: consulta DNS bloqueada para "${nome}" durante os testes da API.`);
  erro.code = 'ERR_REDE_BLOQUEADA';
  return erro;
}

const prototipoCanal = Object.getPrototypeOf(new dns.Resolver()._handle);
if (typeof prototipoCanal?.queryMx !== 'function') {
  throw new Error('sem-rede: ChannelWrap sem queryMx; a guarda de DNS precisa de revisão para esta versão do Node.');
}
for (const metodo of Object.getOwnPropertyNames(prototipoCanal)) {
  if (!metodo.startsWith('query') && metodo !== 'getHostByAddr') continue;
  // Mesma assinatura do original (`req`, `nome`, ...): a requisição recebe o erro pelo `oncomplete`, como uma
  // resposta do c-ares, e o retorno 0 diz que a consulta foi aceita.
  prototipoCanal[metodo] = function guardaDeDns(req, nome) {
    queueMicrotask(() => {
      const erro = erroDns(nome);
      if (typeof req?.reject === 'function') req.reject(erro);
      else if (typeof req?.callback === 'function') req.callback(erro);
      else req?.oncomplete?.(erro);
    });
    return 0;
  };
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const lookupOriginal = dns.lookup;
const lookupPromessaOriginal = dns.promises.lookup;

dns.lookup = function guardaDeLookup(nome, ...resto) {
  if (LOOPBACK.has(nome)) return lookupOriginal.call(this, nome, ...resto);
  const callback = resto.at(-1);
  if (typeof callback !== 'function') throw erroDns(nome);
  process.nextTick(() => callback(erroDns(nome)));
  return {};
};
dns.promises.lookup = async function guardaDeLookupPromessa(nome, ...resto) {
  if (LOOPBACK.has(nome)) return lookupPromessaOriginal.call(this, nome, ...resto);
  throw erroDns(nome);
};

syncBuiltinESMExports();
