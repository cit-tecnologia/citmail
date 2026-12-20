# Operação do CITMail: atendimento e dia a dia

História CIT-99. Para quem atende clientes e opera o sistema depois do lançamento, sem precisar conhecer o código. Cada situação diz o que conferir, qual comando usar e quando chamar o desenvolvimento.

## Antes de tudo

**O que já funciona.** No lançamento de 2026-12-18, só o site e a API básica estão no ar. Venda, painel do cliente, criação automática de contas e e-mails automáticos estão **desligados**. Até a abertura da venda, o trabalho é responder aos contatos e acompanhar os alertas de queda. As seções marcadas com **(venda)** valem a partir dela.

**Cinco regras:**

1. Dado de cliente (nome, documento, e-mail, telefone) não vai para o Telegram, o Taiga, o GitHub nem chat. Use o número do pedido ou o protocolo.
2. Nunca criar à mão, na Skymail, o domínio ou a caixa `contato@` de um pedido pendente. O sistema passa a ver conflito e o pedido trava.
3. Reprocessar **uma vez**. Se falhar de novo, chamar o desenvolvimento.
4. Não editar o banco, o arquivo `app.env` nem o Caddy. Comando SQL é sempre com o desenvolvimento.
5. Na dúvida, parar e perguntar. Nenhuma situação daqui piora por esperar 15 min, exceto queda geral.

**Palavras usadas aqui.** *Alerta*: mensagem automática no grupo do Telegram. *Job*: tarefa que o sistema executa sozinho, como enviar um e-mail. *Worker*: o programa que executa os jobs. *Protocolo*: código de um pedido do cliente (`CAN-...` para cancelamento, `EXC-...` para exclusão de dados).

## Contatos

| Para quê | Contato | Situação |
|---|---|---|
| Canal do cliente | `comercial@citmail.com.br` | em uso |
| Desenvolvimento, horário comercial | — | **PENDENTE** |
| Desenvolvimento, urgência fora do horário | — | **PENDENTE** |
| Quem tem acesso ao servidor | — | **PENDENTE** |
| Responsável por dados pessoais (LGPD) | — | **PENDENTE** |
| Suporte da Skymail (caixas de e-mail) | — | **PENDENTE** |
| Suporte do Asaas (cobrança) | — | **PENDENTE** |
| Registro.br (domínios): conta que registra | — | **PENDENTE** |
| Provedor da VPS (servidor) | — | **PENDENTE** |
| Cloudflare (DNS): quem tem acesso | — | **PENDENTE** |

Telefone e e-mail pessoal não entram neste arquivo, que é público: anotar aqui só onde encontrá-los.

## Como rodar um comando

Os comandos rodam no servidor, com um usuário que tenha `sudo`. Abrir a sessão e ir para a pasta, uma vez:

```sh
cd /srv/citmail/current
```

Todo comando deste guia tem esta forma:

```sh
sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/<nome>.js <opções>
```

- `--operador` é o seu apelido, em minúsculas e sem `@` (ex.: `ana`). Fica registrado na auditoria.
- Alguns comandos mostram antes uma linha técnica entre `{` e `}`. É normal.
- Não copiar para fora do servidor a saída dos comandos `mostrar`: ela tem dados do cliente.

| Resposta | O que significa |
|---|---|
| Mensagem de conclusão, ou só a linha entre `{` e `}` | Deu certo |
| `nada gravado` ou `nada exibido` | Nada mudou. Ler o motivo na mesma linha |
| `uso: ...` | Comando digitado errado. Comparar com o exemplo |
| `Configuração inválida`, `falha` ou `TimeoutError` | Chamar o desenvolvimento com a mensagem |

## O sistema está no ar?

Abrir no navegador, ou rodar de qualquer computador:

```sh
curl -s https://api.citmail.com.br/api/health
```

| Resposta | O que fazer |
|---|---|
| `{"status":"ok","banco":"ok"}` e o site abre | Está no ar |
| A API responde sem `"banco":"ok"` | Problema no banco. Chamar o desenvolvimento, urgente |
| Nem a API nem o site respondem | Testar em outra rede. Confirmado, chamar o desenvolvimento, urgente, e depois o provedor da VPS |
| Só o site ou só a API responde | Chamar o desenvolvimento |

