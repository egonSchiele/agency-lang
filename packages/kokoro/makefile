.PHONY: all publish

all:
	pnpm run build

# Ships exactly the tarball it checked. See "Publishing a package" in
# packages/agency-lang/docs/dev/stdlib/published-packages.md.
#   make publish NPM_PUBLISH_FLAGS=--dry-run    runs it all without publishing
NPM_PUBLISH_FLAGS ?=

publish:
	pnpm exec tsc
	git diff --exit-code -- index.js
	rm -f *.tgz
	pnpm pack
	node ../agency-lang/scripts/check-published-packages.mjs \
	  --agency-lang $$(npm view agency-lang version) --package $$(ls *.tgz)
	npm publish $$(ls *.tgz) --access public $(NPM_PUBLISH_FLAGS)
	rm -f *.tgz
