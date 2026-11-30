# 0013. Segurança transversal e observabilidade

Status: aceito
Data: 2026-09-25

## Contexto

O briefing exige senha com hash seguro, bloqueio temporário após falhas de login e auditoria das ações críticas (criação, exclusão, troca de senha). As histórias E6-H4 (bloqueio), E6-H7 (auditoria), E2-H9 (logs) e E6-H3 (exclusão de dados, LGPD) detalham esses pontos. O repositório é público.

Decidido pelo responsável em 2026-09-25 (CIT-46, registrado no `CLAUDE.md`), sem rediscussão:

- Segredos só em environment do GitHub ou em arquivo de ambiente com `chmod 600` no servidor. Nunca no repositório nem em `.env` commitado (`.env`, `.env.*` e `.envrc` estão no `.gitignore`, exceto `.env.example`).
- Chave de terceiro sem consumidor (ex.: Skymail) fica no gerenciador de senhas do time até haver consumidor.
- Só o processo que usa o segredo lê o arquivo. Asaas, banco e SMTP seguem a mesma regra.

O resto deste ADR é proposta.

## Opções consideradas

As opções abaixo tratam da trilha de auditoria. Os demais itens seguem as histórias citadas.

### Opção 1: Auditoria em tabela própria, só de inclusão
Tabela `auditoria` no PostgreSQL. O usuário de banco da aplicação só tem permissão de inserir e ler.

### Opção 2: Auditoria só no log
Cada ação vira uma linha de log marcada. Mais simples, mas o log é rotacionado, é mais fácil de apagar e é difícil de consultar por cliente.

## Decisão

**Decidido pelo responsável em 2026-09-25:** item 1 (segredos, regras da CIT-46).

**Proposto:** itens 2 a 9.

1. **Segredos:** regras da CIT-46, acima.
2. **Senhas:** Argon2id com m=19 MiB, t=2, p=1, e login sem enumeração de contas (ADR 0008).
3. **IP do cliente:** o Fastify usa `trustProxy` restrito ao loopback (o Caddy, ADR 0006). Um `X-Forwarded-For` enviado pelo cliente não muda o IP usado no limite de taxa, no bloqueio e na auditoria.
4. **Força bruta (E6-H4):**
   - Contador de falhas por conta no Redis, com expiração de 15 min a partir da primeira falha. Chave por HMAC (segredo do servidor) do e-mail normalizado, sem e-mail em claro; HMAC e não hash simples, porque o espaço de e-mails é adivinhável (busca por dicionário reverteria um SHA-256 puro) e o segredo do HMAC impede reconstruir a chave sem ele. O contador existe também para e-mail inexistente, com a mesma resposta (sem enumeração).
   - Com 5 falhas, a 6ª tentativa de login é recusada até o contador expirar: **HTTP 429 com `Retry-After`** (segundos até liberar). Mesma resposta para conta existente e inexistente.
   - Contador por IP entre contas diferentes, também 429 com `Retry-After` acima do limite (valor na E6-H4).
   - "Esqueci a senha" (E5-H2) e o 2FA (E5-H11) têm limite próprio, por IP + conta. O bloqueio de login da conta **não** impede a recuperação de senha: um atacante que trava a conta não tira da vítima o caminho de volta.
   - O bloqueio vai para a auditoria.
   - **Resumo do painel (CIT-73):** `GET /api/painel/resumo` tem limite por conta da sessão, não por IP nem por e-mail: **60 cargas por janela de 15 min** (`LIMITES.resumo.conta`), com a chave `<prefixo>:limite:resumo:conta:<HMAC do id da conta>` no mesmo limitador e no mesmo segredo do login. Motivo: cada carga faz até 8 chamadas ao Asaas (4 assinaturas × 2 status, sem cache), na mesma chave e na mesma cota do checkout e do webhook; uma sessão em laço não pode esgotá-la. A janela do limitador é global, de 15 min; 60 por janela equivalem a 4 cargas por minuto, ou cerca de 32 chamadas ao Asaas por minuto por conta no pior caso (a ordem de 30 por minuto pedida). Uma carga a cada 15 s cobre o uso normal (abrir, recarregar e "Tentar de novo"). Acima do limite: 429 `muitas_tentativas` com `esperaSegundos` e `Retry-After`, sem banco nem Asaas, e log `warn` `limite de tentativas excedido` com `rota: 'resumo'` e `tipo: 'conta'`; limitador fora → 503 `sessao_indisponivel` (fail closed).
   - **Faturas do painel (CIT-86):** `GET /api/painel/faturas` tem limite por conta da sessão: **15 cargas por janela de 15 min** (`LIMITES.faturas.conta`), na chave `<prefixo>:limite:faturas:conta:<HMAC do id da conta>`, pela mesma `consumirPorConta` do resumo. Cada carga faz até 8 chamadas ao Asaas (uma por assinatura, inclusive canceladas, sem cache): 120 chamadas por conta por janela no pior caso (8 por minuto); somadas ao resumo, cerca de 40 por minuto por conta. Acima do limite: 429 `muitas_tentativas` com `esperaSegundos` e `Retry-After`, sem banco nem Asaas, e log `warn` `limite de tentativas excedido` com `rota: 'faturas'` e `tipo: 'conta'`; limitador fora → 503 `sessao_indisponivel`.
