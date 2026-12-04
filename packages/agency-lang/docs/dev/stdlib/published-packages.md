# Published packages

The packages in `packages/` (kokoro, whisper-local, lora, mcp, ...) are
published to npm, and users install the published copy, not the source in
this repo. A published package keeps working only as long as agency-lang
still has everything it imports. Many of them import more than
`agency-lang/runtime`: `agency-lang/stdlib-lib/*` and `agency-lang/host-lib/*`
are public exports, and a package compiled from `.agency` code imports
whatever the compiler of its day emitted.

That is how kokoro 0.1.1 and lora 0.0.1 broke. Both import
`agency-lang/stdlib-lib/contained.js`. A later change moved `_realTarget` to
`stdlib-lib/fs.js` and deleted `contained.js`, and both packages stopped
loading on 0.52:

```
Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'node_modules/agency-lang/dist/lib/stdlib/contained.js'
```

The source of both packages had been fixed, so building them from source
showed nothing.

## The check

`scripts/check-published-packages.mjs` installs each published package, at
its latest version on npm, in its own temp project next to an agency-lang,
and loads every entry it exports (`@agency-lang/kokoro` and
`@agency-lang/kokoro/index.js`, the file a `pkg::` import loads). Run from
`packages/agency-lang`:

```
node scripts/check-published-packages.mjs                         # this checkout's build (run `make` first)
node scripts/check-published-packages.mjs --agency-lang 0.52.1    # a released version
node scripts/check-published-packages.mjs --agency-lang 0.52.1 --package ../lora/agency-lang-lora-0.0.2.tgz
```

- **Every PR** runs it against the PR's build (the `node-build` job in
  `test.yml`).
- **Daily**, `published-packages.yml` runs it against main and against the
  latest release. Only that run catches a broken package published to npm,
  and a package whose peer range promises a release it doesn't work with.
- **`make publish`** in a package runs it on the tarball about to ship
  (see below).

A package npm has never seen (tesseract-local today) is skipped. A peer
range that leaves out the agency-lang being tested makes npm refuse the
install, and that counts as a failure.

## Breaking a published package

`stdlib-lib/*` and `host-lib/*` are public API for packages. Moving or
deleting a file there, or an export a package uses, breaks every published
version that imports it.

1. **Keep the old path working for a release when you can.** Usually that's
   one line: `contained.js` re-exporting `_realTarget` from `fs.js` would
   have kept kokoro and lora loading. Republish the packages against the
   new path, then remove the shim in a later release.
2. **When a shim can't work, list the package** in
   `scripts/published-packages-known-broken.json`, with the reason:

   ```json
   {
     "@agency-lang/foo@1.0.0": "uses bar(), removed in 0.53. Republish after 0.53 is out."
   }
   ```

   A listed version that fails is reported but doesn't fail the check. The
   entry goes in the PR that breaks the package, so the break is visible in
   review. Republish the package after the release.

An entry is **stale** once its version loads or is no longer the latest.
Remove it right after publishing the fixed version. A stale entry warns on
pull requests, so a publish doesn't turn every open PR red, and fails on
main and in the daily run.

## Publishing a package

kokoro, lora, whisper-local and tesseract-local publish with
`make publish`, which ships exactly the tarball it checked:

```make
publish:
	pnpm exec tsc
	git diff --exit-code -- index.js
	rm -f *.tgz
	pnpm pack
	node ../agency-lang/scripts/check-published-packages.mjs \
	  --agency-lang $$(npm view agency-lang version) --package $$(ls *.tgz)
	npm publish $$(ls *.tgz) --access public $(NPM_PUBLISH_FLAGS)
	rm -f *.tgz
```

- `tsc` rebuilds `dist/`, which is gitignored. lora 0.0.1 shipped a stale
  one. Only `tsc` runs here: `index.js` is not recompiled, so what ships is
  the committed file.
- `git diff --exit-code -- index.js` refuses an `index.js` that differs from
  the committed one, such as one a test run rewrote (kokoro's tests compile
  programs that import `../../index.agency`).
- The check loads the tarball against the latest **released** agency-lang,
  because that's what the peer range promises. A package that needs an
  unreleased agency-lang fails here; publish it after the release.
- `npm publish <tarball>` runs no lifecycle scripts, so what ships is byte
  for byte what was checked.
- `make publish NPM_PUBLISH_FLAGS=--dry-run` runs the whole target without
  publishing.

To publish: bump the version (and the peer range, if the package now needs
a newer agency-lang), rebuild and commit `index.js` with `make`, merge, then
run `make publish` from an up-to-date main after `pnpm install`.

Each of these packages also has `"prepublishOnly": "tsc"`, for anyone who
publishes from the folder instead. It builds `dist/` and leaves `index.js`
alone.
