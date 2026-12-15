# Site em produção: publicação e roteiro

História CIT-404 (épico #40). O site estático é publicado em `https://citmail.com.br` pelo mesmo workflow da API (`.github/workflows/publicar-producao.yml`), depois dela: o job `publicar-site` roda só se o `publicar-api` terminou publicado (output `publicado`, depois do smoke da API) e com a variable `SITE_PRODUCAO_HABILITADA=true` no environment `producao`. Desligada, o job entra no environment, pula os steps e termina verde com aviso no resumo; o `smoke-site` fica `skipped`. O `smoke-site` compara o sha256 de cada arquivo publicado com o do commit da tag e roda `tests/paginas.spec.js` (desktop e mobile) contra o domínio.

O site vai no **modo local**, como na homologação: `ORIGENS_API` (seis cópias) e as metas CSP não mudam. O painel volta ao login, o login e o checkout mostram "em breve" e a landing não consulta domínio. O Caddy serve `/var/www/citmail.com.br` com o bloco `citmail.com.br` de `api/deploy/producao/Caddyfile` (`import csp_site https://api.citmail.com.br`: com a meta em `'self'`, a interseção continua `'self'`).

Execução manual pelo responsável. **Placeholders obrigatórios:** nunca citar host, IP, porta SSH ou usuário de deploy reais; usar `<host-da-vps>`, `<porta-ssh>`, `<usuario-de-deploy-producao>`.

## Roteiro [roteiro]

0. **Inventário do DNS atual.** Listar os registros de `citmail.com.br` (A, AAAA, MX, TXT, CNAME) e registrar no comentário da história. Só os registros A/AAAA do apex (e do `www`, se existir) mudam; **MX e TXT não são tocados**.
1. **DNS.** Apex apontando para `<host-da-vps>`: `dig +short citmail.com.br` = endereço da VPS, antes do item 3, senão o Caddy não emite o certificado.
2. **Permissão.** `/var/www/citmail.com.br` existe e o `<usuario-de-deploy-producao>` escreve nele: `sudo -u <usuario-de-deploy-producao> touch /var/www/citmail.com.br/.teste && sudo -u <usuario-de-deploy-producao> rm /var/www/citmail.com.br/.teste`. O rsync preserva só `.well-known/`.
3. **Caddy.** Acrescentar o bloco `citmail.com.br` de `api/deploy/producao/Caddyfile` ao `/etc/caddy/Caddyfile` (o snippet `csp_site` vem do arquivo da #94, já importado no topo), rodar `caddy validate --config /etc/caddy/Caddyfile` e só então `systemctl reload caddy`.
4. **Certificado.** `curl -vI https://citmail.com.br/` com certificado Let's Encrypt válido para o host.
5. **CSP.** `curl -sI https://citmail.com.br/painel.html` traz o `content-security-policy` do snippet `csp_site`.
6. **`www`.** Só se o registro DNS de `www.citmail.com.br` existir: bloco de redirecionamento para o apex. Sem o registro, nada a fazer.
7. **Por último: ligar a publicação.** Criar a variable `SITE_PRODUCAO_HABILITADA=true` no environment `producao` e publicar por tag (ou "Run workflow" na `main` com o input `tag`). Se falhar, pôr a variable em `false` até corrigir.

### Checklist

- [ ] Inventário do DNS registrado; MX e TXT intocados.
- [ ] `dig +short citmail.com.br` = endereço da VPS.
- [ ] Usuário de deploy escreve em `/var/www/citmail.com.br`.
- [ ] `caddy validate` = 0 antes do reload.
- [ ] `curl -vI https://citmail.com.br/` com Let's Encrypt válido.
- [ ] `curl -sI https://citmail.com.br/painel.html` com o CSP do snippet.
- [ ] `www` redirecionando para o apex, se o registro existir.
- [ ] `smoke-site` verde na primeira publicação.

## Ligar o front à API de produção (#99)

Passo do roteiro da #99, **no mesmo deploy que ligar `PAINEL_HABILITADO` e `PEDIDOS_HABILITADO`** na API de produção. Antes disso, ligar o front exporia rotas que respondem 404 (o modo API mostra o botão de pedido). Sem curinga.

1. **Mapa `ORIGENS_API`.** Em cada uma das seis cópias, acrescentar a entrada exata `'https://citmail.com.br': 'https://api.citmail.com.br'` ao objeto: `assets/checkout.js`, `assets/landing.js`, `assets/login.js`, `assets/definir-senha.js`, `assets/painel.js`, `assets/pedido.js`.
2. **`connect-src` das metas CSP** (linha 5 de cada página): de `connect-src 'self'` para `connect-src 'self' https://api.citmail.com.br`; no `checkout.html`, de `connect-src 'self' https://viacep.com.br` para `connect-src 'self' https://api.citmail.com.br https://viacep.com.br`.
3. **Specs que fixam a política e mudam junto:** `tests/csp.spec.js` (linhas 20-25 e 849), `tests/checkout-pedido.spec.js` (938-940), `tests/pedido.spec.js` (464), `tests/checkout-orcamento.spec.js` (561) e o CA4 de `tests/csp-cabecalho.spec.js` (126-136).
4. **Homologação** (`https://novo.citmail.com.br`) continua fora do mapa até a #405 e as flags da homologação.
