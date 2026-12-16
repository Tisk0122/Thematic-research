#!/bin/bash
# 端末貸出管理システム: Chrome/Chromiumをキオスクモードで起動する際の共通オプション。
#
# kiosk-autostart.sh（ログイン時の自動起動）と start.sh（デスクトップアイコン／
# ターミナルからの手動起動）の両方から source して使う。
# ブラウザの起動方法が手動起動と自動起動で異ならないよう、共通の表示オプションを
# ここに一本化する。キオスクモードで上端スワイプ時の全画面終了UIを抑止し、
# メイン画面へ配置して表示する。
# 注意: 以前ここには --use-fake-ui-for-media-stream を含めていたが、これは
# Chromium側で「危険なコマンドラインフラグ」として明示的に警告対象に
# 登録されているフラグで、付与すると常に
#   「サポートされていないコマンドラインフラグ --use-fake-ui-for-media-stream
#    を使用しています。これにより、安全性とセキュリティが損なわれます。」
# という警告バーが（カメラを一切使わない拡張ディスプレイ側の画面を含め、
# このフラグを付けて起動した全てのウィンドウに）毎回表示されてしまっていた。
# カメラ/マイクの許可ダイアログをキオスク環境で自動許可したいだけであれば、
# 代わりに scripts/templates/kiosk-policy.json.template の
# VideoCaptureAllowedUrls / AudioCaptureAllowedUrls という
# Chromiumの企業向け管理者ポリシーで、このアプリのURLに対してのみ
# 許可することができる。こちらは正式にサポートされた仕組みのため、
# 警告バーは出ず、かつフラグのように「常に全サイトで自動許可」される
# 訳でもないためより安全（このアプリ以外のURLでは通常通り許可を求める）。
KIOSK_CHROME_ARGS=(
  --kiosk
  --noerrdialogs
  --disable-infobars
  --disable-session-crashed-bubble
  --disable-pinch
  --overscroll-history-navigation=0
  --autoplay-policy=no-user-gesture-required
  --disable-dev-tools
  --disable-translate
  # TouchpadOverscrollHistoryNavigation は Chromium 内部の
  # 「画面端からのスワイプで履歴を移動する」機能(features)である。
  # --overscroll-history-navigation=0 と同じ効果を feature 側からも
  # どちらかが効かない環境があっても、もう一方が効いて履歴ナビが起きるのを防ぐ。
  --disable-features=TranslateUI,TouchpadOverscrollHistoryNavigation
  --disable-component-update
  --no-first-run
)

# サブ画面のボードは、配置してからウィンドウマネージャ経由で全画面化する。
# --kiosk は起動直後にメイン画面を占有するため、ボード側では使用しない。
KIOSK_CHROME_ARGS_NO_KIOSK=(
  --noerrdialogs
  --disable-infobars
  --disable-session-crashed-bubble
  --disable-pinch
  --overscroll-history-navigation=0
  --autoplay-policy=no-user-gesture-required
  --disable-dev-tools
  --disable-translate
  --disable-features=TranslateUI,TouchpadOverscrollHistoryNavigation
  --disable-component-update
  --no-first-run
)

source "$(dirname "${BASH_SOURCE[0]}")/lib-display-mode.sh"

kiosk_launch_browser_on_main() {
  local browser="$1" url="$2" window_class="${3:-DeviceLendingKiosk}"
  local outputs main_output geometry width height x y window_id tries
  outputs="$(list_display_outputs)"
  main_output="$(pick_main_output "$outputs")"
  geometry="$(get_output_geometry "$outputs" "$main_output")"

  if [[ "$geometry" =~ ^([0-9]+)x([0-9]+)([+-][0-9]+)([+-][0-9]+)$ ]] &&
      { command -v xdotool >/dev/null 2>&1 || command -v wmctrl >/dev/null 2>&1; }; then
    width="${BASH_REMATCH[1]}"
    height="${BASH_REMATCH[2]}"
    x="${BASH_REMATCH[3]#+}"
    y="${BASH_REMATCH[4]#+}"
    nohup "$browser" "${KIOSK_CHROME_ARGS[@]}" \
      --class="$window_class" \
      --window-position="${x},${y}" \
      --window-size="${width},${height}" \
      --app="$url" &
  else
    printf '  [警告] メイン画面またはウィンドウ配置ツールを確認できません。Chromiumのキオスクモードで起動します\n'
    nohup "$browser" "${KIOSK_CHROME_ARGS[@]}" --class="$window_class" "$url" &
  fi
  KIOSK_BROWSER_PID=$!

  if [[ "$geometry" =~ ^([0-9]+)x([0-9]+)([+-][0-9]+)([+-][0-9]+)$ ]] &&
      { command -v xdotool >/dev/null 2>&1 || command -v wmctrl >/dev/null 2>&1; }; then
    window_id=""
    tries=0
    while [ "$tries" -lt 30 ]; do
      window_id="$(find_window_by_class "$window_class" 2>/dev/null || true)"
      if [ -n "$window_id" ]; then
        if place_board_window "$window_id" "$geometry"; then
          printf 'キオスク画面をメイン画面（%s / %s）へ配置しました\n' "$main_output" "$geometry"
        else
          if set_window_fullscreen "$window_id"; then
            printf '  [警告] キオスク画面をメイン画面（%s）へ配置できませんでした。全画面表示を維持します\n' "$main_output"
          else
            printf '  [警告] キオスク画面をメイン画面（%s）へ配置・全画面化できませんでした\n' "$main_output"
          fi
        fi
        break
      fi
      sleep 0.2
      tries=$((tries + 1))
    done
    if [ -z "$window_id" ]; then
      printf '  [警告] キオスク画面のウィンドウを特定できませんでした。メイン画面への配置を確認してください\n'
    fi
  fi
}

