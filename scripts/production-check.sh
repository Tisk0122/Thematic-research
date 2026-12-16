#!/bin/bash
set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "${PROJECT_DIR}/scripts/ui-lib.sh"
JSON_MODE=0
for arg in "$@"; do
  case "$arg" in
    --json) JSON_MODE=1 ;;
    *)
      printf '使用方法: %s [--json]\n' "$0" >&2
      exit 2
      ;;
  esac
done
LOG_DIR="${PROJECT_DIR}/logs"
TIMESTAMP="$(date '+%Y%m%d-%H%M%S')"
LOG_FILE="${LOG_DIR}/production-check-${TIMESTAMP}-$$.log"
FAILURES=0
PASS_COUNT=0
SKIP_COUNT=0
SECTION=0
TOTAL_SECTIONS=5
SECTION_START=0
RESULT_STATUSES=()
RESULT_MESSAGES=()

mkdir -p "${LOG_DIR}" || {
  echo "ログディレクトリを作成できません: ${LOG_DIR}" >&2
  exit 1
}
touch "${LOG_FILE}" || {
  echo "診断ログを作成できません: ${LOG_FILE}" >&2
  exit 1
}
exec 3>&1
if [ "$JSON_MODE" -eq 1 ]; then
  exec > >(tee >(sed -u 's/\x1B\[[0-9;]*[[:alpha:]]//g' >> "${LOG_FILE}") >&2) 2>&1
else
  exec > >(tee >(sed -u 's/\x1B\[[0-9;]*[[:alpha:]]//g' >> "${LOG_FILE}")) 2>&1
fi

_TEST_TMP_DIR=""
_TEST_TMP_BASE="${TMPDIR:-/tmp}"
cleanup() {
  if [ -n "${_TEST_TMP_DIR}" ] &&
     [[ "${_TEST_TMP_DIR}" == "${_TEST_TMP_BASE%/}"/dls-prod-check.* ]] &&
     [ -d "${_TEST_TMP_DIR}" ]; then
    rm -rf -- "${_TEST_TMP_DIR}"
  fi
}
trap cleanup EXIT

pass() { PASS_COUNT=$((PASS_COUNT + 1)); RESULT_STATUSES+=("PASS"); RESULT_MESSAGES+=("$1"); success "$1"; }
fail() { FAILURES=$((FAILURES + 1)); RESULT_STATUSES+=("FAIL"); RESULT_MESSAGES+=("$1"); error "$1"; }
skip() { SKIP_COUNT=$((SKIP_COUNT + 1)); RESULT_STATUSES+=("SKIP"); RESULT_MESSAGES+=("$1"); step_skip "$1"; }

json_escape() {
  local value="$1" escaped='' i char code hex
  for ((i = 0; i < ${#value}; i++)); do
    char="${value:i:1}"
    case "$char" in
      \\) escaped+='\\' ;;
      \") escaped+='\"' ;;
      $'\b') escaped+='\b' ;;
      $'\f') escaped+='\f' ;;
      $'\n') escaped+='\n' ;;
      $'\r') escaped+='\r' ;;
      $'\t') escaped+='\t' ;;
      *)
        printf -v code '%d' "'$char"
        if [ "$code" -lt 32 ]; then
          printf -v hex '\\u%04x' "$code"
          escaped+="$hex"
        else
          escaped+="$char"
        fi
        ;;
    esac
  done
  printf '%s' "$escaped"
}

