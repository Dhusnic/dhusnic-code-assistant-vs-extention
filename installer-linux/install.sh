#!/bin/bash
# Infraon Code Assistant - one-click Linux installer and updater, for any distribution.
# The extension (.vsix) is platform-neutral JavaScript, so only the VS Code install step differs between distros:
#   - VS Code already present (deb/rpm, snap, flatpak, tarball, or `code` on PATH) -> used as is.
#   - Missing -> installed with the distro's own package manager from Microsoft's official repository
#     (apt, dnf/yum, zypper), from the AUR package on Arch (via yay/paru) or snap, and as a last resort the
#     official tarball unpacked into ~/.local (no root needed).
# First install: installs VS Code if missing, installs the extension, asks for the API key, and configures everything.
# Already installed: updates the extension in place and keeps the saved API key (no questions).
# --reset-key: asks for the API key again (also when updating) and replaces the saved one.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
BASE_URL="https://172.16.48.75:30400/v1"
EXT_ID="infraon.infraon-code-assistant"
RESET_KEY=0
for arg in "$@"; do
  case "$arg" in
    --reset-key|-ResetKey) RESET_KEY=1 ;;
  esac
done

step() { printf '\n\033[36m==> %s\033[0m\n' "$1"; }
ok()   { printf '\033[32m    %s\033[0m\n' "$1"; }
warn() { printf '\033[33m    %s\033[0m\n' "$1"; }
die()  { printf '\n\033[31mERROR: %s\033[0m\n' "$1"; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

echo
echo "  Infraon Code Assistant - installer (Linux)"
echo "  ------------------------------------------"

# --- find the extension package ---
VSIX="$(ls "$HERE"/infraon-code-assistant-*.vsix 2>/dev/null | sort | tail -1)"
[ -n "$VSIX" ] || die "Cannot find infraon-code-assistant-*.vsix next to this script ($HERE). Extract the whole archive first."
NEW_VERSION="$(basename "$VSIX" | sed -E 's/.*-([0-9]+\.[0-9]+\.[0-9]+)\.vsix$/\1/')"
ok "Package: $(basename "$VSIX")"

# root commands: run directly as root, otherwise through sudo (asks for the user's own password).
if [ "$(id -u)" = 0 ]; then SUDO=""; elif have sudo; then SUDO="sudo"; else SUDO="none"; fi
as_root() { [ "$SUDO" = "none" ] && return 1; $SUDO "$@"; }

# --- 1. VS Code (the only dependency; the SSH library is bundled in the extension) ---
# Prints a command that runs the VS Code CLI. Flatpak needs a wrapper, so this may be a small script path.
find_code() {
  for c in code code-insiders; do have "$c" && { command -v "$c"; return; }; done
  for p in /usr/bin/code /usr/share/code/bin/code /snap/bin/code /var/lib/snapd/snap/bin/code \
           /opt/visual-studio-code/bin/code /opt/VSCode-linux-x64/bin/code \
           "$HOME/.local/share/vscode/VSCode-linux-x64/bin/code" "$HOME/.local/share/vscode/VSCode-linux-arm64/bin/code" \
           "$HOME/.local/share/vscode/VSCode-linux-armhf/bin/code"; do
    [ -x "$p" ] && { echo "$p"; return; }
  done
  if have flatpak && flatpak info com.visualstudio.code >/dev/null 2>&1; then
    local w="$HOME/.infraon-assistant/code-flatpak"
    mkdir -p "$(dirname "$w")"
    printf '#!/bin/sh\nexec flatpak run --command=code com.visualstudio.code "$@"\n' > "$w"
    chmod 755 "$w"
    echo "$w"
  fi
}

arch_name() {
  case "$(uname -m)" in
    x86_64|amd64) echo x64 ;;
    aarch64|arm64) echo arm64 ;;
    armv7l|armhf) echo armhf ;;
    *) echo "" ;;
  esac
}

install_apt() {
  as_root apt-get update -y &&
  as_root apt-get install -y wget gpg apt-transport-https ca-certificates &&
  wget -qO- https://packages.microsoft.com/keys/microsoft.asc | gpg --dearmor > "$TMP/packages.microsoft.gpg" &&
  as_root install -D -o root -g root -m 644 "$TMP/packages.microsoft.gpg" /etc/apt/keyrings/packages.microsoft.gpg &&
  echo "deb [arch=amd64,arm64,armhf signed-by=/etc/apt/keyrings/packages.microsoft.gpg] https://packages.microsoft.com/repos/code stable main" \
    | as_root tee /etc/apt/sources.list.d/vscode.list >/dev/null &&
  as_root apt-get update -y &&
  as_root apt-get install -y code
}

