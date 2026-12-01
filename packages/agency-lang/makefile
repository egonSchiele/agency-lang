.PHONY: all ci test stdlib agents generated-data doc diagnostics-docs packages-doc refresh-action-pins build clean publish compile-agency compile-agency-code slow-steps stdlib-docs examples eval-image

# Resolve tsc/tsc-alias from the workspace, not from whatever happens to
# be global. Historically `make build` was only ever reached via
# `pnpm run build`, which put node_modules/.bin on PATH; `all` now invokes
# it directly ($(MAKE) build), so the Makefile must point at the tools
# itself. Explicit paths (not a PATH export) because Apple's GNU make 3.81
# does not reliably apply an exported PATH to its exec fast path. Also
# pins tool versions to the repo lockfile.
TSC := ./node_modules/.bin/tsc
TSC_ALIAS := ./node_modules/.bin/tsc-alias

# The bundled agent dirs. Adding an agent = add it here, nowhere else.
AGENT_DIRS := review policy agency-agent eval optimize
AGENT_PATHS := $(addprefix dist/lib/agents/,$(AGENT_DIRS))

# Sync-style staging (scripts/stage-agents.mjs): copies sources over,
# deletes orphans (a removed foo.agency takes its foo.js), and never
# deletes a compiled output whose source survives — the old rm -rf
# recipe wiped every compiled agent .js and made incremental agent
# skips impossible.
define stage-agent-sources
	node ./scripts/stage-agents.mjs lib/agents dist/lib/agents
endef

# Stage the doc markdown into the stdlib so std::skills::docsSkill can
# serve it (resolved via getStdlibDir, which works in dev and npm
# installs). rm before cp -r: copying onto an existing dir NESTS
# (guide/guide) — that artifact exists in pre-Stage-C tarballs; these
# copies must be idempotent.
define stage-stdlib-docs
	mkdir -p stdlib/docs
	rm -rf stdlib/docs/guide stdlib/docs/cli stdlib/docs/diagnostics stdlib/docs/stdlib stdlib/docs/agent
	cp -r docs/site/agent stdlib/docs/agent
	cp -r docs/site/guide stdlib/docs/guide
	cp -r docs/site/cli stdlib/docs/cli
	cp -r docs/site/diagnostics stdlib/docs/diagnostics
	cp -r docs/site/stdlib stdlib/docs/stdlib
	rm -f stdlib/docs/stdlib/.agency-doc*
endef

all:
	pnpm run templates && $(MAKE) build && $(MAKE) generated-data && $(MAKE) diagnostics-docs && $(MAKE) -j3 slow-steps && $(MAKE) stdlib-docs

# The three slowest steps of `all`. None of them reads a file another one
# writes, so `all` runs them at the same time, and their output lines
# interleave.
slow-steps: compile-agency-code doc examples

# Copy the doc pages into the stdlib. `all` runs this after `doc`, so the
# copy has the pages `doc` just wrote, not the ones from the last build.
stdlib-docs:
	$(stage-stdlib-docs)

# What CI test jobs need: `all` without `doc` and `examples`, which only
# regenerate tracked pages under docs/site/ and take about 20s on a CI
# machine. Tests read the tracked pages. The node-build job still runs
# the full `make`, so a doc generator failure still fails CI.
ci:
	pnpm run templates && $(MAKE) build && $(MAKE) generated-data && $(MAKE) diagnostics-docs && $(MAKE) compile-agency

