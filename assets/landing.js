// Guarda de carga: sem assets/precos.js (ou com uma versão antiga, sem PRECOS.limites) não há preço a exibir; avisa no lugar da calculadora.
// Só as funções da calculadora saem cedo (precosOk); header, menu, FAQ, busca e fade-in seguem.
const precosOk = typeof PRECOS !== 'undefined' && !!PRECOS.limites;
if (!precosOk) {
  document.querySelector('#pricing .calc-wrapper').innerHTML =
    '<p class="discount-info" role="alert">Não foi possível carregar os preços. Recarregue a página.</p>';
  document.querySelector('#pricing .billing-toggle').remove(); // sem preços, o ciclo não tem efeito
}
// ---- HEADER scroll effect ----
const header = document.getElementById('header');
window.addEventListener('scroll', () => {
  header.classList.toggle('scrolled', window.scrollY > 10);
  document.getElementById('scrollTop').classList.toggle('visible', window.scrollY > 400);
});

// ---- MOBILE NAV ----
const navToggle = document.getElementById('navToggle');
const nav = document.getElementById('nav');
function setNavOpen(open) {
  header.classList.toggle('nav-mobile-open', open);
  navToggle.setAttribute('aria-expanded', open);
  // Os botões ficam logo abaixo da lista de links, na altura real que ela ocupa.
  if (open) header.style.setProperty('--mobile-links-height', nav.querySelector('.nav-links').offsetHeight + 'px');
}
navToggle.addEventListener('click', () => setNavOpen(!header.classList.contains('nav-mobile-open')));
nav.querySelectorAll('.nav-links a, .nav-ctas a').forEach(a => a.addEventListener('click', () => setNavOpen(false)));
document.addEventListener('keydown', e => { if (e.key === 'Escape') setNavOpen(false); });

// ---- BILLING TOGGLE ----
let billing = 'monthly';
// Repasse ao checkout (CIT-91): domínio consultado ({ nome, tipo: 'novo' | 'existente' }) e ?cupom= da URL, sem validar.
let dominioConsultado = null;
const cupomRepasse = [new URLSearchParams(location.search).get('cupom')].find(c => c && c.trim()) || null;

function toggleBilling() {
  setBilling(billing === 'monthly' ? 'annual' : 'monthly');
}
function setBilling(mode) {
  if (!precosOk) return;
  billing = mode;
  document.getElementById('billingToggle').classList.toggle('annual', mode === 'annual');
  document.getElementById('toggleMonthly').classList.toggle('active', mode === 'monthly');
  document.getElementById('toggleAnnual').classList.toggle('active', mode === 'annual');
  document.getElementById('csAnnualNote').classList.toggle('visible', mode === 'annual');
  recalcAll();
}

// ---- CALCULADORA DE CONTAS ----
// Preços e descontos vêm de assets/precos.js (fonte única, mesma regra do checkout).
const ACCOUNT_TYPES = {
  '5gb':  { inputId:'qty5', subId:'sub5',  discTagId:'discTag5',  cardId:'card5',  unitId:'unitPrice5',  bdId:'breakdown5',  origId:'origPrice5',  finalId:'finalPrice5',  savId:'saving5'  },
  '25gb': { inputId:'qty25', subId:'sub25', discTagId:'discTag25', cardId:'card25', unitId:'unitPrice25', bdId:'breakdown25', origId:'origPrice25', finalId:'finalPrice25', savId:'saving25' },
  '50gb': { inputId:'qty50', subId:'sub50', discTagId:'discTag50', cardId:'card50', unitId:'unitPrice50', bdId:'breakdown50', origId:'origPrice50', finalId:'finalPrice50', savId:'saving50' },
};
const quantities = { '5gb': 0, '25gb': 0, '50gb': 0 };

// quantidade inteira entre 0 e o teto do tipo; abaixo do mínimo do tipo sobe ao mínimo, ou zera ao diminuir
// regra duplicada em ckNormalizeQty (checkout.js): manter as duas iguais. Mínimo e teto vêm de PRECOS.limites,
// lidos aqui (e não no ACCOUNT_TYPES) para a página não quebrar sem assets/precos.js.
function normalizeQty(type, raw, delta = 0) {
  const min = PRECOS.limites.minimoPorTipo[type];
  const q   = Math.min(Math.max(0, parseInt(raw) || 0), PRECOS.limites.contasPorTipo);
  if (q > 0 && q < min) return delta < 0 ? 0 : min;
  return q;
}

