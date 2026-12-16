#!/bin/bash
# systemdサービスから呼び出される起動ラッパー。
# start.sh の引数組み立てロジックと同じ内容を、GUIダイアログ等を挟まず
# 素のまま実行する(ログはsystemd側でファイルにリダイレクトされる)。
set -e
cd "$(dirname "$0")/.."
PROJECT_DIR="$(pwd)"
source "${PROJECT_DIR}/scripts/ui-lib.sh"

normalize_config_env() {
  local config_file="$1"
  if [ -f "$config_file" ]; then
    if grep -q $'\r' "$config_file" 2>/dev/null; then
      perl -0pi -e 's/\r\n/\n/g; s/\r/\n/g' "$config_file" 2>/dev/null || sed -i 's/\r$//' "$config_file"
    fi
    set -a
    source "$config_file"
    set +a
    return 0
  fi

  if [ -f "${PROJECT_DIR}/config.env.example" ]; then
    cp "${PROJECT_DIR}/config.env.example" "$config_file"
    chmod 600 "$config_file"
    set -a
    source "$config_file"
    set +a
  fi
}
normalize_config_env "${PROJECT_DIR}/config.env"

if ! node "${PROJECT_DIR}/scripts/startup-check.js"; then
  echo "起動前チェックに失敗したため、サーバーは起動しません。" >&2
  exit 1
fi

# systemd は StandardOutput=append: でファイルを開くが、ディレクトリは
# 作成されないため、logs/ が無いと systemctl start が失敗する
# （Restart=always のため失敗し続けてログを埋める）。保険として用意する。
mkdir -p "${PROJECT_DIR}/logs"

# --- Arduino(シリアルポート)アクセス権限の事前チェック ---
# シリアルポート(/dev/ttyACM0 /dev/ttyUSB0 等)は dialout(またはuucp) グループ
# のメンバーだけが読み書きできる。所属していないと Arduinoが接続されていても
# 「Permission denied」で開けず、アプリ上では「未接続」と表示されてしまう。
# ここで所属を確認し、未所属なら明確な警告をログに残す(install.shの手順を実行済み
# なら所属済み。初回セットアップ後はログアウト→ログインが必須)。
if [ -e /dev/ttyACM0 ] || [ -e /dev/ttyUSB0 ] || ls /dev/ttyACM* /dev/ttyUSB* >/dev/null 2>&1; then
  if ! id -nG 2>/dev/null | tr ' ' '\n' | grep -qxE 'dialout|uucp'; then
    warn "シリアルポートはありますが、現在のユーザーは dialout/uucp グループに属していません。" >&2
    warn "Arduinoが「未接続」と表示されている場合は、以下を実行してログアウト→再ログインしてください:" >&2
    warn "  sudo usermod -aG dialout \$(whoami)  (または  sudo usermod -aG uucp \$(whoami))" >&2
  fi
fi

info "サーバーを起動します (systemd管理, ポート ${PORT:-3000})"

PORT="${PORT:-3000}"
# systemdサービスからの起動でも、システム設定にかかわらず日本時間を使う。
export TZ=Asia/Tokyo
# SERIAL_PORTはconfig.envで明示指定されていない限り空のままにする。
# 空であればserver.js側がArduinoを自動検出する。
SERIAL_PORT="${SERIAL_PORT:-}"
ADMIN_PW="${ADMIN_PW:-}"

ARGS=(--port "$PORT")
if [ -n "$SERIAL_PORT" ]; then
  ARGS+=(--serial "$SERIAL_PORT")
fi
# ADMIN_PW はコマンドライン引数では渡さない(ps aux 等での露見防止)。
# config.env の source で環境変数にエクスポート済みなので、
# server.js 側の process.env.ADMIN_PW フォールバックで十分動作する。

exec node server.js "${ARGS[@]}"
