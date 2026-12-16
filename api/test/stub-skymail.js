// Stub HTTP local da API da Skymail (CIT-67), só para os testes: escuta em 127.0.0.1 (o
// `sem-rede.js` libera o loopback). Registra cada requisição (método, rótulo da rota,
// cabeçalhos, corpo decodificado), mantém o estado de domínios, propriedades, caixas e licenças
// por produto (CIT-68), zonas DNS e DKIM por domínio (CIT-333) e deixa configurar, por rota, status, corpo, atraso, ausência de resposta,
// 3xx, 429 e "aceita e responde tarde". Todo corpo de erro leva `MARCADOR_CORPO`, para provar que nenhum texto da
// Skymail chega a erro, log ou resposta. O login emite um `jti` por geração
// (`JTI-MARCADOR-0001`, `-0002`...) e as demais rotas conferem o JWT HS256 com a chave
// decodificada de base64 (403 se não confere, como a Skymail real).
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const MARCADOR_CORPO = 'CORPO-DO-STUB-SKYMAIL';
// DKIM (CIT-333): registro público e chave privada que o stub devolve (a privada nunca pode ser gravada).
export const DKIM_REGISTRO_STUB = 'v=DKIM1; k=rsa; p=CHAVE-PUBLICA-STUB';
export const DKIM_PRIVADA_STUB = 'CHAVE-PRIVADA-MARCADOR';
export const ID_A_RAIZ_STUB = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const CNAMES_PADRAO = ['autoconfig', 'autodiscover', 'imap', 'mail', 'owa', 'painel', 'pop', 'pop3', 'smtp', 'webapp', 'webmail'];

const PADRAO_JTI = /^JTI-MARCADOR-(\d{4})$/;

function rotuloDaRota(metodo, caminho) {
  if (caminho === '/auth/login') return `${metodo} /auth/login`;
  if (/^\/domain\/[^/]+\/property$/.test(caminho)) return `${metodo} /domain/{d}/property`;
  if (/^\/domain\/[^/]+$/.test(caminho)) return `${metodo} /domain/{d}`;
  if (/^\/mailbox\/deleted\/[^/]+$/.test(caminho)) return `${metodo} /mailbox/deleted/{m}`;
  if (/^\/mailbox\/[^/]+$/.test(caminho)) return `${metodo} /mailbox/{m}`;
  if (/^\/client\/[^/]+\/product$/.test(caminho)) return `${metodo} /client/{id}/product`;
  if (/^\/client\/[^/]+\/product\/[^/]+$/.test(caminho)) return `${metodo} /client/{id}/product/{p}`;
  if (/^\/dns\/[^/]+$/.test(caminho)) return `${metodo} /dns/{d}`;
  if (/^\/dns\/[^/]+\/entry$/.test(caminho)) return `${metodo} /dns/{d}/entry`;
  if (/^\/dns\/[^/]+\/entry\/default-entries$/.test(caminho)) return `${metodo} /dns/{d}/entry/default-entries`;
  if (/^\/dns\/[^/]+\/entry\/[^/]+$/.test(caminho)) return `${metodo} /dns/{d}/entry/{id}`;
  if (/^\/smtp-out\/dkim\/[^/]+\/[^/]+$/.test(caminho)) return `${metodo} /smtp-out/dkim/{d}/${caminho.split('/')[4]}`;
  if (/^\/smtp-out\/dkim\/[^/]+\/[^/]+\/configuration$/.test(caminho)) {
    return `${metodo} /smtp-out/dkim/{d}/${caminho.split('/')[4]}/configuration`;
  }
  if (/^\/smtp-out\/spf\/[^/]+$/.test(caminho)) return `${metodo} /smtp-out/spf/{d}`;
  return `${metodo} ${caminho}`;
}

function lerCorpo(request) {
  return new Promise((resolve) => {
    const pedacos = [];
    request.on('data', (pedaco) => pedacos.push(pedaco));
    request.on('end', () => {
      const texto = Buffer.concat(pedacos).toString('utf8');
      resolve(texto ? Object.fromEntries(new URLSearchParams(texto)) : undefined);
    });
    request.on('error', () => resolve(undefined));
  });
}

