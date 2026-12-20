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

kokoro, lora, mcp, whisper-local and tesseract-local publish with
`make publish`, a target each of their makefiles includes from
`packages/publish.mk`. It runs `packages/publish.sh`:

1. It refuses a package folder with uncommitted changes, untracked files
   included, since what ships is packed from the working tree.
   `index.js` is the exception: step 4 replaces it.
2. `tsc` rebuilds `dist/`, which is gitignored. lora 0.0.1 shipped a stale
   one.
3. `pnpm pack` makes the tarball, which is then unpacked in a temp folder.
4. `index.js` there is compiled again by the **oldest** agency-lang the
   peer range allows, and the folder is packed again. The peer range must
   be `>=X.Y.Z`; that version's compiler is installed in a temp folder
   with `npm install --ignore-scripts`, because this runs where the npm
   publish token is.
5. The check loads that tarball against the oldest version and against the
   latest release.
6. `npm publish <tarball>` ships it. A tarball runs no lifecycle scripts,
   so what ships is byte for byte what was checked.

`make publish NPM_PUBLISH_FLAGS=--dry-run` does all of it without the
upload.

**Why the oldest version compiles `index.js`.** Compiled code imports
helpers from agency-lang's standard library, and a newer compiler can
emit an import an older runtime doesn't have. lora 0.0.2 was nearly
published with an `index.js` compiled on main after #1619, which imports
`_invokeOffered`; on 0.52.1 it failed with:

```
SyntaxError: The requested module 'agency-lang/stdlib/index.js' does not provide an export named '_invokeOffered'
```

The same happens with any compiler newer than the range's floor, release
or not. A range of `>=0.52.1` promises 0.52.1 and everything after it, so
0.52.1's compiler builds what ships, and the check shows that the result
also loads on the latest release.

The committed `index.js` is for this repo: `make` compiles it with this
checkout's compiler, and nothing published uses it.

**When the check fails at the floor,** the range claims more than the
package can do. Raise the floor to the oldest release it loads with.
tesseract-local's range said `>=0.18.2`, but its `dist/` imports
`agency-lang/host-lib/node/nodeFiles.js`, which 0.18.2 doesn't export; its
floor is now 0.52.1. A package that needs an unreleased agency-lang can't
be published until that release is out.

To publish: bump the version (and the peer range, if the package now needs
a newer agency-lang), merge, then run `make publish` from an up-to-date
main after `pnpm install`.

Each of these packages also has `"prepublishOnly": "tsc"`, for anyone who
publishes from the folder instead. That builds `dist/` and ships the
committed `index.js` as it is, which skips step 4; use `make publish`.
