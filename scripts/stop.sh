#!/bin/bash
# 端末貸出管理システム 停止スクリプト

cd "$(dirname "$0")/.."
PROJECT_DIR="$(pwd)"

# --- 共通UIライブラリ（配色・記号・スピナー） ---
source "${PROJECT_DIR}/scripts/ui-lib.sh"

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

PORT="${PORT:-3000}"

# --- PIDファイル ---
PID_FILE="${PROJECT_DIR}/logs/server.pid"
LOCK_FILE="${PROJECT_DIR}/logs/server.lock"

# --- ヘッダー ---
ui_header "端末貸出管理システム" "停止中…"
echo ""

# ============================================================================
# キオスク画面・サブモニター（拡張ディスプレイ）画面を自動で閉じる
#
# 以前はサーバープロセスだけを停止し、キオスク用ブラウザや拡張ディスプレイの
# ボード画面はそのまま画面に残り続けていた（サーバーが止まっているのに
# ブラウザだけ表示され続け、エラー表示のまま固まって見える状態）。
# 停止操作をしたら画面もまとめて閉じるようにし、見た目にも分かりやすくする。
# ============================================================================
close_kiosk_windows() {
  # kiosk-autostart.sh はブラウザが終了するとクラッシュ復旧として再起動する。
  # stop操作を意図した終了として supervisor に伝え、停止後の勝手な再表示を防ぐ。
  mkdir -p "${PROJECT_DIR}/logs"
  touch "${PROJECT_DIR}/logs/kiosk-exit-requested.flag"

  # 1. 専用ウィンドウクラスで開いたキオスク／ボード（ボードから遷移した管理画面を含む）を閉じる。
  #    アプリのウィンドウクラスに限定するため、他のブラウザーやターミナルには触れない。
  local _window_id _desktop _window_class _window_title
  local _wmctrl_available=0
  if command -v wmctrl >/dev/null 2>&1; then
    _wmctrl_available=1
    while read -r _window_id _desktop _window_class _window_title; do
      case "$_window_class" in
        *DeviceLendingKiosk*|*DeviceLendingBoard*)
          wmctrl -ic "$_window_id" 2>/dev/null || true
          ;;
      esac
    done < <(wmctrl -lx 2>/dev/null || true)
  fi

  # 2. アプリの localhost URL で起動されたブラウザーだけを閉じる。
  #    先頭URL一致で /admin.html や /board.html も対象にし、管理画面を残さない。
  #    wmctrl がある環境では専用ウィンドウだけを閉じた後、同じブラウザー内の
  #    個人用タブまで巻き込まないよう、URL によるプロセス終了は行わない。
  local _kiosk_pids="" _p _cmdline _browser
  if [ "$_wmctrl_available" -eq 0 ]; then
    for _browser in chromium chromium-browser google-chrome google-chrome-stable firefox; do
      for _p in $(pgrep -u "$(id -u)" -x -- "$_browser" 2>/dev/null || true); do
        [ -n "$_p" ] || continue
        [ -r "/proc/${_p}/cmdline" ] || continue
        _cmdline="$(tr '\0' ' ' < "/proc/${_p}/cmdline" 2>/dev/null || true)"
        if printf '%s' "$_cmdline" | grep -Eq -- "http://(localhost|127\\.0\\.0\\.1):${PORT}/"; then
          _kiosk_pids="${_kiosk_pids} ${_p}"
        fi
      done
    done
  fi
  _kiosk_pids="${_kiosk_pids# }"

  if [ -n "$_kiosk_pids" ]; then
    info "キオスク画面を閉じています..."
    kill -TERM $_kiosk_pids 2>/dev/null || true
    for _ in 1 2 3 4; do
      local _alive=""
      for _p in $_kiosk_pids; do kill -0 "$_p" 2>/dev/null && _alive=1 && break; done
      [ -z "$_alive" ] && break
      sleep 0.5
    done
    kill -KILL $_kiosk_pids 2>/dev/null || true
    success "キオスク画面を閉じました"
  fi

  # 3. サブモニターのボード専用プロファイルを閉じる。board-watch.sh は動作を続けるが、
  #    サーバーが応答しない間は画面を起動しない。再度 start すれば自動復帰する。
  local _board_browser_pids
  _board_browser_pids="$(pgrep -u "$(id -u)" -f -- "--user-data-dir=${HOME}/.config/device-lending-board-profile" 2>/dev/null || true)"

  if [ -n "$_board_browser_pids" ]; then
    info "サブモニター（拡張ディスプレイ）表示を閉じています..."
    kill -TERM $_board_browser_pids 2>/dev/null || true
    for _ in 1 2 3 4; do
      local _alive=""
      for _p in $_board_browser_pids; do
        kill -0 "$_p" 2>/dev/null && _alive=1 && break
      done
      [ -z "$_alive" ] && break
      sleep 0.5
    done
    kill -KILL $_board_browser_pids 2>/dev/null || true
    success "サブモニター表示を閉じました"
  fi
}

