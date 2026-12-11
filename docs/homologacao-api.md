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

## Roteiro da VPS

A VPS real pode divergir deste roteiro (servidor web, caminho do `node`, nome da unidade do Redis, versões). **Toda divergência é registrada antes de prosseguir**, e o ajuste volta ao repositório (unidades, Caddyfile ou este documento) num PR.

0. **Servidor web atual.** Identificar o servidor web atual, que hoje serve `novo.citmail.com.br` na porta 443 (`ss -ltnp 'sport = :443'`). Se não for o Caddy, decidir com o responsável como os dois convivem (migrar o site para o Caddy ou pôr o bloco da API no servidor atual) antes do item 13; isso bloqueia a instalação, não o PR. Conferir também se `/var/www/novo.citmail.com.br/api-homolog/` ainda é usada: se não for, uma issue tira o filtro `P /api-homolog/` do job do site.
1. **Versões (conferir e registrar).** Node.js ≥ 20.19 em `/usr/bin/node` (`/usr/bin/node --version`; o `ExecStart` e o wrapper usam esse caminho absoluto); PostgreSQL 17 (`psql --version`); Redis ≥ 6.2 (`redis-server --version`); systemd ≥ 245 (`systemctl --version`, exigido pelo `LogNamespace`). Registrar as versões no comentário da história.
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
8. **Namespace do journald.** `sudo install -m 644 api/deploy/journald-namespace.conf /etc/systemd/journald@citmail-homolog.conf` (retenção de até 30 dias, CIT-55).
9. **Arquivos de ambiente.** A partir dos modelos de `api/deploy/homologacao/`, preencher só na VPS:
   ```sh
   sudo install -o citmail-homolog -g citmail-homolog -m 600 /dev/null /etc/citmail-homolog/app.env
   sudo install -o citmail-homolog -g citmail-homolog -m 600 /dev/null /etc/citmail-homolog/migracao.env
   sudo -e /etc/citmail-homolog/app.env        # conteúdo de app.env.modelo, com os <...> trocados
   sudo -e /etc/citmail-homolog/migracao.env   # conteúdo de migracao.env.modelo
   sudo chmod 600 /etc/citmail-homolog/*.env
   ```
   `DATABASE_URL` do `app.env` usa `<login-app>`; a do `migracao.env`, `<login-migracao>`. Sem aspas nem comentário na mesma linha. Conferir: `stat -c '%a %U' /etc/citmail-homolog/*.env` = `600 citmail-homolog`.
10. **Telegram.** `TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID` de um bot ou chat **próprio da homologação**, nunca o da equipe nem o da produção (o worker em produção não sobe sem eles).
11. **Wrapper da migração.** `sudo install -o root -g root -m 755 api/deploy/homologacao/migrar.sh /usr/local/lib/citmail-homolog/migrar`, a partir do commit da `develop` que será implantado. O `implantar.sh` confere o sha256 do wrapper com o `deploy/homologacao/migrar.sh` do release e sai com código 3 se forem diferentes.
12. **sudoers.** Com `<usuario-de-deploy>` trocado em `sudoers.modelo`:
    ```sh
    sudo visudo -cf ./citmail-homolog.sudoers
    sudo install -o root -g root -m 440 ./citmail-homolog.sudoers /etc/sudoers.d/citmail-homolog
    sudo visudo -c
    sudo -l -U <usuario-de-deploy>
    ```
    `visudo -cf` = 0, e `sudo -l -U <usuario-de-deploy>` lista só as 3 linhas do modelo (restart das duas unidades e o wrapper como `citmail-homolog`).
13. **Unidades systemd.** Copiar as duas unidades para `/etc/systemd/system/`, `sudo systemd-analyze verify /etc/systemd/system/citmail-homolog-*.service` (sem erro), `sudo systemctl daemon-reload` e `sudo systemctl enable citmail-homolog-api.service citmail-homolog-worker.service`. Não iniciar ainda: o `current` só existe depois da 1ª implantação.
14. **Caddy.** Acrescentar o bloco de `api/deploy/homologacao/Caddyfile` em `/etc/caddy/Caddyfile`; `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` = 0; `sudo systemctl reload caddy`. Sem `tls internal`: o certificado é do Let's Encrypt.
15. **DNS.** Registro de `apihomol.citmail.com.br` apontando para `<host-da-vps>`; esperar a propagação antes do reload do Caddy emitir o certificado.
16. **Ligar a implantação (por último).** Criar a variable `API_HOMOLOG_HABILITADA=true` no environment `homologacao` (Settings → Environments → homologacao → Variables) e, em seguida, rodar "Run workflow" na `develop` e acompanhar a 1ª implantação. É o último item: antes dele, o job `publicar-api` fica `skipped` e a `develop` segue verde. Se a execução falhar, apagar a variable (ou pôr `false`) até corrigir.

### Checklist dos itens [roteiro]