# ---------------------------------------------------------------------------
# 起動直前に「画面端スワイプでの履歴ナビ」を念のため二重で封じる
# ---------------------------------------------------------------------------
# Chromium の「画面端をスワイプすると前ページ/次ページへ移動する」機能は、
# ブラウザプロセス側で処理されるため、Web ページの preventDefault() では
# 原理的に止められない。第一防衛線は
#   --overscroll-history-navigation=0
# だが、これはコマンドライン引数であるため、
#   - (1) 他の起動経路(start.sh 等)で引数が落ちる
#   - (2) Chromium 側が未知の/管理外の引数として無視する
# のいずれかで静かに失効しうる。
# そこで、同じ設定をプロファイル(Preferences)にも書き込んでおく。
#   overscroll_history_navigation = 0
# 引数が失効してもこちらは効くため、二重で塞げる。
#
# 呼び出し例:
#   kiosk_prepare_overscroll_pref "$HOME/.config/chromium"
#   kiosk_prepare_overscroll_pref "$HOME/.config/google-chrome"
# 失敗してもキオスク起動自体は止めない（常に終了コード0）。
kiosk_prepare_overscroll_pref() {
  local user_data_dir="${1:-}"
  [ -n "$user_data_dir" ] || return 0
  local prefs="${user_data_dir}/Default/Preferences"

  # python3 が使える場合は JSON を壊さずに UPSERT する。
  if command -v python3 >/dev/null 2>&1; then
    mkdir -p "${user_data_dir}/Default" 2>/dev/null || return 0
    [ -f "$prefs" ] && { [ -f "${prefs}.kiosk.bak" ] || cp -p "$prefs" "${prefs}.kiosk.bak" 2>/dev/null; }
    python3 - "$prefs" <<'PYEOF' >/dev/null 2>&1 && return 0
import json, os, sys
path = sys.argv[1]
data = {}
if os.path.exists(path):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:
        data = {}
if not isinstance(data, dict):
    data = {}
data["overscroll_history_navigation"] = 0
tmp = path + ".kiosk.tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(data, fh)
os.replace(tmp, path)
PYEOF
  fi

  # python3 が無い環境向けの簡易 UPSERT。
  # 既存 JSON を丸ごと壊さないよう、キーは文字列で完全一致させて置換する。
  mkdir -p "${user_data_dir}/Default" 2>/dev/null || return 0
  if [ -f "$prefs" ] && grep -q '"overscroll_history_navigation"[[:space:]]*:' "$prefs" 2>/dev/null; then
    sed -i 's/"overscroll_history_navigation"[[:space:]]*:[[:space:]]*\(true\|false\)/"overscroll_history_navigation":0/g' "$prefs" 2>/dev/null || true
  else
    if [ ! -f "$prefs" ]; then
      printf '{"overscroll_history_navigation":0}' > "$prefs" 2>/dev/null || true
    else
      sed -i "1s/^{/{\"overscroll_history_navigation\":0,/" "$prefs" 2>/dev/null || true
    fi
  fi
  return 0
}

# 起動した Chromium に「画面端スワイプ抑止」の引数が本当に乗っているかを
# 後から確認するための補助。使う側は kiosk-autostart.sh。
# 戻り値: 0 = 乗っている / 1 = 乗っていない（要調査）
kiosk_verify_overscroll_flag() {
  local pid="${1:-0}"
  [ "$pid" -gt 1 ] || return 1
  tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null \
    | grep -q -- '--overscroll-history-navigation=0'
}
