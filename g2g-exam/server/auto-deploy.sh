#!/bin/sh
set -eu

REPO_ROOT="${G2G_REPO:-/opt/g2g-source}"
APP_DIR="${G2G_APP_DIR:-$REPO_ROOT/g2g-exam}"
BRANCH="${G2G_BRANCH:-main}"
COMPOSE_FILE="${G2G_COMPOSE_FILE:-docker-compose.traefik.yml}"
LOCK_FILE="${G2G_DEPLOY_LOCK:-/run/g2g-auto-deploy.lock}"
STATE_DIR="${G2G_DEPLOY_STATE_DIR:-/var/lib/g2g-auto-deploy}"
DEPLOYED_FILE="$STATE_DIR/deployed-sha"

log(){ printf '%s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"; }
short(){ printf '%s' "$1" | cut -c1-12; }

command -v git >/dev/null 2>&1 || { log "git not found"; exit 1; }
command -v docker >/dev/null 2>&1 || { log "docker not found"; exit 1; }
command -v flock >/dev/null 2>&1 || { log "flock not found"; exit 1; }
[ -d "$REPO_ROOT/.git" ] || { log "repo missing: $REPO_ROOT"; exit 1; }
[ -f "$APP_DIR/server/.env" ] || { log "server/.env missing; refusing deploy"; exit 1; }
[ -f "$APP_DIR/.env" ] || { log ".env missing; refusing deploy"; exit 1; }

mkdir -p "$STATE_DIR"
exec 9>"$LOCK_FILE"
flock -n 9 || exit 0

cd "$REPO_ROOT"
GIT_TERMINAL_PROMPT=0 git fetch --quiet origin "$BRANCH"
target="$(git rev-parse "FETCH_HEAD^{commit}")"
deployed="$(cat "$DEPLOYED_FILE" 2>/dev/null || true)"

compose(){ docker compose -f "$COMPOSE_FILE" "$@"; }
live_version(){ compose exec -T app node -e 'fetch("http://127.0.0.1:8080/api/version",{signal:AbortSignal.timeout(5000)}).then(r=>r.json()).then(x=>console.log(x.version))' 2>/dev/null || true; }
record(){
  printf '%s\n' "$target" >"$DEPLOYED_FILE.tmp"
  mv "$DEPLOYED_FILE.tmp" "$DEPLOYED_FILE"
  date +%s >"$STATE_DIR/checked-at"
}
verify(){
  compose exec -T app node /app/scripts/verify-release.mjs http://127.0.0.1:8080 "$1" >/dev/null 2>&1
}
# A recorded revision alone does not prove the running app still matches.
if [ -n "$deployed" ] && [ "$deployed" = "$target" ]; then
  last="$(cat "$STATE_DIR/checked-at" 2>/dev/null || echo 0)"
  case "$last" in ''|*[!0-9]*) last=0;; esac
  age=$(( $(date +%s) - last ))
  if [ "$age" -ge 0 ] && [ "$age" -lt 300 ]; then exit 0; fi
  expected="$(git show "$target:g2g-exam/src/release.js" | cut -s -d "'" -f2 | tail -1)"
  cd "$APP_DIR"
  if verify "$expected"; then record; exit 0; fi
  # Never rebuild a healthy version just because PostgreSQL is temporarily down.
  running="$(live_version)"
  if [ -z "$running" ] || [ "$running" = "$expected" ]; then
    log "health probe failed without confirmed version drift; check app and postgres"
    exit 1
  fi
  log "version drift: expected $expected; rebuilding"
  cd "$REPO_ROOT"
elif [ -n "$deployed" ] && git cat-file -e "$deployed^{commit}" 2>/dev/null &&
     git diff --quiet "$deployed" "$target" -- g2g-exam/; then
  git reset --hard "$target" >/dev/null
  record
  exit 0
fi

log "deploying G2G ${deployed:+$(short "$deployed") -> }$(short "$target")"
# VPS is a deployment checkout. Tracked local edits are intentionally discarded;
# untracked/ignored runtime secrets such as .env files are preserved.
git reset --hard "$target" >/dev/null

cd "$APP_DIR"
expected_version="$(sed -n "s/^export const APP_VERSION='\([0-9][0-9.]*\)';$/\1/p" src/release.js)"
if [ -z "$expected_version" ] || [ ! -f scripts/verify-release.mjs ]; then
  log "release verification source missing; refusing deploy"
  exit 1
fi
if ! sh server/check-code.sh; then
  log "syntax check FAILED at $(short "$target"); will retry next timer run"
  exit 1
fi

# One protected PostgreSQL backup before the demo -> authenticated-server cutover.
# Never import browser data, reset the database, or remove upload/database volumes.
cutover_backup="$STATE_DIR/pre-google-db-cutover.sql.gz"
postgres_id="$(docker compose -f "$COMPOSE_FILE" ps -q postgres)"
if [ -n "$postgres_id" ] && [ ! -s "$cutover_backup" ]; then
  umask 077
  backup_sql="$(mktemp "$STATE_DIR/google-db-cutover-XXXXXX.sql")"
  if ! docker compose -f "$COMPOSE_FILE" exec -T postgres pg_dump -U g2g g2g_exam >"$backup_sql"; then
    log "database backup FAILED; refusing cutover"
    exit 1
  fi
  gzip "$backup_sql"
  gzip -t "$backup_sql.gz"
  mv "$backup_sql.gz" "$cutover_backup"
  log "database backup saved before Google/server cutover"
fi

# Build separately so a compilation/network failure leaves the live app untouched.
previous="$(compose ps -q app)"
rollback_image=''
if [ -n "$previous" ]; then
  rollback_image="$(docker inspect --format '{{.Image}}' "$previous")"
  previous_version="$(live_version)"
  docker image tag "$rollback_image" "g2g-exam-rollback:last-good"
  rollback_image="g2g-exam-rollback:last-good"
fi
if ! compose build app; then
  log "build FAILED at $(short "$target"); current app unchanged"
  exit 1
fi
if [ -z "$postgres_id" ]; then
  log "postgres is not running; refusing to replace app"
  exit 1
fi
if compose up -d --no-deps --no-build app; then
  i=0
  while [ "$i" -lt 20 ]; do
    if verify "$expected_version"; then
      record
      log "deploy healthy at $(short "$target")"
      exit 0
    fi
    i=$((i+1))
    sleep 1
  done
fi

log "release FAILED at $(short "$target"); keeping last verified revision"
if [ -n "$rollback_image" ] && [ -n "$previous_version" ]; then
  # Override the image only. Keep project, network, ports, env and volumes.
  if printf 'services:\n  app:\n    image: "%s"\n' "$rollback_image" |
    compose -f - up -d --no-build --no-deps --pull never app; then
    i=0
    while [ "$i" -lt 20 ]; do
      if verify "$previous_version"; then log "previous app restored: $previous_version"; exit 1; fi
      i=$((i+1))
      sleep 1
    done
  fi
  log "rollback health unconfirmed; inspect app logs"
fi
exit 1
