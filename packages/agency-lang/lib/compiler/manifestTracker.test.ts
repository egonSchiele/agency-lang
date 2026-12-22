import { describe, expect, test } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createManifestTracker, NOOP_TRACKER } from "./manifestTracker.js";
import { loadManifest, MANIFEST_DIR_NAME } from "./buildManifest.js";

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-tracker-"));
  fs.writeFileSync(path.join(dir, "main.agency"), "node main() {\n  return 1\n}\n");
  fs.writeFileSync(path.join(dir, "main.js"), "// out");
  return dir;
}

describe("createManifestTracker policy resolution", () => {
  test("always → NOOP: no reads, no writes, no manifest file", () => {
    const dir = tmp();
    const tracker = createManifestTracker({}, path.join(dir, "main.agency"), "always");
    expect(tracker).toBe(NOOP_TRACKER);
    tracker.record(path.join(dir, "main.agency"), path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: false,
      cacheable: true,
    });
    tracker.flush();
    expect(fs.existsSync(path.join(dir, MANIFEST_DIR_NAME))).toBe(false);
  });

  test("incremental: record + flush round-trips through isFresh and outputFor", () => {
    const dir = tmp();
    const entry = path.join(dir, "main.agency");
    const writer = createManifestTracker({}, entry, "incremental");
    expect(writer.isFresh(entry)).toBe(false); // nothing recorded yet
    writer.record(entry, path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: false,
      cacheable: true,
    });
    writer.flush();
    const reader = createManifestTracker({}, entry, "incremental");
    expect(reader.isFresh(entry)).toBe(true);
    expect(reader.allFresh([entry])).toBe(true);
    expect(reader.outputFor(entry)).toBe(path.join(dir, "main.js"));
  });

  test("force: reads disabled, writes enabled", () => {
    const dir = tmp();
    const entry = path.join(dir, "main.agency");
    const writer = createManifestTracker({}, entry, "incremental");
    writer.record(entry, path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: false,
      cacheable: true,
    });
    writer.flush();
    const forced = createManifestTracker({}, entry, "force");
    expect(forced.isFresh(entry)).toBe(false);
    forced.record(entry, path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: false,
      cacheable: true,
    });
    forced.flush();
    expect(loadManifest(dir).entries["main.agency"]).toBeDefined();
  });

  test("configKey mismatch across trackers → stale", () => {
    const dir = tmp();
    const entry = path.join(dir, "main.agency");
    const writer = createManifestTracker({}, entry, "incremental");
    writer.record(entry, path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: false,
      cacheable: true,
    });
    writer.flush();
    const other = createManifestTracker({ verbose: true }, entry, "incremental");
    expect(other.isFresh(entry)).toBe(false);
  });

  test("a config with trusted modules is stale when its folder differs", () => {
    const dir = tmp();
    const entry = path.join(dir, "main.agency");
    const config = { sandbox: { trustedModules: [{ source: "src", compiled: "dist" }] } };
    // Both config folders are outside the manifest's folder, where a path
    // from one to the other would spell the machine's folders.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agency-config-one-"));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "agency-config-two-"));
    const writer = createManifestTracker(config, entry, "incremental", outside);
    writer.record(entry, path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: false,
      cacheable: true,
    });
    writer.flush();
    expect(createManifestTracker(config, entry, "incremental", outside).isFresh(entry)).toBe(true);
    expect(createManifestTracker(config, entry, "incremental", elsewhere).isFresh(entry)).toBe(
      false,
    );
    const stored = fs.readFileSync(path.join(dir, MANIFEST_DIR_NAME, "manifest.json"), "utf-8");
    expect(stored).not.toContain(outside);
    expect(stored).not.toContain(path.basename(outside));
    expect(stored).not.toContain(path.basename(dir));
  });

  test("hasPkgImports recorded true → never fresh", () => {
    const dir = tmp();
    const entry = path.join(dir, "main.agency");
    const writer = createManifestTracker({}, entry, "incremental");
    writer.record(entry, path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: true,
      cacheable: true,
    });
    writer.flush();
    const reader = createManifestTracker({}, entry, "incremental");
    expect(reader.isFresh(entry)).toBe(false);
  });

  test("flush without records writes nothing", () => {
    const dir = tmp();
    createManifestTracker({}, path.join(dir, "main.agency"), "incremental").flush();
    expect(fs.existsSync(path.join(dir, MANIFEST_DIR_NAME))).toBe(false);
  });

  test("cacheable:false records but never reads fresh; re-record true recovers", () => {
    const dir = tmp();
    const entry = path.join(dir, "main.agency");
    const w = createManifestTracker({}, entry, "incremental");
    w.record(entry, path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: false,
      cacheable: false,
    });
    w.flush();
    const r1 = createManifestTracker({}, entry, "incremental");
    expect(r1.isFresh(entry)).toBe(false);
    expect(r1.outputFor(entry)).toBe(path.join(dir, "main.js")); // still recorded
    const w2 = createManifestTracker({}, entry, "incremental");
    w2.record(entry, path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: false,
      cacheable: true,
    });
    w2.flush();
    expect(createManifestTracker({}, entry, "incremental").isFresh(entry)).toBe(true);
  });
});

