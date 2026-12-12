#!/usr/bin/env bash
# Implantação da API na homologação (CIT-57; roteiro e runbook em docs/homologacao-api.md).
# Roda na VPS como o usuário de deploy, chamado pelo job publicar-api:
#   bash /srv/citmail-homolog/releases/.envio-<sha>-<run_id>/deploy/homologacao/implantar.sh <sha> <run_id>
# A saída de cada etapa vai só para /srv/citmail-homolog/implantacoes/<sha>-<run_id>.log (600);
# no stdout/stderr (público no Actions) saem só as linhas "etapa: ..." e "resultado: ...".
# Códigos: 0 ok; 2 argumento inválido ou envio inexistente; 3 wrapper instalado difere do release;
# 4 npm ci falhou; 5 migração falhou; 6 restart falhou; 7 health falhou; 8 worker não ficou active
# (ou reiniciou durante a verificação: NRestarts aumentou).
# Overrides por env só para os testes (o script roda como deploy, sem ganho de privilégio):
# CITMAIL_HOMOLOG_RAIZ, CITMAIL_HOMOLOG_MIGRAR, CITMAIL_HOMOLOG_SAUDE_TENTATIVAS,
# CITMAIL_HOMOLOG_SAUDE_INTERVALO e CITMAIL_HOMOLOG_WORKER_INTERVALO.
set -euo pipefail

RAIZ="${CITMAIL_HOMOLOG_RAIZ:-/srv/citmail-homolog}"
WRAPPER="${CITMAIL_HOMOLOG_MIGRAR:-/usr/local/lib/citmail-homolog/migrar}"
SAUDE_TENTATIVAS="${CITMAIL_HOMOLOG_SAUDE_TENTATIVAS:-30}"
SAUDE_INTERVALO="${CITMAIL_HOMOLOG_SAUDE_INTERVALO:-2}"
WORKER_INTERVALO="${CITMAIL_HOMOLOG_WORKER_INTERVALO:-5}"
SAUDE_URL='http://127.0.0.1:3100/api/health'
RELEASES_MANTIDOS=5

log=''
reportado=0

etapa() {
  printf 'etapa: %s\n' "$1"
  if [ -n "$log" ]; then
    printf '\n== %s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$1" >> "$log"
  fi
}

falhar() {
  reportado=1
  printf 'resultado: %s (%s)\n' "$1" "$2" >&2
  exit "$1"
}

ao_sair() {
  local codigo=$?
  if [ "$reportado" = 0 ] && [ "$codigo" != 0 ]; then
    printf 'resultado: %s (erro inesperado; ver o log da implantação)\n' "$codigo" >&2
  fi
}

