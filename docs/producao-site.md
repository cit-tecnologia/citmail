# Site em produção: publicação e roteiro

História CIT-404 (épico #40). O site estático é publicado em `https://citmail.com.br` pelo mesmo workflow da API (`.github/workflows/publicar-producao.yml`), depois dela: o job `publicar-site` roda só se o `publicar-api` terminou publicado (output `publicado`, depois do smoke da API) e com a variable `SITE_PRODUCAO_HABILITADA=true` no environment `producao`. Desligada, o job entra no environment, pula os steps e termina verde com aviso no resumo; o `smoke-site` fica `skipped`. O `smoke-site` compara o sha256 de cada arquivo publicado com o do commit da tag e roda `tests/paginas.spec.js` (desktop e mobile) contra o domínio.

**Endereço publicado (CIT-488).** Desde a `v1.2.0`, a variable `SITE_PRODUCAO_URL` do environment `producao` diz em que endereço o site é conferido: `https://staging.citmail.com.br/` no teste fechado ou `https://citmail.com.br/` depois da virada. Vazia ou com outro valor, a publicação falha antes de tocar na VPS. A pasta é a mesma nos dois casos. O `smoke-site` usa o environment `producao-smoke`. O teste fechado tem roteiro próprio em [producao-teste-fechado.md](producao-teste-fechado.md); **até o fim dele, o "Roteiro" abaixo não é executado**: os blocos `citmail.com.br` e `www` são proibidos no Caddy do servidor e o DNS do apex não muda.

Em `citmail.com.br`, o site vai no **modo local**, como na homologação: no `ORIGENS_API` (seis cópias), só `staging` está ligado à API, na mesma origem, e as metas CSP não mudam. O painel volta ao login, o login e o checkout mostram "em breve" e a landing não consulta domínio. O Caddy serve `/var/www/citmail.com.br` com o bloco `citmail.com.br` de `api/deploy/producao/Caddyfile` (`import csp_site https://api.citmail.com.br`: com a meta em `'self'`, a interseção continua `'self'`).

Execução manual pelo responsável. **Placeholders obrigatórios:** nunca citar host, IP, porta SSH ou usuário de deploy reais; usar `<host-da-vps>`, `<porta-ssh>`, `<usuario-de-deploy-producao>`, `<usuario-de-deploy-homologacao>`.

## Roteiro [roteiro]

Ordem importa: o DNS vira por último, logo antes do Caddy e da publicação; tudo o que dá para preparar sem tráfego vem antes.

0. **Pré-requisitos.** A #93 (API de produção) publicada e a **#94 e a #98 aplicadas na VPS** (`api/deploy/comum/cabecalhos.caddy` instalado pelo roteiro de `docs/homologacao-api.md`, com o snippet `csp_site` de `cabecalhos.caddy` importado uma única vez no topo do Caddyfile global): sem ele, o bloco do site não passa no `caddy validate`.
1. **Inventário do DNS atual.** Listar os registros de `citmail.com.br` (A, AAAA, MX, TXT, CNAME) e registrar no comentário da história. **Anotar o registro A (e AAAA) antigo do apex e do `www`**: é o valor para reverter. Só A/AAAA mudam; **MX e TXT não são tocados**. Se o domínio passa pela Cloudflare, os registros do apex e do `www` ficam em "DNS only" (sem proxy), senão o Let's Encrypt não valida.
2. **TTL.** Reduzir o TTL dos registros A/AAAA que vão mudar (ex.: 300 s) com antecedência de pelo menos o TTL antigo.
3. **Pasta.** Criar com dono o usuário de deploy: `sudo install -d -o <usuario-de-deploy-producao> -g <usuario-de-deploy-producao> -m 755 /var/www/citmail.com.br`. Conferir que o usuário de deploy da homologação **não** escreve ali (`sudo -u <usuario-de-deploy-homologacao> touch /var/www/citmail.com.br/.teste` falha). Se a pasta já existir com conteúdo, **listar e copiar o conteúdo para fora antes da 1ª publicação**: o rsync usa `--delete-delay` e apaga tudo, exceto `.well-known/`.
4. **Secrets e variable.** Environment `producao` com `SSH_HOST`, `USER_PASSWORD`, `SSH_KNOWN_HOSTS`, `SSH_PORT` e `SSH_USER` como **secrets** (o `publicar-site` lê porta e usuário de secrets: o repositório é público e o Actions mostra variables no log). Criar a variable `SITE_PRODUCAO_HABILITADA=true` só no item 8.
5. **Aprovações do environment.** O run para de novo no `publicar-site` pedindo aprovação, mesmo com a variable desligada, e segura o `concurrency` (`publicar-producao`): uma execução pendente bloqueia as seguintes. Antes de qualquer "Run workflow", aprovar ou cancelar o run pendente.
6. **Virar o DNS.** Apex (e `www`, se o registro existir) apontando para `<host-da-vps>`: `dig +short citmail.com.br` = endereço da VPS, antes do item 7, senão o Caddy não emite o certificado. **Antes de virar**, encher a pasta do item 3 com os arquivos do site da mesma tag, como no passo B7 de `docs/go-live.md` (#99): com a pasta vazia, o domínio responderia 404 até o item 8.
7. **Caddy.** Copiar só os blocos `citmail.com.br` e `www.citmail.com.br` de `api/deploy/producao/Caddyfile` para `/etc/caddy/Caddyfile` (o `www` só se o registro DNS existir), rodar `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` e só então `systemctl reload caddy`. Conferir o certificado: `curl -vI https://citmail.com.br/` com Let's Encrypt válido.
8. **Ligar a publicação.** Criar a variable `SITE_PRODUCAO_HABILITADA=true` no environment `producao`, rodar "Run workflow" na `main` com o input `tag` = a tag já publicada no roteiro da API (ex.: `v1.1.0`) e aprovar os dois deployments. Não criar tag nova nem mover a existente: o ruleset proíbe. O run reimplanta a API na mesma tag, sem mudar nada, e depois publica o site. Se falhar, pôr a variable em `false` até corrigir.
9. **Depois da 1ª publicação.** `curl -sI https://citmail.com.br/painel.html` traz o `content-security-policy` do snippet `csp_site`; `curl -sI https://www.citmail.com.br/` redireciona (301) para o apex, se o `www` existir.

### Cabeçalhos de segurança (pré-requisito da #99)

HSTS, `X-Content-Type-Options: nosniff` e `Referrer-Policy` chegam pelo snippet `csp_site`, na CIT-98, e **não** são duplicados no bloco do site. A #99 só liga o front à API depois de a CIT-98 estar aplicada na VPS.

### Rollback

Reverter o DNS para o registro A antigo anotado no item 1 (o TTL baixo acelera). Para reverter o conteúdo, despachar ("Run workflow" na `main`) uma tag antiga: isso **também reimplanta a API** com a tag antiga e pode parar no código 9 (deriva do instalador, que compara o próprio sha256 com o `implantar.sh` da tag). Nesse caso, desligar `SITE_PRODUCAO_HABILITADA` e restaurar a cópia do item 3.

### Checklist

- [ ] #94 aplicada na VPS; `caddy validate` = 0 antes do reload.
- [ ] Inventário do DNS registrado, registro A antigo anotado, MX e TXT intocados, "DNS only" se Cloudflare.
- [ ] TTL reduzido.
- [ ] Pasta criada com `install -d`; usuário da homologação não escreve; conteúdo antigo copiado.
- [ ] Secrets (incluindo `SSH_PORT` e `SSH_USER`) no environment; run pendente aprovado ou cancelado.
- [ ] `dig +short citmail.com.br` = endereço da VPS.
- [ ] `curl -vI https://citmail.com.br/` com Let's Encrypt válido.
- [ ] `www` redirecionando para o apex, se o registro existir.
- [ ] `smoke-site` verde na primeira publicação.
- [ ] `curl -sI https://citmail.com.br/painel.html` com o CSP do snippet.

## Ligar o front à API de produção (#99)

Passo do roteiro da #99, **no mesmo deploy que ligar `PAINEL_HABILITADO` e `PEDIDOS_HABILITADO`** na API de produção. Antes disso, ligar o front exporia rotas que respondem 404 (o modo API mostra o botão de pedido). Sem curinga.

0. **Termos finais.** O CI reprova o apex ou o `www` no mapa enquanto os termos estiverem em minuta ou a política for provisória (CIT-488).
1. **Mapa `ORIGENS_API`.** Em cada uma das seis cópias, acrescentar a entrada exata `'https://citmail.com.br': 'https://api.citmail.com.br'` ao objeto: `assets/checkout.js`, `assets/landing.js`, `assets/login.js`, `assets/definir-senha.js`, `assets/painel.js`, `assets/pedido.js`.
2. **`connect-src` das metas CSP** (linha 5 de cada página): de `connect-src 'self'` para `connect-src 'self' https://api.citmail.com.br`; no `checkout.html`, de `connect-src 'self' https://viacep.com.br` para `connect-src 'self' https://api.citmail.com.br https://viacep.com.br`.
3. **Specs que fixam a política e mudam junto:** `tests/csp.spec.js` (linhas 20-26, 834 e 849), `tests/checkout-pedido.spec.js` (949-951), `tests/pedido.spec.js` (464), `tests/checkout-orcamento.spec.js` (561) e o CA4 de `tests/csp-cabecalho.spec.js` (126-136).
4. **Homologação** (`https://homolog.citmail.com.br`) continua fora do mapa até o ensaio do painel, feito só por `curl` na API ([producao-painel.md](producao-painel.md), item (a)); depois dele, mapear `homolog` → `https://api-homolog.citmail.com.br`.
