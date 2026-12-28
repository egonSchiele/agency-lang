import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, describe, expect, it } from "vitest";

import { writeRunDirectory } from "@/eval/runDirectoryFixture.js";
import { buildRunsListing, summarizeRuns } from "@/runDirectory/list.js";
import { readRunDirectory } from "@/runDirectory/runDir.js";

import type { SuiteTestResult } from "@/eval/runTypes.js";

import {
  errorsNotInGradeReport,
  evalGrade,
  gradeExitCode,
  graderSourceFor,
  inPlaceGradeReport,
  validateGradeTarget,
} from "./grade.js";

const dirs: string[] = [];
afterEach(() => {
  // Raw rmSync, not safeDelete: mkdtemp paths sit outside any project root,
  // which safeDelete refuses by design. Same reasoning as runArtifacts.ts.
  for (const tempDir of dirs.splice(0)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

/**
 * A grading module. Written inside the package, not a temp dir, so its
 * `import "agency-lang/eval"` resolves against the workspace node_modules —
 * the same reason optimize.test.ts does this.
 */
function writeGraders(
  source: string,
  dir = fs.mkdtempSync(path.join(process.cwd(), ".test-grading-")),
): string {
  dirs.push(dir);
  const file = path.join(dir, "graders.ts");
  fs.writeFileSync(file, `import { grader } from "agency-lang/eval";\n${source}`);
  return file;
}

/** Scores by output length: "hello" → 0.5. */
function lengthGraders(): string {
  return writeGraders(
    `export default [grader(({ output }) => String(output).length / 10, { name: "len" })];`,
  );
}

/** A test that carries the length grader, the way a suite test does. */
function lenTest(id: string, extra: Record<string, unknown> = {}) {
  return { id, input: "t", graders: lengthGraders(), ...extra };
}

/** A finished run directory with one successful trace, as eval run writes it. */
function makeRunDir(output: string): string {
  const runDir = writeRunDirectory({ test: lenTest("a", { goal: "g" }), output });
  dirs.push(runDir);
  return runDir;
}

describe("evalGrade", () => {
  it("--suite refuses a grader that needs LLM counts for a run without them, before grading any run", async () => {
    const graders = writeGraders(
      `export default [grader(() => 1, { name: "calls", needsAgentStatelog: true })];`,
    );
    const suite = path.join(path.dirname(graders), "suite.json");
    fs.writeFileSync(
      suite,
      JSON.stringify({ inputs: ["blind", "seen"].map((id) => ({ id, input: "t", graders })) }),
    );
    const seen = writeRunDirectory({ test: lenTest("seen"), output: "hello" });
    const blind = writeRunDirectory({ test: lenTest("blind"), output: "x", agentStatelog: false });
    dirs.push(seen, blind);

    await expect(evalGrade([seen, blind], { suite, config: {} })).rejects.toThrow(
      /blind: calls\nNothing was graded/,
    );
    const scored = readRunDirectory(seen, { reportWarning: () => {} }).annotationRows.filter(
      (row) => row.kind === "score",
    );
    expect(scored).toEqual([]);

    // An Agency run of the same suite is still graded by it.
    const result = await evalGrade([seen], { suite, config: {} });
    expect(result.mean).toBe(1);
  });

  it("goes on to the next run when a grader reads what one run cannot have, and names that run", async () => {
    const readsCost = writeGraders(
      `export default [grader(({ record }) => record.metrics.costUsdTotal < 1, { name: "cheap" })];`,
    );
    const fine = () =>
      writeRunDirectory({ test: lenTest("fine"), output: "hello", agentStatelog: false });
    const first = fine();
    const blind = writeRunDirectory({
      test: { id: "blind", input: "t", graders: readsCost },
      output: "x",
      agentStatelog: false,
    });
    const last = fine();
    dirs.push(first, blind, last);
    const scoreRows = (dir: string) =>
      readRunDirectory(dir, { reportWarning: () => {} }).annotationRows.filter(
        (row) => row.kind === "score",
      ).length;

    const result = await evalGrade([first, blind, last], { config: {} });

    expect(result.runs.map((run) => run.dir)).toEqual(
      [first, last].map((dir) => fs.realpathSync(dir)),
    );
    expect(result.mean).toBeCloseTo(0.5);
    expect(result.notGraded).toEqual([
      {
        dir: fs.realpathSync(blind),
        reason: expect.stringMatching(/^blind: grader cheap read record\.metrics\.costUsdTotal/),
      },
    ]);
    expect([first, blind, last].map(scoreRows)).toEqual([1, 0, 1]);
    // 2 would mean that every run was graded and one failed a gate.
    expect(gradeExitCode(result)).toBe(1);
  });

  it("still stops at an error that is not about one run", async () => {
    const noThreshold = writeGraders(
      `export default [grader(() => 0.5, { name: "judge", mustPass: true })];`,
    );
    const runDir = writeRunDirectory({
      test: { id: "t1", input: "t", graders: noThreshold },
      output: "x",
    });
    dirs.push(runDir);

    await expect(evalGrade([runDir], { config: {} })).rejects.toThrow(/has no threshold/);
  });

  it("a gradeWhenAgentFails grader reads how a run without its own statelog ended", async () => {
    const readsEnding = writeGraders(
      `export default [grader(({ ended, error }) => ended === "timeout" && error.includes("wall clock"), { name: "hit-the-limit" })];`,
    );
    const runDir = writeRunDirectory({
      test: { id: "slow", input: "t", graders: readsEnding, gradeWhenAgentFails: true },
      output: "partial",
      ended: "timeout",
      errorMessage: "exceeded the 2s wall clock",
      agentStatelog: false,
    });
    dirs.push(runDir);

    const result = await evalGrade([runDir], { config: {} });

    expect(result.runs[0].grading.perInput[0].grades).toEqual([
      expect.objectContaining({ grader: "hit-the-limit", pass: true }),
    ]);
  });

  it("scores a run directory and records one complete grading pass", async () => {
    const runDir = makeRunDir("hello");

    const result = await evalGrade([runDir], { config: {} });

    expect(result.runs).toHaveLength(1);
    // Reported directories are canonical (realpath), the same path the pass was written to.
    expect(result.runs[0].dir).toBe(fs.realpathSync(runDir));
    expect(result.mean).toBeCloseTo(0.5);
    expect(result.runs[0].grading.graders).toEqual(["len"]);
    const snapshot = readRunDirectory(runDir, { reportWarning: () => {} });
    const scores = snapshot.annotationRows.filter((row) => row.kind === "score");
    expect(scores).toHaveLength(1);
    expect(scores[0]).toMatchObject({
      kind: "score",
      name: "len",
      passSize: 1,
      score: { kind: "scalar", value: 0.5 },
    });
    // The grader is identified by its module revision, so an edit in place is a
    // new annotator rather than an overwrite.
    expect(scores[0].annotator.kind).toBe("grader");
    expect(scores[0].annotator.id).toMatch(/graders\.ts@[0-9a-f]{64}$/);
    expect(Object.keys(snapshot.effectiveAnnotations["trace-1"].scores)).toHaveLength(1);
  });

  it("honors -o for a JSON summary; the pass is recorded either way", async () => {
    const runDir = makeRunDir("hello");
    const out = path.join(runDir, "custom.json");

    await evalGrade([runDir], { out, config: {} });

    expect(JSON.parse(fs.readFileSync(out, "utf8")).mean).toBeCloseTo(0.5);
    expect(fs.existsSync(path.join(runDir, "annotations.jsonl"))).toBe(true);
  });

  it("a second pass appends beside the first and becomes the effective one", async () => {
    const runDir = makeRunDir("hello"); // the run's own module both times: one annotator, two passes

    await evalGrade([runDir], { config: {} });
    await evalGrade([runDir], { config: {} });

    const snapshot = readRunDirectory(runDir, { reportWarning: () => {} });
    const scores = snapshot.annotationRows.filter((row) => row.kind === "score");
    expect(scores).toHaveLength(2);
    expect(new Set(scores.map((row) => (row.kind === "score" ? row.passId : ""))).size).toBe(2);
    const effective = snapshot.effectiveAnnotations["trace-1"].scores;
    expect(Object.values(effective)[0].id).toBe(scores[1].id);
  });

  it("parallel grading grades every run once, keeps walk order, and reports progress", async () => {
    const group = fs.mkdtempSync(path.join(process.cwd(), ".test-group-"));
    dirs.push(group);
    for (const child of ["a", "b", "c"]) {
      writeRunDirectory({ test: lenTest(child), output: "hello" }, path.join(group, child));
    }
    const progress: string[] = [];

    const result = await evalGrade([group], {
      parallel: 3,
      progress: (message) => progress.push(message),
      config: {},
    });

    // Walk order in the report, whatever the completion order was.
    expect(result.runs.map((run) => path.basename(run.dir))).toEqual(["a", "b", "c"]);
    expect(result.judgeCostUsd).toBe(0); // function graders make no LLM calls
    // One progress line per run, numbered by completion: the ordinals are
    // exactly 1..3 in some order.
    expect(progress).toHaveLength(3);
    const ordinals = progress.map((line) => Number(/^graded (\d+)\/3 /.exec(line)?.[1]));
    expect([...ordinals].sort()).toEqual([1, 2, 3]);
    for (const line of progress) {
      expect(line).toMatch(/^graded [123]\/3 .* — objective 0\.500 \(\$0\.00, \d+s\)$/);
    }
    for (const child of ["a", "b", "c"]) {
      const snapshot = readRunDirectory(path.join(group, child), { reportWarning: () => {} });
      expect(snapshot.annotationRows.filter((row) => row.kind === "score")).toHaveLength(1);
    }
  });

  it("grades every run directory in a group, one pass each, and reports the mean", async () => {
    const group = fs.mkdtempSync(path.join(process.cwd(), ".test-group-"));
    dirs.push(group);
    writeRunDirectory({ test: lenTest("a"), output: "hello" }, path.join(group, "a"));
    writeRunDirectory({ test: lenTest("b"), output: "hello world" }, path.join(group, "b"));
    fs.writeFileSync(path.join(group, "notes.txt"), "not a run");

    const result = await evalGrade([group], { config: {} });

    expect(result.runs.map((run) => path.basename(run.dir))).toEqual(["a", "b"]);
    expect(result.mean).toBeCloseTo((0.5 + 1.1) / 2);
    for (const child of ["a", "b"]) {
      const snapshot = readRunDirectory(path.join(group, child), { reportWarning: () => {} });
      expect(snapshot.annotationRows.filter((row) => row.kind === "score")).toHaveLength(1);
    }
  });

  it("a group where one run fails a must-pass gate: that run scores 0, gatesPassed is false, the other keeps its score", async () => {
    const group = fs.mkdtempSync(path.join(process.cwd(), ".test-group-"));
    dirs.push(group);
    const file = writeGraders(
      `export default [grader(({ output }) => output === "hello", { name: "gate", mustPass: true })];`,
    );
    writeRunDirectory(
      { test: { id: "a", input: "t", graders: file }, output: "hello" },
      path.join(group, "a"),
    );
    writeRunDirectory(
      { test: { id: "b", input: "t", graders: file }, output: "bye" },
      path.join(group, "b"),
    );

    const result = await evalGrade([group], { config: {} });

    expect(result.runs.map((run) => run.grading.objective)).toEqual([1, 0]);
    expect(result.gatesPassed).toBe(false);
    expect(result.mean).toBeCloseTo(0.5);
  });

  it("several paths: every run found is graded once, in walk order", async () => {
    const a = makeRunDir("hello");
    const group = fs.mkdtempSync(path.join(process.cwd(), ".test-group-"));
    dirs.push(group);
    writeRunDirectory({ test: lenTest("b"), output: "hello" }, path.join(group, "b"));

    const result = await evalGrade([a, group], { config: {} });

    expect(result.runs.map((run) => run.dir)).toEqual(
      [a, path.join(group, "b")].map((dir) => fs.realpathSync(dir)),
    );
    for (const dir of [a, path.join(group, "b")]) {
      const rows = readRunDirectory(dir, { reportWarning: () => {} }).annotationRows;
      expect(rows.filter((row) => row.kind === "score")).toHaveLength(1);
    }
  });

  it("a run named twice (through its group and directly) is graded once and counted once", async () => {
    const group = fs.mkdtempSync(path.join(process.cwd(), ".test-group-"));
    dirs.push(group);
    const a = path.join(group, "a");
    writeRunDirectory({ test: lenTest("a"), output: "hello" }, a);
    writeRunDirectory({ test: lenTest("b"), output: "hello world" }, path.join(group, "b"));

    const result = await evalGrade([group, a], { config: {} });

    expect(result.runs.map((run) => path.basename(run.dir))).toEqual(["a", "b"]);
    expect(result.mean).toBeCloseTo((0.5 + 1.1) / 2);
    const rows = readRunDirectory(a, { reportWarning: () => {} }).annotationRows;
    expect(rows.filter((row) => row.kind === "score")).toHaveLength(1);
  });

  it("a symlink alias of a run directory is the same run: graded once", async () => {
    const group = fs.mkdtempSync(path.join(process.cwd(), ".test-group-"));
    dirs.push(group);
    const a = path.join(group, "a");
    writeRunDirectory({ test: lenTest("a"), output: "hello" }, a);
    const alias = path.join(group, "alias");
    fs.symlinkSync(a, alias, "dir");

    const result = await evalGrade([a, alias], { config: {} });

    expect(result.runs).toHaveLength(1);
    const rows = readRunDirectory(a, { reportWarning: () => {} }).annotationRows;
    expect(rows.filter((row) => row.kind === "score")).toHaveLength(1);
  });

  it("an errored run scores zero in eval grade but has no score row, so the listing mean leaves it out", async () => {
    const group = fs.mkdtempSync(path.join(process.cwd(), ".test-group-"));
    dirs.push(group);
    writeRunDirectory({ test: lenTest("a"), output: "hello" }, path.join(group, "a"));
    writeRunDirectory(
      { test: lenTest("b"), output: "hello", ended: "error" },
      path.join(group, "b"),
    );

    const result = await evalGrade([group], { config: {} });

    expect(result.mean).toBeCloseTo(0.5 / 2);
    const listing = buildRunsListing(
      [path.join(group, "a"), path.join(group, "b")].flatMap((dir) =>
        summarizeRuns(readRunDirectory(dir, { reportWarning: () => {} })),
      ),
    );
    expect(listing.gradedCount).toBe(1);
    expect(listing.meanScore).toBeCloseTo(0.5);
  });

  it("a batch of trials: per-test statistics include a silent failed trial as zero", async () => {
    const group = fs.mkdtempSync(path.join(process.cwd(), ".test-batch-"));
    dirs.push(group);
    const batch = path.basename(group);
    writeRunDirectory(
      { test: lenTest("a"), output: "hello", batch, trial: 1 },
      path.join(group, "a", "1"),
    );
    writeRunDirectory(
      { test: lenTest("a"), wroteStatelog: false, ended: "error", batch, trial: 2 },
      path.join(group, "a", "2"),
    );

    const result = await evalGrade([group], { config: {} });

    expect(result.batches).toHaveLength(1);
    expect(result.batches[0]).toMatchObject({ batch, trials: 2, accuracy: 0.25 });
    expect(result.batches[0].tests).toEqual([
      expect.objectContaining({ testId: "a", trials: 2, mean: 0.25 }),
    ]);
  });

  it("an uneven trial grid (a batch cut short) still grades every run and names the batch as incomplete", async () => {
    const group = fs.mkdtempSync(path.join(process.cwd(), ".test-batch-uneven-"));
    dirs.push(group);
    const batch = path.basename(group);
    for (const trial of [1, 2]) {
      writeRunDirectory(
        { test: lenTest("a"), output: "hello", batch, trial },
        path.join(group, "a", String(trial)),
      );
    }
    writeRunDirectory(
      { test: lenTest("b"), output: "hello", batch, trial: 1 },
      path.join(group, "b", "1"),
    );

    const result = await evalGrade([group], { config: {} });

    expect(result.runs).toHaveLength(3);
    expect(result.batches).toEqual([]);
    expect(result.incompleteBatches).toEqual([
      { batch, reason: expect.stringMatching(/incomplete trial grid/) },
    ]);
  });

  it("two selected batches that reuse test and trial ids are reported separately, never merged", async () => {
    const groups = ["one", "two"].map((name) => {
      const group = fs.mkdtempSync(path.join(process.cwd(), `.test-batch-${name}-`));
      dirs.push(group);
      const batch = path.basename(group);
      for (const trial of [1, 2]) {
        writeRunDirectory(
          { test: lenTest("a"), output: "hello", batch, trial },
          path.join(group, "a", String(trial)),
        );
      }
      return group;
    });

    const result = await evalGrade(groups, { config: {} });

    expect(result.runs).toHaveLength(4);
    expect(result.batches.map((batch) => batch.batch)).toEqual(groups.map((g) => path.basename(g)));
    expect(result.batches.map((batch) => batch.trials)).toEqual([2, 2]);
  });

  it("a single-trial group reports no batch statistics", async () => {
    const group = fs.mkdtempSync(path.join(process.cwd(), ".test-group-"));
    dirs.push(group);
    writeRunDirectory({ test: lenTest("a"), output: "hello" }, path.join(group, "a"));
    const result = await evalGrade([group], { config: {} });
    expect(result.batches).toEqual([]);
  });

  it("refuses a folder with no run directories, naming how to build one", () => {
    const folder = fs.mkdtempSync(path.join(process.cwd(), ".test-not-a-run-dir-"));
    dirs.push(folder);
    fs.writeFileSync(path.join(folder, "statelogs.jsonl"), "");
    expect(() => validateGradeTarget([folder], {})).toThrow(
      /not a run directory.*agency runs add/s,
    );
    expect(() => validateGradeTarget([makeRunDir("x")], {})).not.toThrow();
  });

  it("refuses --goal together with --suite", () => {
    expect(() => validateGradeTarget([makeRunDir("x")], { goal: "g", suite: "s" })).toThrow(
      /only one of --suite or --goal/,
    );
  });

  it("--suite grades with each test's current graders, matched by test id", async () => {
    // The run stored the length grader. The suite has the same test with a
    // different grader now: --suite uses the suite's.
    const runDir = makeRunDir("hello");
    const suite = fs.mkdtempSync(path.join(process.cwd(), ".test-suite-"));
    dirs.push(suite);
    fs.mkdirSync(path.join(suite, "a"));
    fs.writeFileSync(path.join(suite, "a", "test.json"), JSON.stringify({ input: "t" }));
    writeGraders(`export default [grader(() => 1, { name: "current" })];`, path.join(suite, "a"));

    const stored = await evalGrade([runDir], { config: {} });
    expect(stored.runs[0].grading.graders).toEqual(["len"]);
    expect(stored.mean).toBeCloseTo(0.5);

    const current = await evalGrade([runDir], { suite, config: {} });
    expect(current.runs[0].grading.graders).toEqual(["current"]);
    expect(current.mean).toBe(1);
  });

  it("--suite refuses a run whose test is not in the suite", async () => {
    const runDir = makeRunDir("hello");
    const suite = fs.mkdtempSync(path.join(process.cwd(), ".test-suite-"));
    dirs.push(suite);
    fs.mkdirSync(path.join(suite, "other"));
    fs.writeFileSync(path.join(suite, "other", "test.json"), JSON.stringify({ input: "t" }));
    writeGraders(`export default [grader(() => 1, { name: "g" })];`, path.join(suite, "other"));

    await expect(evalGrade([runDir], { suite, config: {} })).rejects.toThrow(
      /test "a" has no test with that id in the suite.*other/,
    );
  });

  it("graderSourceFor: the stored copy by default, the suite's tests under --suite", () => {
    expect(graderSourceFor({}, {})).toEqual({ kind: "snapshot" });
    const suite = fs.mkdtempSync(path.join(process.cwd(), ".test-suite-"));
    dirs.push(suite);
    fs.writeFileSync(path.join(suite, "a.json"), JSON.stringify({ id: "a", input: "t" }));
    const source = graderSourceFor({ suite }, {});
    expect(source.kind).toBe("suite");
    if (source.kind === "suite") expect(source.tests.map((test) => test.id)).toEqual(["a"]);
  });
});

describe("runs made with --no-workdir-snapshot", () => {
  const flagged = (dir: string): void => {
    const file = path.join(dir, "annotations.jsonl");
    const rows = fs
      .readFileSync(file, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    rows[0].flags = { ...rows[0].flags, workdirSnapshot: false };
    fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  };

  it("are skipped, and the others in the group are still graded", async () => {
    const group = fs.mkdtempSync(path.join(os.tmpdir(), "grade-noworkdir-"));
    writeRunDirectory({ test: lenTest("kept"), output: "hello" }, path.join(group, "kept"));
    writeRunDirectory({ test: lenTest("gone"), output: "hello" }, path.join(group, "gone"));
    flagged(path.join(group, "gone"));

    const result = await evalGrade([group], {});

    expect(result.runs.map((run) => path.basename(run.dir))).toEqual(["kept"]);
    const kinds = (name: string) =>
      readRunDirectory(path.join(group, name), { reportWarning: () => {} }).annotationRows.map(
        (row) => row.kind,
      );
    expect(kinds("gone")).toEqual(["run"]);
  });

  it("is an error when nothing else is left to grade", async () => {
    const dir = writeRunDirectory({ test: lenTest("gone"), output: "hello" });
    flagged(dir);
    await expect(evalGrade([dir], {})).rejects.toThrow("Nothing to grade");
  });
});

describe("what eval run prints for a failed test", () => {
  const error = "command exited with code 3\n\nWorkdir was seeded with 0 file(s): ";
  const failed: SuiteTestResult = {
    testId: "fails",
    trial: 1,
    traceId: "trace-1",
    runDir: "/runs/x/fails",
    status: "error",
    errorMessage: error,
  };
  const graded: SuiteTestResult = {
    ...failed,
    grading: {
      graders: [],
      objective: 0,
      gatesPassed: false,
      perInput: [
        {
          inputId: "fails",
          output: null,
          objective: 0,
          gatesPassed: false,
          grades: [],
          ungradedReason: `the run ended with error: ${error}`,
        },
      ],
    },
  };

  it("lists the error after the suite when nothing else will print it", () => {
    expect(errorsNotInGradeReport([failed])).toEqual([failed]);
    // Grading itself failed, so there is no report to carry the error.
    expect(errorsNotInGradeReport([{ ...graded, grading: undefined }])).toHaveLength(1);
  });

  it("prints it once under --grade: in the report, as the reason the run was not graded", () => {
    const listed = errorsNotInGradeReport([graded]).map((test) => test.errorMessage ?? "");
    const printed = [...listed, ...inPlaceGradeReport([graded])].join("\n");

    expect(printed.split("Workdir was seeded with")).toHaveLength(2);
  });

  it("still lists the error of a failed run that was graded, which the report does not show", () => {
    const perInput = [{ ...graded.grading!.perInput[0], ungradedReason: undefined }];
    const gradedAnyway = { ...graded, grading: { ...graded.grading!, perInput } };

    expect(errorsNotInGradeReport([gradedAnyway])).toEqual([gradedAnyway]);
  });
});