**Alerta `Disponibilidade: ... estado=fora`.** Fazer o teste acima. Se tudo abre, esperar 10 min pelo `estado=normalizado`. Com `(simulado)` no fim, é teste: ignorar. Queda no site ou na API não interrompe os e-mails dos clientes, que ficam na Skymail.

**O e-mail de um cliente parou, mas o site está no ar.** Não é queda do CITMail: ver "Não recebo nem envio e-mail", abaixo.

## O que o cliente pede

### Quero contratar

**Antes da venda:** o site mostra "Contratação online em breve". Responder por `comercial@citmail.com.br`. Não prometer data.

**Depois da abertura (venda):** orientar a contratar pelo site. Nunca pedir dados de cartão.

### Paguei e a conta não foi ativada (venda)

1. Conferir no Asaas se o pagamento foi confirmado. Boleto leva dias úteis para compensar.
2. Pedido com **domínio novo** depende de registro manual: ver "Registrar um domínio novo".
3. Pedido com domínio que o cliente já tinha: a ativação leva minutos. Procurar no Telegram um alerta `Provisionamento parado` ou `Job falhou` com o número do pedido.
4. Pago há mais de 1 hora, sem alerta e sem ativação: chamar o desenvolvimento com o número do pedido.

### Não consigo entrar no painel (venda)

| O cliente vê | Orientação |
|---|---|
| Muitas tentativas | Esperar 15 min, ou usar "Esqueci a senha": definir uma senha nova libera o acesso |
| E-mail ou senha incorretos | Usar "Esqueci a senha", com o e-mail da compra |
| Link inválido ou vencido | O primeiro link vale 72 h; o de redefinição, 1 h. Só o último enviado funciona. Pedir outro |
| O e-mail com o link não chega | Conferir o spam e o endereço. Pedir de novo depois de 5 min. Persistindo, chamar o desenvolvimento |
| Só aparecem faturas em aberto | Conta suspensa por falta de pagamento: ver abaixo |

Nunca pedir a senha nem o link ao cliente.

### Minha conta foi suspensa (venda)

A suspensão ocorre quando a fatura passa 10 dias do vencimento, prazo que o desenvolvimento pode mudar. O cliente paga pelo link da fatura, e a conta volta sozinha depois da confirmação.

Pagamento confirmado no Asaas há mais de 2 h e conta ainda suspensa: chamar o desenvolvimento. Não reativar a caixa à mão na Skymail.

### Não recebo nem envio e-mail (venda)

1. A conta está suspensa? Ver acima.
2. O DNS está certo? No painel do cliente, a aba DNS mostra cada registro. O que estiver ausente ou incorreto é corrigido no provedor de domínio dele e leva até 48 h para valer.
3. Tudo certo e ainda falha: abrir chamado na Skymail.

### Quero cancelar (venda)

O próprio cliente cancela pelo painel e recebe um protocolo `CAN-...`. O serviço segue até o fim do período pago, e **o sistema encerra sozinho na data**: não há nada a fazer no Asaas nem na Skymail.

- O cliente se arrependeu: não há como desfazer pelo painel. Chamar o desenvolvimento **antes** da data de encerramento.
- Pede reembolso: levar ao responsável pelo projeto. Não há regra automática.

### Quero que apaguem meus dados (venda)

Ver "Pedidos de exclusão de dados".

## Tarefas da equipe

### Registrar um domínio novo (venda)

**Quando.** Alerta `Domínio: codigo=tarefa_registro tarefa=<número> pedido=<número>`. Prazo: 2 dias úteis; depois disso chega um lembrete por dia útil.

1. Ver o que está pendente:

   ```sh
   sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/dominio.js listar
   ```

   Pedido `cancelado` ou `expirado`: não registrar. Estado `aguardando_pagamento`: o domínio já foi pago, e as contas ainda não; registrar normalmente.