close_kiosk_windows
echo ""

# --- PORT の検証 ---
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  error "無効なポート番号: ${PORT}"
  exit 1
fi

# --- systemdサービスが登録されていればそちらを停止 ---
if command -v systemctl >/dev/null 2>&1 \
   && systemctl --user list-unit-files device-lending-system.service >/dev/null 2>&1; then
  if systemctl --user is-active --quiet device-lending-system.service; then
    warn "systemdサービスを停止します"
    systemctl --user stop device-lending-system.service
    success "サーバーを停止しました"
  else
    info "起動中のサーバーは見つかりませんでした（ポート ${PORT}）"
  fi
  rm -f "$PID_FILE" "$LOCK_FILE"
  echo ""
  exit 0
fi

# --- プロセス検索（systemd未使用の場合のフォールバック） ---
# server.js の部分一致で別の Node プロセスを拾わないよう、実行コマンドを
# 確認してから対象 PID を決める。
match_server_pid() {
  local pid="${1:-}"
  [ -n "$pid" ] || return 1

  local cmd=""
  if [ -r "/proc/${pid}/cmdline" ]; then
    cmd=$(tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null || true)
  else
    cmd=$(ps -o args= -p "$pid" 2>/dev/null || true)
  fi
  [ -n "$cmd" ] || return 1

  echo "$cmd" | grep -Eq "(^|[[:space:]])node([[:space:]]+.*)?server\\.js([[:space:]]+.*)?--port[[:space:]]+${PORT}([[:space:]]|$)" || return 1
  case "$cmd" in
    *"${PROJECT_DIR}/server.js"*|*"server.js"*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

PIDS=""

# 1. PIDファイルから確認
if [ -f "$PID_FILE" ]; then
  _PID=$(cat "$PID_FILE" 2>/dev/null)
  if [ -n "$_PID" ] && kill -0 "$_PID" 2>/dev/null && match_server_pid "$_PID"; then
    PIDS="$_PID"
  else
    rm -f "$PID_FILE"
  fi
fi

# 2. プロセス検索でフォールバック
if [ -z "$PIDS" ]; then
  while IFS= read -r _PID; do
    [ -n "$_PID" ] || continue
    if match_server_pid "$_PID"; then
      PIDS="${PIDS}${PIDS:+ }${_PID}"
    fi
  done < <(pgrep -f -- "node .*server\.js" 2>/dev/null || true)
fi

if [ -z "$PIDS" ]; then
  info "起動中のサーバーは見つかりませんでした（ポート ${PORT}）"
  rm -f "$PID_FILE" "$LOCK_FILE"
  echo ""
  exit 0
fi

warn "以下のプロセスを停止します: PID ${PIDS}"
info "ポート: ${PORT}"

# --- 停止 ---
kill $PIDS 2>/dev/null

# --- 停止確認（最大5秒） ---
for i in $(seq 1 10); do
  if ! kill -0 $PIDS 2>/dev/null; then
    break
  fi
  ui_spin_line "停止を待っています" "$((i / 2))" "$i"
  sleep 0.5
done
ui_spin_clear

# --- 結果 ---
if kill -0 $PIDS 2>/dev/null; then
  warn "プロセスがまだ生きています。強制終了します..."
  kill -9 $PIDS 2>/dev/null
  sleep 0.5
fi

if ! kill -0 $PIDS 2>/dev/null; then
  success "サーバーを停止しました"
  rm -f "$PID_FILE" "$LOCK_FILE"
else
  error "サーバーの停止に失敗しました: PID ${PIDS}"
  exit 1
fi

echo ""
