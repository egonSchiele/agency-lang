import { describe, test, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  caseArgs,
  caseArgsText,
  expectedResult,
  parseTestFileSandbox,
  parseTestFileFull,
  parseTestFileEvalHarness,
  resolveSourceFile,
} from "./schema.js";

const VALID = {
  sourceFile: "fib-tests.agency",
  tests: [
    {
      nodeName: "testFive",
      expectedOutput: "5",
      evaluationCriteria: [{ type: "exact" }],
    },
  ],
};

function sandbox(json: unknown, filename = "fib-tests.test.json") {
  return parseTestFileSandbox(JSON.stringify(json), filename);
}

describe("parseTestFileSandbox", () => {
  test("valid file parses; expectedOutput becomes a VALUE", () => {
    const parsed = sandbox({
      ...VALID,
      tests: [
        {
          nodeName: "n1",
          args: { n: 5 },
          expectedOutput: "5",
          evaluationCriteria: [{ type: "exact" }],
        },
        {
          nodeName: "n2",
          expectedOutput: '"ok"',
          evaluationCriteria: [{ type: "exact" }],
        },
        {
          nodeName: "n3",
          expectedOutput: '{"a":1}',
          evaluationCriteria: [{ type: "exact" }],
        },
      ],
    });
    expect(parsed.cases.map((c) => c.expected)).toEqual([5, "ok", { a: 1 }]);
    expect(parsed.cases.map((c) => c.args)).toEqual([{ n: 5 }, {}, {}]);
    expect(parsed.sourceFile).toBe("fib-tests.agency");
  });

  test("an empty expectedMessage is refused in both profiles", () => {
    const withEmpty = {
      ...VALID,
      tests: [
        { ...VALID.tests[0], interruptHandlers: [{ action: "approve", expectedMessage: "" }] },
      ],
    };
    expect(() => sandbox(withEmpty)).toThrow(/expectedMessage must not be empty/);
    expect(() => parseTestFileFull(JSON.stringify(withEmpty), "x.test.json")).toThrow(
      /expectedMessage must not be empty/,
    );
  });

  test("the CLI's input string is refused with guidance toward args", () => {
    expect(() => sandbox({ ...VALID, tests: [{ ...VALID.tests[0], input: "5" }] })).toThrow(
      /input is not supported.*args/,
    );
  });

  test("sourceFile defaults from the json basename and explicit override wins", () => {
    const { sourceFile, ...rest } = VALID;
    expect(sandbox(rest, "my-tests.test.json").sourceFile).toBe("my-tests.agency");
    expect(sandbox(VALID, "my-tests.test.json").sourceFile).toBe("fib-tests.agency");
  });

  test("an unquoted string expectedOutput errors with quoting guidance", () => {
    expect(() =>
      sandbox({
        ...VALID,
        tests: [
          {
            nodeName: "n",
            expectedOutput: "ok",
            evaluationCriteria: [{ type: "exact" }],
          },
        ],
      }),
    ).toThrow(/quote|JSON/i);
  });

  test("malformed JSON is an error naming the file", () => {
    expect(() => parseTestFileSandbox("{ not json", "x.test.json")).toThrow(/x\.test\.json/);
  });

  test.each([
    ["missing", undefined],
    ["empty", []],
  ])("%s tests array is an error", (_, tests) => {
    const json: Record<string, unknown> = { ...VALID };
    if (tests === undefined) delete json.tests;
    else json.tests = tests;
    expect(() => sandbox(json)).toThrow(/tests/);
  });

  test.each([
    ["missing", undefined],
    ["empty", []],
    ["multiple", [{ type: "exact" }, { type: "exact" }]],
    ["unknown", [{ type: "llmJudge", judgePrompt: "p", desiredAccuracy: 1 }]],
  ])("%s evaluationCriteria is an error", (_, criteria) => {
    const testCase: Record<string, unknown> = {
      nodeName: "n",
      expectedOutput: "1",
    };
    if (criteria !== undefined) testCase.evaluationCriteria = criteria;
    expect(() => sandbox({ ...VALID, tests: [testCase] })).toThrow(/evaluationCriteria|criteria/i);
  });

  test.each([
    ["llmMocks", { tests: [{ ...VALID.tests[0], llmMocks: [] }] }],
    ["fetchMocks (case)", { tests: [{ ...VALID.tests[0], fetchMocks: [] }] }],
    ["fetchMocks (file)", { fetchMocks: [] }],
    ["fakeClock", { tests: [{ ...VALID.tests[0], fakeClock: true }] }],
    ["argv", { tests: [{ ...VALID.tests[0], argv: ["--x"] }] }],
    ["retry", { tests: [{ ...VALID.tests[0], retry: 2 }] }],
    ["skip (case)", { tests: [{ ...VALID.tests[0], skip: true }] }],
    ["skip (file)", { skip: true }],
    ["skipOnCI", { tests: [{ ...VALID.tests[0], skipOnCI: true }] }],
    ["skipUnlessPlatform (case)", { tests: [{ ...VALID.tests[0], skipUnlessPlatform: "darwin" }] }],
    ["skipUnlessPlatform (file)", { skipUnlessPlatform: "darwin" }],
    ["skipReason", { skipReason: "because" }],
    ["useTestLLMProvider", { tests: [{ ...VALID.tests[0], useTestLLMProvider: true }] }],
    ["expectedCompileError", { expectedCompileError: "AG1234" }],
  ])("refused field: %s", (fieldName, patch) => {
    const bareField = fieldName.split(" ")[0];
    expect(() => sandbox({ ...VALID, ...patch })).toThrow(new RegExp(bareField));
  });

  test("modify and resolve interrupt actions are refused, naming the action", () => {
    for (const action of ["modify", "resolve"]) {
      expect(() =>
        sandbox({
          ...VALID,
          tests: [{ ...VALID.tests[0], interruptHandlers: [{ action }] }],
        }),
      ).toThrow(new RegExp(action));
    }
    expect(() =>
      sandbox({
        ...VALID,
        tests: [
          {
            ...VALID.tests[0],
            interruptHandlers: [{ action: "approve", modifiedArgs: { a: 1 } }],
          },
        ],
      }),
    ).toThrow(/modifiedArgs/);
  });

  test("approve/reject handlers map with value and expectedMessage", () => {
    const parsed = sandbox({
      ...VALID,
      tests: [
        {
          ...VALID.tests[0],
          interruptHandlers: [
            { action: "approve", value: "x", expectedMessage: "m" },
            { action: "reject" },
          ],
        },
      ],
    });
    expect(parsed.cases[0].interrupts).toEqual([
      { action: "approve", value: "x", expectedMessage: "m" },
      { action: "reject" },
    ]);
  });

  test("unknown top-level and case fields are refused by name", () => {
    expect(() => sandbox({ ...VALID, surprise: 1 })).toThrow(/surprise/);
    expect(() => sandbox({ ...VALID, tests: [{ ...VALID.tests[0], surprise: 1 }] })).toThrow(
      /surprise/,
    );
  });

  test("an exact criterion carrying extra configuration is refused", () => {
    expect(() =>
      sandbox({
        ...VALID,
        tests: [
          {
            ...VALID.tests[0],
            evaluationCriteria: [{ type: "exact", judgePrompt: "ignored" }],
          },
        ],
      }),
    ).toThrow(/exactly \[\{ "type": "exact" \}\]/);
  });

  test("invalid field types and timeouts are refused", () => {
    expect(() => sandbox({ ...VALID, defaultTimeoutMs: "soon" })).toThrow(/defaultTimeoutMs/);
    expect(() => sandbox({ ...VALID, tests: [{ ...VALID.tests[0], timeoutMs: -5 }] })).toThrow(
      /timeoutMs/,
    );
    expect(() => sandbox({ ...VALID, tests: [{ ...VALID.tests[0], nodeName: 7 }] })).toThrow(
      /nodeName/,
    );
  });

  test("valid timeouts are carried through", () => {
    const parsed = sandbox({
      ...VALID,
      defaultTimeoutMs: 1000,
      tests: [{ ...VALID.tests[0], timeoutMs: 250, description: "d" }],
    });
    expect(parsed.defaultTimeoutMs).toBe(1000);
    expect(parsed.cases[0].timeoutMs).toBe(250);
    expect(parsed.cases[0].description).toBe("d");
  });
});