2. Ver o domínio e os dados do titular:

   ```sh
   sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/dominio.js mostrar <tarefa> --operador <apelido>
   ```

3. **Conferir no Asaas** que as duas faturas do pedido, a das contas e a dos domínios, seguem pagas, sem estorno nem contestação. Com estorno ou contestação, o sistema avisa no Telegram e mostra o pedido como `(retido: não registrar)`: não registrar e não dar baixa; ver "Pedido retido por estorno ou contestação". Se a baixa for dada mesmo assim, ela vale, e o comando responde `atenção: pedido retido`: a conta segue parada. Em `aguardando_pagamento`, conferir só a dos domínios.
4. Registrar no Registro.br em nome **do titular**, com o documento dele. Anotar a data de vencimento.
5. Só depois do registro feito, **repetir a conferência do passo 3** e dar baixa:

   ```sh
   sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/dominio.js registrado <tarefa> --expira-em AAAA-MM-DD --operador <apelido>
   ```

6. Conferir a resposta:

   | Resposta | Próximo passo |
   |---|---|
   | `pedido pago e dominio_registrado emitido` | Passo 7 |
   | `N domínio(s) do pedido ainda sem registro` | Registrar os demais |
   | `o pedido vai a pago com o pagamento das contas` | Esperar o cliente pagar |
   | `tarefa já concluída: nada gravado` | Outra pessoa já deu baixa |
   | `--expira-em inválida` | A data precisa ficar entre 300 dias e 10 anos a partir de hoje |

7. **Conferir a ativação.** Depois da baixa, o sistema cria a conta sozinho, em alguns minutos, e o cliente recebe o e-mail de conta ativada. Se chegar alerta de provisionamento, ou se o pedido não ativar em 1 h, avisar o desenvolvimento com o número do pedido. **Nunca** criar o domínio ou a caixa à mão na Skymail: isso trava a ativação.

**O domínio já foi registrado por outra pessoa:** não dar baixa. Falar com o cliente e chamar o desenvolvimento.

### Renovar um domínio (venda)

**Quando.** Alerta `renovacao_paga` ou `renovacao_pendente`, 30 dias antes do vencimento. `renovacao_pendente` é o mais comum e **não** quer dizer que o cliente deve: a fatura anual em geral ainda não venceu. Conferir no Asaas.

Com a fatura paga, renovar no Registro.br e dar baixa com o novo vencimento:

```sh
sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/dominio.js renovado <tarefa> --expira-em AAAA-MM-DD --operador <apelido>
```

A resposta é `renovação gravada`. Fatura em aberto perto do vencimento: levar ao responsável, porque domínio vencido derruba o e-mail do cliente.

### Reprocessar um job que falhou (venda)

**Quando.** Alerta `Job falhou: job=<código> tipo=<tipo> pedido=<número>`. O sistema já tentou várias vezes sozinho.

1. Conferir se a causa passou: o Asaas e a Skymail estão no ar? Reprocessar sem resolver a causa só repete a falha.
2. Rodar uma vez, com o código que está depois de `job=`:

   ```sh
   sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/reprocessar.js <código>
   ```

3. Conferir a resposta:

   | Resposta | Próximo passo |
   |---|---|
   | `job ... reenfileirado` | Foi devolvido à fila, **ainda não concluído**. Esperar 10 min: sem novo alerta, resolvido. Com novo alerta, chamar o desenvolvimento |
   | `job provisionar-... criado` | A criação da conta entrou na fila, **ainda não concluída**. Esperar 10 min, como acima |
   | `pedido inexistente` | Conferir o número do pedido no código |
   | `pedido não elegível (motivo: estado ativo)` | A conta já foi criada. Nada a fazer |
   | `pedido não elegível (motivo: dominio_novo_sem_registro)` | Falta a baixa de um domínio novo: ver "Registrar um domínio novo" |
   | `pedido não elegível (motivo: ...)`, outro motivo | Nada foi enfileirado. Chamar o desenvolvimento com o motivo |
   | `job não está em failed (estado: completed)` | Já foi concluído. Nada a fazer |
   | `job não está em failed (estado: ...)`, outro estado | Está na fila ou rodando. Esperar |
   | `job não encontrado` | Se o tipo é `senha_esqueci`, pedir ao cliente que use "Esqueci a senha" de novo. Nos demais, chamar o desenvolvimento |
   | `falha ao reprocessar: TimeoutError` | Pode ter sido aplicado mesmo assim. Não repetir: chamar o desenvolvimento |

