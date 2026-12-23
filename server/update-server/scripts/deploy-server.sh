#!/usr/bin/env bash
# Installs or UPDATES the update server itself on the server (safe to run again: it is idempotent).
#   ./deploy-server.sh
# Uploads the Rust source, builds it there (installing a Rust toolchain with rustup if the machine has none), installs
# the binary to /usr/local/bin, writes the systemd unit, opens the firewall port, restarts the service and checks
# /healthz. The published releases and installer zips are not touched.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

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
cargo build --release 2>&1 | tail -2
install -m755 target/release/infraon-update-server /usr/local/bin/infraon-update-server
cat > /etc/systemd/system/infraon-update-server.service <<UNIT
[Unit]
Description=Infraon Code Assistant update server
After=network.target
[Service]
ExecStart=/usr/local/bin/infraon-update-server --dir $REMOTE_UPDATES --downloads-dir $REMOTE_DOWNLOADS --listen 0.0.0.0:$PORT
Restart=always
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable infraon-update-server >/dev/null 2>&1
systemctl restart infraon-update-server
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  firewall-cmd --permanent --add-port=$PORT/tcp >/dev/null && firewall-cmd --reload >/dev/null
fi"

wait_healthy
echo "==> server is up: http://$HOST:$PORT/healthz"
