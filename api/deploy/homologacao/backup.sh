#!/bin/bash
# Backup diário do banco da homologação (CIT-95; roteiro em docs/homologacao-api.md).
# Instalado pelo responsável em /usr/local/lib/citmail-homolog/backup (dono root, chmod 755) e
# rodado pela unidade citmail-homolog-backup.service como postgres (autenticação peer, sem senha).
# Banco e diretório vêm só de CITMAIL_BACKUP_BANCO e CITMAIL_BACKUP_DIR (Environment= da unidade).
# O dump, a conferência e a restauração passam sempre por stdin/stdout: nenhum binário do PostgreSQL
# recebe o arquivo como argumento. Overrides CITMAIL_BACKUP_PG_BIN, CITMAIL_BACKUP_URL e
# CITMAIL_BACKUP_DATA_DIR só para os testes, ignorados quando SUDO_USER está definido.
# Códigos: 2 configuração, 3 mesmo disco do banco, 4 diretório sem modo 700 ou de outro dono.
set -euo pipefail
umask 077

pg_bin=/usr/bin
url=
data_dir=
if [ -z "${SUDO_USER:-}" ]; then
  pg_bin="${CITMAIL_BACKUP_PG_BIN:-$pg_bin}"
  url="${CITMAIL_BACKUP_URL:-}"
  data_dir="${CITMAIL_BACKUP_DATA_DIR:-}"
fi

banco="${CITMAIL_BACKUP_BANCO:-}"
dir="${CITMAIL_BACKUP_DIR:-}"
if [ -z "$banco" ] || [ -z "$dir" ] || [[ "$banco$dir" == *[\<\>]* ]]; then
  echo 'configuração ausente ou com placeholder: CITMAIL_BACKUP_BANCO e CITMAIL_BACKUP_DIR' >&2
  exit 2
fi
if [[ ! "$banco" =~ ^[a-z0-9_]{1,53}$ ]]; then
  echo 'CITMAIL_BACKUP_BANCO inválido' >&2
  exit 2
fi

if [ ! -d "$dir" ] || [ "$(stat -c %a "$dir")" != 700 ] || [ "$(stat -c %u "$dir")" != "$(id -u)" ]; then
  echo 'diretório de backup precisa existir, com modo 700 e dono igual ao usuário do backup' >&2
  exit 4
fi

dbname="${url:-$banco}"
if [ -z "$data_dir" ]; then
  data_dir="$("$pg_bin/psql" --dbname="$dbname" -Atc 'SHOW data_directory')"
fi
if [ "$(stat -c %d "$dir")" = "$(stat -c %d "$data_dir")" ]; then
  echo 'backup no mesmo disco do banco' >&2
  exit 3
fi

inicio=$SECONDS
nome="citmail-$banco-$(date -u +%Y-%m-%dT%H%M%SZ).dump"
final="$dir/$nome"
parcial="$final.parcial"
trap 'rm -f "$parcial"' EXIT

"$pg_bin/pg_dump" -Fc --dbname="$dbname" > "$parcial"
"$pg_bin/pg_restore" --list < "$parcial" > /dev/null
sync "$parcial"
mv "$parcial" "$final"
echo "backup: arquivo=$nome tamanho=$(stat -c %s "$final") segundos=$((SECONDS - inicio))"

# Retenção pela data do nome (UTC): só os deste banco, no padrão exato, anteriores a hoje - 30 dias.
corte="$(date -u -d '30 days ago' +%F)"
for arquivo in "$dir"/citmail-"$banco"-*.dump; do
  [ -f "$arquivo" ] || continue
  antigo="${arquivo##*/}"
  resto="${antigo#citmail-"$banco"-}"
  if [[ "$resto" =~ ^([0-9]{4}-[0-9]{2}-[0-9]{2})T[0-9]{6}Z\.dump$ ]] && [[ "${BASH_REMATCH[1]}" < "$corte" ]]; then
    rm -f -- "$arquivo"
  fi
done