### Ativar um add-on (venda)

**Quando.** Alerta `Add-on para ativar: pedido=<número> chave=grupoEmail quantidade=<n>`.

1. Ver o domínio e a quantidade:

   ```sh
   sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/addons.js listar
   ```

   `nenhum add-on pendente`: outra pessoa já concluiu. Pedido `cancelado`: não ativar.
2. No portal da Skymail, ativar o Grupo de E-mail para esse domínio, na quantidade indicada.
3. Só depois de ativado, dar baixa:

   ```sh
   sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/addons.js concluir <pedido> <chave> --dominio <domínio> --operador <apelido>
   ```

   A resposta é `add-on concluído: ... estado=ativo`. Com `nada gravado`, ler o motivo; `domínio diverge do pedido` pede conferir se a ativação foi no domínio certo.

**Baixa dada por engano:** o mesmo comando com `reabrir` no lugar de `concluir` devolve o add-on à lista. Ele não desfaz nada na Skymail.

**Add-ons ligados depois de um tempo desligados** (desenvolvimento): rodar uma vez `addons.js sync`, que registra os pedidos que ficaram de fora. A resposta é `pedidos registrados: <n>; com falha: 0`, e pode ser repetido.

### Pedido retido por estorno ou contestação (venda)

**Quando.** Alerta `pedido_retido_estorno` ou `pedido_retido_contestacao`. A conta não é criada enquanto o pedido estiver retido, mesmo que o pagamento volte a ser confirmado.

1. Ver os pedidos retidos:

   ```sh
   sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/retidos.js listar
   ```

2. Conferir no Asaas as duas faturas do pedido e levar ao responsável pelo projeto, que decide.
3. **Não entregar a conta:** não liberar. O pedido fica retido. As próximas cobranças **não** param sozinhas: o responsável trata a assinatura no Asaas. A caixa pode já ter sido criada na Skymail, se o estorno chegou no meio da criação; ninguém tem a senha dela. Não apagar à mão: chamar o desenvolvimento.
4. **Entregar a conta** (o pagamento está valendo, ou o responsável autorizou):

   ```sh
   sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/retidos.js liberar <pedido> --retencao <código> --operador <apelido>
   ```

   `<código>` é o da coluna `retenção` do passo 1, do mesmo dia da conferência. Se outro estorno ou contestação chegar depois, o código muda e o comando recusa: não é erro, é aviso para conferir de novo.

   | Resposta | Próximo passo |
   |---|---|
   | `retomada da criação da conta solicitada` | A conta sai em alguns minutos. Sem conta ativa em 1 h, reprocessar com `provisionar-<número do pedido>` |
   | `segue em ...` | O pedido continua o caminho normal: falta pagamento ou registro de domínio |
   | `a conta não será criada agora (motivo: ...)` | O pedido foi liberado, mas falta outra coisa. Chamar o desenvolvimento com o motivo |
   | `a retenção mudou desde a conferência` | Nada mudou no pedido. Voltar ao passo 1 |
   | `pedido não está retido` | Outra pessoa já liberou |

Se chegar outro estorno ou contestação depois, o pedido volta a ser retido.

**Reter à mão.** Estorno ou contestação visto no Asaas, sem alerta e com a conta ainda não criada:

```sh
sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/retidos.js reter <pedido> --motivo estorno --operador <apelido>
```

O motivo é `estorno` ou `contestacao`. A resposta é `retido (motivo: ...)`, com o código da retenção. `conta já ativa`: não dá para reter; levar ao responsável. Depois, avisar o desenvolvimento: o aviso do Asaas deveria ter chegado.

