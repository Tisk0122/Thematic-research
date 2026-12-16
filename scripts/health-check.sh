#!/bin/bash
# 端末貸出管理システム 軽量ヘルスチェック
# 常駐させず、手動または cron/systemd timer から必要時だけ実行する。
# 終了コード: 0=正常, 1=警告, 2=重大
set -u

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJECT_DIR" || exit 2

CONFIG_FILE="${PROJECT_DIR}/config.env"
DB_PATH="${LOCAL_DB_PATH:-${PROJECT_DIR}/data/app.db}"
BACKUP_DIR="${LOCAL_DB_BACKUP_DIR:-${PROJECT_DIR}/data/backups}"
LOG_FILE="${PROJECT_DIR}/logs/server.jsonl"
SYSTEMD_LOG="${PROJECT_DIR}/logs/systemd.log"
SERVICE="device-lending-system.service"
USER_NAME="${USER:-$(id -un 2>/dev/null || echo unknown)}"

PORT="${PORT:-3000}"
if [ -f "$CONFIG_FILE" ]; then
  _port="$(grep -E '^PORT=[0-9]+' "$CONFIG_FILE" 2>/dev/null | tail -1 | cut -d= -f2)"
  [ -n "$_port" ] && PORT="$_port"
fi

warn_count=0
fail_count=0
ok()   { printf '[OK]   %s\n' "$1"; }
warn() { printf '[WARN] %s\n' "$1"; warn_count=$((warn_count + 1)); }
fail() { printf '[FAIL] %s\n' "$1"; fail_count=$((fail_count + 1)); }

echo "端末貸出管理システム ヘルスチェック ($(date '+%Y-%m-%d %H:%M:%S %Z'))"
echo "プロジェクト: $PROJECT_DIR"

# --- サービス / プロセス ---
if command -v systemctl >/dev/null 2>&1; then
  if systemctl --user is-active --quiet "$SERVICE" 2>/dev/null; then
    ok "systemdユーザーサービスが稼働中 ($SERVICE)"
  elif systemctl is-active --quiet "$SERVICE" 2>/dev/null; then
    ok "systemdシステムサービスが稼働中 ($SERVICE)"
  else
    warn "systemdサービスが稼働していません ($SERVICE)。手動起動の可能性を確認してください"
  fi
else
  warn "systemctl が見つかりません (Linux以外、またはsystemd未使用)"
fi

NODE_PID="$(pgrep -u "$(id -u)" -f '[n]ode .*server\.js' 2>/dev/null | head -1 || true)"
if [ -n "$NODE_PID" ]; then
  ok "Node.jsサーバープロセスが稼働中 (PID $NODE_PID)"
else
  fail "Node.jsサーバープロセスが見つかりません"
fi

# --- HTTP応答 (localhostのみ) ---
if command -v curl >/dev/null 2>&1; then
  HTTP_CODE="$(curl -sS -o /dev/null --max-time 5 -w '%{http_code}' "http://127.0.0.1:${PORT}/api/devices" 2>/dev/null || true)"
  if [ "$HTTP_CODE" = "200" ]; then
    ok "HTTP応答 200 (http://127.0.0.1:${PORT})"
  else
    fail "HTTP応答が異常です (code=${HTTP_CODE:-応答なし})"
  fi
else
  warn "curl が見つからないためHTTP応答を確認できません"
fi

# --- SQLite ---
if [ -f "$DB_PATH" ]; then
  DB_BYTES="$(stat -c %s "$DB_PATH" 2>/dev/null || echo 0)"
  if [ "$DB_BYTES" -gt 0 ]; then
    ok "SQLite DBが存在します ($(numfmt --to=iec "$DB_BYTES" 2>/dev/null || echo "${DB_BYTES}B"))"
  else
    fail "SQLite DBが0バイトです: $DB_PATH"
  fi
  # WALファイルはWALモードの正常稼働中にも存在するため、存在だけでは警告しない。
  [ -f "${DB_PATH}-wal" ] && ok "SQLite WALファイルを確認しました (WALモードの通常動作): ${DB_PATH}-wal"
else
  fail "SQLite DBが見つかりません: $DB_PATH"
fi

# --- ディスク ---
if AVAIL_KB="$(df -Pk "$PROJECT_DIR" 2>/dev/null | awk 'END { if (NR > 1) print $4 }')" && [ -n "$AVAIL_KB" ]; then
  AVAIL_MB=$((AVAIL_KB / 1024))
  if [ "$AVAIL_MB" -lt 500 ]; then
    fail "空き容量が500MB未満です (${AVAIL_MB}MB)"
  elif [ "$AVAIL_MB" -lt 2048 ]; then
    warn "空き容量が2GB未満です (${AVAIL_MB}MB)"
  else
    ok "空き容量 ${AVAIL_MB}MB"
  fi
else
  warn "ディスク空き容量を取得できません"
fi

