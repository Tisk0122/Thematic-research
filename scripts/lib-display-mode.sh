#!/bin/bash

list_display_outputs() {
  xrandr --query | awk '
    /^[A-Za-z0-9_-]+ connected/ {
      name = $1
      is_primary = ($3 == "primary") ? 1 : 0
      geom = ""
      for (i = 3; i <= NF; i++) {
        if ($i ~ /^[0-9]+x[0-9]+[+-][0-9]+[+-][0-9]+$/) { geom = $i; break }
      }
      print name "\t" is_primary "\t" geom
    }
  '
}

pick_main_output() {
  local outputs="$1" main
  main=$(printf '%s\n' "$outputs" | awk -F'\t' '$3 != "" && $1 ~ /^(eDP|LVDS|DSI)/ { print $1; exit }')
  if [ -n "$main" ]; then
    printf '%s' "$main"
    return 0
  fi

  main=$(printf '%s\n' "$outputs" | awk -F'\t' '$2 == 1 && $3 != "" { print $1; exit }')
  if [ -n "$main" ]; then
    printf '%s' "$main"
    return 0
  fi

  main=$(printf '%s\n' "$outputs" | awk -F'\t' '$3 != "" { print $1; exit }')
  if [ -n "$main" ]; then
    printf '%s' "$main"
    return 0
  fi

  main=$(printf '%s\n' "$outputs" | awk -F'\t' '$1 ~ /^(eDP|LVDS|DSI)/ { print $1; exit }')
  if [ -n "$main" ]; then
    printf '%s' "$main"
    return 0
  fi
  printf '%s\n' "$outputs" | head -n1 | cut -f1
}

pick_sub_output() {
  local outputs="$1" main="$2" candidates
  candidates=$(printf '%s\n' "$outputs" | awk -F'\t' -v main="$main" '$1 != main && $1 !~ /^(eDP|LVDS|DSI)/ { print }')
  local active
  active=$(printf '%s\n' "$candidates" | awk -F'\t' '$3 != "" { print; exit }')
  if [ -n "$active" ]; then
    printf '%s' "$active"
    return 0
  fi
  printf '%s\n' "$candidates" | head -n1
}

get_output_geometry() {
  local outputs="$1" output="$2"
  printf '%s\n' "$outputs" | awk -F'\t' -v target="$output" '$1 == target { print $3; exit }'
}

output_modes() {
  local output="$1"
  xrandr --query 2>/dev/null | awk -v target="$output" '
    $1 == target && $2 == "connected" { active = 1; next }
    /^[^[:space:]]/ { if (active) exit; active = 0 }
    active && $1 ~ /^[0-9]+x[0-9]+$/ { print $1 }
  '
}

select_mirror_mode() {
  local main="$1" secondary="$2" current_mode="$3"
  local secondary_modes main_modes common_modes

  secondary_modes=$(output_modes "$secondary")
  if printf '%s\n' "$secondary_modes" | grep -Fxq -- "$current_mode"; then
    printf '%s' "$current_mode"
    return 0
  fi

  main_modes=$(output_modes "$main")
  common_modes=$(comm -12 \
    <(printf '%s\n' "$main_modes" | sort -u) \
    <(printf '%s\n' "$secondary_modes" | sort -u))
  [ -n "$common_modes" ] || return 1

  printf '%s\n' "$common_modes" | awk -Fx '
    NF == 2 {
      pixels = $1 * $2
      if (pixels > largest) {
        largest = pixels
        mode = $0
      }
    }
    END { print mode }
  '
}

mirror_outputs() {
  local main="$1" secondary="$2" main_geometry="$3"
  local current_mode mode
  current_mode="${main_geometry%%[+-]*}"
  if [ -z "$main_geometry" ]; then
    printf 'メイン画面の解像度を取得できません: %s\n' "$main" >&2
    return 1
  fi

  mode=$(select_mirror_mode "$main" "$secondary" "$current_mode") || {
    printf '共通する複製解像度がありません: %s と %s\n' "$main" "$secondary" >&2
    return 1
  }

  xrandr \
    --output "$main" --mode "$mode" --primary \
    --output "$secondary" --mode "$mode" --same-as "$main"
}

