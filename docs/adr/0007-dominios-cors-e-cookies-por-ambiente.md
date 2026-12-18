# 0007. Domínios, CORS e cookies por ambiente

Status: aceito
Data: 2026-09-25

## Contexto

O site é estático e a API é outro processo, em outro host. O navegador só entrega respostas da API a páginas de outra origem se a API enviar os cabeçalhos CORS (compartilhamento de recursos entre origens). O cookie de sessão do painel (ADR 0008) só funciona se o navegador aceitar enviá-lo à API.

Decidido pelo responsável em 2026-09-25:

- A API de produção fica em `api.citmail.com.br`.
- A homologação da API fica num subdomínio equivalente: `api-homolog.citmail.com.br` (era `apihomol`; revisões de 2026-12-08 e 2026-12-18).
- A landing está hoje em `https://homolog.citmail.com.br` (homologação; era `novo`); a produção será só `https://citmail.com.br` (revisões de 2026-12-08 e 2026-12-18).

O resto deste ADR é proposta.

Ponto técnico que orienta a proposta: `homolog.citmail.com.br`, `citmail.com.br` e `api.citmail.com.br` são o mesmo site, então o cookie da API é de primeira parte. Uma página fora de `citmail.com.br` enviaria cookie de terceiros, que os navegadores atuais bloqueiam ou vão bloquear.

## Opções consideradas

### Opção 1: API em subdomínio próprio, allow-list de origens e cookie de primeira parte
A API responde CORS só para origens listadas por ambiente. O painel roda sob `citmail.com.br` e usa cookie de sessão.

### Opção 2: Painel servido pela própria API
A API entrega as páginas do painel no mesmo host. Tudo vira mesma origem e CORS some para o painel. Em troca, a API passa a servir HTML e o painel sai do fluxo de publicação estática (rsync).

### Opção 3: Token em `Authorization` em vez de cookie
O painel guarda um token e o envia no cabeçalho. Funciona entre sites, mas o token fica acessível ao JavaScript da página (risco de roubo por XSS) e a revogação exige lista de bloqueio.

## Decisão

**Decidido pelo responsável em 2026-09-25:** API de produção em `api.citmail.com.br`; homologação da API em subdomínio próprio; migração da landing para `citmail.com.br`. **Revisão de 2026-12-08:** sem GitHub Pages; produção só em `citmail.com.br`.

**Proposto:** Opção 1. Origens permitidas por ambiente:

| Ambiente | API | Origens permitidas | `credentials` |
|---|---|---|---|
| Produção | `https://api.citmail.com.br` | `https://citmail.com.br` | sim, só para a origem do painel |
| Homologação | `https://api-homolog.citmail.com.br` | `https://homolog.citmail.com.br` | sim, só para a origem do painel |
| Desenvolvimento | API local (`<porta-da-api>`) | `http://127.0.0.1:4200` (Vite) | sim |

Regras:

- Sem curinga (`*`) e sem refletir o `Origin` recebido. A lista vem da configuração do ambiente, com comparação exata.
- `Access-Control-Allow-Credentials: true` só para as origens do painel. Rotas públicas (consulta de domínio, orçamento, criação de pedido) aceitam também as origens da landing, sem credenciais.
- Resposta com `Vary: Origin`. Preflight com métodos e cabeçalhos explícitos.
- Cookie de sessão sem atributo `Domain` (fica preso ao host da API) e com prefixo `__Host-`. Assim o cookie da API de produção não vaza para a homologação, que está no mesmo site.
- Origem do painel em produção: `https://citmail.com.br/painel` ou `https://painel.citmail.com.br`. Os dois servem, desde que fiquem sob `citmail.com.br`. Em aberto.
- Homologação sem dados reais de clientes (só sandbox do Asaas e conta de teste da Skymail, E2-H5).

## Justificativa

- Mantém o site estático e o fluxo de publicação atual (rsync, como na homologação).
- Cookie de primeira parte evita o bloqueio de cookie de terceiros e permite `HttpOnly` (ADR 0008).
- Allow-list exata impede que outro site leia respostas autenticadas da API.
- A Opção 2 mistura servir páginas com a API; a Opção 3 expõe o token ao JavaScript.