describe("malformed manifest resilience", () => {
  test("outputFor returns null for a non-string outputPath", () => {
    const dir = tmp();
    const entry = path.join(dir, "main.agency");
    const writer = createManifestTracker({}, entry, "incremental");
    writer.record(entry, path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: false,
      cacheable: true,
    });
    writer.flush();
    const file = path.join(dir, MANIFEST_DIR_NAME, "manifest.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    raw.entries["main.agency"].outputPath = 42;
    fs.writeFileSync(file, JSON.stringify(raw));
    const reader = createManifestTracker({}, entry, "incremental");
    expect(reader.outputFor(entry)).toBeNull();
    expect(reader.isFresh(entry)).toBe(false); // shape guard: stale, not a throw
  });

  test("non-array deps is stale, not a crash", () => {
    const dir = tmp();
    const entry = path.join(dir, "main.agency");
    const writer = createManifestTracker({}, entry, "incremental");
    writer.record(entry, path.join(dir, "main.js"), {
      deps: [],
      hasPkgImports: false,
      cacheable: true,
    });
    writer.flush();
    const file = path.join(dir, MANIFEST_DIR_NAME, "manifest.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    raw.entries["main.agency"].deps = "not-an-array";
    fs.writeFileSync(file, JSON.stringify(raw));
    const reader = createManifestTracker({}, entry, "incremental");
    expect(reader.isFresh(entry)).toBe(false);
  });
});

// A module's id is its path from the nearest folder with a root file, and
// compiled output holds the module's id and its deps' ids. So a root file
// added or removed changes the output while every source file, and the
// manifest's own folder, stay as they were.
describe("a root file that changes a module id makes the entry stale", () => {
  const FP = { hasPkgImports: false, cacheable: true };

  function project(files: string[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-tracker-ids-"));
    for (const name of files) {
      const file = path.join(dir, ...name.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, name.endsWith(".json") ? "{}" : `// ${name}`);
    }
    return dir;
  }

  /** Record `main` (which imports `dep`) and `dep`, as one compile does. */
  function recordBoth(main: string, dep: string): void {
    const writer = createManifestTracker({}, main, "incremental");
    writer.record(dep, dep.replace(/\.agency$/, ".js"), { ...FP, deps: [] });
    writer.record(main, main.replace(/\.agency$/, ".js"), { ...FP, deps: [dep] });
    writer.flush();
  }

  test("an agency.json added in a subfolder: the modules under it and their dependents", () => {
    const dir = project(["agency.json", "main.agency", "main.js", "sub/dep.agency", "sub/dep.js"]);
    const main = path.join(dir, "main.agency");
    const dep = path.join(dir, "sub", "dep.agency");
    recordBoth(main, dep);
    const before = createManifestTracker({}, main, "incremental");
    expect(before.isFresh(main)).toBe(true);
    expect(before.isFresh(dep)).toBe(true);

    fs.writeFileSync(path.join(dir, "sub", "agency.json"), "{}"); // dep: "sub/dep.agency" → "dep.agency"
    const after = createManifestTracker({}, main, "incremental");
    expect(after.isFresh(dep)).toBe(false);
    expect(after.isFresh(main)).toBe(false);
  });

  test("a root file added above a dep outside the entry's root: the dep and the entry", () => {
    const dir = project([
      "app/agency.json",
      "app/main.agency",
      "app/main.js",
      "shared/lib/dep.agency",
      "shared/lib/dep.js",
    ]);
    const main = path.join(dir, "app", "main.agency");
    const dep = path.join(dir, "shared", "lib", "dep.agency");
    recordBoth(main, dep);
    expect(createManifestTracker({}, main, "incremental").isFresh(main)).toBe(true);

    fs.writeFileSync(path.join(dir, "shared", "package.json"), "{}"); // dep: "dep.agency" → "lib/dep.agency"
    const after = createManifestTracker({}, main, "incremental");
    expect(after.isFresh(dep)).toBe(false);
    expect(after.isFresh(main)).toBe(false);
  });

  test("a package.json added to a project with no agency.json, where the manifest does not move", () => {
    const dir = project(["main.agency", "main.js", "lib/dep.agency", "lib/dep.js"]);
    const main = path.join(dir, "main.agency");
    const dep = path.join(dir, "lib", "dep.agency");
    recordBoth(main, dep);
    expect(createManifestTracker({}, main, "incremental").isFresh(main)).toBe(true);

    fs.writeFileSync(path.join(dir, "package.json"), "{}"); // dep: "dep.agency" → "lib/dep.agency"
    const after = createManifestTracker({}, main, "incremental");
    expect(after.isFresh(dep)).toBe(false);
    // main's own id is still "main.agency". It is stale because its output
    // names the dep's id.
    expect(after.isFresh(main)).toBe(false);
  });

  test("removing the root file again makes the entries fresh", () => {
    const dir = project(["main.agency", "main.js", "lib/dep.agency", "lib/dep.js"]);
    const main = path.join(dir, "main.agency");
    recordBoth(main, path.join(dir, "lib", "dep.agency"));
    fs.writeFileSync(path.join(dir, "package.json"), "{}");
    expect(createManifestTracker({}, main, "incremental").isFresh(main)).toBe(false);
    fs.unlinkSync(path.join(dir, "package.json"));
    expect(createManifestTracker({}, main, "incremental").isFresh(main)).toBe(true);
  });
});
