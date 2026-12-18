#!/bin/bash
# Restauração de um backup do banco (CIT-95, CIT-411), o mesmo script nos dois ambientes: homologação em
# /usr/local/lib/citmail-homolog/restaurar (roteiro em docs/homologacao-api.md) e produção em
# /usr/local/lib/citmail/restaurar (roteiro em docs/producao-api.md). Dono root, chmod 755, rodado pelo
# responsável como o usuário do sistema dono dos dumps (postgres), mas CONECTANDO ao PostgreSQL como o
# login de migração (<login-migracao>, dono do banco de destino, criado com createdb -O), nunca como
# superusuário: um CHECK com função do dono do schema executa durante o COPY. O login vem de PGUSER; a
# senha, de PGPASSFILE (arquivo 600) ou do ambiente: nunca da linha de comando. pg_restore --no-owner
# (objetos ficam do login) e sem --no-acl (os GRANT ao <banco>_aplicacao voltam).
# Restaura num banco já criado e vazio; nunca sobrescreve tabelas.
# O arquivo entra só por stdin (pg_restore < arquivo). Overrides CITMAIL_BACKUP_PG_BIN e
# CITMAIL_BACKUP_URL (URL do servidor terminada no nome de um banco, que é trocado pelo destino)
# só para os testes, ignorados quando SUDO_USER está definido.
# Códigos: 2 uso, argumento ou PGUSER inválido (inclui banco postgres, template0 e template1), 5 destino com
# tabelas, 6 PGUSER é superusuário.
# Com CITMAIL_BACKUP_URL, a URL não leva usuário nem senha.
set -euo pipefail
umask 077
export LC_ALL=C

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
case "$banco" in
  postgres|template0|template1)
    echo 'banco de destino não pode ser postgres, template0 ou template1' >&2
    exit 2
    ;;
esac
usuario="${PGUSER:-}"
if [ -z "$usuario" ] || [[ "$usuario" == *[\<\>]* ]] || [[ ! "$usuario" =~ ^[A-Za-z0-9_.-]{1,63}$ ]]; then
  echo 'PGUSER precisa ser o login de migração (dono do banco de destino)' >&2
  exit 2
fi

dbname="$banco"
if [ -n "$url" ]; then
  dbname="${url%/*}/$banco"
fi

super="$("$pg_bin/psql" -U "$usuario" --dbname="$dbname" -Atc "select rolsuper from pg_roles where rolname = current_user")"
if [ "$super" != f ]; then
  echo 'a restauração não roda como superusuário: usar o login de migração' >&2
  exit 6
fi

tabelas="$("$pg_bin/psql" -U "$usuario" --dbname="$dbname" -Atc "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')")"
if [ "$tabelas" != 0 ]; then
  echo 'banco de destino já tem tabelas' >&2
  exit 5
fi

"$pg_bin/pg_restore" -U "$usuario" --no-owner --exit-on-error --single-transaction --dbname="$dbname" < "$arquivo"
echo "restaurado: banco=$banco"
