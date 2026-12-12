#!/usr/bin/env bash
#
# Submit the version in manifest.json at origin/main to addons.mozilla.org
# (listed channel). Mozilla reviews it before it reaches users; this script
# only submits.
#
# Credentials file (mode 600), from https://addons.mozilla.org/developers/addon/api/key/:
#   ${XDG_CONFIG_HOME:-$HOME/.config}/yt-search-amo-credentials
#     WEB_EXT_API_KEY=user:...
#     WEB_EXT_API_SECRET=...

set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_DIR"

CREDENTIALS_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/yt-search-amo-credentials"
if [ ! -r "$CREDENTIALS_FILE" ]; then
  echo "Error: credentials file not found: $CREDENTIALS_FILE" >&2
  exit 1
fi

# Prints the value of a KEY=VALUE line, or nothing unless the key occurs
# exactly once. Tolerates CRLF line endings and trailing whitespace.
read_credential() {
  awk -v key="$1" '
    index($0, key "=") == 1 {
      value = substr($0, length(key) + 2)
      sub(/[ \t\r]+$/, "", value)
      count++
    }
    END { if (count == 1) print value }
  ' "$CREDENTIALS_FILE"
}
unset API_KEY API_SECRET  # drop an export attribute inherited from the caller
API_KEY="$(read_credential WEB_EXT_API_KEY)"
API_SECRET="$(read_credential WEB_EXT_API_SECRET)"
if [ -z "$API_KEY" ] || [ -z "$API_SECRET" ]; then
  echo "Error: $CREDENTIALS_FILE must set WEB_EXT_API_KEY and WEB_EXT_API_SECRET exactly once each" >&2
  exit 1
fi

git fetch -q origin "+refs/heads/main:refs/remotes/origin/main"
RELEASE_SHA="$(git rev-parse refs/remotes/origin/main)"
if [ "$(git rev-parse HEAD)" != "$RELEASE_SHA" ]; then
  echo "Error: check out the latest origin/main ($(git rev-parse --short "$RELEASE_SHA")) to release" >&2
  exit 1
fi

# web-ext packages every file in the source dir that webExt.ignoreFiles
# doesn't exclude, git-ignored ones included, so build from an export of the
# release commit rather than the working tree.
EXPORT_DIR="$(mktemp -d)"
trap 'rm -rf "$EXPORT_DIR"' EXIT
git archive "$RELEASE_SHA" | tar -x -C "$EXPORT_DIR"
VERSION="$(node -p "require(process.argv[1]).version" "$EXPORT_DIR/manifest.json")"

if ! read -r -p "Submit version $VERSION ($(git rev-parse --short "$RELEASE_SHA")) to addons.mozilla.org? [y/N] " answer \
  || [[ "$answer" != [yY] ]]; then
  echo "Aborted."
  exit 1
fi

# web-ext also takes options from WEB_EXT_* variables and from config files in
# the home directory (e.g. a sourceDir or amoBaseUrl), so clear inherited
# variables, skip config discovery and pin the source dir. The credentials go
# to web-ext only. --approval-timeout=0 returns once the version is submitted
# instead of waiting for Mozilla's review.
for var in $(compgen -e | grep '^WEB_EXT_' || true); do
  unset "$var"
done
WEB_EXT_API_KEY="$API_KEY" WEB_EXT_API_SECRET="$API_SECRET" \
  "$REPO_DIR/node_modules/.bin/web-ext" sign \
  --no-config-discovery \
  --config="$EXPORT_DIR/package.json" \
  --source-dir="$EXPORT_DIR" \
  --artifacts-dir="$REPO_DIR/web-ext-artifacts" \
  --channel=listed \
  --approval-timeout=0

echo "Submitted $VERSION. Track the review at https://addons.mozilla.org/developers/addons"