function changeQty(type, delta) {
  if (!precosOk) return;
  const cfg  = ACCOUNT_TYPES[type];
  const next = normalizeQty(type, quantities[type] + delta, delta);
  quantities[type] = next;
  document.getElementById(cfg.inputId).value = next;
  recalcType(type);
  recalcSummary();
}

function updateQty(type, raw) {
  if (!precosOk) return;
  const cfg = ACCOUNT_TYPES[type];
  const val = normalizeQty(type, raw);
  quantities[type] = val;
  document.getElementById(cfg.inputId).value = val;
  recalcType(type);
  recalcSummary();
}

// Valores do tipo, em centavos: unitários e a cascata do tipo (tabela, atual, cobrado e segmentos),
// anual sem volume; volume só no mensal (cascataCentavos, assets/precos.js).
function valoresTipo(type, qty) {
  const anual = billing === 'annual';
  const atual = PRECOS.contas[type];
  return {
    unit: unitarioCobradoCentavos(type, qty, anual),
    tabelaUnit: tabelaCentavos(atual),
    ...cascataCentavos(atual, qty, { conta: true, anual }),
  };
}

function recalcType(type) {
  if (!precosOk) return;
  const cfg = ACCOUNT_TYPES[type];
  const qty = quantities[type];
  const v   = valoresTipo(type, qty);

  const subEl = document.getElementById(cfg.subId);
  subEl.textContent = `R$ ${fmtCentavos(v.cobrado)}/mês`;
  subEl.classList.toggle('has-value', qty > 0);
  document.getElementById(cfg.cardId).querySelector(`[data-preco-tabela="conta:${type}"]`).textContent = `R$ ${fmtCentavos(v.tabelaUnit)}`;
  document.getElementById(cfg.unitId).innerHTML = `<span class="sr-only">por </span>R$ ${fmtCentavos(v.unit)}`;
  document.getElementById(cfg.cardId).classList.toggle('has-qty', qty > 0);

  const bdEl = document.getElementById(cfg.bdId);
  if (qty > 0) {
    bdEl.style.display = 'flex';
    document.getElementById(cfg.origId).textContent = `R$ ${fmtCentavos(v.tabela)}`;
    document.getElementById(cfg.finalId).innerHTML  = `<span class="sr-only">por </span>R$ ${fmtCentavos(v.cobrado)}/mês`;
    document.getElementById(cfg.savId).textContent  = `economia −R$ ${fmtCentavos(v.tabela - v.cobrado)}/mês`;
  } else {
    bdEl.style.display = 'none';
  }

  // Selo e dica de volume só no mensal (no anual não há desconto por volume).
  const discTagEl = document.getElementById(cfg.discTagId);
  if (qty > 0 && billing === 'monthly') {
    if (percentualVolume(qty, false) > 0) {
      discTagEl.innerHTML = `<span class="vol-badge"><svg class="icon" aria-hidden="true"><use href="assets/icons.svg#tag"></use></svg> −${DESCONTO_VOLUME_PCT}% por volume aplicado</span>`;
    } else {
      discTagEl.textContent = `Adicione mais ${VOLUME_MIN_QTD - qty} conta(s) para −${DESCONTO_VOLUME_PCT}% de volume`;
    }
  } else { discTagEl.textContent = ''; }
}

function recalcAll() {
  if (!precosOk) return;
  Object.keys(ACCOUNT_TYPES).forEach(recalcType);
  recalcSummary();
}

// Cascata do tipo no resumo: "de R$ T · −15% contratação −R$ A[ · −20% anual −R$ B | · −5% volume −R$ B]".
// Mesmo formato da .sum-disc do checkout; só renderiza o resultado de cascataCentavos. Quebra só entre segmentos.
function htmlCsDisc(v) {
  const seg = t => `<span class="cs-disc-seg">${t}</span>`;
  const partes = [
    seg(`de <s>R$ ${fmtCentavos(v.tabela)}</s>`),
    ...v.segmentos.map(sg => seg(`${sg.rotulo} −R$ ${fmtCentavos(sg.valor)}`)),
  ];
  return `<div class="cs-disc"><svg class="icon" aria-hidden="true"><use href="assets/icons.svg#tag"></use></svg> ${partes.join(' · ')}</div>`;
}

