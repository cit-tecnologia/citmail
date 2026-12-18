-- Up Migration
-- Pedido retido por estorno ou contestação (CIT-481): o webhook marca (ou a equipe, com `npm run retidos -- reter`,
-- auditado em `pedido_retido`), o provisionamento não cria a conta enquanto a marca existir, e só a equipe a tira
-- (`npm run retidos -- liberar`, auditado em `pedido_liberado`). `retido_em`: a 1ª retenção ainda em vigor;
-- `retido_motivo`: o do último evento; `retencao_id`: novo a cada evento, é o que a equipe informa ao liberar, para
-- não soltar uma retenção que não conferiu.
ALTER TABLE pedido ADD COLUMN retido_em timestamptz;
ALTER TABLE pedido ADD COLUMN retido_motivo text CHECK (retido_motivo IN ('estorno', 'contestacao'));
ALTER TABLE pedido ADD COLUMN retencao_id uuid;
ALTER TABLE pedido ADD CONSTRAINT pedido_retido_check CHECK (num_nulls(retido_em, retido_motivo, retencao_id) IN (0, 3));

-- Auditoria: a retenção e a liberação pela equipe (mesma lista de `src/auditoria/vocabulario.js`).
ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada', 'pedido_expirado', 'exclusao_solicitada', 'exclusao_recusada', 'addon_ativado',
  'exclusao_aprovada', 'pedido_retido', 'pedido_liberado'
));

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('GRANT UPDATE (retido_em, retido_motivo, retencao_id) ON pedido TO %I', papel);
END
$$;

-- Down Migration
-- Guarda: com pedido retido, ou retenção ou liberação auditada, o down é recusado (a conta do pedido estornado voltaria a
-- ser criada). O LOCK impede uma escrita entre a conferência e o ALTER.
LOCK TABLE pedido, auditoria IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pedido WHERE retido_em IS NOT NULL)
     OR EXISTS (SELECT 1 FROM auditoria WHERE acao IN ('pedido_retido', 'pedido_liberado')) THEN
    RAISE EXCEPTION 'pedido retido: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada', 'pedido_expirado', 'exclusao_solicitada', 'exclusao_recusada', 'addon_ativado',
  'exclusao_aprovada'
));

-- O GRANT por coluna sai com a coluna.
ALTER TABLE pedido DROP CONSTRAINT pedido_retido_check;
ALTER TABLE pedido DROP COLUMN retencao_id;
ALTER TABLE pedido DROP COLUMN retido_motivo;
ALTER TABLE pedido DROP COLUMN retido_em;
