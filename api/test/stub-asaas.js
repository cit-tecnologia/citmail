// Stub HTTP local da API v3 do Asaas (CIT-61), só para os testes: escuta em 127.0.0.1
// (o `sem-rede.js` libera o loopback). Registra cada chamada, mantém o estado dos clientes
// e das assinaturas criados e deixa configurar, por rota, status, corpo, atraso, ausência
// de resposta e "aceita e responde tarde". Todo corpo de erro leva o marcador
// `CORPO-DO-STUB`, para provar que nenhum texto do Asaas chega a log ou resposta.
import http from 'node:http';

export const MARCADOR_CORPO = 'CORPO-DO-STUB';

// CIT-291: o `DELETE /payments/{id}` de cobrança paga é recusado (400).
const STATUS_PAGOS = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH', 'DUNNING_RECEIVED']);

function rotuloDaRota(metodo, caminho) {
  if (/^\/customers\/[^/]+$/.test(caminho)) return `${metodo} /customers/{id}`;
  if (/^\/payments\/[^/]+$/.test(caminho)) return `${metodo} /payments/{id}`;
  if (/^\/subscriptions\/[^/]+\/payments$/.test(caminho)) return `${metodo} /subscriptions/{id}/payments`;
  if (/^\/subscriptions\/[^/]+$/.test(caminho)) return `${metodo} /subscriptions/{id}`;
  return `${metodo} ${caminho}`;
}

function lerCorpo(request) {
  return new Promise((resolve) => {
    const pedacos = [];
    request.on('data', (pedaco) => pedacos.push(pedaco));
    request.on('end', () => {
      const texto = Buffer.concat(pedacos).toString('utf8');
      try {
        resolve(texto ? JSON.parse(texto) : undefined);
      } catch {
        resolve(texto);
      }
    });
    request.on('error', () => resolve(undefined));
  });
}

/**
 * Comportamento de uma rota (objeto ou função `({ n, corpo, query, caminho }) => objeto |
 * undefined`, onde `n` é o nº da chamada àquela rota, a partir de 1; `caminho` separa, por
 * exemplo, uma assinatura da outra em `GET /subscriptions/{id}/payments`):
 * - `status` (+ `corpo`): responde isso sem aplicar efeito; erro sem `corpo` leva o marcador.
 * - `atrasoMs`: espera antes de processar e responder.
 * - `semResposta`: aceita a conexão e nunca responde (o cliente estoura o timeout).
 * - `criaESemResposta`: aplica o efeito (cria o recurso) e nunca responde.
 * - `respostaTardiaMs`: aplica o efeito já e responde só depois ("aceita e responde tarde").
 * - `redirecionarPara`: responde 302.
 * - `semEfeito` (CIT-290): responde `status` (200) e `corpo` ({}) sem aplicar o efeito.
 */
