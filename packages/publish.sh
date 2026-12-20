#!/usr/bin/env bash
# Publishes the package in the current directory: kokoro, lora, mcp,
# whisper-local or tesseract-local. Run it through `make publish`, which
# passes NPM_PUBLISH_FLAGS (such as --dry-run) on to `npm publish`.
#
# The tarball's index.js is compiled by the oldest agency-lang the peer
# range allows, not by this checkout: code compiled by a newer compiler can
# import what an older runtime doesn't have, and the range promises every
# release from its floor on. The tarball is then loaded against the floor
# and against the latest release. See "Publishing a package" in
# agency-lang/docs/dev/stdlib/published-packages.md.
set -euo pipefail

packages=$(cd "$(dirname "$0")" && pwd)

# What ships is packed from the working tree, so it must be the commit.
# index.js is left out: the tarball's is compiled below, and kokoro's
# tests rewrite the committed one.
if [ -n "$(git status --porcelain -- . ':!index.js')" ]; then
  echo "Refusing to publish: this package has uncommitted changes." >&2
  git status --short -- . ':!index.js' >&2
  exit 1
fi

# ">=0.52.1" -> "0.52.1". Any other kind of range is refused, since it
# has no single oldest version to compile with.
floor=$(node -p '
  const range = require("./package.json").peerDependencies?.["agency-lang"] ?? "";
  const match = /^>=(\d+\.\d+\.\d+)$/.exec(range);
  if (!match) {
    throw new Error(`the agency-lang peer range must be ">=X.Y.Z", not ${JSON.stringify(range)}`);
  }
  match[1];
')
latest=$(npm view agency-lang version)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

# dist/ is gitignored, so build it fresh.
pnpm exec tsc
# pnpm pack applies the package's "files" list and rewrites workspace:
# versions. Unpacked, it has the dist/ that index.agency imports.
pnpm pack --pack-destination "$stage" > /dev/null
tar -xzf "$stage"/*.tgz -C "$stage"
rm "$stage"/*.tgz

# The floor's compiler, installed the way the check installs packages:
# exact version, no install scripts. This runs where the npm publish
# token is, so nothing it downloads gets to run a script.
echo "Compiling index.js with agency-lang $floor"
mkdir "$stage/compiler"
(
  cd "$stage/compiler"
  echo '{ "private": true }' > package.json
  npm install --ignore-scripts --no-audit --no-fund --loglevel=error "agency-lang@$floor"
)
(
  cd "$stage/package"
  rm -f index.js
  "$stage/compiler/node_modules/.bin/agency" compile --force index.agency > /dev/null
  test -f index.js
  # The compiler's build manifest is not part of the package.
  rm -rf .agency-build
  npm pack --ignore-scripts --pack-destination "$stage" > /dev/null
)
tarball=$(ls "$stage"/*.tgz)

check() {
  node "$packages/agency-lang/scripts/check-published-packages.mjs" \
    --agency-lang "$1" --package "$tarball"
}
check "$floor"
if [ "$latest" != "$floor" ]; then
  check "$latest"
fi
# A tarball runs no lifecycle scripts, so what ships is what was checked.
npm publish "$tarball" --access public "$@"
