#!/usr/bin/env bash
# Shared settings and helpers for the update-server scripts. Source it; do not run it.
#
# Settings (environment variables, all optional):
#   INFRAON_UPDATE_HOST      server address            (default 10.0.5.97)
#   INFRAON_UPDATE_USER      ssh user                  (default root)
#   INFRAON_UPDATE_PORT      port the server listens on (default 8787)
#   INFRAON_SSH_PASSWORD     only when ssh keys are not set up (needs `expect`, preinstalled on macOS). Never stored.
#   INFRAON_SIGNING_KEY      private signing key       (default ~/.infraon-signing/update-signing-key.pem)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$SERVER_DIR/../.." && pwd)"
HOST="${INFRAON_UPDATE_HOST:-10.0.5.97}"
RUSER="${INFRAON_UPDATE_USER:-root}"
PORT="${INFRAON_UPDATE_PORT:-8787}"
REMOTE_SRC=/opt/infraon-update-server
REMOTE_UPDATES=/srv/infraon-assistant/updates
REMOTE_DOWNLOADS=/srv/infraon-assistant/downloads
BASE_URL="http://$HOST:$PORT/infraon-assistant"

die() { echo "error: $*" >&2; exit 1; }

# rssh <command>      run a command on the server
# rscp <file>... <remote dir>   copy files to the server
if [ -n "${INFRAON_SSH_PASSWORD:-}" ]; then
  # expect exits with the remote command's status; keep it (a pipe to grep would hide it).
  rssh() { local out rc=0; out="$("$HERE/rx.exp" ssh "$RUSER@$HOST" "$@")" || rc=$?; printf '%s\n' "$out" | grep -v -e '^spawn ' -e 'password:' || true; return $rc; }
  rscp() { local dest="${*: -1}"; local n=$(($# - 1)); "$HERE/rx.exp" scp "${@:1:$n}" "$RUSER@$HOST:$dest" >/dev/null; }
else
  rssh() { ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new "$RUSER@$HOST" "$@"; }
  rscp() { local dest="${*: -1}"; local n=$(($# - 1)); scp -o BatchMode=yes -o StrictHostKeyChecking=accept-new "${@:1:$n}" "$RUSER@$HOST:$dest" >/dev/null; }
fi

# rput <local file> <remote dir>   upload atomically: write ".<name>.part" then rename, so a client can never
# download a half-written file (the server never serves names starting with a dot).
rput() {
  local f="$1" dir="$2" n; n="$(basename "$1")"
  rscp "$f" "$dir/.$n.part"
  rssh "chmod 644 '$dir/.$n.part' && mv -f '$dir/.$n.part' '$dir/$n'"
}

pkg_version() { node -p "require('$REPO/package.json').version"; }

# wait_healthy: the server answers /healthz
wait_healthy() {
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if [ "$(curl -s -m 3 "http://$HOST:$PORT/healthz" || true)" = "ok" ]; then return 0; fi
    sleep 1
  done
  die "server did not answer http://$HOST:$PORT/healthz"
}