# Build the dist/ tree. Invoked by `pnpm run build`. Kept here (rather
# than as a chain in package.json) so the steps remain readable and easy
# to extend without inflating the package.json scripts section.
#
# Incremental: dist/ is NOT wiped here (use `make clean` for a full
# reset; publish always goes through clean). Because the buildinfo lives
# OUTSIDE dist/ (it must not ship in the tarball), dist and its
# incremental state no longer share a lifetime: if dist/ was deleted by
# hand but the buildinfo survived, tsc would consider everything
# up-to-date, emit nothing, and leave an empty dist. The recipe's first
# line drops the stale buildinfo in that case. It keys on dist/lib as a
# heuristic for "dist meaningfully exists" — a PARTIAL hand-deletion that
# leaves dist/lib (e.g. rm -rf dist/scripts) is not covered; `make clean`
# is the recovery for any surgically damaged dist.
#
# The .mjs copies are wipe-then-copy so an .mjs deleted from lib/ cannot
# linger (and later ship) in dist. The wipe targets *.mjs ONLY: these
# dist dirs also hold tsc-emitted .js/.d.ts, which incremental tsc would
# NOT re-emit if deleted behind its back.
build:
	@if [ ! -d dist/lib ]; then rm -f .agency-build/tsc.tsbuildinfo; fi
	node ./scripts/generate-version.mjs
	$(TSC)
	# Vendored commander and the runShim .mjs files must be in dist BEFORE
	# tsc-alias runs: tsc-alias only rewrites an @/ alias whose target exists
	# on disk, so on a clean build the "@/vendor/..." and
	# "@/cli/runShim/..." imports would otherwise ship unrewritten and fail at
	# runtime with ERR_MODULE_NOT_FOUND. Incremental builds mask this (the
	# previous build's copy is still there), which is how it escaped locally.
	mkdir -p dist/lib/vendor/commander
	rm -f dist/lib/vendor/commander/*.js dist/lib/vendor/commander/*.d.ts
	cp lib/vendor/commander/*.js dist/lib/vendor/commander/
	cp lib/vendor/commander/index.d.ts dist/lib/vendor/commander/
	cp lib/vendor/commander/LICENSE dist/lib/vendor/commander/
	cp lib/vendor/commander/MODIFICATIONS.md dist/lib/vendor/commander/
	mkdir -p dist/lib/cli/runShim
	rm -f dist/lib/cli/runShim/*.mjs
	cp lib/cli/runShim/*.mjs dist/lib/cli/runShim/
	$(TSC_ALIAS)
	cp lib/cli/mlxChatServer.py dist/lib/cli/mlxChatServer.py
	cp lib/cli/llamaServerWrapper.mjs dist/lib/cli/llamaServerWrapper.mjs
	cp lib/cli/mlxEmbedServer.py dist/lib/cli/mlxEmbedServer.py
	cp lib/cli/localServerCommon.py dist/lib/cli/localServerCommon.py
	cp lib/cli/mlxSpeechServer.py dist/lib/cli/mlxSpeechServer.py
	cp lib/cli/mlxSpeechRules.py dist/lib/cli/mlxSpeechRules.py
	cp lib/cli/diffusersImageServer.py dist/lib/cli/diffusersImageServer.py
	cp lib/cli/diffusersImageRules.py dist/lib/cli/diffusersImageRules.py
	cp lib/cli/visionServer.py dist/lib/cli/visionServer.py
	cp lib/cli/mlxVlmServer.py dist/lib/cli/mlxVlmServer.py
	cp lib/cli/visionRules.py dist/lib/cli/visionRules.py
	cp lib/cli/imageTools.py dist/lib/cli/imageTools.py
	cp lib/cli/imageToolsRules.py dist/lib/cli/imageToolsRules.py
	rm -rf dist/lib/stdlib/providers
	cp lib/stdlib/mcpBridge.mjs dist/lib/stdlib/mcpBridge.mjs
	cp lib/stdlib/visionOcr.jxa dist/lib/stdlib/visionOcr.jxa

# Full reset: compiled TS, incremental scratch state, and the gitignored
# stdlib .js siblings. Both dist/ AND stdlib/**/*.js ship in the npm
# tarball, so publish MUST come through here to guarantee no orphaned
# output (from a deleted/renamed source) can ship. Safe: stdlib contains
# no .ts and no tracked/.mjs .js — every stdlib .js is agency-generated.
clean:
	rm -rf dist/ .agency-build/
	find stdlib -name '*.js' -type f -delete

# ONE compiler process for stdlib + all agent dirs: node boot and the
# compiler import are paid once, and the process-wide parse cache means
# the stdlib prelude (imported by every one of the 94 files) is parsed
# once instead of once per invocation. This is the load-bearing lever for
# the Stage C warm-make target.
compile-agency-code:
	$(stage-agent-sources)
	node ./dist/scripts/agency.js compile stdlib/ $(AGENT_PATHS)

compile-agency: compile-agency-code
	$(stage-stdlib-docs)

# Two TypeScript data files made from the stdlib, so the runtime reads
# nothing from disk for them: the built-in effect sets, and every std::
# module with the functions it exports. Both scripts need dist/, so this
# runs after build; when a file changed, build again so dist/ carries it.
generated-data:
	@set -e; \
	before=$$(cat lib/runtime/effectSets.data.ts lib/stdlib/stdlibModules.data.ts 2>/dev/null | cksum); \
	node ./scripts/generate-effect-sets.mjs; \
	node ./scripts/generate-stdlib-modules.mjs; \
	after=$$(cat lib/runtime/effectSets.data.ts lib/stdlib/stdlibModules.data.ts | cksum); \
	if [ "$$before" != "$$after" ]; then $(MAKE) build; fi

