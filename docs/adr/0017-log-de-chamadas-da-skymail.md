# 0017. Log de chamadas da Skymail e repetição segura no adaptador

Status: proposto
Data: 2026-12-10

## Contexto

A CIT-67 cria o adaptador da API da Skymail em `api/src/skymail/`. A #68 (provisionamento) é quem o usa. A PoC da CIT-48 (`docs/spikes/CIT-48-skymail.md`) mostrou o que a API aceita e o que ela não garante:

- Nenhum `POST` é idempotente.
- Há respostas ambíguas: um `DELETE` com efeito respondeu 404.
- As chamadas levam de 0,3 s a 2,5 s.
- A compra de licença é o próprio `POST /client/{id}/product`.

Duas perguntas ficaram abertas: onde registrar cada chamada, e como repetir sem duplicar nem falhar à toa.

- A tabela `auditoria` ([ADR 0013](0013-seguranca-transversal-e-observabilidade.md), item 7) guarda ações críticas de pessoas e do sistema, poucas por pedido. Uma linha por requisição HTTP, com tentativas e logins, mudaria o ritmo e a finalidade dela.
- O pool do banco é pequeno (`max: 5`, `query_timeout: 2000`).
- A fila ([ADR 0005](0005-fila-e-eventos-de-dominio.md)) só distingue `UnrecoverableError` de qualquer outro erro.

## Opções consideradas

### Opção 1: Tabela própria `skymail_chamada`, só de inclusão

Uma linha por requisição HTTP, no molde da `auditoria`. O endereço da caixa aparece só como HMAC.

### Opção 2: Reaproveitar a tabela `auditoria`

Menos uma tabela. Descartada: mistura o registro de ações com o de transporte, enche a trilha de linhas de login e de tentativa, e amarra o vocabulário de 12 ações às operações da Skymail.

### Opção 3: Só o log técnico (pino)

Sem tabela. Descartada: a retenção do journald é de até 30 dias e o log não se consulta por `correlacao_id` nem por recurso; sem isso, não se reconstrói uma falha parcial de provisionamento.

## Decisão

Proposto (CIT-67), na posição conservadora; validar a posteriori com o responsável. Opção 1.

