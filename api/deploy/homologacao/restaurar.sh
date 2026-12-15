#!/bin/bash
# Restauração de um backup da homologação (CIT-95; roteiro em docs/homologacao-api.md).
# Instalado em /usr/local/lib/citmail-homolog/restaurar (dono root, chmod 755) e rodado pelo
# responsável como postgres. Restaura num banco já criado e vazio; nunca sobrescreve tabelas.
# O arquivo entra só por stdin (pg_restore < arquivo). Overrides CITMAIL_BACKUP_PG_BIN e
# CITMAIL_BACKUP_URL (URL do servidor terminada no nome de um banco, que é trocado pelo destino)
# só para os testes, ignorados quando SUDO_USER está definido.
# Códigos: 2 uso ou argumento inválido, 5 destino com tabelas.
set -euo pipefail
umask 077

pg_bin=/usr/bin
url=
if [ -z "${SUDO_USER:-}" ]; then
  pg_bin="${CITMAIL_BACKUP_PG_BIN:-$pg_bin}"
  url="${CITMAIL_BACKUP_URL:-}"
fi

if [ "$#" -ne 2 ] || [[ ! "${1##*/}" =~ ^citmail-[a-z0-9_]+-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\.dump$ ]] \
  || [[ ! "$2" =~ ^[a-z0-9_]{1,53}$ ]] || [ ! -f "$1" ]; then
  echo 'uso: restaurar <arquivo citmail-<banco>-AAAA-MM-DDTHHMMSSZ.dump> <banco>' >&2
  exit 2
fi
arquivo="$1"
banco="$2"

dbname="$banco"
if [ -n "$url" ]; then
  dbname="${url%/*}/$banco"
fi

tabelas="$("$pg_bin/psql" --dbname="$dbname" -Atc "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')")"
if [ "$tabelas" != 0 ]; then
  echo 'banco de destino já tem tabelas' >&2
  exit 5
fi

"$pg_bin/pg_restore" --exit-on-error --single-transaction --dbname="$dbname" < "$arquivo"
echo "restaurado: banco=$banco"
