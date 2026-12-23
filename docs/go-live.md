# Go-live do CITMail: roteiro de 2026-12-18 e checklist

História CIT-99. Roteiro para o responsável executar sozinho, na ordem, na sexta-feira, 2026-12-18. Nenhum agente acessa a VPS, o DNS, o environment `producao` nem a produção.

**O que entra no ar em 18/12:** a API de produção, com venda, painel e provisionamento desligados, e, se a substituição do site atual estiver confirmada, o site em modo local (sem falar com a API). **Nenhuma venda abre nesse dia.**

Os comandos que já têm roteiro próprio ficam lá; aqui estão a ordem, as conferências e as voltas atrás. Se houver diferença de ordem entre os documentos, em 18/12 vale este.

| Nome usado aqui | Documento |
|---|---|
| **roteiro da API** | `docs/producao-api.md` |
| **roteiro do site** | `docs/producao-site.md` |
| **roteiro da homologação** | `docs/homologacao-api.md` |
| **roteiro do painel** | `docs/producao-painel.md` |
| **roteiro do monitor** | `docs/monitoramento.md` |

**Marcadores.** Trocar só na hora de executar, nunca no repositório, em PR ou no Taiga: `<host-da-vps>`, `<ip-da-vps>`, `<ip-antigo>` (o registro A do site atual), `<porta-ssh>`, `<usuario-de-deploy-producao>`, `<usuario-de-deploy-homologacao>`, `<sha-da-tag>`. "Apex" é `citmail.com.br`, sem `www`.

## Servidor próprio da produção (revisão de 2026-12-17)

A produção ganhou um servidor novo, só dela, separado da VPS da homologação (CIT-488). Este roteiro foi escrito para uma VPS compartilhada. **Onde houver diferença, vale esta seção.** "VPS", abaixo, é o servidor novo.

| Passo | O que muda |
|---|---|
| B0.1 | O Caddy do servidor novo é dedicado à produção e não há outro site na 443. Não usar o `curl` de `novo`. O A do apex continua apontando para o servidor do site atual |
| B0.6 | Base instalada em Ubuntu 24.04, com os repositórios oficiais do Caddy, do Node.js 22 e do PostgreSQL 17: as versões do Ubuntu são antigas. Não há `novo` para conferir depois de atualizar |
| B2 | Vale só o arquivo `cabecalhos.caddy` e o `import` único. O bloco de `novo` e o `curl` dele **não se aplicam** |
| B4 | Entra só o bloco `api`, sem apex nem `www` |
| B6 | Repetir os três POST por dentro da VPS: [producao-teste-fechado.md](producao-teste-fechado.md), 1.1. O teste do usuário `citmail-homolog` não se aplica |
| B7 a B9 | **Suspensos** até a abertura ao público. `citmail.com.br` fica no site antigo e `SITE_PRODUCAO_HABILITADA`, desligada |
| B10 | Só o monitor da API, pelo Uptime Kuma da empresa. `MONITOR_PRODUCAO_HABILITADO` fica desligada: ela vigia também o apex |

**Depois do B6** vem o teste fechado da produção, com a `v1.2.0`, em `staging.citmail.com.br`: [producao-teste-fechado.md](producao-teste-fechado.md). Ele pede exceções a este roteiro (ensaio do painel na homologação, premissas S1 a S7, backup automático e expiração), todas **PENDENTES de aceite do responsável**. Sem o aceite, valem as regras daqui.

## O que bloqueia o quê

