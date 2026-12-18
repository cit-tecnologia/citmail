# 0006. Execução na VPS, proxy reverso com HTTPS e backup

Status: aceito
Data: 2026-09-25

## Contexto

Decidido pelo responsável em 2026-09-25: API e PostgreSQL na mesma VPS da CIT (`<host-da-vps>`), com o backup fora dela. Falta decidir como os processos rodam, como o HTTPS é servido e como o backup é feito. O SLA é 99,5% de disponibilidade mensal (briefing 6.4), e uma única VPS concentra API, banco e — pela decisão do ADR 0005 — também o Redis.

**Placeholders obrigatórios:** este ADR e qualquer outro documento em `docs/` nunca citam host, IP, porta ou usuário reais da VPS. Usar sempre `<host-da-vps>`, `<porta-ssh>`, `<usuario-de-deploy>`, `<usuario-de-servico>` (ver regra em `docs/adr/README.md`).

## Opções consideradas

### Opção 1: Processos `systemd` + Caddy
API e workers da fila como serviços `systemd`, rodando com usuário próprio sem login; proxy reverso Caddy na frente, com HTTPS automático via Let's Encrypt.

### Opção 2: Docker Compose
API, banco, Redis e proxy como contêineres orquestrados por `docker-compose.yml` na VPS.

### Opção 3: PM2 + Nginx + certbot
Processos Node.js gerenciados pelo PM2, atrás de Nginx com certificado emitido e renovado pelo certbot.

## Decisão

**Decidido pelo responsável em 2026-09-25:** API e PostgreSQL na mesma VPS; backup fora dela.

**Proposto:**

1. **Processos:** serviços `systemd` (API e worker da fila; o worker sobe com `npm run worker`, CIT-56, e lê o banco para o outbox de eventos, CIT-166), com usuário de serviço próprio, sem login e sem shell (`<usuario-de-servico>`), diferente do usuário de deploy. O usuário de deploy só publica os arquivos e reinicia o serviço.
2. **Endurecimento da unidade:** `NoNewPrivileges=true`, `ProtectSystem=strict`, `PrivateTmp=true`, `WorkingDirectory` fixo e caminho absoluto no `ExecStart`.
3. **Proxy:** Caddy com HTTPS automático. A API escuta só no loopback, atrás do Caddy (o `trustProxy` do ADR 0003 confia só nele).
4. **PostgreSQL e Redis** só na interface de loopback, sem porta aberta no firewall.
5. **Redis:** uma instância para fila e sessão (ADRs 0005 e 0008), com `appendonly yes` (AOF, para não perder jobs num reinício) e `maxmemory-policy noeviction` (exigência do BullMQ: sem isso, o Redis pode descartar chaves de jobs). Com `noeviction`, memória cheia vira erro de escrita, coberto pelo alerta de infraestrutura (ADR 0011).
6. **Homologação:** se rodar na mesma VPS da produção, cada ambiente tem banco e usuário de banco próprios, Redis próprio (ou número de banco/prefixo e senha distintos), arquivo de ambiente e credenciais separados. Homologação nunca lê dados nem segredos da produção e não recebe dados reais de clientes.
7. **Backup:**
   - `pg_dump` diário, cifrado com criptografia assimétrica (ex.: `age`): a VPS só tem a chave pública; a chave privada fica fora da VPS, no gerenciador de senhas do time.
   - Envio a um armazenamento de objetos externo, com credencial só de gravação (sem leitura nem exclusão).
   - Retenção de 30 dias com bloqueio de objeto (imutabilidade) durante a retenção: nem a credencial da VPS apaga ou sobrescreve um backup.
   - Teste de restauração periódico (proposta: mensal) é critério da E2-H7.

Exemplo ilustrativo (unidade `systemd`):

