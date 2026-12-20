# The publish target for kokoro, lora, mcp, whisper-local and tesseract-local.
# Each one's makefile includes this file; publish.sh does the work. See
# "Publishing a package" in agency-lang/docs/dev/stdlib/published-packages.md.
#
#   make publish                                 build, check, publish
#   make publish NPM_PUBLISH_FLAGS=--dry-run     all of it, without the upload

NPM_PUBLISH_FLAGS ?=

.PHONY: publish

publish:
	../publish.sh $(NPM_PUBLISH_FLAGS)
