#!/usr/bin/env bash
#
# Submit the version in manifest.json to addons.mozilla.org (listed channel).
# Mozilla reviews it before it reaches users; this script only submits.
#
# Usage:
#   ./scripts/release-firefox.sh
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
WEB_EXT_API_KEY="$(sed -n 's/^WEB_EXT_API_KEY=//p' "$CREDENTIALS_FILE")"
WEB_EXT_API_SECRET="$(sed -n 's/^WEB_EXT_API_SECRET=//p' "$CREDENTIALS_FILE")"
if [ -z "$WEB_EXT_API_KEY" ] || [ -z "$WEB_EXT_API_SECRET" ]; then
  echo "Error: $CREDENTIALS_FILE must define WEB_EXT_API_KEY and WEB_EXT_API_SECRET" >&2
  exit 1
fi
export WEB_EXT_API_KEY WEB_EXT_API_SECRET

if [ "$(git rev-parse --abbrev-ref HEAD)" != "main" ]; then
  echo "Error: release from main" >&2
  exit 1
fi
git fetch -q origin main
if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
  echo "Error: local main differs from origin/main" >&2
  exit 1
fi

VERSION="$(node -p "require('./manifest.json').version")"
read -r -p "Submit version $VERSION ($(git rev-parse --short HEAD)) to addons.mozilla.org? [y/N] " answer
if [ "$answer" != "y" ] && [ "$answer" != "Y" ]; then
  echo "Aborted."
  exit 1
fi

# web-ext packages every file in the source dir that webExt.ignoreFiles
# doesn't exclude, including git-ignored ones (a local notes/ folder once
# shipped this way). Building from an export of HEAD ships committed files only.
EXPORT_DIR="$(mktemp -d)"
trap 'rm -rf "$EXPORT_DIR"' EXIT
git archive HEAD | tar -x -C "$EXPORT_DIR"

# Run from the export so web-ext reads its webExt config from the exported
# package.json. --approval-timeout=0 returns once the version is submitted
# instead of waiting for Mozilla's review.
cd "$EXPORT_DIR"
"$REPO_DIR/node_modules/.bin/web-ext" sign \
  --channel=listed \
  --approval-timeout=0 \
  --artifacts-dir="$REPO_DIR/web-ext-artifacts"

echo "Submitted $VERSION. Track the review at https://addons.mozilla.org/developers/addons"