write_rpm_repo() {
  printf '[code]\nname=Visual Studio Code\nbaseurl=https://packages.microsoft.com/yumrepos/vscode\nenabled=1\ngpgcheck=1\ngpgkey=https://packages.microsoft.com/keys/microsoft.asc\n' \
    | as_root tee "$1" >/dev/null
}

install_dnf() {  # $1 = dnf or yum
  as_root rpm --import https://packages.microsoft.com/keys/microsoft.asc &&
  write_rpm_repo /etc/yum.repos.d/vscode.repo &&
  as_root "$1" install -y code
}

install_zypper() {
  as_root rpm --import https://packages.microsoft.com/keys/microsoft.asc &&
  write_rpm_repo /etc/zypp/repos.d/vscode.repo &&
  as_root zypper --non-interactive refresh &&
  as_root zypper --non-interactive install code
}

install_arch() {
  # Microsoft publishes no Arch repo; the AUR package repackages the official build.
  if have yay; then yay -S --noconfirm visual-studio-code-bin
  elif have paru; then paru -S --noconfirm visual-studio-code-bin
  else return 1; fi
}

install_snap() { have snap && as_root snap install code --classic; }

install_tarball() {  # no root needed: official build into ~/.local
  local a; a="$(arch_name)"
  [ -n "$a" ] || return 1
  have curl || have wget || return 1
  local url="https://code.visualstudio.com/sha/download?build=stable&os=linux-$a"
  if have curl; then curl -fL "$url" -o "$TMP/vscode.tar.gz"; else wget -O "$TMP/vscode.tar.gz" "$url"; fi || return 1
  mkdir -p "$HOME/.local/share/vscode" "$HOME/.local/bin"
  rm -rf "$HOME/.local/share/vscode/VSCode-linux-$a"
  tar -xzf "$TMP/vscode.tar.gz" -C "$HOME/.local/share/vscode" || return 1
  ln -sf "$HOME/.local/share/vscode/VSCode-linux-$a/bin/code" "$HOME/.local/bin/code"
  mkdir -p "$HOME/.local/share/applications"
  cat > "$HOME/.local/share/applications/code.desktop" <<EOF
[Desktop Entry]
Name=Visual Studio Code
Exec=$HOME/.local/share/vscode/VSCode-linux-$a/code %F
Icon=$HOME/.local/share/vscode/VSCode-linux-$a/resources/app/resources/linux/code.png
Type=Application
Categories=Development;IDE;
EOF
  warn "Installed into ~/.local/share/vscode (add ~/.local/bin to PATH to use 'code' in a terminal)."
}

step "Checking Visual Studio Code"
CODE="$(find_code || true)"
if [ -z "$CODE" ]; then
  warn "VS Code not found - installing it."
  TMP="$(mktemp -d)"
  [ "$SUDO" = "sudo" ] && warn "You may be asked for your Linux password (sudo) to install VS Code."
  DISTRO="$( . /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-unknown Linux}" )"
  ok "Detected: $DISTRO"
  done_ok=0
  if [ "$SUDO" != "none" ]; then
    if   have apt-get; then install_apt && done_ok=1
    elif have dnf;     then install_dnf dnf && done_ok=1
    elif have yum;     then install_dnf yum && done_ok=1
    elif have zypper;  then install_zypper && done_ok=1
    fi
  fi
  [ "$done_ok" = 1 ] || { have pacman && install_arch && done_ok=1; } || true
  [ "$done_ok" = 1 ] || { install_snap && done_ok=1; } || true
  [ "$done_ok" = 1 ] || { warn "Package manager install not possible - downloading the official build from code.visualstudio.com."; install_tarball && done_ok=1; } || true
  rm -rf "$TMP"
  CODE="$(find_code || true)"
  [ -n "$CODE" ] || die "VS Code installation failed. Install it from https://code.visualstudio.com and run this again."
fi
ok "VS Code: $CODE"

# --- 2. Fresh install or update? An installed extension means the API key is already saved. ---
step "Checking for an existing installation"
INSTALLED_VERSION="$("$CODE" --list-extensions --show-versions 2>/dev/null | grep -i "^$EXT_ID@" | head -1 | cut -d@ -f2 || true)"
if [ -n "$INSTALLED_VERSION" ]; then
  IS_UPDATE=1
  if [ "$INSTALLED_VERSION" = "$NEW_VERSION" ]; then ok "Version $INSTALLED_VERSION is installed - reinstalling it."
  else ok "Version $INSTALLED_VERSION is installed - updating to $NEW_VERSION."; fi
