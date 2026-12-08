-- Up Migration
-- Cancelamento registrado sem a data de encerramento quando o Asaas não responde (CIT-289;
-- ADRs 0008 e 0011): `solicitacao_cancelamento.encerra_em` anulável (a varredura do worker
-- calcula depois), colunas de controle dessa varredura e do alerta, a assinatura em
-- `cancelamento_solicitado` sem data, UPDATE por coluna para o papel da aplicação (o mesmo
-- da API e do worker) e a ação `cancelamento_data_calculada` no CHECK da auditoria (mesma
-- lista de `src/auditoria/vocabulario.js`).

-- `data_tentada_em`: última tentativa da varredura (gravada antes do Asaas; as tentadas há
-- pouco saem do lote). `data_falha`: código da última falha (nunca texto livre).
-- `data_geracao` e `data_alertada_em`: alerta da data pendente, no máximo um a cada 24 h
-- (uma geração por alerta; mesmo molde de `assinatura_alteracao`, CIT-83).
ALTER TABLE solicitacao_cancelamento ALTER COLUMN encerra_em DROP NOT NULL;
ALTER TABLE solicitacao_cancelamento ADD COLUMN data_tentada_em timestamptz;
ALTER TABLE solicitacao_cancelamento ADD COLUMN data_falha text CHECK (data_falha ~ '^[a-z][a-z0-9_]{0,47}$');
ALTER TABLE solicitacao_cancelamento ADD COLUMN data_alertada_em timestamptz;
ALTER TABLE solicitacao_cancelamento ADD COLUMN data_geracao integer NOT NULL DEFAULT 0 CHECK (data_geracao >= 0);

-- Em `cancelamento_solicitado`, só a solicitação é obrigatória (a data pode vir depois); em
-- `ativa`, as duas nulas; `cancelada` livre (efetivação). Data sem solicitação, nunca.
ALTER TABLE assinatura DROP CONSTRAINT assinatura_cancelamento_check;
ALTER TABLE assinatura ADD CONSTRAINT assinatura_cancelamento_check CHECK (
  estado = 'cancelada'
  OR ((estado = 'cancelamento_solicitado') = (solicitacao_cancelamento_id IS NOT NULL))
);
ALTER TABLE assinatura ADD CONSTRAINT assinatura_encerra_em_check CHECK (
  encerra_em IS NULL OR solicitacao_cancelamento_id IS NOT NULL
);

-- Ação nova da auditoria: data de encerramento calculada pela varredura do worker.
ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada'
));

-- UPDATE só na data e nas colunas de controle (nunca motivo, comentário, protocolo nem estado:
-- a efetivação fica para a CIT-290). O compare-and-set fica no `WHERE` do serviço. Nada de DELETE.
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'GRANT UPDATE (encerra_em, data_tentada_em, data_falha, data_alertada_em, data_geracao) '
    'ON solicitacao_cancelamento TO %I',
    papel
  );
END
$$;

-- Down Migration
-- Guarda: com solicitação sem data, assinatura em `cancelamento_solicitado` sem data ou
-- auditoria da ação nova, o down é recusado (o NOT NULL e o CHECK antigos não caberiam, e a
-- trilha perderia a ação). O LOCK impede uma escrita entre a conferência e o ALTER.
LOCK TABLE solicitacao_cancelamento, assinatura, auditoria IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM solicitacao_cancelamento WHERE encerra_em IS NULL)
     OR EXISTS (SELECT 1 FROM assinatura WHERE estado = 'cancelamento_solicitado' AND encerra_em IS NULL)
     OR EXISTS (SELECT 1 FROM auditoria WHERE acao = 'cancelamento_data_calculada') THEN
    RAISE EXCEPTION 'cancelamentos sem data de encerramento: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada'
));

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'REVOKE UPDATE (encerra_em, data_tentada_em, data_falha, data_alertada_em, data_geracao) '
    'ON solicitacao_cancelamento FROM %I',
    papel
  );
END
$$;

ALTER TABLE assinatura DROP CONSTRAINT assinatura_encerra_em_check;
ALTER TABLE assinatura DROP CONSTRAINT assinatura_cancelamento_check;
ALTER TABLE assinatura ADD CONSTRAINT assinatura_cancelamento_check CHECK (
  estado = 'cancelada'
  OR ((estado = 'cancelamento_solicitado') = (solicitacao_cancelamento_id IS NOT NULL AND encerra_em IS NOT NULL))
);

ALTER TABLE solicitacao_cancelamento DROP COLUMN data_geracao;
ALTER TABLE solicitacao_cancelamento DROP COLUMN data_alertada_em;
ALTER TABLE solicitacao_cancelamento DROP COLUMN data_falha;
ALTER TABLE solicitacao_cancelamento DROP COLUMN data_tentada_em;
ALTER TABLE solicitacao_cancelamento ALTER COLUMN encerra_em SET NOT NULL;
