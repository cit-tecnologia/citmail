#!/usr/bin/env bash
# Instalador da API em produção (CIT-93, desenho A; roteiro e runbook em docs/producao-api.md).
# Instalado pelo responsável em /usr/local/lib/citmail/implantar (dono root, chmod 755), sempre a
# partir do sha da tag. O usuário de deploy só o dispara (sudoers de uma linha):
#   sudo -n /usr/local/lib/citmail/implantar <tag> <sha>
# O código não vem do runner: o instalador busca a tag no repositório público, confere que ela
# resolve para o sha e que o commit pertence à main, e monta o release como root por git archive.
# A saída de cada etapa vai só para /srv/citmail/implantacoes/<sha>-<data>.log (600, dono root);
# no stdout/stderr (público no Actions) saem só as linhas "etapa: ..." e "resultado: ...".
# Códigos: 0 ok; 1 erro inesperado; 2 argumento inválido; 3 tag abaixo de v1.1.0, tag que não
# resolve para o sha, commit fora da main ou falha no fetch; 4 npm ci falhou; 5 migração falhou;
# 6 restart falhou; 7 health falhou; 8 worker não ficou active (ou já tinha reiniciado antes, ou
# reiniciou durante a verificação); 9 deriva: o instalador em execução difere do
# deploy/producao/implantar.sh da tag; 10 já há outra implantação em curso (trava flock).
# Release existente inválido sai com 1 (limpeza no runbook).
# Overrides por env só para os testes, ignorados quando SUDO_USER está definido (o env_reset do
# sudo já os descarta): CITMAIL_PROD_RAIZ, CITMAIL_PROD_GIT, CITMAIL_PROD_ORIGEM,
# CITMAIL_PROD_NODE, CITMAIL_PROD_ENV_MIGRACAO, CITMAIL_PROD_SAUDE_TENTATIVAS,
# CITMAIL_PROD_SAUDE_INTERVALO, CITMAIL_PROD_WORKER_INTERVALO e CITMAIL_PROD_TRAVA.
set -euo pipefail

RAIZ=/srv/citmail
GIT_DIR_INSTALADOR=/var/lib/citmail/git
ORIGEM=https://github.com/cit-tecnologia/citmail.git
NODE=/usr/bin/node
ENV_MIGRACAO=/etc/citmail/migracao.env
SAUDE_TENTATIVAS=30
SAUDE_INTERVALO=2
WORKER_INTERVALO=5
TRAVA=/run/lock/citmail-implantar.lock
if [ -z "${SUDO_USER:-}" ]; then
  RAIZ="${CITMAIL_PROD_RAIZ:-$RAIZ}"
  GIT_DIR_INSTALADOR="${CITMAIL_PROD_GIT:-$GIT_DIR_INSTALADOR}"
  ORIGEM="${CITMAIL_PROD_ORIGEM:-$ORIGEM}"
  NODE="${CITMAIL_PROD_NODE:-$NODE}"
  ENV_MIGRACAO="${CITMAIL_PROD_ENV_MIGRACAO:-$ENV_MIGRACAO}"
  SAUDE_TENTATIVAS="${CITMAIL_PROD_SAUDE_TENTATIVAS:-$SAUDE_TENTATIVAS}"
  SAUDE_INTERVALO="${CITMAIL_PROD_SAUDE_INTERVALO:-$SAUDE_INTERVALO}"
  WORKER_INTERVALO="${CITMAIL_PROD_WORKER_INTERVALO:-$WORKER_INTERVALO}"
  TRAVA="${CITMAIL_PROD_TRAVA:-$TRAVA}"
fi
SAUDE_URL='http://127.0.0.1:3200/api/health'
USUARIO_SERVICO=citmail
USUARIO_BUILD=citmail-build
UNIDADE_API=citmail-api.service
UNIDADE_WORKER=citmail-worker.service
RELEASES_MANTIDOS=5