1. **Tabela `skymail_chamada`**, separada da `auditoria`, só de inclusão: `UPDATE`, `DELETE` e `TRUNCATE` falham com `P0001`, até para o dono. Papel da aplicação (`<banco>_aplicacao`) com `SELECT` e `INSERT` só nas colunas do serviço (`id` e `ocorrido_em` ficam de fora). **Sem exceção para retenção:** quando o expurgo existir, ele nasce com papel e regra próprios, decididos naquele momento.
2. **Uma linha por requisição HTTP**, inclusive o login e cada tentativa de 429. Colunas: `operacao` (vocabulário fechado de 11 operações mais `login`, com CHECK e teste que o mantém igual a `vocabulario.js`), `metodo`, `rota_modelo` (com `{m}` e `{d}`, nunca o valor), `recurso_tipo` (`sessao`, `dominio`, `caixa`), `recurso_ref`, `caixa_hmac`, `http_status`, `resultado`, `erro_tipo`, `duracao_ms`, `tentativa`, `correlacao_id`.
   - `correlacao_id` vem do chamador (a #68 passa o mesmo que deu ao `executarJob`), porque `executarJob` entrega à função só o `log`.
   - A linha de login leva `recurso_tipo = 'sessao'`, `recurso_ref` nulo e o `correlacao_id` da operação que provocou o login.
3. **Endereço da caixa:** `recurso_ref` guarda o domínio e `caixa_hmac` guarda o HMAC-SHA256 (hex) do endereço inteiro em minúsculas, com o segredo `CITMAIL_SERVICO_EMAIL_LOG_SEGREDO` (mínimo de 32 bytes). HMAC e não SHA-256 puro, porque endereço tem pouca entropia e o hash puro se reverte por dicionário. **Sem coluna de versão do segredo:** trocar o segredo quebra a correlação com as linhas antigas. Isso é aceito.
4. **Gravação pelo pool, fora da vez da fila.** O adaptador grava depois de liberar a vez e nunca usa o `Client` de transação do chamador. Falha ao gravar não derruba a chamada: o resultado é devolvido e o log recebido registra `error` com a operação e o código, sem segredo. Pode haver chamada sem linha.
5. **Erros sem corpo.** `ErroSkymail` tem `tipo`, `code` (igual ao tipo), `status`, `repetivel` e `efeitoIncerto`. Nem a mensagem nem as propriedades levam o corpo da resposta ou o valor validado.
6. **`repetivel` e `efeitoIncerto`:**

   | Situação | `repetivel` | `efeitoIncerto` |
   |---|---|---|
   | `timeout`, `rede` (depois do envio), `http_5xx` | sim | sim, em `POST`, `PUT` e `DELETE` |
   | `limite` (429) | sim | não: o pedido não foi processado |
   | Erro antes do envio | conforme o tipo | não |
   | `resposta_invalida` (2xx sem JSON, 3xx, corpo acima de 1 MiB, propriedade criada sem TXT) | não | sim, em `POST`, `PUT` e `DELETE`; não em `GET` |
   | `conflito` após 409 num `POST` de criação seguido de 404 na consulta | sim | sim (criação possivelmente assíncrona) |
   | `http_4xx`, `nao_encontrado`, `conflito`, `recusado`, `invalido`, `nao_autorizado` | não | não |

   `resposta_invalida` num `POST` de criação sai com `repetivel: false`, mesmo com efeito incerto: decisão conservadora (falha permanente com alerta em vez de repetir às cegas); a #68 pode revisá-la.

   `repetivel` vale também para `POST` de criação, porque a repetição **consulta antes de criar** (item 8). A tradução de `repetivel` em `UnrecoverableError` é da #68: `repetivel: false` vira `UnrecoverableError`; o resto segue o backoff da fila.
7. **O cliente nunca repete um `POST` de criação** por conta própria, nem em 429. Duas exceções, ambas por 401 (pedido não processado): relogin e uma repetição. O token tem contador de geração: vários 401 simultâneos da mesma geração provocam um só login; um 2º 401 seguido na mesma chamada vira `nao_autorizado`. 429: espera `X-RateLimit-Reset` (segundos ou instante Unix), teto de 60 s (acima disso, `limite` na hora), até 3 tentativas. A fila é serial por processo, com intervalo mínimo entre envios.
8. **Consulta antes de criar**, nos três `POST` de criação (lista fechada: `POST /domain`, `POST /domain/{d}/property`, `POST /mailbox`):
   - `criarDominio`: existe com o mesmo `clientId` → `{ jaExistia: true, dominio }`; com outro `clientId` → `conflito`.
   - `criarPropriedade`: 404 na consulta → `POST`; existe com o TXT na resposta → `{ jaExistia: true, txt }`; existe **sem** TXT reconhecível → `conflito`. Escolha conservadora: sem o TXT a #68 não orienta o cliente, e repetir não o traz; a falha permanente com alerta é melhor que um sucesso vazio.
   - `criarCaixa`: existe → `{ jaExistia: true, caixa }`; na lixeira → `conflito`; nenhum `POST`.
   - 409 ou outro 4xx na resposta do `POST` → nova consulta e o mesmo tratamento, com checagem do dono no domínio. Sem recurso na consulta: o 4xx original segue; o 409 vira `conflito` repetível com efeito incerto (a criação pode ser assíncrona).
   - Domínio existente sem `clientId` na resposta → `resposta_invalida` (não `conflito`): o dono não se confirma, e o formato da resposta é risco de contrato (ver Riscos abertos).
9. **Exclusão repetível:** `excluirCaixa` com 404 no `DELETE /mailbox/{m}` consulta `/mailbox/deleted/{m}`; presente → segue (e, com `{ definitiva: true }`, remove dali); ausente → `{ jaRemovida: true }`. 404 no `DELETE /mailbox/deleted/{m}` → `{ jaRemovida: true }`. A exclusão definitiva libera a licença; quando usá-la é decisão da #68 e da #85.
10. **Compra recusada no código:** `POST /client/{id}/product` e qualquer corpo com `confirm_purchase` viram `ErroSkymail('recusado')`, sem envio.
11. **Config no worker, atrás de `CITMAIL_SERVICO_EMAIL_HABILITADO`** (desligada por padrão, em todos os ambientes, produção inclusive). Desligada, nenhuma variável da Skymail é lida e `criarAdaptadorSkymail` devolve `undefined`. Ligada, todas são obrigatórias e, em produção, a base só pode ser `https://api.skymail.net.br` (desde a CIT-493, sempre com `/v1`: a variável aceita a origem com ou sem ele, e a API da Skymail só atende sob esse caminho). Só o worker chamava a Skymail na CIT-67; intervalo padrão de 1000 ms (1100 ms, mínimo e padrão, desde a CIT-82).

    **Emenda (CIT-82): a API também chama, só para trocar a senha de uma caixa.**
    - A API monta o adaptador com a mesma flag e as mesmas variáveis do worker, lidas só com `PAINEL_HABILITADO`. A rota recebe uma fachada congelada que só tem `trocarSenha` (`criarFachadaTrocaSenha`); as outras operações, o adaptador e o segredo do HMAC não chegam a ela.
    - A chamada é síncrona, porque a fila deixaria a senha no Redis. Vai com `repetir: false` e prazo total de até 15 s (espera na fila do processo, login e `PUT`). Prazo vencido antes do envio não envia nada; durante o envio, o efeito é incerto.
    - **Custo:** o processo da API, exposto à internet, passa a guardar a credencial da revenda. A superfície de ataque cresce e a credencial é a mesma do worker. A fachada limita o código da rota, não um invasor com execução no processo.
    - **Reautenticação:** a rota exige a senha do painel, para uma sessão roubada não bastar. São até 5 falhas por conta a cada 15 min.
    - **Concorrência:** uma troca por conta por vez (trava `senha_caixa`). Continua sem `travaSkymail`: um job do worker pode alterar a mesma caixa ao mesmo tempo, mas nenhum deles troca a senha.
    - **Intenção na auditoria:** grava-se antes do `PUT` uma linha `senha_trocada` com `resultado = 'falha'` e `detalhes = { etapa: 'intencao', incerto: true }`. Uma ação própria exigiria trocar o CHECK da `auditoria`, que outras histórias em andamento também alteram.
    - **Melhoria futura: processo separado para a credencial da revenda.** Um serviço local, sem porta pública, guardaria a credencial e aceitaria só a troca de senha. A API deixaria de ter a credencial, e um invasor com execução nela não alcançaria as outras operações.
    - **Sessão própria:** a API faz o próprio login e não divide token com o worker. Se a Skymail mantiver uma só sessão por credencial, um derruba o token do outro e o 401 provoca novo login. Validar em homologação.

### Requisitos para a #68

O adaptador **não é seguro sob concorrência no mesmo recurso**: a fila serializa requisições, não operações. Consulta e criação de dois jobs sobre o mesmo recurso podem se cruzar. A #68 precisa:

1. **Exclusão mútua por recurso:** um `jobId` por recurso, ou `pg_advisory_xact_lock` pela chave do recurso.
2. **Atraso mínimo de 30 s antes de recriar** depois de `timeout` ou 5xx num `POST` de criação. A Skymail pode aplicar o `POST` de forma assíncrona, e um `GET` logo depois pode dar 404 e gerar duplicata. O 409 vira `jaExistia`, mas não cobre toda a janela.
3. **Nunca segurar transação do banco durante chamada à Skymail.** A chamada chega a dezenas de segundos (429 com espera, timeout de até 30 s) e o pool tem 5 conexões.
4. **Traduzir `repetivel`** em `UnrecoverableError` (item 6) e passar o mesmo `correlacaoId` ao `executarJob` e ao adaptador.
5. **Validar em homologação, antes de ligar a flag,** o formato real de `GET /domain/{d}`, `GET /mailbox/{m}` e `GET /domain/{d}/property`. A PoC não os verificou. A divergência pode bloquear domínio novo: sem `clientId` no `GET /domain/{d}`, `criarDominio` falha com `resposta_invalida` até o adaptador ser ajustado.

## Justificativa

- Tabela própria mantém a `auditoria` enxuta e dá uma trilha de transporte consultável por correlação e recurso, com a mesma garantia de só-inclusão.
- Como nenhum `POST` é idempotente, a segurança vem de consultar antes e de decidir pelo estado lido, como o [ADR 0005](0005-fila-e-eventos-de-dominio.md) já pedia. O cliente repetir `POST` sozinho seria a fonte de duplicatas.
- Falhar permanentemente com alerta (propriedade sem TXT, caixa na lixeira, dono diferente) é mais barato que um sucesso que esconde o defeito.

## Consequências

- Cada chamada à Skymail deixa linhas em `skymail_chamada`; a tabela cresce sem expurgo até haver história de retenção.
- Trocar `CITMAIL_SERVICO_EMAIL_LOG_SEGREDO` quebra a correlação dos endereços com as linhas antigas.
- A fila serial bloqueia todas as chamadas do processo durante a espera de um 429 (até 60 s) ou de um timeout. No worker, isso é aceitável. Na API (CIT-82), cada troca de senha desiste no prazo de 15 s. O intervalo entre envios vale por processo. O limite da Skymail é de 120 por minuto para os dois juntos; com pelo menos 1100 ms, cada um fica em até 54 por minuto. Se um 429 segurar a fila além do prazo, a API responde 503 na hora.
- Os nomes `CITMAIL_ADMIN_USERNAME`, `CITMAIL_ADMIN_PASSWORD` e `CITMAIL_PRIVATE_KEY` destoam dos `ASAAS_*`; ficam assim para reaproveitar o cofre da PoC.
- Não há rota HTTP, consumidor de fila nem instância do adaptador nesta história; a #68 liga a flag e instancia.

## Riscos abertos

- **Formato de `GET /domain/{d}/property` não verificado:** o stub reproduz a premissa (404 sem propriedade; 200 com o TXT).
- **Formato de `GET /domain/{d}` e `GET /mailbox/{m}` não verificado:** o dono do domínio é lido de `clientId` ou `client_id`; ausente, `criarDominio` falha com `resposta_invalida` (requisito 5 da #68).
- **Contrato aproximado da OpenAPI:** nomes de campos de `POST /mailbox`, da propriedade e o formato do 409 podem divergir; os testes provam o contrato do stub.
- **Expiração do `jti` desconhecida:** o relogin por geração cobre; `operacao = 'login'` permite medir.
- **Retenção de `skymail_chamada`:** pendência no README (sem expurgo, a tabela só cresce).
- **Limitador global:** segue pendente. Desde a CIT-82, API e worker chamam a Skymail sem um limite comum no Redis.

## Revisões

- 2026-12-10: criação (CIT-67).
- 2026-12-10: revisão da CIT-67 — tabela do item 6 (`resposta_invalida` com efeito incerto em escrita; 409 seguido de 404), 4xx no `POST` de criação refaz a consulta, dono ausente vira `resposta_invalida`, e requisito 5 ampliado.
- 2026-12-15: item 11 (CIT-82): a API troca a senha da caixa por uma fachada só com `trocarSenha`; custo da credencial na API, ausência de `travaSkymail` e limitador global pendente registrados. Revisão: senha do painel, trava por conta, intenção na auditoria, intervalo de 1100 ms e processo separado como melhoria futura.
- 2026-12-15: CIT-472: o provisionamento da #68 aceita domínio novo com registro baixado pela equipe (todos os domínios novos do pedido), disparado por `dominio_registrado`, e exige a assinatura de contas vigente; as regras de consulta antes de criar, reserva e trava não mudam.