# Selective-use aliases (same recipes, one root set each).
stdlib:
	node ./dist/scripts/agency.js compile stdlib/
	$(stage-stdlib-docs)

agents:
	$(stage-agent-sources)
	node ./dist/scripts/agency.js compile $(AGENT_PATHS)
	$(stage-stdlib-docs)

test:
	pnpm run test

# Publish = clean rebuild, no tests (CI gates merges; publishing is not a
# test run — deliberate). Note `make all` regenerates docs/site/stdlib/,
# so publish can leave tracked doc files modified in the working tree.
publish:
	$(MAKE) clean
	$(MAKE) all
	pnpm publish --no-git-checks

fixtures:
	pnpm run templates && pnpm run build
	node dist/scripts/regenerate-fixtures.js

# The doc command owns its output directory: a per-page cache in
# docs/site/stdlib/.agency-doc.json decides freshness, repairs deleted or
# hand-edited pages, and deletes orphans. No wipe, no outer stamp.
doc:
	node ./dist/scripts/agency.js doc stdlib -o docs/site/stdlib/

examples:
	pnpm run agency literate weave examples/ -o docs/site/examples/ --lang ts --base-url https://github.com/egonSchiele/agency-lang/blob/main/packages/agency-lang/examples/

# Regenerate docs/site/diagnostics/ from the diagnostics registry. Cheap
# (one node invocation), so no stamp. Must run BEFORE compile-agency stages
# docs into stdlib/, so `all` sequences it right after build.
diagnostics-docs:
	node ./dist/scripts/generateDiagnosticsDocs.js docs/site/diagnostics/

# Documentable packages: each has an index.agency that `agency doc` reads.
# (brave-search / tui / examples have no library source, so they're skipped.)
DOC_PACKAGES = web-fetch mcp email github whisper-local kokoro tesseract-local lora

packages-doc:
	@for pkg in $(DOC_PACKAGES); do \
	  echo "Generating docs for $$pkg..."; \
	  pnpm run agency doc ../$$pkg -o docs/site/packages/$$pkg/ --ignore tests --base-url https://github.com/egonSchiele/agency-lang/blob/main/packages/$$pkg/ || exit 1; \
	done

test-log:
	rm -f test-output
	pnpm run test:agency | tee test-output

# Print the current SHAs for the actions used by `agency schedule add --backend github`.
# Manually paste into lib/cli/schedule/backends/pinnedActions.ts.
#
# IMPORTANT: the tags below MUST stay in sync with the `tag:` values in
# pinnedActions.ts. They reference *exact* tags (not moving major-version
# aliases like `v4` or `v1`) so that the SHA we print is for the same
# version the workflow file says it pins. To bump a version, edit both
# this list and pinnedActions.ts in the same commit.
refresh-action-pins:
	@echo "Look up these SHAs and update lib/cli/schedule/backends/pinnedActions.ts by hand:"
	@for spec in actions/checkout@v4.3.1 egonSchiele/run-agency-action@v1.2.0; do \
	  repo=$${spec%@*}; tag=$${spec#*@}; \
	  ref_obj=$$(gh api repos/$$repo/git/ref/tags/$$tag --jq '.object'); \
	  type=$$(echo "$$ref_obj" | jq -r '.type'); \
	  sha=$$(echo "$$ref_obj" | jq -r '.sha'); \
	  if [ "$$type" = "tag" ]; then \
	    sha=$$(gh api repos/$$repo/git/tags/$$sha --jq '.object.sha'); \
	  fi; \
	  printf "  %-40s %s  # %s\n" "$$repo" "$$sha" "$$tag"; \
	done

# The Docker image the agency-agent eval suite runs the agent in
# (evals/agency-agent/docker/Dockerfile). Packs the working tree so the
# image carries the code you have. Rerun after changing lib/ or stdlib/.
eval-image:
	$(MAKE) all
	rm -rf .agency-build/eval-image && mkdir -p .agency-build/eval-image
	cp evals/agency-agent/docker/Dockerfile .agency-build/eval-image/
	npm pack --pack-destination .agency-build/eval-image >/dev/null
	mv .agency-build/eval-image/agency-lang-*.tgz .agency-build/eval-image/agency-lang.tgz
	docker build -t agency-eval .agency-build/eval-image
