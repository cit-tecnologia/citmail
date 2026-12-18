# Painel em produção: roteiro de liberação

História CIT-405. Roteiro `[roteiro]`, executado pelo responsável, sozinho na VPS; o agente não acessa a VPS. Cada passo traz o comando, o resultado esperado e a volta atrás. Placeholders (`<...>`) no lugar de host, IP, porta SSH, usuário e segredos; nunca copiar senha, URL de conexão nem log com dados da VPS para PR ou Taiga. Convenções de [`homologacao-api.md`](homologacao-api.md) (homologação: unidades `citmail-homolog-*`, pasta `/srv/citmail-homolog/current`, `/etc/citmail-homolog/app.env`, namespace `citmail-homolog`) e do roteiro da produção da #93 (`docs/producao-api.md`: unidades `citmail-api` e `citmail-worker`, `/srv/citmail/current`, `/etc/citmail/app.env`, namespace `citmail`).

## Regra no código

Com `NODE_ENV=production` e `PAINEL_HABILITADO=true`, a API e o worker só sobem com:

| Exigência | Onde |
|---|---|
| `REDIS_URL` | API e worker |
| `EMAIL_TRANSPORTE=smtp` (worker: com `SMTP_HOST`, `SMTP_USUARIO` e `SMTP_SENHA`, host fora do loopback) | API (só o valor) e worker |
| `PAINEL_PRODUCAO_LIBERADO=true` | API e worker |
| `PAINEL_ORIGENS` com ao menos uma origem, todas `https://` e contidas em `CORS_ORIGENS`; `PAINEL_LIMITE_SEGREDO` | API |
| `PAINEL_URL_BASE` https | worker |

Faltando algo, a mensagem é `PAINEL_HABILITADO recusada em produção: falta REDIS_URL, EMAIL_TRANSPORTE=smtp, PAINEL_PRODUCAO_LIBERADO=true` (só os itens que faltam, nessa ordem, sem valores). **A homologação também roda com `NODE_ENV=production`: a regra vale lá.** `PAINEL_PRODUCAO_LIBERADO` é o portão humano: só se liga depois do ensaio (a), da conferência do papel (b) e do SMTP (c), em cada ambiente.

## (a) Ensaio na homologação, só por `curl` na API

Não depende do site `homolog.citmail.com.br`: ele está atrás do Cloudflare Access, a tela de login lá está em modo local (sem formulário) e o mapeamento `homolog` → `api-homolog` é feito **depois** deste ensaio (ele o pressupõe, não o contrário). O ensaio chama `https://api-homolog.citmail.com.br` com o cabeçalho `Origin: https://homolog.citmail.com.br`, que precisa constar em `PAINEL_ORIGENS` e em `CORS_ORIGENS`.

**1. Variáveis.** Em `/etc/citmail-homolog/app.env` (`sudo -e`, sem aspas nem comentário na mesma linha). Guardar antes uma cópia: `sudo cp -p /etc/citmail-homolog/app.env /etc/citmail-homolog/app.env.antes-405` (apagar no fim do ensaio):

```
PAINEL_HABILITADO=true
PAINEL_PRODUCAO_LIBERADO=true
PAINEL_URL_BASE=https://homolog.citmail.com.br/
CORS_ORIGENS=<as atuais>,https://homolog.citmail.com.br
PAINEL_ORIGENS=https://homolog.citmail.com.br,https://novo.citmail.com.br
PAINEL_LIMITE_SEGREDO=<saída de: openssl rand -base64 32 | tr '+/' '-_' | tr -d '='>
REDIS_URL=redis://:<senha-redis-homolog>@127.0.0.1:<porta>
EMAIL_TRANSPORTE=smtp
SMTP_HOST=<smtp-host>
SMTP_PORTA=587
SMTP_USUARIO=<smtp-usuario>
SMTP_SENHA=<smtp-senha>
```

Redis próprio da homologação, no loopback e com senha (item 7 de `homologacao-api.md`); senha com caracteres especiais vai codificada em URL. A senha do SMTP é digitada no editor do `sudo -e`, nunca na linha de comando.

