-- Up Migration
-- Efetivação automática do cancelamento na data de encerramento (CIT-290; ADRs 0008, 0011,
-- 0013 e 0014): colunas de controle da varredura do worker em `solicitacao_cancelamento` e de
-- encerramento no Asaas e pendências financeiras em `assinatura`, CHECKs, trigger de transição
-- do estado da solicitação e UPDATE por coluna para o papel da aplicação.

-- `efetivada_em`: instante da efetivação. `efetivacao_tentada_em`: última tentativa da
-- varredura (gravada antes do Asaas). `efetivacao_falha`: código da última falha (nunca texto
-- livre); `efetivacao_falhas`: ciclos seguidos com falha. `efetivacao_geracao` e
-- `efetivacao_alertada_em`: alerta da efetivação, no máximo um a cada 24 h (uma geração por
-- alerta; mesmo molde de `data_geracao`, CIT-289).
ALTER TABLE solicitacao_cancelamento ADD COLUMN efetivada_em timestamptz;
ALTER TABLE solicitacao_cancelamento ADD COLUMN efetivacao_tentada_em timestamptz;
ALTER TABLE solicitacao_cancelamento ADD COLUMN efetivacao_alertada_em timestamptz;
ALTER TABLE solicitacao_cancelamento ADD COLUMN efetivacao_falha text CHECK (efetivacao_falha ~ '^[a-z][a-z0-9_]{0,47}$');
ALTER TABLE solicitacao_cancelamento ADD COLUMN efetivacao_falhas integer NOT NULL DEFAULT 0 CHECK (efetivacao_falhas >= 0);
ALTER TABLE solicitacao_cancelamento ADD COLUMN efetivacao_geracao integer NOT NULL DEFAULT 0 CHECK (efetivacao_geracao >= 0);

ALTER TABLE solicitacao_cancelamento ADD CONSTRAINT solicitacao_cancelamento_efetivada_em_check CHECK (
  (estado = 'efetivada') = (efetivada_em IS NOT NULL)
);
ALTER TABLE solicitacao_cancelamento ADD CONSTRAINT solicitacao_cancelamento_efetivada_data_check CHECK (
  estado <> 'efetivada' OR encerra_em IS NOT NULL
);

-- Única transição de estado aceita: aberta -> efetivada (defesa em profundidade para o UPDATE
-- de `estado` concedido ao papel da aplicação).
CREATE FUNCTION solicitacao_cancelamento_transicao() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.estado = 'aberta' AND NEW.estado = 'efetivada' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'transição de estado da solicitação não permitida' USING ERRCODE = 'P0001';
END
$$;

CREATE TRIGGER solicitacao_cancelamento_transicao
  BEFORE UPDATE OF estado ON solicitacao_cancelamento
  FOR EACH ROW EXECUTE FUNCTION solicitacao_cancelamento_transicao();

-- `asaas_encerrada_em`/`asaas_encerramento`: fase A concluída (`data_fim` = `endDate` gravado;
-- `removida` = assinatura removida no Asaas). `pendencia_codigos`: pendências financeiras
-- gravadas na fase B; `pendencia_alertada_em`: alerta delas já aceito pela fila.
-- `asaas_put_recusado_em`: último PUT do `endDate` recusado com dívida nesta assinatura (o plano B
-- com dívida repete o PUT no máximo uma vez por dia).
ALTER TABLE assinatura ADD COLUMN asaas_encerrada_em timestamptz;
ALTER TABLE assinatura ADD COLUMN asaas_encerramento text CHECK (asaas_encerramento IN ('data_fim', 'removida'));
ALTER TABLE assinatura ADD CONSTRAINT assinatura_asaas_encerrada_check CHECK (
  (asaas_encerrada_em IS NULL) = (asaas_encerramento IS NULL)
);
ALTER TABLE assinatura ADD COLUMN pendencia_codigos text[] NOT NULL DEFAULT '{}'
  CHECK (pendencia_codigos <@ ARRAY['divida_em_aberto', 'paga_apos_encerramento', 'a_conferir']::text[]);
ALTER TABLE assinatura ADD COLUMN pendencia_alertada_em timestamptz;
ALTER TABLE assinatura ADD COLUMN asaas_put_recusado_em timestamptz;

-- UPDATE só nas colunas da efetivação (nunca motivo, comentário nem protocolo). Exceção ao
-- que a CIT-289 reservava: `estado` da solicitação, limitado pelo trigger. Nada de DELETE.
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'GRANT UPDATE (estado, efetivada_em, efetivacao_tentada_em, efetivacao_falha, efetivacao_falhas, '
    'efetivacao_alertada_em, efetivacao_geracao) ON solicitacao_cancelamento TO %I',
    papel
  );
  EXECUTE format(
    'GRANT UPDATE (asaas_encerrada_em, asaas_encerramento, pendencia_codigos, pendencia_alertada_em, asaas_put_recusado_em) '
    'ON assinatura TO %I',
    papel
  );
END
$$;

-- Down Migration
-- Guarda: com solicitação efetivada ou assinatura já encerrada no Asaas, o down é recusado
-- (as colunas e o estado `efetivada` perderiam o rastro). O LOCK impede uma escrita entre a
-- conferência e o ALTER.
LOCK TABLE solicitacao_cancelamento, assinatura IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM solicitacao_cancelamento WHERE estado = 'efetivada')
     OR EXISTS (SELECT 1 FROM assinatura WHERE asaas_encerrada_em IS NOT NULL) THEN
    RAISE EXCEPTION 'cancelamentos efetivados: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'REVOKE UPDATE (asaas_encerrada_em, asaas_encerramento, pendencia_codigos, pendencia_alertada_em, asaas_put_recusado_em) '
    'ON assinatura FROM %I',
    papel
  );
  EXECUTE format(
    'REVOKE UPDATE (estado, efetivada_em, efetivacao_tentada_em, efetivacao_falha, efetivacao_falhas, '
    'efetivacao_alertada_em, efetivacao_geracao) ON solicitacao_cancelamento FROM %I',
    papel
  );
END
$$;

ALTER TABLE assinatura DROP CONSTRAINT assinatura_asaas_encerrada_check;
ALTER TABLE assinatura DROP COLUMN asaas_put_recusado_em;
ALTER TABLE assinatura DROP COLUMN pendencia_alertada_em;
ALTER TABLE assinatura DROP COLUMN pendencia_codigos;
ALTER TABLE assinatura DROP COLUMN asaas_encerramento;
ALTER TABLE assinatura DROP COLUMN asaas_encerrada_em;

DROP TRIGGER solicitacao_cancelamento_transicao ON solicitacao_cancelamento;
DROP FUNCTION solicitacao_cancelamento_transicao();
ALTER TABLE solicitacao_cancelamento DROP CONSTRAINT solicitacao_cancelamento_efetivada_data_check;
ALTER TABLE solicitacao_cancelamento DROP CONSTRAINT solicitacao_cancelamento_efetivada_em_check;
ALTER TABLE solicitacao_cancelamento DROP COLUMN efetivacao_geracao;
ALTER TABLE solicitacao_cancelamento DROP COLUMN efetivacao_falhas;
ALTER TABLE solicitacao_cancelamento DROP COLUMN efetivacao_falha;
ALTER TABLE solicitacao_cancelamento DROP COLUMN efetivacao_alertada_em;
ALTER TABLE solicitacao_cancelamento DROP COLUMN efetivacao_tentada_em;
ALTER TABLE solicitacao_cancelamento DROP COLUMN efetivada_em;
