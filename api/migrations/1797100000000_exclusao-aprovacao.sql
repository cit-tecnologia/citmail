-- Up Migration
-- Aprovação do pedido de exclusão de dados e anonimização do titular (E6-H3; CIT-382; ADR 0013):
-- estados `aprovada` e `executada`, trigger de transição recriado, controle da varredura do worker,
-- ação `exclusao_aprovada` na auditoria e a função `anonimizar_cliente`, única forma de trocar os
-- dados pessoais (o papel da aplicação segue sem UPDATE nessas colunas). A anonimização não tem volta.

-- `execucao_falha_em`: última falha da função (erro, não bloqueio). `execucao_alertada_em`: último
-- alerta à equipe (bloqueio ou falha), no máximo um a cada 24 h por solicitação. `execucao_tentada_em`:
-- última tentativa da varredura, com qualquer desfecho: a ordem do lote não depende da fila de alertas.
-- `pedido_parado_alertado_em`: aviso de pedido `criando` há mais de 1 h; a função só segue 24 h depois dele.
ALTER TABLE solicitacao_exclusao DROP CONSTRAINT solicitacao_exclusao_estado_check;
ALTER TABLE solicitacao_exclusao ADD CONSTRAINT solicitacao_exclusao_estado_check CHECK (
  estado IN ('aberta', 'recusada', 'aprovada', 'executada')
);
ALTER TABLE solicitacao_exclusao ADD COLUMN execucao_falha_em timestamptz;
ALTER TABLE solicitacao_exclusao ADD COLUMN execucao_alertada_em timestamptz;
ALTER TABLE solicitacao_exclusao ADD COLUMN execucao_tentada_em timestamptz;
ALTER TABLE solicitacao_exclusao ADD COLUMN pedido_parado_alertado_em timestamptz;

-- Varredura: só as aprovadas.
CREATE INDEX solicitacao_exclusao_aprovada_idx ON solicitacao_exclusao (decidido_em) WHERE estado = 'aprovada';

-- `comentario` com `motivo = 'outro'` só pode ser nulo depois da anonimização. O CHECK não lê outra
-- tabela (`cliente.anonimizado_em`): a marca fica na própria linha e só a função a preenche.
ALTER TABLE solicitacao_cancelamento ADD COLUMN anonimizada_em timestamptz;
ALTER TABLE solicitacao_cancelamento DROP CONSTRAINT solicitacao_cancelamento_check;
ALTER TABLE solicitacao_cancelamento ADD CONSTRAINT solicitacao_cancelamento_comentario_outro_check CHECK (
  motivo <> 'outro' OR comentario IS NOT NULL OR anonimizada_em IS NOT NULL
);