**2. SMTP.** Antes de reiniciar, fazer o item (c) abaixo na homologação (ele não liga o painel).

**3. Ordem de ativação e conferência** (worker primeiro, depois a API):

```sh
sudo systemctl restart citmail-homolog-worker.service
systemctl is-active citmail-homolog-worker.service            # esperado: active
journalctl --namespace=citmail-homolog -u citmail-homolog-worker -n 30 --no-pager | grep 'painel liberado'   # esperado: 1 linha
sudo systemctl restart citmail-homolog-api.service
systemctl is-active citmail-homolog-api.service               # esperado: active
journalctl --namespace=citmail-homolog -u citmail-homolog-api -n 30 --no-pager | grep 'painel liberado'      # esperado: 1 linha
```

Se uma unidade não ficar `active`, `journalctl --namespace=citmail-homolog -u <unidade> -n 20 --no-pager` mostra a mensagem `PAINEL_HABILITADO recusada em produção: falta ...` ou `PAINEL_ORIGENS inválida ...`; corrigir o `app.env` e reiniciar.

**4. Conta de teste.** A conta nasce da compra: fazer uma compra de teste na homologação, com o sandbox do Asaas e o pedido criado direto na API (`POST /api/pedidos`), porque o checkout de `homolog` ainda está em modo local; usar o e-mail de uma caixa que a equipe controla (`<email-teste>`). A conta fica `sem_senha`; o "esqueci a senha" abaixo manda o link de primeiro acesso. Sem pedido pago não há conta (a API não tem rota nem CLI para criá-la).

**5. Chamadas.** A senha e o token entram sem aparecer na linha de comando, no histórico nem no log:

```sh
api=https://api-homolog.citmail.com.br; origem=https://homolog.citmail.com.br
chamar() { curl -s -o /dev/null -w '%{http_code}\n' -H "Origin: $origem" -H 'Content-Type: application/json' "$@"; }
read -r -p 'e-mail de teste: ' email
read -r -s -p 'senha nova (12 a 128 caracteres): ' senha; echo

# a. painel ligado, sem sessão
chamar "$api/api/painel/sessao"                                                            # esperado: 401
# b. Origin de fora
curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://outro.exemplo.test' -H 'Content-Type: application/json' \
  --data '{"email":"a@b.test","senha":"x"}' "$api/api/painel/login"                       # esperado: 403
# c. "esqueci a senha" (sempre 202; o e-mail com o link chega na caixa de teste, em minutos)
printf '{"email":"%s"}' "$email" | chamar --data @- "$api/api/painel/senha/esqueci"        # esperado: 202
# d. definir a senha com o token do link (…definir-senha.html#t=<token>)
read -r -s -p 'token do link: ' token; echo
printf '{"token":"%s","senha":"%s"}' "$token" "$senha" | chamar --data @- "$api/api/painel/senha/definir"   # esperado: 204
# e. login e sessão, com cookie em arquivo temporário
jar=$(mktemp)
printf '{"email":"%s","senha":"%s"}' "$email" "$senha" | curl -s -o /dev/null -w '%{http_code}\n' -c "$jar" \
  -H "Origin: $origem" -H 'Content-Type: application/json' --data @- "$api/api/painel/login"   # esperado: 204
curl -s -o /dev/null -w '%{http_code}\n' -b "$jar" -H "Origin: $origem" "$api/api/painel/sessao"   # esperado: 200
# f. senha errada
printf '{"email":"%s","senha":"errada-errada-errada"}' "$email" | chamar --data @- "$api/api/painel/login"  # esperado: 401
# g. logout e limpeza
curl -s -o /dev/null -w '%{http_code}\n' -b "$jar" -c "$jar" -X POST -H "Origin: $origem" -H 'Content-Type: application/json' --data '{}' "$api/api/painel/logout"   # esperado: 204
rm -f "$jar"; unset senha token email
```

