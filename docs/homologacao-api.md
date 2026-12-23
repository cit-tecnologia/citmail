# API em homologação: roteiro da VPS e runbook

História CIT-57 (E2-H5). A API de homologação roda na VPS da CIT, atrás do Caddy, em `https://apihomol.citmail.com.br` ([ADR 0006](adr/0006-execucao-na-vps-proxy-e-backup.md), [ADR 0007](adr/0007-dominios-cors-e-cookies-por-ambiente.md)). A cada push na `develop`, com os testes verdes e a variable `API_HOMOLOG_HABILITADA=true` no environment `homologacao`, o job `publicar-api` de `.github/workflows/publicar-homologacao.yml` envia a API e roda `api/deploy/homologacao/implantar.sh` na VPS.

Este documento tem duas partes: o **roteiro** de preparação da VPS, executado uma vez pelo responsável, e o **runbook**, para quando uma implantação falha. O agente não executa nada na VPS: todo item aqui é manual.

**Placeholders obrigatórios:** este documento nunca cita host, IP, porta SSH ou usuário reais. Usar `<host-da-vps>`, `<porta-ssh>`, `<usuario-de-deploy>`, `<banco>`, `<login-app>`, `<login-migracao>`. São fixos e não secretos: o usuário de serviço `citmail-homolog`, a porta local `3100`, a raiz `/srv/citmail-homolog` e as unidades `citmail-homolog-api.service` e `citmail-homolog-worker.service`.

## Desenho

| Item | Valor |
|---|---|
| Código | `/srv/citmail-homolog/releases/<sha>/` (gravável só pelo usuário de deploy) |
| Release em uso | `/srv/citmail-homolog/current` (symlink relativo para `releases/<sha>`) |
| Marcador da poda | `releases/<sha>/.implantado-em` (data da implantação, em segundos) |
| Logs das implantações | `/srv/citmail-homolog/implantacoes/<sha>-<run_id>.log` (pasta `700`, arquivos `600`, dono o usuário de deploy) |
| Ambiente da API e do worker | `/etc/citmail-homolog/app.env` (`600`, dono `citmail-homolog`); modelo em `api/deploy/homologacao/app.env.modelo` |
| Login de migração | `/etc/citmail-homolog/migracao.env` (`600`, dono `citmail-homolog`); modelo em `api/deploy/homologacao/migracao.env.modelo` |
| Wrapper da migração | `/usr/local/lib/citmail-homolog/migrar` (dono root, `755`), cópia de `api/deploy/homologacao/migrar.sh` |
| Unidades | `api/deploy/homologacao/citmail-homolog-api.service` e `citmail-homolog-worker.service` |
| Proxy | `api/deploy/homologacao/Caddyfile` (`apihomol.citmail.com.br` → `127.0.0.1:3100`) |
| sudoers | `api/deploy/homologacao/sudoers.modelo` (3 linhas) |
| Logs da API | journald, namespace `citmail-homolog` (retenção de até 30 dias, CIT-55) |

**Fronteira de privilégio.** O wrapper root-owned só fixa *qual* comando o deploy pode rodar como `citmail-homolog`; o código que ele executa (`package.json`, `node_modules`, `migrations/`, `src/`) é gravado pelo usuário de deploy. Logo, **o deploy equivale a ler os segredos de homologação** (`app.env` e `migracao.env`): quem tem o secret SSH do environment pode gravar código que roda com eles. A conferência do sha256 do wrapper é integridade (wrapper atualizado), não segurança. O que limita o dano: usuário de deploy dedicado, fora de `sudo`, `adm` e `wheel`, com sudoers só das 3 linhas do modelo; homologação sem dado real de cliente nem credencial de produção. Registrado no ADR 0006 (revisão de 2026-12-11) e nas issues #135 e #136.

## Acesso do smoke ao site (Cloudflare Access)

`novo.citmail.com.br` fica atrás do Cloudflare Access (CIT-455); sem credencial, o job `smoke` recebe 403. Ele entra com um service token, enviado só à origem do site. Passo do responsável:

1. Cloudflare Zero Trust → Access → Service Auth → Service Tokens → Create Service Token; nome `citmail-smoke-homologacao`, duração a combinar (anotar o vencimento: token vencido derruba o smoke). Copiar o Client ID e o Client Secret (o segredo só aparece uma vez).
2. Access → Applications → a aplicação de `novo.citmail.com.br` → Policies → Add a policy: ação **Service Auth** (não Allow nem Bypass), regra Include → Service Token → `citmail-smoke-homologacao`. A política vale só para esta aplicação; não reutilizar o token em outras.
3. GitHub → Settings → Environments → homologacao → Secrets: `CF_ACCESS_CLIENT_ID` e `CF_ACCESS_CLIENT_SECRET`. Não colar nenhum dos dois em issue, PR, chat ou arquivo do repositório (o repositório e os logs são públicos).
4. Rodar "Run workflow" na `develop`: o smoke deve passar. Sem os secrets, ou com o token recusado, o job falha dizendo o que configurar. Para trocar o token, repetir os passos 1 e 3 e revogar o antigo.

Se o smoke continuar com 403 depois disso, ver em Security → Events se quem bloqueia é o WAF ou a proteção contra robôs, e não o Access. Se a comparação de arquivos acusar diferença só em `index.html` e `checkout.html`, desligar a ofuscação de e-mail da Cloudflare nesse host: ela reescreve os links `mailto:`.

## Roteiro da VPS

A VPS real pode divergir deste roteiro (servidor web, caminho do `node`, nome da unidade do Redis, versões). **Toda divergência é registrada antes de prosseguir**, e o ajuste volta ao repositório (unidades, Caddyfile ou este documento) num PR.

