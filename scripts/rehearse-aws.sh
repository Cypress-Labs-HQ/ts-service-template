#!/usr/bin/env bash
set -eo pipefail
cd "$(dirname "$0")/.."
umask 077
# Never send the DNS token to a package manager or subprocess that selects Node.
token=${CF_API_TOKEN:-}
unset CF_API_TOKEN
# The supported range is package.json's engines field: ">=MAJOR.MINOR.PATCH <NEXT".
supported_node() {
  node -e 'const range = require("./package.json").engines.node
    const [, major, minor, patch, next] = /^>=(\d+)\.(\d+)\.(\d+) <(\d+)$/.exec(range).map(Number)
    const [m, n, p] = process.versions.node.split(".").map(Number)
    process.exit(m < next && (m > major || (m === major && (n > minor || (n === minor && p >= patch)))) ? 0 : 1)' 2>/dev/null
}
required_major() {
  sed -n 's/.*"node": ">=\([0-9]*\)\..*/\1/p' package.json
}
if ! supported_node; then
  if [[ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]]; then
    source "${NVM_DIR:-$HOME/.nvm}/nvm.sh" --no-use
    nvm use --silent || true
  fi
  if ! supported_node && [[ -n "${NODE_BIN:-}" ]]; then
    export PATH="$NODE_BIN:$PATH"
  fi
  if ! supported_node; then
    # Use the latest release of the required major from npm without modifying the project install.
    runtime=$(npm exec --yes --package="node@$(required_major)" -- node -p 'process.execPath') || {
      echo "Install a Node version matching package.json engines before rehearsing." >&2
      exit 1
    }
    export PATH="$(dirname "$runtime"):$PATH"
    supported_node || {
      echo "Node $(node -v) does not match package.json engines (expected the form \">=X.Y.Z <N\")." >&2
      exit 1
    }
  fi
fi
export CF_API_TOKEN="$token"
exec node scripts/rehearse-aws.mjs "$@"