geometry_position() {
  local geometry="$1"
  if [[ "$geometry" =~ ^[0-9]+x[0-9]+([+-][0-9]+)([+-][0-9]+)$ ]]; then
    printf '%sx%s' "${BASH_REMATCH[1]#+}" "${BASH_REMATCH[2]#+}"
  fi
}

place_board_window() {
  local window_id="$1" geometry="$2" width height x y
  if [[ ! "$geometry" =~ ^([0-9]+)x([0-9]+)([+-][0-9]+)([+-][0-9]+)$ ]]; then
    printf 'サブモニターのウィンドウ配置を解析できません: %s\n' "$geometry" >&2
    return 1
  fi
  width="${BASH_REMATCH[1]}"
  height="${BASH_REMATCH[2]}"
  x="${BASH_REMATCH[3]#+}"
  y="${BASH_REMATCH[4]#+}"

  if command -v wmctrl >/dev/null 2>&1; then
    if wmctrl -i -r "$window_id" -b remove,fullscreen; then
      sleep 0.1
      if wmctrl -i -r "$window_id" -e "0,${x},${y},${width},${height}" &&
         wmctrl -i -r "$window_id" -b add,fullscreen; then
        return 0
      fi
    fi
  fi

  if command -v xdotool >/dev/null 2>&1 &&
     xdotool windowstate --remove FULLSCREEN "$window_id" &&
     xdotool windowmove --sync "$window_id" "$x" "$y" &&
     xdotool windowsize --sync "$window_id" "$width" "$height" &&
     xdotool windowstate --add FULLSCREEN "$window_id"; then
    return 0
  fi

  if ! command -v wmctrl >/dev/null 2>&1 && ! command -v xdotool >/dev/null 2>&1; then
    printf 'wmctrl/xdotool が見つからないため、ボード画面をサブモニターへ移動できません\n' >&2
  fi
  return 1
}

set_window_fullscreen() {
  local window_id="$1"
  if command -v wmctrl >/dev/null 2>&1 &&
     wmctrl -i -r "$window_id" -b add,fullscreen; then
    return 0
  fi
  if command -v xdotool >/dev/null 2>&1 &&
     xdotool windowstate --add FULLSCREEN "$window_id"; then
    return 0
  fi
  return 1
}

find_window_by_class() {
  local window_class="$1" window_id=""
  if command -v xdotool >/dev/null 2>&1; then
    window_id="$(xdotool search --class "$window_class" 2>/dev/null | tail -n1)"
    if [ -z "$window_id" ]; then
      window_id="$(xdotool search --classname "$window_class" 2>/dev/null | tail -n1)"
    fi
    if [ -z "$window_id" ]; then
      window_id="$(xdotool search --name "$window_class" 2>/dev/null | tail -n1)"
    fi
  fi
  if [ -z "$window_id" ] && command -v wmctrl >/dev/null 2>&1; then
    window_id="$(wmctrl -lx 2>/dev/null | awk -v class="$(printf '%s' "$window_class" | tr '[:upper:]' '[:lower:]')" '
      tolower($4) ~ class || index(tolower($0), class) > 0 { print $1 }
    ' | tail -n1)"
  fi
  [ -n "$window_id" ] || return 1
  printf '%s' "$window_id"
}

extend_outputs() {
  local main="$1" secondary="$2" main_mode="${3:-}" secondary_mode="${4:-}" secondary_position="${5:-}"
  local -a args=(--output "$main")

  if [ -n "$main_mode" ] && printf '%s\n' "$(output_modes "$main")" | grep -Fxq -- "$main_mode"; then
    args+=(--mode "$main_mode")
  else
    args+=(--auto)
  fi
  args+=(--primary --output "$secondary")
  if [ -n "$secondary_mode" ] && [ -n "$secondary_position" ] &&
     printf '%s\n' "$(output_modes "$secondary")" | grep -Fxq -- "$secondary_mode"; then
    args+=(--mode "$secondary_mode" --pos "$secondary_position")
  else
    args+=(--auto --right-of "$main")
  fi

  xrandr "${args[@]}"
}

validate_board_status() {
  node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => input += chunk);
    process.stdin.on("end", () => {
      try {
        const data = JSON.parse(input);
        if (!data || data.ok !== true || !data.settings ||
            typeof data.settings !== "object") {
          process.exitCode = 1;
          return;
        }
        process.stdout.write("available");
      } catch {
        process.exitCode = 1;
      }
    });
  '
}