5. **Cabeçalhos HTTP:**
   - API (`api.` de cada ambiente): `Strict-Transport-Security` (HSTS), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`.
   - Painel: HSTS, CSP restrita (`default-src 'self'`, `connect-src` só com a origem da API, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'self'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
   - HSTS sem `includeSubDomains` até conferir que todos os subdomínios de `citmail.com.br` servem HTTPS. Conferido, acrescentar `includeSubDomains`.
   - Os cabeçalhos saem do Caddy. Enquanto o painel estiver num host que não permite cabeçalhos (GitHub Pages), a CSP vai em `<meta>`, e HSTS e `frame-ancestors` (que não funcionam em `<meta>`) ficam pendentes até o painel sair desse host (ADR 0007).
   - Landing e checkout (CIT-49), login e painel (CIT-158): CSP em `<meta>` logo depois do `<meta charset>`, igual no GitHub Pages e na homologação: `default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'`, e no checkout `connect-src 'self' https://viacep.com.br`. Sem handler nem script inline: o código fica em `assets/landing.js` e `assets/checkout.js` (e, desde a #158, em `assets/login.js` e `assets/painel.js`, com a mesma política da landing), sem hash nem nonce na política. Botões montados por script (DNS do painel) usam um listener no contêiner, limitado a ele, com `data-*` próprios validados e ação escolhida por `if` fixo, sem mapa de nomes; texto digitado pelo usuário passa por `esc()` antes de entrar em HTML.
   - Fontes (CIT-52): Montserrat e Poppins servidas da própria origem (`assets/fonts/`, woff2 do fontsource com subset latin, licença OFL 1.1 em `assets/fonts/OFL-*.txt`; `@font-face` em `assets/fonts.css`), sem Google Fonts. Por isso a política não libera `fonts.googleapis.com` nem `fonts.gstatic.com`: além do desempenho (o CSS do Google bloqueava a renderização), o navegador do visitante deixa de enviar o IP ao Google ao abrir a landing ou o checkout. Login e painel também usam as fontes locais desde a #156: nenhuma página do site carrega o Google Fonts. Desde a #158, a CSP do login e do painel também barra um `<link>` do Google, além do teste que lê o HTML (`tests/fontes.spec.js`). Login e painel carregam as fontes sem pré-carregamento, como o checkout: na primeira visita o título pode trocar de fonte depois de aparecer (`font-display: swap`). Origem, versão e SHA-256 de cada arquivo ficam no cabeçalho de `assets/fonts.css`, e um teste confere os hashes: troca de fonte exige novo nome de arquivo e hash conferido com o pacote do npm (parsers de fonte já foram vetor de ataque). O pop-up do boleto herda a CSP do checkout, e a sua folha (`assets/boleto.css`, CIT-152) cita as famílias sem `@font-face` próprio: usa a fonte do sistema, como antes.
   - Estilo (CIT-152): `style-src 'self'`, sem `'unsafe-inline'`, `'unsafe-hashes'`, hash nem nonce. O CSS de cada página fica em `assets/<página>.css` (`landing`, `checkout`, `login`, `painel`), carregado logo depois de `assets/tokens.css`, e o pop-up do boleto usa `assets/boleto.css`, carregada pela URL absoluta do opener (o `about:blank` herda a origem e a CSP), imprimindo só depois que a folha carrega. Nenhum HTML, nem o montado por script, usa `style=` ou `<style>`; estilo dinâmico vai por classe ou por CSSOM (`el.style.x = …`, que a CSP não bloqueia). Cada folha é referenciada com `?v=` (teste exige), que sobe a cada edição do CSS. Uma injeção de HTML deixa de conseguir aplicar CSS. A CSP por cabeçalho (#94) segue a mesma política.
   - A meta é estática. Quando a landing ou o checkout chamarem a API (ADR 0007 e 0009), o `connect-src` precisa incluir a origem da API de cada ambiente; o mesmo vale para o login e o painel (#158), quando chamarem a API; quando o Pix do Asaas entrar, o `img-src` precisa aceitar o QR Code (`pixQrCode`, imagem em `data:`). A CSP por cabeçalho (#94) repete esta política e soma à meta (vale a interseção das duas).
   - Limites da meta: sem `frame-ancestors` (não vale em `<meta>`), o checkout pode ser embutido em iframe até o cabeçalho da #94 existir; o login e o painel também podem, pelo mesmo motivo, até esse cabeçalho existir ou até o painel sair do GitHub Pages (ADR 0007). No GitHub Pages, `'self'` é `https://cittecnologia.github.io`, a origem de todos os repositórios publicados da organização: um script de outro repositório passaria no `script-src`, se houvesse também uma injeção de HTML nas páginas. A homologação e a produção fora do Pages (ADR 0007) não têm esse limite. Se `assets/precos.js` não carregar, o checkout mostra o aviso e para antes de vincular os botões, como já acontecia com o fluxo do passo 1.
6. **Webhook do Asaas:** autenticação por `asaas-access-token` em tempo constante e conferência no Asaas antes de mudar estado (ADR 0005).
7. **Auditoria (E6-H7):** Opção 1.
   - Ações: login, falha de login, bloqueio, criação e exclusão de caixa, troca de senha, alteração cadastral, cancelamento, exclusão de dados, suspensão, reativação e registro manual de domínio pela equipe (E4-H4).
   - Campos: autor (cliente, sistema ou equipe), ação, alvo, data e hora, IP, resultado e `requestId`. Sem senha nem token.
   - O usuário de banco da aplicação não tem `UPDATE`, `DELETE` nem `TRUNCATE` na tabela.
   - Implementação (CIT-58): papel por banco `<banco>_aplicacao`, só com `SELECT` e `INSERT` por coluna (sem `id` e `ocorrido_em`, que o banco define; um trigger `BEFORE INSERT` força `ocorrido_em` até para o dono), para homologação e produção no mesmo cluster não compartilharem permissões (ADR 0006). Um trigger lança erro em `UPDATE`, `DELETE` e `TRUNCATE` até para o dono: segunda camada, que vale mesmo enquanto a aplicação conecta como superusuário. Triggers `ENABLE ALWAYS` (valem com `session_replication_role = replica`) e funções com `search_path` fixo.
   - Limite aceito: superusuário ou dono da tabela pode contornar o trigger (`DISABLE TRIGGER`, `DROP TRIGGER`, `DROP TABLE`). **A garantia de só inclusão contra a aplicação só fica completa depois da #57**, que troca o login da app para membro de `<banco>_aplicacao`.
   - Exceção da retenção: o papel `<banco>_retencao` pode alterar só a coluna `ip` (item 9). O trigger compara `current_user`: a rotina faz `SET ROLE <banco>_retencao`. O papel e a rotina de pseudonimização ainda não existem; até lá o IP fica em claro além dos 6 meses propostos, risco de LGPD a aceitar ou agendar.
   - Chave proibida em `detalhes` (senha, token, dado pessoal, IP) é recusada no serviço; a garantia é por chave, e valores livres não são inspecionados. `autor_id` e `alvo_id` são chaves internas, nunca e-mail ou domínio pessoal.
8. **Logs (E2-H9)** (revisado em 2026-09-27, CIT-55; implementação em `api/src/log.js`):
   - `pino` em JSON (logger do Fastify, ADR 0003). O identificador da requisição sai no campo `reqId` do log (nome do Fastify) e no header de resposta `x-request-id`; o cliente não escolhe o valor.
   - **Uma linha por requisição**, `request completed` (nível `info`, também em 4xx/5xx; o 5xx já tem a linha `error` do tratador), com `req.method`, `req.rota` (template da rota, ex.: `/api/exemplos/:id`), `req.remoteAddress` (IP, mantido por decisão do responsável e sujeito aos 30 dias abaixo), `res.statusCode` e `responseTime` (ms). **Sem URL concreta**: nem query string nem valores de parâmetro de rota. Só no 404 (`req.rota: null`) sai `req.caminho`, o path sem query, truncado em 200 caracteres. Sem headers nem corpo.
   - Feito com `LogController` próprio (`LogCitmail`, opção `logController` do Fastify): `incomingRequest` e `routeNotFound` não logam (a linha padrão do 404 leva a URL crua com query) e `requestCompleted` monta a linha única. Não se usa `disableRequestLogging`: está deprecado no Fastify 5.12 (FSTDEP023) e calaria também os logs de erro de stream, de `writeHead` e de serializer, que continuam herdados.
   - Cliente que desiste antes da resposta gera `request aborted` (hook `onRequestAbort`), com `reqId` e `req.rota`.
   - `GET /api/health` roda com `logLevel: 'warn'`: o monitoramento externo (ADR 0011) chama a rota a cada minuto; a falha (`warn` "banco indisponível no health") continua no log.
   - **Máscara por nome de campo** (`redact`, censor `[mascarado]`, valor inteiro substituído, inclusive objeto), não por padrão de valor (regex de CPF em todo valor custaria CPU em toda linha e daria falso positivo em ids e valores). Lista `camposSensiveis` (41 nomes) na raiz, em `*.`, `*.*.` e `*.*.*.`:
     - pedido: `senha`, `token`, `email`, `telefone`, `nome`, `cpf`, `cnpj`, `cpfCnpj`, `documento`, `razaoSocial`, `nascimento`, `dataNascimento`, `cep`, `endereco`, `logradouro`, `numero`, `complemento`, `bairro`, `cidade`; ViaCEP: `localidade`;
     - credenciais: `password`, `authorization`, `accessToken`, `access_token`, `refreshToken`, `apiKey`;
     - cliente e pagamento do Asaas: `name`, `phone`, `mobilePhone`, `company`, `postalCode`, `address`, `addressNumber`, `complement`, `province`, `cityName`, `additionalEmails`, `municipalInscription`, `stateInscription`, `creditCard`, `creditCardToken`. Ficam fora, para a #64 revisar: `description`, `observations`, `groupName` e `externalReference` (texto livre).
     - Mais `req.headers.cookie`, `req.headers.authorization`, `req.headers["asaas-access-token"]`, `res.headers["set-cookie"]` (defesa: o serializer não loga headers) e `err.detail|where|parameters|hint|internalQuery|query` do `pg`, também em `err.cause.*` (o serializer `err` do pino copia a `cause` atribuída que não é Error).
   - **Fora da máscara, com motivo:** `uf`, `estado` e `state` (27 valores, pouco identificáveis sozinhos e úteis para operação; cidade e CEP ficam mascarados). Nomes só do formulário de cartão (`cartao`, `numeroCartao`, `cvv`, `validade`, `ccv`, `creditCardHolderInfo`): o checkout é hospedado no Asaas e a API não recebe número completo nem CVV (o `checkout.html` é adaptado na #63). Pelo webhook, porém, chegam os 4 finais e o `creditCardToken` (que permite cobrar de novo), por isso `creditCard` e `creditCardToken` estão mascarados. Se alguma história passar a receber dado de cartão na API, a lista e este item são revistos nela.
   - **Limites aceitos:** 5º nível não é mascarado; o `redact` diferencia maiúsculas (`CPF` e `Authorization` não casam), então campo novo entra com o nome exato; homônimos técnicos, se existirem, também são mascarados (ex.: um `name` próprio de erro, `numero` técnico, `address`, `token`): campo técnico usa nome distinto (ex.: `numeroPedido`). Dado pessoal dentro de `err.message` não é mascarado: tratadores logam códigos, não mensagens de driver. `err.message` e `err.stack` do `pg` podem repetir o valor enviado (ex.: `invalid input syntax for type uuid: "..."`), por isso o tratador de erro de repositório deve logar `code` e `routine`, não a mensagem do driver (hoje o `erro não tratado` loga o `err` inteiro). Dois avisos internos do Fastify em nível `warn` (resposta enviada duas vezes, `FST_ERR_REP_ALREADY_SENT`) levam a URL crua com query; só disparam por bug de código. No 404, `req.caminho` guarda os segmentos do path em claro (truncado em 200, sem query); a #64 avalia mascarar segmentos com dígitos ou `@`.
   - **Custo medido** (uma vez, 10 mil linhas com objeto de 3 níveis para stream nulo, pino 10.3.1, Node 24, Intel Xeon E-2388G com 1 vCPU, mediana de 5 rodadas): sem `redact` ~1,6 µs/linha; `redact` anterior (8 nomes × 3 níveis, 34 caminhos) ~12 µs/linha; com 39 nomes × 4 níveis (166 caminhos) ~110 µs/linha (cerca de 9×). A configuração atual tem 180 caminhos (41 nomes × 4 níveis, 4 de headers e 12 de erro do `pg`, em `err.*` e `err.cause.*`) e não foi medida de novo: o custo cresce na proporção dos caminhos com curinga; a 10 linhas/s são ~1 ms de CPU por segundo. **Aceito pelo responsável em 2026-09-29** (acima do teto de 2× do plano da CIT-55, que era arbitrário): a proteção dos 4 níveis vale mais que o custo absoluto; reavaliar se o volume de log crescer.
   - **Webhook do Asaas:** o evento só vai para o log por `resumoEventoAsaas(evento)` (`api/src/asaas/resumo.js`), que devolve só `event`, `paymentId`, `paymentStatus` e `billingType`. Nunca `request.body`, o `payment`/`customer` inteiro nem o header `asaas-access-token`. A máscara é rede de segurança, não permissão para logar o corpo. Coerente com o ADR 0005 (item 6).
   - **Jobs:** o `reqId` da requisição vai nos dados do job da fila (`job.data.requestId`) e no registro do evento (ADR 0005). `executarJob({ nome, correlacaoId, log }, fn)` (`api/src/jobs/executar.js`) cria `log.child({ reqId: correlacaoId, job: nome })` (sem `correlacaoId`, UUID novo) e registra `job iniciado`, `job concluído` (com `duracaoMs`) ou `job falhou` (`error`, relançando o erro para a nova tentativa da fila). `log` é o logger raiz (`app.log` ou o do worker), nunca `request.log`, que já tem `reqId`. Os dados do job não são logados. **Trade-off:** AsyncLocalStorage com `mixin` do pino daria `reqId` a qualquer log feito durante o job (inclusive de bibliotecas, como o pool do `pg`); o id explícito depende de disciplina (logar pelo `log` recebido em `fn`), em troca de não ter contexto implícito nem o custo de ALS em toda requisição. A requisição só enfileira (CIT-56): `POST /api/exemplos/job` (só fora de produção) responde 202 com o `jobId`, o worker roda o job com `reqId` igual ao `x-request-id` e cada tentativa que falha gera **uma** linha `error` (`job falhou`), sem `erro não tratado`.
   - **Resumo do painel (CIT-73):** a falha da fatura sai como `fatura indisponível` (`warn`) só com `codigo` (`tipo` do `ErroAsaas`, ou `sem_adaptador` ou `excesso_assinaturas`), e a falha do banco como `falha ao montar o resumo do painel` (`error`) só com o código. Nunca domínio, e-mail, ids do Asaas nem valores.
   - **Faturas do painel (CIT-86):** a falha do Asaas sai como `faturas indisponíveis` (`warn`) só com `codigo` (`tipo` do `ErroAsaas`, `sem_adaptador` ou `excesso_assinaturas`), e a falha do banco como `falha ao listar as faturas do painel` (`error`) só com o código. Nunca ids do Asaas, URLs, valores, e-mail nem domínio.
   - A query string não leva segredo: o token de senha vai no fragmento da URL (ADR 0008). Mesmo assim, a query não vai para o log.
   - **Retenção dos logs técnicos: até 30 dias, em journald**, um namespace por ambiente (homologação e produção na mesma VPS, ADR 0006): `citmail` (produção) e `citmail-homolog` (homologação). Configuração versionada em `api/deploy/journald-namespace.conf` (`Storage=persistent`, `MaxRetentionSec=29day`, `MaxFileSec=1day`, `SystemMaxUse=1G`, `ForwardToSyslog=no`: encaminhar ao syslog levaria o log para a retenção do logrotate, fora dos 30 dias), instalada como `/etc/systemd/journald@<namespace>.conf`; a unidade systemd da API e a do worker usam `LogNamespace=<namespace>` e a consulta é `journalctl --namespace=<namespace>`. O journald apaga arquivo inteiro: 29 dias mais arquivo de até 1 dia dá até 30. `SystemMaxUse` é teto de disco por namespace. Premissa: systemd ≥ 245 na VPS. Aplicação e verificação na VPS ficam com a #57/#93, assim como o log de acesso do Caddy (desligado ou com os mesmos 30 dias, porque guarda IP e URL com query). Os 6 meses do Marco Civil ficam com a auditoria (item 7).
9. **Retenção e LGPD** (prazos propostos, a confirmar pelo responsável):
   - Auditoria: IP guardado em claro por 6 meses (guarda de registros de acesso do Marco Civil da Internet, art. 15); depois pseudonimizado por truncamento (ex.: `/24` no IPv4, `/48` no IPv6), não apagado: `ip` nulo só vale para autor `sistema` (`CHECK`). O registro em si fica 5 anos.
   - Sessão: no máximo 8 h no Redis (ADR 0008); IP e agente de usuário somem com ela.
   - Evento bruto do Asaas: 90 dias (ADR 0005).
   - Exclusão de dados (E6-H3): a anonimização do cliente não apaga a auditoria. A auditoria só tem ids, IP (pseudonimizado após o prazo) e `detalhes` sem dado pessoal; referencia o alvo sem chave estrangeira, e o registro sobrevive à anonimização.

**Redis:** escuta só na interface de loopback, com `protected-mode` ligado e autenticação por senha ou ACL. A senha fica em arquivo `chmod 600`. Sem porta aberta no firewall. Persistência e política de memória no ADR 0006.

```js
// Ilustrativo: máscara no logger (lista completa no item 8 e em api/src/log.js)
const camposSensiveis = ['senha', 'token', 'email', 'cpfCnpj', 'creditCardToken' /* ... 41 nomes */]
redact: {
  paths: [
    ...camposSensiveis, ...camposSensiveis.map(c => `*.${c}`),
    ...camposSensiveis.map(c => `*.*.${c}`), ...camposSensiveis.map(c => `*.*.*.${c}`),
    'req.headers.cookie', 'req.headers.authorization',
    'req.headers["asaas-access-token"]', 'res.headers["set-cookie"]'
  ],
  censor: '[mascarado]'
}
```

## Justificativa

- Tabela só de inclusão impede que um erro ou invasão na aplicação apague o rastro, e permite consulta por SQL no mvp.
- Contador no Redis tem expiração nativa e já é dependência decidida.
- `trustProxy` restrito evita que o atacante escolha o próprio IP e escape do limite de taxa.
- Resposta igual e tempo igual para conta existente e inexistente não revelam quem é cliente.
- Recuperação de senha fora do bloqueio de login reduz o dano do bloqueio forçado por terceiros.
- Cabeçalhos de segurança fecham clickjacking (`frame-ancestors`), rebaixamento para HTTP (HSTS) e interpretação errada de tipo (`nosniff`).
- O mesmo `requestId` da requisição ao job liga falhas de pagamento e de provisionamento a uma causa.
- Redis sem autenticação e exposto é vetor comum de invasão; aqui ele guarda sessão e fila.
- Prazos de retenção limitam o dado pessoal guardado ao necessário (LGPD), sem perder o rastro exigido.

## Consequências

- Duas permissões de banco distintas: a de migração (dona das tabelas) e a da aplicação (restrita na auditoria).
- Pseudonimizar o IP da auditoria exige uma rotina com permissão própria de `UPDATE` só na coluna `ip`, separada do usuário da aplicação, que age com `SET ROLE <banco>_retencao`.
- Máscara de log por lista de caminhos exige manutenção quando surgir campo sensível novo ou nível mais fundo.
- Bloqueio por conta ainda permite que um atacante trave o login de outra pessoa por 15 min; a recuperação de senha continua livre. Aceito no mvp; CAPTCHA está fora do escopo da E6-H4.
- Limite por IP (CIT-78) depende do `request.ip` certo: na publicação (#57), conferir que o Caddy fala com a API pelo loopback (senão todos caem no bucket do IP do Caddy) e acrescenta exatamente um salto ao `X-Forwarded-For` (senão o `request.ip` pode ser um valor forjado). IP compartilhado (NAT de escritório ou de operadora) pode chegar ao limite por IP; aceito, os limites ficam em constantes para ajuste.
- Enquanto o painel estiver no GitHub Pages, parte dos cabeçalhos do painel não se aplica.
- Os prazos de retenção entram em "Decisões em aberto" do README até o responsável confirmar.

## Revisões

- 2026-09-25: criação (CIT-47).
- 2026-09-25: ajustes da revisão (CIT-47).
- 2026-09-26: aceito pelo responsável (CIT-47). Itens em "Decisões em aberto" do README e revisões previstas pela #48 continuam valendo.
- 2026-09-27: item 8 detalhado (CIT-55): log de requisição em uma linha com rota, status, duração e IP, sem URL concreta; máscara ampliada para 41 campos (dados pessoais do pedido e do cliente do Asaas e token de cartão do webhook) em 4 níveis; webhook do Asaas logado só pelo resumo resumoEventoAsaas; correlação de job por id explícito; retenção dos logs técnicos de até 30 dias em journald, com um namespace por ambiente (decisão do responsável).
- 2026-09-29: ajustes da revisão do item 8 (CIT-55): custo de ~9× do `redact` aceito pelo responsável; inscrições municipal e estadual do Asaas incluídas na máscara (41 campos); `err.cause.*` do `pg` na máscara; `ForwardToSyslog=no` no journald e `LogNamespace=` também na unidade do worker; limites registrados (mensagem do `pg`, avisos internos do Fastify com URL crua, segmentos do path no 404).
- 2026-09-30: item 5 estendido (CIT-49): CSP por `<meta>` na landing e no checkout, sem handler nem script inline; dívida do `style-src 'unsafe-inline'` (#152); mudanças futuras do `connect-src` (API) e do `img-src` (QR Code Pix).
- 2026-09-30: item 5 (CIT-52): landing e checkout sem Google Fonts; `style-src` sem `fonts.googleapis.com` e `font-src 'self'`, com as fontes em `assets/fonts/`.
- 2026-09-30: item 5 (CIT-156): login e painel com as fontes locais; nenhuma página carrega o Google Fonts. CSP do login e do painel fica com a #158.
- 2026-10-01: item 8 (CIT-56): a rota de exemplo de job só enfileira; uma linha `error` por tentativa que falha.
- 2026-10-01: item 5 (CIT-158): login e painel com a CSP por `<meta>` da landing, sem handler nem script inline; delegação limitada no DNS do painel e escape do texto do usuário.
- 2026-10-02: item 5 (CIT-152): `style-src` sem `'unsafe-inline'` nas quatro páginas; CSS em `assets/<página>.css`, pop-up do boleto com `assets/boleto.css`, sem `style=` nem `<style>` em HTML; dívida do item resolvida.
- 2026-11-18: item 7 (CIT-58): tabela `auditoria` só de inclusão, com papel da aplicação por banco (`<banco>_aplicacao`, `SELECT` e `INSERT`) e trigger como segunda camada; exceção do trigger só para a coluna `ip` do papel `<banco>_retencao` (papel e rotina de retenção pendentes); garantia contra a aplicação completa só depois da #57; recusa de chave proibida em `detalhes`. Ajustes da revisão: `INSERT` por coluna, `ocorrido_em` forçado por trigger, triggers `ENABLE ALWAYS`, `search_path` fixo, IP pseudonimizado por truncamento (não apagado) e rotina de retenção com `SET ROLE`.
- 2026-11-25: item 4 (CIT-71): a trava que recusa `PAINEL_HABILITADO` em produção só cai quando, além do login, `POST /api/painel/senha/esqueci`, `/validar` e `/definir` estiverem no limitador da CIT-78, por IP e por HMAC do e-mail (nunca o e-mail cru no Redis). Hoje o "esqueci" só tem os limites por conta no banco (um pedido a cada 5 min e 5 abertas), e o `definir` roda o Argon2id depois de um token válido, sem limite de taxa.
- 2026-11-29: item 4 implementado (E6-H4, CIT-78), em `api/src/painel/limitador.js`:
  - Limites em janela fixa de 15 min a partir da 1ª tentativa (constantes `LIMITES` e `JANELA_MS`): `login` 20 tentativas por IP e 5 falhas por e-mail (o sucesso zera); `esqueci` 10 por IP e 5 pedidos por e-mail; `validar` 30 por IP; `definir` 10 por IP. Acima do limite, 429 com `Retry-After` e corpo `{ erro: 'muitas_tentativas', esperaSegundos }` (o mesmo valor, de 1 a 900; o front lê o corpo, porque `Retry-After` não é safelisted no CORS). **Exceção do "esqueci":** acima do limite por e-mail responde o mesmo 202 sem corpo, sem enfileirar (log `info` `esqueci acima do limite`), para o status não revelar nada sobre o e-mail; o limite por IP dele continua com 429. Os limites por conta no banco (#71) e o anti-spam da reemissão (#72) continuam.
  - Ordem: `Origin` → schema → Redis pronto (sessões e limitador) → limite por IP → limite por e-mail → banco → Argon2id. O 429 sai antes do banco e do hash. Erro do Redis no limitador (rejeição ou resposta fora do formato) → 503 `sessao_indisponivel` (fail closed; o log `error` leva só o código).
  - Reserva da vaga: um script Lua faz, para cada chave em ordem, `INCR`, `PEXPIRE` só na criação (ou no reparo de chave sem TTL) e para no primeiro estouro, devolvendo `{ indice, contagem, pttl }`; se o IP estoura, o contador do e-mail não sobe. A tentativa conta ao entrar, antes do Argon2id, e o limite é exato também com tentativas concorrentes. O 429 não prolonga a janela. Um 500 depois da reserva conta como falha.
  - Chaves `<FILA_PREFIXO>:limite:<rota>:<ip|email>:<HMAC-SHA256 hex>`, com o segredo `PAINEL_LIMITE_SEGREDO` (ADR 0008). E-mail normalizado igual ao banco (tira só espaços U+0020 das pontas e passa a minúsculas). IP: sem zone id, IPv4 mapeado vira IPv4, IPv6 reduzido ao /64. Nunca e-mail ou IP em claro no Redis nem no log.
  - E-mail do login e do "esqueci" só em ASCII imprimível, com espaços só nas pontas: fora disso, 400 do schema, antes do Redis, igual para qualquer e-mail. Nenhuma conta tem e-mail fora do ASCII (o checkout exige `format: 'email'`).
  - O bloqueio do login não afeta `esqueci`, `validar` nem `definir` (chaves separadas por rota), e um `definir` bem-sucedido apaga a chave de login do e-mail da conta (a falha da remoção vai ao log `warn` e a resposta continua 204).
  - Auditoria: um `conta_bloqueada` quando a 5ª falha do e-mail na janela termina em 401, com autor `sistema` (quem bloqueia é o servidor; é também a única forma de `autor_id` nulo que os CHECK aceitam fora de `login_falhou`), alvo a conta, `resultado = 'sucesso'` e `detalhes: { motivo: 'tentativas' }`, para conta em qualquer estado (`ativa`, `sem_senha`, `suspensa`, `cancelada`), sem mudar a resposta. E-mail inexistente não tem alvo: só o log `info` `bloqueio sem conta`. Um 500 na 5ª tentativa (ex.: banco fora depois da reserva) não audita: a 6ª recebe 429, sem linha `conta_bloqueada` naquela janela. O 429 não grava `login_falhou`.
  - Risco aceito da recuperação silenciosa: 5 "esqueci" de um terceiro para o e-mail da vítima seguram a recuperação dela por até 15 min, e ela vê o 202 normal sem receber nada. Cabe na regra do ADR 0008 (não bloquear por mais que a janela); o `definir` com link já recebido continua livre. Um aviso diferenciado enumeraria o e-mail.
  - A trava de `PAINEL_HABILITADO` em produção **continua**, agora pelos pré-requisitos da publicação: o Redis e o papel de banco de produção, o transporte de e-mail de produção (CIT-57) e a liberação do responsável.
  - Verificação da publicação (#57): o proxy, em "Consequências".
- 2026-11-29: ajustes da revisão do item 4 (CIT-78):
  - A gravação do `conta_bloqueada` sai sem `await`: o 401 da 5ª falha não espera o INSERT, e o tempo de resposta não distingue conta existente de inexistente. A falha da gravação continua no log `error`.
  - Senha certa com falha ao gravar a sessão na 5ª tentativa (o mesmo 401 genérico; a vaga já foi contada): também audita `conta_bloqueada`, como a senha errada.
  - `construirApp` com `painel.sessoes` injetado e sem `painel.limitador` lança erro de configuração; o `warn` `segredo do limitador aleatório` só sai quando o app cria o limitador (com `REDIS_URL`).
  - Redis Cluster: o script recebe as chaves de IP e de e-mail no mesmo `EVAL`, que no Cluster exige o mesmo slot. Se um dia houver Cluster, as chaves passam a levar a hash tag da rota (`<prefixo>:limite:{<rota>}:...`). Hoje o Redis é uma instância só (ADR 0006).
- 2026-11-29: item 8 (CIT-73): logs do resumo do painel (`fatura indisponível` e `falha ao montar o resumo do painel`), só com o código.
- 2026-11-30: item 4 (CIT-73): limite do resumo do painel por conta da sessão, 60 por janela de 15 min, pela cota da chave do Asaas compartilhada com o checkout e o webhook.
- 2026-11-30: itens 4 e 8 (CIT-86): limite das faturas do painel por conta da sessão, 15 por janela de 15 min (até 8 chamadas ao Asaas por carga, 120 por janela); logs `faturas indisponíveis` e `falha ao listar as faturas do painel`, só com o código.
