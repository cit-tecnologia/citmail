-- Up Migration
-- Nome e telefone do titular alterados pelo painel (E5-H9; CIT-87; ADR 0014, emenda da
-- decisão 4): o papel da aplicação passa a atualizar `nome` e `telefone` do `cliente`.
-- `email`, `documento` e `tipo_pessoa` seguem sem UPDATE. O papel `<banco>_aplicacao` já
-- existe: nasce na migração da auditoria (CIT-58).
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('GRANT UPDATE (nome, telefone) ON cliente TO %I', papel);
END
$$;

-- Down Migration
-- Sem guarda: só o privilégio sai; os valores gravados ficam.
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE UPDATE (nome, telefone) ON cliente FROM %I', papel);
END
$$;
