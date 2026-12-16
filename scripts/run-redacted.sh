#!/bin/bash
set -uo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
config_file="${1:-}"
shift || true
[ "$#" -gt 0 ] || exit 2

"$@" 2>&1 | tr '\r' '\n' | bash "${script_dir}/redact-output.sh" "$config_file"
statuses=("${PIPESTATUS[@]}")
if [ "${statuses[0]:-1}" -ne 0 ]; then
  exit "${statuses[0]}"
fi
if [ "${statuses[1]:-1}" -ne 0 ]; then
  exit "${statuses[1]}"
fi
exit "${statuses[2]:-1}"
