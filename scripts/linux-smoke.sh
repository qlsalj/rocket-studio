#!/usr/bin/env bash
# Run only in an isolated Ubuntu runner, with a fresh profile and private D-Bus.
set -euo pipefail
if [[ "${GITHUB_ACTIONS:-}" != true ]]; then
  echo "This smoke test is intended for disposable Actions runners."
  exit 1
fi
export PROFILE_ROOT="$RUNNER_TEMP/rocket-test"
export SHOTS="$PWD/smoke-shots"
mkdir -p "$SHOTS" "$PROFILE_ROOT"
export WEBKIT_DISABLE_DMABUF_RENDERER=1 GDK_BACKEND=x11 TAURI_WEBVIEW_AUTOMATION=true
export LIBGL_ALWAYS_SOFTWARE=1 NO_AT_BRIDGE=1
cat > "$PROFILE_ROOT/no-services.conf" <<'EOF'
<busconfig>
  <type>session</type><listen>unix:tmpdir=/tmp</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/><allow own="*"/>
  </policy>
</busconfig>
EOF

run_desktop() (
  export HOME="$PROFILE_ROOT/$1"
  export XDG_DATA_HOME="$HOME/.local/share" XDG_CONFIG_HOME="$HOME/.config"
  export XDG_CACHE_HOME="$HOME/.cache" XDG_RUNTIME_DIR="$HOME/runtime"
  mkdir -p -m 700 "$HOME" "$XDG_RUNTIME_DIR" "$XDG_DATA_HOME"
  opts=()
  if [[ "$2" == bare || "$2" == missing ]]; then
    opts+=("--config-file=$PROFILE_ROOT/no-services.conf")
  fi
  echo "Starting $2"
  xvfb-run -a -s '-screen 0 1536x1000x24' dbus-run-session "${opts[@]}" -- bash -ec '
    if [[ "$0" == gnome || "$0" == restored ]]; then
      export XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_TYPE=x11
      eval "$(printf %s rocket-test-only | gnome-keyring-daemon --unlock --components=secrets)"
      eval "$(gnome-keyring-daemon --start --components=secrets)"
      gsettings set org.gnome.shell welcome-dialog-last-shown-version '999'
      gsettings set org.gnome.desktop.interface enable-animations false
      gnome-shell --x11 --replace >"$HOME/shell.log" 2>&1 &
      for i in {1..30}; do
        if gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell --method org.freedesktop.DBus.Peer.Ping >/dev/null 2>&1; then break; fi
        sleep 0.5
      done
      gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell --method org.freedesktop.DBus.Peer.Ping || { tail -25 "$HOME/shell.log"; exit 1; }
      sleep 2
      xdotool key Escape
      gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets --method org.freedesktop.DBus.Peer.Ping
    else
      if gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets --method org.freedesktop.DBus.Peer.Ping 2>/dev/null; then exit 1; fi
    fi
    python3 scripts/linux-smoke.py "$0"
  ' "$2"
)
status=0
run_desktop minimal bare || status=1
run_desktop minimal restored || status=1
run_desktop desktop gnome || status=1
run_desktop desktop missing || status=1
exit "$status"
