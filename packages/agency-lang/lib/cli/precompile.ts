/**
 * Precompile pass for the Agency test runner — a thin adapter over
 * BuildSession.compileGroups.
 *
 * Historically each test CASE recompiled its `.agency` source (and the
 * source's whole import tree) via `executeNodeAsync` → `compile()` — with
 * `-p 12` interleaving entries, the per-session closure cache thrashed and
 * CI ran ~1750 compiles for ~870 unique files. This pass compiles every
 * unique source exactly once, up front; the runner then executes test cases
 * with `preferCompiled: true`, which reuses the sibling `.js`.
 *
 * What lives HERE is only what is test-runner-specific: mapping `.test.json`
 * files to sibling sources, honoring file-level skip/skipOnCI, and merging a
 * dir-local `agency.json` over the base config. The config grouping
 * contract, the cross-config single-slot assert, and the per-group compile
 * loop live in lib/compiler/buildSession.ts.
 */
import fs from "fs";
import path from "path";
import { AgencyConfig } from "../config/config.js";
import { hasProjectConfig } from "../config/target.js";
import { mergeFixture } from "./commands.js";
import {
  createBuildSession,
  type CompileFailures,
  type CompileGroup,
} from "../compiler/buildSession.js";
import { parseTestFileFull, resolveSourceFile, type FullTestFile } from "../testFormat/schema.js";

const BASE_GROUP_LABEL = "<base config>";

// Back-compat name for existing importers (precompile.test.ts).
export type { CompileGroup as PrecompileGroup };

// Two kinds of .test.json are not precompiled, both because their source
// may intentionally not compile:
//   - `skip: true` (or `skipOnCI: true` under CI, or a `skipUnlessPlatform`
//     that names another OS), mirroring runTestFile.
//   - `expectedCompileError`, whose whole point is a source that fails;
//     runTestFile compiles it in a child process instead. Presence, not
//     type: a wrongly-typed value must still keep the broken source out
//     of this pass — the runner validates the type and fails just that
//     fixture.
// Malformed .test.json is treated as live; the runner will surface the
// real error.
// Parsed through the shared owner so this pass and the runner agree on
// every field — including which source file a json declares.
function readTestFile(testJsonFile: string): FullTestFile | null {
  try {
    return parseTestFileFull(fs.readFileSync(testJsonFile, "utf-8"), testJsonFile);
  } catch {
    return null;
  }
}

function isExcludedFromPrecompile(testJsonFile: string, tests: FullTestFile | null): boolean {
  if (tests !== null) {
    return (
      tests.skip === true ||
      (tests.skipOnCI === true && !!process.env.CI) ||
      (typeof tests.skipUnlessPlatform === "string" &&
        tests.skipUnlessPlatform !== process.platform) ||
      tests.expectedCompileError !== undefined
    );
  }
  // The strict parser rejected the file. PRESENCE of expectedCompileError —
  // even wrongly typed — must still keep its (deliberately broken) source
  // out of this pass, since the runner reports the type error instead. Same
  // rule for the skip flags.
  try {
    const raw = JSON.parse(fs.readFileSync(testJsonFile, "utf-8"));
    return (
      raw.skip === true ||
      (raw.skipOnCI === true && !!process.env.CI) ||
      (typeof raw.skipUnlessPlatform === "string" && raw.skipUnlessPlatform !== process.platform) ||
      raw.expectedCompileError !== undefined
    );
  } catch {
    return false;
  }
}

export function groupTestSources(
  baseConfig: AgencyConfig,
  testJsonFiles: string[],
  baseConfigDir?: string,
): CompileGroup[] {
  // Null-prototype: keyed by dir paths (see lib/optimize/registry.ts for the
  // house pattern on string-keyed registries).
  const groups: Record<string, CompileGroup> = Object.create(null);
  for (const testJsonFile of testJsonFiles) {
    const tests = readTestFile(testJsonFile);
    // Malformed .test.json stays live; the runner surfaces the real error.
    const sourceFile = path.resolve(
      path.dirname(testJsonFile),
      resolveSourceFile(tests?.sourceFile, testJsonFile),
    );
    if (!fs.existsSync(sourceFile)) continue;
    if (isExcludedFromPrecompile(testJsonFile, tests)) continue;

    // Config is anchored at the .test.json, not the declared source: the
    // runner merges the config files beside the test file (runTestFile in
    // lib/cli/test.ts), and the compiled JS must come from that same config.
    const dir = path.dirname(path.resolve(testJsonFile));
    const label = hasProjectConfig(dir) ? dir : BASE_GROUP_LABEL;
    if (groups[label] === undefined) {
      const merged = mergeFixture(baseConfig, baseConfigDir, dir);
      // The runner reads the same config and reports the error.
      if (!merged.ok) continue;
      groups[label] = { label, config: merged.config, configDir: merged.configDir, files: [] };
    }
    const group = groups[label];
    if (!group.files.includes(sourceFile)) group.files.push(sourceFile);
  }
  return Object.values(groups);
}

/** Compile every test source once. Returns the ones that failed. */
export function precompileTestSources(
  baseConfig: AgencyConfig,
  testJsonFiles: string[],
  options?: { quiet?: boolean; configDir?: string },
): CompileFailures {
  const groups = groupTestSources(baseConfig, testJsonFiles, options?.configDir);
  // Fresh session per precompile — a declared delta from the old shared
  // module globals: the default session no longer inherits precompile's
  // last-group closure/dedupe state. Safe because test cases run with
  // `preferCompiled: true` and never re-enter compile(); the old inherited
  // state was itself a latent staleness hazard.
  return createBuildSession().compileGroups(groups, {
    quiet: options?.quiet,
    allowTestImports: true,
  });
}
