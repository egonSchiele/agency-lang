# The publish target for the packages that ship a built dist/ next to a
# committed index.js. Each one's makefile includes this file. It publishes
# exactly the tarball it checked; see "Publishing a package" in
# agency-lang/docs/dev/stdlib/published-packages.md.
#
#   make publish                                 build, check, publish
#   make publish NPM_PUBLISH_FLAGS=--dry-run     all of it, without the upload

NPM_PUBLISH_FLAGS ?=

.PHONY: publish

publish:
	# Rebuild dist/, which is gitignored. Only tsc: index.js is not recompiled.
	pnpm exec tsc
	# Refuse an index.js that differs from the commit, staged or not, such as
	# one a test run rewrote.
	git diff --exit-code HEAD -- index.js
	rm -f *.tgz
	pnpm pack
	node ../agency-lang/scripts/check-published-packages.mjs \
	  --agency-lang $$(npm view agency-lang version) --package $$(ls *.tgz)
	npm publish $$(ls *.tgz) --access public $(NPM_PUBLISH_FLAGS)
	rm -f *.tgz
