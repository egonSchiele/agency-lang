import { writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";

/**
 * Collects step-coverage hits during Agency execution.
 *
 * Hits are keyed by `${moduleId}:${scopeName}` -> { stepPath: true }.
 *
 * `moduleId` is the source file's path from its module root (see
 * `moduleIdFor` in `lib/config/moduleId.ts`).
 *
 * Two known gaps, both because an id is a path from the module's own root:
 *
 * - Two files under separate roots can share an id, such as
 *   `packages/a/index.agency` and `packages/b/index.agency`. A report over
 *   both counts a hit in one file's scope for the other file's scope of the
 *   same name too.
 * - `isExternalModule` below was meant to drop hits from installed
 *   packages. An installed package has a `package.json`, so its ids are
 *   paths from its own folder and never contain `node_modules`, and the
 *   filter does not match them.
 *
 * Keying hits by the module's absolute source path would close both.
 */
export class CoverageCollector {
  private hits: Record<string, Record<string, true>> = {};

  hit(moduleId: string, scopeName: string, stepPath: string): void {
    if (isExternalModule(moduleId)) return;
    const scopeKey = `${moduleId}:${scopeName}`;
    if (!this.hits[scopeKey]) this.hits[scopeKey] = {};
    this.hits[scopeKey][stepPath] = true;
  }

  getHits(): Record<string, Record<string, true>> {
    return this.hits;
  }

  write(outDir: string): void {
    mkdirSync(outDir, { recursive: true });
    const filename = `cov-${process.pid}-${randomUUID()}.json`;
    writeFileSync(join(outDir, filename), JSON.stringify(this.hits));
  }
}

function isExternalModule(moduleId: string): boolean {
  // Normalize Windows backslashes so the check works cross-platform.
  const normalized = moduleId.replace(/\\/g, "/");
  return normalized.includes("/node_modules/") || normalized.startsWith("node_modules/");
}