### Pedidos de exclusão de dados (venda)

O cliente pede pelo painel e o sistema gera o protocolo `EXC-...`. **Prazo: responder em até 15 dias.** Não há lembrete automático: rodar toda segunda-feira, mesmo sem alerta:

```sh
sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/exclusao.js listar
```

A coluna `idade em dias` conta desde o pedido do cliente. `aberta` espera decisão; `aprovada` mostra a data a partir da qual os dados são apagados. Para cada pedido `aberta`:

```sh
sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/exclusao.js mostrar <protocolo> --operador <apelido>
```

| Situação | O que fazer |
|---|---|
| `serviço ativo hoje: sim` | Responder que é preciso cancelar o serviço antes |
| `pedido em aberto: sim` | Há pedido sem pagamento. Explicar que ele precisa ser encerrado antes e chamar o desenvolvimento |
| O cliente desistiu, por e-mail | Registrar com `--motivo desistencia` |
| O responsável decidiu recusar | Responder com o motivo e registrar com `--motivo recusa` |
| Pode ser atendido | Levar ao responsável por dados pessoais. Com a decisão dele, aprovar (abaixo) |

Aprovar:

```sh
sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/exclusao.js aprovar <protocolo> --operador <apelido>
```

A resposta é só a linha entre `{` e `}`, com `pedido de exclusão aprovado`, e chega um alerta no Telegram. `serviço ativo` ou `pedido em aberto`, com `nada gravado`: ver a tabela acima. O sistema apaga os dados sozinho 30 dias depois da aprovação, ou do fim do serviço, se for mais tarde. **Depois disso não há volta.** Até lá, `recusar` desfaz a aprovação.

Recusar, ou desfazer uma aprovação:

```sh
sudo /usr/bin/node --env-file=/etc/citmail/app.env src/cli/exclusao.js recusar <protocolo> --motivo desistencia --operador <apelido>
```

A recusa que deu certo mostra só a linha entre `{` e `}`, com `pedido de exclusão recusado`. Responder ao cliente por `comercial@citmail.com.br`, citando o protocolo.

**Quem aprova e quem executa a exclusão anota** protocolo, id da conta e data num registro fora do banco. Ele é necessário se um backup for restaurado. Local e dono desse registro: **PENDENTE**.

## Alertas do Telegram

Os alertas trazem só números e códigos, nunca dados do cliente.

