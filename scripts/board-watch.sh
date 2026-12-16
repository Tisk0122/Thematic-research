#!/bin/bash
# ============================================================================
# 端末貸出管理システム: サブモニター（貸出状況ボード）自動検出デーモン
#
# 目的:
#   HDMI等で2台目のディスプレイが接続されたら、拡張表示してboard.htmlを表示する。
#   接続が外れたら、そのウィンドウだけを自動で閉じる。
#
#   生徒側の貸出・返却キオスク（kiosk-autostart.sh が開く index.html）や
#   管理画面には一切関与しない。あくまで「もう1画面あれば便利」という
#   補助的な表示で、この画面が無くてもシステムの動作に影響はない。
#
# 起動経路:
#   install.sh の「サブモニター表示の自動検出」項目を選ぶと、
#   ~/.config/autostart/device-lending-board.desktop 経由でログイン時に
#   自動起動される（常駐）。手動で今すぐ試したい場合は
#     ./scripts/board-watch.sh &
#   のようにバックグラウンドで実行すればよい。
#
# 仕組み:
#   xrandr --query と /api/board-status を定期確認し、画面構成を同期する。
# ============================================================================
set -u

cd "$(dirname "$0")/.."
PROJECT_DIR="$(pwd)"
mkdir -p "${PROJECT_DIR}/logs"
LOG_FILE="${PROJECT_DIR}/logs/board-watch.log"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

exec >> "$LOG_FILE" 2>&1
log "監視プロセスを起動しました（DISPLAY=${DISPLAY:-未設定}, XDG_SESSION_TYPE=${XDG_SESSION_TYPE:-未設定}, DESKTOP=${XDG_CURRENT_DESKTOP:-${DESKTOP_SESSION:-未設定}}）"

if [ -z "${DISPLAY:-}" ]; then
  log "DISPLAYが設定されていないため終了します。デスクトップの自動起動から実行してください"
  exit 1
fi

if [ "${XDG_SESSION_TYPE:-}" = wayland ]; then
  log "Waylandセッションではxrandrによるディスプレイ制御を利用できません。X11セッションでログインしてください"
  exit 1
fi

if ! command -v flock >/dev/null 2>&1; then
  log "flockが見つかりません。util-linuxを導入してください"
  exit 1
fi

exec 9>"${PROJECT_DIR}/logs/board-watch.lock"
if ! flock -n 9; then
  log "別の監視プロセスが起動済みのため終了します"
  exit 0
fi

source "${PROJECT_DIR}/scripts/ui-lib.sh"
source "${PROJECT_DIR}/scripts/lib-display-mode.sh"

if ! command -v xrandr >/dev/null 2>&1; then
  log "xrandrが見つかりません。サブモニター自動検出を終了します（x11-xserver-utils を導入してください）"
  exit 1
fi

if ! xrandr --query >/dev/null 2>> "$LOG_FILE"; then
  log "xrandrで現在のX11ディスプレイに接続できません。DISPLAY=${DISPLAY:-未設定} と XAUTHORITY=${XAUTHORITY:-未設定} を確認してください"
  exit 1
fi

# --- 設定読み込み（サーバーのポート番号） ---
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
BOARD_URL="http://localhost:${PORT}/board.html"

# ボード専用のブラウザプロファイル（生徒側キオスクや普段使いのブラウザとは
# 完全に分離する。uninstall.sh でこのディレクトリごと削除される）。
PROFILE_DIR="${HOME}/.config/device-lending-board-profile"

POLL_INTERVAL_SEC=3
# サーバー起動待ち（初回ログイン直後はサーバーがまだ立ち上がっていない可能性がある）
SERVER_WAIT_MAX_SEC=60

BROWSER_BIN=""
for b in chromium chromium-browser; do
  if command -v "$b" >/dev/null 2>&1; then
    BROWSER_BIN="$b"
    break
  fi
done
if [ -n "$BROWSER_BIN" ]; then
  source "${PROJECT_DIR}/scripts/lib-kiosk-browser-args.sh"
