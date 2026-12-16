#!/bin/bash
# 端末貸出管理システム: キオスク画面（Chromium --kiosk ウィンドウ）を閉じる
#
# Chromium を --kiosk モードで起動している場合、ページ側の JavaScript
# （HTML5 Fullscreen API）からはウィンドウを閉じたり全画面を解除したりする
# ことが原理的にできない。そのため、このスクリプトは次の2つの経路から
# 呼び出される。
#   (1) 管理者画面の「全画面を終了」ボタン → 管理者セッション認証済みの
#       サーバー API (POST /api/kiosk/exit) 経由。サーバーが生きていることが前提。
#   (2) install.sh が登録するCinnamon/Xfceのキーボードショートカット
#       （Ctrl+Alt+Shift+Q）→ OSから直接このスクリプトを実行。
#       サーバー（node server.js）がクラッシュ・フリーズして(1)が使えない
#       場合の唯一の脱出手段として用意している。
# どちらの経路でも、サーバー（node server.js）やデータは一切停止しない。
# 再表示は start.sh（デスクトップアイコン／ターミナル）または再ログインで行える。

set -u

cd "$(dirname "$0")/.."
PROJECT_DIR="$(pwd)"

# --- 設定読み込み ---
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

# ポートはサーバーから渡される環境変数/引数を最優先する
PORT="${1:-${KIOSK_EXIT_PORT:-${PORT:-3000}}}"
if ! [[ "$PORT" =~ ^[0-9]+$ ]]; then
  echo "無効なPORT: ${PORT}" >&2
  exit 1
fi

# キオスク用ブラウザのプロセスは「URL引数」でも「--app=URL」でも拾えるように
# 判定する。実際の起動コマンドは "chromium --kiosk http://localhost:PORT/"
# の形式なので、旧来の app=http://localhost:PORT/ 文字列マッチでは検出できない。
# また、board.html は拡張ディスプレイ側のサブモニター画面なので明示的に除外する。
match_kiosk_url() {
  local cmd="${1:-}"
  local target_url="${2:-}"
  [ -n "$cmd" ] && [ -n "$target_url" ] || return 1
  case "$cmd" in
    *board.html*) return 1 ;;
  esac
  printf '%s' "$cmd" | grep -Fq -- "$target_url"
}

find_kiosk_browser_pids() {
  local target_url="http://localhost:${PORT}/"
  local pid
  local browser
  for browser in chromium chromium-browser google-chrome google-chrome-stable firefox; do
    for pid in $(pgrep -x -- "$browser" 2>/dev/null || true); do
      [ -n "$pid" ] || continue
      [ -r "/proc/${pid}/cmdline" ] || continue
      local cmd
      cmd="$(tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null || true)"
      if match_kiosk_url "$cmd" "$target_url"; then
        echo "$pid"
      fi
    done
  done
}

PIDS="$(find_kiosk_browser_pids)"

if [ -z "$PIDS" ]; then
  echo "キオスク画面のプロセスは見つかりませんでした（起動されていない可能性）"
  exit 0
fi

# キオスク・スーパーバイザー（kiosk-autostart.sh）への「管理者が意図して
# 終了させた」合図。これが無い場合、スーパーバイザーはブラウザの終了を
# クラッシュとみなして自動復旧（再起動）する。
# フラグはスーパーバイザー側で消費（削除）されるため、残留しない。
touch "${PROJECT_DIR}/logs/kiosk-exit-requested.flag" 2>/dev/null || true

echo "キオスク画面を閉じます（終了対象PID: ${PIDS}）"

# まず通常終了(SIGTERM)を送る。Chromiumは SIGTERM でウィンドウを閉じて終了する
kill -TERM $PIDS 2>/dev/null || true

# 終了確認（最大2秒、終わらなければ強制終了）
for _ in 1 2 3 4; do
  _ALIVE=""
  for p in $PIDS; do
    if kill -0 "$p" 2>/dev/null; then _ALIVE="$p"; break; fi
  done
  if [ -z "$_ALIVE" ]; then
    echo "キオスク画面は正常に終了しました"
    exit 0
  fi
  sleep 0.5
done

kill -KILL $PIDS 2>/dev/null || true
echo "SIGTERM で終了しなかったため強制終了しました: ${PIDS}"
exit 0