```ini
[Unit]
Description=CITMail API
After=network.target postgresql.service redis-server.service

[Service]
User=<usuario-de-servico>
WorkingDirectory=/srv/citmail/api
ExecStart=/usr/bin/node /srv/citmail/api/src/index.js
EnvironmentFile=/etc/citmail/api.env
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

## Justificativa

- **`systemd` sem dependência extra:** a VPS já roda Linux com `systemd`; não é preciso instalar e manter Docker ou PM2 como camada adicional. Um serviço por processo (API, worker da fila) com `Restart=on-failure` cobre reinício automático sem orquestrador.
- **Usuário de serviço separado:** uma falha na API não dá acesso às permissões de deploy, e o usuário de deploy não lê os segredos da API. Na homologação isso não vale (revisão de 2026-12-11); na produção, vale pelo desenho A da CIT-93 (revisão de 2026-12-15).
- **Caddy com HTTPS automático:** Caddy renova certificado Let's Encrypt sozinho, sem o par certbot + configuração manual de renovação do Nginx, reduzindo um ponto de falha operacional (certificado vencido).
- **Interface local para banco e fila:** PostgreSQL e Redis expostos só no loopback eliminam a superfície de ataque de uma porta de banco aberta à internet, sem depender de regra de firewall como única proteção (defesa em profundidade, ver também ADR 0013).
- **Backup fora da VPS, cifrado e imutável:** um `pg_dump` que fica na mesma VPS não sobrevive à perda da própria VPS. Com cifra assimétrica, quem invadir a VPS não lê backups antigos; com credencial só de gravação e bloqueio de objeto, não os apaga. Docker Compose ou PM2 + Nginx resolveriam a execução, mas adicionam uma camada de orquestração ou de renovação manual de certificado sem ganho claro no porte deste projeto.

## Consequências

- **Ponto único de falha:** API, banco e fila na mesma VPS tornam essa VPS o único ponto de falha diante do SLA de 99,5% (≈ 3,6 h de indisponibilidade tolerada por mês). Aceito no MVP; mitigado por monitoramento (E2-H11) e por backup com restauração testada (E2-H7), com tempo de recuperação alvo a definir na E2-H7.
- O arquivo de ambiente (`/etc/citmail/api.env` no exemplo acima) guarda os segredos com permissão `600`, dono `<usuario-de-servico>`, nunca no repositório (regra da CIT-46).
- `ProtectSystem=strict` deixa o sistema de arquivos só leitura para o serviço; pastas que precisem de escrita entram em `ReadWritePaths`.
- Restaurar um backup exige a chave privada, que não está na VPS: o procedimento da E2-H7 documenta onde buscá-la.
- O provedor do armazenamento externo de backup é decidido na E2-H7; este ADR só fixa o tipo e as regras.
- A porta SSH, o usuário de deploy e o host da VPS ficam fora deste repositório público; documentados só no ambiente de CI (`SSH_HOST`, `SSH_PORT`, `SSH_USER` do `publicar-homologacao.yml`) e no gerenciador de segredos da equipe.

## Revisões

- 2026-09-25: criação (CIT-47).
- 2026-09-25: ajustes da revisão (CIT-47).
- 2026-09-26: aceito pelo responsável (CIT-47). Itens em "Decisões em aberto" do README e revisões previstas pela #48 continuam valendo.
- 2026-10-01: worker da fila como processo próprio, com `npm run worker` (`node src/worker.js`) como comando da futura unidade `systemd` da #57; o worker não lê banco nem CORS e encerra no SIGTERM esperando o job ativo e os alertas em curso (um segundo sinal é ignorado). A unidade do worker precisa de `TimeoutStopSec` maior que a duração máxima de um job mais alguns segundos para o alerta; senão o systemd mata o processo no meio do encerramento (CIT-56).
- 2026-11-23: o worker passa a ler o banco (publicador do outbox e consumidores de eventos, ADR 0005): `DATABASE_URL` obrigatória no worker, com o mesmo login da API (membro de `<banco>_aplicacao`, #57). Continua um único processo worker: o publicador não tem bloqueio de linha, e duas instâncias publicariam o mesmo evento em duplicidade (absorvido pelo `jobId` e pelo `evento_processado`). No encerramento, o publicador para antes dos workers (CIT-166).
- 2026-11-25: o worker passa a ler `PAINEL_HABILITADO` (CIT-71), com a mesma trava da API (recusada em produção): com ela, registra o consumidor `senha_primeiro_acesso` e o job `senha_esqueci`. **API e worker precisam do mesmo valor da flag** no ambiente; se só a API a tiver, o job `senha_esqueci` cai em "job desconhecido" no worker, é removido (`removeOnFail`) e o worker enfileira um alerta `job_esgotado` só com o id e o nome, sem o e-mail.
- 2026-12-11: homologação implantada (CIT-57; roteiro e runbook em [`docs/homologacao-api.md`](../homologacao-api.md)). Caminhos efetivos: usuário de serviço `citmail-homolog` (sistema, sem login), código em `/srv/citmail-homolog/releases/<sha>/` com o symlink `/srv/citmail-homolog/current`, unidades `citmail-homolog-api.service` (`ExecStart=/usr/bin/node /srv/citmail-homolog/current/src/servidor.js`, `TimeoutStopSec=30`) e `citmail-homolog-worker.service` (`…/src/worker.js`, `TimeoutStopSec=120`), ambas com `ProtectHome=true`, `LogNamespace=citmail-homolog` e `InaccessiblePaths=-/etc/citmail-homolog/migracao.env`; ambiente em `/etc/citmail-homolog/app.env` (API e worker, mesmo arquivo) e `/etc/citmail-homolog/migracao.env` (login dono do schema, só para o wrapper `/usr/local/lib/citmail-homolog/migrar`), ambos `600`, dono `citmail-homolog`; API em `127.0.0.1:3100` atrás do Caddy (`apihomol.citmail.com.br`, `header_up X-Forwarded-For {remote_host}`); deploy pelo job `publicar-api` com `api/deploy/homologacao/implantar.sh` e sudoers de 3 linhas (restart das duas unidades e o wrapper como `citmail-homolog`). **Fronteira de privilégio revista:** a justificativa "o usuário de deploy não lê os segredos da API" não vale como está: o wrapper root-owned só fixa qual comando o deploy roda como `citmail-homolog`, mas o código que ele executa (`package.json`, `node_modules`, `migrations/`, `src/`) é gravado pelo deploy; logo, **o deploy equivale a ler os segredos de homologação**. O que limita o dano: usuário de deploy dedicado, fora de `sudo`, `adm` e `wheel` (sem isso, a implantação não é ligada), sudoers só com as 3 linhas, homologação sem dado real de cliente nem credencial de produção. Agrava as issues #135 e #136 (registro do agravamento lá); a produção (#93) precisa de outra fronteira (ex.: artefato montado e assinado fora da VPS) antes de receber segredo real.
- 2026-12-15: backup diário da homologação implementado no recorte do MVP (CIT-95). `backup.sh` roda como `postgres` pela unidade `citmail-homolog-backup.service` (timer às 03:30 de São Paulo), com dump (`pg_dump -Fc`), conferência (`pg_restore --list`) e restauração sempre por stdin/stdout; grava `citmail-<banco>-AAAA-MM-DDTHHMMSSZ.dump` (UTC, `600`) em `<diretorio-de-backup>` (`700 postgres`), que **precisa estar em outro disco que o `data_directory`** (senão o script sai com código 3), e apaga os de mais de 30 dias pela data do nome. Falha (inclusive timeout) aciona `OnFailure=` e o alerta direto ao Telegram (ADR 0011). Restauração por `restaurar.sh` num banco vazio, testada a cada PR (`api/test/backup-restauracao.test.js`); procedimento em [`docs/homologacao-api.md`](../homologacao-api.md). RTO de referência: 4 h (sem medição formal). **Adiados, bloqueiam a produção (#93):** cópia fora da VPS com credencial só de gravação e bloqueio de objeto, cifra com `age` e a escolha do provedor (issue #411). Enquanto isso, o backup só sobrevive à perda do disco do banco, não à da VPS.
- 2026-12-15 (CIT-99): os itens adiados pela CIT-95 (issue #411) bloqueiam a **venda e o painel** em produção, e não a publicação da API em 2026-12-18, que sobe sem dado de cliente.
- 2026-12-15: produção (CIT-93; roteiro, checklist de segredos e runbook em [`docs/producao-api.md`](../producao-api.md)). **Desenho A, adotado:** o código de produção sai do GitHub, não do runner. O usuário de deploy (dedicado, diferente do da homologação) só roda `sudo -n /usr/local/lib/citmail/implantar <tag> <sha>` (sudoers de uma linha); o instalador, do dono root e cópia de `api/deploy/producao/implantar.sh` da tag, valida os argumentos (tag `vX.Y.Z` com piso `v1.1.0`, sha de 40 hexadecimais), busca a `main` e a tag de `https://github.com/cit-tecnologia/citmail.git` para `/var/lib/citmail/git`, confere que a tag resolve para o sha e que o commit é ancestral da `main`, monta o release por `git archive`, sai com o código 9 se ele mesmo difere do `implantar.sh` da tag (deriva), roda `npm ci --omit=dev --ignore-scripts` como `citmail-build` (sem acesso a `/etc/citmail`), devolve o release ao root sem escrita para grupo e outros e só então migra como `citmail`. Caminhos: `/srv/citmail/releases/<sha>/` e `/srv/citmail/current`, unidades `citmail-api.service` e `citmail-worker.service` (`LogNamespace=citmail`), API em `127.0.0.1:3200` atrás do Caddy (`api.citmail.com.br`), ambiente em `/etc/citmail/app.env` e `/etc/citmail/migracao.env`. Quem tem o secret SSH ganha só um shell sem privilégio e a reimplantação de uma tag da `main`; chave com `command=` forçado fica como follow-up. **Ponto de decisão do desenho B:** sem os testes do instalador verdes até o fim de 2026-12-16, vale o molde da homologação (rsync mais `implantar.sh` do usuário de deploy dedicado), com o Asaas e a Skymail de produção desligados e sem segredo de pagamento ou de provisionamento na VPS antes de o desenho A entrar; se adotado, registrar aqui. O dia 18 sobe sem esses segredos em qualquer dos dois.
- 2026-12-18: backup da produção (CIT-411; roteiro em [`docs/producao-api.md`](../producao-api.md), "Backup do banco"). O mesmo script da homologação, agora em `api/deploy/comum/backup.sh` (e `restaurar.sh`), roda como `postgres` pela unidade `citmail-backup.service` a cada 6 h (timer `00/6:00` de São Paulo) e grava em `/var/backups/citmail`, **no disco do próprio servidor**, que só tem um disco: `CITMAIL_BACKUP_MESMO_DISCO=permitido` desliga a recusa do código 3 e registra isso no log. Os dumps ficam `640`, legíveis pelo grupo de sistema `citmail-backup` (pasta `2750 postgres:citmail-backup`; o `.parcial` continua `600` até a conferência), do qual faz parte só o usuário do administrador do servidor, que leva a cópia para fora numa rotina dele, fora do repositório. Retenção de 30 dias com os 28 mais recentes sempre mantidos (cerca de 7 dias com o timer sozinho; backups forçados também contam). Antes de cada dump, `CITMAIL_BACKUP_LIVRE_MB=5120` exige 5 GiB livres e, em qualquer ambiente, o dobro do último dump; sem espaço, o script sai com o código 7 (novo) e alerta, em vez de encher o disco do banco. Alerta de falha pela unidade `citmail-backup-alerta.service`, com `unidade=citmail-backup.service` no texto. **Sem cifra, por decisão do responsável:** a proteção da cópia externa (acesso restrito, disco cifrado, prazo de guarda) fica com o destino. Cifra com `age`, credencial só de gravação, bloqueio de objeto e a escolha de provedor saem do escopo; os itens da decisão original sobre o backup fora da VPS valem só como recomendação. **Riscos aceitos:** (1) os dumps, com dados pessoais, ficam legíveis em claro no servidor por quem estiver no grupo e, fora dele, dependem só da proteção do destino; (2) a perda do disco ou do servidor só não perde os dados se a cópia externa estiver em dia, e o repositório não tem como conferir isso; (3) quem invadir o servidor como root, ou como o administrador do servidor, lê e pode apagar os dumps locais, e a cópia externa sem bloqueio de objeto não está imune a isso; (4) dados de titular excluído ou anonimizado continuam nos dumps até a retenção (30 dias no servidor; na cópia externa, pelo prazo de guarda do destino, que o administrador do servidor precisa definir), e toda restauração exige reaplicar as exclusões feitas depois do dump ([`docs/homologacao-api.md`](../homologacao-api.md), "Restaurar backup e pedidos de exclusão"). A homologação segue como na revisão de 2026-12-15.
