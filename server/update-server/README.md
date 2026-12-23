# Infraon update server

A dependency-free Rust server (std only, one ~400 KB binary) that serves what the VS Code extension needs from one machine:

| URL | Serves |
|---|---|
| `/infraon-assistant/updates/latest.json` | the signed update manifest |
| `/infraon-assistant/updates/<name>.vsix` | the packages named in the manifest |
| `/infraon-assistant/downloads/<name>.zip` | first-install zips (Windows, Mac, Linux) |
| `/healthz` | `ok` (liveness) |
| `/metrics` | Prometheus counters: requests, status classes, bytes, active/rejected connections |

It is read-only, accepts only those file types and safe file names, keeps nothing in memory, and needs no restart to publish: copy the `.vsix`, then `latest.json`, and clients see them. The extension verifies every release with an ed25519 signature, so the connection need not be trusted. The extension's `infraonAssistant.updateUrl` defaults to `http://10.0.5.97:8787/infraon-assistant/updates/latest.json`.

## Robustness and scale

- **Bounded:** a fixed pool of worker threads (default 2 x CPUs) takes connections from a bounded queue. A full queue answers `503` + `Retry-After` immediately instead of growing memory.
- **Slow or hostile clients:** idle, header and write timeouts, an 8 KB line limit, 64 headers max, no request bodies, and a strict file-name whitelist. A panic costs one connection, not the process.
- **Efficient:** keep-alive, `ETag`/`304` for `latest.json` (the extension re-checks every 4 hours), `Range` so an interrupted package download resumes, `sendfile` for whole files, immutable cache headers on versioned `.vsix` so a proxy or CDN can sit in front.
- **Operable:** graceful shutdown on SIGTERM (finishes in-flight downloads), access log to journald, `/metrics`, systemd hardening and resource limits, automatic rollback if a new binary is unhealthy, atomic uploads (a client never sees a half-written file).
- **Scaling further:** one instance serves thousands of checks per second on a small VM. Beyond that, put nginx or a CDN in front (the cache headers allow it) or run several instances behind a load balancer; they share nothing, only the two directories (copy releases to each, or mount shared storage).

Settings are flags or environment variables; run `infraon-update-server --help` for the list (`--workers`, `--queue`, timeouts, `--quiet`).

```
server/update-server/
  Cargo.toml  Cargo.lock
  src/lib.rs  design overview          src/config.rs   settings and validation
  src/http.rs request parser, responses  src/files.rs    routes, name whitelist, ETag, Range
  src/server.rs worker pool, shutdown  src/metrics.rs  counters
  src/main.rs entry point, signals     tests/serve.rs  end-to-end tests over real sockets
  scripts/
    deploy-server.sh       install or update the SERVER (tests, build there, systemd, firewall, health check, rollback)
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
cd server/update-server && cargo test && cargo clippy --all-targets && cargo run -- --dir ./updates --downloads-dir ./downloads --listen 127.0.0.1:8787
```