else
  log "Chromiumが見つかりません。複製表示は利用できますが、貸出状況ボードは表示できません"
fi

log "サブモニター表示制御を開始しました（監視間隔 ${POLL_INTERVAL_SEC}秒）"

_board_pid=""
_board_output=""
_board_geometry=""
_board_placement_ready=0
BOARD_STATUS_AVAILABLE=""
_last_board_status_state=""
log "貸出状況ボードを常時有効として画面表示を制御します"
_display_unavailable_logged=0
_last_display_signature=""

is_board_alive() {
  [ -n "$_board_pid" ] && kill -0 "$_board_pid" 2>/dev/null
}

close_board() {
  if is_board_alive; then
    log "サブモニター（${_board_output}）が切断されたため、ボード画面を閉じます（PID ${_board_pid}）"
    kill -TERM "$_board_pid" 2>/dev/null || true
    for _ in 1 2 3 4; do
      kill -0 "$_board_pid" 2>/dev/null || break
      sleep 0.5
    done
    kill -KILL "$_board_pid" 2>/dev/null || true
  fi
  _board_pid=""
  _board_output=""
  _board_geometry=""
  _board_placement_ready=0
}

refresh_board_status() {
  local status
  status="$(curl -fsS --max-time 2 "${BOARD_URL%/board.html}/api/board-status" 2>/dev/null | validate_board_status 2>/dev/null)" || status=""
  if [ "$status" = available ]; then
    if [ "$_last_board_status_state" != available ]; then
      log "貸出状況ボードAPIを確認しました"
    fi
    BOARD_STATUS_AVAILABLE=available
    _last_board_status_state=available
  elif [ "$_last_board_status_state" != unavailable ]; then
    log "貸出状況ボードAPIを確認できません。直前の表示モードを維持します"
    _last_board_status_state=unavailable
  fi
}

open_board_on() {
  local output="$1" geom="$2"
  local w h x y
  if [[ ! "$geom" =~ ^([0-9]+)x([0-9]+)([+-][0-9]+)([+-][0-9]+)$ ]]; then
    log "サブモニターの解像度・位置を解析できません: ${geom}"
    return 1
  fi
  w="${BASH_REMATCH[1]}"
  h="${BASH_REMATCH[2]}"
  x="${BASH_REMATCH[3]#+}"
  y="${BASH_REMATCH[4]#+}"

  # サーバー起動待ち（最大 SERVER_WAIT_MAX_SEC 秒）。
  local waited=0 ready=0
  while [ "$waited" -lt "$SERVER_WAIT_MAX_SEC" ]; do
    if curl -s -o /dev/null -m 1 "http://localhost:${PORT}/"; then
      ready=1
      break
    fi
    sleep 1
    waited=$((waited + 1))
  done
  if [ "$ready" -ne 1 ]; then
    log "サーバーの応答が確認できませんでした（${SERVER_WAIT_MAX_SEC}秒待機）。ボード画面は起動しません"
    return 1
  fi

  mkdir -p "$PROFILE_DIR"
  log "サブモニター（${output}, ${geom}）を検出。ボード画面を表示します"

  # 先に通常のアプリウィンドウをサブモニターの座標で開き、ウィンドウ
  # マネージャ上で位置を確定してから全画面化する。--kiosk は起動直後に
  # メイン画面を全画面占有してしまい、サブモニターへの配置を妨げる。
  "$BROWSER_BIN" \
    "${KIOSK_CHROME_ARGS_NO_KIOSK[@]}" \
    --class="DeviceLendingBoard" \
    --user-data-dir="$PROFILE_DIR" \
    --window-position="${x},${y}" \
    --window-size="${w},${h}" \
    --app="$BOARD_URL" \
    9>&- &
  _board_pid=$!
  _board_output="$output"
  _board_geometry="$geom"
  _board_placement_ready=0
  log "ボード画面をサブモニター座標（${x},${y} / ${w}x${h}）で起動しました（PID ${_board_pid}）"

  if command -v xdotool >/dev/null 2>&1 || command -v wmctrl >/dev/null 2>&1; then
    local tries=0 winid=""
    while [ "$tries" -lt 20 ]; do
      winid="$(find_window_by_class "DeviceLendingBoard" 2>/dev/null || true)"
      if [ -n "$winid" ]; then
        if place_board_window "$winid" "$geom" >> "$LOG_FILE" 2>&1; then
          _board_placement_ready=1
          log "ボード画面をサブモニター（${output}）へ移動し、全画面化しました"
        else
          if set_window_fullscreen "$winid"; then
            log "ボード画面の配置に失敗しました。全画面表示を保ち、次回の監視で再試行します"
          else
            log "ボード画面の配置・全画面化に失敗しました。次回の監視で再試行します"
          fi
        fi
        break
      fi
      sleep 0.3
      tries=$((tries + 1))
    done
    if [ -z "$winid" ]; then
      log "ボード画面のウィンドウを特定できません（wmctrl -lx / xdotool search --class）。次回の監視で再試行します"
    fi
  else
    log "wmctrl/xdotoolが見つかりません。Chromiumの起動時位置・サイズ指定で表示します"
  fi
}