emit_json() {
  local index=0 status result message
  if [ "$FAILURES" -eq 0 ]; then status="passed"; else status="failed"; fi
  printf '{"status":"%s","counts":{"passed":%s,"skipped":%s,"failed":%s},"log":"%s","results":[' \
    "$status" "$PASS_COUNT" "$SKIP_COUNT" "$FAILURES" "$(json_escape "$LOG_FILE")" >&3
  for ((index = 0; index < ${#RESULT_STATUSES[@]}; index++)); do
    [ "$index" -gt 0 ] && printf ',' >&3
    result="$(json_escape "${RESULT_STATUSES[$index]}")"
    message="$(json_escape "${RESULT_MESSAGES[$index]}")"
    printf '{"status":"%s","message":"%s"}' "$result" "$message" >&3
  done
  printf ']}\n' >&3
}

begin_section() {
  SECTION=$((SECTION + 1))
  SECTION_START=$SECONDS
  step "${SECTION}" "${TOTAL_SECTIONS}" "$1"
}

end_section() {
  info "完了: $((SECONDS - SECTION_START))秒"
}

ui_header "端末貸出管理システム" "本番端末診断"
ui_kv "日時" "$(date '+%Y-%m-%d %H:%M:%S %Z')"
ui_kv "ログ" "${LOG_FILE}"
info "貸出DB・設定・Arduinoは変更しません。依存パッケージ不足時はロックファイルに沿ってnpm ciで修復します。テストDBは一時領域に作成します。"
info "サーバー確認はlocalhostへの読み取り専用GETのみ。外部サービスへ接続しません。"

NODE_BIN="$(command -v node || true)"
NPM_BIN="$(command -v npm || true)"
BASH_BIN="$(command -v bash || true)"
TIMEOUT_BIN="$(command -v timeout || true)"
NODE_MAJOR=""

begin_section "実行環境・依存関係"
if [ -z "${NODE_BIN}" ]; then
  fail "Node.js が見つかりません"
else
  info "確認中: Node.js の実行バージョンと要件（v26以上）"
  NODE_VERSION="$("${NODE_BIN}" --version 2>/dev/null || true)"
  NODE_MAJOR="$("${NODE_BIN}" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || true)"
  if [[ "${NODE_MAJOR}" =~ ^[0-9]+$ ]] && [ "${NODE_MAJOR}" -ge 26 ]; then
    pass "Node.js ${NODE_VERSION}"
  else
    fail "Node.js ${NODE_VERSION:-不明} は要件外です（v26以上が必要）"
  fi
fi

if [ -z "${NPM_BIN}" ]; then
  fail "npm が見つかりません"
else
  info "確認中: npm の実行バージョン"
  pass "npm $( "${NPM_BIN}" --version 2>/dev/null || echo unknown )"
fi

if [ -z "${BASH_BIN}" ]; then
  fail "bash が見つかりません"
else
  info "確認中: bash 構文検査ツール"
  pass "bash が利用可能"
fi

if [ ! -f "${PROJECT_DIR}/package-lock.json" ]; then
  fail "package-lock.json がありません。依存関係を固定できません"
else
  info "確認中: package-lock.json"
  pass "依存関係ロックファイルを確認"
fi

REQUIRED_NODE_MODULES=(better-sqlite3 @serialport/parser-readline serialport)
missing_node_modules() {
  local package
  for package in "${REQUIRED_NODE_MODULES[@]}"; do
    if ! (cd "${PROJECT_DIR}" && "${NODE_BIN}" -e '
      try {
        require(process.argv[1]);
      } catch {
        process.exit(1);
      }
    ' "${package}" >/dev/null 2>&1); then
      printf '%s\n' "${package}"
    fi
  done
}

if [ -n "${NODE_BIN}" ]; then
  MISSING_NODE_MODULES=()
  while IFS= read -r package; do
    [ -n "${package}" ] && MISSING_NODE_MODULES+=("${package}")
  done < <(missing_node_modules)

  if [ "${#MISSING_NODE_MODULES[@]}" -gt 0 ]; then
    if [ -z "${NPM_BIN}" ]; then
      fail "必須パッケージが未導入またはロード不能ですが、npmが見つからないため修復できません: ${MISSING_NODE_MODULES[*]}"
    elif [ ! -f "${PROJECT_DIR}/package-lock.json" ]; then
      fail "必須パッケージが未導入またはロード不能で、package-lock.jsonがないため安全に修復できません: ${MISSING_NODE_MODULES[*]}"
    elif [ -z "${TIMEOUT_BIN}" ]; then
      fail "必須パッケージが不足していますがtimeoutコマンドがなく、時間制限付きのnpm ciを実行できません"
      info "プロジェクトフォルダで npm ci を実行してから診断を再実行してください"
    else
      info "必須パッケージが不足しています: ${MISSING_NODE_MODULES[*]}"
      info "ロックファイルに従って依存関係を修復中（最大900秒、npm ci）"
      if (
        cd "${PROJECT_DIR}" &&
        "${TIMEOUT_BIN}" --signal=TERM --kill-after=10s 900s \
          "${NPM_BIN}" --no-audit --no-fund --progress=true ci
      ); then
        pass "npm ci による依存パッケージの修復が完了"
      else
        NPM_CI_STATUS=$?
        if [ "${NPM_CI_STATUS}" -eq 124 ] || [ "${NPM_CI_STATUS}" -eq 137 ]; then
          fail "npm ci が900秒の時間制限を超えました。通信状態・ビルド環境・診断ログを確認してください"
        else
          fail "npm ci による依存パッケージの修復に失敗しました（終了コード ${NPM_CI_STATUS}）。通信状態・ビルド環境・診断ログを確認してください"
        fi
      fi
    fi
  fi

  MISSING_NODE_MODULES=()
  for package in "${REQUIRED_NODE_MODULES[@]}"; do
    info "確認中: ${package} をロード"
    if (cd "${PROJECT_DIR}" && "${NODE_BIN}" -e '
      try {
        require(process.argv[1]);
      } catch (error) {
        console.error(`${error.code || error.name}: ${error.message}`);
        process.exit(1);
      }
    ' "${package}" 2>&1); then
      pass "${package} をロード可能"
    else
      MISSING_NODE_MODULES+=("${package}")
    fi
  done
  if [ "${#MISSING_NODE_MODULES[@]}" -gt 0 ]; then
    fail "必須パッケージが未導入またはロード不能です: ${MISSING_NODE_MODULES[*]}"
    info "修復するにはプロジェクト直下で実行してください: cd \"${PROJECT_DIR}\" && npm ci"
    info "npm ci が失敗した場合は、表示されたビルド・通信エラーと本診断ログを確認してください"
  fi
fi
end_section

echo ""
begin_section "シェルスクリプト構文検査"
SHELL_COUNT=0
SHELL_FAILURES=0
if [ -n "${BASH_BIN}" ]; then
  while IFS= read -r -d '' file; do
    SHELL_COUNT=$((SHELL_COUNT + 1))
    info "確認中 (${SHELL_COUNT}本目): ${file#${PROJECT_DIR}/}"
    if ! "${BASH_BIN}" -n "${file}"; then
      error "構文エラー: ${file#${PROJECT_DIR}/}"
      SHELL_FAILURES=$((SHELL_FAILURES + 1))
    fi
  done < <(find "${PROJECT_DIR}" \
    \( -path "${PROJECT_DIR}/.git" -o -path "${PROJECT_DIR}/node_modules" \
       -o -path "${PROJECT_DIR}/data" -o -path "${PROJECT_DIR}/logs" \
       -o -path "${PROJECT_DIR}/recordings" \) -prune -o \
    -type f -name '*.sh' -print0)
fi
if [ "${SHELL_FAILURES}" -eq 0 ] && [ "${SHELL_COUNT}" -gt 0 ]; then
  pass "全${SHELL_COUNT}本の.sh構文を確認"
else
  fail "${SHELL_FAILURES}本の.shに構文エラー（検査対象 ${SHELL_COUNT}本）"
fi
end_section

echo ""
begin_section "JavaScript構文検査"
JS_COUNT=0
JS_FAILURES=0
if [ -n "${NODE_BIN}" ]; then
  while IFS= read -r -d '' file; do
    JS_COUNT=$((JS_COUNT + 1))
    info "確認中 (${JS_COUNT}本目): ${file#${PROJECT_DIR}/}"
    if ! "${NODE_BIN}" --check "${file}" >/dev/null 2>&1; then
      error "構文エラー: ${file#${PROJECT_DIR}/}"
      JS_FAILURES=$((JS_FAILURES + 1))
    fi
  done < <(find "${PROJECT_DIR}" \
    \( -path "${PROJECT_DIR}/.git" -o -path "${PROJECT_DIR}/node_modules" \
       -o -path "${PROJECT_DIR}/data" -o -path "${PROJECT_DIR}/logs" \
       -o -path "${PROJECT_DIR}/recordings" \) -prune -o \
    -type f -name '*.js' -print0)
fi
if [ "${JS_FAILURES}" -eq 0 ] && [ "${JS_COUNT}" -gt 0 ]; then
  pass "全${JS_COUNT}本の.js構文を確認"
else
  fail "${JS_FAILURES}本の.jsに構文エラー（検査対象 ${JS_COUNT}本）"
fi
end_section

echo ""
begin_section "本番サーバー読み取り専用確認"
PORT="3000"
if [ -f "${PROJECT_DIR}/config.env" ]; then
  info "確認中: config.env のPORT設定"
  CONFIG_PORT="$(awk -F= '$1 == "PORT" { port=$2 } END { gsub(/\r/, "", port); print port }' "${PROJECT_DIR}/config.env")"
  if [ -n "${CONFIG_PORT}" ]; then
    PORT="${CONFIG_PORT}"
  fi
else
  info "config.env がないため既定ポート3000を使用"
fi
if ! [[ "${PORT}" =~ ^[0-9]+$ ]] || [ "${PORT}" -lt 1 ] || [ "${PORT}" -gt 65535 ]; then
  fail "config.env のPORTが不正なため、サーバー確認をスキップします"
elif ! command -v curl >/dev/null 2>&1; then
  skip "curl がないため、本番サーバーへの読み取り専用確認を実行できません"
else
  info "確認中: http://127.0.0.1:${PORT}/api/devices（GET、最大4秒、本文は保存・表示しません）"
  HTTP_CODE="$(curl --silent --output /dev/null --max-time 4 \
    --write-out '%{http_code}' "http://127.0.0.1:${PORT}/api/devices" 2>/dev/null || true)"
  if [ "${HTTP_CODE}" = "200" ]; then
    pass "localhost:${PORT} の貸出端末一覧APIがHTTP 200で応答"
  elif [ -z "${HTTP_CODE}" ] || [ "${HTTP_CODE}" = "000" ]; then
    skip "本番サーバーが停止中のため、HTTP確認をスキップ"
  else
    fail "localhost:${PORT} の読み取り専用APIがHTTP ${HTTP_CODE}を返しました"
  fi
fi
end_section

echo ""
begin_section "プロジェクト自動テスト"
if [ -z "${NODE_BIN}" ] || [ -z "${NPM_BIN}" ]; then
  skip "Node.js/npmがないため自動テストを実行できません"
elif ! [[ "${NODE_MAJOR}" =~ ^[0-9]+$ ]] || [ "${NODE_MAJOR}" -lt 26 ]; then
  skip "Node.js v26未満では自動テストを実行できません"
elif [ ! -f "${PROJECT_DIR}/package-lock.json" ]; then
  skip "ロックファイルがないため自動テストを実行できません"
elif [ -z "${TIMEOUT_BIN}" ]; then
  fail "timeout コマンドがありません。安全な時間制限を設定できないため自動テストを実行しません"
elif ! (cd "${PROJECT_DIR}" && "${NODE_BIN}" -e "require('better-sqlite3')" >/dev/null 2>&1); then
  skip "SQLite依存関係をロードできないため自動テストを実行できません"
else
  info "準備中: 本番データから分離したテスト専用DB"
  _TEST_TMP_DIR="$(mktemp -d "${_TEST_TMP_BASE%/}/dls-prod-check.XXXXXX")" || _TEST_TMP_DIR=""
  if [ -z "${_TEST_TMP_DIR}" ] || [ ! -d "${_TEST_TMP_DIR}" ]; then
    fail "テスト専用一時領域を作成できません"
  else
    info "実行中: npm test（並列数1、時間制限600秒）"
    if (
      cd "${PROJECT_DIR}" &&
      "${TIMEOUT_BIN}" --signal=TERM --kill-after=10s 600s \
        env LOCAL_DB_PATH="${_TEST_TMP_DIR}/app.db" \
        "${NPM_BIN}" test -- --test-concurrency=1
    ); then
      pass "全自動テスト"
    else
      TEST_STATUS=$?
      if [ "${TEST_STATUS}" -eq 124 ] || [ "${TEST_STATUS}" -eq 137 ]; then
        fail "自動テストが600秒の時間制限を超えました"
      else
        fail "自動テストに失敗しました（終了コード ${TEST_STATUS}）。上記の失敗内容を確認してください"
      fi
    fi
  fi
fi
end_section

echo ""
if [ "${FAILURES}" -eq 0 ]; then
  ui_success_banner "診断完了"
  info "成功 ${PASS_COUNT}  |  スキップ ${SKIP_COUNT}  |  失敗 ${FAILURES}"
  ui_kv "ログ" "${LOG_FILE}"
  [ "$JSON_MODE" -eq 1 ] && emit_json
  exit 0
fi

ui_error_banner "診断で ${FAILURES} 件の問題が見つかりました"
info "成功 ${PASS_COUNT}  |  スキップ ${SKIP_COUNT}  |  失敗 ${FAILURES}"
ui_kv "ログ" "${LOG_FILE}"
[ "$JSON_MODE" -eq 1 ] && emit_json
exit 1