log=''
reportado=0
preparo=''
tmp_build=''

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
  if [ -n "$preparo" ] && [ -e "$preparo" ]; then
    rm -rf -- "$preparo"
  fi
  if [ -n "$tmp_build" ] && [ -e "$tmp_build" ]; then
    rm -rf -- "$tmp_build"
  fi
  if [ "$reportado" = 0 ] && [ "$codigo" != 0 ]; then
    printf 'resultado: %s (erro inesperado; ver o log da implantação)\n' "$codigo" >&2
  fi
}

# Mantém os RELEASES_MANTIDOS mais recentes pelo marcador .implantado-em, o alvo de current e o
# anterior. Release sem marcador válido (implantação que não chegou ao fim) e pasta .preparo-*
# órfã são removidos, nunca o alvo de current nem o anterior. A trava impede outra implantação
# em paralelo, então nenhuma pasta .preparo-* é de uma execução viva.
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
  for dir in "$RAIZ"/releases/.preparo-*; do
    [ -e "$dir" ] || continue
    echo "removendo $(basename "$dir")"
    rm -rf -- "$dir"
  done
  for dir in "$RAIZ"/releases/*/; do
    nome=$(basename "$dir")
    [[ "$nome" =~ ^[0-9a-f]{40}$ ]] || continue
    [ "$nome" = "$sha" ] || [ "$nome" = "$anterior" ] && continue
    marcador=''
    [ -f "$dir.implantado-em" ] && marcador=$(head -c 32 "$dir.implantado-em" | tr -d '[:space:]')
    [[ "$marcador" =~ ^[0-9]+$ ]] && continue
    echo "removendo release sem marcador $nome"
    rm -rf -- "${RAIZ:?}/releases/$nome"
  done
}

principal() {
  trap ao_sair EXIT

  etapa 'argumentos'
  if [ "$#" -ne 2 ]; then
    falhar 2 'uso: implantar <tag vX.Y.Z> <sha de 40 caracteres hexadecimais>'
  fi
  local tag="$1" sha="$2"
  [[ "$tag" =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || falhar 2 'tag inválida'
  local maior="${BASH_REMATCH[1]}" menor="${BASH_REMATCH[2]}" patch="${BASH_REMATCH[3]}"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || falhar 2 'sha inválido'
  [ "${#maior}" -le 9 ] && [ "${#menor}" -le 9 ] && [ "${#patch}" -le 9 ] || falhar 2 'tag inválida'
  [[ "$SAUDE_TENTATIVAS" =~ ^[1-9][0-9]*$ ]] || falhar 2 'CITMAIL_PROD_SAUDE_TENTATIVAS inválida'
  [[ "$SAUDE_INTERVALO" =~ ^[0-9]+$ ]] || falhar 2 'CITMAIL_PROD_SAUDE_INTERVALO inválida'
  [[ "$WORKER_INTERVALO" =~ ^[0-9]+$ ]] || falhar 2 'CITMAIL_PROD_WORKER_INTERVALO inválida'
  # piso v1.1.0: a primeira tag da main com este instalador e o workflow de produção
  maior=$((10#$maior)) menor=$((10#$menor)) patch=$((10#$patch))
  if [ "$maior" -lt 1 ] || { [ "$maior" -eq 1 ] && [ "$menor" -lt 1 ]; }; then
    falhar 3 'tag abaixo de v1.1.0'
  fi

  local release="$RAIZ/releases/$sha"
  local instalador
  instalador=$(readlink -f -- "${BASH_SOURCE[0]}")

  # uma implantação por vez: o descritor 9 segura a trava até o processo terminar
  mkdir -p -- "$(dirname -- "$TRAVA")"
  exec 9>> "$TRAVA"
  if ! flock -n 9; then
    falhar 10 'já há uma implantação em curso; aguardar o fim e rodar de novo'
  fi

  log="$RAIZ/implantacoes/$sha-$(date -u '+%Y%m%dT%H%M%SZ').log"
  (
    umask 077
    mkdir -p -- "$RAIZ/implantacoes"
    chmod 700 -- "$RAIZ/implantacoes"
    : >> "$log"
    chmod 600 -- "$log"
  )
  umask 022
  mkdir -p -- "$RAIZ/releases"

  local anterior=''
  if [ -L "$RAIZ/current" ]; then
    anterior=$(basename "$(readlink -f "$RAIZ/current")")
  fi
  # para o Rollback do runbook: o release que estava em current antes desta execução
  printf 'tag: %s\nsha: %s\nanterior: %s\n' "$tag" "$sha" "${anterior:-nenhum}" >> "$log"

  etapa 'fetch'
  if [ ! -d "$GIT_DIR_INSTALADOR" ]; then
    git init --bare --quiet -- "$GIT_DIR_INSTALADOR" >> "$log" 2>&1 || falhar 3 'repositório do instalador não foi criado'
  fi
  if ! git -C "$GIT_DIR_INSTALADOR" fetch --quiet --no-tags --prune "$ORIGEM" \
      '+refs/heads/main:refs/remotes/origin/main' '+refs/tags/*:refs/tags/*' >> "$log" 2>&1; then
    falhar 3 'fetch da main e da tag falhou'
  fi

  etapa 'conferência'
  local resolvido
  resolvido=$(git -C "$GIT_DIR_INSTALADOR" rev-parse --verify --quiet "refs/tags/$tag^{commit}" 2>> "$log") || resolvido=''
  if [ "$resolvido" != "$sha" ]; then
    falhar 3 'a tag não resolve para o sha informado'
  fi
  if ! git -C "$GIT_DIR_INSTALADOR" merge-base --is-ancestor "$sha" refs/remotes/origin/main >> "$log" 2>&1; then
    falhar 3 'o commit não pertence à main'
  fi

  etapa 'archive'
  preparo="$RAIZ/releases/.preparo-$sha-$$"
  rm -rf -- "$preparo"
  mkdir -m 700 -- "$preparo"
  if ! git -C "$GIT_DIR_INSTALADOR" archive --format=tar "$sha" -- \
      api/src api/migrations api/deploy api/package.json api/package-lock.json 2>> "$log" \
      | tar -x -C "$preparo" --strip-components=1 --no-same-owner >> "$log" 2>&1; then
    falhar 1 'git archive do commit falhou'
  fi

  etapa 'deriva'
  local hash_instalador hash_tag
  hash_instalador=$(sha256sum 2>> "$log" < "$instalador" | cut -d' ' -f1) || hash_instalador=''
  hash_tag=$(sha256sum 2>> "$log" < "$preparo/deploy/producao/implantar.sh" | cut -d' ' -f1) || hash_tag=''
  if [ -z "$hash_instalador" ] || [ "$hash_instalador" != "$hash_tag" ]; then
    falhar 9 'instalador desatualizado: reinstalar a partir de deploy/producao/implantar.sh da tag'
  fi

  etapa 'npm ci'
  # npm ci sem privilégio: o usuário de build (sem acesso a /etc/citmail) recebe a pasta de preparo
  # e um HOME temporário para o cache; depois o release volta a ser do root
  tmp_build=$(mktemp -d -t citmail-build.XXXXXX)
  if ! chown -R "$USUARIO_BUILD" "$preparo" >> "$log" 2>&1 || ! chown "$USUARIO_BUILD" "$tmp_build" >> "$log" 2>&1; then
    falhar 4 'npm ci falhou (posse do usuário de build)'
  fi
  if ! (cd "$preparo" && runuser -u "$USUARIO_BUILD" -- env HOME="$tmp_build" npm_config_cache="$tmp_build/npm" \
      npm ci --omit=dev --ignore-scripts) >> "$log" 2>&1; then
    falhar 4 'npm ci falhou'
  fi
  rm -rf -- "$tmp_build"
  tmp_build=''

  etapa 'permissões'
  # nenhum processo do usuário de build pode sobreviver ao chown: mudaria o release depois dele
  pkill -KILL -u "$USUARIO_BUILD" >> "$log" 2>&1 || true
  chown -R root:root "$preparo" >> "$log" 2>&1
  chmod -R go-w,go+rX "$preparo" >> "$log" 2>&1
  if [ -e "$release" ] || [ -L "$release" ]; then
    # o mesmo sha já foi montado antes (republicação): o release existente, do root, é reaproveitado
    if [ ! -d "$release" ] || [ -L "$release" ]; then
      falhar 1 'release existente inválido (ver Runbook)'
    fi
    rm -rf -- "$preparo"
  else
    mv -T "$preparo" "$release" >> "$log" 2>&1
  fi
  preparo=''

  etapa 'migração'
  if ! (cd "$release" && runuser -u "$USUARIO_SERVICO" -- "$NODE" "--env-file=$ENV_MIGRACAO" \
      node_modules/node-pg-migrate/bin/node-pg-migrate.js up -m migrations) >> "$log" 2>&1; then
    falhar 5 'migração falhou; current não foi trocado'
  fi

  etapa 'troca de current'
  local temporario="$RAIZ/.current-$$"
  ln -sfn -- "releases/$sha" "$temporario" >> "$log" 2>&1
  mv -T "$temporario" "$RAIZ/current" >> "$log" 2>&1

  etapa 'restart'
  if ! systemctl restart "$UNIDADE_API" >> "$log" 2>&1; then
    falhar 6 'restart da API falhou; current já aponta para o release novo: ver Rollback no runbook'
  fi
  if ! systemctl restart "$UNIDADE_WORKER" >> "$log" 2>&1; then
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
  # NRestarts crescente denuncia crash-loop que caiu na janela active
  restarts_antes=$(systemctl show -p NRestarts --value "$UNIDADE_WORKER" 2>> "$log") || restarts_antes=''
  printf 'NRestarts antes: %s\n' "$restarts_antes" >> "$log"
  if [[ "$restarts_antes" =~ ^[0-9]+$ ]] && [ "$restarts_antes" -gt 0 ]; then
    falhar 8 "worker já reiniciou (NRestarts $restarts_antes) logo após o restart: ver Rollback no runbook"
  fi
  for verificacao in 1 2; do
    sleep "$WORKER_INTERVALO"
    # exige código 0 e a linha "active"
    if ! saida=$(systemctl is-active "$UNIDADE_WORKER" 2>> "$log"); then
      printf '%s\n' "$saida" >> "$log"
      falhar 8 "worker não está active (verificação $verificacao): ver Rollback no runbook"
    fi
    printf '%s\n' "$saida" >> "$log"
    if ! grep -qx 'active' <<< "$saida"; then
      falhar 8 "worker não está active (verificação $verificacao): ver Rollback no runbook"
    fi
  done
  restarts_depois=$(systemctl show -p NRestarts --value "$UNIDADE_WORKER" 2>> "$log") || restarts_depois=''
  printf 'NRestarts depois: %s\n' "$restarts_depois" >> "$log"
  if ! [[ "$restarts_antes" =~ ^[0-9]+$ && "$restarts_depois" =~ ^[0-9]+$ ]]; then
    falhar 8 'NRestarts do worker ilegível: ver Rollback no runbook'
  fi
  if [ "$restarts_depois" -gt "$restarts_antes" ]; then
    falhar 8 "worker reiniciou durante a verificação (NRestarts $restarts_antes -> $restarts_depois): ver Rollback no runbook"
  fi

  etapa 'marcador'
  date +%s > "$release/.implantado-em"

  if [ -n "$anterior" ] && [ "$anterior" != "$sha" ]; then
    etapa 'poda'
    if ! podar "$sha" "$anterior" >> "$log" 2>&1; then
      etapa 'poda incompleta (ver o log)'
    fi
  fi

  reportado=1
  printf 'resultado: 0\n'
}

principal "$@"