- [ ] Item 0: servidor web atual identificado e convivência com o Caddy decidida.
- [ ] Versões registradas (Node ≥ 20.19 em `/usr/bin/node`, PostgreSQL 17, Redis ≥ 6.2, systemd ≥ 245); porta 3100 livre.
- [ ] `stat -c '%a %U' /etc/citmail-homolog/*.env` = `600 citmail-homolog`.
- [ ] `id <usuario-de-deploy>` sem `sudo`, `adm` e `wheel`; `sudo -l -U <usuario-de-deploy>` só com as 3 linhas; `visudo -cf` = 0.
- [ ] `systemd-analyze verify` das duas unidades sem erro; depois da 1ª implantação, `systemctl is-active citmail-homolog-api.service citmail-homolog-worker.service` = `active` duas vezes.
- [ ] `journalctl --namespace=citmail-homolog -u citmail-homolog-api -n 5` mostra o log da API.
- [ ] `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` = 0.
- [ ] `curl -vI https://apihomol.citmail.com.br/api/health` com certificado Let's Encrypt válido para o host.
- [ ] Proxy sobrescreve o IP: `curl -s -o /dev/null -w '%{http_code}' -H 'X-Forwarded-For: 203.0.113.9' https://apihomol.citmail.com.br/api/x-forwarded-for-teste` = `404`, e a linha `request completed` dessa rota em `journalctl --namespace=citmail-homolog` tem `remoteAddress` = IP real de quem chamou, não `203.0.113.9` (o health não serve para isso: não aparece no log de acesso).
- [ ] 1ª execução por "Run workflow" verde (jobs `publicar-api` e `smoke` do site na mesma execução).
- [ ] Telegram próprio da homologação.

## Runbook

O job `publicar-api` mostra só as linhas `etapa: ...` e `resultado: <código>` (o Actions do repositório é público). O detalhe de cada etapa (saída do `npm`, do `node-pg-migrate`, do `systemctl` e do `curl`) fica na VPS, em `implantacoes/<sha>-<run_id>.log` (`/srv/citmail-homolog/implantacoes/`), legível só pelo usuário de deploy. Não copiar esse log para PR, Taiga ou issue sem antes tirar dados da VPS.

| Código | Significado | O que fazer |
|---|---|---|
| 0 | Implantado e verificado | — |
| 2 | Argumento inválido ou envio inexistente | Conferir o rsync do job; rodar de novo por "Run workflow". |
| 3 | Wrapper instalado difere de `deploy/homologacao/migrar.sh` do release | Reinstalar o wrapper (item 11 do roteiro) a partir do commit implantado; rodar de novo. |
| 4 | `npm ci` falhou | Ver o log (registro npm fora, disco cheio); rodar de novo. `current` não mudou. |
| 5 | Migração falhou | Ver o log; corrigir a migração num PR. `current` não mudou e nenhum serviço foi reiniciado. |
| 6 | Restart falhou | `current` já aponta para o release novo: ver Rollback. |
| 7 | Health local sem `"status":"ok"` e `"banco":"ok"` após as tentativas | `current` já aponta para o release novo: ver Rollback. |
| 8 | Worker não ficou `active` | `current` já aponta para o release novo: ver Rollback. |

## Rollback

Manual, pelo usuário de deploy na VPS, para o release anterior (o `implantar.sh` mantém os 5 mais recentes, o atual e o anterior):

```sh
cd /srv/citmail-homolog
ls -t releases/                                   # escolher o <sha-anterior>
ln -sfn releases/<sha-anterior> .current-rollback && mv -T .current-rollback current
sudo -n /usr/bin/systemctl restart citmail-homolog-api.service
sudo -n /usr/bin/systemctl restart citmail-homolog-worker.service
curl -fsS http://127.0.0.1:3100/api/health
systemctl is-active citmail-homolog-worker.service
```

- **A migração não volta sozinha.** As migrações seguem expandir e contrair (*expand/contract*): a versão anterior do código precisa funcionar com o schema novo. Migração destrutiva quebra o rollback e precisa ser dividida em duas entregas.
- `npm run migrar:reverter` (`node-pg-migrate down`) só manual e só com decisão explícita, com o login de migração: `cd /srv/citmail-homolog/current && sudo -u citmail-homolog /usr/bin/node --env-file=/etc/citmail-homolog/migracao.env node_modules/node-pg-migrate/bin/node-pg-migrate.js down -m migrations` (fora do sudoers do deploy: exige um administrador).
- Depois do rollback, a próxima implantação da `develop` com o código corrigido segue normal.

### Primeiro deploy

Na 1ª implantação não há `current` nem release anterior: **não há rollback**. Por isso ela é feita por "Run workflow", acompanhada (item 16 do roteiro). Se falhar, os serviços ficam parados ou em falha até a correção; a homologação não tem usuário real.

### Timeout no meio da implantação

O job tem `timeout-minutes: 10`. Se ele estourar, a sessão SSH cai e o `implantar.sh` pode morrer no meio. Estados possíveis (o log em `implantacoes/` mostra a última etapa):

- **Antes da troca de `current`** (`npm ci` ou migração): nada mudou para os serviços. Cada arquivo de migração do `node-pg-migrate` roda numa transação. Rodar de novo por "Run workflow": o release do sha já existe e não é o `current`, então o script refaz `npm ci` e a migração nele.
- **Depois da troca e antes do fim do restart:** rodar de novo por "Run workflow": o release já é o `current`, então o script só reinicia as duas unidades e verifica health e worker.
- O envio da execução interrompida (`releases/.envio-<sha>-<run_id>`) é removido pela poda da próxima implantação que tiver sucesso.