# --- メモリ ---
if command -v free >/dev/null 2>&1; then
  MEM_AVAIL_MB="$(free -m | awk '/^Mem:/ { print $7 }')"
  if [ -n "$MEM_AVAIL_MB" ]; then
    if [ "$MEM_AVAIL_MB" -lt 150 ]; then
      fail "利用可能メモリが150MB未満です (${MEM_AVAIL_MB}MB)"
    elif [ "$MEM_AVAIL_MB" -lt 300 ]; then
      warn "利用可能メモリが300MB未満です (${MEM_AVAIL_MB}MB)"
    else
      ok "利用可能メモリ ${MEM_AVAIL_MB}MB"
    fi
  fi
else
  warn "free コマンドがないためメモリを確認できません"
fi

# --- バックアップ ---
# 内部 data/backups だけでなく、設定された外部ストレージと自動検出された
# USB/SD の backups ディレクトリも見る。外部保存中に「バックアップなし」と
# 誤判定しないため。
BACKUP_DIRS=("$BACKUP_DIR")
EXT_DIR=""
if [ -f "$CONFIG_FILE" ]; then
  EXT_DIR="$(grep -E '^EXTERNAL_STORAGE_DIR=' "$CONFIG_FILE" 2>/dev/null | tail -1 | cut -d= -f2-)"
fi
if [ -n "$EXT_DIR" ]; then
  BACKUP_DIRS+=("$EXT_DIR" "$EXT_DIR/backups")
fi
for _base in "/media/$USER_NAME" "/run/media/$USER_NAME"; do
  [ -d "$_base" ] || continue
  while IFS= read -r _dir; do
    [ -n "$_dir" ] && BACKUP_DIRS+=("$_dir")
  done < <(find "$_base" -maxdepth 3 -type d -name backups 2>/dev/null)
done

LATEST_BACKUP=""
LATEST_DIR=""
for _dir in "${BACKUP_DIRS[@]}"; do
  [ -d "$_dir" ] || continue
  _candidate="$(find "$_dir" -maxdepth 1 -type f -name '*.db' -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -1 | cut -d' ' -f2-)"
  [ -n "$_candidate" ] || continue
  if [ -z "$LATEST_BACKUP" ] || [ "$_candidate" -nt "$LATEST_BACKUP" ]; then
    LATEST_BACKUP="$_candidate"
    LATEST_DIR="$_dir"
  fi
done
if [ -n "$LATEST_BACKUP" ] && [ -f "$LATEST_BACKUP" ]; then
  BACKUP_AGE_H=$(( ( $(date +%s) - $(stat -c %Y "$LATEST_BACKUP") ) / 3600 ))
  if [ "$BACKUP_AGE_H" -gt 48 ]; then
    fail "最新バックアップが48時間以上前です (${BACKUP_AGE_H}時間前): $(basename "$LATEST_BACKUP")"
  elif [ "$BACKUP_AGE_H" -gt 30 ]; then
    warn "最新バックアップが30時間以上前です (${BACKUP_AGE_H}時間前)"
  else
    ok "最新バックアップ ${BACKUP_AGE_H}時間前 ($(basename "$LATEST_BACKUP"))"
  fi
  if [ -n "$LATEST_DIR" ] && [ "$(df -P "$LATEST_DIR" 2>/dev/null | awk 'END {print $1}')" = "$(df -P "$PROJECT_DIR" 2>/dev/null | awk 'END {print $1}')" ]; then
    warn "バックアップが本体と同じディスク上にあります。USB/SD等の別媒体への保存を設定してください"
  else
    ok "バックアップの保存先: $LATEST_DIR"
  fi
else
  fail "DBバックアップが見つかりません (確認先: ${BACKUP_DIRS[*]})"
fi

# --- ログ ---
if [ -f "$LOG_FILE" ]; then
  RECENT_ERRORS="$(tail -n 500 "$LOG_FILE" 2>/dev/null | grep -c '"level":"ERROR"' || true)"
  if [ "${RECENT_ERRORS:-0}" -gt 0 ]; then
    warn "直近ログ500行にERRORが${RECENT_ERRORS}件あります: $LOG_FILE"
  else
    ok "直近ログ500行にERRORはありません"
  fi
  LOG_MB=$(( $(stat -c %s "$LOG_FILE" 2>/dev/null || echo 0) / 1024 / 1024 ))
  [ "$LOG_MB" -ge 5 ] && warn "server.jsonl が ${LOG_MB}MB です (ローテーションを確認)"
else
  warn "サーバーログがまだありません: $LOG_FILE"
fi
if [ -f "$SYSTEMD_LOG" ]; then
  SD_MB=$(( $(stat -c %s "$SYSTEMD_LOG" 2>/dev/null || echo 0) / 1024 / 1024 ))
  if [ "$SD_MB" -ge 20 ]; then
    warn "systemd.log が ${SD_MB}MB です (キオスク起動時のローテーションを確認)"
  fi
fi

echo "----------------------------------------"
if [ "$fail_count" -gt 0 ]; then
  echo "結果: 重大 ${fail_count}件 / 警告 ${warn_count}件"
  exit 2
elif [ "$warn_count" -gt 0 ]; then
  echo "結果: 警告 ${warn_count}件"
  exit 1
else
  echo "結果: 正常"
  exit 0
fi
