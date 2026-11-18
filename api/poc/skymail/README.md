# PoC da API Skymail (CIT-48)

Código **descartável** do spike CIT-48: mede, contra a conta real da revenda, o que a API da Skymail permite automatizar. **A #67 (adaptador da Skymail) não importa daqui**; nada em `api/src` usa esta pasta (há teste que confere), e o deploy da API deve excluir `api/poc/`.

Sem dependência nova: `fetch` nativo e `node:crypto`. Nunca roda no CI nem na VPS; no CI só rodam os testes de unidade (`api/test/poc-skymail.test.js`), com `fetch` simulado e sem rede.

## Arquivos

```
poc.js        ponto de entrada: instala a redação e só então carrega o resto (import dinâmico)
redacao.js    mascara Authorization, password, jti, token, senha, taxNumber, JWT, os valores das credenciais e as senhas geradas em stdout, stderr, console e erros não tratados
jwt.js        JWT HS256 (payload com o jti de POST /auth/login), só node:crypto
cliente.js    fetch com corpo x-www-form-urlencoded, fila de no máximo 1 req/s, tempo-limite de 30 s, 429 com X-RateLimit-Reset (até 3 tentativas), relogin uma vez; na compra, nada se repete
travas.js     domínio constante poc48.citmail.com.br, caixas ^poc48-[a-z0-9-]+@poc48\.citmail\.com\.br$, dono lido de GET /domain/{d}, lista branca de método + caminho + corpo por subcomando, recusa de confirm_purchase, trava de licença (count < amount), allowlist, teto da compra (`TETO_REAIS`) e produtos que acompanham o domínio; modo domínio existente (citmail.com.br, caixas ^poc48-[0-9]+@citmail\.com\.br$, dono = revenda, só o SkyMail Premium 50GB)
limpeza.js    cleanup idempotente, as leituras de vigia (contratos e período aberto do poc48) e o cleanup do modo domínio existente
comandos.js   subcomandos
```

## Credenciais

Três variáveis num arquivo **fora do repositório**, criado pelo responsável e lido só pelo processo do script (nenhum agente lê o arquivo; segredo nunca vai em argumento de linha de comando, que o script recusa):

```sh
mkdir -p ~/.config/citmail && chmod 700 ~/.config/citmail
install -m 600 /dev/null ~/.config/citmail/skymail-poc.env
# editar o arquivo num editor e preencher, uma por linha, sem aspas:
#   CITMAIL_ADMIN_USERNAME=<usuário do painel>
#   CITMAIL_ADMIN_PASSWORD=<senha do painel>
#   CITMAIL_PRIVATE_KEY=<chave privada da API>
#   CITMAIL_POC_TAX_NUMBER=<CNPJ do poc48, só dígitos>
```

Não usar `echo` nem `printf` com o valor (fica no histórico do shell).

`CITMAIL_POC_TAX_NUMBER` (o CNPJ da CIT) é usada só pelo `create-client`: acrescentar a linha ao arquivo existente com um editor (`nano ~/.config/citmail/skymail-poc.env`), sem mudar o modo 600 (conferir com `stat -c %a ~/.config/citmail/skymail-poc.env`). O valor nunca entra por argumento nem vai para o manifesto; a redação o mascara e o `check-secrets` o procura.

## Uso

A partir da raiz do repositório (abreviado abaixo como `poc`):

```sh
alias poc='node --env-file=$HOME/.config/citmail/skymail-poc.env api/poc/skymail/poc.js'
```

Cada subcomando lê o manifesto, faz um passo, grava o resultado e sai: nenhum espera humano (sem stdin, sem "aguardando DNS"). Os de **escrita** exigem `--confirm=<AAAA-MM-DD de hoje>` e a autorização do responsável naquela execução; sem a data de hoje, nada é chamado. Código de saída: 0 ok, 1 recusa ou pendência da API, 2 trava, 3 variação não prevista (o `cleanup` já foi chamado).