Respostas fora do esperado: `404` em (a) = painel desligado (flag não aplicada ou API não reiniciada); `503` = Redis fora; `403` nos passos com `POST` de (c) em diante = `PAINEL_ORIGENS` sem a origem. O "esqueci" também passa pelo SMTP: sem e-mail na caixa, `journalctl --namespace=citmail-homolog -u citmail-homolog-worker -n 50 --no-pager`.

**6. Volta atrás.** `sudo cp -p /etc/citmail-homolog/app.env.antes-405 /etc/citmail-homolog/app.env`, reiniciar worker e API (nessa ordem) e conferir `is-active`. Apagar a cópia quando o ensaio fechar. Com o ensaio aprovado, o mapeamento `homolog` → `api-homolog` pode seguir.

## (b) Conferência do papel de banco (em cada ambiente)

O `app.env` da produção é `600 root`: quem o lê é o systemd, e por isso o comando roda por `systemd-run`, como `citmail`, e não por `sudo -u citmail`.

Executar **com a conexão da própria aplicação** (`DATABASE_URL` do `app.env`), não como `postgres`: a consulta usa `current_user`, então confere exatamente o login que a API e o worker usam. O papel `<banco>_aplicacao` é `current_database() || '_aplicacao'` (ADR 0013, item 7). A consulta confere, nesta ordem: o papel existe (antes de `pg_has_role`, que dá erro 42704 com papel inexistente); o login não é superusuário; o login é membro do papel; o login não é dono de tabela do schema `public`, nem direta nem por papel (`pg_has_role(current_user, tableowner, 'MEMBER')`).

```sh
# homologação: trocar citmail por citmail-homolog no usuário e nos dois caminhos
sudo systemd-run --quiet --pipe --wait --uid=citmail -p EnvironmentFile=/etc/citmail/app.env -p WorkingDirectory=/srv/citmail/current /usr/bin/node --input-type=module - <<'EOF'
import pg from 'pg'
const SQL = `
SELECT CASE
  WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_database() || '_aplicacao')
    THEN 'FALHA: papel inexistente'
  WHEN (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
    THEN 'FALHA: login e superusuario'
  WHEN NOT pg_has_role(current_user, current_database() || '_aplicacao', 'MEMBER')
    THEN 'FALHA: login nao e membro do papel'
  WHEN EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND pg_has_role(current_user, tableowner, 'MEMBER'))
    THEN 'FALHA: login e dono de tabela (direto ou por papel)'
  ELSE 'OK'
END AS resultado`
const cliente = new pg.Client({ connectionString: process.env.DATABASE_URL })
await cliente.connect()
console.log((await cliente.query(SQL)).rows[0].resultado)
await cliente.end()
EOF
```

Esperado: `OK`. Qualquer `FALHA:` bloqueia a liberação naquele ambiente. Na homologação, trocar `citmail` por `citmail-homolog` (usuário, `app.env` e pasta). Correção: o login da app deve receber `GRANT <banco>_aplicacao TO <login-app>`, sem `SUPERUSER` e sem ser dono de tabela (o dono é `<login-migracao>`; o item 6 de `homologacao-api.md` traz o SQL). A tabela de segredos de `docs/producao-api.md` também proíbe o login dono do schema no `DATABASE_URL` da app. Volta atrás: nada a desfazer (só leitura).

## (c) SMTP de produção, sem ligar o painel

O comando `npm run email-teste -- <destinatário>` (CIT-405) envia uma mensagem fixa pelo mesmo transporte do worker, lendo `SMTP_*` e `EMAIL_*` do `app.env`. A senha não aparece na linha de comando (o systemd lê o `app.env`), no histórico nem no log; a saída traz só a contagem de aceitos ou o `code` do erro.

```sh
# homologação: trocar citmail por citmail-homolog no usuário e nos dois caminhos
sudo systemd-run --quiet --pipe --wait --uid=citmail -p EnvironmentFile=/etc/citmail/app.env -p WorkingDirectory=/srv/citmail/current /usr/bin/node src/cli/email-teste.js <caixa-de-teste>
echo $?
```