# ----------------------------------------------------------------------
# ボード画面が生きている間、定期的にフルスクリーン状態を保証する。
# ウィンドウマネージャやディスプレイ設定変更の影響で、まれにフルスクリーンが
# 解除されてしまうケース（タスクバーが復活する等）へのセルフヒーリング。
# ----------------------------------------------------------------------
ensure_board_fullscreen() {
  local output="$1" geom="$2"
  is_board_alive || return 0
  local winid
  winid="$(find_window_by_class "DeviceLendingBoard" 2>/dev/null || true)"
  [ -n "$winid" ] || return 0

  if [ "$_board_placement_ready" -ne 1 ] || [ "$_board_geometry" != "$geom" ]; then
    if place_board_window "$winid" "$geom" >> "$LOG_FILE" 2>&1; then
      _board_geometry="$geom"
      _board_output="$output"
      _board_placement_ready=1
      log "ボード画面をサブモニター（${output} / ${geom}）へ配置しました"
    else
      _board_placement_ready=0
      log "ボード画面の配置を確認できません。次回の監視で再試行します"
      return 1
    fi
    return 0
  fi

  if command -v xprop >/dev/null 2>&1; then
    if ! xprop -id "$winid" _NET_WM_STATE 2>/dev/null | grep -q "_NET_WM_STATE_FULLSCREEN"; then
      if set_window_fullscreen "$winid" 2>/dev/null; then
        log "ボード画面のフルスクリーンが解除されていたため再適用しました（ウィンドウ ${winid}）"
      else
        log "ボード画面のフルスクリーン再適用に失敗しました（ウィンドウ ${winid}）"
      fi
    fi
  elif ! set_window_fullscreen "$winid" 2>/dev/null; then
    log "ボード画面のフルスクリーンを確認・再適用できませんでした（ウィンドウ ${winid}）"
  fi
}

# 自動スクリーンセーバーとDPMSタイムアウトを止める。
# 夜間の明示的なDPMS消灯はキオスクサーバーからのみ実行する。
xset s off +dpms dpms 0 0 0 2>/dev/null || true

# ----------------------------------------------------------------------
# メインループ
# ----------------------------------------------------------------------
trap 'close_board; log "サブモニター自動検出を終了します"; exit 0' TERM INT

