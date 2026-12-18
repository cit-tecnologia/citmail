#!/bin/bash
# Backup do banco (CIT-95, CIT-411), o mesmo script nos dois ambientes:
# - homologação: diário, /usr/local/lib/citmail-homolog/backup, unidade citmail-homolog-backup.service
#   (roteiro em docs/homologacao-api.md);
# - produção: a cada 6 h, /usr/local/lib/citmail/backup, unidade citmail-backup.service
#   (roteiro em docs/producao-api.md, "Backup do banco").
# Instalado pelo responsável com dono root e chmod 755, rodado como postgres (autenticação peer, sem senha).
# Banco e diretório vêm só de CITMAIL_BACKUP_BANCO e CITMAIL_BACKUP_DIR (Environment= da unidade).
# Configurações opcionais, também do Environment= da unidade (valem sempre; valor inválido sai com 2):
# - CITMAIL_BACKUP_MESMO_DISCO=permitido: aceita o diretório no mesmo disco do banco (servidor de disco único)
#   e registra isso no log; ausente, recusa com código 3.
# - CITMAIL_BACKUP_GRUPO=<grupo>: grupo só de leitura dos dumps. O diretório passa a exigir modo 2750 (setgid),
#   dono igual ao usuário do backup e esse grupo; o dump pronto fica 640 com esse grupo. Ausente, exige 700
#   e o dump fica 600.
# - CITMAIL_BACKUP_MINIMO (1 a 1000, padrão 7): quantos dumps mais recentes a retenção nunca apaga.
# - CITMAIL_BACKUP_LIVRE_MB (0 a 1000000, padrão 0): espaço livre mínimo em MiB no diretório antes do dump.
#   Sempre se exige também o dobro do tamanho do dump mais recente deste banco; sem espaço, sai com 7.
# O dump, a conferência e a restauração passam sempre por stdin/stdout: nenhum binário do PostgreSQL
# recebe o arquivo como argumento. Overrides CITMAIL_BACKUP_PG_BIN, CITMAIL_BACKUP_URL e
# CITMAIL_BACKUP_DATA_DIR só para os testes, ignorados quando SUDO_USER está definido.
# Códigos: 2 configuração, 3 mesmo disco do banco, 4 diretório com modo, dono ou grupo errados, ou link
# simbólico (ou dump sem o grupo configurado), 6 dump sem a tabela pgmigrations, 7 espaço livre insuficiente.
# Retenção: dumps do banco com data no nome anterior a 30 dias, mas os CITMAIL_BACKUP_MINIMO mais recentes
# ficam sempre (relógio adiantado ou dump antigo demais não esvazia o diretório).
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

mesmo_disco="${CITMAIL_BACKUP_MESMO_DISCO:-}"
if [ -n "$mesmo_disco" ] && [ "$mesmo_disco" != permitido ]; then
  echo 'CITMAIL_BACKUP_MESMO_DISCO inválido: o único valor aceito é permitido' >&2
  exit 2
fi

