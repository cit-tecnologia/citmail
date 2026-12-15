#!/bin/bash
# Backup diário do banco da homologação (CIT-95; roteiro em docs/homologacao-api.md).
# Instalado pelo responsável em /usr/local/lib/citmail-homolog/backup (dono root, chmod 755) e
# rodado pela unidade citmail-homolog-backup.service como postgres (autenticação peer, sem senha).
# Banco e diretório vêm só de CITMAIL_BACKUP_BANCO e CITMAIL_BACKUP_DIR (Environment= da unidade).
# O dump, a conferência e a restauração passam sempre por stdin/stdout: nenhum binário do PostgreSQL
# recebe o arquivo como argumento. Overrides CITMAIL_BACKUP_PG_BIN, CITMAIL_BACKUP_URL e
# CITMAIL_BACKUP_DATA_DIR só para os testes, ignorados quando SUDO_USER está definido.
# Códigos: 2 configuração, 3 mesmo disco do banco, 4 diretório sem modo 700, de outro dono ou link simbólico.
# 6 dump sem a tabela pgmigrations.
# Retenção: dumps do banco com data no nome anterior a 30 dias, mas os 7 mais recentes ficam sempre
# (relógio adiantado ou dump antigo demais não esvazia o diretório).
set -euo pipefail
umask 077
export LC_ALL=C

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

if [ -L "$dir" ] || [ ! -d "$dir" ] || [ "$(stat -c %a "$dir")" != 700 ] || [ "$(stat -c %u "$dir")" != "$(id -u)" ]; then
  echo 'diretório de backup precisa existir (não pode ser link simbólico), com modo 700 e dono igual ao usuário do backup' >&2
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

# Restos de execuções interrompidas (kill, queda de energia: o trap não roda) deste banco. Nunca apaga .dump.
rm -f -- "$dir"/citmail-"$banco"-*.dump.parcial

inicio=$SECONDS
nome="citmail-$banco-$(date -u +%Y-%m-%dT%H%M%SZ).dump"
final="$dir/$nome"
parcial="$final.parcial"
trap 'rm -f "$parcial"' EXIT

"$pg_bin/pg_dump" -Fc --dbname="$dbname" > "$parcial"
# Lista o índice e exige a tabela de migrações (banco vazio ou errado não vira backup); depois lê o dump
# inteiro, descomprimindo tudo, com a saída em /dev/null (dump cortado ao meio passa no --list, mas não aqui;
# o dump continua entrando só por stdin).
lista="$("$pg_bin/pg_restore" --list < "$parcial")"
if ! grep -q 'TABLE DATA public pgmigrations' <<< "$lista"; then
  echo 'dump sem a tabela pgmigrations: banco vazio ou errado' >&2
  exit 6
fi
"$pg_bin/pg_restore" -f /dev/null < "$parcial"
sync "$parcial"
mv "$parcial" "$final"
echo "backup: arquivo=$nome tamanho=$(stat -c %s "$final") segundos=$((SECONDS - inicio))"

# Retenção pela data do nome (UTC): só os deste banco, no padrão exato, anteriores a hoje - 30 dias,
# e nunca os 7 mais recentes. O nome tem largura fixa: a ordem alfabética é a cronológica.
corte="$(date -u -d '30 days ago' +%F)"
mapfile -t validos < <(
  for arquivo in "$dir"/citmail-"$banco"-*.dump; do
    [ -f "$arquivo" ] && [ ! -L "$arquivo" ] || continue
    antigo="${arquivo##*/}"
    resto="${antigo#citmail-"$banco"-}"
    if [[ "$resto" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\.dump$ ]]; then
      printf '%s\n' "$antigo"
    fi
  done | sort -r
)
for i in "${!validos[@]}"; do
  if [ "$i" -lt 7 ]; then
    continue
  fi
  resto="${validos[$i]#citmail-"$banco"-}"
  if [[ "${resto:0:10}" < "$corte" ]]; then
    rm -f -- "$dir/${validos[$i]}"
  fi
done
