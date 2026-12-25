#!/usr/bin/env bash
# Installs or updates the ADAM web interface on a Raspberry Pi.
#
#   curl -fsSL https://raw.githubusercontent.com/ADAM-Capstone24/adam-interface/main/install.sh | sudo bash
#
# Safe to run again: settings, uploaded files and the password are kept, and if
# a new version does not start, the previous one is put back.
# To answer the questions in advance, set ADAM_NAME, ADAM_DUET (address or
# "simulated"), ADAM_DUET_PASSWORD and ADAM_PASSWORD. ADAM_BRANCH picks a branch.
set -euo pipefail

REPO="${ADAM_REPO:-https://github.com/ADAM-Capstone24/adam-interface.git}"
APP=/opt/adam-interface
STATUS=/var/lib/adam-interface-update/status.json
CONF=/etc/adam-interface
DATA=/var/lib/adam-interface

say()  { printf '\n==> %s\n' "$*"; }
fail() { printf '\nInstall stopped: %s\n' "$*" >&2; exit 1; }

# With "curl | bash" the script itself is standard input, so ask the terminal.
ask() {  # ask VARIABLE "question" "default"
  local answer=""
  [ -n "${!1:-}" ] && return
  if { exec 3<>/dev/tty; } 2>/dev/null; then
    printf '%s%s: ' "$2" "${3:+ [$3]}" >&3
    IFS= read -r answer <&3 || true
    exec 3>&-
  fi
  printf -v "$1" '%s' "${answer:-$3}"
}

