#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
bin="${HOME:?HOME must be set}/.local/bin"
if [[ -e "$bin/cq" || -L "$bin/cq" ]]; then
  printf 'Leaving existing %s/cq untouched. Move it aside to reinstall.\n' "$bin" >&2
  exit 1
fi
if ! command -v bun >/dev/null; then
  echo 'Building cq requires Bun. Install it from https://bun.sh and rerun bash install.sh.' >&2
  exit 1
fi

bun install --frozen-lockfile
bun run build
mkdir -p "$bin"
install -m 755 dist/cq "$bin/cq"
printf 'Installed %s/cq\n' "$bin"
if [[ ":${PATH}:" != *":$bin:"* ]]; then
  echo 'To use cq in this shell, run export PATH="$HOME/.local/bin:$PATH"'
fi