## Consequências

- **Produção depende de uma publicação sem história.** Até o site ser publicado em `citmail.com.br`, o painel com sessão real só funciona na homologação (`homolog.citmail.com.br`) e em desenvolvimento. Nenhuma história cobre essa publicação (a E2-H6 a deixa fora do escopo). Caminhos: criar a história de publicação ou publicar o painel antes em `painel.citmail.com.br`. Registrado em "Decisões em aberto" do README.
- **Divergência com a E2-H5.** A API de homologação em subdomínio próprio contradiz a E2-H5: o critério 1 espera `https://novo.citmail.com.br/api/health`, e o critério 3 supõe a API no mesmo host do rsync do site. Ajuste proposto na seção "Ajustes de critérios em outras histórias" do README.
- Na publicação de produção: incluir `https://citmail.com.br` na allow-list e marcar essa origem com `credentials`. O cookie não muda, porque é preso ao host da API.
- Homologação e produção compartilham o site `citmail.com.br`: `SameSite` não os separa. A separação vem do cookie sem `Domain` e da checagem de `Origin` (ADR 0008).
- Em desenvolvimento, confirmar na #53 se o navegador aceita cookie `Secure` na origem de desenvolvimento (HTTP sem TLS). Alternativa: proxy do Vite para a API local, deixando tudo na mesma origem.
- Certificado HTTPS para o subdomínio da API de homologação, a cargo do ADR 0006.

## Revisões