| O alerta começa com | O que é | O que fazer |
|---|---|---|
| `Disponibilidade` | Site ou API fora, ou de volta | Ver "O sistema está no ar?" |
| `Domínio` | Registro ou renovação a fazer | Ver as duas tarefas acima |
| `Job falhou` | Tarefa automática esgotou as tentativas | Reprocessar uma vez |
| `Provisionamento parado` | A conta do cliente não foi criada | Ver a tabela abaixo |
| `E-mail parado` | Um e-mail automático não saiu | Chamar o desenvolvimento, no mesmo dia |
| `Webhook do Asaas` com `codigo=pagamento_apos_anonimizacao` | Pagou um cliente cujos dados já foram apagados. Nenhuma conta é criada | Não reprocessar. No mesmo dia, chamar o desenvolvimento, que localiza o pagamento pelo número de `bruto=`. O responsável devolve o valor e remove a assinatura no Asaas |
| `Webhook do Asaas` com `codigo=pedido_retido_estorno` ou `pedido_retido_contestacao` | O dinheiro voltou, ou está em disputa, antes de a conta existir. A criação da conta está parada | Ver "Pedido retido por estorno ou contestação", no mesmo dia |
| `Webhook do Asaas` com `codigo=estorno_conta_ativa` ou `contestacao_conta_ativa` | O mesmo, com a conta já em uso. O sistema **não** suspende nem encerra nada | Conferir no Asaas e levar ao responsável pelo projeto, no mesmo dia |
| `Webhook do Asaas` com `codigo=estorno_nao_confirmado` | Aviso de estorno ou contestação, mas o pagamento consta como pago: pode ter sido negado ou revertido | Conferir no Asaas. Se o estorno estiver valendo e a conta não existir, reter à mão: ver "Pedido retido por estorno ou contestação". Se não estiver e chegar `Provisionamento parado` do mesmo pedido, reprocessar |
| `Webhook do Asaas` com `codigo=pagamento_de_pedido_retido` | Entrou pagamento de um pedido retido, por exemplo contestação vencida por nós | Ver "Pedido retido por estorno ou contestação". O pedido **não** é liberado sozinho |
| `Webhook do Asaas`, outro código | Aviso de pagamento que pede conferência | Conferir o pagamento no Asaas e chamar o desenvolvimento, no mesmo dia. Pode haver cliente pago sem conta |
| `Cancelamento solicitado` | Cliente cancelou | Só ciência. `encerra=pendente` quer dizer que a data será calculada depois |
| `Cancelamento sem data de encerramento` | O sistema não conseguiu calcular a data | Chamar o desenvolvimento, no mesmo dia |
| `Cancelamento não efetivado` | O encerramento automático falhou | Ver "Alertas de cancelamento" |
| `Cancelamento com pendência financeira` | Encerrado, mas há dinheiro a acertar | Ver "Alertas de cancelamento" |
| `Exclusão de dados solicitada` | Pedido de exclusão | Ver "Pedidos de exclusão de dados" |
| `Exclusão de dados aprovada (recusar desfaz...)` | Alguém aprovou uma exclusão | Conferir quem aprovou. Se ninguém da equipe, `recusar` já e chamar o desenvolvimento, urgente |
| `Exclusão de dados aprovada e não executada` | O prazo passou e os dados não foram apagados | Ver "Exclusão não executada" |
| `Add-on para ativar` | Cliente contratou um add-on de ativação manual | Ver "Ativar um add-on" |
| `Inadimplência parada` | Suspensão ou volta de conta travou | Chamar o desenvolvimento, no mesmo dia |
| `DNS do domínio` | Domínio do cliente com DNS errado | Com `dns_divergente`, `dns_regressao` ou `dns_nao_verificado`, orientar o cliente a conferir a aba DNS. Nos demais, chamar o desenvolvimento |
| `Assinatura` | Mudança de quantidade de contas travou | Chamar o desenvolvimento. Não alterar a cobrança no Asaas |
| `Expiração do pedido` | Pedido não pago não pôde ser encerrado | Chamar o desenvolvimento. Com `codigo=conflito`, é urgente: o cliente pagou, e cobranças dele podem ter sido removidas |
| `Pedido pago em parte não expira` | O cliente pagou o domínio, mas não as contas | Falar com o cliente |
| `Backup do banco falhou` | A cópia diária não foi feita | Chamar o desenvolvimento, no mesmo dia. Não apagar cópias antigas. Hoje só existe backup na homologação, e o alerta cita `citmail-homolog-backup` |

### Provisionamento parado

| Código | O que fazer |
|---|---|
| `sem_licenca` | Contratar a licença na Skymail e reprocessar com `provisionar-<número do pedido>` |
| `esgotado` | Houve, no mesmo dia, alerta de estorno ou `webhook_parado`? Conferir antes o pagamento no Asaas: o sistema não cria a conta enquanto houver aviso de estorno sem processar. Nesse caso, reprocessar primeiro o aviso, com `asaas_webhook-<número de bruto= no alerta>` (ou o código depois de `job=`, no alerta `Job falhou`), e esperar o resultado: se o pedido for retido, parar aqui e ver "Pedido retido por estorno ou contestação"; se não for, reprocessar `provisionar-<número do pedido>`. Reprocessar só o provisionamento adia de novo. Sem aviso de estorno, conferir se a Skymail está no ar e reprocessar, uma vez, com `provisionar-<número do pedido>` |
| Qualquer outro | Chamar o desenvolvimento |

### Alertas de cancelamento

