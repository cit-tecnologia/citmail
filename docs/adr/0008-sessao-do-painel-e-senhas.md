# 0008. Sessão do painel e armazenamento de senhas

Status: aceito
Data: 2026-09-25

## Contexto

O titular entra no painel com e-mail e senha (E5-H1). Os critérios pedem sessão em cookie `HttpOnly`, `Secure` e `SameSite`, logout que invalida a sessão no servidor e senha guardada com Argon2 ou bcrypt. O briefing exige hash seguro, bloqueio após falhas de login e auditoria.

O briefing cita JWT (JSON Web Token) para autenticar o "usuário de painel na API". Esse JWT é da API da Skymail: a CIT o monta com a chave da Skymail para chamar a API dela, no servidor. Ele não autentica o titular no painel CITMail e nunca chega ao navegador.

Painel e API ficam no mesmo site (`*.citmail.com.br`), conforme o ADR 0007.

## Opções consideradas

### Opção 1: Cookie com id opaco e sessão no Redis
O cookie leva só um id aleatório. Os dados da sessão ficam no Redis, com expiração. Revogar é apagar a chave.

### Opção 2: JWT próprio em cookie
O cookie leva um token assinado com os dados da sessão. Não exige consulta a cada requisição, mas revogar antes do vencimento exige lista de bloqueio, que é uma sessão no servidor com outro nome.

### Opção 3: Sessão no PostgreSQL
Igual à Opção 1, com a sessão numa tabela. Não adiciona dependência, mas põe uma escrita no banco a cada requisição (renovação da inatividade) e exige limpeza de sessões vencidas.

Para o hash de senha, as opções são Argon2id e bcrypt, ambas aceitas pelo briefing.

## Decisão

Proposto: Opção 1, com Argon2id.

Cookie:

- Nome `__Host-citmail_sessao`, `Path=/`, sem `Domain`, `HttpOnly`, `Secure`, `SameSite=Lax`.
- Valor: id opaco de 32 bytes aleatórios (`crypto.randomBytes`), em base64url.
- Id novo no login e de novo após o 2FA (E5-H11): a sessão anterior é apagada (evita fixação de sessão).

Sessão no Redis (a mesma instância da fila, configurada no ADR 0006):

- Chave pelo hash SHA-256 do id, para que um dump do Redis não entregue sessões válidas.
- Dados: id do cliente, criação, último acesso, IP e agente de usuário do login.
- Expiração por inatividade (proposta: 30 min) e absoluta (proposta: 8 h). Valores finais na E5-H1. A sessão não fica guardada além disso: o Redis a apaga ao expirar.
- Revogação: logout apaga a sessão; troca ou redefinição de senha (E5-H2) apaga todas as sessões do cliente, por um conjunto de ids por cliente.
- Logout só por POST (GET não altera estado).

CSRF (falsificação de requisição entre sites):

- `SameSite=Lax` impede o envio do cookie em requisições vindas de outros sites, exceto navegação GET.
- Toda rota do painel que altera estado (POST, PUT, PATCH, DELETE) exige `Origin` presente e igual a uma origem do painel do ambiente (ADR 0007), com ou sem sessão já aberta. Sem `Origin` ou com outro valor, 403.
- A checagem vale também para login, verificação de 2FA (E5-H11) e logout do painel, mesmo sem sessão ainda: sem ela, uma página de terceiros poderia forçar o navegador da vítima a logar numa conta do atacante ou a se deslogar (CSRF de login), já que essas rotas não exigem o cookie de sessão para ser aceitas.
- Rotas GET não alteram estado.

Rotas isentas da checagem de `Origin` do painel (não usam o cookie de sessão), cada uma com sua autenticação:

