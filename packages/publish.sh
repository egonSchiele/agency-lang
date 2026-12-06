#!/usr/bin/env bash
# Publishes the package in the current directory: kokoro, lora,
# whisper-local or tesseract-local. Run it through `make publish`, which
# passes NPM_PUBLISH_FLAGS (such as --dry-run) on to `npm publish`.
#
# The tarball's index.js is compiled by the latest released agency-lang,
# not by this checkout: a compiler on main can emit imports the release
# doesn't have yet, and the peer range promises the release. See
# "Publishing a package" in agency-lang/docs/dev/stdlib/published-packages.md.
set -euo pipefail

packages=$(cd "$(dirname "$0")" && pwd)
release=$(npm view agency-lang version)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

# dist/ is gitignored, so build it fresh.
pnpm exec tsc
# pnpm pack applies the package's "files" list and rewrites workspace:
# versions. Unpacked, it has the dist/ that index.agency imports.
pnpm pack --pack-destination "$stage" > /dev/null
tar -xzf "$stage"/*.tgz -C "$stage"
rm "$stage"/*.tgz

echo "Compiling index.js with agency-lang $release"
(
  cd "$stage/package"
  rm -f index.js
  npx -y -p "agency-lang@$release" agency compile --force index.agency > /dev/null
  test -f index.js
  # The compiler's build manifest is not part of the package.
  rm -rf .agency-build
  npm pack --ignore-scripts --pack-destination "$stage" > /dev/null
)
tarball=$(ls "$stage"/*.tgz)

node "$packages/agency-lang/scripts/check-published-packages.mjs" \
  --agency-lang "$release" --package "$tarball"
# A tarball runs no lifecycle scripts, so what ships is what was checked.
npm publish "$tarball" --access public "$@"
