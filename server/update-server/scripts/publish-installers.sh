#!/usr/bin/env bash
# Builds the three first-install zips for the current version and uploads them to the server's downloads folder.
#   ./publish-installers.sh
# build-installers.js reads installer files from git HEAD, so commit installer changes first.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
cd "$REPO"
V="$(pkg_version)"
[ -f "infraon-code-assistant-$V.vsix" ] || die "build the package first: infraon-code-assistant-$V.vsix is missing (run publish-release.sh or vsce package)"
node scripts/build-installers.js >/dev/null
ZIPS=(InfraonCodeAssistant-Installer-$V.zip InfraonCodeAssistant-Mac-Installer-$V.zip InfraonCodeAssistant-Linux-Installer-$V.zip)
rscp "${ZIPS[@]}" "$REMOTE_DOWNLOADS/"
rssh "chmod 644 $REMOTE_DOWNLOADS/*"
for z in "${ZIPS[@]}"; do
  [ "$(curl -s -o /dev/null -w '%{http_code}' -m 10 "$BASE_URL/downloads/$z")" = 200 ] || die "$z is not served"
  echo "$BASE_URL/downloads/$z"
done
