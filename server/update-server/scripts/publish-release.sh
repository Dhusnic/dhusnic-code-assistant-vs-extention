#!/usr/bin/env bash
# Publishes ONE new extension version to the update server. The server itself is not touched or restarted.
#   ./publish-release.sh [--version x.y.z|patch|minor|major] [--notes "text"] [--mandatory] [--vsix file] [--no-build]
#
# Steps: (optional) set the version, compile and package the .vsix, sign latest.json with the private key, upload the
# .vsix FIRST and latest.json second (so no client sees a manifest whose package is missing), then check the server
# serves the new manifest. Installed extensions pick it up within 4 hours, or at once with "Check for Updates".
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

VERSION="" NOTES="" MANDATORY="" VSIX="" BUILD=1
while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:?}"; shift 2 ;;
    --notes) NOTES="${2:?}"; shift 2 ;;
    --mandatory) MANDATORY=--mandatory; shift ;;
    --vsix) VSIX="${2:?}"; BUILD=0; shift 2 ;;
    --no-build) BUILD=0; shift ;;
    *) die "unknown argument $1" ;;
  esac
done
KEY="${INFRAON_SIGNING_KEY:-$HOME/.infraon-signing/update-signing-key.pem}"
[ -f "$KEY" ] || die "signing key not found: $KEY"

cd "$REPO"
[ -z "$VERSION" ] || "$HERE/set-version.sh" "$VERSION"
if [ -z "$VSIX" ]; then
  VSIX="$REPO/infraon-code-assistant-$(pkg_version).vsix"
  if [ "$BUILD" = 1 ]; then
    echo "==> compiling and packaging $(pkg_version)"
    npm run compile >/dev/null
    npx vsce package --no-dependencies -o "$VSIX" >/dev/null
  fi
fi
[ -f "$VSIX" ] || die "package not found: $VSIX"

OUT="$(mktemp -d)"; trap 'rm -rf "$OUT"' EXIT
echo "==> signing $(basename "$VSIX")"
args=(--vsix "$VSIX" --out "$OUT" --key "$KEY")
[ -z "$NOTES" ] || args+=(--notes "$NOTES")
[ -z "$MANDATORY" ] || args+=("$MANDATORY")
node scripts/sign-update.js "${args[@]}"

echo "==> uploading to $HOST"
rscp "$OUT/$(basename "$VSIX")" "$REMOTE_UPDATES/"
rscp "$OUT/latest.json" "$REMOTE_UPDATES/"
rssh "chmod 644 $REMOTE_UPDATES/*"

LIVE="$(curl -s -m 5 "$BASE_URL/updates/latest.json" | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).version")"
EXPECT="$(node -p "JSON.parse(require('fs').readFileSync('$OUT/latest.json','utf8')).version")"
[ "$LIVE" = "$EXPECT" ] || die "server serves $LIVE, expected $EXPECT"
echo "==> published $LIVE: $BASE_URL/updates/latest.json"