export async function criarStubAsaas() {
  const chamadas = [];
  const comportamentos = new Map();
  const contagemPorRota = new Map();
  const timers = new Set();
  let clientes = [];
  let assinaturas = [];
  let pagamentos = [];
  let cobrancas = [];
  let removidas = [];
  let cobrancasRemovidas = [];
  const temMais = new Map();
  let sequencia = 0;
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

  function responder(res, status, corpo) {
    if (res.destroyed || res.writableEnded) return;
    const texto = corpo === undefined ? '' : JSON.stringify(corpo);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(texto);
  }

  // Efeito padrão de cada rota (o Asaas "funcionando").
  function efeito(metodo, caminho, query, corpo) {
    if (metodo === 'GET' && caminho === '/customers') {
      return { status: 200, corpo: { data: clientes.filter((c) => c.cpfCnpj === query.cpfCnpj) } };
    }
    if (metodo === 'POST' && caminho === '/customers') {
      sequencia += 1;
      const cliente = {
        id: `cus_stub_${sequencia}`,
        cpfCnpj: corpo?.cpfCnpj,
        name: corpo?.name,
        email: corpo?.email,
        externalReference: corpo?.externalReference
      };
      clientes.push(cliente);
      return { status: 200, corpo: { id: cliente.id } };
    }
    if (metodo === 'GET' && caminho === '/subscriptions') {
      return {
        status: 200,
        corpo: { data: assinaturas.filter((a) => a.externalReference === query.externalReference) }
      };
    }
    if (metodo === 'POST' && caminho === '/subscriptions') {
      sequencia += 1;
      const assinatura = {
        id: `sub_stub_${sequencia}`,
        externalReference: corpo?.externalReference,
        value: corpo?.value,
        ...(corpo?.nextDueDate === undefined ? {} : { nextDueDate: corpo.nextDueDate }),
        numero: sequencia,
        dateCreated: new Date(Date.UTC(2026, 0, 1, 0, 0, sequencia)).toISOString()
      };
      assinaturas.push(assinatura);
      return { status: 200, corpo: { id: assinatura.id } };
    }
    const payments = caminho.match(/^\/subscriptions\/([^/]+)\/payments$/);
    if (metodo === 'GET' && payments) {
      // CIT-290: assinatura removida (DELETE ou semeada `deleted`) → a listagem responde 404.
      if (removidas.some((a) => a.id === payments[1]) || assinaturas.some((a) => a.id === payments[1] && a.deleted)) {
        return { status: 404, corpo: { errors: [{ description: MARCADOR_CORPO }] } };
      }
      // Com `?limit=` (faturas do painel, CIT-86), só a lista semeada (`{ data: [] }` se não
      // houver), com `hasMore`. Sem `?limit=`: com cobrança semeada (CIT-73), a lista é a dela,
      // filtrada por `?status=`; sem cobrança, a resposta de antes (só a `invoiceUrl`), usada
      // pelos pedidos. A assinatura dona da cobrança não vai na resposta (só o `subscription`).
      const semeadas = cobrancas.filter((c) => c.assinaturaId === payments[1]).map(({ assinaturaId, ...c }) => c);
      if (query.limit !== undefined) {
        return { status: 200, corpo: { data: semeadas, hasMore: temMais.get(payments[1]) ?? false } };
      }
      if (semeadas.length > 0) {
        return { status: 200, corpo: { data: semeadas.filter((c) => query.status === undefined || c.status === query.status) } };
      }
      const assinatura = assinaturas.find((a) => a.id === payments[1]);
      const urlFatura = `https://stub.test/f/${assinatura?.numero ?? 0}`;
      return { status: 200, corpo: { data: assinatura ? [{ invoiceUrl: urlFatura }] : [] } };
    }
    const pagamento = caminho.match(/^\/payments\/([^/]+)$/);
    // CIT-290: `DELETE /payments/{id}` remove a cobrança semeada (404 se não existe). CIT-291: cobrança
    // paga (`RECEIVED`, `CONFIRMED`, `RECEIVED_IN_CASH`, `DUNNING_RECEIVED`) → 400 sem remover.
    if (metodo === 'DELETE' && pagamento) {
      const indice = cobrancas.findIndex((c) => c.id === pagamento[1]);
      if (indice < 0) return { status: 404, corpo: { errors: [{ description: MARCADOR_CORPO }] } };
      if (STATUS_PAGOS.has(cobrancas[indice].status)) {
        return { status: 400, corpo: { errors: [{ description: MARCADOR_CORPO }] } };
      }
      cobrancasRemovidas.push(cobrancas[indice].id);
      cobrancas.splice(indice, 1);
      return { status: 200, corpo: { deleted: true, id: pagamento[1] } };
    }
    // `GET /payments/{id}`: o semeado em `pagamentos`; CIT-291: sem ele, a cobrança semeada (sem a chave
    // interna); removida ou inexistente → 404.
    if (metodo === 'GET' && pagamento) {
      const achado = pagamentos.find((p) => p.id === pagamento[1]);
      if (achado) return { status: 200, corpo: achado };
      const cobranca = cobrancas.find((c) => c.id === pagamento[1]);
      if (!cobranca) return { status: 404, corpo: { errors: [{ description: MARCADOR_CORPO }] } };
      const { assinaturaId: _, ...corpoCobranca } = cobranca;
      return { status: 200, corpo: corpoCobranca };
    }
    // Cliente por id (painel, CIT-87): o GET devolve o semeado (removido inclusive, com
    // `deleted: true`); o PUT aplica `name`, `phone` e `mobilePhone` e devolve o cliente.
    const porId = caminho.match(/^\/customers\/([^/]+)$/);
    if (porId && (metodo === 'GET' || metodo === 'PUT')) {
      const achado = clientes.find((c) => c.id === porId[1]);
      if (!achado) return { status: 404, corpo: { errors: [{ description: MARCADOR_CORPO }] } };
      if (metodo === 'PUT') {
        for (const campo of ['name', 'phone', 'mobilePhone']) {
          if (corpo?.[campo] !== undefined) achado[campo] = corpo[campo];
        }
      }
      return { status: 200, corpo: { ...achado } };
    }
    const remocao = caminho.match(/^\/subscriptions\/([^/]+)$/);
    // Assinatura por id (cancelamento, CIT-88): `status` (padrão `ACTIVE`), `nextDueDate`,
    // `deleted`, `externalReference` (CIT-488) e, CIT-83, `value` (reais; padrão 0) da semeada; inexistente → 404. O `PUT`
    // (CIT-83, P13) aplica `value` e, com `updatePendingPayments: true`, também às cobranças
    // `PENDING` da assinatura; devolve `{ id, value, nextDueDate }`.
    if ((metodo === 'GET' || metodo === 'PUT') && remocao) {
      // CIT-290: assinatura removida pelo `DELETE` segue legível por id (`deleted: true`, como o Asaas).
      const achada = assinaturas.find((a) => a.id === remocao[1])
        ?? (metodo === 'GET' ? removidas.find((a) => a.id === remocao[1]) : undefined);
      if (!achada) return { status: 404, corpo: { errors: [{ description: MARCADOR_CORPO }] } };
      if (metodo === 'PUT') {
        if (corpo?.value !== undefined) achada.value = corpo.value;
        if (corpo?.endDate !== undefined) achada.endDate = corpo.endDate;
        if (corpo?.updatePendingPayments === true) {
          for (const c of cobrancas) {
            if (c.assinaturaId === achada.id && c.status === 'PENDING') c.value = achada.value;
          }
        }
        return {
          status: 200,
          corpo: {
            id: achada.id,
            value: achada.value,
            ...(achada.nextDueDate === undefined ? {} : { nextDueDate: achada.nextDueDate }),
            ...(achada.endDate === undefined ? {} : { endDate: achada.endDate }),
          },
        };
      }
      return {
        status: 200,
        corpo: {
          id: achada.id,
          status: achada.status ?? 'ACTIVE',
          value: achada.value === undefined ? 0 : achada.value,
          ...(achada.nextDueDate === undefined ? {} : { nextDueDate: achada.nextDueDate }),
          ...(achada.endDate === undefined ? {} : { endDate: achada.endDate }),
          ...(achada.externalReference === undefined ? {} : { externalReference: achada.externalReference }),
          ...(achada.deleted ? { deleted: true } : {}),
        },
      };
    }
    if (metodo === 'DELETE' && remocao) {
      const removida = assinaturas.find((a) => a.id === remocao[1]);
      if (removida) removidas.push({ ...removida, deleted: true });
      assinaturas = assinaturas.filter((a) => a.id !== remocao[1]);
      return { status: 200, corpo: { deleted: true, id: remocao[1] } };
    }
    return { status: 404, corpo: { errors: [{ description: MARCADOR_CORPO }] } };
  }

  const servidor = http.createServer(async (request, res) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const metodo = request.method;
    const caminho = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    const corpo = await lerCorpo(request);
    const rotulo = rotuloDaRota(metodo, caminho);
    const n = (contagemPorRota.get(rotulo) ?? 0) + 1;
    contagemPorRota.set(rotulo, n);
    chamadas.push({ rotulo, metodo, caminho, query, cabecalhos: request.headers, corpo });

    for (const espera of esperas.filter((e) => e.rotulo === rotulo && e.n === n)) espera.resolver();
    esperas = esperas.filter((e) => !(e.rotulo === rotulo && e.n === n));

    const definido = comportamentos.get(rotulo);
    const comportamento = (typeof definido === 'function' ? definido({ n, corpo, query, caminho }) : definido) ?? {};

    if (comportamento.semResposta) return;
    if (comportamento.criaESemResposta) {
      // Aplica o efeito (cria o recurso) e nunca responde: o cliente estoura o timeout.
      efeito(metodo, caminho, query, corpo);
      return;
    }
    if (comportamento.atrasoMs) await esperar(comportamento.atrasoMs);
    if (comportamento.semEfeito) {
      // CIT-290: responde (200 por padrão) sem aplicar o efeito, ex.: `PUT` que não persiste o `endDate`.
      responder(res, comportamento.status ?? 200, comportamento.corpo ?? {});
      return;
    }
    if (comportamento.redirecionarPara) {
      res.writeHead(302, { Location: comportamento.redirecionarPara });
      res.end();
      return;
    }
    if (comportamento.status !== undefined && comportamento.status >= 400) {
      responder(res, comportamento.status, comportamento.corpo ?? { errors: [{ description: MARCADOR_CORPO }] });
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
    /** Define o comportamento de uma rota, ex.: `definir('POST /subscriptions', { status: 500 })`. */
    definir(rotulo, comportamento) {
      comportamentos.set(rotulo, comportamento);
    },
    /** Rótulos das chamadas recebidas, na ordem (ex.: `GET /customers`). */
    rotulos() {
      return chamadas.map((c) => c.rotulo);
    },
    chamadasDe(rotulo) {
      return chamadas.filter((c) => c.rotulo === rotulo);
    },
    /**
     * Cliente já existente no Asaas (para o `GET /customers` e, CIT-87, o `GET`/`PUT
     * /customers/{id}`). `externalReference` e `notificationDisabled` opcionais (fora da
     * resposta quando não informados).
     */
    semearCliente({ id, documento, nome, email, deleted, externalReference, notificationDisabled }) {
      clientes.push({
        id,
        cpfCnpj: documento,
        ...(nome === undefined ? {} : { name: nome }),
        ...(email === undefined ? {} : { email }),
        ...(externalReference === undefined ? {} : { externalReference }),
        ...(notificationDisabled === undefined ? {} : { notificationDisabled }),
        ...(deleted ? { deleted: true } : {})
      });
    },
    /** Cliente do stub por id (CIT-87), para conferir o efeito do `PUT`. */
    cliente(id) {
      return clientes.find((c) => c.id === id);
    },
    /**
     * Assinatura já existente no Asaas (para o `GET /subscriptions` e, CIT-88, o `GET
     * /subscriptions/{id}`, com `nextDueDate` e `status` opcionais; CIT-83: `value` em reais,
     * opcional, e o `PUT /subscriptions/{id}`).
     */
    semearAssinatura({ id, externalReference, deleted, dateCreated, nextDueDate, status, value }) {
      sequencia += 1;
      assinaturas.push({
        id,
        externalReference,
        ...(value === undefined ? {} : { value }),
        numero: sequencia,
        ...(dateCreated ? { dateCreated } : {}),
        ...(nextDueDate === undefined ? {} : { nextDueDate }),
        ...(status === undefined ? {} : { status }),
        ...(deleted ? { deleted: true } : {})
      });
    },
    /** Pagamento já existente no Asaas (para o `GET /payments/{id}`); `value` em reais. */
    semearPagamento(pagamento) {
      pagamentos = pagamentos.filter((p) => p.id !== pagamento.id);
      pagamentos.push(pagamento);
    },
    /** Resolve quando a `n`-ésima chamada à rota chegar ao stub (sem polling). */
    esperarChamada(rotulo, n = 1) {
      if ((contagemPorRota.get(rotulo) ?? 0) >= n) return Promise.resolve();
      return new Promise((resolver) => esperas.push({ rotulo, n, resolver }));
    },
    assinaturasVivas() {
      return assinaturas.filter((a) => a.deleted !== true).map((a) => a.id);
    },
    /**
     * Cobrança de uma assinatura (CIT-73, para o `GET /subscriptions/{id}/payments`);
     * `value` em reais, datas em `AAAA-MM-DD`. CIT-86: `subscription` é o campo devolvido e
     * vale `assinaturaId` por padrão; `null` ou `undefined` explícitos (ausente) são
     * possíveis. Campos opcionais não informados ficam fora da resposta; `id` opcional
     * (padrão `pay_stub_<n>`).
     */
    semearCobranca(cobranca) {
      const { assinaturaId, id, deleted, ...campos } = cobranca;
      sequencia += 1;
      const subscription = Object.hasOwn(cobranca, 'subscription') ? cobranca.subscription : assinaturaId;
      cobrancas.push({
        assinaturaId,
        id: id ?? `pay_stub_${sequencia}`,
        ...Object.fromEntries(Object.entries(campos).filter(([, valor]) => valor !== undefined)),
        ...(subscription === undefined ? {} : { subscription }),
        ...(deleted ? { deleted: true } : {})
      });
    },
    /** CIT-290: muda o `status` da cobrança semeada (ex.: dívida paga entre dois ciclos). */
    mudarStatusCobranca(id, status) {
      const achada = cobrancas.find((c) => c.id === id);
      if (!achada) throw new Error(`stub: cobrança ${id} não existe`);
      achada.status = status;
    },
    /** CIT-290: some com a cobrança sem registrar chamada nem remoção (já removida "por fora"). */
    apagarCobranca(id) {
      cobrancas = cobrancas.filter((c) => c.id !== id);
    },
    /** CIT-290: ids das cobranças removidas por `DELETE /payments/{id}`, na ordem. */
    cobrancasRemovidas() {
      return [...cobrancasRemovidas];
    },
    /** CIT-290: põe o `endDate` da assinatura "manualmente", como a equipe faria no Asaas. */
    definirEndDate(assinaturaId, endDate) {
      const achada = assinaturas.find((a) => a.id === assinaturaId);
      if (!achada) throw new Error(`stub: assinatura ${assinaturaId} não existe`);
      achada.endDate = endDate;
    },
    /** Assinatura do stub por id (CIT-83), para conferir o `value` depois do `PUT`. */
    assinatura(id) {
      return assinaturas.find((a) => a.id === id);
    },
    /**
     * Cobrança `PENDING` seguinte da assinatura com o `value` atual dela (CIT-83: simula o ciclo
     * gerado depois da alteração). Devolve o id (`pay_stub_<n>`).
     */
    gerarCobranca(assinaturaId, dueDate) {
      const achada = assinaturas.find((a) => a.id === assinaturaId);
      sequencia += 1;
      const id = `pay_stub_${sequencia}`;
      cobrancas.push({
        assinaturaId, id, status: 'PENDING', value: achada?.value, dueDate, dateCreated: dueDate, subscription: assinaturaId,
      });
      return id;
    },
    /** Cobranças da assinatura (CIT-83), sem a chave interna, para conferir o `value`. */
    cobrancasDe(assinaturaId) {
      return cobrancas.filter((c) => c.assinaturaId === assinaturaId).map(({ assinaturaId: _, ...c }) => c);
    },
    /** `hasMore` da lista de faturas (`?limit=`) da assinatura (CIT-86); padrão false. */
    definirTemMais(assinaturaId, valor) {
      temMais.set(assinaturaId, valor);
    },
    /** Esquece chamadas, comportamentos e estado, entre cenários. */
    limpar() {
      chamadas.length = 0;
      comportamentos.clear();
      contagemPorRota.clear();
      esperas = [];
      clientes = [];
      assinaturas = [];
      pagamentos = [];
      cobrancas = [];
      removidas = [];
      cobrancasRemovidas = [];
      temMais.clear();
    },
    async fechar() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      servidor.closeAllConnections();
      await new Promise((resolve) => servidor.close(resolve));
    }
  };
}
