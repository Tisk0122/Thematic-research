#!/bin/bash
set -uo pipefail

config_file="${1:-}"
secrets=()

if [ -n "$config_file" ] && [ -f "$config_file" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line#export }"
    [[ "$line" =~ ^# ]] && continue
    [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*= ]] || continue
    key="${BASH_REMATCH[1]}"
    case "$key" in
      *PASS*|*PW*|*TOKEN*|*SECRET*|*API_KEY*|*PRIVATE_KEY*|*CREDENTIAL*|GAS_URL)
        value="${line#*=}"
        value="${value#"${value%%[![:space:]]*}"}"
        value="${value%"${value##*[![:space:]]}"}"
        if [[ "$value" == \"*\" && "$value" == *\" ]]; then
          value="${value:1:${#value}-2}"
        elif [[ "$value" == \'*\' && "$value" == *\' ]]; then
          value="${value:1:${#value}-2}"
        fi
        [ "${#value}" -ge 3 ] && secrets+=("$value")
        ;;
    esac
  done < "$config_file"
fi

while IFS= read -r key; do
  case "$key" in
    *PASS*|*PW*|*TOKEN*|*SECRET*|*API_KEY*|*PRIVATE_KEY*|*CREDENTIAL*|GAS_URL)
      value="${!key}"
      [ "${#value}" -ge 3 ] && secrets+=("$value")
      ;;
  esac
done < <(compgen -e)

redact_line() {
  local line="$1" secret
  for secret in "${secrets[@]}"; do
    line="${line//"$secret"/[REDACTED]}"
  done
  printf '%s\n' "$line" |
    sed -u -E 's/((password|passwd|token|secret|api[_-]?key|private[_-]?key|credential|authorization)[[:space:]]*[=:][[:space:]]*)(bearer[[:space:]]+)?[^[:space:],;]+/\1[REDACTED]/Ig'
}

while IFS= read -r line || [ -n "$line" ]; do
  redact_line "$line"
done