| Se faltar | Para o deploy inteiro | Para só o site (B7 a B9) | Para só a venda |
|---|---|---|---|
| Saber quem ocupa a porta 443 da VPS (B0.1) | sim | | |
| Caddy da VPS na 443 (caso 1) | sim: só B1 e B3, sem tag | | |
| Release 1.1.0 na `main` com a #93, até 14h de 17/12 | sim: adiar o dia 18 | | |
| `cabecalhos.caddy` (#94 e #98) na release | | sim (na API, ver B4) | |
| Roteiro e workflow do site (#404) na release | | sim | |
| DNS de `api.citmail.com.br` | sim, a partir do B4 | | |
| Bot e chat de produção, senhas do banco e do Redis | sim, a partir do B3 | | |
| Confirmação escrita da substituição do site atual | | sim | |
| Cópia testada do site atual | | sim | |
| HTTPS válido no servidor antigo | | sim | |
| Termos finais, Asaas, Skymail, SMTP, ensaio do painel, correção da #472 na tag e ensaiada, backup de produção, ZAP, treinamento | | | sim |

## Pontos de decisão em 18/12

| Hora | Pergunta | Se a resposta for não |
|---|---|---|
| Antes de criar a tag (B5) | Todas as conferências de B1 a B4 passaram? | Não criar a tag. Até aqui tudo se desfaz. |
| **15h** | O B6 está verde? | Não iniciar o B7. O site antigo continua no ar e o novo fica para outro dia. |
| 30 min depois de recarregar o Caddy no B8 | Apex e `www` abrem com certificado válido? | Voltar o DNS (volta atrás do B8). |
| **17h** | O site abre sem defeito para o visitante? | Voltar o DNS. Se só o `smoke-site` está vermelho e as páginas abrem bem, o site pode ficar; a correção vai para segunda-feira. |

**Pontos sem retorno:**

1. **Envio da tag `v1.1.0` (B5).** A tag não se move nem se apaga. Erro de código a partir daí exige a `v1.1.1`.
2. **Migração do banco (B5).** O rollback do código não desfaz a migração. Em 18/12 o banco nasce vazio, então não há dado a perder.
3. **Virada do DNS (B8): retorno parcial.** O DNS volta em cerca de 5 min, mas quem abriu o site novo fica obrigado a usar HTTPS por 1 dia (cabeçalho HSTS). A volta só funciona enquanto o servidor antigo responder por HTTPS com certificado válido.

**Regra de parada.** Conferência que não dá o resultado escrito interrompe a sequência: seguir o "Se não aparecer"; se não resolver, fazer a "Volta atrás" do passo antes de qualquer outra coisa.

## B0. Preparo (16 e 17/12)

### B0.1. Até 16/12: quem ocupa a porta 443 da VPS

**O que fazer.** Na VPS:

```sh
sudo ss -ltnp 'sport = :443'
ip -4 -brief address show scope global
systemctl is-active caddy apache2 httpd cloudflared
dig +short citmail.com.br A
```

No painel da Cloudflare, ver se `novo.citmail.com.br` chega à VPS por proxy ou por Tunnel (túnel de saída, que dispensa a 443 aberta).

De um computador fora da VPS, conferir se a 443 dela aceita conexão externa:

```sh
curl -sk -o /dev/null -w '%{http_code}\n' --connect-timeout 10 --resolve novo.citmail.com.br:443:<ip-da-vps> https://novo.citmail.com.br/
```

**O que deve aparecer.** `caddy` na primeira saída, o A do apex **diferente** do IP da VPS e, no `curl`, um código HTTP diferente de `000`. É o **caso 1**.

| Caso | Como reconhecer | O que muda |
|---|---|---|
| **1** | Caddy na 443 da VPS; o Apache do site atual está em outra máquina | O roteiro vale como está. O servidor antigo fica intacto e a volta atrás é devolver o registro A. |
| **2** | Apache ou outro programa na 443 da VPS, ou o A do apex já é o da VPS | **Parar.** Ver "Caso 2", abaixo. |

**Se não aparecer.** Nada na 443, `000` no `curl` ou resultado que não cabe na tabela: tratar como caso 2 até entender. IP diferente pode ser só tradução de endereço do provedor: conferir o IP público no painel dele.

**Volta atrás.** Nada a desfazer: só leitura.

#### Caso 2: Apache, ou outro servidor, na 443 da mesma VPS

Não há virada de DNS, o Caddy não consegue abrir a 443, e B2, B4, B7 e B8 não servem. Mexer no Apache derruba o site atual.

- Em 18/12 cabem só **B1 e B3**. **Não criar a tag**: a conferência pública da API falharia.
- Falta decidir, em plano próprio: migrar todos os sites para o Caddy, ou manter o Apache e usá-lo como proxy da API.
- Nesse plano, a volta atrás passa a ser a configuração do Apache, não o DNS.

### B0.2. Até 16/12: confirmar a substituição do site atual

**O que fazer.** Abrir `https://citmail.com.br`, listar o que sai do ar (páginas, formulários, links já divulgados) e escrever a decisão num comentário da #99.

**O que deve aparecer.** A confirmação escrita na #99.

**Se não aparecer.** Em 18/12 executar só B1 a B6, o monitor só da API pelo Uptime Kuma (B10) e o B11.

**Volta atrás.** Retirar a confirmação a qualquer momento antes do B8.

### B0.3. Até 16/12: copiar o site atual

**O que fazer.** No servidor antigo, copiar os arquivos do site, a configuração do Apache e o banco, se houver. Guardar fora daquela máquina e abrir a cópia num servidor local.

**O que deve aparecer.** A página inicial e mais duas páginas internas abrem a partir da cópia.

**Se não aparecer.** Não fazer B7 a B9.

**Volta atrás.** Nada a desfazer: só cópia.

### B0.4. Até 17/12: inventário do DNS

**O que fazer.** Exportar a zona no painel do DNS (lista completa) e rodar:

```sh
for t in A AAAA CAA MX TXT; do echo "== $t"; dig +noall +answer citmail.com.br $t; done
dig +noall +answer www.citmail.com.br
```

Anotar o A atual como `<ip-antigo>`, fora do repositório. Seguir também o roteiro do site, "Roteiro", itens 1 e 2.

**O que deve aparecer.** Conferido em 15/12: TTL (tempo de cache) de 300 no A, sem AAAA e sem CAA, `www` como CNAME do apex, MX em outro servidor e SPF sem o mecanismo `a`. Com isso, mudar o A do apex não afeta o e-mail.

**Se não aparecer.** TTL maior: baixar para 300 agora. CAA sem `letsencrypt.org`: corrigir antes do B8. MX apontando para o apex, ou outro CNAME para o apex além do `www`: não fazer o B8 antes de resolver, porque ele muda junto.

**Volta atrás.** Nada a desfazer, salvo o TTL, que pode ficar em 300.

### B0.5. Até 17/12: criar o DNS da API

**O que fazer.** Na Cloudflare, criar o registro A `api` com `<ip-da-vps>`, em "DNS only". Não mexer no apex nem no `www`. Conferir que nenhuma aplicação do Cloudflare Access cobre `*.citmail.com.br`.

```sh
dig +short api.citmail.com.br
```

**O que deve aparecer.** Só o IP da VPS.

**Se não aparecer.** IP da Cloudflare: o registro está com proxy; mudar para "DNS only". Vazio: esperar alguns minutos. Sem isso o B4 não começa.

**Volta atrás.** Apagar o registro `api`.

### B0.6. Até 17/12: versões da VPS

**O que fazer.** Roteiro da API, "Roteiro da VPS", itens 1 e 2.

**O que deve aparecer.** Tudo no mínimo pedido. O Caddy precisa ser 2.7 ou mais novo: numa versão anterior o `validate` passa, mas o cabeçalho sai errado.

**Se não aparecer.** Atualizar antes do dia 18, não no dia.

**Volta atrás.** A do pacote atualizado. O Caddy atende também `novo.citmail.com.br`: conferir esse site depois de atualizar.

### B0.7. Em 17/12: release 1.1.0 na `main`

**O que fazer.** Roteiro da API, "Release para a main", passos 1 a 5. **Não criar a tag** (passo 6): ela nasce no B5. Corte às 11h, limite às 14h.

**O que deve aparecer.** PR para a `main` e PR de volta para a `develop` mergeados, com `playwright`, `api` e `segredos` verdes. A `main` fica **congelada** até o fim do B9.

**Se não aparecer.** Sem a #93 até 14h, adiar o dia 18. Com a #93 e sem #94, #98 ou #404, sobe só a API (B1 a B6).

**Volta atrás.** Antes da tag, a `main` não publica nada: corrigir por PR.

### B0.8. Até 17/12: valores no gerenciador de senhas

**O que fazer.** Criar e guardar:

- token do bot e id do chat de produção (roteiro da API, item 10);
- token do 2º bot, o do monitor (roteiro do monitor, "Configuração"), e acesso ao Uptime Kuma da empresa;
- senhas de `<login-migracao>`, `<login-app>`, do Redis e de `<usuario-de-deploy-producao>`. Nas do banco e do Redis, usar só letras e números: elas entram em URL.

**O que deve aparecer.** Todos os valores guardados, e nenhum igual ao da homologação.

**Se não aparecer.** Sem os do primeiro e do terceiro item o B3 para. Sem os do segundo, só o B10 para.

**Volta atrás.** Revogar o bot no BotFather.

### B0.9. Véspera: o servidor antigo aguenta a volta atrás?

**O que fazer.**

```sh
curl -sI https://citmail.com.br/ | head -1
echo | openssl s_client -connect citmail.com.br:443 -servername citmail.com.br 2>/dev/null | openssl x509 -noout -enddate
```

**O que deve aparecer.** `200` e validade de pelo menos 30 dias (em 15/12, o certificado valia até 4 de fevereiro de 2027). Depois da virada, o servidor antigo pode não conseguir renová-lo.

**Se não aparecer.** Renovar no servidor antigo. Sem isso, B7 a B9 ficam para outro dia.

**Volta atrás.** Nada a desfazer: só leitura.

## B1 a B11. Execução em 18/12 (caso 1)

Começar cedo: cada run do GitHub roda a suíte inteira antes de publicar, cerca de 20 min em 15/12. Reservar 40 min para o B5 e 40 min para o B9.

### B1. Baixar os arquivos da release

**O que fazer.** Na VPS, com o usuário de administração: roteiro da API, "Roteiro da VPS", item 8. Na mesma pasta `citmail-deploy`:

```sh
git rev-parse HEAD origin/main
ls api/deploy/comum/cabecalhos.caddy api/deploy/producao/implantar.sh docs/producao-site.md
grep -nE 'vars\.SSH_' .github/workflows/publicar-producao.yml
```

**O que deve aparecer.** Dois sha iguais (anotar como `<sha-da-tag>`), os três arquivos e **nenhuma linha** no `grep`.

**Se não aparecer.** Sha diferentes: a `main` avançou; repetir o item 8. Sem `docs/producao-site.md`: só a API sobe. Sem `cabecalhos.caddy`: pular o B2 e ver o B4. Linha com `vars.SSH_`: parar, porque porta e usuário apareceriam no log público; corrigir por PR antes da tag.

**Volta atrás.** Apagar a pasta `citmail-deploy`.

### B2. Cabeçalhos comuns no Caddy

**O que fazer.** Aplicar **só a parte comum** do roteiro da homologação, "Roteiro da VPS", item 16: o arquivo, o `import` e a linha do bloco de `novo`. **Não** acrescentar hoje o bloco de `apihomol`, que depende de outro DNS.

```sh
sudo cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.antes-b2
sudo install -o root -g root -m 644 api/deploy/comum/cabecalhos.caddy /etc/caddy/cabecalhos.caddy
sudoedit /etc/caddy/Caddyfile
```

No editor: `import cabecalhos.caddy` uma única vez, no topo; e `import csp_site https://apihomol.citmail.com.br` dentro do bloco de `novo.citmail.com.br`. O endereço `apihomol` pode ainda não existir no DNS: aqui ele só entra na política de segurança, e nada quebra. Depois:

```sh
grep -cE '^import .*cabecalhos' /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
curl -skI --resolve novo.citmail.com.br:443:127.0.0.1 https://novo.citmail.com.br/
```

**O que deve aparecer.** `1`; `Valid configuration`; e, no `curl`, `content-security-policy`, `strict-transport-security`, `x-content-type-options` e `referrer-policy`. O teste é de dentro da VPS porque, de fora, quem responde é o Cloudflare Access.

**Se não aparecer.** Contagem maior que 1: o arquivo já era importado; deixar uma linha só. Erro sobre o bloco de opções globais (`{ ... }` no início do arquivo): pôr o `import` logo depois dele. `novo` servido por Tunnel em outra porta: repetir o `curl` nela.

**Volta atrás.**

```sh
sudo cp -p /etc/caddy/Caddyfile.antes-b2 /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
```

### B3. Base da API

**O que fazer.** Roteiro da API, "Roteiro da VPS", nesta ordem: itens 2, 3, 5, 6, 7, 9, 10, 11, 12, 13 e 14. (1 e 4 foram feitos no B0; 8, no B1.)

O GitHub entra por senha. Logo depois do item 3, conferir que ela foi definida e que o SSH a aceita:

```sh
sudo passwd <usuario-de-deploy-producao>
sudo sshd -T | grep -iE '^(passwordauthentication|kbdinteractiveauthentication|allowusers|allowgroups)'
```

No fim, conferir na pasta `citmail-deploy`:

```sh
sudo stat -c '%a %U %n' /etc/citmail/app.env /etc/citmail/migracao.env
sudo grep -E '^([A-Z_]+_HABILITAD[AO]|EMAIL_TRANSPORTE)=' /etc/citmail/app.env
sudo grep -cE '^(ASAAS_|SMTP_|CITMAIL_ADMIN_|CITMAIL_PRIVATE_KEY)' /etc/citmail/app.env
sudo grep -cE '^[^#]*<' /etc/citmail/app.env
sudo visudo -c
sha256sum api/deploy/producao/implantar.sh /usr/local/lib/citmail/implantar
```

E, de um computador fora da VPS, testar a entrada que o GitHub vai usar:

```sh
ssh -p <porta-ssh> -o PubkeyAuthentication=no <usuario-de-deploy-producao>@<host-da-vps> 'sudo -n /usr/local/lib/citmail/implantar'
```

**O que deve aparecer.**

- `600 root` e `600 citmail`.
- `DOMINIOS_HABILITADO=true`, as demais flags em `false` e `EMAIL_TRANSPORTE=desligado`.
- `0` nas duas contagens: nenhuma chave de terceiro e nenhum marcador por trocar.
- `visudo` sem erro e os dois sha256 iguais.
- No `ssh`: `etapa: argumentos` e `resultado: 2 (uso: ...)`. O código 2 é o certo: sem argumentos, o instalador recusa e não muda nada.

**Se não aparecer.** `Permission denied` no `ssh`: senha errada, ou o servidor não aceita senha para esse usuário. Liberar só para ele (`Match User`), validar com `sudo sshd -t` e recarregar, **com outra sessão aberta**. `a password is required`: refazer o item 13. Sha256 diferentes: refazer o item 12.

**Volta atrás.** Nada é público ainda.

```sh
sudo systemctl disable citmail-api.service citmail-worker.service
sudo rm /etc/sudoers.d/citmail
sudo passwd -l <usuario-de-deploy-producao>
```

### B4. API no Caddy

**O que fazer.** Conferir de novo `dig +short api.citmail.com.br` e seguir o roteiro da API, "Roteiro da VPS", item 15. Copiar **só** o bloco `api.citmail.com.br`: os do site são do B8. Antes de editar:

```sh
sudo cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.antes-b4
```

Se o B2 foi pulado, tirar a linha `import csp_api` do bloco.

```sh
curl -sI https://api.citmail.com.br/api/health | head -1
```

**O que deve aparecer.** `502`, sem erro de certificado. É o esperado: o Caddy já atende, e a API ainda não existe.

**Se não aparecer.** Erro de certificado: esperar 2 min e ver `sudo journalctl -u caddy -n 50 --no-pager`. As causas comuns são DNS errado ou portas 80 e 443 fechadas no firewall. Não recarregar várias vezes seguidas: o Let's Encrypt limita as tentativas.

**Volta atrás.**

```sh
sudo cp -p /etc/caddy/Caddyfile.antes-b4 /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
```

### B5. Publicar a API (PONTO SEM RETORNO: a tag)

**O que fazer.**

1. Roteiro da API, item 17: ruleset das tags `v*`. A sua conta precisa estar entre as que podem criar tag.
2. Roteiro da API, item 16: environment `producao`, com aprovador e restrição **antes** dos secrets.
3. Nesse environment, criar a variable `API_PRODUCAO_HABILITADA=true`. **Não** criar `SITE_PRODUCAO_HABILITADA`.
4. **Parar e conferir:** B1 a B4 passaram? No seu computador, no repositório:

   ```sh
   git fetch origin main
   git rev-parse origin/main
   ```

   Tem de ser igual a `<sha-da-tag>`. Se não for, refazer o B1 e os itens 9 e 11 a 15 do roteiro da API com o commit novo.
5. Criar e enviar a tag. **Daqui não há volta:**

   ```sh
   git tag -a v1.1.0 <sha-da-tag> -m 'v1.1.0'
   git rev-parse 'v1.1.0^{commit}'
   git push origin v1.1.0
   ```

6. Em Actions → "Publicar produção", aprovar o `publicar-api` quando os testes terminarem.
7. Aprovar também o `publicar-site`, no mesmo run. Ele não publica nada, mas, pendente, trava as execuções seguintes.

**O que deve aparecer.** No `publicar-api`, as linhas `etapa:` e `resultado: 0`, e o smoke verde. O `publicar-site` verde com aviso de site desligado, e o `smoke-site` pulado.

**Se não aparecer.** Ver o código no roteiro da API, "Runbook".

- **Push da tag recusado:** a sua conta não está entre as permitidas no ruleset; corrigir e repetir o `git push`.
- **Erro de ambiente** (secret, permissão, banco, Redis, certificado, instalador): corrigir e usar "Run workflow" na `main` com `v1.1.0`, aprovando os dois jobs.
- **Erro de código ou de arquivo versionado:** a `v1.1.0` não tem conserto. Abrir `hotfix/1.1.1`, com PR para a `main` e de volta para a `develop`; refazer B1 e os itens 9 e 11 a 15; criar a `v1.1.1`. Daí em diante, usar a tag nova no lugar da `v1.1.0`.

**Volta atrás.** Não há versão anterior para onde voltar. Para tirar a API do ar, pôr `API_PRODUCAO_HABILITADA` em `false` e:

```sh
sudo systemctl disable --now citmail-worker.service citmail-api.service
```

O `disable` impede que um reinício da VPS ligue a API de novo. Para voltar a ligá-la: `sudo systemctl enable --now citmail-api.service citmail-worker.service`. A tag fica onde está.

### B6. Conferir a API (até 15h)

**O que fazer.** Na VPS:

```sh
curl -fsS https://api.citmail.com.br/api/health; echo
for r in pedidos painel/login asaas/webhook; do
  curl -s -o /dev/null -w "$r %{http_code}\n" -X POST -H 'Content-Type: application/json' -d '{}' "https://api.citmail.com.br/api/$r"
done
systemctl is-active citmail-api.service citmail-worker.service
```

Depois, o roteiro da API, "Checklist dos itens [roteiro]": os itens CA8 e CA9, "Depois da 1ª implantação", o do IP no proxy e o de retenção de logs. Se a API de homologação ainda não estiver instalada, o usuário `citmail-homolog` não existe: o teste que o usa responde `unknown user` e fica para depois.

**O que deve aparecer.** `{"status":"ok","banco":"ok"}`, três vezes `404` (venda, painel e webhook desligados) e duas vezes `active`.

**Se não aparecer.** Resposta diferente de `404`: alguma flag está ligada. Parar os serviços (volta atrás do B5), corrigir o `app.env` e ligar os dois de novo com o `enable --now` de lá. Serviço parado: `sudo journalctl --namespace=citmail -u citmail-api -u citmail-worker -n 50 --no-pager`.

**Volta atrás.** A do B5.

> **15h.** Sem o B6 verde, parar aqui: pular B7 a B9, ligar no B10 só o monitor da API pelo Uptime Kuma e encerrar no B11.

### B7. Preparar a pasta do site

**O que fazer.** Roteiro do site, "Roteiro", item 3 (pasta, dono e teste de escrita). Depois, na pasta `citmail-deploy`, pôr os arquivos no lugar **antes** da virada, para o visitante não encontrar uma pasta vazia:

```sh
git rev-parse HEAD
sudo cp -r ./*.html assets /var/www/citmail.com.br/
sudo chown -R <usuario-de-deploy-producao>:<usuario-de-deploy-producao> /var/www/citmail.com.br
sudo chmod -R u=rwX,go=rX /var/www/citmail.com.br
ls /var/www/citmail.com.br
```

**O que deve aparecer.** O sha igual a `<sha-da-tag>`, o teste de escrita do usuário da homologação **falhando**, e `index.html`, `checkout.html`, `login.html` e `assets` na lista.

**Se não aparecer.** Sha diferente: `git checkout <sha-da-tag>` e copiar de novo. Pasta que já existia com conteúdo: parar e copiar tudo para fora antes, porque a publicação apaga o que encontrar ali.

**Volta atrás.** Nada é público ainda: o site antigo continua no ar. Esvaziar a pasta, se quiser.

### B8. Virar o DNS e ligar o site no Caddy (RETORNO PARCIAL)

**O que fazer.**

1. Deixar o Caddyfile novo pronto e validado, sem aplicar:

   ```sh
   sudo cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.antes-b8
   sudo cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.novo
   sudoedit /etc/caddy/Caddyfile.novo
   caddy validate --config /etc/caddy/Caddyfile.novo --adapter caddyfile
   ```

   No editor, acrescentar os blocos `citmail.com.br` **e** `www.citmail.com.br` de `api/deploy/producao/Caddyfile`. O do `www` é obrigatório: ele é CNAME do apex e vira junto.
2. Provar que a volta atrás funciona:

   ```sh
   curl -sI --resolve citmail.com.br:443:<ip-antigo> https://citmail.com.br/ | head -1
   ```

   Sem `200`, **não virar**.
3. **A partir daqui o site fica fora do ar por alguns minutos**, até o passo 5. No painel do DNS, trocar **só o registro A do apex** para `<ip-da-vps>`, em "DNS only". Não tocar em `www`, MX nem TXT.
4. Repetir a cada 30 segundos até **um dos dois** mostrar o IP da VPS (TTL de 5 min):

   ```sh
   dig +short citmail.com.br @one.one.one.one
   dig +short citmail.com.br @dns.google
   ```

5. Aplicar logo em seguida, sem esperar o outro. Até o Caddy obter o certificado, quem já chega à VPS vê erro; se a primeira tentativa falhar, ele tenta de novo sozinho:

   ```sh
   sudo cp -p /etc/caddy/Caddyfile.novo /etc/caddy/Caddyfile
   caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
   ```

6. Conferir, e abrir o site no navegador do computador e do celular:

   ```sh
   curl -sI https://citmail.com.br/ | grep -iE '^(HTTP|strict-transport|content-security)'
   curl -sI https://www.citmail.com.br/ | grep -iE '^(HTTP|location)'
   dig +short citmail.com.br AAAA
   dig +short citmail.com.br MX
   dig +short citmail.com.br TXT
   ```

**O que deve aparecer.** `200` com os dois cabeçalhos; no `www`, `301` para `https://citmail.com.br/`; AAAA vazio; MX e TXT iguais ao inventário do B0.4; a página inicial nova nos dois aparelhos.

**Se não aparecer.** Erro de certificado: esperar até 5 min e ver `sudo journalctl -u caddy -n 50 --no-pager`. Depois de **30 min** sem certificado válido, voltar atrás. MX ou TXT diferente: restaurar já pelo inventário, porque afeta o e-mail.

**Volta atrás.** No painel, devolver `<ip-antigo>` ao A do apex. Em cerca de 5 min o site antigo volta; conferir com os dois `dig` do passo 4. Só depois:

```sh
sudo cp -p /etc/caddy/Caddyfile.antes-b8 /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
```

**Não desligar nem alterar o servidor antigo** até o fim de "Depois do dia 18".

### B9. Publicar o site pelo GitHub

Os arquivos do B7 já estão no ar. Este passo prova que a publicação automática funciona e que o conteúdo é o da tag.

**O que fazer.** Roteiro do site, "Roteiro", itens 5, 8 e 9: criar `SITE_PRODUCAO_HABILITADA=true`, "Run workflow" na `main` com a tag **já existente** (`v1.1.0`) e aprovar os **dois** jobs. Não criar tag nova e não mexer na `main`. A API é reimplantada na mesma versão.

**O que deve aparecer.** `publicar-api`, `publicar-site` e `smoke-site` verdes. No navegador: checkout com "Contratação online em breve", login com "Painel disponível em breve".

**Se não aparecer.** `smoke-site` vermelho com páginas normais: guardar o link do run e corrigir depois. Código 9: refazer o item 12 do roteiro da API com a mesma tag. Run parado: há aprovação pendente nele ou num run anterior.

**Volta atrás.** Pôr `SITE_PRODUCAO_HABILITADA` em `false`. Com página defeituosa no ar, fazer a volta atrás do B8.

> **17h.** Com defeito visível ao visitante, voltar o DNS agora. Não deixar para o fim de semana.

### B10. Ligar o monitor

**O que fazer.**

1. Roteiro do monitor, "Configuração": environment `monitoramento` só com a branch `develop`, e os dois secrets do 2º bot.
2. Uptime Kuma da empresa: monitores de `https://api.citmail.com.br/api/health` (tipo "HTTP(s) - Palavra-chave", palavra-chave `"banco":"ok"`) e de `https://citmail.com.br/`, com alerta no Telegram. Sem B8 e B9, criar só o da API.
3. **Só com B6 e B9 verdes**, criar `MONITOR_PRODUCAO_HABILITADO=true` no environment `monitoramento`: essa variable liga API e site juntos.
4. **Não ligar** `MONITOR_HOMOLOGACAO_HABILITADO`: `novo` está atrás do Cloudflare Access e o monitor abriria uma queda falsa.
5. Testar: Actions → monitor de disponibilidade → "Run workflow" na `develop`, com `simular_alvo` = `landing-producao`.

**O que deve aparecer.** No Telegram: `Disponibilidade: alvo=landing ambiente=producao estado=fora codigo=http_404 minutos=0 (simulado)`. O run fica vermelho, e isso é o esperado. Na execução agendada seguinte, `estado=normalizado`.

**Se não aparecer.** Roteiro do monitor, "Runbook", item "Alerta não chegou". Sem alerta, vale o Uptime Kuma até corrigir.

**Volta atrás.** Pôr a variable em `false` e limpar o incidente: roteiro do monitor, "Runbook", "Fechar um incidente falso ou preso".

### B11. Encerrar

**O que fazer.** Preencher o checklist abaixo. Comentar na #99 a hora de cada passo, as versões, os links dos runs e toda divergência, sem dado da VPS. Conferir que não há run com aprovação pendente.

**O que deve aparecer.** Comentário na #99 e nenhum run aguardando.

**Se não aparecer.** Aprovar ou cancelar o run pendente: ele trava a próxima publicação.

**Volta atrás.** Não se aplica.

## Checklist de go-live

Estado em 2026-12-15. Nenhum item "antes da venda" em aberto permite ligar `PEDIDOS_HABILITADO`.

| Feito | Item | Estado | Quem faz | Evidência esperada |
|---|---|---|---|---|
| [ ] | Monitor de disponibilidade ativo | dia 18 (B10) | responsável | Horário do alerta `fora ... (simulado)` e do `normalizado` |
| [ ] | CSP e cabeçalhos ativos | dia 18 (B2, B4 e B8) | responsável | Saída do `curl -sI` da API e do site |
| [ ] | Chaves e segredos do dia 18 | dia 18 (B3 e B5) | responsável | `600 root` e `600 citmail`; secrets só no environment `producao` |
| [ ] | Chaves de terceiros em produção (Asaas, Skymail, SMTP) | antes da venda | responsável | Nomes das variáveis preenchidas, sem valores |
| [ ] | ZAP sem alerta High | antes da venda | responsável e agente | Run verde do job `zap` e "1º resultado real" de `docs/seguranca/zap-CIT-98.md` |
| [ ] | Backup de produção, com restauração ensaiada | antes da venda | responsável e agente | Data do ensaio e contagens comparadas |
| [ ] | Pedido com domínio novo chega a conta ativa (issue #472, corrigida na versão seguinte à 1.1.0) | antes da venda | agente | Correção na tag e pedido de teste na homologação com a conta ativada |
| [x] | Add-ons não suportados fora do checkout | feito (CIT-60, PR 80) | agente | `tests/checkout-addons.spec.js` verde |
| [ ] | Equipe treinada | antes da venda | responsável | Comentário na #99 com data e participantes (`docs/operacao.md`, "Treinamento") |

### Andamento em 18/12

- [ ] B0.1 caso 1 confirmado
- [ ] B0.2 substituição confirmada por escrito
- [ ] B0.3 cópia do site atual abre
- [ ] B0.4 inventário do DNS e IP antigo anotados
- [ ] B0.5 DNS da API criado
- [ ] B0.6 versões conferidas
- [ ] B0.7 release 1.1.0 na `main` e na `develop`
- [ ] B0.8 valores guardados
- [ ] B0.9 HTTPS do servidor antigo válido
- [ ] B1 arquivos
- [ ] B2 cabeçalhos
- [ ] B3 base da API
- [ ] B4 API no Caddy
- [ ] B5 tag e publicação
- [ ] B6 API conferida antes das 15h
- [ ] B7 pasta do site
- [ ] B8 DNS e Caddy do site
- [ ] B9 publicação do site antes das 17h
- [ ] B10 monitor
- [ ] B11 encerramento

## Depois do dia 18

**Por pelo menos 7 dias** (prazo sugerido), manter o servidor antigo ligado e sem mudanças. Só então:

- desligar o site antigo, depois de conferir que a cópia do B0.3 está guardada;
- pedir ao desenvolvimento o aumento do HSTS de 1 dia para 1 ano. Depois disso, voltar a um servidor sem HTTPS deixa de ser opção.

**Se algo quebrar depois:**

| O que quebrou | O que fazer |
|---|---|
| API, com versão anterior publicada | Roteiro da API, "Rollback" |
| API, ainda só com a `v1.1.0` | Volta atrás do B5 e nova tag de correção |
| Site, com o servidor antigo intacto | Volta atrás do B8 |
| Site, com uma versão anterior boa já publicada | Roteiro do site, "Rollback". Reimplanta também a API e pode parar no código 9 |

## O que não ligar em 18/12

Flag que não aparece no `app.env` vale `false` em produção: para manter desligado, não acrescentar.

| Não ligar | Espera por |
|---|---|
| Venda (`PEDIDOS_HABILITADO`) | Termos e Política finais (CIT-62), que mudam código e pedem nova tag. `TERMOS_MINUTA_ACEITA` só entra no teste fechado: com o apex ou o `www` em `CORS_ORIGENS`, a API recusa subir |
| Webhook e chave de produção do Asaas | Venda e premissas do ADR 0014 conferidas no sandbox |
| Provisionamento na Skymail | Contrato validado com conta de teste, ids dos produtos e endereço do webmail |
| Painel | Roteiro do painel, itens (a), (b) e (c), premissas S1 a S7 do Asaas e backup de produção |
| Site ligado à API | Painel e venda prontos, na mesma tag |
| Expiração do pedido não pago (`EXPIRACAO_HABILITADA`) | Premissas E1 a E4 do Asaas (ADR 0014, P17). Liga junto com a venda, nunca depois |
| Add-ons (`CITMAIL_ADDONS_HABILITADO`) | Provisionamento na Skymail ligado e equipe treinada na ativação manual |
| Aviso de fatura nova (`CITMAIL_AVISO_FATURA_HABILITADO`) | SMTP de produção testado e chave de produção do Asaas |
| Cupom (`CUPOM_HABILITADO`) | CIT-100 publicada, expiração ligada e premissa P13 do Asaas conferida no sandbox (`CUPOM_P13_CONFIRMADA`) |
| Criar caixa pelo painel (`CITMAIL_CAIXA_CRIAR_HABILITADO`) | CIT-84 publicada, painel, Skymail e Asaas ligados e P13 conferida |
| Excluir caixa pelo painel (`CITMAIL_CAIXA_EXCLUIR_HABILITADO`) | CIT-85 publicada e o mesmo que criar caixa |
| Inadimplência (`CITMAIL_INADIMPLENCIA_HABILITADO`), DNS automático (`CITMAIL_DNS_HABILITADO`, `CITMAIL_DNS_VERIFICACAO_HABILITADO`) | Roteiro próprio de cada um |
| Qualquer dado real de cliente | Backup de produção instalado (a cada 6 h, dumps legíveis só pelo grupo `citmail-backup`), restauração ensaiada e rotina de cópia externa do administrador do servidor ativa, sem cifra por decisão do responsável ([producao-api.md](producao-api.md), "Backup do banco"; CIT-411) |

## Ordem para abrir a venda

Venda ao **público**, em `citmail.com.br`. A venda do teste fechado segue [producao-teste-fechado.md](producao-teste-fechado.md), e precisa estar encerrada (seção 5 de lá) antes do item 9.

Da `v1.2.0` em diante, antes do item 9: a variable `SITE_PRODUCAO_URL` passa a `https://citmail.com.br/`; `CORS_ORIGENS`, `PAINEL_ORIGENS` e `PAINEL_URL_BASE` voltam ao apex; `TERMOS_MINUTA_ACEITA` sai do `app.env`; e o bloco `api` do Caddy, hoje restrito ao health e ao webhook, volta a atender todas as rotas. O roteiro detalhado dessa virada ainda será escrito.

1. Homologação completa: service token do Access (roteiro da homologação, "Acesso do smoke ao site"), API de homologação publicada, `smoke` e `zap` verdes. `apihomol` fica fora do Access, para receber o webhook.
2. Ensaio do painel na homologação: roteiro do painel, item (a). Ele pede uma conta nascida de compra, mas o checkout de `novo` ainda não fala com a API: criar o pedido direto na API, com ajuda do desenvolvimento.
3. Ligar o site de homologação à API e fazer uma compra de ponta a ponta, do pagamento à conta ativa em até 5 min.
4. Premissas do Asaas (S1 a S7 do cancelamento e E1 a E4 da expiração) e contrato da Skymail conferidos.
5. **Correção da #472 na tag da venda.** Na 1.1.0, pedido com domínio novo fica pago e a conta não é criada; a correção está na versão seguinte (`CHANGELOG.md`). Ensaiar na homologação, com a Skymail ligada, um pedido com domínio novo até a conta ativa, inclusive quem aponta o DNS do domínio registrado pela equipe. Sem a correção na tag, a venda de domínio novo não pode abrir, e não há flag só para isso. Pedido que já tenha parado em `pago`: `api/README.md`, "Provisionamento".
6. Backup de produção ativo, com restauração ensaiada, e equipe treinada.
7. Papel do banco e SMTP de produção: roteiro do painel, itens (b) e (c). Para o teste, `EMAIL_TRANSPORTE=smtp` e os `SMTP_*` entram já agora no `app.env`, sem reiniciar os serviços; o teste não liga o painel.
8. Nova tag pronta na `main`, com os termos finais e o site ligado à API (roteiro do site, "Ligar o front à API de produção").
9. **Virada**, em horário acompanhado:
   1. guardar cópia do `app.env` e preencher chaves e flags pelo bloco "go-live" de `api/deploy/producao/app.env.modelo`, **sem reiniciar**: a versão antiga recusa subir com a venda ligada. `EXPIRACAO_HABILITADA=true` entra **neste** preenchimento, antes da venda: sem ela, a cobrança não paga de cliente anonimizado continua no Asaas e a contagem de usos do cupom fica errada. Conferir:

      ```sh
      sudo grep -E '^(PEDIDOS|EXPIRACAO|CITMAIL_ADDONS)_HABILITAD[AO]=' /etc/citmail/app.env
      ```

      Três linhas, todas `true`. Sem a da expiração, não continuar;
   2. publicar a tag e aprovar só o `publicar-api`;
   3. conferir a API e o painel: roteiro do painel, item (d), comandos de "Ativação". Os pré-requisitos 2 e 4 desse item falam do site já ligado à API; aqui eles são conferidos no fim. Depois, conferir a expiração e registrar os add-ons:

      ```sh
      sudo journalctl --namespace=citmail -u citmail-worker -n 200 --no-pager | grep -c 'expiração do pedido sem adaptador'
      cd /srv/citmail/current && sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/addons.js sync
      ```

      Esperado: `0` e `pedidos registrados: 0; com falha: 0` (na abertura ainda não há pedido). O `sync` pode ser repetido; rodar de novo sempre que os add-ons forem ligados depois de um tempo desligados. Com outro resultado, não aprovar o `publicar-site`: fazer a volta atrás;
   4. cadastrar e testar o webhook no Asaas, inscrito em todos os eventos de cobrança (`PAYMENT_*`), inclusive os de estorno e contestação: sem eles, o sistema não retém o pedido estornado (CIT-481);
   5. aprovar o `publicar-site` e conferir os pré-requisitos 2 e 4.
10. Acompanhar a primeira compra real.

**Volta atrás da venda, nesta ordem:** `PEDIDOS_HABILITADO=false` e reinício dos dois serviços; só depois, publicar a tag antiga. Na ordem contrária, a versão antiga recusa subir com a venda ligada e derruba também o webhook. O webhook e a expiração ficam **ligados** enquanto houver fatura em aberto.