-- Anonimiza o titular de uma solicitação `aprovada`. Só recebe o id e só usa `now()`: estado, prazo e
-- bloqueios são conferidos aqui, com a solicitação e o cliente travados. Devolve `executada`,
-- `bloqueada` (serviço ativo ou pedido em aberto), `pedido_parado` (pedido `criando` há mais de 1 h sem
-- aviso à equipe há 24 h), `fora_do_prazo` ou `fora_do_estado`; fora de `executada`, nada muda. Conta e
-- cliente de titulares diferentes: erro, nada muda. Mantém nome, documento, tipo de pessoa, id do Asaas, pedidos, assinaturas,
-- `aceite_em` e versões (bases legais no ADR 0013).
CREATE FUNCTION public.anonimizar_cliente(solicitacao uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  alvo public.solicitacao_exclusao%ROWTYPE;
  marco timestamptz;
  email_anonimo text;
BEGIN
  SELECT * INTO alvo FROM public.solicitacao_exclusao s WHERE s.id = solicitacao FOR UPDATE;
  IF NOT FOUND OR alvo.estado <> 'aprovada' THEN
    RETURN 'fora_do_estado';
  END IF;

  -- O checkout lê o cliente com FOR KEY SHARE: um pedido em curso confirma antes (e bloqueia abaixo)
  -- ou espera e encontra o cliente já anonimizado.
  PERFORM 1 FROM public.cliente c WHERE c.id = alvo.cliente_id FOR UPDATE;

  IF NOT EXISTS (SELECT 1 FROM public.conta_titular ct
                  WHERE ct.id = alvo.conta_titular_id AND ct.cliente_id = alvo.cliente_id) THEN
    RAISE EXCEPTION 'solicitação de exclusão com conta e cliente de titulares diferentes' USING ERRCODE = 'P0001';
  END IF;

  -- Pagamento em curso (o webhook trava o pedido): espera o fim dele, e os bloqueios abaixo leem o estado novo.
  PERFORM 1 FROM public.pedido p WHERE p.cliente_id = alvo.cliente_id ORDER BY p.id FOR UPDATE;

  -- Marco (D3): o mais recente entre a efetivação do cancelamento e a decisão da equipe.
  SELECT GREATEST(alvo.decidido_em, max(sc.efetivada_em)) INTO marco
    FROM public.solicitacao_cancelamento sc WHERE sc.cliente_id = alvo.cliente_id;
  IF marco IS NULL OR now() < marco + interval '30 days' THEN
    RETURN 'fora_do_prazo';
  END IF;

  -- Bloqueios (D4), por exclusão: estado novo de pedido bloqueia até ser listado aqui. Pedido não pago
  -- criado depois da aprovação não bloqueia (um terceiro com o documento adiaria a execução sem fim); a
  -- expiração cancela a cobrança dele. O `criando` recente está em curso no Asaas com o contato em uso.
  IF EXISTS (SELECT 1 FROM public.assinatura a JOIN public.pedido p ON p.id = a.pedido_id
              WHERE a.cliente_id = alvo.cliente_id AND a.estado <> 'cancelada'
                AND p.estado NOT IN ('cancelado', 'expirado', 'falhou_na_criacao')
                AND NOT (p.estado IN ('criando', 'aguardando_pagamento') AND p.criado_em > alvo.decidido_em))
     OR EXISTS (SELECT 1 FROM public.pedido p
                 WHERE p.cliente_id = alvo.cliente_id AND p.estado = 'criando'
                   AND p.criando_desde > now() - interval '1 hour') THEN
    RETURN 'bloqueada';
  END IF;

  -- Criação parada: pode haver cliente ou cobrança no Asaas que o banco não conhece. A equipe é avisada
  -- antes e tem 24 h para conferir.
  IF (alvo.pedido_parado_alertado_em IS NULL OR alvo.pedido_parado_alertado_em > now() - interval '24 hours')
     AND EXISTS (SELECT 1 FROM public.pedido p WHERE p.cliente_id = alvo.cliente_id AND p.estado = 'criando') THEN
    RETURN 'pedido_parado';
  END IF;

  email_anonimo := 'anon-' || alvo.cliente_id::text || '@anonimizado.invalid';

  -- Também nos envios ainda sem máscara: a marca impede que um envio em curso a regrave.
  UPDATE public.email_envio e SET destinatario_mascarado = 'anonimizado'
   WHERE (e.refs->>'contaId' = alvo.conta_titular_id::text
       OR e.refs->>'pedidoId' IN (SELECT p.id::text FROM public.pedido p WHERE p.cliente_id = alvo.cliente_id)
       OR e.refs->>'solicitacaoId' IN (
            SELECT ss.id::text FROM public.solicitacao_senha ss WHERE ss.conta_titular_id = alvo.conta_titular_id
            UNION ALL
            SELECT sc.id::text FROM public.solicitacao_cancelamento sc WHERE sc.cliente_id = alvo.cliente_id
            UNION ALL
            SELECT se.id::text FROM public.solicitacao_exclusao se WHERE se.cliente_id = alvo.cliente_id));

  UPDATE public.solicitacao_cancelamento sc SET comentario = NULL, anonimizada_em = now()
   WHERE sc.cliente_id = alvo.cliente_id;

  UPDATE public.pedido p
     SET contato_nome = 'Titular anonimizado', contato_email = email_anonimo, contato_telefone = '00000000000',
         ip_aceite = '0.0.0.0', token_hash = NULL
   WHERE p.cliente_id = alvo.cliente_id;

  -- A fatura do Asaas mostra os dados do comprador a quem tem o endereço.
  UPDATE public.assinatura a SET url_primeira_fatura = NULL
   WHERE a.cliente_id = alvo.cliente_id AND a.url_primeira_fatura IS NOT NULL;

  -- Sem `senha_definida_em`, a sessão que sobrar no Redis é recusada (a API compara a data da senha). A
  -- conta antes dos links: mesma ordem de trava da definição de senha, que recusa a conta `cancelada`.
  UPDATE public.conta_titular ct
     SET email = email_anonimo, senha_hash = NULL, senha_definida_em = NULL, estado = 'cancelada'
   WHERE ct.id = alvo.conta_titular_id;

  UPDATE public.solicitacao_senha ss SET token_hash = NULL, usada_em = COALESCE(ss.usada_em, now())
   WHERE ss.conta_titular_id = alvo.conta_titular_id;

  UPDATE public.cliente c SET email = email_anonimo, telefone = '00000000000', anonimizado_em = now()
   WHERE c.id = alvo.cliente_id;

  UPDATE public.solicitacao_exclusao s SET estado = 'executada' WHERE s.id = alvo.id;

  INSERT INTO public.auditoria (autor_tipo, acao, alvo_tipo, alvo_id, resultado, detalhes)
  VALUES ('sistema', 'dados_excluidos', 'cliente', alvo.cliente_id::text, 'sucesso',
          jsonb_build_object('protocolo', alvo.protocolo));

  RETURN 'executada';
END
$$;

-- Dono: o login das migrações, dono das tabelas. EXECUTE só ao papel da aplicação (abaixo).
ALTER FUNCTION public.anonimizar_cliente(uuid) OWNER TO CURRENT_USER;
REVOKE EXECUTE ON FUNCTION public.anonimizar_cliente(uuid) FROM PUBLIC;

-- Transições aceitas: aberta -> aprovada, aberta -> recusada, aprovada -> recusada (desfaz a aprovação)
-- e aprovada -> executada, esta só com o dono de `anonimizar_cliente` como `current_user` (dentro da
-- função) e sem mexer na decisão. A aprovação grava `decidido_em = now()`: o papel da aplicação não
-- pode recuar a data para encurtar o prazo. Toda aprovação, pela CLI ou por SQL, grava aqui a auditoria
-- `exclusao_aprovada` e o evento `exclusao_dados_aprovada`, que alerta a equipe. `usuarioSistema` vem da
-- CLI (`citmail.usuario_sistema`, só na transação); fora dela ou fora do formato, `-`.
CREATE OR REPLACE FUNCTION public.solicitacao_exclusao_transicao() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  dono_da_funcao name := (SELECT pg_get_userbyid(p.proowner) FROM pg_proc p
                           WHERE p.oid = to_regprocedure('public.anonimizar_cliente(uuid)'));
BEGIN
  IF OLD.estado IN ('aberta', 'aprovada') AND NEW.estado = 'recusada' THEN
    RETURN NEW;
  END IF;
  IF OLD.estado = 'aberta' AND NEW.estado = 'aprovada'
     AND (NEW.decidido_em = now() OR current_user = dono_da_funcao) THEN
    INSERT INTO public.auditoria (autor_tipo, autor_id, acao, alvo_tipo, alvo_id, resultado, ip, detalhes)
    VALUES ('equipe', NEW.decidido_por, 'exclusao_aprovada', 'conta', NEW.conta_titular_id::text, 'sucesso', '127.0.0.1',
            jsonb_build_object('protocolo', NEW.protocolo, 'usuarioSistema',
              COALESCE(substring(current_setting('citmail.usuario_sistema', true) from '^[a-z_][a-z0-9_-]{0,31}$'), '-')));
    INSERT INTO public.evento (nome, agregado_tipo, agregado_id, chave_idempotencia, payload)
    VALUES ('exclusao_dados_aprovada', 'conta_titular', NEW.conta_titular_id::text,
            'exclusao_dados_aprovada-' || NEW.protocolo,
            jsonb_build_object('contaId', NEW.conta_titular_id, 'solicitacaoId', NEW.id, 'protocolo', NEW.protocolo));
    RETURN NEW;
  END IF;
  IF OLD.estado = 'aprovada' AND NEW.estado = 'executada' AND current_user = dono_da_funcao
     AND NEW.decidido_em = OLD.decidido_em AND NEW.decidido_por = OLD.decidido_por THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'transição de estado da solicitação de exclusão não permitida' USING ERRCODE = 'P0001';
END
$$;

-- Ação nova da auditoria: aprovação pela equipe.
ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada', 'pedido_expirado', 'exclusao_solicitada', 'exclusao_recusada', 'addon_ativado',
  'exclusao_aprovada'
));

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('GRANT UPDATE (execucao_falha_em, execucao_alertada_em, execucao_tentada_em, pedido_parado_alertado_em) '
    'ON solicitacao_exclusao TO %I', papel);
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.anonimizar_cliente(uuid) TO %I', papel);
END
$$;

