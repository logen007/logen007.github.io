#!/usr/bin/env bash
# Dedicated Exam vhost, two loopback ports. Never run compose down or recreate postgres.
set -Eeuo pipefail
umask 077
root=${G2G_REPO:-/opt/g2g-source}
config=${G2G_COMPOSE_FILE:?Set the absolute path to Exam compose.json}
state=/var/lib/g2g-auto-deploy
site=/etc/nginx/sites-available/g2g-exam
domain=exam.g2gcareer.com
mkdir -p "$state"
exec 9>/run/g2g-auto-deploy.lock
flock -n 9 || exit 0
cd "$root"
export GIT_TERMINAL_PROMPT=0
timeout 35 git fetch -q --no-tags origin refs/heads/exam-release
target=$(git rev-parse 'FETCH_HEAD^{commit}')
version=$(git show "$target:g2g-exam/src/release.js" | sed -n "s/^export const APP_VERSION='\([0-9.]*\)';/\1/p")
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
port=$(sed -nE 's@^\s*proxy_pass http://127\.0\.0\.1:(878[78]);\s*$@\1@p' "$site")
case "$port" in
  8787) next=8788 ;;
  8788) next=8787 ;;
  *) echo 'Unexpected Exam upstream'; exit 1 ;;
esac
old=$(docker ps --filter label=com.docker.compose.project=g2g-exam --format '{{.ID}} {{.Ports}}' | awk -v port="$port" 'index($0,"127.0.0.1:"port"->8080/tcp"){print $1}')
[[ $old =~ ^[a-f0-9]{12}$ ]]
healthy(){
  local origin="http://127.0.0.1:$1"
  curl -fsS --max-time 4 "$origin/api/health" | python3 -c 'import json,sys;x=json.load(sys.stdin);sys.exit(not(x.get("ok") is True and x.get("database") is True and x.get("backend")=="vps"))' &&
  curl -fsS --max-time 4 "$origin/api/version" | python3 -c 'import json,sys;sys.exit(json.load(sys.stdin)["version"]!=sys.argv[1])' "$2"
}
if [[ $(cat "$state/deployed-sha" 2>/dev/null || :) == "$target" ]] &&
   [[ $(docker inspect -f '{{.Config.Image}}' "$old") == "g2g-exam-app:$target" ]] && healthy "$port" "$version"; then
  exit 0
fi
git diff --quiet HEAD -- g2g-exam
git merge-base --is-ancestor HEAD "$target"
git merge --ff-only "$target"
cd g2g-exam
[[ -f "$config" && "$config" == /* && ! -L "$site" ]]
compose(){ docker compose -p g2g-exam -f "$config" "$@"; }
[[ -n $(compose ps -q postgres) ]]
echo "Building $target ($version) on $next"
image=g2g-exam-app:$target
docker build --label "org.opencontainers.image.revision=$target" -t "$image" -f server/Dockerfile .
# Keep a validated DB dump on the host. Never restore over live data automatically.
compose exec -T postgres pg_dump -U g2g -Fc g2g_exam > "$state/before.dump.tmp"
compose exec -T postgres pg_restore -l < "$state/before.dump.tmp" >/dev/null
mv "$state/before.dump.tmp" "$state/before.dump"
cp -p "$site" "$state/before.nginx"
docker image tag "$(docker inspect -f '{{.Image}}' "$old")" g2g-exam-rollback:last-good
name=g2g-exam-slot-$next
if docker container inspect "$name" >/dev/null 2>&1; then
  [[ $(docker inspect -f '{{.State.Running}}' "$name") == false ]]
  docker rm "$name"
fi
previous=$(curl -fsS --max-time 5 "http://127.0.0.1:$port/api/version" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')
candidate=''
switched=0
rollback(){
  trap - ERR INT TERM
  set +e
  echo "Deployment failed; restoring $old"
  docker update --restart unless-stopped "$old" >/dev/null
  docker start "$old" >/dev/null || exit 2
  if (( switched )); then
    for i in {1..30}; do healthy "$port" "$previous" 2>/dev/null && break; sleep 1; done
    healthy "$port" "$previous" || exit 2
    cp -p "$state/before.nginx" "$site" && nginx -t && systemctl reload nginx || exit 2
  fi
  if [[ -n $candidate ]]; then docker stop -t 30 "$candidate" >/dev/null; fi
  echo "Restored $previous on $port"
  exit 1
}
trap rollback ERR INT TERM
# Override only the image. Compose run preserves the app network, env and persistent mounts.
printf 'services:\n  app:\n    image: "%s"\n' "$image" |
  compose -f - run -d --no-deps --pull never --name "$name" -e EXAM_WAIT_FOR_ACTIVATION=1 -p "127.0.0.1:$next:8080" app
candidate=$name
for i in {1..40}; do healthy "$next" "$version" 2>/dev/null && break; sleep 1; done
healthy "$next" "$version" || rollback
docker exec "$name" node /app/scripts/verify-release.mjs http://127.0.0.1:8080 "$version"
docker update --restart unless-stopped "$name" >/dev/null
switched=1
sed -i "s|proxy_pass http://127.0.0.1:$port;|proxy_pass http://127.0.0.1:$next;|" "$site"
nginx -t
systemctl reload nginx
verify_edge(){
  curl -fsS --resolve "$domain:443:127.0.0.1" --max-time 6 "https://$domain/api/version" |
    python3 -c 'import json,sys;sys.exit(json.load(sys.stdin)["version"]!=sys.argv[1])' "$version"
}
sleep 2
verify_edge || rollback
healthy "$next" "$version" || rollback
docker stop -t 45 "$old" >/dev/null
docker exec "$name" touch /tmp/exam-active
sleep 2
docker exec "$name" test -f /tmp/exam-ready
healthy "$next" "$version" || rollback
verify_edge
printf '%s\n' "$target" > "$state/deployed-sha.tmp"
mv "$state/deployed-sha.tmp" "$state/deployed-sha"
trap - ERR INT TERM
echo "Serving $target ($version) on $next"
