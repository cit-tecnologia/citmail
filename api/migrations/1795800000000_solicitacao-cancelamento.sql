-- Up Migration
-- Solicitação de cancelamento do serviço pelo painel (E5-H10; CIT-88; ADR 0008): tabela
-- `solicitacao_cancelamento` (uma aberta por conta, pelo índice parcial), as colunas da
-- solicitação e da data de encerramento em `assinatura` e a ação `cancelamento_solicitado`
-- no CHECK da auditoria (mesma lista de `src/auditoria/vocabulario.js`). A efetivação
-- (assinatura `cancelada`, solicitação `efetivada`) fica para história própria.
-- O papel `<banco>_aplicacao` já existe: nasce na migração da auditoria (CIT-58).

-- `comentario`: texto livre do titular, só aqui (nunca em log, evento, alerta nem auditoria);
-- obrigatório com `motivo = 'outro'`. `encerra_em`: fim do ciclo pago das contas.
-- `UNIQUE (id, cliente_id)`: alvo da FK composta de `assinatura`.
CREATE TABLE solicitacao_cancelamento (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conta_titular_id uuid NOT NULL REFERENCES conta_titular (id),
  cliente_id uuid NOT NULL REFERENCES cliente (id),
  protocolo text NOT NULL UNIQUE CHECK (protocolo ~ '^CAN-[0-9]{8}-[0-9A-HJKMNP-TV-Z]{8}$'),
  motivo text NOT NULL CHECK (motivo IN (
    'preco', 'outro_provedor', 'encerrou_atividade', 'insatisfacao', 'problema_tecnico', 'outro'
  )),
  comentario text CHECK (char_length(comentario) BETWEEN 1 AND 500),
  solicitado_em timestamptz NOT NULL DEFAULT now(),
  encerra_em date NOT NULL,
  estado text NOT NULL DEFAULT 'aberta' CHECK (estado IN ('aberta', 'efetivada')),
  CHECK (motivo <> 'outro' OR comentario IS NOT NULL),
  UNIQUE (id, cliente_id)
);

-- Só uma solicitação aberta por conta (corrida: o 2º INSERT espera e recebe 23505).
CREATE UNIQUE INDEX solicitacao_cancelamento_aberta_idx ON solicitacao_cancelamento (conta_titular_id)
  WHERE estado = 'aberta';

-- A assinatura só aponta para solicitação do mesmo cliente (FK composta). Em
-- `cancelamento_solicitado`, solicitação e data obrigatórias; em `ativa`, as duas nulas;
-- `cancelada` livre (efetivação).
ALTER TABLE assinatura ADD COLUMN solicitacao_cancelamento_id uuid;
ALTER TABLE assinatura ADD COLUMN encerra_em date;
ALTER TABLE assinatura ADD CONSTRAINT assinatura_solicitacao_cancelamento_fk
  FOREIGN KEY (solicitacao_cancelamento_id, cliente_id) REFERENCES solicitacao_cancelamento (id, cliente_id);
ALTER TABLE assinatura ADD CONSTRAINT assinatura_cancelamento_check CHECK (
  estado = 'cancelada'
  OR ((estado = 'cancelamento_solicitado') = (solicitacao_cancelamento_id IS NOT NULL AND encerra_em IS NOT NULL))
);

-- Ação nova da auditoria: solicitação de cancelamento pelo titular.
ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado'
));

-- O REVOKE explícito ao papel anula um ALTER DEFAULT PRIVILEGES futuro. A aplicação insere
-- só os campos da solicitação (nunca `id`, `solicitado_em` nem `estado`) e não altera nem
-- apaga. Em `assinatura`, UPDATE só no estado, na solicitação e na data: o grant não
-- restringe as transições (`ativa → cancelamento_solicitado` fica no `WHERE` da rota e no
-- CHECK acima; ADR 0013).
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE ALL ON solicitacao_cancelamento FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON solicitacao_cancelamento TO %I', papel);
  EXECUTE format(
    'GRANT INSERT (conta_titular_id, cliente_id, protocolo, motivo, comentario, encerra_em) '
    'ON solicitacao_cancelamento TO %I',
    papel
  );
  EXECUTE format('GRANT UPDATE (estado, solicitacao_cancelamento_id, encerra_em) ON assinatura TO %I', papel);
END
$$;

-- Down Migration
-- Guarda: com solicitação, assinatura em `cancelamento_solicitado` ou auditoria da ação nova,
-- o down é recusado (perderia o pedido do titular). O LOCK impede uma escrita entre a
-- conferência e o DROP.
LOCK TABLE solicitacao_cancelamento, assinatura, auditoria IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM solicitacao_cancelamento)
     OR EXISTS (SELECT 1 FROM assinatura WHERE estado = 'cancelamento_solicitado')
     OR EXISTS (SELECT 1 FROM auditoria WHERE acao = 'cancelamento_solicitado') THEN
    RAISE EXCEPTION 'solicitações de cancelamento com registros: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados'
));

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE UPDATE (estado, solicitacao_cancelamento_id, encerra_em) ON assinatura FROM %I', papel);
END
$$;

ALTER TABLE assinatura DROP CONSTRAINT assinatura_cancelamento_check;
ALTER TABLE assinatura DROP CONSTRAINT assinatura_solicitacao_cancelamento_fk;
ALTER TABLE assinatura DROP COLUMN encerra_em;
ALTER TABLE assinatura DROP COLUMN solicitacao_cancelamento_id;
DROP TABLE solicitacao_cancelamento;