0. **Servidor web atual.** Identificar o servidor web atual, que hoje serve `novo.citmail.com.br` na porta 443 (`ss -ltnp 'sport = :443'`). Se não for o Caddy, decidir com o responsável como os dois convivem (migrar o site para o Caddy ou pôr o bloco da API no servidor atual) antes do item 16 (Caddy); isso bloqueia a instalação, não o PR. Conferir também se `/var/www/novo.citmail.com.br/api-homolog/` ainda é usada: se não for, uma issue tira o filtro `P /api-homolog/` do job do site. Localizar o bloco do site no Caddy (`grep -n novo /etc/caddy/Caddyfile`) e confirmar o uso de `api-homolog/`; o bloco real ganha o `import csp_site` no item 16 (CIT-94).
1. **Versões (conferir e registrar).** Node.js ≥ 20.19 em `/usr/bin/node` (`/usr/bin/node --version`; o `ExecStart` e o wrapper usam esse caminho absoluto); PostgreSQL 17 (`psql --version`); Redis ≥ 6.2 (`redis-server --version`); systemd ≥ 245 (`systemctl --version`, exigido pelo `LogNamespace`). Caddy ≥ 2.7 (`caddy version`; os snippets de `api/deploy/comum/cabecalhos.caddy` usam `{args[0]}`). Se for mais antigo, como o 2.6.2 do Debian 12, trocar por `{args.0}` ou atualizar o Caddy pelo repositório oficial: decisão do responsável, registrada aqui. O `implantar.sh` roda `npm ci --omit=dev` por ssh não interativo, como o usuário de deploy: conferir, de fora da VPS, `ssh -p <porta-ssh> <usuario-de-deploy>@<host-da-vps> 'npm --version'` ≥ 7 (o PATH do ssh não interativo pode diferir do da sessão interativa). Registrar as versões no comentário da história.
2. **Porta 3100 livre.** `ss -ltnp 'sport = :3100'` sem saída.
3. **Usuário de serviço.** `sudo useradd --system --no-create-home --shell /usr/sbin/nologin citmail-homolog`.
4. **Usuário de deploy dedicado.** O `SSH_USER` do environment `homologacao` precisa ser um usuário só de deploy: `id <usuario-de-deploy>` **sem** os grupos `sudo`, `adm` e `wheel`. Se o usuário atual tiver sudo amplo, **não ligar** `API_HOMOLOG_HABILITADA` antes de trocá-lo por um usuário dedicado (a troca afeta também o job do site, que grava em `/var/www/novo.citmail.com.br`).
5. **Pastas.**
   ```sh
   sudo install -d -o <usuario-de-deploy> -g <usuario-de-deploy> -m 755 /srv/citmail-homolog /srv/citmail-homolog/releases
   sudo install -d -o <usuario-de-deploy> -g <usuario-de-deploy> -m 700 /srv/citmail-homolog/implantacoes
   sudo install -d -o root -g root -m 755 /etc/citmail-homolog /usr/local/lib/citmail-homolog
   ```
6. **Banco.** Banco próprio da homologação, nunca o da produção. O nome do banco tem no máximo 53 bytes (a migração `auditoria` deriva dele o papel `<banco>_aplicacao`). Como `postgres`:
   ```sql
   CREATE ROLE <login-migracao> LOGIN PASSWORD '<senha-migracao>';
   CREATE DATABASE <banco> OWNER <login-migracao>;
   -- papel da aplicação criado antes da 1ª migração (o migrador não tem CREATEROLE);
   -- NOLOGIN e sem outros atributos, senão a migração auditoria recusa o papel
   CREATE ROLE <banco>_aplicacao NOLOGIN;
   CREATE ROLE <login-app> LOGIN PASSWORD '<senha-app>';
   GRANT <banco>_aplicacao TO <login-app>;
   GRANT CONNECT ON DATABASE <banco> TO <banco>_aplicacao;
   ```
   A API e o worker conectam com `<login-app>` (membro de `<banco>_aplicacao`, só os privilégios que cada migração concede); só o wrapper usa `<login-migracao>` (dono do schema). PostgreSQL só no loopback (`listen_addresses = 'localhost'`). Conferir, depois da 1ª implantação, que o login da app não é dono de nenhuma tabela.
7. **Redis próprio.** Instância só da homologação, só no loopback e com senha: `bind 127.0.0.1 -::1`, `protected-mode yes`, `requirepass <senha-redis-homolog>`, `appendonly yes` e `maxmemory-policy noeviction` (exigência do BullMQ, ADR 0006). Se a unidade não se chamar `redis-server.service` (ex.: instância nomeada), ajustar `After=` e `Wants=` das duas unidades e devolver o ajuste ao repositório.
8. **Arquivos de implantação.** Os itens seguintes instalam arquivos de `api/deploy/` (e `api/deploy/homologacao/`) **do sha da `develop` que será implantado**, nunca de outra branch. Para tê-los na VPS, numa pasta do usuário que executa o roteiro:
   ```sh
   git clone --no-checkout https://github.com/cit-tecnologia/citmail.git citmail-deploy
   git -C citmail-deploy checkout <sha-da-develop>
   cd citmail-deploy
   ```
   (o repositório é público), ou, de um checkout local já no sha, copiando para um diretório temporário do administrador (nunca para o home do usuário de deploy): `ARQ=$(mktemp -d)` na VPS (anotar o caminho impresso por `echo "$ARQ"`), `scp -P <porta-ssh> -r api/deploy <admin>@<host-da-vps>:<caminho-de-ARQ>/` e, na VPS, `mkdir -p citmail-deploy/api && cp -r "$ARQ/deploy" citmail-deploy/api/ && rm -rf "$ARQ"`. Conferir `git -C citmail-deploy rev-parse HEAD` = `<sha-da-develop>` quando usar o clone. Os comandos dos itens 9 a 16 partem dessa pasta. O `.sudoers` do item 13 sai de `api/deploy/homologacao/sudoers.modelo` copiado para `./citmail-homolog.sudoers`, com `<usuario-de-deploy>` trocado na VPS (`USUARIO_DEPLOY=<usuario-de-deploy>; sed "s/<usuario-de-deploy>/$USUARIO_DEPLOY/" api/deploy/homologacao/sudoers.modelo > ./citmail-homolog.sudoers`); o arquivo preenchido nunca volta ao repositório.