| Alerta e código | O que fazer |
|---|---|
| Não efetivado, `encerramento_recusado_com_divida` | Há fatura vencida. O responsável decide entre cobrar e perdoar. Quitada ou removida a dívida no Asaas, o sistema termina sozinho |
| Não efetivado, outro código | Chamar o desenvolvimento, no mesmo dia. Há risco de cobrar quem cancelou |
| Pendência, `divida_em_aberto` | Cobrança manual: levar ao responsável |
| Pendência, `paga_apos_encerramento` | O cliente pagou depois de sair: levar ao responsável para devolver |
| Pendência, `a_conferir` | Conferir as faturas no Asaas e levar ao responsável |

### Exclusão não executada

O aviso se repete no máximo uma vez por dia, por pedido.

| Código | O que fazer |
|---|---|
| `bloqueada` | O cliente voltou a ter serviço ativo ou pedido em aberto. O responsável por dados pessoais decide entre recusar e esperar |
| `falha` | O sistema tenta de novo sozinho. Chamar o desenvolvimento, no mesmo dia |
| `pedido_parado` | Conferir no Asaas, no mesmo dia, se sobrou cliente ou cobrança: a exclusão segue 24 h depois do aviso. Na dúvida, `recusar` e chamar o desenvolvimento |

## Publicar, voltar versão e restaurar

Estas ações são do responsável ou do desenvolvimento.

| Ação | Onde está o passo a passo |
|---|---|
| Publicar versão nova | `docs/producao-api.md`, "Release para a main", passos 1 a 5 com o número da versão nova. Se os arquivos de `api/deploy` mudaram, reinstalá-los (itens 8, 9 e 12 a 15 do "Roteiro da VPS"). Depois, criar a tag e aprovar os dois jobs |
| Publicação falhou com um código | `docs/producao-api.md`, "Runbook" |
| Voltar a API à versão anterior | `docs/producao-api.md`, "Rollback". O banco não volta junto |
| Voltar o site | `docs/producao-site.md`, "Rollback" |
| Desligar o painel | `docs/producao-painel.md`, "Liberação na produção", "Volta atrás" |
| Reiniciar os serviços | `sudo systemctl restart citmail-worker.service citmail-api.service`, e depois `systemctl is-active` com os mesmos nomes: `active` duas vezes |

### Restaurar um backup

> **Ainda não existe backup do banco de produção.** O que está documentado é o da homologação, e os nomes de banco, pastas e serviços de lá não servem na produção. Ter o de produção, com restauração ensaiada, é condição para abrir a venda.

Quando existir, o passo a passo será o de `docs/homologacao-api.md`, "Backup e restauração", adaptado à produção. A ordem não pode mudar:

1. Anotar as exclusões de dados feitas depois da data do backup. O backup traz esses dados de volta.
2. Parar a API e o worker.
3. Restaurar, guardando o banco com defeito com outro nome, e aplicar as migrações.
4. Refazer as exclusões do passo 1 e conferir.
5. Só então religar e fazer o teste de "O sistema está no ar?".

Se o passo 4 não puder ser concluído, **não religar**: decidir com o responsável por dados pessoais.

## Quando chamar o desenvolvimento

| Urgência | Situações |
|---|---|
| **Agora** | Site e API fora; banco com problema; cliente vendo dados de outro; senha ou chave exposta; `Expiração do pedido` com `conflito` |
| **No mesmo dia** | Cliente pago sem conta; reprocessamento que falhou de novo; alertas marcados assim na tabela |
| **Próximo dia útil** | Dúvida de uso e texto errado no site |

**O que mandar:** o alerta copiado, o horário, o número do pedido ou o protocolo, o que já foi feito e a resposta do comando. Nunca nome, documento, e-mail, senha ou a saída de um `mostrar`.

## Rotina

| Quando | O quê |
|---|---|
| Todo dia útil | Ler os alertas desde o último dia útil; `dominio.js listar` e `addons.js listar` **(venda)** |
| Toda segunda-feira | `exclusao.js listar` **(venda)** |
| Todo mês | Conferir o percentual de disponibilidade no Uptime Kuma da empresa (meta: 99,5%); pedir ao desenvolvimento a data do último ensaio de restauração |

## Treinamento

