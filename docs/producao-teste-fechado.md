# Teste fechado da produção em staging.citmail.com.br

História CIT-488. Roteiro para o responsável executar sozinho, na ordem. Nenhum agente acessa servidor, Cloudflare, Asaas, Skymail ou environments do GitHub.

O teste usa a **produção de verdade**: cobrança real no Asaas, conta real na Skymail, banco de produção. Só a equipe entra, pelo Cloudflare Access (login exigido pela Cloudflare antes do site). Enquanto isso, `citmail.com.br` continua no site antigo e **não é tocado**. Os endereços de cada ambiente estão no [ADR 0007](adr/0007-dominios-cors-e-cookies-por-ambiente.md), revisão de 2026-12-17.

A abertura ao público, em `citmail.com.br`, não está aqui: ver [go-live.md](go-live.md).

**Marcadores.** Os de [go-live.md](go-live.md), mais `<banco>`, `<login-migracao>` e `<admin>` (o seu usuário com `sudo`). "VPS", aqui, é sempre o servidor **novo**, só da produção. Trocar só na hora de executar, nunca no repositório, em PR ou no Taiga.

**Banco**, aqui, é sempre o PostgreSQL de produção do CITMail, no servidor novo. Não é o Asaas nem a homologação.

**Regra de parada.** Conferência que não dá o resultado escrito interrompe a sequência: seguir o "Se não aparecer"; se não resolver, fazer a "Volta atrás" do passo.

## O que falta o responsável decidir

Nada desta seção foi aceito ainda. Ao decidir, registrar no Taiga, com a data, e atualizar aqui.

**Exceções às regras da produção:**