# Mantém os RELEASES_MANTIDOS mais recentes pelo marcador .implantado-em, o alvo de current e o
# anterior; release sem marcador nunca é podado.
podar() {
  local sha="$1" anterior="$2" dir nome marcador
  local -a ordenados=()
  while IFS= read -r nome; do
    ordenados+=("$nome")
  done < <(
    for dir in "$RAIZ"/releases/*/; do
      nome=$(basename "$dir")
      [[ "$nome" =~ ^[0-9a-f]{40}$ ]] || continue
      [ -f "$dir.implantado-em" ] || continue
      marcador=$(head -c 32 "$dir.implantado-em" | tr -d '[:space:]')
      [[ "$marcador" =~ ^[0-9]+$ ]] || continue
      printf '%s %s\n' "$marcador" "$nome"
    done | sort -rn | cut -d' ' -f2
  )
  local i
  for i in "${!ordenados[@]}"; do
    nome="${ordenados[$i]}"
    if [ "$i" -lt "$RELEASES_MANTIDOS" ] || [ "$nome" = "$sha" ] || [ "$nome" = "$anterior" ]; then
      continue
    fi
    echo "removendo release $nome"
    rm -rf -- "${RAIZ:?}/releases/$nome"
  done
}

# Remove os envios órfãos de execuções anteriores; nunca o desta execução.
podar_envios() {
  local envio_atual="$1" dir
  for dir in "$RAIZ"/releases/.envio-*; do
    [ -e "$dir" ] || continue
    [ "$dir" = "$envio_atual" ] && continue
    echo "removendo envio $(basename "$dir")"
    rm -rf -- "$dir"
  done
}

principal() {
  trap ao_sair EXIT

  etapa 'argumentos'
  if [ "$#" -ne 2 ]; then
    falhar 2 'uso: implantar.sh <sha> <run_id>'
  fi
  local sha="$1" run_id="$2"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || falhar 2 'sha inválido'
  [[ "$run_id" =~ ^[0-9]+$ ]] || falhar 2 'run_id inválido'
  [[ "$SAUDE_TENTATIVAS" =~ ^[1-9][0-9]*$ ]] || falhar 2 'CITMAIL_HOMOLOG_SAUDE_TENTATIVAS inválida'
  [[ "$SAUDE_INTERVALO" =~ ^[0-9]+$ ]] || falhar 2 'CITMAIL_HOMOLOG_SAUDE_INTERVALO inválida'
  [[ "$WORKER_INTERVALO" =~ ^[0-9]+$ ]] || falhar 2 'CITMAIL_HOMOLOG_WORKER_INTERVALO inválida'

  local envio="$RAIZ/releases/.envio-$sha-$run_id"
  local release="$RAIZ/releases/$sha"
  if [ ! -d "$envio" ] || [ -L "$envio" ]; then
    falhar 2 'envio inexistente'
  fi

  # 077 só para o log privado; o release (npm ci, marcador) precisa ser legível por citmail-homolog
  log="$RAIZ/implantacoes/$sha-$run_id.log"
  (
    umask 077
    mkdir -p "$RAIZ/implantacoes"
    chmod 700 "$RAIZ/implantacoes"
    : >> "$log"
    chmod 600 "$log"
  )
  umask 022

  # caso: novo (release inexistente), existente (sha antigo fora de current) ou atual (já é current)
  local anterior='' caso descartar_envio=0
  if [ -L "$RAIZ/current" ]; then
    anterior=$(basename "$(readlink -f "$RAIZ/current")")
  fi
  # para o Rollback do runbook: o release que estava em current antes desta execução
  printf 'anterior: %s\n' "${anterior:-nenhum}" >> "$log"
  if [ -e "$release" ] || [ -L "$release" ]; then
    if [ ! -d "$release" ] || [ -L "$release" ]; then
      falhar 2 'release existente inválido'
    fi
    descartar_envio=1
    if [ -L "$RAIZ/current" ] && [ "$(readlink -f "$RAIZ/current")" = "$(readlink -f "$release")" ]; then
      caso='atual'
    else
      caso='existente'
    fi
  else
    caso='novo'
  fi
  etapa "caso: $caso"

  if [ "$caso" = 'novo' ]; then
    etapa 'envio'
    # o rsync cria o envio com o umask da sessão ssh: normaliza antes de virar release
    chmod -R u=rwX,go=rX "$envio" >> "$log" 2>&1
    mv -T "$envio" "$release" >> "$log" 2>&1
  else
    chmod 755 "$release" >> "$log" 2>&1
  fi

  if [ "$caso" != 'atual' ]; then
    etapa 'npm ci'
    if ! (cd "$release" && umask 022 && npm ci --omit=dev --ignore-scripts) >> "$log" 2>&1; then
      falhar 4 'npm ci falhou'
    fi

    etapa 'wrapper'
    local hash_instalado hash_release
    hash_instalado=$(sha256sum 2>> "$log" < "$WRAPPER" | cut -d' ' -f1) || hash_instalado=''
    hash_release=$(sha256sum 2>> "$log" < "$release/deploy/homologacao/migrar.sh" | cut -d' ' -f1) || hash_release=''
    if [ -z "$hash_instalado" ] || [ "$hash_instalado" != "$hash_release" ]; then
      falhar 3 'wrapper instalado difere de deploy/homologacao/migrar.sh do release'
    fi

    etapa 'migração'
    if ! sudo -n -u citmail-homolog "$WRAPPER" "$sha" >> "$log" 2>&1; then
      falhar 5 'migração falhou; current não foi trocado'
    fi

    etapa 'troca de current'
    local temporario="$RAIZ/.current-$run_id"
    ln -sfn "releases/$sha" "$temporario" >> "$log" 2>&1
    mv -T "$temporario" "$RAIZ/current" >> "$log" 2>&1
  fi

  etapa 'restart'
  if ! sudo -n /usr/bin/systemctl restart citmail-homolog-api.service >> "$log" 2>&1; then
    falhar 6 'restart da API falhou; current já aponta para o release novo: ver Rollback no runbook'
  fi
  if ! sudo -n /usr/bin/systemctl restart citmail-homolog-worker.service >> "$log" 2>&1; then
    falhar 6 'restart do worker falhou; current já aponta para o release novo: ver Rollback no runbook'
  fi

  etapa 'health'
  local tentativa=1 corpo saude_ok=0
  while :; do
    if corpo=$(curl -fsS --max-time 5 "$SAUDE_URL" 2>> "$log"); then
      printf '%s\n' "$corpo" >> "$log"
      if [[ "$corpo" == *'"status":"ok"'* && "$corpo" == *'"banco":"ok"'* ]]; then
        saude_ok=1
        break
      fi
    fi
    [ "$tentativa" -ge "$SAUDE_TENTATIVAS" ] && break
    tentativa=$((tentativa + 1))
    sleep "$SAUDE_INTERVALO"
  done
  if [ "$saude_ok" != 1 ]; then
    falhar 7 "health sem status e banco ok após $SAUDE_TENTATIVAS tentativas: ver Rollback no runbook"
  fi

  etapa 'worker'
  local verificacao saida restarts_antes restarts_depois
  # sem sudo: show só lê; NRestarts crescente denuncia crash-loop que caiu na janela active
  restarts_antes=$(systemctl show -p NRestarts --value citmail-homolog-worker.service 2>> "$log") || restarts_antes=''
  printf 'NRestarts antes: %s\n' "$restarts_antes" >> "$log"
  for verificacao in 1 2; do
    sleep "$WORKER_INTERVALO"
    # sem sudo: is-active só lê o estado; exige código 0 e a linha "active"
    if ! saida=$(systemctl is-active citmail-homolog-worker.service 2>> "$log"); then
      printf '%s\n' "$saida" >> "$log"
      falhar 8 "worker não está active (verificação $verificacao): ver Rollback no runbook"
    fi
    printf '%s\n' "$saida" >> "$log"
    if ! grep -qx 'active' <<< "$saida"; then
      falhar 8 "worker não está active (verificação $verificacao): ver Rollback no runbook"
    fi
  done
  restarts_depois=$(systemctl show -p NRestarts --value citmail-homolog-worker.service 2>> "$log") || restarts_depois=''
  printf 'NRestarts depois: %s\n' "$restarts_depois" >> "$log"
  if ! [[ "$restarts_antes" =~ ^[0-9]+$ && "$restarts_depois" =~ ^[0-9]+$ ]]; then
    falhar 8 'NRestarts do worker ilegível: ver Rollback no runbook'
  fi
  if [ "$restarts_depois" -gt "$restarts_antes" ]; then
    falhar 8 "worker reiniciou durante a verificação (NRestarts $restarts_antes -> $restarts_depois): ver Rollback no runbook"
  fi

  etapa 'marcador'
  date +%s > "$release/.implantado-em"

  if [ "$caso" != 'atual' ] && [ -n "$anterior" ]; then
    etapa 'poda'
    if ! podar "$sha" "$anterior" >> "$log" 2>&1; then
      etapa 'poda incompleta (ver o log)'
    fi
  fi

  etapa 'limpeza de envios órfãos'
  if ! podar_envios "$envio" >> "$log" 2>&1; then
    etapa 'limpeza de envios incompleta (ver o log)'
  fi

  if [ "$descartar_envio" = 1 ]; then
    etapa 'limpeza do envio'
    rm -rf -- "$envio"
  fi

  reportado=1
  printf 'resultado: 0\n'
}

principal "$@"