function jwtConfere(token, chave) {
  const partes = token.split('.');
  if (partes.length !== 3) return null;
  const esperado = createHmac('sha256', chave).update(`${partes[0]}.${partes[1]}`).digest();
  const recebido = Buffer.from(partes[2], 'base64url');
  if (recebido.length !== esperado.length || !timingSafeEqual(recebido, esperado)) return null;
  try {
    return JSON.parse(Buffer.from(partes[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Comportamento de uma rota (objeto ou função `({ n, corpo, query, caminho }) => objeto |
 * undefined`, onde `n` é o nº da chamada àquela rota, a partir de 1):
 * - `status` (+ `corpo`): responde isso sem aplicar efeito; erro sem `corpo` leva o marcador.
 * - `html`: responde `status` com uma página HTML (ex.: 502 de proxy), sem JSON.
 * - `texto`: responde `status` (200) com texto que não é JSON.
 * - `atrasoMs`: espera antes de processar e responder.
 * - `semResposta`: aceita a conexão e nunca responde (o cliente estoura o timeout).
 * - `destruirSocket`: derruba a conexão sem responder.
 * - `criaESemResposta`: aplica o efeito e nunca responde.
 * - `respostaTardiaMs`: aplica o efeito já e responde só depois ("aceita e responde tarde").
 * - `semEfeito` (+ `corpo`): responde 200 sem aplicar o efeito (aceite que não valeu, ou que atrasa).
 * - `redirecionarPara`: responde 302.
 * - `limiteReset` (+ `status` 429): envia `X-RateLimit-Reset` com esse valor.
 */
export async function criarStubSkymail({ chavePrivada } = {}) {
  const chamadas = [];
  const comportamentos = new Map();
  const contagemPorRota = new Map();
  const timers = new Set();
  const segredo = chavePrivada === undefined ? undefined : Buffer.from(chavePrivada, 'base64');
  let dominios = new Map();
  let propriedades = new Map();
  let caixas = new Map();
  let excluidas = new Map();
  // Licenças por produto (CIT-68): `{ amount, count }`; `POST /mailbox` com o `accounttype` soma 1 em `count`.
  let licencas = new Map();
  // Zonas DNS (CIT-333): `{ entradas: [{ id, type, name, value, ttl, priority }], mxPadrao }`.
  let zonas = new Map();
  // DKIM (CIT-333): `{ configurado, aposPost }`; `aposPost`: 'configurado' | 'success_false' | 'nao_encontrado'.
  let dkims = new Map();
  let proximoIdDns = 1;
  let geracao = 0;
  let recusarAteGeracao = 0;
  let aoReceber = null;
  let esperas = [];

  function esperar(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms);
      timers.add(timer);
    });
  }

  function responder(res, status, corpo, cabecalhos = {}) {
    if (res.destroyed || res.writableEnded) return;
    const texto = corpo === undefined ? '' : JSON.stringify(corpo);
    res.writeHead(status, { 'Content-Type': 'application/json', ...cabecalhos });
    res.end(texto);
  }

  const erro = (status) => ({ status, corpo: { error: MARCADOR_CORPO } });

  function txtDe(dominio) {
    return `sky-domain-verification=TXT-STUB-${dominio}`;
  }

  function idDns() {
    return (proximoIdDns++).toString(16).padStart(32, '0');
  }

  function entradaDns(type, name, value, extras = {}) {
    return { id: idDns(), type, name, value, ttl: 3600, ...extras };
  }

  // As 18 entradas do `default-entries` (spike #48): MX, SPF, DMARC, 11 CNAME, SRV e 3 NS. Não sobrescreve
  // MX nem TXT `v=spf1` existentes na raiz; troca os NS da raiz pelos da marca branca.
  function aplicarEntradasPadrao(dominio, zona) {
    const naRaiz = (e) => e.name === dominio;
    const temMx = zona.entradas.some((e) => naRaiz(e) && e.type === 'MX');
    const temSpf = zona.entradas.some((e) => naRaiz(e) && e.type === 'TXT' && /^v=spf1/i.test(e.value));
    zona.entradas = zona.entradas.filter((e) => !(naRaiz(e) && e.type === 'NS'));
    if (!temMx) zona.entradas.push(entradaDns('MX', dominio, zona.mxPadrao, { priority: 10 }));
    if (!temSpf) zona.entradas.push(entradaDns('TXT', dominio, 'v=spf1 include:spf.emailemnuvem.com.br -all'));
    zona.entradas.push(entradaDns('TXT', `_dmarc.${dominio}`, 'v=DMARC1; p=none;'));
    for (const nome of CNAMES_PADRAO) zona.entradas.push(entradaDns('CNAME', `${nome}.${dominio}`, `${nome}.emailemnuvem.com.br`));
    zona.entradas.push(entradaDns('SRV', `_caldavs._tcp.${dominio}`, '0 443 caldav.emailemnuvem.com.br', { priority: 0 }));
    for (const n of [1, 2, 3]) zona.entradas.push(entradaDns('NS', dominio, `ns${n}.emailemnuvem.com.br`));
  }

  function corpoDkim() {
    return { success: true, data: { selector: 'skymail', record: DKIM_REGISTRO_STUB, privateKey: DKIM_PRIVADA_STUB } };
  }

  // Efeito padrão de cada rota (a Skymail "funcionando").
  function efeito(metodo, caminho, query, corpo) {
    const dominio = caminho.match(/^\/domain\/([^/]+)$/);
    if (dominio && metodo === 'GET') {
      const achado = dominios.get(dominio[1]);
      return achado ? { status: 200, corpo: { data: { domain: dominio[1], clientId: achado.clientId } } } : erro(404);
    }
    if (caminho === '/domain' && metodo === 'POST') {
      if (dominios.has(corpo?.domain)) return erro(409);
      dominios.set(corpo?.domain, { clientId: corpo?.clientId });
      return { status: 201, corpo: { data: { domain: corpo?.domain, clientId: corpo?.clientId } } };
    }
    const propriedade = caminho.match(/^\/domain\/([^/]+)\/property$/);
    if (propriedade && metodo === 'GET') {
      if (!propriedades.has(propriedade[1])) return erro(404);
      const txt = propriedades.get(propriedade[1]);
      return { status: 200, corpo: { data: txt === null ? {} : { txt } } };
    }
    if (propriedade && metodo === 'POST') {
      const txt = txtDe(propriedade[1]);
      propriedades.set(propriedade[1], txt);
      return { status: 200, corpo: { data: { txt } } };
    }
    const lixeira = caminho.match(/^\/mailbox\/deleted\/([^/]+)$/);
    if (lixeira && metodo === 'GET') {
      return excluidas.has(lixeira[1]) ? { status: 200, corpo: { data: { mail: lixeira[1] } } } : erro(404);
    }
    if (lixeira && metodo === 'DELETE') {
      if (!excluidas.delete(lixeira[1])) return erro(404);
      return { status: 200, corpo: { data: { deleted: true } } };
    }
    const caixa = caminho.match(/^\/mailbox\/([^/]+)$/);
    if (caixa && metodo === 'GET') {
      const achada = caixas.get(caixa[1]);
      return achada ? { status: 200, corpo: { data: { mail: caixa[1], ...achada } } } : erro(404);
    }
    if (caixa && metodo === 'PUT') {
      const achada = caixas.get(caixa[1]);
      if (!achada) return erro(404);
      if (corpo?.accountstatus !== undefined) achada.accountstatus = corpo.accountstatus;
      if (corpo?.password !== undefined) achada.senhaTrocada = true;
      return { status: 200, corpo: { data: { mail: caixa[1] } } };
    }
    if (caixa && metodo === 'DELETE') {
      const achada = caixas.get(caixa[1]);
      if (!achada) return erro(404);
      caixas.delete(caixa[1]);
      excluidas.set(caixa[1], achada);
      return { status: 200, corpo: { data: { deleted: true } } };
    }
    if (caminho === '/mailbox' && metodo === 'POST') {
      if (caixas.has(corpo?.mail) || excluidas.has(corpo?.mail)) return erro(409);
      caixas.set(corpo?.mail, { accounttype: corpo?.accounttype, accountstatus: corpo?.accountstatus ?? 'active' });
      const licenca = licencas.get(String(corpo?.accounttype));
      if (licenca) licenca.count += 1;
      return { status: 201, corpo: { data: { mail: corpo?.mail } } };
    }
    const entradas = caminho.match(/^\/dns\/([^/]+)\/entry$/);
    if (entradas && metodo === 'GET') {
      const zona = zonas.get(entradas[1]);
      if (!zona) return erro(404);
      const porPagina = Number(query.per_page ?? 500);
      const pagina = Number(query.page ?? 1);
      const data = zona.entradas.slice((pagina - 1) * porPagina, pagina * porPagina);
      return { status: 200, corpo: { data, count: zona.entradas.length } };
    }
    const padrao = caminho.match(/^\/dns\/([^/]+)\/entry\/default-entries$/);
    if (padrao && metodo === 'POST') {
      const zona = zonas.get(padrao[1]);
      if (!zona) return erro(404);
      aplicarEntradasPadrao(padrao[1], zona);
      return { status: 201, corpo: { success: true } };
    }
    const dkim = caminho.match(/^\/smtp-out\/dkim\/([^/]+)\/skymail(\/configuration)?$/);
    if (dkim && metodo === 'GET' && !dkim[2]) {
      const atual = dkims.get(dkim[1]);
      if (!atual?.configurado) return erro(404);
      if (atual.aposPost === 'success_false') return { status: 200, corpo: { success: false, message: 'DKIM configuration' } };
      if (atual.aposPost === 'nao_encontrado') return erro(404);
      return { status: 200, corpo: corpoDkim() };
    }
    if (dkim && metodo === 'POST' && dkim[2]) {
      const atual = dkims.get(dkim[1]) ?? { aposPost: 'configurado' };
      dkims.set(dkim[1], { ...atual, configurado: true });
      return { status: 200, corpo: corpoDkim() };
    }
    const produto = caminho.match(/^\/client\/[^/]+\/product\/([^/]+)$/);
    if (produto && metodo === 'GET') {
      const licenca = licencas.get(produto[1]);
      return licenca ? { status: 200, corpo: { data: { productId: Number(produto[1]), ...licenca } } } : erro(404);
    }
    return erro(404);
  }

  const servidor = http.createServer(async (request, res) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const metodo = request.method;
    const caminho = decodeURIComponent(url.pathname);
    const query = Object.fromEntries(url.searchParams);
    const corpo = await lerCorpo(request);
    const rotulo = rotuloDaRota(metodo, caminho);
    const n = (contagemPorRota.get(rotulo) ?? 0) + 1;
    contagemPorRota.set(rotulo, n);
    const chamada = { rotulo, metodo, caminho, query, cabecalhos: request.headers, corpo };
    chamadas.push(chamada);
    aoReceber?.(chamada);

    for (const espera of esperas.filter((e) => e.rotulo === rotulo && e.n === n)) espera.resolver();
    esperas = esperas.filter((e) => !(e.rotulo === rotulo && e.n === n));

    const definido = comportamentos.get(rotulo);
    const comportamento = (typeof definido === 'function' ? await definido({ n, corpo, query, caminho }) : definido) ?? {};

    if (comportamento.semResposta) return;
    if (comportamento.destruirSocket) {
      request.socket.destroy();
      return;
    }

    // Login: emite o `jti` da próxima geração.
    if (rotulo === 'POST /auth/login' && comportamento.status === undefined) {
      geracao += 1;
      chamada.jti = `JTI-MARCADOR-${String(geracao).padStart(4, '0')}`;
      responder(res, 200, { data: { jti: chamada.jti } });
      return;
    }

    // Demais rotas: o JWT HS256 precisa conferir com a chave decodificada.
    if (rotulo !== 'POST /auth/login' && segredo !== undefined) {
      const bruto = String(request.headers.authorization ?? '');
      const token = /^bearer (.+)$/i.test(bruto) ? bruto.replace(/^bearer /i, '') : '';
      const payload = token ? jwtConfere(token, segredo) : null;
      if (payload === null) {
        responder(res, 403, { error: MARCADOR_CORPO });
        return;
      }
      const geracaoDoToken = Number(PADRAO_JTI.exec(payload.jti ?? '')?.[1] ?? 0);
      chamada.geracaoDoToken = geracaoDoToken;
      if (geracaoDoToken <= recusarAteGeracao) {
        responder(res, 401, { error: MARCADOR_CORPO });
        return;
      }
    }

    if (comportamento.criaESemResposta) {
      efeito(metodo, caminho, query, corpo);
      return;
    }
    if (comportamento.atrasoMs) await esperar(comportamento.atrasoMs);
    if (comportamento.redirecionarPara) {
      res.writeHead(302, { Location: comportamento.redirecionarPara });
      res.end();
      return;
    }
    if (comportamento.html) {
      res.writeHead(comportamento.status ?? 502, { 'Content-Type': 'text/html' });
      res.end(`<html><body>${MARCADOR_CORPO}</body></html>`);
      return;
    }
    if (comportamento.texto) {
      res.writeHead(comportamento.status ?? 200, { 'Content-Type': 'text/plain' });
      res.end(`${MARCADOR_CORPO} nao e json`);
      return;
    }
    if (comportamento.status !== undefined && comportamento.status >= 400) {
      const cabecalhos = comportamento.limiteReset === undefined ? {} : { 'X-RateLimit-Reset': String(comportamento.limiteReset) };
      responder(res, comportamento.status, comportamento.corpo ?? { error: MARCADOR_CORPO }, cabecalhos);
      return;
    }
    if (comportamento.semEfeito) {
      responder(res, 200, comportamento.corpo ?? { success: true });
      return;
    }
    const padrao = efeito(metodo, caminho, query, corpo);
    const resposta = comportamento.status === undefined
      ? padrao
      : { status: comportamento.status, corpo: comportamento.corpo ?? padrao.corpo };
    if (comportamento.corpo !== undefined && comportamento.status === undefined) resposta.corpo = comportamento.corpo;
    if (comportamento.respostaTardiaMs) await esperar(comportamento.respostaTardiaMs);
    responder(res, resposta.status, resposta.corpo);
  });

  await new Promise((resolve) => servidor.listen(0, '127.0.0.1', resolve));
  const { port } = servidor.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    chamadas,
    /** Define o comportamento de uma rota, ex.: `definir('POST /mailbox', { status: 500 })`. */
    definir(rotulo, comportamento) {
      comportamentos.set(rotulo, comportamento);
    },
    /** Rótulos das requisições recebidas, na ordem (ex.: `POST /auth/login`). */
    rotulos() {
      return chamadas.map((c) => c.rotulo);
    },
    chamadasDe(rotulo) {
      return chamadas.filter((c) => c.rotulo === rotulo);
    },
    /** Quantas requisições `metodo` à rota (rótulo sem o método, ex.: `requisicoes('GET', '/mailbox/{m}')`). */
    requisicoes(metodo, rota) {
      return chamadas.filter((c) => c.rotulo === `${metodo} ${rota}`).length;
    },
    /** Quantos POST à rota (ex.: `postsPor('/domain')`, `postsPor('/mailbox')`). */
    postsPor(rota) {
      return chamadas.filter((c) => c.rotulo === `POST ${rota}`).length;
    },
    /** Licenças do produto (`GET /client/{id}/product/{p}` → `{ amount, count }`); sem semear, 404. */
    semearLicenca({ productId, amount, count }) {
      licencas.set(String(productId), { amount, count });
    },
    /** Estado atual da licença do produto (`{ amount, count }`) ou undefined. */
    licenca(productId) {
      return licencas.get(String(productId));
    },
    /** Quantos logins o stub emitiu (a geração atual do token). */
    logins() {
      return geracao;
    },
    /** 401 enquanto o JWT for de geração <= `n` (modo "token expirado"). */
    recusarAteGeracao(n) {
      recusarAteGeracao = n;
    },
    /** Callback síncrono chamado a cada requisição recebida (ex.: anotar o relógio falso). */
    aoReceber(fn) {
      aoReceber = fn;
    },
    semearDominio({ dominio, clientId }) {
      dominios.set(dominio, { clientId });
    },
    /** Propriedade (TXT) do domínio: `txt` string (GET 200 com TXT), `null` (GET 200 sem TXT). */
    semearPropriedade({ dominio, txt }) {
      propriedades.set(dominio, txt);
    },
    /** TXT que o stub devolve no POST da propriedade do domínio. */
    txtDe,
    semearCaixa({ endereco, excluida = false, accounttype = '55' }) {
      (excluida ? excluidas : caixas).set(endereco, { accounttype, accountstatus: 'active' });
    },
    caixa(endereco) {
      return caixas.get(endereco);
    },
    estaNaLixeira(endereco) {
      return excluidas.has(endereco);
    },
    temDominio(dominio) {
      return dominios.has(dominio);
    },
    /**
     * Zona DNS do domínio (CIT-333). `entradas`: as da zona (padrão: 1 A na raiz, id `ID_A_RAIZ_STUB`);
     * `mxPadrao`: o MX que o `default-entries` cria (padrão `mx-ha.emailemnuvem.com.br`). Sem zona, GET 404.
     */
    semearZona({ dominio, entradas, mxPadrao = 'mx-ha.emailemnuvem.com.br' }) {
      const iniciais = entradas ?? [{ id: ID_A_RAIZ_STUB, type: 'A', name: dominio, value: '192.0.2.10', ttl: 3600 }];
      zonas.set(dominio, { entradas: iniciais.map((e) => ({ ttl: 3600, ...e, id: e.id ?? idDns() })), mxPadrao });
    },
    /** Entradas atuais da zona (cópia) ou undefined. */
    zona(dominio) {
      return zonas.get(dominio)?.entradas.map((e) => ({ ...e }));
    },
    /**
     * DKIM do domínio (CIT-333). `configurado`: já configurado antes do job (GET 200). `aposPost`: a resposta
     * do GET depois do POST de configuração: 'configurado' (200 `success:true`), 'success_false' ou
     * 'nao_encontrado' (404). Sem semear: 404 até o POST, depois 200 `success:true`.
     */
    semearDkim({ dominio, configurado = false, aposPost = 'configurado' }) {
      dkims.set(dominio, { configurado, aposPost });
    },
    dkimConfigurado(dominio) {
      return dkims.get(dominio)?.configurado === true;
    },
    /** Resolve quando a `n`-ésima requisição à rota chegar ao stub (sem polling). */
    esperarChamada(rotulo, n = 1) {
      if ((contagemPorRota.get(rotulo) ?? 0) >= n) return Promise.resolve();
      return new Promise((resolver) => esperas.push({ rotulo, n, resolver }));
    },
    /** Zera estado, comportamentos e contagens entre testes. */
    limpar() {
      chamadas.length = 0;
      comportamentos.clear();
      contagemPorRota.clear();
      dominios = new Map();
      propriedades = new Map();
      caixas = new Map();
      excluidas = new Map();
      licencas = new Map();
      zonas = new Map();
      dkims = new Map();
      proximoIdDns = 1;
      geracao = 0;
      recusarAteGeracao = 0;
      aoReceber = null;
      esperas = [];
    },
    fechar() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      servidor.closeAllConnections?.();
      return new Promise((resolve) => servidor.close(resolve));
    },
  };
}