Esperado: `enviado: aceito por 1 destinatário(s)`, código `0`, e a mensagem "CITMail: teste de envio SMTP" na caixa em minutos (conferir também o spam e o remetente). Falhas: `falha no envio: EAUTH (SMTP 535)` = usuário ou senha; `EDNS` = host que não resolve; `ECONNECTION` ou `ETIMEDOUT` = host, porta ou firewall; `Configuração inválida: ...` = variável faltando ou host de loopback; `transporte desligado` = `EMAIL_TRANSPORTE` diferente de `smtp`. Na produção, o `app.env` precisa antes ter `EMAIL_TRANSPORTE=smtp` e as `SMTP_*`; o worker em execução não precisa reiniciar para este teste. Volta atrás: nada (só envia um e-mail).

## (d) Liberação na produção

Só por decisão do responsável, depois de (a), (b) e (c) concluídos.

**Teste fechado em `staging` (CIT-488).** A ordem e os valores são os de [producao-teste-fechado.md](producao-teste-fechado.md), 2.1 e 2.3: `staging` no lugar de `citmail.com.br`, com site e API na mesma origem. Lá, as conferências públicas em `api.citmail.com.br` abaixo não servem: o Caddy responde 404 em toda rota do painel. Dispensar o ensaio (a), o pré-requisito 1 e o 7 só no teste é uma exceção **PENDENTE de aceite do responsável**; sem o aceite, o painel não é ligado.

**Pré-requisitos (marcar cada um):**

1. **Asaas:** premissas S1 a S7 conferidas no sandbox (P16, ADR 0014; wiki `pendencias-validacao`; `api/README.md`, "Antes de ligar `PAINEL_HABILITADO` em produção", na efetivação do cancelamento).
2. **#94 (CSP e cabeçalhos) aplicada** à API e às páginas, conferida:
   ```sh
   curl -sI https://citmail.com.br/login.html | grep -i '^content-security-policy'            # esperado: 1 linha, connect-src com https://api.citmail.com.br
   curl -sI https://api.citmail.com.br/api/painel/sessao | grep -i '^content-security-policy'   # esperado: 1 linha
   ```
