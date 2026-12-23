#!/usr/bin/env bash
# Installs or UPDATES the update server itself on the server (safe to run again: it is idempotent).
#   ./deploy-server.sh
# Uploads the Rust source, builds it there (installing a Rust toolchain with rustup if the machine has none), installs
# the binary to /usr/local/bin, writes the systemd unit, opens the firewall port, restarts the service and checks
# /healthz. The published releases and installer zips are not touched.
#   ./deploy-server.sh [--skip-tests]
# Tests run locally first (cargo test). If the new binary is not healthy after the restart, the previous binary is
# put back and the script fails.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

if [ "${1:-}" != "--skip-tests" ] && command -v cargo >/dev/null; then
  echo "==> running tests locally"
  (cd "$SERVER_DIR" && cargo test --quiet 2>&1 | tail -4) || die "tests failed; not deploying (use --skip-tests to override)"
fi

echo "==> packaging source"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
tar czf "$TMP/src.tgz" -C "$SERVER_DIR" Cargo.toml Cargo.lock src

echo "==> uploading to $RUSER@$HOST"
rssh "mkdir -p $REMOTE_SRC $REMOTE_UPDATES $REMOTE_DOWNLOADS && chmod 755 /srv /srv/infraon-assistant $REMOTE_UPDATES $REMOTE_DOWNLOADS"
rscp "$TMP/src.tgz" "$REMOTE_SRC/"

echo "==> building and installing on the server"
rssh "set -e
cd $REMOTE_SRC && rm -rf src && tar xzf src.tgz
export PATH=\$PATH:/root/.cargo/bin
if ! cargo --version >/dev/null 2>&1; then rustup default stable; fi
cargo build --release --locked 2>&1 | tail -2
[ -x /usr/local/bin/infraon-update-server ] && cp -p /usr/local/bin/infraon-update-server /usr/local/bin/infraon-update-server.prev || true
install -m755 target/release/infraon-update-server /usr/local/bin/.infraon-update-server.new
mv -f /usr/local/bin/.infraon-update-server.new /usr/local/bin/infraon-update-server
cat > /etc/systemd/system/infraon-update-server.service <<UNIT
[Unit]
Description=Infraon Code Assistant update server
After=network.target
[Service]
ExecStart=/usr/local/bin/infraon-update-server --dir $REMOTE_UPDATES --downloads-dir $REMOTE_DOWNLOADS --listen 0.0.0.0:$PORT
Restart=always
RestartSec=2
TimeoutStopSec=30
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6
RestrictNamespaces=yes
LockPersonality=yes
SystemCallFilter=@system-service
CapabilityBoundingSet=
LimitNOFILE=8192
MemoryMax=256M
TasksMax=512
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable infraon-update-server >/dev/null 2>&1
systemctl restart infraon-update-server
healthy() { for _ in 1 2 3 4 5 6 7 8 9 10; do [ \"\$(curl -s -m 2 127.0.0.1:$PORT/healthz)\" = ok ] && return 0; sleep 1; done; return 1; }
if ! healthy; then
  echo 'new binary is not healthy; rolling back' >&2
  if [ -x /usr/local/bin/infraon-update-server.prev ]; then
    cp -p /usr/local/bin/infraon-update-server.prev /usr/local/bin/.infraon-update-server.new
    mv -f /usr/local/bin/.infraon-update-server.new /usr/local/bin/infraon-update-server
    systemctl restart infraon-update-server
  fi
  exit 1
fi
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  firewall-cmd --permanent --add-port=$PORT/tcp >/dev/null && firewall-cmd --reload >/dev/null
fi"

wait_healthy
echo "==> server is up: http://$HOST:$PORT/healthz"
