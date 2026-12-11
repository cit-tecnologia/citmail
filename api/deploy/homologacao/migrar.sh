#!/bin/bash
# Wrapper da migração da homologação (CIT-57; roteiro em docs/homologacao-api.md).
# Instalado pelo responsável em /usr/local/lib/citmail-homolog/migrar (dono root, chmod 755);
# o deploy o roda como citmail-homolog: sudo -n -u citmail-homolog /usr/local/lib/citmail-homolog/migrar <sha>.
# Carrega o login de migração com node --env-file= (sem source: senha com $, crase ou aspas
# continuaria literal) e roda o node-pg-migrate direto, sem npm (o usuário não tem HOME nem cache).
# Overrides CITMAIL_HOMOLOG_RAIZ, CITMAIL_HOMOLOG_ENV_MIGRACAO e CITMAIL_HOMOLOG_NODE só para
# os testes, ignorados quando SUDO_USER está definido (o env_reset do sudo já os descarta).
set -euo pipefail

raiz=/srv/citmail-homolog
node=/usr/bin/node
opcao_env=--env-file=/etc/citmail-homolog/migracao.env
if [ -z "${SUDO_USER:-}" ]; then
  raiz="${CITMAIL_HOMOLOG_RAIZ:-$raiz}"
  node="${CITMAIL_HOMOLOG_NODE:-$node}"
  if [ -n "${CITMAIL_HOMOLOG_ENV_MIGRACAO:-}" ]; then
    opcao_env="--env-file=$CITMAIL_HOMOLOG_ENV_MIGRACAO"
  fi
fi

if [ "$#" -ne 1 ] || [[ ! "$1" =~ ^[0-9a-f]{40}$ ]]; then
  echo 'uso: migrar <sha de 40 caracteres hexadecimais>' >&2
  exit 2
fi

cd "$raiz/releases/$1"
exec "$node" "$opcao_env" node_modules/node-pg-migrate/bin/node-pg-migrate.js up -m migrations