| Rota | Autenticação |
|---|---|
| Webhook do Asaas (E3-H4) | cabeçalho `asaas-access-token`, comparado em tempo constante, e conferência no Asaas (ADR 0005) |
| `POST /api/pedidos` (E3-H2) | pública; CORS pela allow-list de origens do ADR 0007, sem cookie; chave de idempotência e limite de taxa |
| `POST /api/orcamento` (E3-H1) | pública; allow-list do ADR 0007, sem cookie |
| `GET /api/dominios/disponibilidade` (#90) | pública; allow-list do ADR 0007, sem cookie; limite de taxa (ADR 0009) |

Login, verificação de 2FA, logout do painel, "esqueci a senha" e definição de senha por link **não** estão na tabela acima: mesmo sem sessão, entram na regra geral de `Origin` do primeiro item (as rotas de senha saíram da tabela na revisão da CIT-71).

Link de definição ou redefinição de senha (E5-H2, E7-H3):

- O token vai no fragmento da URL (depois de `#`), que o navegador não envia ao servidor: não aparece no log do Caddy, do pino nem no cabeçalho `Referer`.
- A página do painel lê o fragmento, apaga-o da barra de endereço e envia o token por POST, no corpo.
- Só o hash do token é gravado (tabela de solicitação de senha, anexo de modelo de dados).

Senhas:

- Argon2id com os parâmetros mínimos recomendados pela OWASP (Password Storage Cheat Sheet): m=19 MiB (19456 KiB), t=2, p=1.
- Os parâmetros ficam no próprio hash. Se forem elevados, a senha é refeita no próximo login.
- Sem enumeração de contas (E5-H1, E5-H2):
  - Login com e-mail inexistente roda Argon2id contra um hash falso fixo, para o tempo de resposta não revelar se o e-mail existe.
  - Mensagem, código HTTP e contador de falhas iguais para e-mail inexistente e senha errada.
  - "Esqueci a senha" responde sempre igual; só contas existentes geram `definicao_senha_solicitada`.
  - A gravação da solicitação e a publicação do evento acontecem fora do caminho da resposta (job da fila, depois de responder): se só acontecessem para conta existente antes de responder, o tempo de resposta revelaria o que a mensagem igual já esconde.
- Bloqueio por tentativas e limite de taxa no ADR 0013 (item 4, implementado na CIT-78).

```js
// Ilustrativo (biblioteca argon2 do npm)
const hash = await argon2.hash(senha, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
```

## Justificativa

- Id opaco não carrega dado do cliente e é revogável na hora, o que atende ao logout da E5-H1 e à troca de senha da E5-H2.
- O Redis já está decidido para a fila, tem expiração nativa e aguenta a renovação a cada requisição sem pesar no PostgreSQL.
- `HttpOnly` tira o cookie do alcance do JavaScript da página.
- Argon2id resiste melhor a ataque com GPU que bcrypt, por exigir memória.
- Token no fragmento não passa por nenhum log de servidor nem pelo `Referer`, sem depender de máscara de query.
- Checagem de `Origin` só nas rotas de cookie evita bloquear o webhook e as rotas públicas da landing, que têm autenticação própria ou nenhuma credencial.

## Consequências

- Se o Redis cair, todos saem do painel. Aceito no mvp; o Redis precisa de persistência e proteção (ADRs 0006 e 0013).
- Cada requisição autenticada consulta o Redis.
- Argon2id com 19 MiB por hash limita logins simultâneos pela memória da VPS; considerar no teste de carga (E2-H12). O hash falso do login inexistente custa o mesmo.
- Biblioteca nativa (`argon2`) exige compilação ou binário pré-compilado na VPS.
- O 2FA (E5-H11) entra como etapa extra antes de criar a sessão definitiva.
- O link de senha exige JavaScript na página de definição; sem ele, o token não chega à API.
- Rota nova que use o cookie entra automaticamente na checagem de `Origin`; rota nova isenta precisa entrar na tabela acima, com sua autenticação.

## Revisões

- 2026-09-25: criação (CIT-47).
- 2026-09-25: ajustes da revisão (CIT-47).
- 2026-09-26: aceito pelo responsável (CIT-47). Itens em "Decisões em aberto" do README e revisões previstas pela #48 continuam valendo.
- 2026-11-24: implementação na E5-H1 (CIT-70). Valores finais e detalhes:
  - Prazos: 30 min de inatividade e 8 h absolutas, finais para o mvp (a validar com o PO). TTL da chave no Redis = `min(30 min, criação + 8 h − agora)`; o servidor também confere os dois prazos ao ler a sessão (sessão vencida é apagada e responde 401). Cookie de sessão sem `Max-Age` nem `Expires`; logout devolve o mesmo cookie com `Max-Age=0`.
  - Redis: chave `<prefixo>:sessao:<sha256 hex do id>` gravada com `SET NX PX`; renovação só com `SET XX PX`, que não recria uma sessão apagada por logout concorrente (sem gravação, 401). Conjunto `<prefixo>:sessoes:conta:<contaId>` com o hash do id, nunca o id cru, e `PEXPIRE` de 8 h; se o registro no conjunto falhar, a chave recém-gravada é apagada e o login dá 401. Limpeza dos membros vencidos a cada login, com os `EXISTS` num só pipeline; a falha dela vai ao log e não derruba o login. Erro de comando dentro de `MULTI`/pipeline (que o `exec()` devolve em par, sem lançar) é tratado como falha. Login com cookie anterior válido apaga a sessão anterior.
  - Prefixo: reaproveita `FILA_PREFIXO` (padrão `citmail`), o mesmo que separa os ambientes da fila no Redis compartilhado (ADR 0006), em vez de uma variável própria.
  - Bibliotecas, com versão exata: `@node-rs/argon2` 2.2.2 (binário pré-compilado, sem toolchain na VPS) no lugar de `argon2`, `@fastify/cookie` 11.1.5 e `@fastify/cors` 11.3.0. Parâmetros sempre explícitos: `algorithm: 2` (Argon2id; o enum `Algorithm` da biblioteca é `const enum` do TypeScript e não existe em tempo de execução), `memoryCost: 19456`, `timeCost: 2`, `parallelism: 1`. Re-hash com parâmetros novos fica para a E5-H2 (#71).
  - Contas sem login (`sem_senha`, `suspensa`, `cancelada`) e e-mail inexistente: o mesmo 401 `credenciais_invalidas` da senha errada, sempre com uma verificação Argon2id (contra o hash falso quando não há hash ou a conta não está `ativa`). `GET /api/painel/sessao` responde 401 e apaga a sessão se a conta deixar de estar `ativa`.
  - Falhas: Redis fora do ar (ou sem `REDIS_URL`) responde 503 `sessao_indisponivel` no login e em `GET /api/painel/sessao`, conferido antes do banco e do Argon2 no login; o logout responde sempre 204 com o cookie expirado, e a falha da remoção vai só para o log. Falha do banco ao conferir a conta da sessão também responde 503. Falha ao gravar a sessão depois do Argon2 responde o mesmo 401 genérico, para o status não distinguir senha certa de errada; hash malformado no banco conta como senha errada, com uma verificação extra contra o hash falso (mesmo custo de tempo).
  - Rotas atrás de `PAINEL_HABILITADO` (desligada em produção; desligada, as rotas não são registradas e respondem 404). **Ligada em produção, a API não sobe** enquanto não houver limitador de tentativas no login (CIT-78, ADR 0013); quando ele existir, a guarda dá lugar à exigência de `REDIS_URL` e `PAINEL_ORIGENS` (o limitador veio na CIT-78, e a trava continua pelos pré-requisitos da publicação; ver a revisão de 2026-11-29). Origens do painel em `PAINEL_ORIGENS`, lista exata e subconjunto de `CORS_ORIGENS`. Em `/api/painel/*`, CORS com credenciais só para essas origens; para outra origem, nem o preflight é respondido (`OPTIONS` cai no 404), e login e logout sem `Origin` do painel respondem 403 `origem_recusada` antes do Redis e do banco. Toda resposta de `/api/painel/*` leva `Cache-Control: no-store`.
  - Auditoria: `login` e `login_falhou` (sem e-mail); logout não é auditado (ação fora do vocabulário). Sem bloqueio por tentativas nem limite de taxa ainda (ADR 0013): a configuração recusa a flag em produção até lá (bloqueio e limite vieram na CIT-78).
- 2026-11-24: implementação na E5-H2 (CIT-71). Valores finais e detalhes:
  - Tabela `solicitacao_senha` (anexo de modelo de dados): nasce no pedido **sem token** (`token_hash` nulo). Prazos pelo relógio do banco (`expira_em = now() + prazo`): 72 h para `primeiro_acesso` e 1 h para `redefinicao`, constantes no código (a validar com o PO). Tipo pela conta: sem senha → `primeiro_acesso`; com senha → `redefinicao`. Contas `sem_senha`, `ativa` e `suspensa` geram; `cancelada` e e-mail inexistente não geram nada, com a mesma resposta.
  - `criarSolicitacao` única (consumidor do primeiro acesso e job do "esqueci"), sempre na transação do chamador: trava a conta com `SELECT ... FOR UPDATE` antes de tocar em `solicitacao_senha`. Limites por conta: no máximo um pedido a cada 5 min e 5 abertas (não usadas e no prazo); acima disso, descarta em silêncio. Sem teto diário: a recuperação não pode ficar bloqueada por terceiros por mais que a janela (ADR 0013). Limite por IP fica com a CIT-78 (feito: 10 "esqueci" por IP e 5 por e-mail em 15 min, ADR 0013). Nova solicitação não invalida as anteriores abertas: elas caem quando uma é usada ou vencem.
  - Token só no envio: `emitirToken(executor, solicitacaoId)` gera 32 bytes aleatórios em base64url (43 caracteres), grava o SHA-256 hex em `token_hash` só se a solicitação estiver aberta e devolve o token cru (`null` se não estiver). Cada chamada troca o hash: o reenvio invalida o link anterior. Contrato com o envio (E7-H3, #72): (a) `executor` em autocommit (Pool ou Client fora de transação), para o hash estar confirmado antes do SMTP; (b) `null` (solicitação usada, vencida ou de conta `cancelada`) → envio `nao_enviado`, sem nova tentativa; (c) o token fica só em memória até montar o link, nunca em `refs`, log, `job.data`, evento ou auditoria; (d) quem envia grava `enviada_em` (o papel da aplicação já tem o UPDATE).
  - Primeiro acesso: consumidor `senha_primeiro_acesso` de `conta_titular_criada`, só para conta `sem_senha`, na transação do outbox. Ele e o job do "esqueci" só são registrados com `PAINEL_HABILITADO`, que o worker lê com a mesma trava da API (recusada em produção): sem o envio da #72, as solicitações venceriam sem uso. Contas criadas com a flag desligada recuperam o link pelo "esqueci" (`sem_senha` → `primeiro_acesso`).
  - "Esqueci a senha": `POST /api/painel/senha/esqueci` só enfileira o job `senha_esqueci` e responde 202 sem corpo, igual para qualquer e-mail; só a falha ao enfileirar (prazo de 2 s) muda a resposta (503), sem depender do e-mail. Exceção à regra "só ids em `job.data`": o job leva o e-mail digitado, com `removeOnComplete` e `removeOnFail`. Enquanto o job espera ou tenta, o e-mail fica no Redis e, com persistência ligada, no AOF/RDB; risco aceito (Redis só em loopback e com senha, ADR 0013). Como o job falho é apagado antes do aviso de esgotamento do worker, o próprio handler alerta na última tentativa, só com o `jobId` e o nome do job. Os dados do job não vão a log.
  - Política de senha: de 12 a 128 code points (sem normalização), diferente do e-mail da conta (comparado sem espaços nas pontas e em minúsculas), sem regra de composição. Texto único da regra: "Use de 12 a 128 caracteres, diferente do seu e-mail.". Lista de senhas vazadas fica para depois.
  - Definição: `POST /api/painel/senha/definir` confere, nesta ordem: `Origin` (403) → schema (400) → Redis pronto (503) → tamanho da senha (400) → solicitação aberta de conta não `cancelada` (410 `link_invalido`) → diferente do e-mail (400) → Argon2id. A política é sempre conferida antes de consumir o token: senha recusada não gasta o link. Depois, numa transação, com a mesma ordem de travas do pedido (conta primeiro, sem deadlock): consome o token com `UPDATE` condicional (`usada_em IS NULL` e no prazo), grava o hash e `senha_definida_em`, passa `sem_senha` a `ativa` (`ativa` e `suspensa` mantêm o estado), invalida as outras abertas da conta e audita `senha_trocada` (`detalhes: { tipo }`). Falha da auditoria desfaz tudo e responde 503, com o token preservado. Sem login automático: a página manda ao login. `POST /api/painel/senha/validar` responde 200 `{ tipo }` ou 410, sem efeito colateral.
  - Sessões amarradas à senha: depois do `COMMIT`, `encerrarTodas(contaId)` apaga, num `MULTI` com erro conferido por comando, todas as sessões da conta e o conjunto; a falha vai ao log e a resposta continua 204. Segunda defesa, independente de relógio: o login grava na sessão `senhaEm` (epoch ms de `senha_definida_em`, ou null), e `exigirSessao` (preHandler reutilizável pelas rotas autenticadas, usado por `GET /api/painel/sessao`) recusa com 401, apagando a sessão, quando a conta não está `ativa`, quando a sessão não tem `senhaEm` (anterior à CIT-71: o titular entra de novo uma vez) ou quando `senhaEm` diverge do valor atual da conta.
  - `Origin`: as três rotas de senha exigem `Origin` exato de `PAINEL_ORIGENS` (403 `origem_recusada`, antes do corpo, do Redis e do banco) e saíram da tabela de isenções. Redis fora: 503 `sessao_indisponivel` nas três, antes do banco e do hash.
  - Página `definir-senha.html`: lê `#t=<token>` para a memória e apaga o fragmento com `history.replaceState` antes de qualquer requisição; token só no corpo do POST, `referrerPolicy` e `<meta name="referrer" content="no-referrer">`. Risco residual aceito: a entrada original da URL pode ficar no histórico local do navegador até ser usada (token de uso único e prazo curto). Recarregar depois de apagar o fragmento mostra "link inválido", com "Pedir novo link".
  - Re-hash com parâmetros novos no login: fora do escopo (os parâmetros atuais são os mínimos da OWASP e não mudaram); fica para quando forem elevados.
  - Auditoria só do sucesso (`senha_trocada`); falhas de definição vão ao log.
- 2026-11-25: ajustes da revisão (CIT-71):
  - `emitirToken` não emite para conta `cancelada` (devolve `null`, contrato (b)).
  - Contrato com o envio (#72), item (e): quando o pedido de link bate no limite (5 min ou 5 abertas) e nenhuma solicitação nova nasce, o envio deve reemitir o token da solicitação aberta mais recente com `emitirToken`, para o titular não ficar sem link; o reenvio troca o hash e invalida o link anterior. Até a #72, o "esqueci" só descarta.
  - `encerrarTodas` passa a ser atômico (script Lua: `SMEMBERS`, `DEL` de cada sessão e `DEL` do conjunto), sem janela entre a leitura do conjunto e a remoção.
  - `exigirSessao` virou fábrica exportada (`criarExigirSessao({ sessoes, banco })`), para as próximas rotas autenticadas.
  - A trava de `PAINEL_HABILITADO` em produção só cai com o login e as três rotas de senha (`esqueci`, `validar` e `definir`) no limitador da CIT-78, por IP e por HMAC do e-mail (ADR 0013). Parte da CIT-78 cumprida em 2026-11-29; a trava continua pelos pré-requisitos da publicação.
- 2026-11-25: envio do link (E7-H3, CIT-72). Contratos (d) e (e) implementados:
  - Consumidor `email_definicao_senha` de `definicao_senha_solicitada` (só com `PAINEL_HABILITADO`): pede o e-mail `senha_primeiro_acesso` ou `senha_redefinicao` pelo tipo, com `refs = { solicitacaoId }` e chave `definicao_senha-<solicitacaoId>`. O token nasce no `carregar` do modelo, no envio, **por último**: solicitação aberta de conta não `cancelada` (senão `LINK_FECHADO`), tipo igual ao do modelo (senão `TIPO_DIVERGENTE`), destinatário válido (senão `SEM_DESTINATARIO`), `PAINEL_URL_BASE` presente (senão `SEM_URL_PAINEL`) e só então `emitirToken` no Pool (contrato (a); `null` → `LINK_FECHADO`, contrato (b)). O token fica só no link das variáveis (contrato (c)); ao handler volta só o SHA-256, que o hook `aposEnviar` usa para gravar `enviada_em` com `UPDATE ... WHERE token_hash = $2` (contrato (d)): se outro envio já trocou o hash, `enviada_em` fica nulo e o log registra "link substituído". Transporte desligado sai antes do `carregar`: não emite token.
  - **Vale o último token emitido.** Nova tentativa (erro SMTP), nova geração (`reiniciarEnvio`) e reemissão rodam o `carregar` de novo e trocam o hash; o link anterior deixa de valer. Um crash entre o aceite do SMTP e o registro do envio reenvia com link novo, e o primeiro e-mail fica com link morto (aceito). O log "link substituído" (só `envioId` e `solicitacaoId`) registra quando o `carregar` encontra hash anterior. Dois casos aceitos: (1) num 5xx definitivo do SMTP em reenvio ou reemissão, o `carregar` já trocou o hash, então o link do e-mail anterior morre sem que saia outro; um novo "esqueci" recupera; (2) com o outbox atrasado mais de 5 min, o "esqueci" reemite antes de o consumidor pedir o e-mail original, saem 2 e-mails e vale o link do último enviado.
  - Reemissão no limite (contrato (e)), no job `senha_esqueci`, na mesma transação do pedido (conta já travada; dois "esqueci" simultâneos se serializam): lê a aberta mais recente e decide pelo `email_envio` dela, pelo relógio do banco. Não reemite com envio `pendente` vivo (sem alerta `email_parado` e criado há menos de 1 h), com envio criado há menos de 5 min em qualquer estado (`falhou` e `nao_enviado` também) ou `enviado` há menos de 5 min (`reenvio_recente`), ou sem envio e a solicitação criada há menos de 5 min (o consumidor ainda vai pedir o e-mail); sem aberta, também não. Nos demais casos (`falhou`, `nao_enviado` ou `enviado` de mais de 5 min, pendente preso, sem envio e solicitação antiga) pede o e-mail do tipo do banco com chave `senha_reenvio-<solicitacaoId>-<requestId>`. O anti-spam lê o `email_envio`, não `enviada_em`. O consumidor do primeiro acesso não reemite.
  - Texto do e-mail: link `<PAINEL_URL_BASE>definir-senha.html#t=<token>`, prazo restante (cheio a até 5 min dele, senão horas ou minutos, para baixo) e data de expiração em pt-BR no horário de Brasília; aviso "Se você não pediu, ignore este e-mail; sua senha atual continua valendo." só na redefinição. Nunca a senha nem o `senha_hash`.
  - `PAINEL_URL_BASE` (só o worker): URL absoluta com `/` no fim, sem query, fragmento nem credenciais, `https:` fora de `development`/`test` (lá também `http:` e padrão `http://127.0.0.1:4200/citmail/`). Com a flag recusada em produção, o ramo de produção fica dormente até a liberação do painel em produção (CIT-57 e decisão do responsável).
  - Motivo da trava do worker atualizado: o envio existe; a trava de `PAINEL_HABILITADO` em produção continua até o limitador da CIT-78 (login e rotas de senha; feito em 2026-11-29) e o transporte de e-mail de produção (CIT-57).
  - Alternativa considerada e não adotada: token derivado por HMAC(segredo, `solicitacaoId` + geração), que reenviaria o mesmo link sem invalidar o anterior. Exigiria segredo novo no worker e a rotação dele, e deixaria vivo um link já entregue; ficou a rotação do hash a cada emissão.
- 2026-11-29: limitador de tentativas (E6-H4, CIT-78; regras no item 4 do ADR 0013):
  - **Parte da CIT-78 cumprida:** o login e as três rotas de senha estão no limitador, por IP e por HMAC do e-mail. A trava de `PAINEL_HABILITADO` em produção continua, na API e no worker, com a mensagem `PAINEL_HABILITADO recusada em produção: faltam o Redis e o papel de banco de produção, o transporte de e-mail de produção (CIT-57) e a liberação do responsável`.
  - Segredo `PAINEL_LIMITE_SEGREDO` (só a API lê, e só com `PAINEL_HABILITADO`): base64url que decodifica para ao menos 32 bytes; obrigatório em produção (dormente enquanto a flag for recusada lá); fora dela, ausente, 32 bytes aleatórios por partida, com log `warn` `segredo do limitador aleatório` fora de `test` (sem o valor). O secret no environment só nasce quando a API for publicada (#57).
  - **Um processo, ou o mesmo segredo em todos os processos da API.** Processos com segredos diferentes dividem os contadores (cada um conta à parte). A rotação do segredo zera os contadores: as chaves antigas ficam órfãs e expiram em 15 min.
  - Senha definida libera o login: um `definir` bem-sucedido apaga a chave de login do e-mail da conta (`definirSenha` devolve também o `email`), e o bloqueio do login não afeta `esqueci`, `validar` nem `definir`.
  - 429 com `{ erro: 'muitas_tentativas', esperaSegundos }` e `Retry-After` no login, no "esqueci" (só pelo limite por IP), no `validar` e no `definir`; o "esqueci" acima do limite por e-mail responde o mesmo 202, sem enfileirar.
  - E-mail do login e do "esqueci" só em ASCII imprimível (400 do schema fora disso).
- 2026-11-29: resumo do dashboard (E5-H3, CIT-73):
  - Rota autenticada `GET /api/painel/resumo`, atrás de `exigirSessao` (herda a flag, a trava de produção e o `no-store`). Sem id, parâmetro nem query (querystring fechada: `?cliente=` dá 400). O dono dos dados é o `cliente_id` da conta da sessão, lido do banco (`buscarContaPorId` passa a trazê-lo); o `clienteId` gravado na sessão não é usado. Toda consulta filtra pelo cliente, inclusive as assinaturas de cada pedido (`a.cliente_id`). Dados de outro cliente não têm como ser pedidos: sem cookie, 401; com id no caminho, 404.
  - Estados do resumo, nesta prioridade: `suspensa`, `sem_servico`, `dominio_pendente`, `em_ativacao` e `ativa`. `suspensa` existe só no contrato até a E4-H5: hoje `exigirSessao` dá 401 a quem não está `ativa`, e abrir sessão para conta suspensa fica para aquela história. `dominio_pendente` (contas pagas e domínio novo não) leva `fatura_dominio_url`, a `url_primeira_fatura` da assinatura `dominios`, com a regra do ADR 0016 (nunca com `fatura_retida`, só host do Asaas por `https:`). O dono vem da sessão, mais forte que o token da página de status; não há chamada nova ao Asaas para essa URL.
  - A próxima fatura vem do Asaas a cada carga, tudo ou nada (ADR 0014, premissa P9; log no item 8 do ADR 0013). Falha do banco ao montar responde 503 `resumo_indisponivel`.
  - Painel: o menu fica só com o Dashboard (e o logout); as seções "Em breve" saem até as histórias que as implementam.
- 2026-11-30: faturas do painel (E5-H8, CIT-86):
  - O menu volta a ter Financeiro, ao lado do Dashboard (sob o mesmo rótulo "Principal").
  - Rota autenticada `GET /api/painel/faturas`, atrás de `exigirSessao` (herda a flag, a trava de produção e o `no-store`). Sem id, parâmetro nem query (`?cliente=` dá 400; `/api/painel/faturas/<id>` dá 404). O dono é o `cliente_id` da conta da sessão, lido do banco, como no resumo. Ordem: sessão → limite por conta (item 4 do ADR 0013) → banco → Asaas.
  - Histórico por assinatura do banco, nunca por `GET /payments?customer=`: assinaturas `ativa`, `cancelamento_solicitado` e `cancelada`, tipos `contas` e `dominios`, com `a.cliente_id` e `p.cliente_id` iguais ao da sessão, de pedidos sem `fatura_retida` em lista branca: os estados pagos e `cancelado` (este só como histórico, sem link). Fora: `aguardando_pagamento` (paga-se por `pedido.html`, ADR 0016), `criando` e `falhou_na_criacao`. Item do Asaas com `subscription` diferente da assinatura consultada, null ou ausente é descartado.
  - Resposta 200 em lista branca, fechada em todos os níveis: `{ faturas: [{ emissao, descricao, valor_centavos, vencimento, estado, pago_em?, pagar_url?, boleto_url?, comprovante_url? }], ha_mais_antigas, excesso? }`, sem ids do Asaas. `estado` por lista branca do status (`paga`, `pendente`, `vencida`, `estornada` só para `REFUNDED`, e `em_processamento` para qualquer outro); `descricao` montada pelo banco (`Contas de e-mail, mensal|anual`, `Domínios, anual`), nunca o texto do Asaas. Ordem por vencimento decrescente e, no empate, id do Asaas decrescente.
  - Links diretos do Asaas, sem proxy de PDF, pela mesma regra de `urlFaturaSegura` (ADR 0016; URL que não passa tem a chave omitida): `pagar_url` e `boleto_url` só em `pendente` e `vencida`; `comprovante_url` só em `paga` (não em `DUNNING_RECEIVED`); nenhum em `estornada`, `em_processamento` e em pedido `cancelado`. O front copia `HOSTS_FATURA` e `urlFaturaSegura`, com teste de paridade.
  - Uma chamada por assinatura, no máximo 8 por carga, tudo ou nada, com o prazo comum do resumo (ADR 0014, premissa P10). Sem assinatura elegível: 200 `{ faturas: [], ha_mais_antigas: false }`, sem chamada. Mais de 8: 200 com `excesso: true`, sem chamada ("fale com o suporte"). Asaas indisponível (falha, prazo, formato ou sem adaptador) ou falha do banco: 503 `faturas_indisponiveis`. `hasMore` em qualquer assinatura: `ha_mais_antigas: true`, sem paginação.
- 2026-11-30: dados cadastrais do painel (E5-H9, CIT-87):
  - O menu ganha "Dados cadastrais", ao lado do Dashboard e do Financeiro (sob o mesmo rótulo "Principal").
  - `GET /api/painel/dados`, atrás de `exigirSessao`, sem parâmetro nem query (`?cliente=` dá 400) e sem limitador (só banco, como `/sessao`): `{ nome, telefone, email, documento, tipo_pessoa }`, schema fechado. `email` é o da conta (`conta_titular.email`); `documento` sai mascarado (item 8 do ADR 0013). Falha do banco: 503 `dados_indisponiveis`.
  - `POST /api/painel/dados` (POST, e não PATCH: o CORS só libera GET e POST, ADR 0007), com corpo fechado `{ nome, telefone }` (os dois obrigatórios; `nome` 1-200 e `telefone` 1-20, sem caractere de controle ou invisível; campo a mais dá 400). Ordem: `Origin` (403 `origem_recusada` antes do corpo) → schema → sessão → limite por conta (item 4 do ADR 0013; 429 sem banco, trava nem Asaas) → leitura do cliente → validação → trava → Asaas → transação. O dono é o `cliente_id` da conta da sessão, nunca o corpo.
  - Validação só no painel (`api/src/painel/contato.js`; o pedido não importa nem muda): nome em NFC, sem espaços nas pontas e com os internos colapsados; telefone sem máscara (espaço, parênteses, hífen e ponto), sempre `^[0-9]{10,11}$`. Nome novo (diferente do gravado, comparados os dois normalizados: o gravado pode não estar em NFC): 2 a 100 caracteres, pelo menos 2 palavras com letra (PF e PJ, como o checkout; `Maria -` não passa), só letras, marcas, dígitos, espaço e `.,'&/()-` e nenhum invisível (U+034F, U+115F, U+1160, U+3164, U+FFA0); nome igual ao gravado passa como está e não é regravado. Erro: 400 `{ erro: 'dados_invalidos', campos: ['nome' | 'telefone'] }`. Valores iguais aos gravados depois de normalizar: 200 sem trava, Asaas nem auditoria.
  - Respostas: 200 com o mesmo corpo do GET; 409 `cadastro_anonimizado`, `cadastro_em_conferencia` (cadastro do Asaas sem conferência; ADR 0014, emenda da decisão 4) e `cadastro_em_alteracao` (trava ocupada ou compare-and-set sem linha); 503 `asaas_indisponivel` (falha, prazo ou sem adaptador), `sessao_indisponivel` (Redis da trava ou limitador fora) e `dados_indisponiveis` (banco ou auditoria); 400 do Asaas no `PUT` vira 400 `campos: ['telefone']`.
  - Trava por cliente (`api/src/painel/trava.js`): `<prefixo>:trava:dados:<clienteId>`, fora de `limite:*`, `SET NX PX` com token aleatório e TTL igual ao prazo do Asaas + 5 s; a liberação (em todo desfecho) usa Lua e só apaga a chave com o próprio token. Criada pelo app junto do limitador, na mesma conexão; `painel.sessoes` injetado exige `painel.trava`. O cliente é lido antes da trava (respostas rápidas) e relido depois dela, antes do Asaas. A transação curta tem `SET LOCAL statement_timeout` de 3 s, abaixo da folga da trava. Se o fluxo passar do TTL, outra requisição pode entrar: o compare-and-set (com `asaas_cliente_id` como lido) impede que a 2ª grave sobre valores que não leu, mas os dois `PUT` podem chegar ao Asaas e deixar o estado divergente do ADR 0014 (emenda da decisão 4), resolvido pelo reenvio do titular.
  - Auditoria `cadastro_alterado` (autor `cliente` com o id da conta, alvo `cliente`) na mesma transação do UPDATE, com `detalhes: { campos }` só dos campos de fato alterados (nunca os valores). Falhas não são auditadas, só logadas.
- 2026-12-01: solicitação de cancelamento pelo painel (E5-H10, CIT-88):
  - O menu ganha "Cancelamento", no fim, ao lado do Dashboard, do Financeiro e dos Dados cadastrais (sob o mesmo rótulo "Principal").
  - A solicitação não cancela nada: o serviço segue ativo até o fim do ciclo pago, nada muda no Asaas, no pedido nem na conta. A efetivação (assinatura `cancelada`, remoção no Asaas) é de outra história. Tabela `solicitacao_cancelamento` (anexo de modelo de dados), uma aberta por conta (índice parcial único).
  - `GET /api/painel/cancelamento`, atrás de `exigirSessao`, sem parâmetro nem query (`?conta=` dá 400) e sem limitador (só banco): `{ aberta: false }` ou `{ aberta: true, protocolo, solicitado_em, encerra_em, dominios_encerra_em?, motivo }`, schema fechado (`solicitado_em` em ISO UTC; datas `AAAA-MM-DD`; `dominios_encerra_em` só com assinatura de domínios na solicitação). Falha do banco: 503 `cancelamento_indisponivel`.
  - `POST /api/painel/cancelamento`, corpo fechado `{ motivo, comentario? }`: `motivo` em `preco`, `outro_provedor`, `encerrou_atividade`, `insatisfacao`, `problema_tecnico` ou `outro`; `comentario` até 500 caracteres, sem caractere de controle ou invisível além da quebra de linha (`\n`), aparado no servidor (vazio vira nulo) e obrigatório com `outro` (400 `{ erro: 'dados_invalidos', campos: ['comentario'] }`). Ordem: `Origin` (403 antes do corpo) → schema → sessão → limite por conta (item 4 do ADR 0013; 429 sem banco, trava nem Asaas) → validação → leitura curta → trava → releitura → Asaas → transação.
  - Elegíveis: assinaturas `ativa` (contas e domínios) do cliente, de pedidos do cliente em estado pago que têm assinatura `contas` `ativa` (mesmo filtro do resumo). Nenhuma: 409 `sem_servico_ativo`, sem trava nem Asaas.
  - Data de encerramento por assinatura (regra no ADR 0014, decisão 5, emenda da CIT-88): consultas ao Asaas em duas rodadas, tudo ou nada, com prazo total de 8 s (`CANCELAMENTO_TIMEOUT_MS`) e no máximo 8 assinaturas (`TETO_ASSINATURAS_CANCELAMENTO`); a 2ª rodada usa o prazo que sobrou da 1ª (sem sobra, 503 sem chamada). A solicitação e a resposta levam a maior data das `contas` e, à parte, a maior dos `dominios`.
  - Transação curta, sem transação aberta durante o Asaas: `SET LOCAL statement_timeout = 1500` e `lock_timeout = 1000`; 1 `SELECT` (relê a aberta e as elegíveis: conjunto diferente do lido → 409 `cancelamento_em_andamento`, log `cas_sem_linha`), `INSERT` da solicitação com protocolo e datas calculados no banco (`hoje` em `America/Sao_Paulo`), `UPDATE` das assinaturas com `WHERE estado = 'ativa'` (compare-and-set: linhas diferentes das lidas → 409), evento `cancelamento_solicitado` (anexo de eventos) e auditoria, tudo ou nada (falha → 503 `cancelamento_indisponivel`). Até 8 comandos: cada um para em até 1,5 s no servidor (espera por trava em até 1 s) e em até 2 s no cliente (`query_timeout` do pool), mais até 2 s para a conexão: pior caso 18 s.
  - Protocolo `CAN-AAAAMMDD-XXXXXXXX`: data local do banco e 8 caracteres Crockford de 40 bits aleatórios. Sem nova tentativa: 23505 no protocolo (chance desprezível) → 503 `cancelamento_indisponivel`. 23505 no índice da aberta (corrida com trava vencida ou linha inserida por fora) → releitura e 409 `cancelamento_ja_solicitado` com a existente.
  - Respostas: 201 `{ protocolo, encerra_em, dominios_encerra_em? }`; 409 `cancelamento_ja_solicitado` (com o corpo do GET), `cancelamento_em_andamento` (trava ocupada ou compare-and-set sem linha) e `sem_servico_ativo`; 503 `asaas_indisponivel` (falha, prazo, excesso de assinaturas, assinatura removida ou inativa, sem adaptador), `sessao_indisponivel` (Redis da trava ou limitador fora) e `cancelamento_indisponivel` (banco, evento ou auditoria).
  - Trava com escopo por chamada (`api/src/painel/trava.js`): `adquirir(clienteId, ttlMs, escopo = 'dados')` e `liberar(clienteId, token, escopo = 'dados')`, chave `<prefixo>:trava:<escopo>:<clienteId>`, escopos `dados` e `cancelamento` independentes (outro: `TypeError`). TTL da trava do cancelamento = tudo o que roda sob ela no pior caso (cada consulta até 2 s no cliente e cada conexão do pool até 2 s): prazo do Asaas (8 s) + releitura (2 consultas pelo pool, 2 × (2 + 2) = 8 s) + transação (18 s) + leitura da aberta depois do `ROLLBACK`, na mesma conexão (2 s) + 4 s de folga = 40 s no padrão. A leitura depois do `ROLLBACK` usa a conexão da transação: uma requisição não segura duas conexões do pool. Se o fluxo passar do TTL, o índice parcial e o compare-and-set das assinaturas impedem a 2ª solicitação e a gravação dupla.
  - Auditoria `cancelamento_solicitado` (autor `cliente` com o id da conta, alvo `conta`) na mesma transação, com `detalhes: { protocolo, motivo }`; o comentário fica só na tabela (nunca em log, evento, alerta, auditoria nem resposta). Falhas não são auditadas, só logadas.
  - Alerta à equipe pelo consumidor `alerta_cancelamento` do evento (ADR 0011) e, desde a CIT-89, e-mail ao titular com o protocolo, a data de encerramento e o destino dos dados pelo consumidor `email_cancelamento_solicitado` (ADR 0010). Desistência só pelo suporte; sem bloqueio de compra nova com solicitação aberta.
  - Resumo do dashboard: assinatura em `cancelamento_solicitado` conta como ativa (estado `ativa`, contas somadas e próxima fatura lida) até a efetivação.
- 2026-12-05: trava `cancelamento` compartilhada (CIT-83, E3-H6). A alteração da quantidade de contas da assinatura (`api/src/assinaturas/quantidade.js`, ADR 0014, emenda da decisão 5) adquire a mesma trava por cliente da solicitação de cancelamento (`<prefixo>:trava:cancelamento:<clienteId>`), com TTL de 72 s (`travaAlteracaoMs`), e a varredura de reconciliação do worker também: as duas escritas no mesmo cliente são serializadas, e o cancelamento no meio de um `PUT` deixaria o Asaas com o valor novo e a assinatura em `cancelamento_solicitado`. O cancelamento nunca é recusado por estado: no pior caso recebe o 409 transitório `cancelamento_em_andamento`. Ocupada na alteração → 409 `alteracao_em_andamento`; Redis fora → 503 `sessao_indisponivel`. `trava.js` e o cancelamento não mudam (só o comentário); rejeitados adquirir dois escopos e renomear o escopo. O resumo do dashboard soma as contas pelas quantidades atuais da assinatura (`assinatura_quantidade`) quando houver e pelo retrato do pedido quando não; add-ons seguem do retrato.