-- Down Migration
-- Guarda: com solicitação `aprovada` ou `executada`, cancelamento anonimizado ou auditoria da ação
-- nova, o down é recusado. O LOCK impede uma escrita entre a conferência e as mudanças.
LOCK TABLE solicitacao_exclusao, solicitacao_cancelamento, auditoria IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM solicitacao_exclusao WHERE estado IN ('aprovada', 'executada'))
     OR EXISTS (SELECT 1 FROM solicitacao_cancelamento WHERE anonimizada_em IS NOT NULL)
     OR EXISTS (SELECT 1 FROM auditoria WHERE acao = 'exclusao_aprovada') THEN
    RAISE EXCEPTION 'exclusões aprovadas ou executadas: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada', 'pedido_expirado', 'exclusao_solicitada', 'exclusao_recusada', 'addon_ativado'
));

CREATE OR REPLACE FUNCTION public.solicitacao_exclusao_transicao() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.estado = 'aberta' AND NEW.estado = 'recusada' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'transição de estado da solicitação de exclusão não permitida' USING ERRCODE = 'P0001';
END
$$;

DROP FUNCTION public.anonimizar_cliente(uuid);

ALTER TABLE solicitacao_cancelamento DROP CONSTRAINT solicitacao_cancelamento_comentario_outro_check;
ALTER TABLE solicitacao_cancelamento ADD CONSTRAINT solicitacao_cancelamento_check CHECK (
  motivo <> 'outro' OR comentario IS NOT NULL
);
ALTER TABLE solicitacao_cancelamento DROP COLUMN anonimizada_em;

DROP INDEX solicitacao_exclusao_aprovada_idx;
ALTER TABLE solicitacao_exclusao DROP COLUMN pedido_parado_alertado_em;
ALTER TABLE solicitacao_exclusao DROP COLUMN execucao_tentada_em;
ALTER TABLE solicitacao_exclusao DROP COLUMN execucao_alertada_em;
ALTER TABLE solicitacao_exclusao DROP COLUMN execucao_falha_em;
ALTER TABLE solicitacao_exclusao DROP CONSTRAINT solicitacao_exclusao_estado_check;
ALTER TABLE solicitacao_exclusao ADD CONSTRAINT solicitacao_exclusao_estado_check CHECK (estado IN ('aberta', 'recusada'));