9. **Namespace do journald.** `sudo install -m 644 api/deploy/journald-namespace.conf /etc/systemd/journald@citmail-homolog.conf` (retenção de até 30 dias, CIT-55).
10. **Arquivos de ambiente.** A partir dos modelos de `api/deploy/homologacao/`, preencher só na VPS:
   ```sh
   sudo install -o citmail-homolog -g citmail-homolog -m 600 /dev/null /etc/citmail-homolog/app.env
   sudo install -o citmail-homolog -g citmail-homolog -m 600 /dev/null /etc/citmail-homolog/migracao.env
   sudo -e /etc/citmail-homolog/app.env        # conteúdo de app.env.modelo, com os <...> trocados
   sudo -e /etc/citmail-homolog/migracao.env   # conteúdo de migracao.env.modelo
   sudo chmod 600 /etc/citmail-homolog/*.env
   ```
   `DATABASE_URL` do `app.env` usa `<login-app>`; a do `migracao.env`, `<login-migracao>`. Sem aspas nem comentário na mesma linha. Conferir: `stat -c '%a %U' /etc/citmail-homolog/*.env` = `600 citmail-homolog`.
11. **Telegram.** `TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID` de um bot ou chat **próprio da homologação**, nunca o da equipe nem o da produção (o worker em produção não sobe sem eles).
12. **Wrapper da migração.** `sudo install -o root -g root -m 755 api/deploy/homologacao/migrar.sh /usr/local/lib/citmail-homolog/migrar`, a partir do commit da `develop` que será implantado. O `implantar.sh` confere o sha256 do wrapper com o `deploy/homologacao/migrar.sh` do release e sai com código 3 se forem diferentes.
13. **sudoers.** Com `<usuario-de-deploy>` trocado em `sudoers.modelo` (item 8):
    ```sh
    sudo visudo -cf ./citmail-homolog.sudoers
    sudo install -o root -g root -m 440 ./citmail-homolog.sudoers /etc/sudoers.d/citmail-homolog
    sudo visudo -c
    sudo -l -U <usuario-de-deploy>
    ```
    `visudo -cf` = 0, e `sudo -l -U <usuario-de-deploy>` lista só as 3 linhas do modelo (restart das duas unidades e o wrapper como `citmail-homolog`).
14. **Unidades systemd.** Copiar as duas unidades para `/etc/systemd/system/`, `sudo systemd-analyze verify /etc/systemd/system/citmail-homolog-*.service` (sem erro), `sudo systemctl daemon-reload` e `sudo systemctl enable citmail-homolog-api.service citmail-homolog-worker.service`. Não iniciar ainda: o `current` só existe depois da 1ª implantação.
15. **DNS.** Registro de `apihomol.citmail.com.br` apontando para `<host-da-vps>`; esperar a propagação (`dig +short apihomol.citmail.com.br` = endereço da VPS) antes do item 16, senão o Caddy não consegue emitir o certificado.
16. **Caddy.** Copiar `api/deploy/comum/cabecalhos.caddy` para `/etc/caddy/` e acrescentar `import cabecalhos.caddy` **uma única vez**, no topo de `/etc/caddy/Caddyfile` (antes de qualquer bloco; import duplicado derruba o Caddy, e o ambiente de produção usa o mesmo arquivo global). Acrescentar o bloco de `api/deploy/homologacao/Caddyfile` (com `import csp_api`) e, no bloco real de `novo.citmail.com.br`, a linha `import csp_site https://apihomol.citmail.com.br`; `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` = 0; `sudo systemctl reload caddy`. Sem `tls internal`: o certificado é do Let's Encrypt. Exigir Caddy **>= 2.7** (`caddy version`): em versão anterior o `validate` passa, mas o cabeçalho sai com `{args[0]}` literal, sem a origem da API.
17. **Ligar a implantação (por último).** Criar a variable `API_HOMOLOG_HABILITADA=true` no environment `homologacao` (Settings → Environments → homologacao → Variables) e, em seguida, rodar "Run workflow" na `develop` e acompanhar a 1ª implantação. É o último item: antes dele, o job `publicar-api` entra no environment, pula todos os steps de envio, implantação e smoke, escreve no resumo da execução que a publicação da API está desligada e termina verde (a variable é do environment, por isso fica no `if:` de cada step, não no do job). O job sempre entra no environment e registra um deployment, mesmo com a API desligada. Se a execução falhar, apagar a variable (ou pôr `false`) até corrigir.

### Checklist dos itens [roteiro]

- [ ] Item 0: servidor web atual identificado e convivência com o Caddy decidida.
- [ ] Versões registradas (Node ≥ 20.19 em `/usr/bin/node`, `npm --version` ≥ 7 pelo usuário de deploy em ssh não interativo, PostgreSQL 17, Redis ≥ 6.2, systemd ≥ 245); porta 3100 livre.
- [ ] Arquivos de `api/deploy/` obtidos do sha da `develop` a implantar (item 8).
- [ ] `stat -c '%a %U' /etc/citmail-homolog/*.env` = `600 citmail-homolog`.
- [ ] `id <usuario-de-deploy>` sem `sudo`, `adm` e `wheel`; `sudo -l -U <usuario-de-deploy>` só com as 3 linhas; `visudo -cf` = 0.
- [ ] `systemd-analyze verify` das duas unidades sem erro; depois da 1ª implantação, `systemctl is-active citmail-homolog-api.service citmail-homolog-worker.service` = `active` duas vezes.
- [ ] Depois da 1ª implantação, `sudo -u citmail-homolog test -r /srv/citmail-homolog/current/node_modules/node-pg-migrate/package.json` = 0 (release legível pelo usuário de serviço).
- [ ] `journalctl --namespace=citmail-homolog -u citmail-homolog-api -n 5` mostra o log da API.
- [ ] `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` = 0.
- [ ] CSP por cabeçalho (CIT-94): `caddy version` >= 2.7; `curl -sI https://novo.citmail.com.br/painel.html` e `curl -sI https://apihomol.citmail.com.br/api/health` com `content-security-policy` igual ao do snippet (`frame-ancestors 'none'` presente), `https://apihomol.citmail.com.br` no `connect-src` do site e nenhum `{args` em nenhum cabeçalho; `/checkout.html` (e `/checkout`) com `https://viacep.com.br` no `connect-src`; o CSP presente também em `curl -sI https://novo.citmail.com.br/nao-existe` (404), e um só cabeçalho `content-security-policy` por resposta.
- [ ] `curl -vI https://apihomol.citmail.com.br/api/health` com certificado Let's Encrypt válido para o host.
- [ ] Proxy sobrescreve o IP: `curl -s -o /dev/null -w '%{http_code}' -H 'X-Forwarded-For: 203.0.113.9' https://apihomol.citmail.com.br/api/x-forwarded-for-teste` = `404`, e a linha `request completed` dessa rota em `journalctl --namespace=citmail-homolog` tem `remoteAddress` = IP real de quem chamou, não `203.0.113.9` (o health não serve para isso: não aparece no log de acesso).
- [ ] 1ª execução por "Run workflow" verde (jobs `publicar-api` e `smoke` do site na mesma execução).
- [ ] Telegram próprio da homologação.
- [ ] Backup (CIT-95): `lsblk -o NAME,TYPE,PKNAME,MOUNTPOINT` e `df` mostram para `<diretorio-de-backup>` um **disco físico distinto** do que guarda o `data_directory` (outro disco pai em `PKNAME`; outra partição ou volume lógico do mesmo disco não vale); sem ele, o timer fica desligado e o item vira pendência (wiki `pendencias-validacao-2`).
- [ ] Backup: diretório `<diretorio-de-backup>` com `stat -c '%a %U'` = `700 postgres`; `backup.sh` e `restaurar.sh` (de `api/deploy/comum/`) em `/usr/local/lib/citmail-homolog/` (`backup` e `restaurar`, dono root, `755`); `/etc/citmail-homolog/alerta.env` com `600 root root` e só os nomes `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` e `NODE_ENV` (CIT-490); as 3 unidades de backup com os placeholders preenchidos; `systemd-analyze verify` sem erro; `systemctl enable --now citmail-homolog-backup.timer`.
- [ ] Backup: `systemctl start citmail-homolog-backup.service` gera um arquivo `600` em `<diretorio-de-backup>`.
- [ ] Backup, alerta forçado: `chmod 755` no diretório, nova execução manual falha com código 4 e o alerta chega ao Telegram da homologação; depois `chmod 700` de volta.
- [ ] Backup, ensaio de restauração num banco descartável, com as contagens de tabelas anotadas na história.