function recalcSummary() {
  if (!precosOk) return;
  const csEmpty    = document.getElementById('csEmpty');
  const csLines    = document.getElementById('csLines');
  const linesEl    = document.getElementById('csSummaryLines');
  const totalEl    = document.getElementById('csTotal');
  const periodEl   = document.getElementById('csPeriod');
  const economiaEl = document.getElementById('csEconomia');
  const names      = { '5gb':'E-mail 5 GB', '25gb':'E-mail 25 GB', '50gb':'E-mail 50 GB' };
  let grandTotal = 0, grandTabela = 0, totalAccounts = 0, html = '';

  Object.keys(ACCOUNT_TYPES).forEach(type => {
    const qty = quantities[type];
    if (qty === 0) return;
    totalAccounts += qty;
    const v = valoresTipo(type, qty);
    grandTotal += v.cobrado; grandTabela += v.tabela;
    html += `<div class="cs-line"><span class="lbl">${qty}× ${names[type]}</span><span class="val">R$ ${fmtCentavos(v.cobrado)}</span></div>`;
    html += htmlCsDisc(v);
  });

  const isEmpty = totalAccounts === 0;
  csEmpty.style.display = isEmpty ? 'block' : 'none';
  csLines.style.display = isEmpty ? 'none'  : 'block';
  economiaEl.hidden = isEmpty;

  if (!isEmpty) {
    html += `<div class="cs-line cs-line--total-tabela"><span class="lbl lbl--forte">Total de tabela</span><span class="val"><s>R$ ${fmtCentavos(grandTabela)}</s></span></div>`;
    linesEl.innerHTML = html;
    totalEl.textContent = `R$ ${fmtCentavos(grandTotal)}`;
    periodEl.textContent = billing === 'annual' ? `/mês · R$ ${fmtCentavos(grandTotal*12)}/ano` : '/mês';
    const economia = grandTabela - grandTotal;   // Σ por tipo de (tabela − cobrado)
    economiaEl.textContent = `Você economiza R$ ${fmtCentavos(economia)}/mês` + (billing === 'annual' ? ` (R$ ${fmtCentavos(economia*12)}/ano)` : '');
  } else {
    economiaEl.textContent = '';
  }

  atualizarCta();
}

// Monta o href do #calcCtaBtn a partir das quantidades, do ciclo e do repasse (domínio e cupom).
function atualizarCta() {
  if (!precosOk) return;
  const ctaBtn = document.getElementById('calcCtaBtn');
  if (quantities['5gb'] + quantities['25gb'] + quantities['50gb'] === 0) {
    ctaBtn.removeAttribute('href');
    ctaBtn.setAttribute('role', 'link');
    ctaBtn.setAttribute('aria-disabled', 'true');
    return;
  }
  const params = new URLSearchParams({ qty5:quantities['5gb'], qty25:quantities['25gb'], qty50:quantities['50gb'], cycle:billing });
  if (dominioConsultado) {
    params.set('dominio', dominioConsultado.nome);
    params.set('dominioTipo', dominioConsultado.tipo);
  }
  if (cupomRepasse) params.set('cupom', cupomRepasse);
  ctaBtn.href = `checkout.html?${params}`;
  ctaBtn.removeAttribute('role');
  ctaBtn.removeAttribute('aria-disabled');
}

// Links estáticos para o checkout (nav, hero, CTA final) levam só o cupom.
if (cupomRepasse) {
  document.querySelectorAll('a[href="checkout.html"]').forEach(a => {
    a.href = `checkout.html?${new URLSearchParams({ cupom: cupomRepasse })}`;
  });
}

// ---- DOMAIN SEARCH ----
// Origem da página → origem da API. Fora do mapa (homologação, 127.0.0.1) a busca fica no modo local, sem consulta.
// Origem publicada em outro host entra junto do connect-src da CSP.
// staging (teste fechado da produção, CIT-488): a API responde em /api da mesma origem, atrás do Cloudflare Access.
const ORIGENS_API = Object.freeze({
  'http://localhost:4200': 'http://localhost:4200',
  'https://staging.citmail.com.br': 'https://staging.citmail.com.br',
});
const DOMINIO_TIMEOUT_MS = 8000;
function origemApi() {
  return Object.prototype.hasOwnProperty.call(ORIGENS_API, location.origin) ? ORIGENS_API[location.origin] : null;
}