Leitura e utilidades (sem `--confirm`):

- `poc dry-run --revenda=<clientId da CIT>`: só leituras. Login (descobre se a base responde com `/v1` ou sem), estoque da revenda (`GET /client/{id}/product`: `amount` = quantidade, `total` = R$), a **allowlist de compra** (ids do "SkyMail 5GB" e do "SkyMail 25GB", nome exato e único, gravados no manifesto), os **produtos que acompanham o domínio** ("Domínio" e "E-mail Quarentena", pelo mesmo critério, em `produtosDoDominio`), features, licenças do `poc48` e leituras do domínio de teste se já estiverem no manifesto, extratos auxiliares. Nunca lista clientes (`GET /client`). O id da revenda entra por `--revenda` ou `ID_CLIENTE` na primeira vez e fica no manifesto.
- `poc status`: só leituras do `poc48` (sem `--confirm`): status do cliente, contratos (productId, nome, `amount`, marcados como allowlist ou "acompanha o domínio"), se o domínio de teste existe e de quem é, caixas e compras do manifesto e o período aberto. Não grava o manifesto; só o log da execução.
- `poc inspect-domain <domínio>`: só leituras (sem `--confirm`), de qualquer domínio: hostname estrito (minúsculas, rótulos `[a-z0-9-]`, com ponto). Lista branca própria: login, `GET /domain/{d}`, `GET /domain/{d}/mail-products` e, com o `clientId` devolvido (só `[A-Za-z0-9-]+`), `GET /client/{dono}`, `GET /client/{dono}/product` e `GET /client/{dono}/product/{productId}` (só para os produtos SkyMail, pelo `count`). Imprime se existe, status, o dono por papel (`revenda`, `poc48` ou `<outro cliente>`; nunca id, nome ou CNPJ; o id vai só para o log, como `<clientId-dono>`), os produtos de caixa do domínio (nome) e os contratos do dono (productId, nome, `amount`, `count`). Não lista caixas nem endereços. Não grava o manifesto; só o log.
- `poc check-secrets [arquivo...]`: procura os valores do arquivo de credenciais (inclusive o CNPJ), os `jti` emitidos (e os JWT derivados) e as senhas de caixa do manifesto (atuais, anteriores e pendentes) nos arquivos do diff contra `origin/develop` e nos passados; imprime só contagens e sai com 1 se houver ocorrência.
- `poc cleanup`: idempotente, sem `--confirm`. Começa pelo `existing-domain cleanup` (seção abaixo; sem caixa do modo no manifesto, nenhuma chamada) e segue com o `poc48`. Ordem: caixas → caixas deletadas → app-features → **todo produto da allowlist presente no `poc48`** (segundo `GET /client/{poc48}/product`, registrado no manifesto ou não) → domínio → bloqueio do `poc48`. Só mexe em caixa e domínio se `GET /domain/poc48.citmail.com.br` disser que o dono é o `poc48`; 404 = já removido. No `DELETE` de produto, 404 não decide sozinho (em 2026-10-13 veio 404 "WebHookClient not found" e o contrato sumiu mesmo assim): o `cleanup` relê `GET /client/{poc48}/product`; se o contrato sumiu, registra `cancelado-com-404` (com a mensagem) em `cancelamentos` e segue; se continua lá, é FALHA como a recusa abaixo. Os contratos que acompanham o domínio não são cancelados (estão fora da allowlist) e aparecem como `RESTA (acompanha o domínio)`, sem contar como pendência. Um `DELETE` de produto recusado não é repetido: a mensagem vai para o manifesto (`cancelamentosRecusados`), a saída é ≠ 0 e o cancelamento vira manual (avisar o responsável e registrar na #48 com a data de renovação). Termina com a checagem de zero (contratos, caixas, caixas deletadas, domínio, features, estoque da revenda igual ao de antes do `create-client`, `poc48` bloqueado) e apaga os arquivos `password-*.txt`.
- `poc password <mailbox>`: **só o responsável, no próprio terminal** (recusa sem TTY). Grava a senha atual da caixa em `~/.local/state/citmail/poc48/password-<mailbox>.txt` (600) e imprime só o caminho.

Escrita (com `--confirm=<hoje>`):

- `poc create-client`: `POST /client` com `name=poc48` e `taxNumber` da variável `CITMAIL_POC_TAX_NUMBER`. Fotografa antes o estoque da revenda. Só grava o id como do `poc48` se, todos juntos: id ≠ revenda, `GET /client/{id}` com `name` = `poc48` e status ativo, e 0 contratos. Recusa (colisão do CNPJ) ou divergência: para sem cancelar nada, e o responsável pergunta ao suporte; o subcomando não se repete.
- `poc purchase-license <5gb|25gb>`: a única compra possível (`POST /client/{poc48}/product`, `product` da allowlist, `amount=1`). Exige a marca `respostaSuporteContratacao: true` no manifesto (abaixo), 5gb antes de 25gb e, **antes de cada compra**, o `open-period-statement` do `poc48` legível com total + preço unitário do produto até o teto `TETO_REAIS` = **R$ 16,00** (as duas compras e a recompra das duas, um mês cada, sem pró-rata, conforme o suporte; constante única em `travas.js`). Os contratos que acompanham o domínio não entram na comparação de contratos antes da compra. Grava `pending` antes do POST; após tempo-limite, 5xx ou queda, **nunca repete o POST**: a próxima execução só reconcilia por GET. Estados: `done`; `pending` (POST aceito, contrato ainda invisível); `refused` (recusa explícita: 4xx ou 200 com `success:false`, mensagem registrada); `absent` (a Skymail respondeu com 5xx e o contrato não aparece); `absent-sem-resposta` (o POST ficou sem resposta: tempo-limite, queda ou redirect, e o contrato não aparece). `refused` e `absent` só voltam a comprar com `compraLiberadaPeloResponsavel: "<5gb|25gb>"`; `absent-sem-resposta` só com `compraConferidaNoPainel: "<5gb|25gb>"`, depois de conferir no painel. A marca é consumida na tentativa e o registro anterior vai para `compras.<produto>.anteriores`. **Recompra** (`done` e o contrato não está mais em `GET /client/{poc48}/product`, como depois do `cleanup` de 2026-10-13): só com `recompraLiberadaPeloResponsavel: "<5gb|25gb>"` (ou a lista `["5gb", "25gb"]`); mesmo fluxo (`pending` antes do POST, POST nunca repetido), registro anterior em `anteriores`, marca consumida na tentativa (da lista sai só o produto comprado). Com o contrato presente, recusa sempre. Depois, exige exatamente 1 contrato novo com `amount` 1; se vier mais, `PUT amount=1` (ou cancela) e bloqueia a segunda compra; contrato não previsto também bloqueia.
- `poc create-domain`: `POST /domain` com o `clientId` do `poc48`; logo depois `GET /domain` confere o dono (divergente: aborta **sem limpar**). Imprime o TXT de verificação. A Skymail acrescenta sozinha ao `poc48` os contratos **Domínio** e **E-mail Quarentena** (visto em 2026-10-13): variação nesses dois (ids de `produtosDoDominio`) é esperada, vai para `contratosDoDominio` no manifesto e não dispara o `cleanup`; qualquer outro contrato novo continua disparando. O script nunca os cancela.
- `poc verify-ownership`: uma leitura de `GET /domain/{d}/property` por execução; rodar de novo, espaçado, até "confirmada".
- `poc create-mailbox <5gb|25gb>`: cria `poc48-<produto>-<n>@poc48.citmail.com.br` com senha gerada (só no manifesto), se houver licença livre: `max(count, caixas do produto no manifesto, deletadas incluídas) < amount` em `GET /client/{poc48}/product/{productId}`. No máximo 2 caixas vivas.
- `poc change-password <mailbox>`: senha nova gerada; a nova só sai pelo `password`.
- `poc suspend <mailbox|domain> [--status=noaccess]` e `poc reactivate <mailbox|domain>`: caixa com `accountstatus` (`disabled` por padrão), domínio com `status=blocked|active`.
- `poc delete-mailbox <mailbox>`: exclusão lógica e definitiva (libera a licença para o `change-quota`; mostra `amount`/`count` depois).
- `poc change-quota <mailbox> <5gb|25gb>`: `PUT /mailbox` com `accounttype` do destino, sem `confirm_purchase`, só com licença livre do destino; mostra `mailBoxQuotaSize` e `skyBoxQuotaSize` antes e depois.
- `poc feature <on|off> <mailbox> <talk|deck>`: `skybox.enabletalk` ou `skybox.enabledeck` na caixa.
- `poc block-client`: `PUT /client/{poc48}/block` com `reason=Outros motivos` (se recusado, tenta uma vez o formato entre crases da spec).
- `poc unblock-client`: `PUT /client/{poc48}/unblock` (sem corpo), depois de `GET /client/{poc48}` com `name` = `poc48` (aceita o `poc48` bloqueado). Idempotente: já ativo, nada é escrito. Registra em `poc48.desbloqueios` e apaga `poc48.bloqueadoEm`, para o `cleanup` voltar a bloquear no fim.

Travas comuns: uma execução por vez (`manifesto.lock` com o pid; só bloqueia se `/proc/<pid>/cmdline` tiver `poc.js`, senão o lock é velho, renomeado para `manifesto.lock.velho-*` e retomado); manifesto gravado por `.tmp` + rename, com a versão anterior em `manifesto.json.bak`; `purchase-license`, `cleanup`, `block-client` e `unblock-client` só escrevem depois de `GET /client/{poc48}` devolver `name` = `poc48`; o id do `poc48` vem só do manifesto (nenhum subcomando lista clientes); domínio só `poc48.citmail.com.br`; caixa só `^poc48-[a-z0-9-]+@poc48\.citmail\.com\.br$`; dono sempre por `GET /domain`; lista branca de método, caminho e corpo por subcomando; `confirm_purchase` recusado em todos. Toda escrita em domínio ou caixa relê contratos e período aberto do `poc48` antes e depois: variação nas licenças para e chama o `cleanup`; variação só no período aberto para com saída 3, fica gravada no manifesto e não cancela nada (comportamento real ainda não observado).

### Ordem da janela única

1. `dry-run` → `create-client` → (resposta do suporte e marca no manifesto) → `purchase-license 5gb` → `purchase-license 25gb` → `create-domain` (o responsável publica o TXT) → `verify-ownership` até confirmar.
2. O responsável publica MX, SPF e DKIM (sem tocar A/AAAA).
3. `create-mailbox 5gb` e `create-mailbox 25gb`; login no webmail e mensagem de teste (responsável).
4. `change-password <caixa>`; o responsável roda `password <caixa>` e testa a nova e a antiga.
5. `suspend`/`reactivate` da caixa e do domínio; logins (responsável).
6. `delete-mailbox <caixa 25gb>`; `change-quota <caixa 5gb> 25gb` e de volta `5gb`; `feature on|off <caixa> talk|deck`.
7. `cleanup` (saída 0 = nada sobrou); o responsável remove os registros de teste do DNS e confere `dig` e o painel.

Se a sessão cair no meio, o próximo passo começa por `cleanup` ou retoma do manifesto.

### Retomada da janela (decisão do responsável, 2026-10-19)

A primeira janela parou no `create-domain` (contratos Domínio e E-mail Quarentena acrescentados pela Skymail; `cleanup` automático cancelou 5GB e 25GB com 404 e bloqueou o `poc48`). Para retomar:

1. `dry-run` (grava `produtosDoDominio`) → `status` (confere: `poc48` bloqueado, só os contratos que acompanham o domínio, sem domínio).
2. `unblock-client`.
3. O responsável grava `recompraLiberadaPeloResponsavel` (comando abaixo).
4. `purchase-license 5gb` → `purchase-license 25gb` (teto de R$ 16,00 conferido antes de cada uma).
5. `create-domain` → `verify-ownership` até confirmar, e segue a ordem acima a partir do passo 2.

### Se algo parar no meio

Prazo para tudo abaixo: **antes do próximo ciclo de cobrança** da Skymail (a data de renovação vem do contrato ou do suporte e é registrada na #48).

- **Ctrl+C (SIGINT) ou processo morto (SIGKILL)**: o manifesto é gravado a cada passo (nunca pela metade: `.tmp` + rename; a versão anterior fica em `.bak`). O lock é retomado sozinho se o pid dele não existir ou não for um processo `poc.js` (inclusive sem permissão de leitura em `/proc`). Se ainda houver um `poc.js` com aquele pid, a execução para e mostra o caminho do lock, o pid e o comando `rm <pasta>/manifesto.lock`: só remover depois de conferir (`ps -p <pid> -o args`) que não é uma execução da PoC em andamento. Ctrl+C sai com 130 e SIGTERM com 143, depois de esvaziar a saída redigida. Rodar de novo o mesmo subcomando ou o `cleanup`.
- **Compra `pending`**: rodar de novo `purchase-license <produto>`; ela só lê (`GET`) e decide `done` ou `absent`, sem repetir o POST. Se continuar `pending` com o POST aceito, esperar e repetir; se demorar, o responsável confere no painel.
- **Compra `absent` ou `refused`**: a Skymail respondeu e nada foi contratado. Nova tentativa só se o responsável decidir e gravar `compraLiberadaPeloResponsavel` no manifesto (mesmo comando de `respostaSuporteContratacao`, com o nome do produto entre aspas).
- **Compra `absent-sem-resposta`**: o POST não teve resposta, então **não dá para afirmar que nada foi contratado**. O responsável confere no painel (contratos do `poc48` e cobrança) antes; só então grava `compraConferidaNoPainel` com o nome do produto. Se o contrato estiver lá, não liberar: rodar o `cleanup`.
- **`DELETE` de produto recusado no `cleanup`** (`FALHA: cancelamento ... recusado`): o responsável é avisado na hora, a mensagem fica em `cancelamentosRecusados`, e o cancelamento é feito à mão (painel ou suporte), com comentário na #48 trazendo a data de renovação.
- **`RESTA (acompanha o domínio)`**: contratos Domínio e E-mail Quarentena, que a Skymail cria com o domínio. Não são pendência do script nem são cancelados por ele; o responsável confere no painel (ou com o suporte) se saem sozinhos com o domínio ou se precisam de cancelamento manual, e registra na #48.
- **`DELETE produto ... 404 → cancelado-com-404`**: o contrato sumiu do `GET` apesar do 404; fica em `cancelamentos`. Conferir no painel e na cobrança seguinte.
- **`RESTA: contrato <id>` fora da allowlist**: o script não cancela produto que não comprou. O responsável descobre no painel de onde veio e cancela à mão; registrar na #48.
- **`RESTA`/`FALHA` de caixa ou domínio com HTTP diferente de 404**: o estado não foi confirmado; rodar o `cleanup` de novo e, se persistir, conferir no painel.
- **Saída 3 por variação no período aberto**: nada foi cancelado; o responsável olha o item novo no painel e decide entre seguir e rodar o `cleanup`.

## Domínio existente (citmail.com.br)

Decisão do responsável (2026-11-18): testar a criação de caixa no domínio **de produção** `citmail.com.br`, cujo dono é a própria revenda (conferido pelo `inspect-domain`), com a licença **SkyMail Premium 50GB** que a revenda já tem contratada e livre, **sem compra**, e excluir a caixa ao fim. Separado do fluxo `poc48.citmail.com.br`: lista branca, travas e registro próprios (`dominioExistente` e `produtoDominioExistente` no manifesto).

Travas (cada uma com teste em `api/test/poc-skymail.test.js`):

- Alvo fixo: domínio exato `citmail.com.br`; caixa só `^poc48-[0-9]+@citmail\.com\.br$` (o script gera `poc48-<n>@citmail.com.br`, sem repetir número); no máximo **1** caixa viva do modo no manifesto (ativa, suspensa, pendente ou deletada sem remoção definitiva).
- Dono: `GET /domain/citmail.com.br` a cada execução; `clientId` tem de ser igual a `revenda.clientId` do manifesto, senão para sem escrever.
- Produto: só o **SkyMail Premium 50GB**, id pelo nome exato e único no estoque da revenda (`GET /client/{revenda}/product`), gravado em `produtoDominioExistente` (se o id mudar, para). Logo antes do `POST /mailbox`, `GET /client/{revenda}/product/{id}` com `count` obrigatório e `max(count, caixas do modo no manifesto) < amount`; depois, `amount` igual e `count` exatamente + 1 (senão `PARE`, saída 3). `accounttype` só esse id; nunca `confirm_purchase`.
- Nunca tocar caixa que o script não criou: antes do `POST /mailbox`, `GET /mailbox/{e}` e `GET /mailbox/deleted/{e}` têm de dar 404; outro status → o endereço vai para `enderecosOcupados`, não é tocado, e tenta o próximo número (no máximo 3 tentativas; depois para). A caixa criada leva `livreConferido: true`; `cleanup`, `delete-mailbox`, `change-password`, `suspend`/`reactivate`, `password` e a reconciliação só tocam caixa com `livreConferido` e `POST` 2xx (ou `pending` depois da conferência).
- `accounttype`: o id do Premium 50GB em `GET /domain/citmail.com.br/mail-products` (nome exato e único, espaços ignorados), conferido antes de cada `POST`; ausente → para sem criar. Se diferir do `productId` do estoque, o `POST` usa o de `mail-products` e a contagem segue pelo do estoque.
- Nenhuma escrita em `/domain/citmail.com.br` (nem property, nem status, nem DELETE), em `/client/*` (inclusive `/client/{id}/product`), `/dns`, `/smtp-out`, `/group` ou app-feature de domínio, cliente ou caixa. As únicas escritas possíveis: `POST /mailbox`, `PUT /mailbox/{caixa}` (só `displayname`, `password`, `accountstatus`), `DELETE /mailbox/{caixa}` e `DELETE /mailbox/deleted/{caixa}`; sem query string.

Subcomandos (`poc existing-domain <ação>`; os de escrita com `--confirm=<hoje>`):

- `create-mailbox`: cria `poc48-<n>@citmail.com.br` (displayname `poc48 premium50`, `accountstatus=active`) com senha gerada (só no manifesto; sai pelo `password`, só com TTY, em arquivo 600). Registra a latência do `POST /mailbox` em `latencias` e o `count` antes/depois; o `count` antes da primeira criação fica em `dominioExistente.linhaDeBase`. Caixa `pending` (POST sem resposta) só é reconciliada por GET, sem repetir o POST: 200 → `active`, 404 → `absent`, outro status (5xx, 403) → continua `pending` e o limite de 1 caixa segue valendo.
- `change-password <caixa>`, `suspend <caixa> [--status=noaccess]`, `reactivate <caixa>`: só a senha ou o `accountstatus` da caixa.
- `delete-mailbox <caixa>`: exclusão lógica e definitiva; confere que o `count` do Premium 50GB voltou ao de antes da criação (senão sai 1).
- `status` (sem `--confirm`, só leitura, não grava o manifesto): dono por papel, `amount`/`count` do Premium 50GB, as caixas do modo no manifesto e o estado de cada uma na Skymail.
- `cleanup` (sem `--confirm`, idempotente; também chamado no começo do `poc cleanup`): remove só as caixas do modo registradas no manifesto, conferindo o dono e o padrão do endereço; checagem de zero: cada caixa com 404 ativa e deletada, 0 caixas `poc48-*` de `citmail.com.br` vivas no manifesto e `amount`/`count` do Premium 50GB iguais aos da `linhaDeBase`. Apaga o `password-<caixa>.txt`.

Ordem:

1. `existing-domain status` (dono `revenda`, Premium 50GB com `count < amount`, nenhuma caixa do modo).
2. `existing-domain create-mailbox --confirm=<hoje>`; o responsável roda `password <caixa>` e testa login no webmail e envio/recebimento.
3. `existing-domain change-password <caixa>`; `password <caixa>` e login com a nova e a antiga.
4. `existing-domain suspend <caixa>` e `existing-domain reactivate <caixa>`; logins (responsável).
5. `existing-domain delete-mailbox <caixa>` (saída 0 = `count` de volta) e `existing-domain cleanup` (saída 0 = nada sobrou). Conferir no painel.

Riscos:

- **Domínio de produção**: `citmail.com.br` é o domínio real da CIT. A caixa nova aparece no painel e no catálogo de endereços do domínio para os usuários reais enquanto existir; um erro de trava atingiria caixas reais (por isso o padrão `poc48-<n>`, a lista branca sem escrita no domínio e o dono conferido a cada execução).
- **E-mail entregue de verdade**: enquanto a caixa existir, `poc48-<n>@citmail.com.br` recebe mensagens reais (o domínio recebe e-mail em produção), inclusive de terceiros que adivinhem o endereço. Excluir no mesmo dia; não usar o endereço em cadastro nenhum.
- **Licença**: a caixa ocupa a única licença Premium 50GB livre da revenda. Se a criação vier com `count` diferente de + 1 ou `amount` diferente (sinal de compra), `PARE` com saída 3: avisar o responsável, rodar `existing-domain cleanup` e conferir no painel e na cobrança.

## Estado

`~/.local/state/citmail/poc48/` (pasta 700, arquivos 600; `CITMAIL_POC_ESTADO` troca a pasta, usado nos testes): `manifesto.json` (ids reais, allowlist de compra, compras, fotografias de contratos e extratos, senhas das caixas de teste, `jti` emitidos) e `execucao-<instante>.log` (uma linha por chamada, já redigida, com ids trocados por marcadores como `<clientId-poc>` e `<productId-5gb>`). Os ids de cliente também saem trocados pelos marcadores em stdout e stderr (mensagens de `ErroDeApi` e de lista branca). Os marcadores de produto só entram no caminho (`/product/<id>`), no campo `productId` e na coluna productId das tabelas de contratos; um `amount` ou `count` de mesmo valor fica como está. Nunca anexar a PR ou Taiga.

A marca `respostaSuporteContratacao: true` é gravada **só pelo responsável**, depois da resposta escrita do suporte sobre contratação mínima e ciclo de cobrança do SkyMail 5GB e 25GB; sem ela, `purchase-license` recusa. Para gravar sem abrir o arquivo:

```sh
node -e 'const f=process.argv[1],fs=require("fs"),m=JSON.parse(fs.readFileSync(f,"utf8"));m.respostaSuporteContratacao=true;fs.writeFileSync(f,JSON.stringify(m,null,2)+"\n",{mode:0o600})' ~/.local/state/citmail/poc48/manifesto.json
```

A marca `recompraLiberadaPeloResponsavel` também é gravada **só pelo responsável** (nome do produto ou a lista dos dois):

```sh
node -e 'const f=process.argv[1],fs=require("fs"),m=JSON.parse(fs.readFileSync(f,"utf8"));m.recompraLiberadaPeloResponsavel=["5gb","25gb"];fs.writeFileSync(f,JSON.stringify(m,null,2)+"\n",{mode:0o600})' ~/.local/state/citmail/poc48/manifesto.json
```