## Backup e restauração

Backup diário do banco da homologação (CIT-95; ADR 0006), no recorte do MVP: o dump fica num disco diferente do disco do banco, com acesso restrito. Cópia fora da VPS e criptografia com `age` seguem pendentes (issue #411, que bloqueia a venda e o painel em produção, não a publicação da API em 2026-12-18).

- **Arquivos.** `api/deploy/comum/backup.sh` e `restaurar.sh` (os mesmos da produção, CIT-411), instalados em `/usr/local/lib/citmail-homolog/` como `backup` e `restaurar` (dono root, `755`), e as unidades `citmail-homolog-backup.service`, `citmail-homolog-backup.timer` e `citmail-homolog-backup-alerta.service` em `/etc/systemd/system/`. Preencher `<banco>` e `<diretorio-de-backup>` (o mesmo valor em `Environment=`, `ReadWritePaths=` e `InaccessiblePaths=`). O timer roda às 03:30 de São Paulo, com até 15 min de atraso aleatório.
- **Ambiente do alerta (CIT-490).** A unidade de alerta lê só `/etc/citmail-homolog/alerta.env` (`600 root root`, como o `app.env` da produção: o systemd lê o arquivo como root, e o processo recebe só as três variáveis; ele deixa de receber os segredos da API no próprio ambiente, mas roda com o mesmo usuário `citmail-homolog` da API e do worker, e o isolamento por usuário próprio fica como acompanhamento), com `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` e `NODE_ENV` copiados do `app.env`, que fica inacessível a ela (`InaccessiblePaths=`). Criar **antes** de instalar ou reinstalar a unidade de alerta (sem o arquivo, ela não sobe e a falha do backup fica sem aviso). A cópia não mostra nenhum valor; a conferência lista só os nomes:
  ```sh
  sudo install -m 600 -o root -g root /dev/null /etc/citmail-homolog/alerta.env
  sudo grep -E '^(TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|NODE_ENV)=' /etc/citmail-homolog/app.env | sudo tee /etc/citmail-homolog/alerta.env >/dev/null
  sudo grep -oE '^[A-Z_]+=' /etc/citmail-homolog/alerta.env
  sudo stat -c '%a %U %G' /etc/citmail-homolog/alerta.env
  ```
  Esperado: os três nomes (`TELEGRAM_BOT_TOKEN=`, `TELEGRAM_CHAT_ID=`, `NODE_ENV=`) e `600 root root`. Nome faltando: ele falta no `app.env` (itens 10 e 11); corrigir lá e repetir o `grep ... | tee`, que sobrescreve mantendo dono e modo. Depois, reinstalar a unidade de alerta do repositório (com `<diretorio-de-backup>` preenchido; `grep -l '<[a-z-]*>'` na cópia local, esperado sem saída), `systemd-analyze verify`, `daemon-reload` e o alerta forçado do checklist. **Rotação do token ou do chat do Telegram:** o valor agora fica em dois arquivos; trocar no `app.env` (e reiniciar o worker) e repetir a cópia para o `alerta.env`. Trocar só o `app.env` deixa o alerta de backup com o token antigo. **Volta atrás:** reinstalar a unidade de alerta da versão anterior (com `EnvironmentFile=/etc/citmail-homolog/app.env` e sem o `app.env` em `InaccessiblePaths=`), `daemon-reload`, e só então `sudo rm /etc/citmail-homolog/alerta.env`.
- **Onde ficam.** `<diretorio-de-backup>/citmail-<banco>-AAAA-MM-DDTHHMMSSZ.dump` (UTC, modo `600`, diretório `700 postgres`, nunca link simbólico). O mais recente deste banco: `ls <diretorio-de-backup>/citmail-<banco>-*.dump | sort | tail -n 1` (o filtro `citmail-<banco>-*.dump` deixa de fora `.parcial` e arquivos alheios). Retenção: apaga os de data anterior a 30 dias, mas os 7 mais recentes ficam sempre, qualquer que seja a idade (relógio errado ou backups parados não esvaziam o diretório). Cada dump só vira arquivo depois de lido inteiro e de conter a tabela `pgmigrations`; no início de cada execução o script apaga os `.parcial` deste banco que uma execução morta deixou.
- **Falha e acompanhamento.** A unidade `OnFailure=` (`citmail-homolog-backup-alerta.service`, que espera `network-online.target` e tenta de novo até 5 vezes em 10 min) roda `src/cli/alerta-backup.js` como `citmail-homolog` e manda ao Telegram `Backup do banco falhou: unidade=citmail-homolog-backup.service`, sem dado pessoal. Desde a CIT-411, o texto vem de `Environment=CITMAIL_BACKUP_UNIDADE=citmail-homolog-backup.service` na unidade de alerta: reinstalar a unidade do repositório (`daemon-reload`); sem a linha, como o `alerta.env` tem `NODE_ENV=production` (copiado do `app.env`), o alerta sai com `unidade=-`. **Depois de implantar a 1.2.1 (CIT-491), testar o alerta** (`sudo systemctl start citmail-homolog-backup-alerta.service`, mensagem no Telegram): antes dela, o `ExecStart=` chamava a CLI pelo caminho absoluto via o link `current`, a CLI saía com 0 sem executar e o alerta nunca chegava. O código novo já corrige a unidade antiga; reinstalar também a unidade de alerta do repositório (`daemon-reload`), cujo `ExecStart=` é relativo ao `WorkingDirectory=`, evita depender dessa correção. A unidade do repositório já lê o `alerta.env` (CIT-490): criá-lo antes, como no item "Ambiente do alerta"; a reinstalação desse item já traz o `ExecStart=` novo. Códigos do `backup.sh`: 2 configuração, 3 backup no mesmo disco do banco, 4 diretório sem modo `700`, de outro dono ou link simbólico, 6 dump sem `pgmigrations`, 7 espaço livre menor que o dobro do dump mais recente (CIT-411; a homologação não tem piso fixo, `CITMAIL_BACKUP_LIVRE_MB`). O log de cada execução e do alerta está em `sudo journalctl --namespace=citmail-homolog -u citmail-homolog-backup -u citmail-homolog-backup-alerta`. **Timer desligado ou que nunca disparou não gera alerta** (só falha de execução gera; alerta de "nenhum backup recente" fica com a E2-H11). Enquanto isso, conferir toda semana: `systemctl list-timers citmail-homolog-backup.timer` (com próxima execução) e a data do último dump (comando acima), que não pode ter mais de 2 dias.
- **Cluster novo.** Antes de restaurar, recriar os papéis do item 6 do roteiro: `<login-migracao>`, `<banco>_aplicacao` (NOLOGIN), `<login-app>` e o `GRANT`. O mesmo item já cria o `<banco>` vazio, com dono `<login-migracao>`: por isso, em cluster novo, **pular os passos 2, 3 e 5** da restauração real (não há banco a renomear, a criar nem a comparar). O dump referencia só `<banco>_aplicacao` (os `GRANT` das tabelas). `<banco>_retencao` não é criado pelas migrações nem aparece em `GRANT` do dump (só pelo nome, dentro de uma função da auditoria): não é pré-requisito da restauração.
- **Quem faz o quê.** `sudo` (usuário de administração) para `systemctl`; `postgres` (`sudo -u postgres`) para `psql`, `createdb` e `restaurar`, que lê os dumps (`700 postgres`); `citmail-homolog` para o `migrar`. A restauração conecta ao PostgreSQL como `<login-migracao>`, **nunca** como superusuário (um `CHECK` com função do dono do schema executa durante o `COPY`): `PGUSER=<login-migracao>`, `PGHOST=127.0.0.1` e a senha num arquivo `PGPASSFILE` com modo `600` (formato `127.0.0.1:<porta-do-postgres>:*:<login-migracao>:<senha-migracao>`; o `*` serve ao banco real e ao do ensaio, e a porta costuma ser 5432: conferir com `SHOW port`; se for outra, definir também `PGPORT`), criado com um editor e apagado depois; **a senha nunca vai na linha de comando**. O `restaurar` recusa `PGUSER` superusuário (código 6), banco `postgres`, `template0` e `template1` (código 2) e destino que já tenha tabelas (código 5). Usa `pg_restore --no-owner`: os objetos ficam do `<login-migracao>`, e os `GRANT` ao `<banco>_aplicacao` voltam. Se alguma extensão ou função futura exigir mais privilégio, **parar e decidir com o responsável**; não trocar para superusuário.
- **Restauração real, com o mesmo nome de banco.** Em ordem:
  1. Como administração: parar o timer e as duas unidades, para nenhum dump novo nem escrita entrar no meio: `sudo systemctl stop citmail-homolog-backup.timer citmail-homolog-api.service citmail-homolog-worker.service`. Com tudo parado e **antes do passo 2**, listar as exclusões de dados executadas depois do dump: item 1 de [Restaurar backup e pedidos de exclusão](#restaurar-backup-e-pedidos-de-exclusão-roteiro).
  2. Como `postgres`: `psql -c 'ALTER DATABASE <banco> RENAME TO <banco>_quebrado_<AAAAMMDD>;'` (sem conexões abertas).
  3. Como `postgres`: `createdb -O <login-migracao> <banco>`.
  4. Como `postgres`: `PGUSER=<login-migracao> PGHOST=127.0.0.1 PGPASSFILE=<arquivo-pgpass> /usr/local/lib/citmail-homolog/restaurar <diretorio-de-backup>/<arquivo> <banco>` (o `<arquivo>` é o dump mais recente, escolhido pelo comando acima, ou um anterior ao defeito).
  5. Conferir as contagens com a consulta do ensaio abaixo, nos dois bancos. Os números **não** são iguais: o banco novo tem o que existia no dump, e o `<banco>_quebrado_<AAAAMMDD>` tem também o que entrou depois; a diferença é o que se perdeu e precisa ser avisado.
  6. Como `citmail-homolog`, com o sha do release em uso, aplicar as migrações que o dump ainda não tinha, **antes** de religar a API: `sudo -u citmail-homolog /usr/local/lib/citmail-homolog/migrar "$(basename "$(readlink -f /srv/citmail-homolog/current)")"`.
  7. Reaplicar e conferir as exclusões listadas no passo 1 (itens 3 a 5 da mesma seção), ainda com a API e o worker parados. Sem concluir este passo, **não religar**.
  8. Religar: `sudo systemctl start citmail-homolog-api.service citmail-homolog-worker.service citmail-homolog-backup.timer`.
  9. Conferir `curl -fsS http://127.0.0.1:3100/api/health` e, depois de 2 dias no máximo, um dump novo. Apagar o banco antigo no prazo de 7 dias, como `postgres`: `dropdb <banco>_quebrado_<AAAAMMDD>` (ele guarda dados de clientes; não deixar para sempre).
- **Exclusões feitas depois do dump (LGPD).** Restaurar traz de volta dados que o titular já pediu para apagar. Por isso, a cada exclusão executada a equipe anota, **fora do banco** (arquivo de texto ou planilha da equipe, sem copiar para PR ou Taiga), só: protocolo (`EXC-AAAAMMDD-XXXXXXXX`), id da conta e data da execução. Com esse registro e a consulta ao banco antigo, reaplicar as exclusões **antes** de religar a API e o worker: [Restaurar backup e pedidos de exclusão](#restaurar-backup-e-pedidos-de-exclusão-roteiro). Pedido que o dump trouxe como `aprovada` também é reaplicado ali, sem esperar a varredura do worker. No fim, `npm run exclusao -- listar` não pode mais mostrar nenhum dos protocolos reaplicados. **Pendência:** o registro externo ainda não tem dono nem local definidos; o responsável define.
- **Ensaio em banco descartável.** Como `postgres`, com `createdb -O <login-migracao> ensaio_restauracao`, o mesmo `restaurar` do passo 4 (com `ensaio_restauracao` no lugar de `<banco>`) e a consulta de conferência, rodada em cada banco:
  ```sql
  SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I', table_name), false, true, '')))[1]::text AS linhas
  FROM information_schema.tables
  WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
  ORDER BY table_name;
  ```
  Depois, `dropdb ensaio_restauracao`. Repetir o ensaio mensalmente.
- **Tempo de recuperação.** A duração de uma restauração com dados de teste aparece no log da spec `CIT-95 CA7` (`api/test/backup-restauracao.test.js`, que roda no CI a cada PR). O RTO de referência é de 4 h; não há medição formal.

## Webhook do Asaas: eventos inscritos (CIT-481) [roteiro]

Com `WEBHOOK_ASAAS_HABILITADO=true`, o webhook cadastrado no Asaas (no sandbox, para a homologação) precisa estar inscrito em todos os eventos de cobrança (`PAYMENT_*`), inclusive os de estorno e contestação:

- `PAYMENT_REFUNDED`, `PAYMENT_PARTIALLY_REFUNDED`, `PAYMENT_REFUND_IN_PROGRESS`, `PAYMENT_REFUND_DENIED`;
- `PAYMENT_CHARGEBACK_REQUESTED`, `PAYMENT_CHARGEBACK_DISPUTE`, `PAYMENT_AWAITING_CHARGEBACK_REVERSAL`;
- `PAYMENT_RECEIVED_IN_CASH_UNDONE`.

Sem eles, o pedido estornado não é retido e a conta é criada, sem aviso. Conferir a inscrição na tela do Asaas, estornar no sandbox um pagamento de pedido ainda sem conta e esperar o alerta `pedido_retido_estorno` no Telegram.

## Cupom de desconto (CIT-100)

Nenhum código real, host ou chave neste documento, em PR ou no Taiga. Ordem: confirmar a P13, cadastrar o cupom, ligar a flag.

### [roteiro] CIT-100: confirmar P13 no sandbox

Com a chave do **sandbox** do Asaas, lida do gerenciador de senhas (nunca colada em log):

1. Criar um cliente fictício e uma assinatura mensal de R$ 16,46 (`POST /subscriptions`, `value: 16.46`, `billingType: UNDEFINED`, `nextDueDate` em +3 dias).
2. **Logo em seguida, sem pausa** (é o que a API faz): `GET /subscriptions/{id}/payments`. Anotar se a cobrança já aparece ou quantos segundos leva; a API espera até cerca de 7,5 s e, sem ela, desfaz o pedido.
3. Assim que a cobrança aparecer, mudar o valor: `PUT /subscriptions/{id}` com `{ "value": 20.00, "updatePendingPayments": false }`.
4. Conferir **todas** as cobranças em `GET /subscriptions/{id}/payments?limit=100`: uma só, com o mesmo id do passo 2 e R$ 16,46. `GET /subscriptions/{id}` mostra R$ 20,00. Repetir a consulta depois de 10 minutos.
5. Conferir a 2ª fatura: quando o Asaas a gerar (pagar a 1ª no sandbox ou usar vencimento próximo, para adiantar), ela sai em **R$ 20,00** e a 1ª continua em R$ 16,46. Sem ver a 2ª fatura, a P13 não está confirmada.
6. Repetir os passos 1 a 4 com uma assinatura anual.
7. Remover as assinaturas e o cliente de teste.
8. Registrar o resultado na wiki `pendencias-validacao-2`, sem host nem chave.

Resultado diferente: a flag fica desligada e a alternativa (criar com o valor cheio e editar a 1ª cobrança) vira issue.

### [roteiro] Cadastrar cupom

Com a migração `1797200000000_cupom` aplicada (`npm run migrar`), no `psql` com o papel de migração (o da aplicação só lê a tabela). O código tem de 8 a 32 caracteres (a tabela recusa menos), difíceis de adivinhar, só com `A-Z`, `0-9`, `_` e `-`. Nunca com nome, documento ou outro dado de uma pessoa: a anonimização (CIT-382) não altera a tabela `cupom`. `valor` é o percentual (1 a 90) ou os centavos (`fixo`); `valido_ate` e `limite_usos` nulos significam sem validade e sem limite.

```sql
INSERT INTO cupom (codigo, tipo, valor, valido_ate, limite_usos)
VALUES ('EXEMPLO-FICTICIO', 'percentual', 30, '2027-01-31 23:59:59-03', 100);

-- Desativar (passa a responder como inexistente)
UPDATE cupom SET ativo = false WHERE codigo = 'EXEMPLO-FICTICIO';

-- Usos que contam no limite (pedido não pago há mais de 7 dias não conta)
SELECT c.codigo, c.limite_usos, count(p.id) AS usos
  FROM cupom c
  LEFT JOIN pedido p ON p.cupom_id = c.id AND p.estado NOT IN ('falhou_na_criacao', 'expirado')
   AND NOT (p.estado = 'aguardando_pagamento' AND p.criado_em < now() - interval '7 days')
 GROUP BY c.id ORDER BY c.codigo;
```

O cadastro por SQL não passa pela auditoria. Para **cada** cupom, registrar na wiki `pendencias-validacao-2`, sem o código inteiro (só os 3 primeiros caracteres): quem cadastrou, data, `tipo`, `valor`, validade e limite, e quem conferiu. A conferência é de uma **segunda pessoa**, que lê a linha gravada (`SELECT tipo, valor, valido_ate, limite_usos, ativo FROM cupom WHERE codigo = ...`) antes da divulgação: em `fixo`, o `valor` é em centavos (R$ 5,00 = `500`).

Não mudar `tipo` nem `valor` de um cupom em uso: desativar e criar outro.

### [roteiro] Ligar o cupom

1. Só com a P13 confirmada: pôr `CUPOM_P13_CONFIRMADA=true` e `CUPOM_HABILITADO=true` nos arquivos de ambiente da API **e** do worker (`chmod 600`) e reiniciar os dois.
2. Conferir no log do worker a linha `varredura da criação abandonada iniciada`.
3. Checklist, antes de divulgar qualquer código:
   - [ ] P13 confirmada, com a 2ª fatura no valor cheio.
   - [ ] **Worker** com `CUPOM_HABILITADO=true` (não só a API) e a linha do passo 2 no log.
   - [ ] `EXPIRACAO_HABILITADA=true` no worker e a linha `expiração dos pedidos iniciada` no log: sem ela, o pedido não pago nunca libera o uso do cliente, e um cupom com limite pode passar dele quando um pedido antigo é pago.
   - [ ] Cada cupom com o registro de quem cadastrou e o valor conferido por uma segunda pessoa.
4. Para desligar: `CUPOM_HABILITADO=false` nos dois, depois de conferir que `SELECT count(*) FROM pedido WHERE estado = 'criando' AND cupom_id IS NOT NULL` é 0.

Risco conhecido: se o comprador pagar a 1ª fatura entre uma queda do processo e a varredura, o webhook alerta `pedido_falhou_na_criacao` ou falha até esgotar as tentativas; conferir o pagamento no Asaas e tratar à mão.

### Criação de caixa (CIT-84) [roteiro]

Condição para ligar `CITMAIL_CAIXA_CRIAR_HABILITADO` (além das duas da emenda do [ADR 0014](adr/0014-criacao-do-pedido-no-asaas.md)), com o Asaas em sandbox:

- [ ] Licenças livres na revenda, em cada tamanho a testar.
- [ ] Criar uma caixa com conta já paga (a prévia diz "Já incluída na sua assinatura"): o valor no Asaas não muda.
- [ ] Criar outra acima das contas pagas: o valor novo no Asaas é o da prévia.
- [ ] Definir a senha das duas pelo painel e entrar no webmail.
- [ ] Com a chave do Asaas inválida no worker, pedir uma caixa: nenhuma caixa na Skymail, alerta `caixa_operacao` no Telegram. Restaurar a chave.
- [ ] Zero operações abertas (consulta em `api/README.md`, "Caixas adicionais").

### Exclusão de caixa (CIT-85) [roteiro]

Condição para ligar `CITMAIL_CAIXA_EXCLUIR_HABILITADO`, com o Asaas em sandbox e só em caixas de teste (a exclusão não tem volta). A flag é independente da de criar, mas a homologação roda com `NODE_ENV=production`: com as duas ligadas, a API só sobe com `CITMAIL_CAIXA_COBRANCA_CONFIRMADA=true`. Na homologação, ela pode ser ligada para o ensaio; em produção, só depois de o responsável definir a regra de cobrança ([ADR 0014](adr/0014-criacao-do-pedido-no-asaas.md)).

- [ ] Anotar as licenças em uso na revenda (o `emUso` de `consultarLicenca`) e o valor da assinatura no Asaas.
- [ ] Excluir uma caixa de teste criada no roteiro da CIT-84: ela mostra "Excluindo…" e some da lista.
- [ ] O titular recebeu o e-mail com o endereço da caixa, a data e o contato do suporte.
- [ ] As licenças em uso caíram 1, o valor no Asaas é o da prévia e o endereço não está na lixeira da Skymail. **Se a licença não for liberada, a flag fica desligada.**
- [ ] Com 2 contas de 5 GB pagas, tentar excluir a adicional: o diálogo mostra só "É preciso manter ao menos 2 contas de 5 GB.".
- [ ] `contato@` não tem o botão "Excluir".
- [ ] Com a chave do Asaas inválida no worker, pedir uma exclusão: a caixa continua na Skymail e recebe mensagens. Restaurar a chave: a exclusão conclui sozinha.
- [ ] Zero operações abertas.

## Runbook

O job `publicar-api` mostra só as linhas `etapa: ...` e `resultado: <código>` (o Actions do repositório é público). O detalhe de cada etapa (saída do `npm`, do `node-pg-migrate`, do `systemctl` e do `curl`) fica na VPS, em `implantacoes/<sha>-<run_id>.log` (`/srv/citmail-homolog/implantacoes/`), legível só pelo usuário de deploy. Não copiar esse log para PR, Taiga ou issue sem antes tirar dados da VPS.

| Código | Significado | O que fazer |
|---|---|---|
| 0 | Implantado e verificado | — |
| 2 | Argumento inválido ou envio inexistente | Conferir o rsync do job; rodar de novo por "Run workflow". |
| 3 | Wrapper instalado difere de `deploy/homologacao/migrar.sh` do release | Reinstalar o wrapper (item 12 do roteiro) a partir do commit implantado; rodar de novo. Ao republicar um sha antigo cujo `migrar.sh` difere do wrapper instalado, o código 3 é esperado: não rebaixar o wrapper; usar o Rollback manual para voltar a esse release. |
| 4 | `npm ci` falhou | Ver o log (registro npm fora, disco cheio); rodar de novo. `current` não mudou. |
| 5 | Migração falhou | Ver o log; corrigir a migração num PR. `current` não mudou e nenhum serviço foi reiniciado. |
| 6 | Restart falhou | `current` já aponta para o release novo: ver Rollback. |
| 7 | Health local sem `"status":"ok"` e `"banco":"ok"` após as tentativas | `current` já aponta para o release novo: ver Rollback. |
| 8 | Worker não ficou `active` | `current` já aponta para o release novo: ver Rollback. |

## Rollback

Manual, pelo usuário de deploy na VPS, para o release anterior (o `implantar.sh` mantém os 5 mais recentes, o atual e o anterior). O anterior sai do log da implantação que falhou (linha `anterior: <sha>`, ou `anterior: nenhum` no 1º deploy) ou da lista dos releases pelo marcador `.implantado-em` (data da última implantação bem-sucedida; não usar `ls -t`, que reflete a data do envio e de cópias, não a da implantação):

```sh
cd /srv/citmail-homolog
grep '^anterior: ' implantacoes/<sha>-<run_id>.log
for m in releases/*/.implantado-em; do printf '%s %s\n' "$(cat "$m")" "$(basename "$(dirname "$m")")"; done | sort -rn
readlink current                                  # o atual; <sha-anterior> = linha `anterior:` do log da 1ª execução que falhou; na falta dela, o release com o marcador .implantado-em mais recente diferente do alvo de current
ln -sfn releases/<sha-anterior> .current-rollback && mv -T .current-rollback current
sudo -n /usr/bin/systemctl restart citmail-homolog-api.service
sudo -n /usr/bin/systemctl restart citmail-homolog-worker.service
curl -fsS http://127.0.0.1:3100/api/health
systemctl is-active citmail-homolog-worker.service
```

- **A migração não volta sozinha.** As migrações seguem expandir e contrair (*expand/contract*): a versão anterior do código precisa funcionar com o schema novo. Migração destrutiva quebra o rollback e precisa ser dividida em duas entregas.
- `npm run migrar:reverter` (`node-pg-migrate down`) só manual e só com decisão explícita, com o login de migração: `cd /srv/citmail-homolog/current && sudo -u citmail-homolog /usr/bin/node --env-file=/etc/citmail-homolog/migracao.env node_modules/node-pg-migrate/bin/node-pg-migrate.js down -m migrations` (fora do sudoers do deploy: exige um administrador).
- Depois do rollback, a próxima implantação da `develop` com o código corrigido segue normal.

### Restaurar backup e pedidos de exclusão [roteiro]

Restaurar um dump (cópia do banco) anterior a uma anonimização traz de volta os dados pessoais de quem já teve a exclusão executada (CIT-382, ADR 0013). Depois de restaurar e **antes de religar a API e o worker**, rodar de novo a anonimização. Manual, com `<login-migracao>` no `psql`; a lista tem só ids e protocolos, mas não vai para PR, Taiga nem issue.

1. **Listar, no banco atual, antes de restaurar por cima dele**, o que foi executado depois da data do dump, e guardar a saída na VPS (arquivo `600`):
   ```sql
   SELECT s.protocolo, s.conta_titular_id, s.cliente_id, s.solicitado_em, s.decidido_em, s.decidido_por, c.anonimizado_em
     FROM solicitacao_exclusao s JOIN cliente c ON c.id = s.cliente_id
    WHERE s.estado = 'executada' AND c.anonimizado_em >= '<data-do-dump>' ORDER BY c.anonimizado_em;
   ```
   Banco atual perdido: os protocolos estão no journald do worker (`dados do titular anonimizados`), com retenção de até 30 dias.
2. **Restaurar** o dump e aplicar as migrações pendentes.
3. **Repor a solicitação** de cada linha da lista, conforme o que o dump trouxe:
   - `aprovada`: nada a fazer;
   - `aberta`: `UPDATE solicitacao_exclusao SET estado = 'aprovada', decidido_em = '<decidido_em>', decidido_por = '<decidido_por>' WHERE protocolo = '<protocolo>';` (o trigger só aceita a data passada para o dono da função, que é `<login-migracao>`; ele grava de novo a auditoria e o alerta da aprovação);
   - ausente: `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, solicitado_em, estado, decidido_em, decidido_por) VALUES (...)`, com os valores da lista e `estado = 'aprovada'`.
4. **Executar:** `SELECT protocolo, public.anonimizar_cliente(id) FROM solicitacao_exclusao WHERE protocolo IN (...);`. Todas devem devolver `executada`. `bloqueada`, `pedido_parado` ou `fora_do_prazo` (o cancelamento ou o pedido voltou a um estado anterior no dump): não religar antes de resolver com o responsável.
5. **Conferir:** a consulta do item 1 devolve os mesmos protocolos. Encerrar as sessões se o Redis não foi recriado: a API já recusa a sessão de conta sem data de senha.

### Primeiro deploy

Na 1ª implantação não há `current` nem release anterior: **não há rollback**. Por isso ela é feita por "Run workflow", acompanhada (item 17 do roteiro). Se falhar, os serviços ficam parados ou em falha até a correção; a homologação não tem usuário real.

### Timeout no meio da implantação

O job tem `timeout-minutes: 10`. Se ele estourar, a sessão SSH cai e o `implantar.sh` pode morrer no meio. Estados possíveis (o log em `implantacoes/` mostra a última etapa):

- **Antes da troca de `current`** (`npm ci` ou migração): nada mudou para os serviços. Cada arquivo de migração do `node-pg-migrate` roda numa transação. Rodar de novo por "Run workflow": o release do sha já existe e não é o `current`, então o script refaz `npm ci` e a migração nele.
- **Depois da troca e antes do fim do restart:** rodar de novo por "Run workflow": o release já é o `current`, então o script só reinicia as duas unidades e verifica health e worker.
- O envio da execução interrompida (`releases/.envio-<sha>-<run_id>`) é removido na próxima implantação que tiver sucesso (toda implantação bem-sucedida remove os `.envio-*` órfãos, inclusive quando o sha já é o `current` e no 1º deploy).

### Release sem marcador

Um release cujo `npm ci` (código 4), wrapper (código 3) ou migração (código 5) falhou fica em `releases/<sha>/` sem `.implantado-em`, e a poda nunca remove release sem marcador. Se o sha não for mais implantado, o usuário de deploy o remove à mão, conferindo antes que não é o `current`:

```sh
cd /srv/citmail-homolog
readlink current                                   # não pode ser releases/<sha>
test -e releases/<sha>/.implantado-em || rm -rf -- releases/<sha>
```

Se o sha for implantado de novo (republicar), o script reaproveita o release, refaz `npm ci` e a migração e grava o marcador no sucesso.