// Regras de nome duplicadas de checkout.js (e de api/src/pedidos/dominio.js): manter as três iguais (dominio-paridade.test.js).
function normalizarDominioNovo(v) {
  return v.trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '').replace(/\.com\.br$/, '');
}
function normalizarDominioExistente(v) {
  return v.trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}
function dominioNovoValido(n) {
  return /^[a-z0-9][a-z0-9-]{0,24}[a-z0-9]$/.test(n) && !/^[0-9]+$/.test(n) && n.slice(2, 4) !== '--';
}
function dominioExistenteValido(d) {
  return /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d);
}

let seqDominio = 0;            // só a resposta da consulta mais recente é aplicada
let controladorDominio = null; // AbortController da consulta em voo

// Monta um estado em #domainResult só com textContent (o nome digitado nunca vira HTML).
function mostrarEstadoDominio(classe, icone, partes) {
  const span = document.createElement('span');
  span.className = classe;
  if (icone) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', icone === 'loader-circle' ? 'icon icon-spin' : 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `assets/icons.svg#${icone}`);
    svg.append(use);
    span.append(svg, ' ');
  }
  span.append(...partes);
  document.getElementById('domainResult').replaceChildren(span);
}
function nomeForte(nome) {
  const strong = document.createElement('strong');
  strong.textContent = nome;
  return strong;
}
function mostrarIndisponivel(texto) {
  mostrarEstadoDominio('domain-indisponivel', 'info', [texto]);
}
function mostrarLivre(nome) {
  const aviso = document.createElement('span');
  aviso.className = 'domain-aviso';
  aviso.textContent = 'O registro é feito pela nossa equipe depois do pagamento e pode levar alguns dias úteis; o e-mail não fica ativo na hora.';
  const contratar = document.createElement('a');
  contratar.href = '#pricing';
  contratar.className = 'domain-contratar';
  contratar.textContent = 'Contratar →';
  mostrarEstadoDominio('domain-available', 'check', [nomeForte(nome), ' está livre.', aviso, contratar]);
}

function cancelarConsultaDominio() {
  seqDominio++;
  if (dominioConsultado) { dominioConsultado = null; atualizarCta(); }
  if (controladorDominio) controladorDominio.abort();
  controladorDominio = null;
}

