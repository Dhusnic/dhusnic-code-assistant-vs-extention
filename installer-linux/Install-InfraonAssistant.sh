#!/bin/bash
# Double-click launcher for Linux file managers ("Run as a program" / "Execute").
# The installer asks for the API key, so it needs a terminal: if this was started without one,
# re-open it in whichever terminal emulator the desktop has.
cd "$(dirname "$0")"
if [ ! -t 0 ] && [ -z "$INFRAON_IN_TERMINAL" ]; then
  export INFRAON_IN_TERMINAL=1
  SELF="$(pwd)/$(basename "$0")"
  for t in x-terminal-emulator gnome-terminal konsole xfce4-terminal mate-terminal tilix kitty alacritty xterm; do
    command -v "$t" >/dev/null 2>&1 || continue
    case "$t" in
      gnome-terminal|tilix) exec "$t" -- bash "$SELF" "$@" ;;
      *) exec "$t" -e bash "$SELF" "$@" ;;
    esac
  done
  echo "No terminal found. Open a terminal in this folder and run: bash install.sh" >&2
  exit 1
fi
bash ./install.sh "$@"
status=$?
if [ $status -ne 0 ]; then echo; echo "Installation did not complete. See the message above."; fi
echo
read -n 1 -s -r -p "Press any key to close..."
