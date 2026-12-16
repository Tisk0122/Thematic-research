#!/bin/bash
# ログイン時自動起動を再有効化する補助スクリプト。
# 以前に autostart の .desktop を .disabled にしてしまった場合に戻す。
set -e

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
AUTOSTART_DIR="${HOME}/.config/autostart"
mkdir -p "${AUTOSTART_DIR}"

restore_desktop() {
  local template_path="$1"
  local target_path="$2"
  if [ -f "${target_path}.disabled" ]; then
    mv "${target_path}.disabled" "${target_path}"
  fi

  if [ -f "${template_path}" ] && [ ! -f "${target_path}" ]; then
    sed \
      -e "s|__DIR__|${PROJECT_DIR}|g" \
      -e "s|__ICON__|${PROJECT_DIR}/img/icon.png|g" \
      "${template_path}" > "${target_path}"
  fi

  chmod +x "${target_path}" 2>/dev/null || true
}

restore_desktop "${PROJECT_DIR}/scripts/templates/kiosk-autostart.desktop.template" "${AUTOSTART_DIR}/device-lending-kiosk.desktop"
restore_desktop "${PROJECT_DIR}/scripts/templates/board-watch-autostart.desktop.template" "${AUTOSTART_DIR}/device-lending-board.desktop"

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload 2>/dev/null || true
fi

printf '自動起動を復元しました\n'
printf 'kiosk: %s\n' "${AUTOSTART_DIR}/device-lending-kiosk.desktop"
printf 'board: %s\n' "${AUTOSTART_DIR}/device-lending-board.desktop"