| Nº | Exceção | Por que seria tolerável só no teste | Bloqueia | Aceite |
|---|---|---|---|---|
| 1 | Ensaio do painel na homologação não feito antes | O painel é ensaiado em `staging`, fechado, antes da venda | painel (2.3) e 1ª compra | **PENDENTE** |
| 2 | Premissas S1 a S7 do cancelamento não provadas | O encerramento é feito direto no Asaas, sem depender do painel | painel (2.3) e 1ª compra | **PENDENTE** |
| 3 | Sem backup automático (issue #411) | Cópia manual do banco após cada compra | 1ª compra | **PENDENTE** |
| 4 | Expiração desligada com a venda ligada | Só com as condições da seção 3 | 1ª compra | **PENDENTE** |

**Outras decisões:** e-mails da equipe que entram no teste (bloqueia o passo T2); regras das compras, seção 3, e limite de gasto (bloqueiam a 1ª compra).

**De terceiros, antes da seção 2:** permissão do grupo para criar chave e webhook próprios na conta do Asaas, que é compartilhada; quem autoriza estorno; credenciais da Skymail e do SMTP.

## Ordem

1. Seção 1: provar a publicação com a `v1.1.0`, com venda, painel e webhook desligados.
2. Etapa B do Cloudflare: abrir `staging` só para a equipe.
3. Seção 2: publicar a `v1.2.0` e ligar uma parte por vez.
4. Seção 3: compras. Depois de cada uma, a cópia do banco.
5. Seção 5: encerrar as compras. Obrigatória antes de abrir ao público.

Os passos têm letra própria: `H` na etapa A, `T` na etapa B. `B1` a `B11` são sempre os de [go-live.md](go-live.md).

A seção 4 (voltar atrás) vale a qualquer momento. A etapa A é da homologação e não bloqueia o teste.

## 1. Provar a publicação com a v1.1.0

Seguir [go-live.md](go-live.md) até o B6, com as diferenças da seção "Servidor próprio da produção" de lá. O `app.env` é o do modelo, com `CORS_ORIGENS=https://citmail.com.br`: o workflow dessa tag confere essa origem.

**O que deve estar desligado.** Na VPS:

```sh
sudo grep -E '^([A-Z_]+_HABILITAD[AO]|EMAIL_TRANSPORTE)=' /etc/citmail/app.env
sudo grep -cE '^(www\.)?citmail\.com\.br' /etc/caddy/Caddyfile
```

**O que deve aparecer.** `DOMINIOS_HABILITADO=true`, as demais flags em `false`, `EMAIL_TRANSPORTE=desligado`; e `0` no Caddy: os blocos do apex e do `www` ficam fora. No GitHub, `SITE_PRODUCAO_HABILITADA` não existe ou está em `false`.

**Se não aparecer.** Corrigir o `app.env` ou o Caddyfile antes de criar a tag.

### 1.1. Provar que as flags estão desligadas

**O que fazer.** Depois do B6, repetir os três testes **por dentro** da VPS:

```sh
for r in pedidos painel/login asaas/webhook; do
  curl -s -o /dev/null -w "$r %{http_code}\n" -X POST -H 'Content-Type: application/json' -d '{}' "http://127.0.0.1:3200/api/$r"
done
```

**O que deve aparecer.** Três vezes `404`. O teste pelo endereço público não basta: com o bloco restrito da etapa B, o 404 vem do Caddy.

**Se não aparecer.** Alguma flag está ligada: "Se não aparecer" do B6.

**Volta atrás.** A do B5.

**O que fica público até a etapa B.** Com o bloco `api` completo, a consulta de domínio e o orçamento respondem a qualquer pessoa. Venda, painel e webhook, não. O bloco é trocado pelo restrito no T3, antes de ligar qualquer outra flag.

## Cloudflare: antes de mexer no DNS

Vale para as etapas A e B. Os nomes dos menus podem variar.

- **Procurar o nome em DNS → Records antes de criar ou trocar.** Se já existir, **parar**: anotar tipo, destino e nuvem, abrir o endereço e descobrir o que depende dele. Só trocar com a decisão do responsável.
- **Exceção: `api`.** O registro já existe e está certo (tipo A, nuvem cinza, servidor novo). Não trocar nem ligar a nuvem.
- **Nuvem laranja (Proxied):** o tráfego passa pela Cloudflare e o Access funciona. **Nuvem cinza (DNS only):** vai direto ao servidor e o Access **não** protege.

## Etapa A: endereços novos da homologação

Faz `homolog.citmail.com.br` e `api-homolog.citmail.com.br` responderem junto com `novo` e `apihomol`, que não param em nenhum momento. Precisa estar pronta antes do merge do PR que troca os endereços nos arquivos: sem ela, a publicação da `develop` fica vermelha. Aqui, o servidor é a **VPS da homologação**.

### H1. Anotar o que existe

**O que fazer.** No DNS, anotar tipo, destino e nuvem de `novo` e `apihomol`. Em Zero Trust → Networks → Tunnels, ver se `novo` chega por túnel. No servidor:

```sh
sudo grep -nE -A12 'novo\.citmail|apihomol\.citmail' /etc/caddy/Caddyfile
sudo cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.antes-488
sudo cp -p /etc/citmail-homolog/app.env /etc/citmail-homolog/app.env.antes-488
```

**O que deve aparecer.** O bloco de `novo`. Anotar se ele tem uma linha `tls` (certificado próprio).

**Se não aparecer.** Sem bloco de `apihomol`, ou sem o `app.env`: a API de homologação ainda não foi instalada. Pular H3, H5 e a parte de `api-homolog` no H4; isso não bloqueia o merge.

**Volta atrás.** Apagar as cópias.

### H2. Access antes do DNS

**O que fazer.** Zero Trust → Access → Applications → aplicação de `novo` → acrescentar o hostname `homolog.citmail.com.br`.

**O que deve aparecer.** Os dois nomes na mesma aplicação, com as mesmas políticas. O service token atual passa a valer para os dois.

**Se não aparecer.** Não criar o DNS de `homolog`: ele nasceria aberto.

**Volta atrás.** Retirar `homolog` da aplicação.

### H3. DNS de `api-homolog`

**O que fazer.** Criar `api-homolog` igual a `apihomol` (mesmo tipo, destino e nuvem) e conferir:

```sh
dig +short apihomol.citmail.com.br
dig +short api-homolog.citmail.com.br
```

**O que deve aparecer.** As duas saídas iguais. Vem antes do Caddy porque o certificado depende dele.

**Se não aparecer.** Esperar 5 min e repetir. Diferente: corrigir o registro.

**Volta atrás.** Apagar o registro `api-homolog`.

### H4. Caddy e certificado

**O que fazer.** `sudoedit /etc/caddy/Caddyfile`:

- no bloco de `apihomol`, pôr os dois nomes: `apihomol.citmail.com.br, api-homolog.citmail.com.br {`;
- no bloco do site, conforme o caso:

| Como `novo` é servido | O que fazer com `homolog` |
|---|---|
| Túnel | Acrescentar `homolog` ao bloco e, na Cloudflare, ao mesmo túnel. Não precisa de certificado no servidor |
| Linha `tls`, certificado que cobre os dois nomes | Acrescentar `homolog` ao bloco |
| Linha `tls`, certificado só de `novo` | Emitir outro em SSL/TLS → Origin Server para `homolog` e criar um **bloco separado**, com a mesma pasta e o mesmo `import` |
| Sem `tls`, nuvem laranja | O Access pode barrar o certificado automático: certificado de Origin Server e bloco separado, como acima |

- nos blocos do site, trocar a linha por `import csp_site https://api-homolog.citmail.com.br`.

Para ver os nomes de um certificado: `sudo openssl x509 -noout -ext subjectAltName -in <arquivo-do-certificado>`. Depois:

```sh
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
curl -s -o /dev/null -w '%{http_code}\n' https://api-homolog.citmail.com.br/api/health
```

**O que deve aparecer.** `Valid configuration` e `200`.

**Se não aparecer.** Erro de certificado: esperar 2 min e ver `sudo journalctl -u caddy -n 50 --no-pager`, o `dig` do H3 e as portas 80 e 443. Não recarregar em sequência: a Let's Encrypt limita as tentativas. Sem certificado em 30 min, voltar atrás. **Nunca** pôr `homolog` em nuvem cinza para obter certificado.

**Volta atrás.**

```sh
sudo cp -p /etc/caddy/Caddyfile.antes-488 /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
```

### H5. API de homologação

**O que fazer.** Em `sudo -e /etc/citmail-homolog/app.env`, somar `https://homolog.citmail.com.br` a `CORS_ORIGENS` (separado por vírgula, mantendo `novo`). Se `PAINEL_ORIGENS` e `PAINEL_URL_BASE` estiverem em uso: somar na primeira e trocar a segunda por `https://homolog.citmail.com.br/`.

```sh
sudo systemctl restart citmail-homolog-worker.service citmail-homolog-api.service
sleep 10
systemctl is-active citmail-homolog-worker.service citmail-homolog-api.service
curl -sI -H 'Origin: https://homolog.citmail.com.br' http://127.0.0.1:3100/api/health | grep -i '^access-control-allow-origin'
```

**O que deve aparecer.** Duas vezes `active` e `access-control-allow-origin: https://homolog.citmail.com.br`.

**Se não aparecer.** `sudo journalctl --namespace=citmail-homolog -u citmail-homolog-api -n 20 --no-pager` mostra o nome da variável errada.

**Volta atrás.** `sudo cp -p /etc/citmail-homolog/app.env.antes-488 /etc/citmail-homolog/app.env` e reiniciar os dois.

### H6. DNS de `homolog` e conferência

**O que fazer.** Criar `homolog` igual a `novo` (mesmo tipo, destino e nuvem; no túnel, ele cria sozinho). Depois:

```sh
for h in homolog novo; do curl -s -o /dev/null -w "$h %{http_code}\n" "https://$h.citmail.com.br/"; done
for h in api-homolog apihomol; do curl -s -o /dev/null -w "$h %{http_code}\n" "https://$h.citmail.com.br/api/health"; done
```

Abrir também `https://homolog.citmail.com.br/` no navegador, com o login da equipe.

**O que deve aparecer.** `302` ou `403` nos dois sites, `200` nas duas APIs, e o site de homologação no navegador depois do login.

**Se não aparecer.** `200` em `homolog` sem login: está **aberto**. Apagar o registro `homolog` agora e rever o H2. Erro 52x: rever o H4.

**Volta atrás.** Apagar `homolog` e `api-homolog` do DNS e fazer a volta atrás do H5, do H4 e do H2. Se o PR dos endereços já entrou, revertê-lo.

**Depois.** Fazer o merge do PR dos endereços e, no **sandbox** do Asaas, trocar o webhook para `api-homolog`. No GitHub nada muda: o environment `homologacao` mantém os mesmos secrets.

## Etapa B: abrir staging só para a equipe

Pré-requisitos: seção 1 verde e a release `1.2.0` mergeada na `main`, **ainda sem a tag**. Nenhuma flag nova ligada.

### T1. Service token

Credencial para o GitHub conferir o site sem login de pessoa.

**O que fazer.** Zero Trust → Access → Service Auth → Create Service Token, nome `citmail-smoke-producao`. Guardar o Client ID e o Client Secret no gerenciador de senhas e anotar o vencimento.

**O que deve aparecer.** O token na lista. O segredo aparece uma vez só.

**Se não aparecer.** Segredo perdido: apagar o token e criar outro.

**Volta atrás.** Revogar o token.

### T2. Aplicação no Access

**O que fazer.** Access → Applications → Add → Self-hosted. Não copiar a da homologação.

- Domínio `staging.citmail.com.br`, caminho vazio.
- Duração da sessão: **24 horas**, maior que a jornada de compra.
- Política `Equipe do teste`: ação **Allow**, Include → Emails → a lista decidida pelo responsável.
- Política `Smoke da publicação`: ação **Service Auth**, Include → Service Token → `citmail-smoke-producao`.

Depois, abrir as **outras** aplicações da lista.

**O que deve aparecer.** A aplicação com as duas políticas. Nenhuma outra com ação **Bypass** em `staging` ou num caminho dele, e nenhuma com `*.citmail.com.br`, que cobriria `api`.

**Se não aparecer.** Corrigir antes do T4: o caminho mais específico vence, e um Bypass abriria o teste.

**Volta atrás.** Apagar a aplicação, depois de retirar o túnel (T4).

### T3. Pasta e Caddy, antes do túnel

**O que fazer.** Na pasta `citmail-deploy` da VPS:

```sh
git fetch origin main && git checkout --detach origin/main
git rev-parse HEAD
diff api/deploy/comum/cabecalhos.caddy /etc/caddy/cabecalhos.caddy && echo iguais
sudo cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.antes-488
grep -cE '^import .*cabecalhos' /etc/caddy/Caddyfile
ls -A /var/www/citmail.com.br
sudo install -d -o <usuario-de-deploy-producao> -g <usuario-de-deploy-producao> -m 755 /var/www/citmail.com.br
stat -c '%U %a' /var/www/citmail.com.br
sudoedit /etc/caddy/Caddyfile
```

No editor, a partir de `api/deploy/producao/Caddyfile`:

1. acrescentar o bloco `http://staging.citmail.com.br:8088`;
2. **trocar** o bloco `api.citmail.com.br` pelo restrito, que só atende `/api/health` e `/api/asaas/webhook`;
3. **não** copiar os blocos `citmail.com.br` e `www.citmail.com.br`. Com eles, o site poderia ser aberto por fora do Access.

Depois:

```sh
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
ss -ltn 'sport = :8088 or sport = :3200'
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: staging.citmail.com.br' http://127.0.0.1:8088/api/health
curl -s -o /dev/null -w '%{http_code}\n' https://api.citmail.com.br/api/health
```

**O que deve aparecer.** O sha que vai receber a tag `v1.2.0`; `iguais`; `1`; pasta vazia ou inexistente; o usuário de deploy e `755`; `Valid configuration`; as portas 8088 e 3200 **só** em `127.0.0.1`; e duas vezes `200`.

**Se não aparecer.**

- `diff` com diferenças: reinstalar o `cabecalhos.caddy` ([go-live.md](go-live.md), B2).
- `0` no `grep`: falta o `import cabecalhos.caddy`; sem ele a validação falha.
- Pasta com conteúdo: copiar para fora antes. A publicação apaga o que encontrar.
- 8088 em `*` ou `0.0.0.0`: falta a linha `bind 127.0.0.1`. Corrigir já.

**Volta atrás.** Só com venda, painel e webhook desligados, porque a cópia traz o bloco `api` completo:

```sh
sudo cp -p /etc/caddy/Caddyfile.antes-488 /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
```

### T4. Túnel e DNS

**O que fazer.** Procurar `staging` no DNS (regra do início). Depois, Zero Trust → Networks → Tunnels → Create → Cloudflared, nome `citmail-producao`.

1. Instalar o conector na VPS com o comando da tela. Ele contém um segredo: não colar em chat, PR nem Taiga.
2. Public Hostname: `staging.citmail.com.br`, tipo HTTP, `127.0.0.1:8088`.
3. No mesmo formulário, Additional settings → Access: ligar **Protect with Access** e escolher a aplicação do T2.

```sh
systemctl is-active cloudflared
```

**O que deve aparecer.** `active`; o túnel `Healthy` na tela; no DNS, `staging` criado pelo túnel, em nuvem laranja. `api`, apex e `www` como estavam.

**Se não aparecer.** Túnel `Down`: ver `sudo journalctl -u cloudflared -n 50 --no-pager` e se o firewall deixa sair pela porta 7844. Registro já existente: parar.

**Volta atrás.** Apagar o Public Hostname e o registro `staging`; `sudo systemctl disable --now cloudflared`.

### T5. Cache e ofuscação de e-mail

**O que fazer.** Caching → Cache Rules: hostname igual a `staging.citmail.com.br` → Bypass cache. Rules → Configuration Rules: mesmo hostname → Email Obfuscation desligada.

**O que deve aparecer.** As duas regras ativas. A ofuscação altera o HTML e reprovaria a conferência da publicação.

**Se não aparecer.** Seguir; se o `smoke-site` acusar diferença só em páginas `.html`, voltar aqui.

**Volta atrás.** Apagar as duas regras.

### T6. GitHub

**O que fazer.** Settings → Environments.

1. Criar `producao-smoke`, **sem aprovador**, restrito a `main` e `v*.*.*`. Secrets: `CF_ACCESS_CLIENT_ID` e `CF_ACCESS_CLIENT_SECRET`, os do T1.
2. Em `producao`, criar a variable `SITE_PRODUCAO_URL` = `https://staging.citmail.com.br/`, com a barra no fim.

**O que deve aparecer.** Os dois secrets em `producao-smoke` e a variable em `producao`. `SITE_PRODUCAO_HABILITADA` continua desligada.

**Se não aparecer.** Sem a variable, ou com outro valor, a publicação falha antes de tocar na VPS.

**Volta atrás.** Apagar o environment `producao-smoke`. Não apagar a variable se já houve publicação da `1.2.0`.

### T7. Provar que está fechado

**O que fazer.** De um computador **fora** da VPS:

```sh
curl -s -o /dev/null -w 'site %{http_code}\n' https://staging.citmail.com.br/
curl -s -o /dev/null -w 'health %{http_code}\n' https://staging.citmail.com.br/api/health
curl -s -o /dev/null -w 'pedidos %{http_code}\n' -X POST -H 'Content-Type: application/json' -d '{}' https://staging.citmail.com.br/api/pedidos
curl -sk -o /dev/null -w 'direto %{http_code}\n' --connect-timeout 10 --resolve staging.citmail.com.br:443:<ip-da-vps> https://staging.citmail.com.br/
for h in staging.citmail.com.br citmail.com.br; do echo "== $h"; curl -sk -i -H "Host: $h" https://api.citmail.com.br/; echo; done
for r in health '' pedidos orcamento painel/sessao; do curl -s -o /dev/null -w "api/$r %{http_code}\n" "https://api.citmail.com.br/api/$r"; done
curl -s -o /dev/null -w 'webhook %{http_code}\n' -X POST -H 'Content-Type: application/json' -d '{}' https://api.citmail.com.br/api/asaas/webhook
```

**O que deve aparecer.**

| Chamada | Esperado |
|---|---|
| `site`, `health`, `pedidos` em `staging` | `302` ou `403` |
| `direto` | `000` |
| Host forjado (as duas com `==`) | corpo vazio ou código 4xx. **Nunca** HTML do site nem JSON da API. Um `200` vazio serve |
| `api/health` | `200` |
| As outras de `api` | `404` |
| `webhook` | `404`. Só depois do 2.5 passa a `401` |

No navegador, `https://staging.citmail.com.br/` pede o login; um e-mail da lista entra, outro não. O site ainda responde 404 depois do login: a pasta está vazia até o 2.4.

**Se não aparecer.** Qualquer página ou resposta da API sem login: **não ligar nada**. Parar o túnel (volta atrás do T4) e rever T2 e T3.

**Volta atrás.** Nada a desfazer: só leitura.

### T8. Provar o IP do visitante

O limite de tentativas e o registro do aceite dependem do IP certo.

**O que fazer.** Na VPS, com IPs falsos de documentação:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: staging.citmail.com.br' -H 'X-Forwarded-For: 203.0.113.9' -H 'Cf-Connecting-Ip: 203.0.113.10' http://127.0.0.1:8088/api/x-forwarded-for-teste
sudo journalctl --namespace=citmail -u citmail-api -n 5 --no-pager | grep 'request completed'
```

Depois, com login no Access, abrir `https://staging.citmail.com.br/api/x-forwarded-for-teste` no computador e no celular fora do Wi-Fi, e repetir o `journalctl`.

**O que deve aparecer.** `404` e o IP `203.0.113.10`, nunca o `203.0.113.9`. Nas duas aberturas, o IP público de cada rede.

**Se não aparecer.** Conferir a linha `header_up X-Forwarded-For` do bloco de `staging`. Com `127.0.0.1` no log, não ligar a venda.

**Volta atrás.** Nada a desfazer.

## 2. Publicar a v1.2.0 e ligar, uma parte por vez

Antes de cada edição do `app.env`, guardar uma cópia. Ela contém segredos e fica só na VPS:

```sh
sudo cp -p /etc/citmail/app.env /etc/citmail/app.env.antes-<passo>
```

**Reiniciar e conferir.** Usado em todos os passos, sempre o worker primeiro:

```sh
sudo grep -oE '^[A-Z0-9_]+=' /etc/citmail/app.env | sort | uniq -d
sudo systemctl restart citmail-worker.service
sudo systemctl restart citmail-api.service
sleep 10
systemctl is-active citmail-worker.service citmail-api.service
curl -fsS http://127.0.0.1:3200/api/health; echo
```

**O que deve aparecer.** Nada na primeira linha (nenhuma variável repetida), duas vezes `active` e `{"status":"ok","banco":"ok"}`.

**Se não aparecer.** `sudo journalctl --namespace=citmail -u citmail-api -u citmail-worker -n 30 --no-pager` diz o nome da variável que falta ou está errada.

**Volta atrás.** `sudo cp -p /etc/citmail/app.env.antes-<passo> /etc/citmail/app.env` e reiniciar e conferir.

### 2.1. Endereços no `app.env`

**O que fazer.** `sudo -e /etc/citmail/app.env`, **sem reiniciar**: a publicação do 2.2 reinicia.

```
CORS_ORIGENS=https://staging.citmail.com.br
PAINEL_ORIGENS=https://staging.citmail.com.br
PAINEL_URL_BASE=https://staging.citmail.com.br/
```

```sh
sudo grep -E '^(CORS_ORIGENS|PAINEL_ORIGENS|PAINEL_URL_BASE)=' /etc/citmail/app.env
```

**O que deve aparecer.** As três linhas, sem `citmail.com.br` puro em nenhuma. Só `PAINEL_URL_BASE` termina em barra.

**Se não aparecer.** Corrigir no editor. Linha que já existe é trocada, não repetida.

**Volta atrás.** Restaurar a cópia.

### 2.2. Tag v1.2.0, ainda sem o site

**O que fazer.** Criar a tag no commit conferido no T3, como no B5 de [go-live.md](go-live.md), itens 4 a 7, com `v1.2.0` no lugar de `v1.1.0`. **A tag não se move nem se apaga.**

**O que deve aparecer.** `publicar-api` verde, com `resultado: 0` e a conferência de CORS. `publicar-site` verde, com aviso de site desligado, e `smoke-site` pulado. Na VPS, `readlink /srv/citmail/current` mostra o sha da tag.

**Se não aparecer.** Erro sobre `SITE_PRODUCAO_URL`: T6. Erro de CORS: 2.1. Código de saída: [producao-api.md](producao-api.md), "Runbook"; no 9, reinstalar o instalador.

**Volta atrás.** [producao-api.md](producao-api.md), "Rollback". A `v1.1.0` só pode voltar com **venda e Skymail desligadas**: ela não tem as correções da CIT-472 e da CIT-481.

### 2.3. Banco, SMTP e painel

Só com as exceções 1 e 2 **aceitas**.

**O que fazer.** Seguir [producao-painel.md](producao-painel.md): item (b), esperado `OK`; item (c), com as `SMTP_*` e `EMAIL_TRANSPORTE=smtp` no `app.env`. Só depois, acrescentar:

```
PAINEL_HABILITADO=true
PAINEL_PRODUCAO_LIBERADO=true
```

Reiniciar e conferir. Depois:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: staging.citmail.com.br' -H 'Origin: https://staging.citmail.com.br' http://127.0.0.1:8088/api/painel/sessao
curl -s -o /dev/null -w '%{http_code}\n' https://api.citmail.com.br/api/painel/sessao
```

**O que deve aparecer.** `401` e `404`. O login completo é testado com a conta da 1ª compra.

**Se não aparecer.** Primeiro `404`: flag não aplicada. Segundo diferente de `404`: o bloco `api` não é o restrito; voltar ao T3.

**Volta atrás.** `PAINEL_HABILITADO=false`, e não só a liberação: [producao-painel.md](producao-painel.md), item (d), "Volta atrás".

### 2.4. Publicar o site

**O que fazer.** No environment `producao`, `SITE_PRODUCAO_HABILITADA=true`. Actions → "Publicar produção" → "Run workflow" na `main`, com a tag **já existente** `v1.2.0`. Aprovar os dois jobs.

**O que deve aparecer.** `publicar-api`, `publicar-site` e `smoke-site` verdes. No navegador, com login no Access, `staging` abre; no celular não há rolagem lateral e os botões são alcançáveis. `https://citmail.com.br` continua com o site **antigo**.

**Se não aparecer.** `smoke-site` com 302, 401 ou 403: token do T1, política do T2 ou secrets do T6. Diferença de arquivo só em `.html`: T5. Conferência sem credencial com `200`: `staging` está **aberto**; parar o túnel (T4). Depois de mudar `SITE_PRODUCAO_URL`, usar sempre "Run workflow", e não "Re-run failed jobs", que reaproveita o endereço antigo.

**Volta atrás.** `SITE_PRODUCAO_HABILITADA=false`. Para tirar o site do ar, parar o túnel (T4).

### 2.5. Asaas: chave e webhook só do CITMail

A conta é compartilhada com outras empresas do grupo. **Não editar nem apagar chave ou webhook que já existam.** A ordem importa: com o webhook criado antes da API, os eventos do grupo receberiam 404 e parariam a fila.

**O que fazer.**

1. No Asaas, criar uma chave de API nova, só do CITMail. Na VPS, gerar o token: `openssl rand -hex 32`. Guardar os dois no gerenciador de senhas.
2. Gravar **juntos** no `app.env`:

   ```
   ASAAS_API_KEY=<chave criada agora>
   ASAAS_BASE_URL=https://api.asaas.com/v3
   ASAAS_WEBHOOK_TOKEN=<token gerado agora>
   WEBHOOK_ASAAS_HABILITADO=true
   ```

   Com a flag e sem a chave, o worker não sobe; sem o token, é a API que não sobe. Conferir o endereço à mão: o sistema aceita também o do sandbox.

   ```sh
   sudo grep -cE '^(ASAAS_API_KEY|ASAAS_BASE_URL|ASAAS_WEBHOOK_TOKEN|WEBHOOK_ASAAS_HABILITADO)=.' /etc/citmail/app.env
   sudo grep -xF 'ASAAS_BASE_URL=https://api.asaas.com/v3' /etc/citmail/app.env
   ```

3. Reiniciar e conferir. Depois:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' -d '{}' https://api.citmail.com.br/api/asaas/webhook
   ```

4. Só com `401`, criar no Asaas um webhook **novo**: endereço `https://api.citmail.com.br/api/asaas/webhook`, o mesmo token e todos os eventos `PAYMENT_*`, inclusive estorno e contestação (lista em [homologacao-api.md](homologacao-api.md), "Webhook do Asaas: eventos inscritos").

**O que deve aparecer.** `4`, a linha do endereço e `401`. No Asaas, a fila ativa e o primeiro evento com resposta `200`. Cobrança de outra empresa é registrada como `cobranca_alheia`, sem alerta no Telegram.

**Se não aparecer.** `404`: flag não aplicada. Eventos com `401` no Asaas: token diferente do `app.env`. Fila parada: corrigir a causa e reativá-la na tela do webhook do CITMail.

**Volta atrás.** Nesta ordem: **inativar o webhook do CITMail no Asaas**; depois, `WEBHOOK_ASAAS_HABILITADO=false`, reiniciar e conferir. Revogar a chave só se não houver cobrança aberta do CITMail.

### 2.6. Skymail e add-ons

**O que fazer.** No bloco "go-live" de `api/deploy/producao/app.env.modelo`, preencher `CITMAIL_SERVICO_EMAIL_*`, `CITMAIL_ADMIN_*`, `CITMAIL_PRIVATE_KEY` e `CITMAIL_WEBMAIL_URL`, com `CITMAIL_SERVICO_EMAIL_HABILITADO=true` e `CITMAIL_ADDONS_HABILITADO=true`. Reiniciar e conferir. Depois:

```sh
cd /srv/citmail/current && sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/addons.js sync
```

Na Skymail, anotar quantas licenças livres há de cada cota.

**O que deve aparecer.** Os dois serviços `active` e `pedidos registrados: 0; com falha: 0`.

**Se não aparecer.** O journal cita a variável que falta.

**Volta atrás.** As duas flags em `false`, reiniciar e conferir.

### 2.7. Cópia do banco e ensaio da volta atrás

**O que fazer.**

1. Fazer a "Cópia do banco", abaixo, e conferir que ela restaura.
2. Ensaiar a seção 4 inteira, ainda sem nenhuma compra.
3. Religar, na ordem contrária: túnel, `app.env` guardado, reiniciar e conferir, POST do webhook em `401`, webhook ativo no Asaas, `SITE_PRODUCAO_HABILITADA=true`.

**O que deve aparecer.** A cópia restaurada; cada conferência da seção 4 com o valor escrito; e tudo de volta como antes do ensaio, inclusive o T7 (com o webhook em `401`).

**Se não aparecer.** Não abrir a venda.

**Volta atrás.** A própria seção 4.

### 2.8. Linha de base do Asaas

**O que fazer.** Exportar do Asaas clientes, assinaturas e cobranças, com a data no nome dos arquivos. Guardar em local restrito: há dados de outras empresas. Nunca em PR, Taiga ou chat.

**O que deve aparecer.** Três arquivos, com as contagens iguais às da tela.

**Se não aparecer.** Não abrir a venda: sem a lista, não dá para separar o que é do CITMail no encerramento.

**Volta atrás.** Nada a desfazer: só leitura.

### 2.9. Ligar a venda, por último

Só com as quatro exceções e as regras da seção 3 **aceitas**.

**O que fazer.** Acrescentar no `app.env`, **ainda sem reiniciar**:

```
TERMOS_MINUTA_ACEITA=true
PEDIDOS_HABILITADO=true
```

Provar que a trava da minuta funciona, sem mexer nos serviços:

```sh
sudo systemd-run --quiet --pipe --wait --uid=citmail -p EnvironmentFile=/etc/citmail/app.env -p WorkingDirectory=/srv/citmail/current /usr/bin/env TERMOS_MINUTA_ACEITA=false /usr/bin/node --input-type=module -e "import { carregarConfig } from './src/config.js'; try { carregarConfig(); console.log('SUBIRIA') } catch (e) { console.log(e.message) }"
sudo grep -E '^([A-Z_]+_HABILITAD[AO]|TERMOS_MINUTA_ACEITA|PAINEL_PRODUCAO_LIBERADO|EMAIL_TRANSPORTE)=' /etc/citmail/app.env
```

Reiniciar e conferir. Depois:

```sh
sudo journalctl --namespace=citmail -u citmail-api -n 30 --no-pager | grep -c 'aceite liberado com termos em minuta'
```

**O que deve aparecer.** Na prova, `PEDIDOS_HABILITADO recusada em produção: termos de uso em minuta ...`. No `journalctl`, `1`. Nas flags:

| Ligadas (`true`) | Desligadas (`false` ou ausentes) |
|---|---|
| `DOMINIOS_HABILITADO`, `PAINEL_HABILITADO`, `PAINEL_PRODUCAO_LIBERADO`, `WEBHOOK_ASAAS_HABILITADO`, `CITMAIL_SERVICO_EMAIL_HABILITADO`, `CITMAIL_ADDONS_HABILITADO`, `PEDIDOS_HABILITADO`, `TERMOS_MINUTA_ACEITA`; e `EMAIL_TRANSPORTE=smtp` | `EXPIRACAO_HABILITADA`, `CUPOM_HABILITADO`, `CITMAIL_CAIXA_CRIAR_HABILITADO`, `CITMAIL_CAIXA_EXCLUIR_HABILITADO`, `CITMAIL_INADIMPLENCIA_HABILITADO`, `CITMAIL_AVISO_FATURA_HABILITADO`, `CITMAIL_DNS_HABILITADO`, `CITMAIL_DNS_VERIFICACAO_HABILITADO` |

**Se não aparecer.** `SUBIRIA`: **não reiniciar**; restaurar a cópia e chamar o desenvolvimento. API que não sobe citando `TERMOS_MINUTA_ACEITA` e `CORS_ORIGENS`: o endereço público está em `CORS_ORIGENS`; voltar ao 2.1.

**Volta atrás.** `PEDIDOS_HABILITADO=false`, reiniciar e conferir.

## 3. Em cada compra

**Regras: proposta, a confirmar pelo responsável.**

- Só Pix, para nada renovar sozinho no cartão.
- Menor plano mensal. Domínio novo só na 2ª compra: registro não tem devolução.
- Uma compra por vez. A próxima só depois da cópia do banco.
- Limite de gasto: **a definir**.

**Condições da expiração desligada (exceção 4, PENDENTE):** cupom desligado; nenhum pedido de exclusão de dados aprovado; e cada pedido pago ou encerrado à mão até **3 dias após o vencimento**.

### 3.1. Antes

**O que fazer.**

1. Sair e entrar de novo no Access, para a sessão não vencer no meio.
2. Procurar no Asaas o CPF ou CNPJ que será usado. Escolher um que **não** exista lá: se existir, a assinatura nasceria no cadastro de outra empresa.
3. Usar um e-mail diferente para cada documento. Ao repetir um documento, repetir o mesmo nome e e-mail.

**O que deve aparecer.** Nenhum cliente com o documento, ou só o criado por uma compra anterior deste teste.

**Se não aparecer.** Usar outro documento.

**Volta atrás.** Nada a desfazer.

### 3.2. Comprar

**O que fazer.** Comprar em `https://staging.citmail.com.br/`, anotar o número do pedido e pagar o Pix. Antes de abrir qualquer link de e-mail, entrar no Access: o login pode apagar o código que vem no fim do link de senha.

**O que deve aparecer.** A página do pedido chega a "ativo" em até 5 min depois do pagamento; com domínio novo, só depois da baixa do registro ([operacao.md](operacao.md), "Registrar um domínio novo"). Chegam os e-mails de compra, de senha e de conta ativada, com links em `staging`. Login e painel funcionam.

**Se não aparecer.** **Erro de conexão no checkout: não recarregar a página**, porque isso pode gerar um segundo pedido. Abrir `staging` em outra aba, entrar no Access, voltar e usar "Tentar novamente". Pago e não ativado: [operacao.md](operacao.md), "Paguei e a conta não foi ativada".

**Volta atrás.** Seção 5, para esta compra.

### 3.3. Contar no Asaas, inclusive se a compra falhar

**O que fazer.** Procurar no Asaas pelo documento e pela referência. Na VPS:

```sh
cd / && sudo -u postgres psql -d <banco> -c "SELECT p.id AS pedido, p.estado, a.tipo, a.asaas_assinatura_id, a.estado AS assinatura FROM pedido p LEFT JOIN assinatura a ON a.pedido_id = p.id ORDER BY p.criado_em, a.tipo"
```

**O que deve aparecer.** No Asaas: 1 cliente; 1 assinatura com referência `pedido:<uuid>:contas`; e 1 `pedido:<uuid>:dominios`, só se houver domínio novo. Os mesmos ids na consulta. Conferir também se a cobrança traz a referência, a fila do webhook ativa e os eventos com `200`.

**Se não aparecer.** Assinatura a mais, ou no Asaas sem par na consulta: **fechar a venda** e chamar o desenvolvimento antes da próxima compra.

**Volta atrás.** Nada a desfazer: só leitura.

### 3.4. Copiar o banco

Fazer a "Cópia do banco". Sem ela, não fazer a próxima compra.

## Cópia do banco

Substitui o backup automático, que a produção ainda não tem (exceção 3, **PENDENTE**). O arquivo tem dados pessoais: nunca mandar por chat ou e-mail, nem deixar aberto fora da VPS. Os comandos entram como `postgres`, pela própria máquina: não há senha de banco para digitar nem para vazar.

### 1. Gerar

Na mesma janela para os passos 1 e 2, como `<admin>`:

```sh
cd /
copias=/var/lib/citmail/copias
arq="citmail-<banco>-$(date -u +%Y-%m-%dT%H%M%SZ).dump"
sudo install -d -o postgres -g postgres -m 700 "$copias"
sudo -u postgres sh -c 'umask 077; exec pg_dump -Fc --file="$1" <banco>' sh "$copias/$arq"
sudo stat -c '%a %U %s' "$copias/$arq"
sudo -u postgres pg_restore --list "$copias/$arq" | grep -cE 'TABLE DATA public (pgmigrations|pedido|assinatura) '
```

**O que deve aparecer.** `600 postgres` com tamanho maior que zero, e `3`.

**Se não aparecer.** Erro de versão: `pg_dump --version` precisa ser 17. Contagem menor: banco errado ou cópia incompleta; apagar o arquivo e repetir.

**Volta atrás.** `sudo rm "$copias/$arq"`. A cópia não muda o banco.

### 2. Cifrar

Com uma frase longa, guardada no gerenciador de senhas **antes** de usar. O `gpg` a pede na tela; ela nunca vai na linha de comando.

```sh
export GPG_TTY=$(tty)
sudo cat "$copias/$arq" | gpg --symmetric --cipher-algo AES256 --no-symkey-cache -o "$HOME/$arq.gpg"
sudo sha256sum "$copias/$arq"
gpg --no-symkey-cache --decrypt "$HOME/$arq.gpg" 2>/dev/null | sha256sum
sha256sum "$HOME/$arq.gpg"
```

**O que deve aparecer.** Os dois primeiros códigos **iguais**: a frase abre a cópia. Anotar o terceiro, para o passo 3.

**Se não aparecer.** Códigos diferentes: apagar o `.gpg` e cifrar de novo. Sem a tela da frase: `sudo apt install pinentry-curses`.

**Volta atrás.** `rm "$HOME/$arq.gpg"`.

### 3. Levar para fora do servidor

No **seu computador**:

```sh
scp -P <porta-ssh> '<admin>@<host-da-vps>:citmail-*.dump.gpg' .
sha256sum citmail-*.dump.gpg
```

No PowerShell, o segundo comando é `Get-FileHash citmail-*.dump.gpg`.

**O que deve aparecer.** O mesmo código do terceiro `sha256sum` do passo 2 (maiúsculas não importam).

**Se não aparecer.** Copiar de novo.

**Depois.** Guardar o `.gpg` em armazenamento restrito da empresa e, só então, apagar o da sua pasta na VPS: `rm "$HOME"/citmail-*.dump.gpg`.

### Conferir que o arquivo restaura

Antes da 1ª compra e de novo antes da seção 5. Restaura num banco descartável; o de produção não é tocado.

**Uma vez só**, na pasta `citmail-deploy`, instalar o programa que recusa banco com tabelas e superusuário:

```sh
sudo install -o root -g root -m 755 api/deploy/homologacao/restaurar.sh /usr/local/lib/citmail/restaurar
```

**O que fazer.** Criar o arquivo de senha, pelo editor, com a linha `127.0.0.1:5432:*:<login-migracao>:<senha-migracao>`:

```sh
cd /
copias=/var/lib/citmail/copias
sudo install -o postgres -g postgres -m 600 /dev/null "$copias/pgpass-ensaio"
sudo -e "$copias/pgpass-ensaio"
sudo -u postgres createdb -O <login-migracao> ensaio_restauracao
sudo -u postgres env PGUSER=<login-migracao> PGHOST=127.0.0.1 PGPASSFILE="$copias/pgpass-ensaio" /usr/local/lib/citmail/restaurar "$copias/<arquivo>.dump" ensaio_restauracao
for b in <banco> ensaio_restauracao; do
  sudo -u postgres psql -d "$b" -At -c "SELECT current_database(), (SELECT count(*) FROM pgmigrations), (SELECT count(*) FROM pedido), (SELECT count(*) FROM assinatura), (SELECT count(*) FROM auditoria)"
done
```

Para provar também a cópia de fora, trazer o `.gpg` de volta, abrir com `gpg --decrypt` e comparar o `sha256sum` com o do `.dump`.

**O que deve aparecer.** `restaurado: banco=ensaio_restauracao` e duas linhas com os **mesmos números**. Se algo mudou na produção depois da cópia, só ela pode ter números maiores.

**Se não aparecer.** Senha recusada: conferir a linha do arquivo e a porta (`sudo -u postgres psql -Atc 'SHOW port'`). Código 5: o banco de ensaio já tinha tabelas; apagar e criar de novo. Sem restauração, a cópia **não vale**: não fazer compras.

**Limpeza, sempre.** O banco de ensaio também tem dados pessoais:

```sh
sudo -u postgres dropdb ensaio_restauracao
sudo rm "$copias/pgpass-ensaio"
```

**Se um dia for preciso restaurar de verdade:** parar API e worker, não apagar o banco com defeito e chamar o desenvolvimento. O procedimento de referência é o de [homologacao-api.md](homologacao-api.md), "Backup e restauração".

## 4. Voltar atrás

**Só pausar a venda:** fazer o passo 1 e parar. `citmail.com.br` não é tocado em nenhum passo.

| Passo | O que fazer | O que deve aparecer | Se não aparecer |
|---|---|---|---|
| 1 | `PEDIDOS_HABILITADO=false`; reiniciar e conferir | O POST local de `pedidos` (1.1) em `404` | Parar a API: `sudo systemctl stop citmail-api.service` |
| 2 | Havendo compra, encerrar (seção 5). Manter o webhook ligado enquanto houver cobrança aberta | Nenhuma cobrança aberta do CITMail | Não seguir para o 3 |
| 3 | **Inativar o webhook do CITMail no Asaas** | Webhook inativo; os das outras empresas, intocados | Não seguir: a API passaria a responder 404 e pararia a fila |
| 4 | `WEBHOOK_ASAAS_HABILITADO=false`, `PAINEL_HABILITADO=false`, `CITMAIL_ADDONS_HABILITADO=false` e `CITMAIL_SERVICO_EMAIL_HABILITADO=false`; reiniciar e conferir | As três rotas do 1.1 em `404` | Ver o journal |
| 5 | `SITE_PRODUCAO_HABILITADA=false` no GitHub | Variable em `false` | — |
| 6 | `sudo systemctl disable --now cloudflared` | `staging` com erro da Cloudflare depois do login | Apagar o Public Hostname |

Guardar antes uma cópia do `app.env`, como na seção 2. **Para religar:** o item 3 do 2.7; a venda, só pelo 2.9.

Para voltar de **versão**, e não só desligar: volta atrás do 2.2.

## 5. Encerrar as compras sem tocar em nada alheio

**Antes.** Fechar a venda (seção 4, passo 1), fazer uma cópia do banco e avisar o financeiro do grupo: o estorno sai do saldo comum da conta.

### 5.1. Separar o que é do CITMail

**O que fazer.** Rodar a consulta do 3.3. Só é candidato o que cumpre as **três** condições:

1. não está na linha de base (2.8);
2. tem referência `pedido:<uuid>:contas` ou `pedido:<uuid>:dominios`;
3. tem esse `<uuid>` **e** o id da assinatura na consulta.

**O que deve aparecer.** Uma lista com pedido, assinatura e cobranças, igual no Asaas e no banco.

**Se não aparecer.** Referência do CITMail sem par no banco: **parar e investigar**. Sem referência do CITMail: **não tocar**.

**Volta atrás.** Nada a desfazer: só leitura.

### 5.2. Encerrar cada candidato

**O que fazer.** No Asaas, um pedido por vez:

1. remover as cobranças em aberto;
2. remover a assinatura;
3. estornar as cobranças pagas, com autorização de quem responde por estorno.

**Nunca remover o cliente** do Asaas: ele pode ser de outra empresa do grupo.

**O que deve aparecer.** Nenhuma cobrança aberta, nenhuma assinatura ativa e as pagas como estornadas. No Telegram, o alerta de estorno.

**Se não aparecer.** Estorno recusado por saldo: falar com o financeiro e anotar como pendente.

**Volta atrás.** **Não há.** Remoção e estorno são definitivos: conferir o id antes de cada um.

### 5.3. Skymail e domínio

**O que fazer.** No painel da Skymail, remover as contas de teste e comparar as licenças livres com o número do 2.6. Registro de domínio não tem devolução: decidir se fica para a empresa.

**O que deve aparecer.** As licenças de antes do teste.

**Se não aparecer.** Conferir caixas que sobraram; persistindo, falar com a Skymail.

**Volta atrás.** Não há: a caixa removida perde as mensagens.

### 5.4. Manter o banco e registrar o destino

**O que fazer.** **Não apagar o banco nem os pedidos.** Anotar, sem dado pessoal, o número e o destino de cada pedido, antes de religar qualquer varredura:

| Situação | O que acontece depois |
|---|---|
| Não pago e removido à mão | Ao ligar a expiração, 1 alerta `assinatura_removida_fora`. É esperado; não limpar o código |
| Pago e estornado, sem conta ativa | Fica retido (CIT-481). **Não liberar** |
| Pago e estornado, com conta ativa | Só há o alerta; a conta é removida à mão (5.3) |
| Inadimplência e aviso de fatura | Ligar um por vez, ainda em `staging`, e conferir o 1º ciclo contra esta lista |

**O que deve aparecer.** Todos os pedidos da consulta do 3.3 com destino anotado.

**Se não aparecer.** Não ligar varredura nenhuma.

**Volta atrás.** Nada a desfazer.

### 5.5. Reconferir

**O que fazer.** No dia seguinte e no próximo vencimento, procurar no Asaas por referência `pedido:`.

**O que deve aparecer.** Zero cobrança nova do CITMail.

**Se não aparecer.** Alguma assinatura ficou ativa: voltar ao 5.1.

**Volta atrás.** Nada a desfazer: só leitura.

Com tudo concluído, seguir para [go-live.md](go-live.md), "Ordem para abrir a venda".
