#!/usr/bin/env sh
# Frontier Updater — OpenCode v2 one-line installer & setup script
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/pieris98/frontier-updater/main/scripts/install-opencode.sh | sh
# Uninstall:
#   curl -fsSL https://raw.githubusercontent.com/pieris98/frontier-updater/main/scripts/install-opencode.sh | sh -s -- --uninstall

set -eu

REPO_URL="${FRONTIER_UPDATER_REPO:-https://github.com/pieris98/frontier-updater.git}"
REF="${FRONTIER_UPDATER_REF:-main}"
XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
INSTALL_DIR="${FRONTIER_UPDATER_DIR:-$XDG_DATA_HOME/frontier-updater}"
OPENCODE_PLUGIN_DIR="${OPENCODE_CONFIG_DIR:-$XDG_CONFIG_HOME/opencode}/plugins/frontier-updater"
BIN_DIR="${FRONTIER_UPDATER_BIN_DIR:-$HOME/.local/bin}"
BIN_PATH="$BIN_DIR/frontier-updater"

log() { printf '[frontier-updater] %s\n' "$*"; }
err() { printf '[frontier-updater] ERROR: %s\n' "$*" >&2; }

uninstall() {
  log "Removing OpenCode plugin loader: $OPENCODE_PLUGIN_DIR"
  rm -rf "$OPENCODE_PLUGIN_DIR"
  if [ -f "$BIN_PATH" ]; then
    log "Removing CLI wrapper: $BIN_PATH"
    rm -f "$BIN_PATH"
  fi
  if [ -d "$INSTALL_DIR" ]; then
    log "Removing installation directory: $INSTALL_DIR"
    rm -rf "$INSTALL_DIR"
  fi
  log "Uninstalled. Your ~/.config/frontier-updater/config.json and opencode.json were left untouched."
  exit 0
}

for arg in "$@"; do
  case "$arg" in
    --uninstall) uninstall ;;
    -h|--help)
      printf 'Usage: install-opencode.sh [--uninstall]\n'
      exit 0
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    err "Required command '$1' not found in PATH."
    exit 1
  fi
}

require_cmd node
require_cmd npm
require_cmd git

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 18 ]; then
  err "Node.js >= 18 is required (found $(node -v))."
  exit 1
fi

log "Installing Frontier Updater ($REF) into $INSTALL_DIR..."
mkdir -p "$(dirname "$INSTALL_DIR")"

if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" fetch --depth 1 origin "$REF"
  git -C "$INSTALL_DIR" checkout -q FETCH_HEAD
else
  rm -rf "$INSTALL_DIR"
  git clone --depth 1 --branch "$REF" "$REPO_URL" "$INSTALL_DIR"
fi

log "Installing workspace dependencies and building..."
(
  cd "$INSTALL_DIR"
  npm install --no-audit --no-fund >/dev/null
  npm run build >/dev/null
)

PLUGIN_ENTRY="$INSTALL_DIR/plugins/opencode/dist/src/index.js"
if [ ! -f "$PLUGIN_ENTRY" ]; then
  PLUGIN_ENTRY="$INSTALL_DIR/packages/opencode/dist/src/index.js"
fi
CLI_ENTRY="$INSTALL_DIR/packages/cli/dist/src/bin.js"

if [ ! -f "$PLUGIN_ENTRY" ] || [ ! -f "$CLI_ENTRY" ]; then
  err "Build artifacts missing after build."
  exit 1
fi

# Atomic write of OpenCode v2 TUI plugin loader
mkdir -p "$OPENCODE_PLUGIN_DIR"
TMP_LOADER="$OPENCODE_PLUGIN_DIR/.tui.js.tmp.$$"
printf 'export { default } from "%s";\n' "$PLUGIN_ENTRY" > "$TMP_LOADER"
mv "$TMP_LOADER" "$OPENCODE_PLUGIN_DIR/tui.js"
log "Registered OpenCode v2 plugin at $OPENCODE_PLUGIN_DIR/tui.js"

# Install user-local CLI shim (no sudo required)
if [ "${FRONTIER_UPDATER_SKIP_CLI_LINK:-0}" != "1" ]; then
  mkdir -p "$BIN_DIR"
  TMP_BIN="$BIN_DIR/.frontier-updater.tmp.$$"
  cat > "$TMP_BIN" <<EOF
#!/usr/bin/env sh
exec node "$CLI_ENTRY" "\$@"
EOF
  chmod 0755 "$TMP_BIN"
  mv "$TMP_BIN" "$BIN_PATH"
  log "Installed CLI wrapper at $BIN_PATH"
fi

# Bootstrap frontier-updater config in safe notify-only mode if opencode.json(c) exists
OPENCODE_JSON="${OPENCODE_CONFIG_DIR:-$XDG_CONFIG_HOME/opencode}/opencode.json"
OPENCODE_JSONC="${OPENCODE_CONFIG_DIR:-$XDG_CONFIG_HOME/opencode}/opencode.jsonc"
if [ "${FRONTIER_UPDATER_NO_INIT:-0}" != "1" ]; then
  if [ -f "$OPENCODE_JSON" ]; then
    log "Bootstrapping Frontier Updater config from $OPENCODE_JSON (safe notify mode)..."
    node "$CLI_ENTRY" init-opencode --opencode-config "$OPENCODE_JSON" || true
  elif [ -f "$OPENCODE_JSONC" ]; then
    log "Bootstrapping Frontier Updater config from $OPENCODE_JSONC (safe notify mode)..."
    node "$CLI_ENTRY" init-opencode --opencode-config "$OPENCODE_JSONC" || true
  fi
fi

cat <<EOF

Frontier Updater is installed for OpenCode!
  - Mode:    notify (safe default — never writes to opencode.json)
  - Plugin:  $OPENCODE_PLUGIN_DIR/tui.js
  - CLI:     $BIN_PATH

Next steps:
  1. Ensure $BIN_DIR is in your PATH, then run:
       frontier-updater status
  2. Start OpenCode — verified model updates will appear as a startup toast.
  3. Optional: switch to auto-update (with atomic backup & auto-revert):
       frontier-updater mode auto
EOF