Fazer antes da abertura da venda, com dados inventados, **nunca no servidor de produção**. Dura cerca de 1 hora. Registrar na #99 a data e os participantes.

### Preparação (desenvolvimento)

Na pasta `api/`, com o ambiente local do `api/README.md`, "Setup", e `FILA_TENTATIVAS=1` para a falha aparecer na hora. Subir a API (`npm run dev`) e o worker (`npm run worker`) e criar a tarefa de domínio:

```sh
node --env-file=.env --input-type=module -e "
import pg from 'pg'
import { semearComTarefas } from './test/dominio-fixtures.js'
const banco = new pg.Pool({ connectionString: process.env.DATABASE_URL })
await semearComTarefas(banco, { dominios: [{ nome: 'ficticio.exemplo.test', tipo: 'novo', papel: 'principal' }] })
await banco.end()"
```

No treinamento, trocar `sudo /usr/bin/node --env-file=/etc/citmail/app.env` por `node --env-file=.env`.

### Exercício 1: domínio novo

1. `src/cli/dominio.js listar`. **Esperado:** uma linha com `ficticio.exemplo.test` e `aguardando_registro_de_dominio`.
2. `mostrar` sem `--operador`. **Esperado:** `--operador ausente`, e nenhum dado aparece.
3. `mostrar` com `--operador`. **Esperado:** o titular `Fulano Ficticio`.
4. `registrado` com vencimento daqui a 5 dias. **Esperado:** `--expira-em inválida`.
5. `registrado` com vencimento daqui a 1 ano. **Esperado:** `concluída: pedido pago e dominio_registrado emitido`.
6. Repetir o passo 5. **Esperado:** `tarefa já concluída: nada gravado`.

**Pergunta:** a conta do cliente já está ativa? **Resposta:** no treinamento, não, porque a Skymail está desligada. Em produção, o sistema ativa sozinho em alguns minutos; sem ativação em 1 h, avisar o desenvolvimento.

### Exercício 2: job que falhou

1. Provocar a falha:

   ```sh
   curl -s -X POST -H 'Content-Type: application/json' -d '{"falhar":true}' http://127.0.0.1:3000/api/exemplos/job
   ```

   **Esperado:** `{"jobId":"<número>"}` e, na tela do worker, `job falhou` e `alerta sem telegram`.
2. `src/cli/reprocessar.js <número>`. **Esperado:** `job <número> reenfileirado` e, em seguida, outra falha na tela do worker.
3. `src/cli/reprocessar.js nao-existe`. **Esperado:** `job não encontrado`.

**Pergunta:** e agora, reprocessar de novo? **Resposta:** não. A causa continua; chamar o desenvolvimento.

### Exercício 3: alertas de cancelamento

Ler cada alerta e dizer o que fazer, sem consultar o guia. Depois, conferir em "Alertas de cancelamento".

| Alerta, resumido | Resposta |
|---|---|
| `Cancelamento solicitado: protocolo=CAN-20270110-0A1B2C3D ... encerra=pendente` | Só ciência. O sistema calcula a data e encerra sozinho |
| `Cancelamento não efetivado: protocolo=CAN-20270110-0A1B2C3D ... codigo=encerramento_recusado_com_divida falhas=1` | Levar ao responsável a decisão sobre a dívida. Não remover a assinatura no Asaas |
| `Cancelamento com pendência financeira: protocolo=CAN-20270110-0A1B2C3D ... tipo=contas codigo=divida_em_aberto` | O serviço já foi encerrado. Levar a cobrança ao responsável |

## O que ainda está pendente

- Contatos marcados como **PENDENTE**, e quem terá acesso ao servidor.
- Backup de produção e ensaio de restauração.
- Local e dono do registro de exclusões de dados.
- Domínio novo: definir quem aponta o DNS no Registro.br depois do registro, a equipe ou o cliente. **Antes de abrir a venda.**
- Conta já ativa com estorno ou contestação: definir se a equipe suspende, em quanto tempo e quem decide. **Antes de abrir a venda.**
- Regra de reembolso e de cobrança de dívida depois do cancelamento (CIT-103).
