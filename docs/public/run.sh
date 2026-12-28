#!/usr/bin/env bash
# run.sh: runs one of the web OS's helper scripts (relays and bridges) on this computer, from the
# site that serves this file, without saving it by hand first. macOS and Linux; needs Node.js.
#
#   curl -fsSL https://SITE/public/run.sh | bash -s -- https://SITE TOOL [ARGS...]
#
# TOOL is one of the names in tool_info below; nothing else runs. The script comes from SITE only
# (https, or http on this computer), is kept in ~/.cache/wos-tools/<host>/ (fetched again only when
# the site's copy changed), and runs with SITE as the one site it accepts (its --origin), then ARGS.
# It's the same file the app's Download button gives you. The apps' "Download" steps still work.
#
# Everything is inside main(), called on the last line, so a cut-off download runs nothing.

set -euo pipefail

say() { printf 'wos-run: %s\n' "$*" >&2; }
die() { say "$*"; exit 1; }

# tool -> "path on the site|lowest Node.js major|how SITE is passed (origin-flag, origin-arg, none)"
tool_info() {
  case "$1" in
    wos-proxy)     echo "/public/downloads/wos-proxy/wos-proxy.mjs|20|origin-flag" ;;
    ytdl-proxy)    echo "/public/mount/opt/apps/youtube-player/ytdl-proxy.mjs|18|origin-flag" ;;
    claude-bridge) echo "/public/mount/opt/apps/claude/claude-bridge.mjs|18|origin-flag" ;;
    webrepl-relay) echo "/public/mount/opt/apps/esp-workbench/webrepl-relay.mjs|18|origin-arg" ;;
    ssh-bridge)    echo "/public/downloads/remote-machines/bridge.mjs|20|origin-flag" ;;
    *) return 1 ;;
  esac
}
TOOLS="wos-proxy ytdl-proxy claude-bridge webrepl-relay ssh-bridge"

usage() {
  cat >&2 <<EOF
Usage: curl -fsSL https://SITE/public/run.sh | bash -s -- https://SITE TOOL [ARGS...]
Tools: $TOOLS
EOF
  exit 2
}

main() {
  [ $# -ge 2 ] || usage
  local site="${1%/}" tool="$2"
  shift 2

  # The site: https, or http on this computer. Scheme and host only.
  case "$site" in
    https://*) ;;
    http://localhost|http://localhost:*|http://127.0.0.1|http://127.0.0.1:*|http://\[::1\]|http://\[::1\]:*) ;;
    *) die "The site must be an https:// address (http:// only for localhost): $site" ;;
  esac
  local hostport="${site#*://}"
  [[ "$hostport" =~ ^(\[::1\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?$ ]] || die "Not a site address (scheme and host only): $site"

  local info
  info="$(tool_info "$tool")" || die "Unknown tool '$tool'. Tools: $TOOLS"
  local path="${info%%|*}" rest="${info#*|}"
  local need="${rest%%|*}" mode="${rest#*|}"
  local file="${path##*/}"

  command -v node >/dev/null 2>&1 || die "Node.js $need or newer is needed: https://nodejs.org (or your package manager)."
  local have
  have="$(node --version 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/')"
  [[ "$have" =~ ^[0-9]+$ ]] || die "Couldn't read the Node.js version ($(node --version 2>&1 | head -1))."
  [ "$have" -ge "$need" ] || die "$tool needs Node.js $need or newer; this is $(node --version)."
  command -v curl >/dev/null 2>&1 || die "curl is needed."

  # One folder per site, so two sites' copies never mix.
  local cache="${XDG_CACHE_HOME:-$HOME/.cache}/wos-tools/${hostport//[^A-Za-z0-9.-]/_}"
  mkdir -p "$cache"
  chmod 700 "$cache" 2>/dev/null || true
  local dest="$cache/$file" tmp="$cache/.$file.part"
  rm -f "$tmp"

  # Fetch it again only when the site's copy is newer than ours (If-Modified-Since).
  local url="$site$path"
  local -a since=()
  [ -s "$dest" ] && since=(-z "$dest")
  if curl -fsSL --proto '=https,http' -R ${since[@]+"${since[@]}"} -o "$tmp" "$url"; then
    if [ -s "$tmp" ]; then
      mv -f "$tmp" "$dest"
      say "Got $file from $site"
    fi
  elif [ -s "$dest" ]; then
    say "Couldn't fetch $url; using the copy saved before."
  else
    rm -f "$tmp"
    die "Couldn't fetch $url"
  fi
  rm -f "$tmp"
  [ -s "$dest" ] || die "Got an empty file from $url"

  local -a args=()
  case "$mode" in
    origin-flag) args=(--origin "$site") ;;
    origin-arg) args=("$site") ;;
  esac
  # The SSH bridge accepts this computer's pages by itself, and its --origin is for other sites.
  if [ "$tool" = ssh-bridge ] && [[ "$hostport" =~ ^(localhost|127\.0\.0\.1|\[::1\])(:|$) ]]; then args=(); fi
  # A subcommand (help, next, start, …) goes first, before the options; for wos-proxy, `claude next`.
  if [ $# -gt 0 ] && [[ "$1" != -* ]] && [ "$mode" = origin-flag ]; then
    local -a sub=("$1"); shift
    if [ "$tool" = wos-proxy ] && [ "${sub[0]}" = claude ] && [ $# -gt 0 ] && [[ "$1" != -* ]]; then
      sub+=("$1"); shift
    fi
    args=("${sub[@]}" ${args[@]+"${args[@]}"})
  fi

  local -a cmd=(node "$dest" ${args[@]+"${args[@]}"} "$@")
  say "Running: ${cmd[*]}"
  # Our stdin is the pipe this script came through; give the tool the terminal instead (or nothing).
  if { : </dev/tty; } 2>/dev/null; then
    exec "${cmd[@]}" </dev/tty
  else
    exec "${cmd[@]}" </dev/null
  fi
}

main "$@"
