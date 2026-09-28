#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

if ! command -v node >/dev/null 2>&1; then
  echo "node is required to read package.json." >&2
  exit 1
fi

extension_name="$(node -p "require('./package.json').name")"
extension_version="$(node -p "require('./package.json').version")"
vsix_path="${VSIX_PATH:-${PWD}/${extension_name}-${extension_version}.vsix}"

find_code_bin() {
  if [[ -n "${CODE_BIN:-}" ]]; then
    if command -v "$CODE_BIN" >/dev/null 2>&1; then
      printf '%s\n' "$CODE_BIN"
      return 0
    fi
    echo "CODE_BIN is set, but not executable: $CODE_BIN" >&2
    return 1
  fi

  local candidate
  for candidate in code code-insiders codium codium-insiders cursor; do
    if command -v "$candidate" >/dev/null 2>&1; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  echo "VS Code CLI was not found. Set CODE_BIN=/path/to/code and run again." >&2
  return 1
}

package_needs_rebuild() {
  if [[ ! -f "$vsix_path" ]]; then
    return 0
  fi

  local newer_file
  newer_file="$(
    find . \
      \( -path './.git' -o -path './.vscode' -o -path './node_modules' \) -prune \
      -o -type f \
      ! -name '*.vsix' \
      -newer "$vsix_path" \
      -print -quit
  )"

  [[ -n "$newer_file" ]]
}

package_extension() {
  echo "Packaging ${extension_name} ${extension_version}..."

  if [[ -x ./node_modules/.bin/vsce ]]; then
    ./node_modules/.bin/vsce package --allow-missing-repository --out "$vsix_path"
    return 0
  fi

  if command -v vsce >/dev/null 2>&1; then
    vsce package --allow-missing-repository --out "$vsix_path"
    return 0
  fi

  if command -v npx >/dev/null 2>&1; then
    npx --yes @vscode/vsce package --allow-missing-repository --out "$vsix_path"
    return 0
  fi

  echo "vsce was not found. Install it with: npm install -g @vscode/vsce" >&2
  exit 1
}

code_bin="$(find_code_bin)"

if package_needs_rebuild; then
  package_extension
else
  echo "Using existing package: $vsix_path"
fi

echo "Installing $vsix_path with $code_bin..."
"$code_bin" --install-extension "$vsix_path" --force

echo "Installed ${extension_name} ${extension_version}."
