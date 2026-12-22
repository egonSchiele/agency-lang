/**
 * The single interpreter of freshness policy: it is resolved HERE, once
 * per operation — call sites in the session are unconditional one-liners,
 * and a no-op tracker absorbs the "always" case so no `freshness === ...`
 * comparison exists outside this factory.
 *
 * Division of labor: the SESSION owns the closure (so it computes deps
 * and hasPkgImports); the TRACKER owns policy, hashing, and storage.
 */
import * as path from "path";
import { AgencyConfig } from "@/config/config.js";
import { getStdlibDir } from "@/importPaths.js";
import { fileURLToPath } from "url";
import {
  computeCompilerStamp,
  computeDepsHash,
  computeStdlibHash,
  computeStdlibNamesHash,
  deriveConfigKey,
  hashFile,
  computeModuleIdsHash,
  isEntryFresh,
  loadManifest,
  manifestDirFor,
  saveManifest,
  stdlibHashFor,
  type BuildManifest,
  type FreshnessContext,
} from "./buildManifest.js";
import type { DependencyFingerprint } from "./depFingerprint.js";

/** The compile pipeline, relative to dist/lib. The build manifest's
 *  compiler stamp covers the modules it imports. */
export const COMPILE_PIPELINE_ENTRY = "compiler/buildSession.js";

/** "incremental" consults and records the manifest; "force" recompiles
 *  everything but rewrites it (--force); "always" is internal
 *  (allowTestImports / --ts / caller-supplied importStrategy) and touches
 *  nothing. */
export type Freshness = "incremental" | "always" | "force";

export type ManifestTracker = {
  /** False unless policy allows reads AND the entry passes isEntryFresh. */
  isFresh(absModule: string): boolean;
  allFresh(absModules: string[]): boolean;
  /** The recorded output path for a module (fast-path return value). */
  outputFor(absModule: string): string | null;
  /** No-op unless policy allows writes. The fingerprint is supplied by the
   *  session (it owns dependency discovery — closure walk for user
   *  modules, dependencyFingerprint for stdlib-resident ones); the tracker
   *  owns hashing and storage. */
  record(
    absModule: string,
    absOutput: string,
    fp: Pick<DependencyFingerprint, "deps" | "hasPkgImports" | "cacheable">,
  ): void;
  /** Persist (atomic). No-op unless something was recorded. */
  flush(): void;
};

export const NOOP_TRACKER: ManifestTracker = {
  isFresh: () => false,
  allFresh: () => false,
  outputFor: () => null,
  record: () => {},
  flush: () => {},
};

class RealManifestTracker implements ManifestTracker {
  private manifest: BuildManifest;
  private ctx: FreshnessContext;
  private dirty = false;

  constructor(
    private manifestDir: string,
    private readsEnabled: boolean,
    configKey: string,
  ) {
    this.manifest = loadManifest(manifestDir);
    // The compiled compiler lives at dist/lib relative to this module
    // (dist/lib/compiler/manifestTracker.js) — works for repo dev and
    // installed packages alike. The stamp covers what buildSession.js, the
    // compile pipeline, imports. KNOWN + load-bearing-consistent: under
    // vitest this module runs from lib/, where buildSession.js does not
    // exist — writer and checker agree on that empty stamp, so tests are
    // sound. Do not "fix" one side of this.
    const distLib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const compilePipeline = path.join(distLib, COMPILE_PIPELINE_ENTRY);
    this.ctx = {
      manifestDir,
      stdlibHash: computeStdlibHash(getStdlibDir()),
      stdlibNamesHash: computeStdlibNamesHash(getStdlibDir()),
      stdlibDir: getStdlibDir(),
      compilerStamp: computeCompilerStamp(distLib, compilePipeline),
      configKey,
      moduleRoots: {},
    };
  }

  isFresh(absModule: string): boolean {
    if (!this.readsEnabled) {
      return false;
    }
    const rel = path.relative(this.manifestDir, absModule);
    // Whole manifest, not one entry: freshness includes dep entries and
    // dep OUTPUTS — a skip never recurses into deps, so a deleted dep .js
    // would otherwise survive the skip and ship a broken import.
    return isEntryFresh(rel, this.manifest, this.ctx);
  }