while :; do
  if ! curl -fsS --max-time 1 "http://localhost:${PORT}/" >/dev/null 2>&1; then
    if is_board_alive; then close_board; fi
    sleep "$POLL_INTERVAL_SEC"
    continue
  fi

  outputs="$(list_display_outputs 2>> "$LOG_FILE")"

  if [ -z "$outputs" ]; then
    if [ "$_display_unavailable_logged" -eq 0 ]; then
      if [ "${XDG_SESSION_TYPE:-}" = wayland ]; then
        log "X11ディスプレイ出力を取得できません。Waylandセッションではxrandrによる拡張表示を制御できないため、X11セッションでログインしてください"
      else
        log "接続中のディスプレイ出力を取得できません（DISPLAY=${DISPLAY:-未設定}）。X11ログイン・DISPLAY・XAUTHORITYを確認します"
      fi
      _display_unavailable_logged=1
    fi
    sleep "$POLL_INTERVAL_SEC"
    continue
  fi
  _display_unavailable_logged=0

  main_output="$(pick_main_output "$outputs")"
  sub_line="$(pick_sub_output "$outputs" "$main_output")"
  display_signature="$(printf '%s\n' "$outputs" | tr '\n' ';')"
  if [ "$display_signature" != "$_last_display_signature" ]; then
    log "接続中の画面: $(printf '%s\n' "$outputs" | awk -F'\t' '{ printf "%s%s(%s)", sep, $1, ($3 == "" ? "未有効" : $3); sep=", " }')。メイン=${main_output:-なし}"
    _last_display_signature="$display_signature"
  fi

  if [ -z "$sub_line" ]; then
    # サブモニターなし。もし表示中なら閉じる
    if is_board_alive; then
      close_board
    fi
    sleep "$POLL_INTERVAL_SEC"
    continue
  fi

  sub_output="$(echo "$sub_line" | cut -f1)"
  sub_geom="$(echo "$sub_line" | cut -f3)"
  main_line="$(printf '%s\n' "$outputs" | awk -F'\t' -v main="$main_output" '$1 == main { print; exit }')"
  main_geom="$(printf '%s\n' "$main_line" | cut -f3)"
  if [ -z "$main_geom" ]; then
    log "メイン画面の有効な解像度を確認できません。表示モードを変更せず再試行します"
    sleep "$POLL_INTERVAL_SEC"
    continue
  fi

  refresh_board_status
  if [ "$BOARD_STATUS_AVAILABLE" != available ]; then
    log "貸出状況ボードAPIが未確認のため、現在のディスプレイ配置を維持します"
    sleep "$POLL_INTERVAL_SEC"
    continue
  fi

  if [ -z "$sub_geom" ] || [ "$main_geom" = "$sub_geom" ]; then
    if is_board_alive; then close_board; fi
    if extend_outputs "$main_output" "$sub_output" >> "$LOG_FILE" 2>&1; then
      log "貸出状況ボードがオンのため画面を拡張しました（${main_output} / ${sub_output}）。有効化後にボードを起動します"
    else
      log "画面の拡張に失敗しました。現在の画面配置を維持します"
    fi
    sleep "$POLL_INTERVAL_SEC"
    continue
  fi

  # 表示設定にかかわらずボードは常に有効として扱う。

  if [ -z "$BROWSER_BIN" ]; then
    if mirror_outputs "$main_output" "$sub_output" "$main_geom" >> "$LOG_FILE" 2>&1; then
      log "Chromiumがないためボード表示を行わず、画面を複製しました"
    else
      log "Chromiumと複製可能な共通解像度がありません。画面配置を維持します"
    fi
    sleep "$POLL_INTERVAL_SEC"
    continue
  fi

  if is_board_alive; then
    if [ "$_board_output" != "$sub_output" ]; then
      # サブモニターが別の出力に切り替わった（配線し直した等）→ 開き直す
      close_board
      open_board_on "$sub_output" "$sub_geom"
    else
      # 出力の位置・解像度変更も追跡し、同じ出力名でも必要なら再配置する。
      ensure_board_fullscreen "$sub_output" "$sub_geom"
    fi
    # プロセスが死んでいないか（クラッシュ等）を確認
    if ! is_board_alive; then
      _board_pid=""
      _board_output=""
    fi
  else
    open_board_on "$sub_output" "$sub_geom"
  fi

  sleep "$POLL_INTERVAL_SEC"
done