async function checkDomain() {
  const bruto = document.getElementById('domainInput').value;
  const result = document.getElementById('domainResult');
  cancelarConsultaDominio();
  if (!bruto.trim()) { result.replaceChildren(); return; }

  const nome = normalizarDominioNovo(bruto);
  if (!dominioNovoValido(nome)) {
    const existente = normalizarDominioExistente(bruto);
    if (dominioExistenteValido(existente)) {
      dominioConsultado = { nome: existente, tipo: 'existente' };
      atualizarCta();
      mostrarEstadoDominio('domain-invalido', 'info', ['Por enquanto vendemos só domínios .com.br.']);
    } else {
      mostrarEstadoDominio('domain-invalido', 'info', ['Use de 2 a 26 letras, números ou hífen, sem hífen no início ou no fim e não só números.']);
    }
    return;
  }

  dominioConsultado = { nome: `${nome}.com.br`, tipo: 'novo' };
  atualizarCta();
  const origem = origemApi();
  if (!origem) {
    mostrarEstadoDominio('domain-neutro', 'info', ['Confirmamos a disponibilidade do domínio na contratação.']);
    return;
  }

  const seq = seqDominio;
  const controlador = new AbortController();
  controladorDominio = controlador;
  const prazo = setTimeout(() => controlador.abort(), DOMINIO_TIMEOUT_MS);
  mostrarEstadoDominio('domain-loading', 'loader-circle', ['Verificando disponibilidade…']);
  try {
    const resp = await fetch(`${origem}/api/dominios/disponibilidade?nome=${encodeURIComponent(nome)}`, { signal: controlador.signal });
    if (seq !== seqDominio) return;
    if (resp.status === 429) {
      const corpo = await resp.json().catch(() => ({}));
      if (seq !== seqDominio) return;
      const s = Number.isFinite(corpo.esperaSegundos) ? Math.max(1, Math.ceil(corpo.esperaSegundos)) : null;
      mostrarIndisponivel(s ? `Muitas consultas seguidas. Tente de novo em ${s} s.` : 'Muitas consultas seguidas. Tente de novo em instantes.');
      return;
    }
    // 404: consulta desligada na API (DOMINIOS_HABILITADO); mesmo texto do modo local.
    if (resp.status === 404) {
      mostrarEstadoDominio('domain-neutro', 'info', ['Confirmamos a disponibilidade do domínio na contratação.']);
      return;
    }
    const corpo = resp.ok ? await resp.json().catch(() => null) : null;
    if (seq !== seqDominio) return;
    // Só vale a resposta do nome consultado e com situação conhecida; o resto cai no indisponível.
    const dados = corpo && corpo.dominio === `${nome}.com.br` && ['disponivel', 'ocupado', 'indisponivel'].includes(corpo.situacao) ? corpo : null;
    if (dados && dados.situacao === 'ocupado') {
      dominioConsultado = { nome: `${nome}.com.br`, tipo: 'existente' };
      atualizarCta();
      mostrarEstadoDominio('domain-taken', 'x', [nomeForte(`${nome}.com.br`), ' já está registrado. Se ele é seu, siga para a contratação: ele já vai como domínio existente.']);
    } else if (dados && dados.situacao === 'disponivel') {
      mostrarLivre(`${nome}.com.br`);
    } else {
      mostrarIndisponivel('Não foi possível verificar agora; confirmamos na contratação.');
    }
  } catch {
    if (seq === seqDominio) mostrarIndisponivel('Não foi possível verificar agora; confirmamos na contratação.');
  } finally {
    clearTimeout(prazo);
  }
}

// O navegador pode restaurar o texto digitado ao recarregar; sem consulta guardada, o campo começa vazio.
if (!dominioConsultado) document.getElementById('domainInput').value = '';
document.getElementById('domainInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') checkDomain();
});
document.getElementById('domainInput').addEventListener('input', () => {
  cancelarConsultaDominio();
  document.getElementById('domainResult').replaceChildren();
});

// ---- FAQ ACCORDION ----
function toggleFaq(btn) {
  const item = btn.closest('.faq-item');
  const isOpen = item.classList.contains('open');
  document.querySelectorAll('.faq-item.open').forEach(el => el.classList.remove('open'));
  if (!isOpen) item.classList.add('open');
}

// ---- INTERSECTION OBSERVER (fade-in) ----
const observer = new IntersectionObserver(entries => {
  entries.forEach(entry => {
    if (entry.isIntersecting) {
      entry.target.classList.add('visible');
      observer.unobserve(entry.target);
    }
  });
}, { threshold: 0.1 });
document.querySelectorAll('.fade-in').forEach(el => observer.observe(el));

// ---- VÍNCULOS (sem handlers inline, CSP script-src 'self') ----
document.getElementById('domainCheckBtn').addEventListener('click', () => checkDomain());
document.getElementById('toggleMonthly')?.addEventListener('click', () => setBilling('monthly'));
document.getElementById('billingToggle')?.addEventListener('click', () => toggleBilling());
document.getElementById('toggleAnnual')?.addEventListener('click', () => setBilling('annual'));
document.querySelectorAll('button[data-qtd-tipo]').forEach(btn => {
  btn.addEventListener('click', e => changeQty(e.currentTarget.dataset.qtdTipo, Number(e.currentTarget.dataset.qtdDelta)));
});
document.querySelectorAll('input[data-qtd-tipo]').forEach(input => {
  input.addEventListener('change', e => updateQty(e.currentTarget.dataset.qtdTipo, e.currentTarget.value));
});
document.querySelectorAll('[data-faq-toggle]').forEach(btn => {
  btn.addEventListener('click', e => toggleFaq(e.currentTarget));
});
function voltarAoTopo() {
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
document.getElementById('scrollTop').addEventListener('click', voltarAoTopo);

// Cards e resumo dependem do JS (preços vêm de assets/precos.js): calcula na carga.
recalcAll();
