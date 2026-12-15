-- Up Migration
-- Pedido de exclusão de dados pelo titular (E6-H3, só o pedido; CIT-101; ADR 0013): tabela
-- `solicitacao_exclusao` (uma viva por conta, pelo índice parcial), trigger de transição
-- (só `aberta -> recusada`), UPDATE/INSERT por coluna para o papel da aplicação e as ações
-- `exclusao_solicitada` e `exclusao_recusada` no CHECK da auditoria (mesma lista de
-- `src/auditoria/vocabulario.js`). Aprovação e rotina de anonimização ficam para a CIT-382.

-- `cliente_id`: lido de `conta_titular` no INSERT (nunca da sessão). `decidido_em` e
-- `decidido_por` (apelido do operador da CLI, sem `@`): preenchidos juntos na decisão; em
-- `aberta`, os dois nulos.
CREATE TABLE solicitacao_exclusao (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conta_titular_id uuid NOT NULL REFERENCES conta_titular (id),
  cliente_id uuid NOT NULL REFERENCES cliente (id),
  protocolo text NOT NULL UNIQUE CHECK (protocolo ~ '^EXC-[0-9]{8}-[0-9A-HJKMNP-TV-Z]{8}$'),
  solicitado_em timestamptz NOT NULL DEFAULT now(),
  estado text NOT NULL DEFAULT 'aberta' CHECK (estado IN ('aberta', 'recusada')),
  decidido_em timestamptz,
  decidido_por text CHECK (decidido_por ~ '^[a-z][a-z0-9_.-]{1,31}$'),
  CONSTRAINT solicitacao_exclusao_decisao_check CHECK (
    (estado = 'aberta') = (decidido_em IS NULL) AND (decidido_em IS NULL) = (decidido_por IS NULL)
  )
);

-- Uma solicitação viva por conta (corrida: o 2º INSERT espera e recebe 23505). `<> 'recusada'`
-- e não `= 'aberta'`: estados futuros (`aprovada`, `executada`) continuam bloqueando.
CREATE UNIQUE INDEX solicitacao_exclusao_viva_idx ON solicitacao_exclusao (conta_titular_id)
  WHERE estado <> 'recusada';

-- Única transição aceita: aberta -> recusada (defesa em profundidade para o UPDATE de `estado`
-- concedido ao papel da aplicação). Qualquer outra mudança em estado/decisão é recusada,
-- inclusive mexer na decisão de uma solicitação já recusada.
CREATE FUNCTION solicitacao_exclusao_transicao() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.estado = 'aberta' AND NEW.estado = 'recusada' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'transição de estado da solicitação de exclusão não permitida' USING ERRCODE = 'P0001';
END
$$;

CREATE TRIGGER solicitacao_exclusao_transicao
  BEFORE UPDATE OF estado, decidido_em, decidido_por ON solicitacao_exclusao
  FOR EACH ROW EXECUTE FUNCTION solicitacao_exclusao_transicao();

-- Ações novas da auditoria: pedido do titular e recusa pela equipe.
ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada', 'pedido_expirado', 'exclusao_solicitada', 'exclusao_recusada'
));

-- O REVOKE explícito ao papel anula um ALTER DEFAULT PRIVILEGES futuro. A aplicação insere só
-- conta, cliente e protocolo (nunca `id`, `solicitado_em` nem `estado`); UPDATE só na decisão
-- (a CLI da equipe usa o mesmo papel; transições limitadas pelo trigger). Nada de DELETE.
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE ALL ON solicitacao_exclusao FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON solicitacao_exclusao TO %I', papel);
  EXECUTE format('GRANT INSERT (conta_titular_id, cliente_id, protocolo) ON solicitacao_exclusao TO %I', papel);
  EXECUTE format('GRANT UPDATE (estado, decidido_em, decidido_por) ON solicitacao_exclusao TO %I', papel);
END
$$;

-- Down Migration
-- Guarda: com solicitação ou auditoria das ações novas, o down é recusado (perderia o pedido do
-- titular). O LOCK impede uma escrita entre a conferência e o DROP.
LOCK TABLE solicitacao_exclusao, auditoria IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM solicitacao_exclusao)
     OR EXISTS (SELECT 1 FROM auditoria WHERE acao IN ('exclusao_solicitada', 'exclusao_recusada')) THEN
    RAISE EXCEPTION 'solicitações de exclusão com registros: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada', 'pedido_expirado'
));

DROP TABLE solicitacao_exclusao;
DROP FUNCTION solicitacao_exclusao_transicao();