describe("parseTestFileFull", () => {
  test("accepts a real repo fixture verbatim", () => {
    const fixture = fs.readFileSync(
      path.join(process.cwd(), "tests/agency/git.test.json"),
      "utf-8",
    );
    const parsed = parseTestFileFull(fixture, "git.test.json");
    expect(parsed.tests?.length).toBeGreaterThan(0);
  });

  test("accepts compile-error, mock, clock, argv, skip, and resolve fixtures", () => {
    expect(
      parseTestFileFull(JSON.stringify({ expectedCompileError: "AG8001" }), "x.test.json")
        .expectedCompileError,
    ).toBe("AG8001");
    const kitchenSink = {
      sourceFile: "explicit.agency",
      skip: true,
      skipReason: "flaky",
      fetchMocks: [{ url: "https://example.com", response: { status: 200, body: "" } }],
      tests: [
        {
          nodeName: "n",
          input: "",
          expectedOutput: "1",
          evaluationCriteria: [{ type: "llmJudge", judgePrompt: "good?", desiredAccuracy: 90 }],
          llmMocks: [{ response: "hi" }],
          fakeClock: true,
          argv: ["--flag"],
          skipOnCI: true,
          useTestLLMProvider: true,
          retry: 2,
          interruptHandlers: [
            { action: "approve", expectedMessage: "ok?" },
            { action: "resolve", resolvedValue: "42" },
          ],
        },
      ],
    };
    const parsed = parseTestFileFull(JSON.stringify(kitchenSink), "x.test.json");
    expect(parsed.tests?.[0].interruptHandlers?.[0].action).toBe("approve");
    // resolvedValue must survive parsing: the runner answers a `resolve`
    // action with it.
    expect(parsed.tests?.[0].interruptHandlers?.[1].resolvedValue).toBe("42");
  });

  test("accepts skipUnlessPlatform at file and case level", () => {
    const parsed = parseTestFileFull(
      JSON.stringify({
        ...VALID,
        skipUnlessPlatform: "darwin",
        tests: [{ ...VALID.tests[0], skipUnlessPlatform: "linux" }],
      }),
      "x.test.json",
    );
    expect(parsed.skipUnlessPlatform).toBe("darwin");
    expect(parsed.tests?.[0].skipUnlessPlatform).toBe("linux");
  });

  test("refuses an unknown skipUnlessPlatform value", () => {
    expect(() =>
      parseTestFileFull(JSON.stringify({ ...VALID, skipUnlessPlatform: "amiga" }), "x.test.json"),
    ).toThrow(/skipUnlessPlatform/);
  });

  const caseWith = (fields: Record<string, unknown>) =>
    parseTestFileFull(
      JSON.stringify({
        tests: [
          {
            nodeName: "n",
            expectedOutput: "1",
            evaluationCriteria: [{ type: "exact" }],
            ...fields,
          },
        ],
      }),
      "x.test.json",
    ).tests![0];

  test("args are read by name, and input in parameter order", () => {
    expect(caseArgs(caseWith({ args: { n: 10 } }))).toEqual({ n: 10 });
    expect(caseArgs(caseWith({ input: '10, "a, b", null, { "x": [1] }' }))).toEqual([
      10,
      "a, b",
      null,
      { x: [1] },
    ]);
    expect(caseArgs(caseWith({ input: "" }))).toEqual([]);
    expect(caseArgs(caseWith({}))).toEqual([]);
  });

  test("the text of the arguments is input as written, or args as JSON", () => {
    expect(caseArgsText(caseWith({ input: "1, 2" }))).toBe("1, 2");
    expect(caseArgsText(caseWith({ args: { n: 10 } }))).toBe('{"n":10}');
    expect(caseArgsText(caseWith({}))).toBe("");
  });

  test.each(["foo()", "1); foo(", "1] + [2", "{ n: 10 }", "'a'", "undefined", "1,"])(
    "input that is not JSON is refused with guidance toward args: %s",
    (input) => {
      expect(() => caseWith({ input })).toThrow(/input must be JSON values.*use args/);
    },
  );

  test("expectedError takes the place of expectedOutput and evaluationCriteria", () => {
    const none = { expectedOutput: undefined, evaluationCriteria: undefined };
    expect(expectedResult(caseWith({ ...none, expectedError: "too big" }))).toEqual({
      kind: "error",
      error: "too big",
    });
    expect(expectedResult(caseWith({}))).toEqual({
      kind: "output",
      output: "1",
      criteria: [{ type: "exact" }],
    });
    expect(() => caseWith(none)).toThrow(
      /expectedOutput: required, unless.*evaluationCriteria: required, unless/,
    );
    expect(() => caseWith({ expectedError: "too big" })).toThrow(
      /expectedOutput: cannot be combined with expectedError/,
    );
    expect(() => caseWith({ evaluationCriteria: undefined, expectedError: "x" })).toThrow(
      /expectedOutput: cannot be combined/,
    );
  });

  test("an empty expected error is refused, because it would match any failure", () => {
    const none = { expectedOutput: undefined, evaluationCriteria: undefined };
    expect(() => caseWith({ ...none, expectedError: "" })).toThrow(/must not be empty/);
    expect(() =>
      parseTestFileFull(JSON.stringify({ expectedCompileError: "" }), "x.test.json"),
    ).toThrow(/expectedCompileError must not be empty/);
  });

  test("testFile() and eval harnesses refuse expectedError by name", () => {
    const text = JSON.stringify({ tests: [{ nodeName: "n", expectedError: "x" }] });
    // The whole message. The case has no expectedOutput, which is not the problem.
    expect(() => parseTestFileSandbox(text, "x.test.json")).toThrow(
      /^x\.test\.json: test 1 \(n\): expectedError is not supported in sandboxed test files$/,
    );
    expect(() => parseTestFileEvalHarness(text, "x.test.json", "x.agency")).toThrow(
      /expectedError is not allowed in an eval harness/,
    );
  });

  test("a tool.test.json written by std::toolbox means the same to both runners", () => {
    const text = JSON.stringify({
      sourceFile: "tool.agency",
      tests: [
        {
          nodeName: "main",
          args: { request: { city: "Oslo" } },
          expectedOutput: "1",
          evaluationCriteria: [{ type: "exact" }],
        },
      ],
    });
    const full = parseTestFileFull(text, "tool.test.json").tests![0];
    const sandboxed = parseTestFileSandbox(text, "tool.test.json").cases[0];
    expect(caseArgs(full)).toEqual({ request: { city: "Oslo" } });
    expect(sandboxed.args).toEqual(caseArgs(full));
  });

  test("an argument named __proto__ is refused, not dropped", () => {
    const text = `{"tests":[{"nodeName":"n","args":{"__proto__":1,"a":2},"expectedError":"x"}]}`;
    expect(() => parseTestFileFull(text, "x.test.json")).toThrow(
      /tests\.0\.args: an argument cannot be named "__proto__"/,
    );
    const sandboxed = text.replace(
      `"expectedError":"x"`,
      `"expectedOutput":"1","evaluationCriteria":[{"type":"exact"}]`,
    );
    expect(() => parseTestFileSandbox(sandboxed, "x.test.json")).toThrow(
      /tests\.0\.args: an argument cannot be named "__proto__"/,
    );
  });

  test("a case with both args and input is refused", () => {
    expect(() => caseWith({ args: {}, input: "" })).toThrow(/args or input, not both/);
  });

  test("input is optional: a no-argument case may omit it", () => {
    const parsed = parseTestFileFull(
      JSON.stringify({
        tests: [{ nodeName: "n", expectedOutput: "1", evaluationCriteria: [{ type: "exact" }] }],
      }),
      "x.test.json",
    );
    expect(parsed.tests?.[0].input).toBeUndefined();
  });

  test("unknown keys fail loudly at every nesting level", () => {
    const base = {
      tests: [
        {
          nodeName: "n",
          input: "",
          expectedOutput: "1",
          evaluationCriteria: [{ type: "exact" }] as unknown[],
          interruptHandlers: [{ action: "approve" }] as unknown[],
        },
      ],
    };
    const parse = (raw: object) => () => parseTestFileFull(JSON.stringify(raw), "x.test.json");
    expect(parse({ ...base, defaultTimeoutMS: 1 })).toThrow(/defaultTimeoutMS/);
    expect(parse({ tests: [{ ...base.tests[0], timeoutMS: 1 }] })).toThrow(/timeoutMS/);
    expect(
      parse({
        tests: [{ ...base.tests[0], interruptHandlers: [{ action: "approve", vale: 1 }] }],
      }),
    ).toThrow(/vale/);
    expect(
      parse({
        tests: [{ ...base.tests[0], evaluationCriteria: [{ type: "exact", judgePrompt: "x" }] }],
      }),
    ).toThrow(/criteria|judgePrompt/i);
  });

  test("the full profile refuses action modify: the runtime never supported it", () => {
    const withHandler = (handler: object) =>
      JSON.stringify({
        tests: [
          {
            nodeName: "n",
            input: "",
            expectedOutput: "1",
            evaluationCriteria: [{ type: "exact" }],
            interruptHandlers: [handler],
          },
        ],
      });
    expect(() =>
      parseTestFileFull(withHandler({ action: "modify", modifiedArgs: { a: 1 } }), "x.test.json"),
    ).toThrow(/modify|modifiedArgs/);
  });

  test("desiredAccuracy is a 0–100 judge-score threshold, not a fraction", () => {
    const withAccuracy = (desiredAccuracy: number) =>
      JSON.stringify({
        tests: [
          {
            nodeName: "n",
            input: "",
            expectedOutput: "1",
            evaluationCriteria: [{ type: "llmJudge", judgePrompt: "good?", desiredAccuracy }],
          },
        ],
      });
    expect(() => parseTestFileFull(withAccuracy(70), "x.test.json")).not.toThrow();
    expect(() => parseTestFileFull(withAccuracy(101), "x.test.json")).toThrow(/0–100|100/);
  });

  test("empty and unknown evaluationCriteria are errors in the full profile too", () => {
    const withCriteria = (criteria: unknown) =>
      JSON.stringify({
        tests: [{ nodeName: "n", input: "", expectedOutput: "1", evaluationCriteria: criteria }],
      });
    expect(() => parseTestFileFull(withCriteria([]), "x.test.json")).toThrow(/criteria/i);
    expect(() => parseTestFileFull(withCriteria([{ type: "vibes" }]), "x.test.json")).toThrow(
      /vibes|criteria/i,
    );
    expect(() => parseTestFileFull(withCriteria(undefined), "x.test.json")).toThrow(/criteria/i);
  });
});

