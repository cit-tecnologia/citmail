-- Up Migration
-- Estado dos add-ons contratados (CIT-76): tabela `pedido_addon` (uma linha por pedido e chave, gravada
-- pelo consumidor `addons_conta` no `conta_ativada`), UPDATE por coluna para a CLI da equipe e a ação
-- `addon_ativado` no CHECK da auditoria (mesma lista de `src/auditoria/vocabulario.js`).
-- Ordem de merge e deploy: CIT-102 -> CIT-76 -> CIT-382 (todas recriam o CHECK de ações).

-- `estado`: `pendente_manual` (a equipe ativa no portal da Skymail e conclui pela CLI), `incluso` (já vem
-- com a caixa), `nao_suportado` (não é vendido nem ativável hoje) e `ativo` (concluído pela equipe).
CREATE TABLE pedido_addon (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pedido_id uuid NOT NULL REFERENCES pedido (id),
  chave text NOT NULL CHECK (chave ~ '^[a-zA-Z][a-zA-Z0-9]{1,31}$'),
  quantidade integer NOT NULL CHECK (quantidade > 0),
  estado text NOT NULL CHECK (estado IN ('pendente_manual', 'incluso', 'nao_suportado', 'ativo')),
  criado_em timestamptz NOT NULL DEFAULT now(),
  atualizado_em timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pedido_addon_pedido_chave_key UNIQUE (pedido_id, chave)
);

CREATE TRIGGER pedido_addon_atualizado_em
  BEFORE UPDATE ON pedido_addon
  FOR EACH ROW EXECUTE FUNCTION definir_atualizado_em();

ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada', 'pedido_expirado', 'exclusao_solicitada', 'exclusao_recusada', 'addon_ativado'
));

-- Nada de DELETE. INSERT só das colunas do consumidor; UPDATE só do estado (`atualizado_em` é do trigger).
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE ALL ON pedido_addon FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON pedido_addon TO %I', papel);
  EXECUTE format('GRANT INSERT (pedido_id, chave, quantidade, estado) ON pedido_addon TO %I', papel);
  EXECUTE format('GRANT UPDATE (estado) ON pedido_addon TO %I', papel);
END
$$;

-- Down Migration
-- Guarda: com linha em `pedido_addon` ou auditoria `addon_ativado`, o down é recusado (perderia o estado
-- dos add-ons). O LOCK impede uma escrita entre a conferência e o DROP.
LOCK TABLE pedido_addon, auditoria IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pedido_addon) OR EXISTS (SELECT 1 FROM auditoria WHERE acao = 'addon_ativado') THEN
    RAISE EXCEPTION 'add-ons com registros: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada', 'pedido_expirado', 'exclusao_solicitada', 'exclusao_recusada'
));

DROP TABLE pedido_addon;