  allFresh(absModules: string[]): boolean {
    if (absModules.length === 0) {
      return false;
    }
    return absModules.every((m) => this.isFresh(m));
  }

  outputFor(absModule: string): string | null {
    const rel = path.relative(this.manifestDir, absModule);
    const entry = this.manifest.entries[rel];
    // Malformed manifests are recoverable everywhere else; a non-string
    // outputPath (manual edit, older schema) must not throw here either.
    if (!entry || typeof entry.outputPath !== "string") {
      return null;
    }
    return path.join(this.manifestDir, entry.outputPath);
  }

  record(
    absModule: string,
    absOutput: string,
    fp: Pick<DependencyFingerprint, "deps" | "hasPkgImports" | "cacheable">,
  ): void {
    // Relativize, THEN sort, THEN hash in exactly that stored order —
    // isEntryFresh re-hashes the stored list in list order, and sorting
    // absolute paths can differ from sorting relative ones.
    const relDeps = fp.deps.map((d) => path.relative(this.manifestDir, d)).sort();
    const depHashes = relDeps.map((d) => hashFile(path.join(this.manifestDir, d)) ?? "");
    const moduleRel = path.relative(this.manifestDir, absModule);
    this.manifest.entries[moduleRel] = {
      sourceHash: hashFile(absModule) ?? "",
      deps: relDeps,
      depsHash: computeDepsHash(depHashes),
      stdlibHash: stdlibHashFor(absModule, this.ctx),
      hasPkgImports: fp.hasPkgImports,
      cacheable: fp.cacheable,
      configKey: this.ctx.configKey,
      compilerStamp: this.ctx.compilerStamp,
      moduleIdsHash: computeModuleIdsHash(
        this.manifestDir,
        moduleRel,
        relDeps,
        this.ctx.moduleRoots,
      ),
      outputPath: path.relative(this.manifestDir, absOutput),
    };
    this.dirty = true;
  }

  flush(): void {
    if (!this.dirty) {
      return;
    }
    saveManifest(this.manifestDir, this.manifest);
    this.dirty = false;
  }
}

/** Policy is resolved HERE, once:
 *  "always" → the shared NOOP tracker (no state, no IO, isFresh always false)
 *  "force"  → real tracker with reads disabled, writes on
 *  "incremental" → real tracker, reads + writes on.
 *  The tracker derives the config key itself — it owns every other piece
 *  of freshness identity, and a caller-supplied key could mismatch the
 *  config.
 *
 *  Perf note: each real tracker recomputes computeStdlibHash + the
 *  compiler stamp + loadManifest; the warm-make path constructs one per
 *  CLI input (~6). Fine today (warm make 2.5s) — if this ever regresses,
 *  memoize PER SESSION, not module-level (watch mode can outlive a stdlib
 *  edit). */
export function createManifestTracker(
  config: AgencyConfig,
  entryFile: string,
  freshness: Freshness,
  configDir?: string,
): ManifestTracker {
  if (freshness === "always") {
    return NOOP_TRACKER;
  }
  const manifestDir = manifestDirFor(entryFile);
  return new RealManifestTracker(
    manifestDir,
    freshness === "incremental",
    manifestConfigKey(config, manifestDir, configDir),
  );
}

/** The config's identity in the manifest. Compiled output also depends on
 *  the folder a `sandbox.trustedModules` path is read against, so a config
 *  with that list adds the folder, as a path from the manifest's folder. */
function manifestConfigKey(
  config: AgencyConfig,
  manifestDir: string,
  configDir: string | undefined,
): string {
  const key = deriveConfigKey(config);
  const hasTrustedModules = (config.sandbox?.trustedModules ?? []).length > 0;
  if (!hasTrustedModules || configDir === undefined) {
    return key;
  }
  return `${key}\n${path.relative(manifestDir, configDir)}`;
}