toml() {  # quote a value for a TOML string
  local s=${1//\\/\\\\}
  printf '"%s"' "${s//\"/\\\"}"
}

packages() {  # install only what is missing, so most updates skip this
  local missing=() p
  for p in "$@"; do dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p"); done
  [ ${#missing[@]} -gt 0 ] || return 0
  say "Installing system packages: ${missing[*]}"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq "${missing[@]}" >/dev/null
}

report() {  # report STATE "message": read by the web page
  # In its own root-owned folder: root must not write where the service can.
  install -d -m 755 "$(dirname "$STATUS")"
  printf '{"state": "%s", "message": "%s", "time": %s}\n' "$1" "$2" "$(date +%s)" > "$STATUS.new"
  chmod 644 "$STATUS.new"
  mv "$STATUS.new" "$STATUS"
}

# Step 1: get the code, then let that version's own script do the rest.
# In a function so that a half-finished download never runs.
main() {
  [ "$(id -u)" = 0 ] || fail "run it with sudo"
  command -v apt-get >/dev/null || fail "this needs Raspberry Pi OS (or another Debian system)"
  python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null \
    || fail "Python 3.11 or newer is needed. Use a current Raspberry Pi OS (Bookworm or later)"

  exec 9>/run/adam-interface-install.lock
  flock -n 9 || fail "an install or update is already running"
  packages git

  say "Downloading the interface"
  local branch="${ADAM_BRANCH:-}" previous=""
  if [ -d "$APP/.git" ]; then
    report running "Downloading"
    branch="${branch:-$(git -C "$APP" rev-parse --abbrev-ref HEAD)}"
    previous=$(git -C "$APP" rev-parse HEAD)
    local previous_branch
    previous_branch=$(git -C "$APP" rev-parse --abbrev-ref HEAD)
    if ! git -C "$APP" fetch -q --depth 1 origin "$branch"; then
      report failed "Could not download the new version. Nothing was changed."
      fail "could not download branch $branch. Nothing was changed"
    fi
    git -C "$APP" checkout -q -f -B "$branch" FETCH_HEAD
  else
    [ ! -e "$APP" ] || fail "$APP exists but was not made by this installer. Move it away first"
    git clone -q --depth 1 --branch "${branch:-main}" "$REPO" "$APP"
  fi

  if bash "$APP/install.sh" --finish; then
    report done "Updated"
    return
  fi
  if [ -z "$previous" ]; then
    report failed "The installation did not finish."
    fail "see the messages above, then run the same command again"
  fi
  say "The new version did not work. Putting the previous one back"
  report running "Going back to the previous version"
  git -C "$APP" checkout -q -f -B "$previous_branch" "$previous"
  if bash "$APP/install.sh" --finish; then
    report failed "The new version did not start, so the previous one was put back."
    fail "the new version did not start. The previous one is running again"
  fi
  report failed "The update failed and the previous version did not start either."
  fail "the previous version did not start either. See: adam-interface logs"
}

# Step 2: set up whatever version is now in $APP. Always run as its own process.
finish() {
  packages curl python3-venv avahi-daemon
  id adam >/dev/null 2>&1 || useradd --system --user-group --home-dir "$DATA" --shell /usr/sbin/nologin adam
  printf '{"commit": "%s", "date": "%s", "branch": "%s", "repo": "%s"}\n' \
    "$(git -C "$APP" rev-parse HEAD)" "$(git -C "$APP" log -1 --format=%cI)" \
    "$(git -C "$APP" rev-parse --abbrev-ref HEAD)" "$(git -C "$APP" remote get-url origin)" > "$APP/.version"

  say "Installing Python packages (a few minutes on a slow Pi)"
  [ -x "$APP/.venv/bin/python" ] || python3 -m venv "$APP/.venv"
  "$APP/.venv/bin/python" -m pip install -q --disable-pip-version-check -r "$APP/requirements.txt"
  "$APP/.venv/bin/python" -m compileall -q "$APP/adam"

  install -d -m 750 -o root -g adam "$CONF"
  install -d -m 750 -o adam -g adam "$DATA"
  if [ ! -f "$CONF/local.toml" ]; then
    say "Settings for this machine"
    ask ADAM_NAME "Name shown on the page" "$(hostname)"
    ask ADAM_DUET "Duet address, such as 192.168.8.50 (Enter = simulated Duet for now)" "simulated"
    if [ "$ADAM_DUET" != simulated ]; then
      ask ADAM_DUET_PASSWORD "Duet password (Enter = none)" ""
      case "$ADAM_DUET" in http://*) ;; *) ADAM_DUET="http://$ADAM_DUET" ;; esac
      curl -fsS -m 5 -o /dev/null "$ADAM_DUET/rr_connect?password=" 2>/dev/null \
        || echo "Note: no Duet answered at $ADAM_DUET. The interface keeps trying once it is running."
    fi
    (
      umask 027
      {
        echo "# Settings for this machine only. Updates never change this file."
        echo "# All available settings: $APP/config/machine.toml"
        echo
        echo "[machine]"
        echo "name = $(toml "$ADAM_NAME")"
        echo
        echo "[duet]"
        echo "url = $(toml "$ADAM_DUET")"
        echo "password = $(toml "${ADAM_DUET_PASSWORD:-}")"
      } > "$CONF/local.toml"
    )
    chgrp adam "$CONF/local.toml"
  fi

  if [ ! -f "$DATA/operator.hash" ]; then
    say "Operator password: needed to move the machine or run jobs (watching needs none)"
    local set=(runuser -u adam -- env ADAM_DATA="$DATA" "$APP/.venv/bin/python" -m adam set-password)
    cd "$APP"
    if [ -n "${ADAM_PASSWORD:-}" ]; then
      printf '%s\n' "$ADAM_PASSWORD" | "${set[@]}" --stdin
    else
      local tries=0
      until "${set[@]}" </dev/null; do
        tries=$((tries + 1))
        [ "$tries" -lt 3 ] || { echo "Skipped. Set it later: sudo adam-interface password"; break; }
      done
    fi
  fi

  say "Starting"
  install -m 755 "$APP/deploy/adam-interface" /usr/local/bin/adam-interface
  install -m 644 "$APP/deploy/adam-interface.service" /etc/systemd/system/adam-interface.service
  install -m 644 "$APP"/deploy/adam-interface-update.{path,service} /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable -q adam-interface adam-interface-update.path
  systemctl restart adam-interface-update.path
  systemctl restart adam-interface
  # The answer must name this exact version, so an old copy cannot pass for it.
  local ok="" commit
  commit=$(git -C "$APP" rev-parse HEAD)
  for _ in $(seq 30); do
    if curl -fsS -m 2 http://127.0.0.1/api/update 2>/dev/null | grep -q "\"commit\":\"${commit:0:7}\""; then
      ok=1; break
    fi
    sleep 1
  done
  [ -n "$ok" ] || fail "it did not start. See what happened with: adam-interface logs"

  local ip
  ip=$(hostname -I | awk '{print $1}')
  cat <<DONE

Done. The interface is running and starts by itself when the Pi boots.

  Open on any device on the same network:
    http://$(hostname).local
    http://$ip

  Commands: adam-interface help
DONE
}

if [ "${1:-}" = --finish ]; then finish; else main; fi
exit