else
  IS_UPDATE=0
  ok "Not installed yet - fresh install of $NEW_VERSION."
fi

# --- 3. API key: asked only on a fresh install or with --reset-key ---
KEY=""
step "API key"
if [ "$IS_UPDATE" = 1 ] && [ "$RESET_KEY" = 0 ]; then
  ok "Keeping your saved API key. (To change it: bash install.sh --reset-key)"
else
  printf "Paste your Infraon LLM API key (input is hidden): "
  read -r -s KEY < /dev/tty
  echo
  KEY="$(printf '%s' "$KEY" | tr -d '[:space:]')"
  [ -n "$KEY" ] || die "No API key entered. Run the installer again."

  # Quick check against the gateway (internal self-signed certificate is expected, hence -k).
  if have curl; then
    STATUS="$(curl -k -s -o /dev/null -w '%{http_code}' --max-time 15 -H "Authorization: Bearer $KEY" "$BASE_URL/models" || true)"
  else
    STATUS=""
  fi
  case "$STATUS" in
    200) ok "Key accepted by the Infraon LLM gateway." ;;
    401|403) die "The gateway rejected this API key. Check it and run the installer again." ;;
    *) warn "Could not reach the gateway to verify the key (are you on the office network / VPN?). Continuing - the key is saved anyway." ;;
  esac
fi

# --- 4. Install or update the extension ---
# A snap/flatpak VS Code cannot read files outside the home folder, so stage the package there first.
INSTALL_VSIX="$VSIX"
case "$CODE" in
  */snap/*|*code-flatpak)
    mkdir -p "$HOME/.infraon-assistant"
    INSTALL_VSIX="$HOME/.infraon-assistant/$(basename "$VSIX")"
    cp "$VSIX" "$INSTALL_VSIX" ;;
esac
if [ "$IS_UPDATE" = 1 ]; then step "Updating the extension"; else step "Installing the extension"; fi
"$CODE" --install-extension "$INSTALL_VSIX" --force || die "Extension install failed."
[ "$INSTALL_VSIX" = "$VSIX" ] || rm -f "$INSTALL_VSIX"
ok "Infraon Code Assistant $NEW_VERSION installed."

# --- 5. Configure (only when a key was entered) ---
if [ -n "$KEY" ]; then
  step "Configuring"
  # The extension moves this into VS Code's encrypted secret store on first start, then deletes the file.
  # replace = true: an explicit --reset-key overwrites the saved key; a fresh install has none to overwrite.
  REPLACE=false; [ "$RESET_KEY" = 1 ] && REPLACE=true
  DIR="$HOME/.infraon-assistant"
  mkdir -p "$DIR"
  chmod 700 "$DIR"
  umask 077
  printf '{"apiKey":"%s","replace":%s}\n' "$KEY" "$REPLACE" > "$DIR/setup.json"
  chmod 600 "$DIR/setup.json"
  KEY=""
  ok "API key staged for secure storage (moved into VS Code on first launch)."
  if ! { have gnome-keyring-daemon || have kwalletd5 || have kwalletd6; }; then
    warn "No desktop keyring detected. If VS Code reports 'OS keyring couldn't be identified', install"
    warn "gnome-keyring (or KWallet on KDE), then reload VS Code."
  fi
fi

# --- 6. Launch ---
step "Starting VS Code"
if pgrep -f "/code( |$)" >/dev/null 2>&1 || pgrep -x code >/dev/null 2>&1; then
  warn 'VS Code was already open: press Ctrl+Shift+P -> "Developer: Reload Window" once so the new version starts.'
fi
if [ -n "$DISPLAY" ] || [ -n "$WAYLAND_DISPLAY" ]; then
  ( "$CODE" >/dev/null 2>&1 & ) || true
else
  warn "No desktop session found (SSH / headless). Start VS Code from your desktop when ready."
fi

echo
if [ "$IS_UPDATE" = 1 ] && [ "$RESET_KEY" = 1 ]; then
  printf '\033[32m  Updated to %s! Your settings were kept and your new API key is used after the reload.\033[0m\n\n' "$NEW_VERSION"
elif [ "$IS_UPDATE" = 1 ]; then
  printf '\033[32m  Updated to %s! Your settings and API key were kept.\033[0m\n\n' "$NEW_VERSION"
else
  printf '\033[32m  Done! Click the "Infraon Assistant" icon in the VS Code activity bar to start.\033[0m\n\n'
fi
