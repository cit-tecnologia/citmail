// @ts-check
import { readFileSync } from 'node:fs';

// CIT-49/CIT-158/CIT-94: utilitários de CSP compartilhados entre specs (spec não importa spec).
// Coletores de violação, leitura dos snippets Caddy de api/deploy/comum/cabecalhos.caddy,
// parser de política e injeção do cabeçalho Content-Security-Policy por page.route.

export const RAIZ = new URL('../', import.meta.url);
export const CAMINHO_SNIPPETS = 'api/deploy/comum/cabecalhos.caddy';

/** Registra em window.__csp as violações de CSP da própria página (não do pop-up). Chamar antes do goto. */
export async function registrarViolacoesCsp(page) {
  await page.addInitScript(() => {
    // @ts-ignore
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', e => {
      // @ts-ignore
      window.__csp.push({ violatedDirective: e.violatedDirective, blockedURI: e.blockedURI });
    });
  });
}

export async function violacoesCsp(page) {
  return page.evaluate(() => /** @type {any} */ (window).__csp || []);
}

/** Corpo (entre as chaves externas) do snippet `(nome) { ... }`. Falha alto se o snippet sumir. */
export function corpoDoSnippet(fonte, nome) {
  const inicio = fonte.search(new RegExp(`^\\(${nome}\\)\\s*\\{`, 'm'));
  if (inicio < 0) throw new Error(`snippet (${nome}) não encontrado em ${CAMINHO_SNIPPETS}`);
  const abre = fonte.indexOf('{', inicio);
  let nivel = 0;
  for (let i = abre; i < fonte.length; i++) {
    if (fonte[i] === '{') nivel++;
    else if (fonte[i] === '}' && --nivel === 0) return fonte.slice(abre + 1, i);
  }
  throw new Error(`snippet (${nome}) sem chave de fechamento em ${CAMINHO_SNIPPETS}`);
}

/** Valor entre aspas duplas do Content-Security-Policy do `header` com o matcher dado (ou sem matcher). */
function politicaDoHeader(corpo, matcher, nome) {
  const alvo = matcher ? `@${matcher}\\b` : '(?!@)';
  const m = corpo.match(new RegExp(`header\\s+${alvo}[\\s\\S]*?Content-Security-Policy\\s+"([^"\\n]*)"`));
  if (!m) throw new Error(`${nome}: header${matcher ? ' @' + matcher : ''} com Content-Security-Policy entre aspas não encontrado em ${CAMINHO_SNIPPETS}`);
  return m[1];
}

/**
 * Lê as políticas dos snippets. `{args[0]}` vira `origemApi` (padrão: um valor reconhecível).
 * @returns {{ site: string, checkout: string, api: string, fonte: string }}
 */
export function lerPoliticasDosSnippets(origemApi = 'https://api.exemplo.test') {
  const fonte = readFileSync(new URL(CAMINHO_SNIPPETS, RAIZ), 'utf8');
  const site = corpoDoSnippet(fonte, 'csp_site');
  const api = corpoDoSnippet(fonte, 'csp_api');
  const subst = p => p.replaceAll('{args[0]}', origemApi);
  return {
    fonte,
    site: subst(politicaDoHeader(site, 'demais', 'csp_site')),
    checkout: subst(politicaDoHeader(site, 'checkout', 'csp_site')),
    api: politicaDoHeader(api, null, 'csp_api'),
  };
}

/** Política → mapa diretiva → lista de fontes (diretiva em minúsculas). Falha alto em diretiva sem nome ou repetida. */
export function parsearPolitica(politica) {
  /** @type {Map<string, string[]>} */
  const mapa = new Map();
  for (const parte of politica.split(';').map(p => p.trim()).filter(Boolean)) {
    const [diretiva, ...fontes] = parte.split(/\s+/);
    const nome = diretiva.toLowerCase();
    if (mapa.has(nome)) throw new Error(`diretiva repetida: ${nome}`);
    mapa.set(nome, fontes);
  }
  return mapa;
}

/** Política da meta CSP de uma página da raiz (arquivo-fonte). */
export function lerMetaCsp(arquivo) {
  const html = readFileSync(new URL(arquivo, RAIZ), 'utf8');
  const m = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/i);
  if (!m) throw new Error(`${arquivo}: meta CSP não encontrada`);
  return m[1];
}

/**
 * Registra page.route nos documentos HTML da própria origem (com o subcaminho /citmail/ do Vite) e devolve a
 * página do Vite com o Content-Security-Policy como cabeçalho de resposta. `politicaOuOrigem`: política literal
 * (contém ';' ou um espaço) usada em toda página, ou origem da API para escolher a política dos snippets:
 * /checkout.html → checkout; demais → site. Chamar antes do goto.
 * @param {import('@playwright/test').Page} page
 * @param {string} politicaOuOrigem
 */
export async function aplicarCspPorCabecalho(page, politicaOuOrigem) {
  const literal = /[;\s]/.test(politicaOuOrigem);
  const politicas = literal ? null : lerPoliticasDosSnippets(politicaOuOrigem);
  await page.route(url => {
    const caminho = url.pathname;
    return caminho.startsWith('/citmail/') && (caminho.endsWith('/') || caminho.endsWith('.html'));
  }, async route => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const caminho = new URL(route.request().url()).pathname.replace(/^\/citmail/, '');
    const politica = politicas ? (caminho === '/checkout.html' ? politicas.checkout : politicas.site) : politicaOuOrigem;
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': politica } });
  });
}