- 2026-09-25: criação (CIT-47).
- 2026-09-25: ajustes da revisão (CIT-47).
- 2026-09-26: aceito pelo responsável (CIT-47). Itens em "Decisões em aberto" do README e revisões previstas pela #48 continuam valendo.
- 2026-11-23: o checkout ganhou o mapa fixo `ORIGENS_API` (CIT-176), hoje só com `http://localhost:4200` (desenvolvimento, mesma origem). As origens publicadas da API entram nesse mapa e no `connect-src` da CSP do checkout junto com a #57, sem curinga.
- 2026-11-23: ajuste da revisão (CIT-176): `npm run dev` aberto por `http://localhost:4200` usa o modo API do checkout e exige a API local ou um mock de `POST /api/orcamento` até a #57; aberto por `http://127.0.0.1:4200` segue o modo local.
- 2026-11-24: login e painel ganharam o mesmo mapa `ORIGENS_API` do checkout (CIT-70): fora dele (homologação, `127.0.0.1`), o login mostra "Painel disponível em breve" e o painel volta ao login, sem requisição à API. A API passa a responder CORS com credenciais só em `/api/painel/*` e só para `PAINEL_ORIGENS` (subconjunto de `CORS_ORIGENS`). A aceitação do cookie `__Host-`/`Secure` em `http://localhost` pelo navegador continua não exercitada: os testes de página usam mock da API, e os atributos do cookie são provados só nos testes da API. A conferência no navegador fica para a publicação da API (#57).
- 2026-12-05: a landing ganhou o mesmo mapa `ORIGENS_API` e a função `origemApi()` do checkout (CIT-90), hoje só com `http://localhost:4200`, para a consulta de domínio (`GET /api/dominios/disponibilidade`). No modo API a origem é a própria página, então `connect-src 'self'` já cobre a chamada e a CSP da landing e do checkout não muda. Fora do mapa (homologação, `127.0.0.1`), a landing não faz requisição e mostra "Confirmamos a disponibilidade do domínio na contratação.", sem simulação. As origens publicadas da API entram no mapa e no `connect-src` com a #57, sem curinga.
- 2026-12-08: o responsável decidiu não usar o GitHub Pages (CIT-314). A produção será só `https://citmail.com.br`: sai da allow-list proposta a origem `github.io`, com a consequência da origem compartilhada e o período de transição. A API de homologação fica em `https://apihomol.citmail.com.br`.
- 2026-12-11: API de homologação publicada (CIT-57): host `https://apihomol.citmail.com.br`, servido pelo Caddy na VPS e encaminhado para `127.0.0.1:3100` (código em `/srv/citmail-homolog/`, separado do site em `/var/www/novo.citmail.com.br/`). `CORS_ORIGENS` e `PAINEL_ORIGENS` da homologação = `https://novo.citmail.com.br`, com as integrações desligadas (`api/deploy/homologacao/app.env.modelo`). O front publicado ainda não chama a API: `ORIGENS_API` e o `connect-src` da CSP seguem sem a origem publicada (fora da CIT-57). Critérios 1 e 3 da E2-H5 aplicados (README, "Ajustes de critérios em outras histórias").
- 2026-12-15: site de produção (CIT-404): `https://citmail.com.br` é publicado pelo workflow de produção (`publicar-site` e `smoke-site`) no modo local, com os mesmos arquivos da homologação: `ORIGENS_API` e as metas CSP não mudam. A entrada `https://citmail.com.br` → `https://api.citmail.com.br` e o `connect-src` correspondente entram no mesmo deploy que ligar o painel e os pedidos (CIT-99; `docs/producao-site.md`).
- 2026-12-17: teste fechado da produção e endereços novos da homologação (CIT-488), decididos pelo responsável. Esta tabela substitui a da Decisão nos endereços:

  | Uso | Endereço | Origem permitida | Quem acessa |
  |---|---|---|---|
  | Teste fechado da produção, site e API (`/api`) | `https://staging.citmail.com.br` | `https://staging.citmail.com.br` | Equipe, pelo Cloudflare Access |
  | API de produção no teste | `https://api.citmail.com.br` | a mesma | Aberta, só `/api/health` e `/api/asaas/webhook` |
  | API de produção depois da virada | `https://api.citmail.com.br` | `https://citmail.com.br` | Aberta, todas as rotas |
  | Produção depois da virada, site | `https://citmail.com.br` | — | Público. Até lá, continua o site antigo |
  | Homologação, site | `https://homolog.citmail.com.br` (era `novo`) | — | Equipe, pelo Access |
  | Homologação, API | `https://api-homolog.citmail.com.br` (era `apihomol`) | `https://homolog.citmail.com.br` | Como antes |

  - **No teste, site e API ficam na mesma origem.** Com a API em `api`, pedidos e painel ficariam fora do Access; com ela em outro nome atrás do Access, o preflight `OPTIONS`, que não leva cookie, seria barrado. Por isso as chamadas do front com `credentials: 'omit'` passam a `same-origin`: levam o cookie do Access em `staging` e nenhum cookie em outra origem.
  - **`staging` só entra pelo túnel da Cloudflare**, num bloco do Caddy preso ao loopback. Os blocos do apex e do `www` são proibidos no servidor até a virada.
  - **O cookie de sessão** fica preso a `staging` no teste e a `api` depois da virada: as sessões do teste não valem em produção aberta.
  - **`staging` nunca vira homologação**: os links e as sessões dele são de produção.
  - A homologação responde pelos nomes antigos até a troca, feita em PR próprio. Roteiro: [producao-teste-fechado.md](../producao-teste-fechado.md).
- 2026-12-18: a homologação passa aos endereços novos no repositório (CIT-488, PR da troca): smoke, ZAP, monitor, CSP do site (`csp_site https://api-homolog.citmail.com.br`), modelo do `app.env` e documentos usam `https://homolog.citmail.com.br` e `https://api-homolog.citmail.com.br`, no mesmo servidor e na mesma pasta do site (`/var/www/novo.citmail.com.br`, nome interno que fica). Na transição, o Caddy atende os dois nomes em cada bloco e `CORS_ORIGENS` e `PAINEL_ORIGENS` levam as duas origens do site; os nomes antigos saem do DNS, do Caddy, do Access e das origens depois de 7 dias de homologação verde nos novos. A tabela, os itens da Decisão e o Contexto passam aos nomes novos, com o antigo entre parênteses; as notas de revisão anteriores ficam como estavam. O registro `api-homolog`, que apontava para o servidor do site antigo, é trocado para o da homologação (decisão do responsável de 2026-12-18; roteiro em [producao-teste-fechado.md](../producao-teste-fechado.md), H3).
