# Infraon update server

A dependency-free Rust server (std only) that serves what the VS Code extension needs from one machine:

| URL | Serves |
|---|---|
| `/infraon-assistant/updates/latest.json` | the signed update manifest |
| `/infraon-assistant/updates/<name>.vsix` | the packages named in the manifest |
| `/infraon-assistant/downloads/<name>.zip` | first-install zips (Windows, Mac, Linux) |
| `/healthz` | `ok` |

It is read-only, accepts only those file types and safe file names, keeps nothing in memory, and needs no restart to publish: copy the `.vsix`, then `latest.json`, and clients see them. The extension verifies every release with an ed25519 signature, so the connection need not be trusted. The extension's `infraonAssistant.updateUrl` defaults to `http://10.0.5.97:8787/infraon-assistant/updates/latest.json`.

```
server/update-server/
  Cargo.toml  Cargo.lock  src/main.rs     the server
  scripts/
    deploy-server.sh       install or update the SERVER on the machine (build there, systemd, firewall, health check)
    publish-release.sh     publish one new EXTENSION version (build, sign, upload .vsix then latest.json)
    set-version.sh         change only the extension's version number
    publish-installers.sh  build and upload the three first-install zips
    common.sh, rx.exp      shared settings and the ssh/scp helpers
```

## Everyday use (run from anywhere in the repo)

```sh
# 1. Release a new extension version (the server keeps running untouched)
server/update-server/scripts/publish-release.sh --version patch --notes "What changed"
#    other forms: --version 0.39.0, --mandatory, --vsix some.vsix, --no-build

# 2. Only change the version number, publish nothing
server/update-server/scripts/set-version.sh 0.38.3

# 3. Update the server program itself (after editing src/main.rs)
server/update-server/scripts/deploy-server.sh

# 4. First-install zips for the current version
server/update-server/scripts/publish-installers.sh
```

## Access and settings

The scripts reach the machine over ssh as `root@10.0.5.97`. Set up an ssh key once (`ssh-copy-id root@10.0.5.97`) and nothing else is needed. Without a key, put the password in the environment for that command only, never in a file: `INFRAON_SSH_PASSWORD='…' scripts/deploy-server.sh` (uses `expect`, which macOS includes).

Other settings: `INFRAON_UPDATE_HOST`, `INFRAON_UPDATE_USER`, `INFRAON_UPDATE_PORT`, `INFRAON_SIGNING_KEY` (default `~/.infraon-signing/update-signing-key.pem`; its public half must be listed in `src/core/updateKey.ts`; never commit it).

## On the server

Binary `/usr/local/bin/infraon-update-server`, source `/opt/infraon-update-server`, service `infraon-update-server` (`systemctl status`, `journalctl -u`), releases in `/srv/infraon-assistant/updates`, zips in `/srv/infraon-assistant/downloads`, port 8787.

## Build and test locally

```sh
cd server/update-server && cargo test && cargo run -- --dir ./updates --downloads-dir ./downloads --listen 127.0.0.1:8787
```