describe("resolveSourceFile", () => {
  test("explicit sourceFile wins; default derives from the json basename", () => {
    expect(resolveSourceFile(undefined, "abc.test.json")).toBe("abc.agency");
    expect(resolveSourceFile("other.agency", "abc.test.json")).toBe("other.agency");
  });
});

describe("parseTestFileEvalHarness", () => {
  const CASE = { nodeName: "n", expectedOutput: "1", evaluationCriteria: [{ type: "exact" }] };
  const harness = (json: unknown) =>
    parseTestFileEvalHarness(JSON.stringify(json), "fib-tests.test.json", "fib-tests.agency");

  test("a plain exact-match harness is accepted, with or without the sibling sourceFile", () => {
    expect(harness({ tests: [CASE] }).tests?.length).toBe(1);
    expect(harness({ sourceFile: "fib-tests.agency", tests: [CASE] }).sourceFile).toBe(
      "fib-tests.agency",
    );
  });

  test.each([
    ["interruptHandlers", { interruptHandlers: [{ action: "reject" }] }],
    ["llmMocks", { llmMocks: [] }],
    ["fetchMocks", { fetchMocks: [] }],
    ["fakeClock", { fakeClock: true }],
    ["useTestLLMProvider", { useTestLLMProvider: true }],
    ["argv", { argv: ["x"] }],
    ["skip", { skip: true }],
    ["skipOnCI", { skipOnCI: true }],
    ["skipUnlessPlatform", { skipUnlessPlatform: "darwin" }],
    ["skipReason", { skipReason: "why" }],
  ])("case field %s is refused by name", (field, extra) => {
    expect(() => harness({ tests: [{ ...CASE, ...extra }] })).toThrow(new RegExp(field));
  });

  test.each([
    ["fetchMocks", { fetchMocks: [] }],
    ["skip", { skip: true }],
    ["skipOnCI", { skipOnCI: true }],
    ["skipUnlessPlatform", { skipUnlessPlatform: "darwin" }],
    ["skipReason", { skipReason: "why" }],
    ["expectedCompileError", { expectedCompileError: "AG1" }],
  ])("file field %s is refused by name", (field, extra) => {
    expect(() => harness({ tests: [CASE], ...extra })).toThrow(new RegExp(field));
  });

  test("a missing or empty tests array is refused", () => {
    expect(() => harness({})).toThrow(/non-empty tests/);
    expect(() => harness({ tests: [] })).toThrow(/non-empty tests/);
  });

  test("a non-sibling sourceFile and a non-exact criterion are refused", () => {
    expect(() => harness({ sourceFile: "other.agency", tests: [CASE] })).toThrow(/sibling/);
    expect(() =>
      harness({
        tests: [
          {
            ...CASE,
            evaluationCriteria: [{ type: "llmJudge", judgePrompt: "p", desiredAccuracy: 90 }],
          },
        ],
      }),
    ).toThrow(/exactly/);
  });
});
