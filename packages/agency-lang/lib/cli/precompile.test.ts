import { describe, expect, test } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { groupTestSources, precompileTestSources } from "./precompile.js";

const TRIVIAL = 'node main() {\n  return "ok"\n}\n';
const HELPER = 'export def helper(): string {\n  return "shared"\n}\n';
const IMPORTS_HELPER =
  'import { helper } from "../shared/helper.agency"\n\nnode main() {\n  return helper()\n}\n';

// Lay out a temp tree of test dirs. Spec: { "dirName": { files..., } }
function writeTree(spec: Record<string, Record<string, string>>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agency-precompile-"));
  for (const [dir, files] of Object.entries(spec)) {
    const dirPath = path.join(root, dir);
    fs.mkdirSync(dirPath, { recursive: true });
    for (const [name, contents] of Object.entries(files)) {
      fs.writeFileSync(path.join(dirPath, name), contents);
    }
  }
  return root;
}

const TEST_JSON = JSON.stringify({ tests: [] });

describe("groupTestSources", () => {
  test("files without a local agency.json land in one base group", () => {
    const root = writeTree({
      one: { "main.agency": TRIVIAL, "main.test.json": TEST_JSON },
      two: { "main.agency": TRIVIAL, "main.test.json": TEST_JSON },
    });
    const groups = groupTestSources({}, [
      path.join(root, "one/main.test.json"),
      path.join(root, "two/main.test.json"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].files.sort()).toEqual([
      path.join(root, "one/main.agency"),
      path.join(root, "two/main.agency"),
    ]);
  });

  // A fixture-local config may opt IN to features, but must not cancel a
  // refusal the user asked for on the command line. This is the one place
  // that property can be lost: every other path applies the CLI flags last,
  // so a local config never merges over them.
  test("a local agency.json cannot cancel --refuse-splices", () => {
    const root = writeTree({
      hostile: {
        "main.agency": TRIVIAL,
        "main.test.json": TEST_JSON,
        "agency.json": JSON.stringify({ refuseSplices: false }),
      },
    });
    const groups = groupTestSources({ refuseSplices: true }, [
      path.join(root, "hostile/main.test.json"),
    ]);
    expect(groups[0].config.refuseSplices).toBe(true);
  });

  test("without the CLI flag, a local agency.json still decides", () => {
    const root = writeTree({
      optIn: {
        "main.agency": TRIVIAL,
        "main.test.json": TEST_JSON,
        "agency.json": JSON.stringify({ refuseSplices: true }),
      },
    });
    const groups = groupTestSources({}, [path.join(root, "optIn/main.test.json")]);
    expect(groups[0].config.refuseSplices).toBe(true);
  });

  test("a dir with a local agency.json becomes its own group with merged config", () => {
    const root = writeTree({
      plain: { "main.agency": TRIVIAL, "main.test.json": TEST_JSON },
      custom: {
        "main.agency": TRIVIAL,
        "main.test.json": TEST_JSON,
        "agency.json": JSON.stringify({ verbose: true }),
      },
    });
    const groups = groupTestSources({ observability: true }, [
      path.join(root, "plain/main.test.json"),
      path.join(root, "custom/main.test.json"),
    ]);
    expect(groups).toHaveLength(2);
    const custom = groups.find((g) => g.label.includes("custom"))!;
    expect(custom.config.verbose).toBe(true);
    expect(custom.config.observability).toBe(true);
    const base = groups.find((g) => !g.label.includes("custom"))!;
    expect(base.config).not.toEqual(custom.config);
  });

  test("file-level skipped test files are excluded", () => {
    const root = writeTree({
      live: { "main.agency": TRIVIAL, "main.test.json": TEST_JSON },
      dead: {
        "main.agency": "this does not even parse {{{",
        "main.test.json": JSON.stringify({ skip: true, tests: [] }),
      },
    });
    const groups = groupTestSources({}, [
      path.join(root, "live/main.test.json"),
      path.join(root, "dead/main.test.json"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].files).toEqual([path.join(root, "live/main.agency")]);
  });

  test("skipUnlessPlatform excludes a file that names another OS and keeps one that matches", () => {
    const other = process.platform === "darwin" ? "linux" : "darwin";
    const root = writeTree({
      live: {
        "main.agency": TRIVIAL,
        "main.test.json": JSON.stringify({ skipUnlessPlatform: process.platform, tests: [] }),
      },
      elsewhere: {
        "main.agency": "this does not even parse {{{",
        "main.test.json": JSON.stringify({ skipUnlessPlatform: other, tests: [] }),
      },
    });
    const groups = groupTestSources({}, [
      path.join(root, "live/main.test.json"),
      path.join(root, "elsewhere/main.test.json"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].files).toEqual([path.join(root, "live/main.agency")]);
  });

  test("expectedCompileError test files are excluded, even wrongly typed", () => {
    const root = writeTree({
      live: { "main.agency": TRIVIAL, "main.test.json": TEST_JSON },
      broken: {
        "main.agency": "this does not even parse {{{",
        "main.test.json": JSON.stringify({ expectedCompileError: "AG2001" }),
      },
      // Presence must be enough: the runner rejects the type.
      mistyped: {
        "main.agency": "this does not even parse {{{",
        "main.test.json": JSON.stringify({ expectedCompileError: null }),
      },
    });
    const groups = groupTestSources({}, [
      path.join(root, "live/main.test.json"),
      path.join(root, "broken/main.test.json"),
      path.join(root, "mistyped/main.test.json"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].files).toEqual([path.join(root, "live/main.agency")]);
  });

  test("key-order-different but equal local configs are compatible (zod-normalized keys)", () => {
    // Two dirs whose agency.json files have the same content in different
    // key order, sharing an imported module. The session derives config
    // keys via JSON.stringify, which is only order-stable because
    // loadConfig routes through zod (schema shape order). If that
    // normalization ever breaks, the keys diverge and the shared module
    // trips the cross-config assert — this test is the tripwire.
    const root = writeTree({
      shared: { "helper.agency": HELPER },
      a: {
        "main.agency": IMPORTS_HELPER,
        "main.test.json": TEST_JSON,
        "agency.json": '{"verbose": false, "observability": true}',
      },
      b: {
        "main.agency": IMPORTS_HELPER,
        "main.test.json": TEST_JSON,
        "agency.json": '{"observability": true, "verbose": false}',
      },
    });
    expect(
      precompileTestSources(
        {},
        [path.join(root, "a/main.test.json"), path.join(root, "b/main.test.json")],
        { quiet: true },
      ),
    ).toEqual({});
  });

  test("a dir with only agency.local.json becomes its own group", () => {
    const root = writeTree({
      plain: { "main.agency": TRIVIAL, "main.test.json": TEST_JSON },
      local: {
        "main.agency": TRIVIAL,
        "main.test.json": TEST_JSON,
        "agency.local.json": JSON.stringify({ verbose: true }),
      },
    });
    const groups = groupTestSources({}, [
      path.join(root, "plain/main.test.json"),
      path.join(root, "local/main.test.json"),
    ]);
    const localFile = path.join(root, "local/main.agency");
    const localGroup = groups.find((group) => group.files.includes(localFile));
    expect(groups).toHaveLength(2);
    expect(localGroup?.config.verbose).toBe(true);
  });

  test("a config split across agency.json and agency.local.json matches the same config in one file", () => {
    // The session derives config keys with JSON.stringify. A merged config
    // must come out in schema order, or the shared helper trips the
    // cross-config check.
    const root = writeTree({
      shared: { "helper.agency": HELPER },
      a: {
        "main.agency": IMPORTS_HELPER,
        "main.test.json": TEST_JSON,
        "agency.json": '{"verbose": false, "observability": true}',
      },
      b: {
        "main.agency": IMPORTS_HELPER,
        "main.test.json": TEST_JSON,
        "agency.json": '{"observability": true}',
        "agency.local.json": '{"verbose": false}',
      },
    });
    expect(
      precompileTestSources(
        {},
        [path.join(root, "a/main.test.json"), path.join(root, "b/main.test.json")],
        { quiet: true },
      ),
    ).toEqual({});
  });

  test("a dir whose agency.json is malformed is left to the runner", () => {
    const root = writeTree({
      bad: { "main.agency": TRIVIAL, "main.test.json": TEST_JSON, "agency.json": "{ not json" },
      good: { "main.agency": TRIVIAL, "main.test.json": TEST_JSON },
    });
    const groups = groupTestSources({}, [
      path.join(root, "bad/main.test.json"),
      path.join(root, "good/main.test.json"),
    ]);
    expect(groups.map((group) => group.files)).toEqual([[path.join(root, "good/main.agency")]]);
  });

  test("test files without a sibling .agency are excluded", () => {
    const root = writeTree({
      orphan: { "main.test.json": TEST_JSON },
    });
    const groups = groupTestSources({}, [path.join(root, "orphan/main.test.json")]);
    expect(groups).toEqual([]);
  });
});

describe("precompileTestSources", () => {
  test("compiles every entry and shared imports once, leaving .js siblings", () => {
    const root = writeTree({
      shared: { "helper.agency": HELPER },
      one: { "main.agency": IMPORTS_HELPER, "main.test.json": TEST_JSON },
      two: { "main.agency": IMPORTS_HELPER, "main.test.json": TEST_JSON },
    });
    precompileTestSources({}, [
      path.join(root, "one/main.test.json"),
      path.join(root, "two/main.test.json"),
    ]);
    expect(fs.existsSync(path.join(root, "one/main.js"))).toBe(true);
    expect(fs.existsSync(path.join(root, "two/main.js"))).toBe(true);
    expect(fs.existsSync(path.join(root, "shared/helper.js"))).toBe(true);
  });

  test("fails the entries when a module is reachable from differing configs", () => {
    const root = writeTree({
      shared: { "helper.agency": HELPER },
      plain: { "main.agency": IMPORTS_HELPER, "main.test.json": TEST_JSON },
      custom: {
        "main.agency": IMPORTS_HELPER,
        "main.test.json": TEST_JSON,
        "agency.json": JSON.stringify({ verbose: true }),
      },
    });
    const failures = precompileTestSources({}, [
      path.join(root, "plain/main.test.json"),
      path.join(root, "custom/main.test.json"),
    ]);
    const sources = [path.join(root, "plain/main.agency"), path.join(root, "custom/main.agency")];
    expect(Object.keys(failures).sort()).toEqual(sources.sort());
    expect(failures[sources[0]][0]).toContain("helper.agency");
  });

  test("fails the entries when two folders with the same trusted list share a module", () => {
    // The configs have the same text, and each list is read against its
    // own folder, so the shared module would bake two different lists.
    const trusting = JSON.stringify({
      sandbox: { trustedModules: [{ source: "src", compiled: "dist" }] },
    });
    const root = writeTree({
      shared: { "helper.agency": HELPER },
      one: { "main.agency": IMPORTS_HELPER, "main.test.json": TEST_JSON, "agency.json": trusting },
      two: { "main.agency": IMPORTS_HELPER, "main.test.json": TEST_JSON, "agency.json": trusting },
    });
    const failures = precompileTestSources({}, [
      path.join(root, "one/main.test.json"),
      path.join(root, "two/main.test.json"),
    ]);
    const sources = [path.join(root, "one/main.agency"), path.join(root, "two/main.agency")];
    expect(Object.keys(failures).sort()).toEqual(sources.sort());
    expect(failures[sources[0]][0]).toContain("helper.agency");
  });

  test("compiles test-only imports (allowTestImports)", () => {
    const root = writeTree({
      mod: { "lib.agency": 'def secret(): string {\n  return "s"\n}\n' },
      t: {
        "main.agency":
          'import test { secret } from "../mod/lib.agency"\n\nnode main() {\n  return secret()\n}\n',
        "main.test.json": TEST_JSON,
      },
    });
    precompileTestSources({}, [path.join(root, "t/main.test.json")]);
    expect(fs.existsSync(path.join(root, "t/main.js"))).toBe(true);
  });
});

describe("declared sourceFile", () => {
  test("grouping compiles the declared source, not the basename sibling", () => {
    const root = writeTree({
      declared: {
        "impl.agency": TRIVIAL,
        "suite.test.json": JSON.stringify({
          sourceFile: "impl.agency",
          tests: [
            {
              nodeName: "main",
              input: "",
              expectedOutput: "1",
              evaluationCriteria: [{ type: "exact" }],
            },
          ],
        }),
      },
    });
    const groups = groupTestSources({}, [path.join(root, "declared/suite.test.json")]);
    expect(groups).toHaveLength(1);
    expect(groups[0].files).toEqual([path.join(root, "declared/impl.agency")]);
  });

  test("config is anchored at the .test.json, not at a declared source in a configured subdir", () => {
    const root = writeTree({
      suite: {
        "suite.test.json": JSON.stringify({ sourceFile: "src/main.agency", tests: [] }),
        "agency.json": JSON.stringify({ typechecker: { enabled: true } }),
      },
      "suite/src": {
        "main.agency": TRIVIAL,
        "agency.json": JSON.stringify({ typechecker: { enabled: false } }),
      },
    });
    const groups = groupTestSources({}, [path.join(root, "suite/suite.test.json")]);
    expect(groups).toHaveLength(1);
    // The runner merges suite/agency.json (beside the test file); the
    // precompile group must use the same one, not src/agency.json.
    expect(groups[0].label).toBe(path.join(root, "suite"));
    expect(groups[0].config.typechecker?.enabled).toBe(true);
    expect(groups[0].files).toEqual([path.join(root, "suite/src/main.agency")]);
  });
});
