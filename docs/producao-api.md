# API em produção: release, roteiro da VPS e runbook

História CIT-93 (épico #40). A API de produção roda numa VPS da CIT só dela, separada da homologação (CIT-488), atrás do Caddy, em `https://api.citmail.com.br` ([ADR 0006](adr/0006-execucao-na-vps-proxy-e-backup.md), [ADR 0007](adr/0007-dominios-cors-e-cookies-por-ambiente.md)). Uma tag `vX.Y.Z` da `main` (a partir de `v1.1.0`) dispara `.github/workflows/publicar-producao.yml`, que, com os testes verdes, a aprovação do environment `producao` e a variable `API_PRODUCAO_HABILITADA=true`, chama por ssh o instalador `/usr/local/lib/citmail/implantar` na VPS.

Este documento tem quatro partes: a **release para a `main`**, que vem antes de tudo; o **roteiro** de preparação da VPS, executado uma vez pelo responsável (início previsto: 2026-12-18); os **checklists**; e o **runbook**, para quando uma implantação falha. O site em `https://citmail.com.br` tem roteiro próprio em [producao-site.md](producao-site.md) (CIT-404), e o teste fechado em `staging.citmail.com.br`, em [producao-teste-fechado.md](producao-teste-fechado.md) (CIT-488). O agente não executa nada na VPS nem no environment `producao`: todo item aqui é manual.

**Placeholders obrigatórios:** este documento nunca cita host, IP, porta SSH ou usuário de deploy reais. Usar `<host-da-vps>`, `<porta-ssh>`, `<usuario-de-deploy-producao>`, `<banco>`, `<login-app>`, `<login-migracao>` e `<usuario-do-administrador>` (o usuário do administrador do servidor, que leva a cópia do backup para fora). São fixos e não secretos: os usuários `citmail` e `citmail-build`, o grupo `citmail-backup`, a porta local `3200`, a raiz `/srv/citmail`, o repositório `/var/lib/citmail/git`, a pasta de backup `/var/backups/citmail` e as unidades `citmail-api.service`, `citmail-worker.service`, `citmail-backup.service`, `citmail-backup.timer` e `citmail-backup-alerta.service`.

## Desenho

| Item | Valor |
|---|---|
| Usuário de serviço | `citmail` (sistema, sem login): roda a API, o worker e a migração |
| Usuário de build | `citmail-build` (sistema, sem login, sem acesso a `/etc/citmail`): roda só o `npm ci` |
| Repositório do instalador | `/var/lib/citmail/git` (repositório nu, dono root), buscado de `https://github.com/cit-tecnologia/citmail.git` |
| Código | `/srv/citmail/releases/<sha>/` (dono root, sem escrita para grupo e outros) |
| Release em uso | `/srv/citmail/current` (symlink relativo para `releases/<sha>`) |
| Marcador da poda | `releases/<sha>/.implantado-em` (data da implantação, em segundos) |
| Logs das implantações | `/srv/citmail/implantacoes/<sha>-<data>.log` (pasta `700`, arquivos `600`, dono root) |
| Ambiente da API e do worker | `/etc/citmail/app.env` (`600`, dono root: o systemd o lê como root e passa as variáveis ao processo); modelo em `api/deploy/producao/app.env.modelo` |
| Login de migração | `/etc/citmail/migracao.env` (`600`, dono `citmail`); modelo em `api/deploy/producao/migracao.env.modelo` |
| Instalador | `/usr/local/lib/citmail/implantar` (dono root, `755`), cópia de `api/deploy/producao/implantar.sh` da tag |
| Unidades | `api/deploy/producao/citmail-api.service` e `citmail-worker.service` |
| Proxy | `api/deploy/producao/Caddyfile` (`api.citmail.com.br` → `127.0.0.1:3200`, com `import csp_api` da #94). Desde a `v1.2.0`, o bloco atende só `/api/health` e `/api/asaas/webhook`, durante o teste fechado |
| sudoers | `api/deploy/producao/sudoers.modelo` (1 linha: o instalador como root) |
| Logs da API | journald, namespace `citmail` (retenção de até 30 dias, CIT-55) |
| Backup do banco | `/var/backups/citmail` (`2750 postgres:citmail-backup`), a cada 6 h, dumps `640` legíveis pelo grupo `citmail-backup`; script `api/deploy/comum/backup.sh`, unidades `api/deploy/producao/citmail-backup.*` (CIT-411; seção [Backup do banco](#backup-do-banco-cit-411-roteiro)) |

**Fronteira de privilégio (desenho A).** Na homologação, quem tem o secret SSH grava o código que roda com os segredos (ADR 0006, revisão de 2026-12-11). Na produção, o código não sai do runner:

1. o workflow valida a tag (`vX.Y.Z`, piso `v1.1.0`), resolve o sha e confere que o commit é ancestral de `origin/main`;
2. por ssh, o usuário de deploy só roda `sudo -n /usr/local/lib/citmail/implantar <tag> <sha>` (a única linha do sudoers);
3. o instalador, do dono root, valida os argumentos de novo, busca a `main` e a tag no repositório público, confere que a tag resolve para o sha e que o commit pertence à `main`, e monta o release por `git archive` do commit;
4. antes de qualquer `npm ci`, migração ou restart, o instalador compara o próprio sha256 com o `deploy/producao/implantar.sh` da tag; se diferirem, sai com o código 9 (deriva);
5. o `npm ci --omit=dev --ignore-scripts` roda como `citmail-build`, com `HOME` e cache numa pasta temporária; depois o release volta a ser do root, sem escrita para grupo e outros, e só então a migração roda como `citmail`.

O que sobra para quem tem o secret SSH: um shell sem privilégio, a reimplantação de uma tag que já está na `main` e, pelo mesmo usuário de deploy, a escrita no site em `/var/www/citmail.com.br` (CIT-404). Chave dedicada com `command=` forçado fica como follow-up.

**Ponto de decisão (desenho B).** Se os testes do instalador (CA2) não estiverem verdes até o fim de 2026-12-16, vale o desenho B: o molde da homologação (rsync mais `implantar.sh` do usuário de deploy dedicado), com o Asaas e a Skymail de produção desligados e sem nenhum segredo de pagamento ou de provisionamento na VPS antes de o A entrar. O dia 18 não muda: o modelo de ambiente já sobe sem esses segredos. A decisão vai para o comentário da história e para o ADR 0006.

**Valores do dia 18.** `PEDIDOS_HABILITADO`, `WEBHOOK_ASAAS_HABILITADO`, `PAINEL_HABILITADO` e `CITMAIL_SERVICO_EMAIL_HABILITADO` em `false`; CORS só para `https://citmail.com.br`; consulta de domínio ligada (`DOMINIOS_HABILITADO=true`). Ligar o resto é da #99 (go-live). O backup do banco de produção (CIT-411) bloqueia a venda e o painel, não o dia 18: instalado e com a restauração ensaiada pela seção [Backup do banco](#backup-do-banco-cit-411-roteiro) antes da 1ª compra.

## Release para a main

A `main` só tem a `v1.0.0`, sem o workflow nem o instalador. A tag que dispara o workflow precisa estar na `main` e conter os dois; por isso o workflow e o instalador recusam tags abaixo de `v1.1.0`, e a release vem antes de tudo. Começar na manhã de 2026-12-17: o PR para a `main` roda os três jobs exigidos e pode revelar falha que hoje não aparece.

1. `git checkout develop; git pull` e `git checkout -b release/1.1.0 develop` (o git-flow não está instalado no Linux).
2. `CHANGELOG.md`: a seção `[Não lançado]` vira `[1.1.0] - <data>`.
3. `npm test` verde (e o job `api` local, se possível).
4. PR `release/1.1.0` → `main` e PR de volta `release/1.1.0` → `develop`.
5. Merge dos dois pelo responsável.
6. Tag `v1.1.0` na `main`, criada **no item 18** do roteiro, depois de ligar a variable (antes disso, o push da tag dispara o workflow com a publicação desligada: ele termina verde sem implantar; depois de ligar a variable, "Run workflow" com a tag reimplanta, então a tag não se perde). A tag precisa cair no mesmo commit da `main` usado nos itens 8 a 15 do roteiro: conferir com `git rev-parse origin/main` antes de criá-la, e o **ruleset de tag `v*` (item 17 do roteiro) precisa estar ativo antes da primeira publicação**.

## Roteiro da VPS

A VPS real pode divergir deste roteiro (servidor web, caminho do `node`, nome da unidade do Redis, versões). **Toda divergência é registrada antes de prosseguir**, e o ajuste volta ao repositório num PR.

**Pré-mortem, conferido antes de prosseguir (itens 1 a 4):**

1. **Versões e saída para o GitHub.** Base: Ubuntu 24.04, com os repositórios oficiais do Caddy, do Node.js 22 e do PostgreSQL 17, porque as versões do Ubuntu são antigas. `caddy version` ≥ 2.7 (exigido pelo `{args[0]}` da #94); Node.js ≥ 20.19 em `/usr/bin/node`; PostgreSQL 17; Redis ≥ 6.2; systemd ≥ 245 (`LogNamespace`); `npm --version` ≥ 7 no PATH do root (`sudo npm --version`); **`git` instalado e saída da VPS para `github.com:443` liberada**: `git ls-remote https://github.com/cit-tecnologia/citmail.git` responde. Conferir também `sysctl fs.protected_hardlinks` = 1 (o instalador faz `chown -R` e `chmod -R` na pasta que o usuário de build preencheu). Registrar as versões no comentário da história.
2. **Porta 3200 livre.** `ss -ltnp 'sport = :3200'` sem saída.
3. **Usuários.** `citmail` e `citmail-build` de sistema, sem login, e o usuário de deploy da produção, dedicado, **diferente do da homologação** e fora de `sudo`, `adm` e `wheel`:
   ```sh
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin citmail
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin citmail-build
   sudo useradd --create-home --shell /bin/bash <usuario-de-deploy-producao>
   sudo passwd <usuario-de-deploy-producao>   # o workflow entra por senha (secret USER_PASSWORD); testar o SSH antes de criar a tag
   id <usuario-de-deploy-producao>    # sem sudo, adm e wheel
   ```
4. **DNS propagado.** Registro de `api.citmail.com.br` apontando para `<host-da-vps>`; `dig +short api.citmail.com.br` = endereço da VPS **antes** do item 15, senão o Caddy não emite o certificado.

**Itens seguintes:**

5. **Pastas.**
   ```sh
   sudo install -d -o root -g root -m 755 /srv/citmail /srv/citmail/releases /etc/citmail /usr/local/lib/citmail /var/lib/citmail
   sudo install -d -o root -g root -m 700 /srv/citmail/implantacoes
   ```
   O repositório `/var/lib/citmail/git` é criado pelo instalador na 1ª execução.
6. **Banco.** Banco próprio da produção, com o SQL de [`homologacao-api.md`](homologacao-api.md) (item 6) e os nomes de produção (`<banco>` com no máximo 53 bytes, `<login-migracao>`, `<login-app>`, `<banco>_aplicacao`). PostgreSQL só no loopback. Conferir, depois da 1ª implantação, que o login da app não é dono de nenhuma tabela.
7. **Redis próprio.** Instância só da produção, no loopback e com senha: `bind 127.0.0.1 -::1`, `protected-mode yes`, `requirepass <senha-redis-producao>`, `appendonly yes` e `maxmemory-policy noeviction`. Se a unidade não se chamar `redis-server.service`, ajustar `After=` e `Wants=` das duas unidades e devolver o ajuste ao repositório.
8. **Arquivos de implantação, do commit que receberá a tag.** A tag `v1.1.0` só nasce no item 18, então os itens 9 a 15 usam o commit da `main` que vai recebê-la (a `main` já com a release mergeada), nunca outra branch:
   ```sh
   git clone --no-checkout https://github.com/cit-tecnologia/citmail.git citmail-deploy
   cd citmail-deploy
   git fetch origin main
   SHA_TAG=$(git rev-parse origin/main)
   git checkout "$SHA_TAG"
   git rev-parse HEAD    # = SHA_TAG: o commit da tag do item 18
   ```
   Se a `main` avançar antes do item 18, repetir os itens 8 a 15 com o novo commit.
9. **Namespace do journald.** `sudo install -m 644 api/deploy/journald-namespace.conf /etc/systemd/journald@citmail.conf`.
10. **Telegram.** Bot e chat **próprios da produção**, nunca os da equipe nem os da homologação (o worker em produção não sobe sem eles). Anotar o token e o id do chat: vão para o `app.env` no item 11.
11. **Arquivos de ambiente, só com os valores do dia 18.** Sem chave do Asaas nem da Skymail (o bloco "go-live (#99)" do modelo fica fora):
    ```sh
    sudo install -o root -g root -m 600 /dev/null /etc/citmail/app.env
    sudo install -o citmail -g citmail -m 600 /dev/null /etc/citmail/migracao.env
    sudo -e /etc/citmail/app.env        # conteúdo ativo de app.env.modelo, com os <...> trocados
    sudo -e /etc/citmail/migracao.env   # conteúdo de migracao.env.modelo
    stat -c '%a %U' /etc/citmail/app.env /etc/citmail/migracao.env  # 600 root; 600 citmail
    ```
    `DATABASE_URL` do `app.env` usa `<login-app>`; a do `migracao.env`, `<login-migracao>`. `PAINEL_LIMITE_SEGREDO`: `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`, gerado na VPS. Sem aspas nem comentário na mesma linha.
12. **Instalador.** `sudo install -o root -g root -m 755 api/deploy/producao/implantar.sh /usr/local/lib/citmail/implantar`, sempre do commit da tag (o do item 8). Com o código 9 (deriva), reinstalar a partir da nova tag e rodar de novo.
13. **sudoers.**
    ```sh
    USUARIO_DEPLOY=<usuario-de-deploy-producao>
    sed "s/<usuario-de-deploy-producao>/$USUARIO_DEPLOY/" api/deploy/producao/sudoers.modelo > ./citmail.sudoers
    sudo visudo -cf ./citmail.sudoers
    sudo install -o root -g root -m 440 ./citmail.sudoers /etc/sudoers.d/citmail
    sudo visudo -c
    sudo -l -U "$USUARIO_DEPLOY"    # só a linha do instalador
    ```
    O arquivo preenchido nunca volta ao repositório.
14. **Unidades systemd.** Copiar as duas unidades para `/etc/systemd/system/`, `sudo systemd-analyze verify /etc/systemd/system/citmail-api.service /etc/systemd/system/citmail-worker.service` (sem erro), `sudo systemctl daemon-reload` e `sudo systemctl enable citmail-api.service citmail-worker.service`. Não iniciar ainda: o `current` só existe depois da 1ª implantação.
15. **Caddy.** Conferir que o `cabecalhos.caddy` da #94 é importado uma única vez no topo do Caddyfile global: `grep -c 'import .*cabecalhos' /etc/caddy/Caddyfile` = 1. Se não for 1, instalar antes o arquivo `api/deploy/comum/cabecalhos.caddy` da mesma tag (#94 e #98), como manda o roteiro de `docs/homologacao-api.md`; sem ele, `import csp_api` não passa na validação. Copiar só o bloco `api.citmail.com.br` de `api/deploy/producao/Caddyfile` para `/etc/caddy/Caddyfile` e rodar **`caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` = 0 antes de `sudo systemctl reload caddy`**. Nunca recarregar sem validar: o mesmo Caddy atende o site da produção. Sem `tls internal`: o certificado é do Let's Encrypt.
16. **Environment `producao`** (Settings → Environments). **Criar o environment, com o aprovador e a restrição de tag, antes de cadastrar qualquer secret.** Deployment branches e tags só `main` e `v*.*.*`; **um único aprovador** (o responsável), sem "prevent self-review"; secrets `SSH_HOST`, `SSH_PORT`, `SSH_USER` (= `<usuario-de-deploy-producao>`), `USER_PASSWORD` e `SSH_KNOWN_HOSTS` (`ssh-keyscan -p <porta-ssh> <mesmo valor de SSH_HOST>`, impressão digital conferida na VPS); nenhum desses valores vai em variable, porque o log do Actions (público) mostra o valor das variables. Desde a `v1.2.0`, o workflow exige também a variable `SITE_PRODUCAO_URL` neste environment (`https://staging.citmail.com.br/` ou `https://citmail.com.br/`; vazia ou com outro valor, falha antes do ssh) e o environment `producao-smoke`, sem aprovador, com o service token do Access ([producao-teste-fechado.md](producao-teste-fechado.md), T6). Senha mais `sshpass` no dia 18; chave com `command=` forçado como follow-up.
17. **Ruleset de tag (obrigatório antes da primeira publicação, isto é, antes do item 18).** Ruleset do repositório para tags `v*`: criação, atualização e exclusão só por administradores. Sem ele, quem escreve no repositório cria a tag que dispara o workflow.
18. **Ligar a implantação (por último).** Criar a variable `API_PRODUCAO_HABILITADA=true` no environment `producao`, criar a tag `v1.1.0` na `main` (item 6 da release; `git rev-parse v1.1.0^{commit}` = `SHA_TAG` do item 8) e acompanhar a 1ª implantação: aprovar o deployment, conferir as linhas `etapa:` e o `resultado: 0`, e o smoke de health e CORS. O mesmo run também chega ao `publicar-site` (#404) e pede uma 2ª aprovação, mesmo com o site desligado: aprovar, que ele termina verde sem publicar; pendente, bloqueia as próximas execuções. Antes deste item, o job entra no environment, pula os steps e termina verde com aviso no resumo. Se a execução falhar, pôr a variable em `false` até corrigir.

### Checklist dos itens [roteiro]

- [ ] Pré-mortem 1 a 4 registrado (versões, `git ls-remote`, `fs.protected_hardlinks`, porta 3200, usuários, DNS).
- [ ] CA7: release `1.1.0` mergeada na `main` e de volta na `develop`; tag `v1.1.0` na `main`.
- [ ] CA7: environment `producao` só com `main` e `v*.*.*`, um único aprovador, secrets criados (inclusive `SSH_PORT` e `SSH_USER`), usuário de deploy diferente do da homologação (print sem valores).
- [ ] CA7: ruleset de tag `v*` só para administradores, ativo antes da primeira publicação; um `workflow_dispatch` em outra branch fica barrado.
- [ ] CA8: `curl -fsS https://api.citmail.com.br/api/health` traz `"status":"ok"` e `"banco":"ok"`.
- [ ] CA8: `curl -vI https://api.citmail.com.br/api/health` com certificado Let's Encrypt válido para o host.
- [ ] CA8: o smoke de CORS do workflow passou (`https://citmail.com.br` com `access-control-allow-origin` exato; `https://novo.citmail.com.br` sem). Desde a `v1.2.0`, a origem aceita é a de `SITE_PRODUCAO_URL`, e a recusada, `https://homolog.citmail.com.br`.
- [ ] CA9 (só se a homologação estiver no mesmo servidor; no servidor próprio, não se aplica): `sudo -u citmail-homolog cat /etc/citmail/app.env` falha.
- [ ] CA9: o usuário de deploy da homologação não tem nenhuma linha de `citmail` em `sudo -l`; `sudo -l -U <usuario-de-deploy-producao>` só com a linha do instalador.
- [ ] CA9: `sudo -u <usuario-de-deploy-producao> touch /srv/citmail/releases/x` falha.
- [ ] `stat -c '%a %U'` de `/etc/citmail/app.env` = `600 root` e de `/etc/citmail/migracao.env` = `600 citmail`; `visudo -cf` = 0; `systemd-analyze verify` sem erro; `caddy validate` = 0.
- [ ] Depois da 1ª implantação: `systemctl is-active citmail-api.service citmail-worker.service` = `active` duas vezes; `stat -c '%U %a' /srv/citmail/current/` = `root 755`; `sudo -u citmail test -r /srv/citmail/current/node_modules/node-pg-migrate/package.json` = 0.
- [ ] Proxy sobrescreve o IP: `curl -s -o /dev/null -w '%{http_code}' -H 'X-Forwarded-For: 203.0.113.9' https://api.citmail.com.br/api/x-forwarded-for-teste` = `404`, e a linha `request completed` em `journalctl --namespace=citmail` tem o IP real de quem chamou. Com o bloco `api` restrito, essa chamada recebe o 404 do Caddy e não chega à API: usar o teste em `staging` ([producao-teste-fechado.md](producao-teste-fechado.md), T8).
- [ ] Retenção de logs (comentário de 2026-09-27), 5 itens: `/etc/systemd/journald@citmail.conf` instalado; `journalctl --namespace=citmail -u citmail-api -n 5` mostra o log da API; o do worker também; `Storage=persistent` com `MaxRetentionSec=29day`; sem encaminhamento ao syslog (`ForwardToSyslog=no`).

## Backup do banco (CIT-411) [roteiro]

Passos `BK1` a `BK8` (`B1` a `B11` são os de [go-live.md](go-live.md)). Backup local do banco de produção a cada 6 h (00h, 06h, 12h e 18h de São Paulo, com até 10 min de atraso aleatório), no disco do próprio servidor, que só tem um disco ([ADR 0006](adr/0006-execucao-na-vps-proxy-e-backup.md), revisão de 2026-12-18). O mesmo `backup.sh` da homologação roda como `postgres`, com três configurações da unidade: `CITMAIL_BACKUP_MESMO_DISCO=permitido` (aceita o disco do banco e registra isso no log), `CITMAIL_BACKUP_GRUPO=citmail-backup` (dumps `640`, legíveis só por esse grupo) `CITMAIL_BACKUP_MINIMO=28` (os 28 mais recentes, cerca de 7 dias com o timer sozinho, nunca são apagados; backups forçados também contam; os demais saem depois de 30 dias) e `CITMAIL_BACKUP_LIVRE_MB=5120` (antes de cada dump, exige 5 GiB livres e o dobro do último dump; sem isso, sai com o código 7 e alerta, sem encher o disco do banco). **Sem cifra, por decisão do responsável.**

O backup local protege de erro lógico (exclusão indevida, migração com defeito, banco corrompido), não da perda do disco nem do servidor. Para isso, o **administrador do servidor** leva a cópia para fora, numa rotina dele, fora do repositório: o grupo `citmail-backup` só lê os dumps. Os dumps têm dados pessoais, sem cifra: o destino da cópia precisa de acesso restrito, disco cifrado e prazo de guarda definido.

Comandos rodados pelo responsável, com `sudo`, na pasta `~/citmail-deploy` do item 8, num commit da `main` que já tenha a CIT-411 (`ls api/deploy/comum/backup.sh api/deploy/producao/citmail-backup.service` lista os dois). Itens 5 (pasta `/usr/local/lib/citmail`), 6 (banco) e 9 (namespace do journald) já feitos.

### BK1. Grupo e pasta

**O que fazer.**

```sh
sudo groupadd --system citmail-backup
sudo install -d -m 2750 -o postgres -g citmail-backup /var/backups/citmail
stat -c '%a %U %G' /var/backups/citmail
```

**O que deve aparecer.** `2750 postgres citmail-backup`.

**Se não aparecer.** `groupadd` dizendo que o grupo já existe: seguir. Modo ou dono diferente: repetir o `install -d` (ele corrige pasta existente).

**Volta atrás.** `sudo rmdir /var/backups/citmail` (só vazia) e `sudo groupdel citmail-backup`.

### BK2. Scripts

**O que fazer.**

```sh
sudo install -o root -g root -m 755 api/deploy/comum/backup.sh /usr/local/lib/citmail/backup
sudo install -o root -g root -m 755 api/deploy/comum/restaurar.sh /usr/local/lib/citmail/restaurar
stat -c '%a %U %n' /usr/local/lib/citmail/backup /usr/local/lib/citmail/restaurar
```

**O que deve aparecer.** `755 root` nos dois.

**Se não aparecer.** `install` sem a pasta: refazer o item 5.

**Volta atrás.** `sudo rm /usr/local/lib/citmail/backup /usr/local/lib/citmail/restaurar`.

### BK3. Unidades

**O que fazer.** Primeiro, o arquivo de ambiente do alerta (CIT-490): o alerta lê só ele, com o token e o chat id do Telegram copiados do `app.env`, e não enxerga o `app.env`. Dono e grupo root, `600`, como o `app.env`: o systemd lê o arquivo como root, e o processo recebe só as três variáveis. O alerta deixa de receber os segredos da API no próprio ambiente, mas roda com o mesmo usuário `citmail` da API e do worker (isolamento por usuário próprio fica como acompanhamento). A cópia não mostra nenhum valor na tela; a conferência lista só os nomes:

```sh
sudo install -m 600 -o root -g root /dev/null /etc/citmail/alerta.env
sudo grep -E '^(TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|NODE_ENV)=' /etc/citmail/app.env | sudo tee /etc/citmail/alerta.env >/dev/null
sudo grep -oE '^[A-Z_]+=' /etc/citmail/alerta.env
sudo stat -c '%a %U %G' /etc/citmail/alerta.env
```

Depois, trocar os placeholders numa cópia local (os arquivos preenchidos nunca voltam ao repositório) e instalar:

```sh
BANCO=<banco>
for u in citmail-backup.service citmail-backup-alerta.service citmail-backup.timer; do
  sed -e "s#<banco>#$BANCO#g" -e "s#<diretorio-de-backup>#/var/backups/citmail#g" "api/deploy/producao/$u" > "./$u"
done
grep -l '<[a-z-]*>' ./citmail-backup.service ./citmail-backup-alerta.service ./citmail-backup.timer
sudo install -o root -g root -m 644 ./citmail-backup.service ./citmail-backup-alerta.service ./citmail-backup.timer /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/citmail-backup.service /etc/systemd/system/citmail-backup-alerta.service /etc/systemd/system/citmail-backup.timer
sudo systemctl daemon-reload
rm ./citmail-backup.service ./citmail-backup-alerta.service ./citmail-backup.timer
```

**O que deve aparecer.** No `alerta.env`, os três nomes `TELEGRAM_BOT_TOKEN=`, `TELEGRAM_CHAT_ID=` e `NODE_ENV=`, e `600 root root`; o `grep -l` sem saída (nenhum placeholder sobrou) e o `systemd-analyze verify` sem erro.

**Se não aparecer.** Algum nome faltando no `alerta.env`: ele falta no `app.env` (item 10 e 11); corrigir lá e repetir o `grep ... | tee` (ele sobrescreve o arquivo, mantendo dono e modo). Modo ou dono diferente: repetir o `install` e a cópia. `grep -l` listando arquivo: o `BANCO` ficou vazio; repetir. `verify` reclamando de `LogNamespace`: systemd abaixo de 245 (item 1).

**Servidor com o backup já instalado (antes da CIT-490).** Criar o `alerta.env` como acima **antes** de reinstalar a unidade de alerta: sem ele, a unidade nova não sobe e a falha do backup fica sem aviso. Depois, só a unidade de alerta: o `sed` do laço para `citmail-backup-alerta.service`, o `grep -l '<[a-z-]*>' ./citmail-backup-alerta.service` (esperado: sem saída), o `install`, o `verify`, o `daemon-reload`, o `rm` da cópia local e o teste do BK5.

**Volta atrás.** `sudo rm /etc/systemd/system/citmail-backup.service /etc/systemd/system/citmail-backup-alerta.service /etc/systemd/system/citmail-backup.timer`, `sudo systemctl daemon-reload` e `sudo rm /etc/citmail/alerta.env`. Para voltar só a CIT-490, mantendo o backup: reinstalar a unidade de alerta da versão anterior (com `EnvironmentFile=/etc/citmail/app.env` e sem o `app.env` em `InaccessiblePaths=`), `daemon-reload`, e só então apagar o `alerta.env`.

**1.2.1 (CIT-491).** Na implantação da 1.2.1, reinstalar só `citmail-backup-alerta.service` pelo bloco acima (o laço e o `install` só com essa unidade), rodar `sudo systemctl daemon-reload` e testar com `sudo systemctl start citmail-backup-alerta.service`, conferindo a mensagem no chat de produção do Telegram (BK5). A unidade nova chama a CLI pelo caminho relativo ao `WorkingDirectory=`; a anterior, pelo caminho absoluto via `current`, com que a CLI saía sem enviar o alerta até a 1.2.0. A unidade de alerta do repositório, desde a CIT-490, lê o `alerta.env`: num servidor sem ele, criá-lo antes de reinstalar (passo "Servidor com o backup já instalado" acima), e essa reinstalação já leva o `ExecStart=` relativo da 1.2.1; falta só o teste do BK5.

### BK4. Primeira execução, à mão

**O que fazer.**

```sh
sudo systemctl start citmail-backup.service
systemctl show -p Result --value citmail-backup.service
sudo journalctl --namespace=citmail -u citmail-backup -n 20 --no-pager
sudo find /var/backups/citmail -maxdepth 1 -printf '%m %u %g %s %f\n'
df -h /var/backups/citmail
```

**O que deve aparecer.** `success`; no journal, `backup no mesmo disco do banco: permitido por CITMAIL_BACKUP_MESMO_DISCO` e `backup: arquivo=citmail-<banco>-AAAA-MM-DDTHHMMSSZ.dump tamanho=... segundos=...`; no `find`, `2750 postgres citmail-backup` da pasta e `640 postgres citmail-backup citmail-<banco>-...dump`, sem nenhum `.parcial`. Espaço: o tamanho do dump (penúltima coluna do `find`, em bytes) **vezes 120** (os 28 mantidos, 30 dias de dumps a cada 6 h, com folga) cabe no `Avail` do `df -h`, com os 5 GiB do piso de sobra. Se não couber, registrar no comentário da issue e decidir com o responsável (diminuir `CITMAIL_BACKUP_MINIMO` ou liberar disco) antes do BK6.

**Se não aparecer.** `systemctl status citmail-backup.service` mostra o código de saída do script:

| Código | Causa | O que fazer |
|---|---|---|
| 2 | Placeholder não trocado, banco fora de `^[a-z0-9_]{1,53}$`, grupo `citmail-backup` inexistente ou configuração com valor inválido | Refazer o BK1 ou o BK3 |
| 4 | Pasta sem `2750 postgres citmail-backup`, link simbólico, ou dump sem o grupo | Refazer o BK1 |
| 6 | Dump sem `pgmigrations`: banco vazio ou errado | Conferir `<banco>` na unidade |
| 7 | Espaço livre menor que 5 GiB ou que o dobro do último dump (o journal mostra `livre=` e `exigido=`, em bytes) | Liberar disco; não apagar dumps à mão sem decisão do responsável |

Falha de conexão no journal: o PostgreSQL não aceita `postgres` por `peer` no socket local; não trocar por senha, conferir o `pg_hba.conf`.

**Volta atrás.** Nada a desfazer: o backup só lê o banco. Dump com defeito: `sudo rm /var/backups/citmail/<arquivo>.dump`.

### BK5. Alerta de falha

**O que fazer.** Avisar a equipe de que é um teste e rodar a unidade de alerta direto:

```sh
sudo systemctl start citmail-backup-alerta.service
sudo journalctl --namespace=citmail -u citmail-backup-alerta -n 10 --no-pager
```

**O que deve aparecer.** No chat de produção do Telegram, `Backup do banco falhou: unidade=citmail-backup.service`, sem host, caminho nem banco.

**Se não aparecer.** Texto com `unidade=citmail-homolog-backup.service`: o release em `/srv/citmail/current` é anterior à CIT-411; implantar a tag que a contém. `TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID obrigatórias em produção` no journal: falta a variável no `alerta.env`; refazer a cópia do BK3 (e, se faltar também no `app.env`, o item 11). `Failed to load environment files` no journal: o `alerta.env` não existe; refazer o BK3. Texto com `unidade=-` (e, no journal, `CITMAIL_BACKUP_UNIDADE fora da lista` ou nenhum aviso): a linha `Environment=CITMAIL_BACKUP_UNIDADE=` da unidade instalada foi editada ou apagada; repetir o BK3. O alerta sai mesmo assim, só sem o nome da unidade. Unidade termina com `success` e nenhuma mensagem chega: release anterior à 1.2.1 e unidade com `ExecStart=` absoluto via `current` (CIT-491); implantar a 1.2.1 ou reinstalar a unidade (BK3).

**Volta atrás.** Nada a desfazer.

### BK6. Ligar o timer

**O que fazer.**

```sh
sudo systemctl enable --now citmail-backup.timer
systemctl list-timers citmail-backup.timer
```

**O que deve aparecer.** Uma linha com a próxima execução (`NEXT`) em até 6 h.

**Se não aparecer.** `systemctl status citmail-backup.timer`; conferir o `OnCalendar=` instalado.

**Volta atrás.** `sudo systemctl disable --now citmail-backup.timer`. Os dumps já gravados ficam; apagar a pasta só por decisão do responsável, porque ela é a única cópia local.

### BK7. Leitura pelo administrador do servidor

**O que fazer.** Pôr o usuário do administrador do servidor no grupo; ele entra de novo (o grupo só vale em sessão nova):

```sh
sudo usermod -aG citmail-backup <usuario-do-administrador>
sudo -u <usuario-do-administrador> sh -c 'ls /var/backups/citmail; touch /var/backups/citmail/teste-escrita'
```

Na rotina de cópia, copiar **só** os arquivos `citmail-<banco>-*.dump`, nunca `*.parcial` (dump em andamento). Exemplo de filtro: `rsync -a --include='citmail-<banco>-*.dump' --exclude='*' /var/backups/citmail/ <destino>/`.

**O que deve aparecer.** A lista dos dumps e `touch: cannot touch ...: Permission denied`: o grupo lê e não grava.

O `sudo -u` já enxerga o grupo novo, porque monta os grupos na hora; um shell que o administrador já tinha aberto, não: só depois de sair e entrar de novo.

**Se não aparecer.** `ls` negado: conferir `id <usuario-do-administrador>` (precisa listar `citmail-backup`) e o modo da pasta (BK1). `touch` aceito: apagar o arquivo (`sudo rm /var/backups/citmail/teste-escrita`); a pasta não está `2750`: refazer o BK1 e repetir.

**Volta atrás.** `sudo gpasswd -d <usuario-do-administrador> citmail-backup`.

### BK8. Ensaio de restauração em banco descartável

Antes da 1ª compra e depois mensalmente. O banco de produção não é tocado. A restauração conecta como `<login-migracao>`, **nunca** como superusuário, com a senha num arquivo `PGPASSFILE` (`600`, criado com o editor e apagado no fim): **a senha nunca vai na linha de comando**.

**O que fazer.** Criar o arquivo de senha, pelo editor, com a linha `127.0.0.1:5432:*:<login-migracao>:<senha-migracao>` (porta: `sudo -u postgres psql -Atc 'SHOW port'`):

```sh
cd /
ensaio=/var/lib/citmail/ensaio
sudo install -d -o postgres -g postgres -m 700 "$ensaio"
sudo install -o postgres -g postgres -m 600 /dev/null "$ensaio/pgpass"
sudo -e "$ensaio/pgpass"
ultimo=$(sudo find /var/backups/citmail -maxdepth 1 -name 'citmail-<banco>-*.dump' -printf '%f\n' | sort | tail -n 1)
echo "$ultimo"
sudo -u postgres createdb -O <login-migracao> ensaio_restauracao
sudo -u postgres env PGUSER=<login-migracao> PGHOST=127.0.0.1 PGPASSFILE="$ensaio/pgpass" /usr/local/lib/citmail/restaurar "/var/backups/citmail/$ultimo" ensaio_restauracao
```

Depois, a consulta de conferência em cada banco (`sudo -u postgres psql -d <banco>` e `sudo -u postgres psql -d ensaio_restauracao`):

```sql
SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I', table_name), false, true, '')))[1]::text AS linhas
FROM information_schema.tables
WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
ORDER BY table_name;
```

**O que deve aparecer.** `restaurado: banco=ensaio_restauracao` e as mesmas tabelas nos dois bancos, com os mesmos números; se algo entrou na produção depois do dump, só ela pode ter números maiores.

**Se não aparecer.** Senha recusada: conferir a linha e a porta do arquivo. Código 5: o banco de ensaio já tinha tabelas; apagar e criar de novo. Código 6: `PGUSER` é superusuário; usar o `<login-migracao>`. Sem restauração, o backup **não vale**: não abrir a venda e chamar o desenvolvimento.

**Volta atrás (limpeza, sempre).** O banco de ensaio também tem dados pessoais:

```sh
sudo -u postgres dropdb ensaio_restauracao
sudo rm "$ensaio/pgpass"
```

**Restauração de verdade.** Antes de tudo, parar o backup e copiar o dump escolhido para fora de `/var/backups/citmail`, para a retenção não apagá-lo no meio do trabalho:

```sh
sudo systemctl stop citmail-backup.timer citmail-backup.service
sudo install -d -o postgres -g postgres -m 700 /var/lib/citmail/ensaio
sudo install -o postgres -g postgres -m 600 /var/backups/citmail/<arquivo>.dump /var/lib/citmail/ensaio/
```

Depois, parar `citmail-api.service` e `citmail-worker.service`, **não apagar o banco com defeito** e chamar o desenvolvimento. O procedimento de referência é o da homologação ([homologacao-api.md](homologacao-api.md), "Backup e restauração", inclusive as exclusões de dados feitas depois do dump), com os nomes de produção: `/usr/local/lib/citmail/restaurar` sobre a cópia em `/var/lib/citmail/ensaio/`, health em `http://127.0.0.1:3200/api/health`; as migrações que o dump ainda não tinha entram com `cd /srv/citmail/current && sudo runuser -u citmail -- /usr/bin/node --env-file=/etc/citmail/migracao.env node_modules/node-pg-migrate/bin/node-pg-migrate.js up -m migrations`. No fim, religar o timer e apagar a cópia de `/var/lib/citmail/ensaio/` (tem dados pessoais).

### Acompanhamento

Falha de execução (inclusive timeout de 30 min) aciona `citmail-backup-alerta.service`, que manda o alerta do BK5 (até 5 tentativas em 10 min). **Timer desligado ou que nunca disparou não gera alerta.** Toda semana: `systemctl list-timers citmail-backup.timer` com próxima execução, o dump mais recente (comando `ultimo=` do BK8) com menos de 6 h 30 min, e `df -h /var/backups/citmail` com folga para mais uma semana de dumps (código 7 abaixo de 5 GiB ou do dobro do último dump). Log: `sudo journalctl --namespace=citmail -u citmail-backup -u citmail-backup-alerta`.

### Checklist do backup

- [ ] BK1: `/var/backups/citmail` com `2750 postgres citmail-backup`.
- [ ] BK2: `/usr/local/lib/citmail/backup` e `restaurar` com `755 root`.
- [ ] BK3: `/etc/citmail/alerta.env` com `600 root root` e só `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` e `NODE_ENV`; as 3 unidades instaladas sem placeholder; `systemd-analyze verify` sem erro.
- [ ] BK4: 1ª execução manual `success`, dump `640 postgres citmail-backup`, linha de mesmo disco permitido no journal; tamanho do dump × 120 cabe no `df -h`.
- [ ] BK5: alerta de teste com `unidade=citmail-backup.service` no Telegram de produção.
- [ ] BK6: `systemctl list-timers citmail-backup.timer` com próxima execução.
- [ ] BK7: o administrador do servidor lê e não grava; rotina de cópia só com `citmail-<banco>-*.dump`.
- [ ] BK8: ensaio de restauração com os mesmos números, limpeza feita.

## Antes de ligar o webhook do Asaas

Antes de pôr `WEBHOOK_ASAAS_HABILITADO=true`, conferir na conta de produção do Asaas que o webhook está inscrito em todos os eventos de cobrança (`PAYMENT_*`), inclusive os de estorno e contestação (lista em `docs/homologacao-api.md`, "Webhook do Asaas: eventos inscritos"). Sem eles, o pedido estornado não é retido e a conta é criada, sem aviso (CIT-481).

A conta do Asaas é compartilhada com outras empresas do grupo: usar chave e webhook só do CITMail e ligar a API **antes** de criar o webhook ([producao-teste-fechado.md](producao-teste-fechado.md), 2.5). Evento de cobrança alheia termina em `cobranca_alheia`, sem alerta ([ADR 0015](adr/0015-webhook-do-asaas.md)).

## Checklist de segredos

Nenhum valor abaixo entra no repositório, em PR, no Taiga ou no log do Actions. Os de produção nunca vão para a homologação, e vice-versa.

| Segredo | Onde fica | Quem lê | Nunca | História que o liga |
|---|---|---|---|---|
| `ASAAS_API_KEY` | `/etc/citmail/app.env` | API e worker (`citmail`) | entrar antes do go-live; usar a chave do sandbox | #99 |
| `ASAAS_WEBHOOK_TOKEN` | `/etc/citmail/app.env` | API (`citmail`) | reaproveitar o token da homologação | #99 |
| `CITMAIL_ADMIN_USERNAME` | `/etc/citmail/app.env` | worker (`citmail`) | entrar antes do go-live | #99 |
| `CITMAIL_ADMIN_PASSWORD` | `/etc/citmail/app.env` | worker (`citmail`) | entrar antes do go-live; mandar por chat | #99 |
| `CITMAIL_PRIVATE_KEY` | `/etc/citmail/app.env` | worker (`citmail`) | copiar para fora do gerenciador de senhas e da VPS | #99 |
| `CITMAIL_SERVICO_EMAIL_LOG_SEGREDO` | `/etc/citmail/app.env` | worker (`citmail`) | reaproveitar o da homologação | #99 |
| `SMTP_SENHA` | `/etc/citmail/app.env` | worker (`citmail`) | entrar antes do go-live | #99 |
| `PAINEL_LIMITE_SEGREDO` | `/etc/citmail/app.env` | API (`citmail`) | gerar fora da VPS ou reaproveitar | CIT-93 |
| `DATABASE_URL` (app) | `/etc/citmail/app.env` | API e worker (`citmail`) | usar o login dono do schema | CIT-93 |
| `DATABASE_URL` (migração) | `/etc/citmail/migracao.env` | só o instalador, na migração (`citmail`); inacessível às unidades | pôr no `app.env` | CIT-93 |
| `REDIS_URL` | `/etc/citmail/app.env` | API e worker (`citmail`) | apontar para o Redis da homologação | CIT-93 |
| `TELEGRAM_BOT_TOKEN` | `/etc/citmail/app.env` e cópia em `/etc/citmail/alerta.env` (BK3) | worker e alerta de backup (`citmail`) | usar o bot da equipe ou da homologação | CIT-93, CIT-490 |
| `TELEGRAM_CHAT_ID` | `/etc/citmail/app.env` e cópia em `/etc/citmail/alerta.env` (BK3) | worker e alerta de backup (`citmail`) | usar o chat da equipe ou da homologação | CIT-93, CIT-490 |
| Secrets SSH do environment `producao` (`SSH_HOST`, `SSH_PORT`, `SSH_USER`, `USER_PASSWORD`, `SSH_KNOWN_HOSTS`) | environment `producao` do GitHub | os jobs `publicar-api` e `publicar-site` de `publicar-producao.yml` | criar no nível do repositório; reaproveitar o usuário de deploy da homologação | CIT-93 |

**Rotação do token ou do chat do Telegram.** Desde a CIT-490 o valor fica em dois arquivos: trocar no `app.env` (`sudo -e /etc/citmail/app.env`, depois `sudo systemctl restart citmail-worker.service`) e refazer a cópia para o `alerta.env` (`600 root root`) com o `grep ... | tee` do BK3, que não mostra os valores e mantém dono e modo; conferir com o teste do BK5. Trocar só o `app.env` deixa o alerta de backup com o token antigo, que para de funcionar quando for revogado no BotFather. Volta atrás: repor o valor anterior nos dois arquivos, enquanto o token antigo não foi revogado.

Agentes não leem nenhum desses arquivos (`.env*`, `/etc/citmail/*`). Achado de segredo no repositório não se corrige com allowlist: vira issue com rotação da credencial.

## Runbook

O job `publicar-api` mostra só as linhas `etapa: ...` e `resultado: <código>` (o Actions do repositório é público). O detalhe de cada etapa fica na VPS, em `/srv/citmail/implantacoes/<sha>-<data>.log`, legível só pelo root. A linha `anterior: <sha>` do log serve ao Rollback. Não copiar esse log para PR, Taiga ou issue sem antes tirar dados da VPS.

| Código | Significado | O que fazer |
|---|---|---|
| 0 | Implantado e verificado | — |
| 1 | Erro inesperado, ou release existente inválido (`releases/<sha>` que não é pasta, ou é link) | Ver o log; `current` só muda na etapa `troca de current`. Release inválido: um administrador remove o caminho (`sudo rm -rf /srv/citmail/releases/<sha>`, conferindo antes que não é o alvo de `readlink /srv/citmail/current`) e roda de novo por "Run workflow". |
| 2 | Argumento inválido (tag ou sha fora do formato) | Conferir a tag; rodar de novo por "Run workflow" na `main`. |
| 3 | Tag abaixo de `v1.1.0`, tag que não resolve para o sha, commit fora da `main` ou falha no `git fetch` | Conferir a tag na `main` e a saída da VPS para o GitHub (`git ls-remote`). GitHub fora do ar: nada foi implantado, a versão no ar continua. |
| 4 | `npm ci` falhou | Ver o log (registro npm fora, disco cheio); rodar de novo. `current` não mudou. |
| 5 | Migração falhou | Ver o log; corrigir a migração num PR e numa nova tag. `current` não mudou e nenhum serviço foi reiniciado. |
| 6 | Restart falhou | `current` já aponta para o release novo: ver Rollback. |
| 7 | Health local sem `"status":"ok"` e `"banco":"ok"` | `current` já aponta para o release novo: ver Rollback. |
| 8 | Worker não ficou `active` (ou já tinha reiniciado antes da verificação, ou reiniciou durante ela) | `current` já aponta para o release novo: ver Rollback. |
| 9 | Deriva: instalador desatualizado | Reinstalar o instalador a partir da tag (item 12) e rodar de novo. Nada mudou: sem `npm ci`, migração nem restart. |
| 10 | Já há outra implantação em curso (trava `flock`) | Esperar o fim da outra e rodar de novo. Nada mudou. |

**Timeout** (`timeout-minutes: 15`): a sessão SSH cai e o instalador pode morrer no meio. Antes da troca de `current`, nada mudou para os serviços; rodar de novo (o release do sha, se já montado, é reaproveitado). Depois da troca, rodar de novo: o instalador refaz a migração (sem efeito, já aplicada), reinicia e verifica.

## Rollback

Manual, **por um administrador** na VPS (o usuário de deploy não tem permissão em `/srv/citmail`), para o release anterior (o instalador mantém os 5 mais recentes, o atual e o anterior):

```sh
cd /srv/citmail
sudo grep '^anterior: ' implantacoes/<sha>-<data>.log
for m in releases/*/.implantado-em; do printf '%s %s\n' "$(cat "$m")" "$(basename "$(dirname "$m")")"; done | sort -rn
readlink current
sudo ln -sfn releases/<sha-anterior> .current-rollback && sudo mv -T .current-rollback current
sudo systemctl restart citmail-api.service citmail-worker.service
curl -fsS http://127.0.0.1:3200/api/health
systemctl is-active citmail-worker.service
```

- **A migração não volta sozinha.** As migrações seguem expandir e contrair (*expand/contract*): o código anterior precisa funcionar com o schema novo. Migração destrutiva quebra o rollback e precisa ser dividida em duas entregas.
- `node-pg-migrate down` só manual e só com decisão explícita: `cd /srv/citmail/current && sudo runuser -u citmail -- /usr/bin/node --env-file=/etc/citmail/migracao.env node_modules/node-pg-migrate/bin/node-pg-migrate.js down -m migrations`.
- Depois do rollback, a correção sai numa nova tag da `main`.
- **De uma versão com a CIT-481 para a `1.1.0`:** a 1.1.0 não conhece a retenção e **cria a conta de pedido estornado ou contestado**. Antes de trocar o `current`, pôr `CITMAIL_SERVICO_EMAIL_HABILITADO=false` no `app.env` e só religar depois de voltar à versão nova. `src/cli/retidos.js` também não existe nela: rodar `listar` antes da volta e guardar os números dos pedidos. A 1.1.0 ainda descarta os eventos de estorno e contestação que chegarem (`evento_fora_da_lista`, sem alerta): conferir esses pagamentos no Asaas e, de volta à versão nova, reter à mão com `retidos.js reter`. A migração fica; o `down` dela é recusado com pedido retido, ou retenção ou liberação auditada.
- **1º deploy:** não há `current` nem release anterior, logo não há rollback; por isso ele é acompanhado (item 18). Se falhar, os serviços ficam parados até a correção; a produção ainda não tem cliente.