3. **Proxy e IP real (roteiro da #93):** `curl -s -o /dev/null -w '%{http_code}' -H 'X-Forwarded-For: 203.0.113.9' https://api.citmail.com.br/api/x-forwarded-for-teste` = `404`, e a linha `request completed` dessa chamada em `journalctl --namespace=citmail -u citmail-api -n 20 --no-pager` mostra o IP real de quem chamou, não `203.0.113.9`. O limitador por IP depende disso (ADR 0013).
4. **Front de produção aponta para a API:** o site publicado em `https://citmail.com.br` mapeia a própria origem para `https://api.citmail.com.br` no `ORIGENS_API` dos scripts (`grep -n "ORIGENS_API" assets/*.js` no commit implantado: cada arquivo lista `https://citmail.com.br`). Hoje só `http://localhost:4200` e `https://staging.citmail.com.br` estão mapeados; sem o mapeamento o painel segue em modo local mesmo com a API liberada.
5. **(b) `OK` e (c) enviado, na produção.**
6. **Redis próprio da produção** (item 7 de `producao-api.md`): loopback, com senha, `appendonly yes`.
7. **Backup do banco de produção** ativo (`citmail-backup.timer` a cada 6 h, dumps `640` do grupo `citmail-backup`), com restauração ensaiada e a rotina de cópia externa do administrador do servidor em dia; sem cifra, por decisão do responsável ([producao-api.md](producao-api.md), "Backup do banco"; CIT-411).

**Variáveis**, em `/etc/citmail/app.env` (`sudo -e`; cópia antes: `sudo cp -p /etc/citmail/app.env /etc/citmail/app.env.antes-405`). Conferir todas, valores incluídos, **antes** de reiniciar:

```
NODE_ENV=production
PAINEL_HABILITADO=true
PAINEL_PRODUCAO_LIBERADO=true
PAINEL_URL_BASE=https://citmail.com.br/
CORS_ORIGENS=https://citmail.com.br
PAINEL_ORIGENS=https://citmail.com.br
PAINEL_LIMITE_SEGREDO=<saída de: openssl rand -base64 32 | tr '+/' '-_' | tr -d '='>
REDIS_URL=redis://:<senha-redis-producao>@127.0.0.1:<porta>
FILA_PREFIXO=citmail
EMAIL_TRANSPORTE=smtp
SMTP_HOST=<smtp-host-producao>
SMTP_PORTA=587
SMTP_USUARIO=<smtp-usuario-producao>
SMTP_SENHA=<smtp-senha-producao>
```

Já exigidos e que precisam estar no arquivo: `DATABASE_URL` (o login do item b), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`. O `PAINEL_LIMITE_SEGREDO` é gerado uma vez, na VPS, e colado no editor; trocá-lo depois zera os contadores do limitador.

**Ativação, nesta ordem (worker primeiro):**

```sh
sudo systemctl restart citmail-worker.service
systemctl is-active citmail-worker.service                   # esperado: active
journalctl --namespace=citmail -u citmail-worker -n 30 --no-pager | grep 'painel liberado'   # esperado: 1 linha
sudo systemctl restart citmail-api.service
systemctl is-active citmail-api.service                      # esperado: active
journalctl --namespace=citmail -u citmail-api -n 30 --no-pager | grep 'painel liberado'      # esperado: 1 linha
curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://citmail.com.br' https://api.citmail.com.br/api/painel/sessao   # esperado: 401
```

Falha de partida: `journalctl --namespace=citmail -u <unidade> -n 20 --no-pager` traz a mensagem de recusa (só nomes de variáveis); corrigir e reiniciar. Depois, repetir as chamadas do item (a) 5 com `api=https://api.citmail.com.br` e `origem=https://citmail.com.br`, com uma conta real de teste da equipe.

**Registro:** comentário na história com a data, quem liberou e o commit implantado (`readlink /srv/citmail/current`).

**Volta atrás**, nesta ordem:

1. Desligar o painel, e não só a liberação (sem `PAINEL_PRODUCAO_LIBERADO` com o painel ligado, API e worker deixam de subir): `sudo -e /etc/citmail/app.env` com `PAINEL_HABILITADO=false`, ou `sudo cp -p /etc/citmail/app.env.antes-405 /etc/citmail/app.env`. Reiniciar worker e API e conferir `is-active` nos dois.
2. Apagar as sessões no Redis (chaves `<FILA_PREFIXO>:sessao:<id>` e conjuntos `<FILA_PREFIXO>:sessoes:conta:<id>`, de `api/src/painel/sessoes.js`). A senha vai pela variável, não pelo argumento:
   ```sh
   read -r -s -p 'senha do Redis: ' REDISCLI_AUTH; export REDISCLI_AUTH; echo
   for padrao in 'citmail:sessao:*' 'citmail:sessoes:conta:*'; do
     redis-cli -p <porta> --scan --pattern "$padrao" | xargs -r -n 100 redis-cli -p <porta> unlink
   done
   redis-cli -p <porta> --scan --pattern 'citmail:sess*' | wc -l          # esperado: 0
   unset REDISCLI_AUTH
   ```
   Com outro `FILA_PREFIXO`, trocar `citmail`. Os cookies que ficarem no navegador deixam de valer.
3. Cancelamentos abertos: a efetivação só roda com o painel ligado. Listar com a conexão da app, no mesmo modelo do item (b), trocando a consulta por `SELECT protocolo, solicitado_em, encerra_em FROM solicitacao_cancelamento WHERE estado = 'aberta' ORDER BY encerra_em`, e anotar. Se alguma `encerra_em` chegar antes de religar o painel, aplicar o `endDate` no Asaas à mão (ADR 0014) ou religar. Os pedidos de exclusão de dados (CIT-101) abertos seguem pela CLI `npm run exclusao -- listar`, que não depende do painel; os já aprovados, porém, só são executados com o painel ligado.