grupo="${CITMAIL_BACKUP_GRUPO:-}"
gid_grupo=
if [ -n "$grupo" ]; then
  if [[ ! "$grupo" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
    echo 'CITMAIL_BACKUP_GRUPO inválido' >&2
    exit 2
  fi
  gid_grupo="$(getent group "$grupo" | cut -d: -f3)" || gid_grupo=
  if [[ ! "$gid_grupo" =~ ^[0-9]+$ ]]; then
    echo 'CITMAIL_BACKUP_GRUPO não existe' >&2
    exit 2
  fi
fi

minimo="${CITMAIL_BACKUP_MINIMO:-7}"
if [[ ! "$minimo" =~ ^[1-9][0-9]{0,3}$ ]] || [ "$minimo" -gt 1000 ]; then
  echo 'CITMAIL_BACKUP_MINIMO inválido: inteiro de 1 a 1000' >&2
  exit 2
fi

livre_mb="${CITMAIL_BACKUP_LIVRE_MB:-0}"
if [[ ! "$livre_mb" =~ ^(0|[1-9][0-9]{0,6})$ ]] || [ "$livre_mb" -gt 1000000 ]; then
  echo 'CITMAIL_BACKUP_LIVRE_MB inválido: inteiro de 0 a 1000000' >&2
  exit 2
fi

# Dumps deste banco no padrão exato do nome, do mais novo para o mais velho. O nome tem largura fixa:
# a ordem alfabética é a cronológica.
listar_dumps() {
  local arquivo antigo resto
  for arquivo in "$dir"/citmail-"$banco"-*.dump; do
    [ -f "$arquivo" ] && [ ! -L "$arquivo" ] || continue
    antigo="${arquivo##*/}"
    resto="${antigo#citmail-"$banco"-}"
    if [[ "$resto" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\.dump$ ]]; then
      printf '%s\n' "$antigo"
    fi
  done | sort -r
}

if [ -n "$grupo" ]; then
  if [ -L "$dir" ] || [ ! -d "$dir" ] || [ "$(stat -c %a "$dir")" != 2750 ] || [ "$(stat -c %u "$dir")" != "$(id -u)" ] \
    || [ "$(stat -c %g "$dir")" != "$gid_grupo" ]; then
    echo 'diretório de backup precisa existir (não pode ser link simbólico), com modo 2750, dono igual ao usuário do backup e o grupo de CITMAIL_BACKUP_GRUPO' >&2
    exit 4
  fi
elif [ -L "$dir" ] || [ ! -d "$dir" ] || [ "$(stat -c %a "$dir")" != 700 ] || [ "$(stat -c %u "$dir")" != "$(id -u)" ]; then
  echo 'diretório de backup precisa existir (não pode ser link simbólico), com modo 700 e dono igual ao usuário do backup' >&2
  exit 4
fi

dbname="${url:-$banco}"
if [ -z "$data_dir" ]; then
  data_dir="$("$pg_bin/psql" --dbname="$dbname" -Atc 'SHOW data_directory')"
fi
if [ "$(stat -c %d "$dir")" = "$(stat -c %d "$data_dir")" ]; then
  if [ "$mesmo_disco" != permitido ]; then
    echo 'backup no mesmo disco do banco' >&2
    exit 3
  fi
  echo 'backup no mesmo disco do banco: permitido por CITMAIL_BACKUP_MESMO_DISCO'
fi

# Restos de execuções interrompidas (kill, queda de energia: o trap não roda) deste banco. Nunca apaga .dump.
rm -f -- "$dir"/citmail-"$banco"-*.dump.parcial

# Espaço livre antes do dump: o maior entre o dobro do dump mais recente e CITMAIL_BACKUP_LIVRE_MB.
mapfile -t existentes < <(listar_dumps)
exigido=$((livre_mb * 1048576))
if [ "${#existentes[@]}" -gt 0 ]; then
  dobro=$((2 * $(stat -c %s "$dir/${existentes[0]}")))
  if [ "$dobro" -gt "$exigido" ]; then
    exigido=$dobro
  fi
fi
livre="$(df --output=avail -B1 "$dir" | tail -n 1 | tr -d ' ')"
if [[ ! "$livre" =~ ^[0-9]+$ ]] || [ "$livre" -lt "$exigido" ]; then
  echo "espaço livre insuficiente no diretório de backup: livre=${livre} exigido=${exigido} bytes" >&2
  exit 7
fi

inicio=$SECONDS
nome="citmail-$banco-$(date -u +%Y-%m-%dT%H%M%SZ).dump"
final="$dir/$nome"
parcial="$final.parcial"
trap 'rm -f "$parcial"' EXIT

# noclobber só no redirecionamento: o .parcial foi apagado acima; se algo o recriar (inclusive um link
# simbólico plantado), o shell recusa em vez de seguir.
set -C
"$pg_bin/pg_dump" -Fc --dbname="$dbname" > "$parcial"
set +C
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
# Com grupo de leitura: o .parcial ficou 600 até aqui (umask 077); só o dump já conferido abre para o grupo,
# que vem do setgid do diretório e é conferido antes do chmod, logo antes do mv.
if [ -n "$grupo" ]; then
  if [ "$(stat -c %g "$parcial")" != "$gid_grupo" ]; then
    echo 'dump sem o grupo de CITMAIL_BACKUP_GRUPO: conferir o setgid do diretório' >&2
    exit 4
  fi
  chmod 640 "$parcial"
fi
mv "$parcial" "$final"
echo "backup: arquivo=$nome tamanho=$(stat -c %s "$final") segundos=$((SECONDS - inicio))"

# Retenção pela data do nome (UTC): só os deste banco, no padrão exato, anteriores a hoje - 30 dias,
# e nunca os $minimo mais recentes.
corte="$(date -u -d '30 days ago' +%F)"
mapfile -t validos < <(listar_dumps)
for i in "${!validos[@]}"; do
  if [ "$i" -lt "$minimo" ]; then
    continue
  fi
  resto="${validos[$i]#citmail-"$banco"-}"
  if [[ "${resto:0:10}" < "$corte" ]]; then
    rm -f -- "$dir/${validos[$i]}"
  fi
done
