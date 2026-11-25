#!/usr/bin/env bash
set -euo pipefail

bin="$HOME/.local/bin"
if [ -x "$bin/agy" ]; then exit 0; fi

mkdir -p "$bin"
stage="$(mktemp -d "$bin/.agy-install.XXXXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/home"

# Let the official installer verify the CLI archive. Keep its shell setup
# and partial downloads out of the service user's home until it succeeds.
curl -fsSL --proto '=https' --proto-redir '=https' \
  https://antigravity.google/cli/install.sh -o "$stage/install.sh"
HOME="$stage/home" bash "$stage/install.sh" --dir "$stage/bin"
HOME="$stage/home" "$stage/bin/agy" acp --help >/dev/null
mv -f "$stage/bin/agy" "$bin/agy"
