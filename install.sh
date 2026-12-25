#!/usr/bin/env bash
# Downloads the software factory and installs it into ~/.claude.
#   FACTORY_REF        branch, tag or commit to install (default: main)
#   FACTORY_REPO_URL   a fork or mirror to install from
# Arguments are passed on to install.mjs, such as --dry-run or --uninstall.
set -euo pipefail

# Everything is in a function so that a cut-off download cannot run half a script.
main() {
  local repo="${FACTORY_REPO_URL:-https://github.com/soCallmeAdityaKumar/software-factory}"
  local ref="${FACTORY_REF:-main}"
  local tool
  for tool in curl tar node git; do
    command -v "$tool" >/dev/null 2>&1 || { echo "Please install $tool first, then run this again." >&2; exit 1; }
  done
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "Downloading $repo ($ref)"
  curl -fsSL "$repo/archive/$ref.tar.gz" -o "$tmp/factory.tar.gz"
  mkdir "$tmp/src"
  tar -xzf "$tmp/factory.tar.gz" -C "$tmp/src" --strip-components=1
  # Run from inside the folder: relative paths work for Windows Node under Git Bash too.
  (cd "$tmp/src" && CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-}" node install.mjs "$@")
}

main "$@"
