/**
 * The one owner of the `.test.json` format, in two profiles:
 *
 * - FULL (the `agency test` CLI runner): every field the runner supports,
 *   validated instead of the previous unchecked TypeScript casts.
 * - SANDBOX (`std::agency`'s `testFile()`): the deliberate subset that makes
 *   sense inside the run() sandbox. Anything else is refused BY NAME —
 *   a silently ignored mock would make a test pass for the wrong reason.
 *
 * Both profiles are pure text-to-data functions: no reads, writes, globals,
 * or clocks. Callers own file access.
 */
import { z } from "zod";
import * as path from "path";

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

// Presence means "check the message"; an empty expectation could never be
// checked against a real interrupt, so it is a mistake, not a wildcard.
const expectedMessageSchema = z
  .string()
  .min(1, { message: "expectedMessage must not be empty (omit it to skip the check)" });

/** The sandbox profile allows exactly these; `resolve` is
 *  full-profile-only (it needs the CLI runner's authoritative answering). */
const sandboxInterruptSchema = z
  .strictObject({
    action: z.enum(["approve", "reject"], {
      error: (issue) =>
        issue.code === "invalid_value"
          ? `interrupt action '${issue.input}' is not supported in the sandbox profile (only approve and reject)`
          : undefined,
    }),
    value: z.unknown().optional(),
    expectedMessage: expectedMessageSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if ("modifiedArgs" in (val as Record<string, unknown>)) {
      ctx.addIssue({ code: "custom", message: "modifiedArgs is not supported" });
    }
  });

// `modify` is deliberately absent: the runtime interrupt-response API has
// only approve/reject, and both execution templates throw on it — a config
// declaring it could never run.
const fullInterruptSchema = z.strictObject({
  action: z.enum(["approve", "reject", "resolve"]),
  expectedMessage: expectedMessageSchema.optional(),
  value: z.unknown().optional(),
  /** The answer a `resolve` action responds with. */
  resolvedValue: z.unknown().optional(),
});

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A case's arguments by parameter name. zod leaves a key named `__proto__`
 *  out of a record without a word, so that name is refused first. */
const argsSchema = z
  .unknown()
  .refine((args) => !isObject(args) || !Object.hasOwn(args, "__proto__"), {
    message: 'an argument cannot be named "__proto__"',
  })
  .pipe(z.record(z.string(), z.unknown()));

const positiveMs = (field: string) =>
  z.number().positive({ message: `${field} must be a positive number of milliseconds` });

// ---------------------------------------------------------------------------
// Sandbox profile
// ---------------------------------------------------------------------------

export type InterruptAction = "approve" | "reject";
export type ParsedInterrupt = {
  action: InterruptAction;
  value?: unknown;
  expectedMessage?: string;
};

export type ParsedTestCase = {
  nodeName: string;
  /** Named arguments, exactly as run() takes them. */
  args: Record<string, unknown>;
  /** JSON.parse of expectedOutput — parsed at parse time so a malformed
   *  expectation is a whole-file error before anything runs. */
  expected: unknown;
  criteria: "exact";
  interrupts: ParsedInterrupt[];
  timeoutMs?: number;
  description?: string;
};

export type ParsedTestFile = {
  sourceFile: string;
  defaultTimeoutMs?: number;
  description?: string;
  cases: ParsedTestCase[];
};

// Fields the full format has that the sandbox profile deliberately refuses.
// Listed explicitly so the error can name the field; z.strictObject would
// only say "unrecognized key".
const SANDBOX_REFUSED_FILE_FIELDS = [
  "expectedCompileError",
  "fetchMocks",
  "skip",
  "skipOnCI",
  "skipUnlessPlatform",
  "skipReason",
] as const;
const SANDBOX_REFUSED_CASE_FIELDS = [
  "llmMocks",
  "fetchMocks",
  "fakeClock",
  "argv",
  "retry",
  "skip",
  "skipOnCI",
  "skipUnlessPlatform",
  "useTestLLMProvider",
] as const;

/** The `process.platform` values a `skipUnlessPlatform` field may name. */
const PLATFORM_NAMES = ["darwin", "linux", "win32"] as const;

// Strict: `{ type: "exact", judgePrompt: "…" }` must fail rather than
// silently dropping the extra configuration.
const exactCriterionSchema = z.strictObject({ type: z.literal("exact") });

const sandboxCriteriaSchema = z.array(z.unknown()).superRefine((criteria, ctx) => {
  if (criteria.length !== 1) {
    ctx.addIssue({
      code: "custom",
      message: `evaluationCriteria must be exactly [{ "type": "exact" }] in the sandbox profile (got ${criteria.length} entries)`,
    });
    return;
  }
  if (!exactCriterionSchema.safeParse(criteria[0]).success) {
    ctx.addIssue({
      code: "custom",
      message: `evaluationCriteria must be exactly [{ "type": "exact" }] in the sandbox profile`,
    });
  }
});

const sandboxCaseSchema = z
  .strictObject({
    nodeName: z.string({ message: "nodeName must be a string" }).min(1),
    args: argsSchema.optional(),
    expectedOutput: z.string({ message: "expectedOutput must be a string" }),
    evaluationCriteria: sandboxCriteriaSchema,
    interruptHandlers: z.array(sandboxInterruptSchema).optional(),
    timeoutMs: positiveMs("timeoutMs").optional(),
    description: z.string().optional(),
  })
  .superRefine((val, ctx) => {
    for (const field of SANDBOX_REFUSED_CASE_FIELDS) {
      if (field in (val as Record<string, unknown>)) {
        ctx.addIssue({
          code: "custom",
          message: `${field} is not supported in sandboxed test files`,
        });
      }
    }
  });

const sandboxFileSchema = z
  .strictObject({
    sourceFile: z.string().optional(),
    description: z.string().optional(),
    defaultTimeoutMs: positiveMs("defaultTimeoutMs").optional(),
    tests: z.array(sandboxCaseSchema).min(1, { message: "tests must be a non-empty array" }),
  })
  .superRefine((val, ctx) => {
    for (const field of SANDBOX_REFUSED_FILE_FIELDS) {
      if (field in (val as Record<string, unknown>)) {
        ctx.addIssue({
          code: "custom",
          message: `${field} is not supported in sandboxed test files`,
        });
      }
    }
  });

const INPUT_IS_NOT_JSON =
  'input must be JSON values separated by commas, such as "10, \\"alice\\"". ' +
  'To pass arguments by name, use args: { "n": 10 }';

/** The values in an `input` string, or null when it is anything other than
 *  JSON values separated by commas. */
function inputValues(input: string): unknown[] | null {
  try {
    return JSON.parse(`[${input}]`);
  } catch {
    // Not JSON. The schema turns null into the error the author sees.
    return null;
  }
}

/** A case's arguments, as data: by name from `args`, or in parameter order
 *  from the older `input`. */
export function caseArgs(testCase: FullTestCase): Record<string, unknown> | unknown[] {
  if (testCase.args !== undefined) {
    return testCase.args;
  }
  const values = inputValues(testCase.input ?? "");
  if (values === null) {
    throw new Error(INPUT_IS_NOT_JSON);
  }
  return values;
}

/** The same arguments as text, for the output and the report. */
export function caseArgsText(testCase: FullTestCase): string {
  return testCase.args === undefined ? (testCase.input ?? "") : JSON.stringify(testCase.args);
}

/** Default rule shared with the CLI runner: `<basename>.agency` beside the
 *  json when no explicit sourceFile is declared. */
export function resolveSourceFile(declared: string | undefined, jsonFilename: string): string {
  if (declared !== undefined) return declared;
  return path.basename(jsonFilename).replace(/\.test\.json$/, "") + ".agency";
}

/** Refuses `expectedError` before the schema runs. A case that has it has no
 *  `expectedOutput`, and the schema would report that first. */
function refuseExpectedError(raw: unknown, jsonFilename: string): void {
  const tests = isObject(raw) && Array.isArray(raw.tests) ? raw.tests : [];
  tests.forEach((testCase, i) => {
    if (isObject(testCase) && testCase.expectedError !== undefined) {
      throw new Error(
        `${jsonFilename}: test ${i + 1} (${String(testCase.nodeName)}): ` +
          "expectedError is not supported in sandboxed test files",
      );
    }
  });
}

export function parseTestFileSandbox(jsonText: string, jsonFilename: string): ParsedTestFile {
  const raw = parseJsonOrThrow(jsonText, jsonFilename);
  refuseExpectedError(raw, jsonFilename);
  const result = sandboxFileSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`${jsonFilename}: ${formatZodError(result.error)}`);
  }
  const file = result.data;
  const cases: ParsedTestCase[] = file.tests.map((testCase, i) => {
    let expected: unknown;
    try {
      expected = JSON.parse(testCase.expectedOutput);
    } catch {
      throw new Error(
        `${jsonFilename}: test ${i + 1} (${testCase.nodeName}): expectedOutput ${JSON.stringify(
          testCase.expectedOutput,
        )} is not valid JSON. A plain string must be quoted: "\\"ok\\"" means the string ok.`,
      );
    }
    const parsed: ParsedTestCase = {
      nodeName: testCase.nodeName,
      args: testCase.args ?? {},
      expected,
      criteria: "exact",
      interrupts: (testCase.interruptHandlers ?? []).map((h) => {
        const interrupt: ParsedInterrupt = { action: h.action };
        if (h.value !== undefined) interrupt.value = h.value;
        if (h.expectedMessage !== undefined) interrupt.expectedMessage = h.expectedMessage;
        return interrupt;
      }),
    };
    if (testCase.timeoutMs !== undefined) parsed.timeoutMs = testCase.timeoutMs;
    if (testCase.description !== undefined) parsed.description = testCase.description;
    return parsed;
  });
  const out: ParsedTestFile = {
    sourceFile: resolveSourceFile(file.sourceFile, jsonFilename),
    cases,
  };
  if (file.defaultTimeoutMs !== undefined) out.defaultTimeoutMs = file.defaultTimeoutMs;
  if (file.description !== undefined) out.description = file.description;
  return out;
}

// ---------------------------------------------------------------------------
// Full profile — the complete field set the CLI runner supports, strict at
// every level so a typo'd field name fails loudly instead of silently
// falling back to a default. Mock and clock ENTRY internals are validated
// by their owners (deterministicClient, fetchMock) at use time; here they
// are shape-checked as arrays/records.
// ---------------------------------------------------------------------------

const fullCriteriaSchema = z
  .array(
    z.union([
      exactCriterionSchema,
      z.strictObject({
        type: z.literal("llmJudge"),
        judgePrompt: z.string(),
        // The judge returns a 0–100 score; desiredAccuracy is compared
        // against it, so a fraction like 0.9 would pass vacuously.
        desiredAccuracy: z
          .number()
          .min(0)
          .max(100, { message: "desiredAccuracy is a 0–100 judge-score threshold" }),
      }),
    ]),
  )
  .min(1, { message: "evaluationCriteria must name at least one criterion" });

const inputSchema = z
  .string()
  .refine((input) => inputValues(input) !== null, { message: INPUT_IS_NOT_JSON });

const fullCaseObject = z.strictObject({
  nodeName: z.string().min(1),
  /** Arguments by parameter name, as in the sandbox profile. */
  args: argsSchema.optional(),
  /** The older form of `args`: JSON values in parameter order, separated by
   *  commas. The sandbox profile refuses this field. */
  input: inputSchema.optional(),
  expectedOutput: z.string().optional(),
  evaluationCriteria: fullCriteriaSchema.optional(),
  /** Text in the error of a run that should fail, in place of the two fields
   *  above. Empty text would match every error. */
  expectedError: z.string().min(1, { message: "expectedError must not be empty" }).optional(),
  interruptHandlers: z.array(fullInterruptSchema).optional(),
  description: z.string().optional(),
  retry: z.number().optional(),
  skip: z.boolean().optional(),
  skipOnCI: z.boolean().optional(),
  /** Skip unless process.platform equals this value. For a test that
   *  needs an OS feature, such as macOS Vision. */
  skipUnlessPlatform: z.enum(PLATFORM_NAMES).optional(),
  /** Documentation beside a per-case `skip`; only the file-level
   *  skipReason is printed by the runner. */
  skipReason: z.string().optional(),
  timeoutMs: z.number().optional(),
  llmMocks: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]).optional(),
  useTestLLMProvider: z.boolean().optional(),
  argv: z.array(z.string()).optional(),
  fetchMocks: z.array(z.unknown()).optional(),
  fakeClock: z.boolean().optional(),
});

const OUTPUT_FIELDS = ["expectedOutput", "evaluationCriteria"] as const;

const fullCaseSchema = fullCaseObject.superRefine((testCase, ctx) => {
  if (testCase.args !== undefined && testCase.input !== undefined) {
    ctx.addIssue({ code: "custom", message: "a case takes args or input, not both" });
  }
  for (const field of OUTPUT_FIELDS) {
    if (testCase.expectedError !== undefined && testCase[field] !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: [field],
        message: "cannot be combined with expectedError, because a failed run has no output",
      });
    }
    if (testCase.expectedError === undefined && testCase[field] === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [field],
        message: "required, unless the case has expectedError",
      });
    }
  }
});

const fullFileSchema = z.strictObject({
  sourceFile: z.string().optional(),
  tests: z.array(fullCaseSchema).optional(),
  expectedCompileError: z
    .string()
    .min(1, { message: "expectedCompileError must not be empty" })
    .optional(),
  description: z.string().optional(),
  fetchMocks: z.array(z.unknown()).optional(),
  skip: z.boolean().optional(),
  skipOnCI: z.boolean().optional(),
  skipUnlessPlatform: z.enum(PLATFORM_NAMES).optional(),
  skipReason: z.string().optional(),
  defaultTimeoutMs: z.number().optional(),
});

export type FullTestCase = z.infer<typeof fullCaseSchema>;
export type FullTestFile = z.infer<typeof fullFileSchema>;

/** What a case expects: an error, or an output and how to compare it. */
export type ExpectedResult =
  | { kind: "error"; error: string }
  | { kind: "output"; output: string; criteria: NonNullable<FullTestCase["evaluationCriteria"]> };

export function expectedResult(testCase: FullTestCase): ExpectedResult {
  const { expectedError, expectedOutput, evaluationCriteria } = testCase;
  if (expectedError !== undefined) {
    return { kind: "error", error: expectedError };
  }
  if (expectedOutput === undefined || evaluationCriteria === undefined) {
    throw new Error(`The case for ${testCase.nodeName} has no expected result.`);
  }
  return { kind: "output", output: expectedOutput, criteria: evaluationCriteria };
}

export function parseTestFileFull(jsonText: string, jsonFilename: string): FullTestFile {
  const raw = parseJsonOrThrow(jsonText, jsonFilename);
  const result = fullFileSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`${jsonFilename}: ${formatZodError(result.error)}`);
  }
  return result.data;
}

// ---------------------------------------------------------------------------
// Eval harness profile: the full profile minus fields that mean nothing
// under `agency test --agency-only --reject '*'`.
// ---------------------------------------------------------------------------

const EVAL_HARNESS_REFUSED_FILE_FIELDS = [
  "fetchMocks",
  "skip",
  "skipOnCI",
  "skipUnlessPlatform",
  "skipReason",
  "expectedCompileError",
] as const;
const EVAL_HARNESS_REFUSED_CASE_FIELDS = [
  "expectedError",
  "interruptHandlers",
  "llmMocks",
  "fetchMocks",
  "fakeClock",
  "useTestLLMProvider",
  "argv",
  "skip",
  "skipOnCI",
  "skipUnlessPlatform",
  "skipReason",
] as const;

/** `siblingAgencyBasename`: the json must test its own pair. */
export function parseTestFileEvalHarness(
  jsonText: string,
  jsonFilename: string,
  siblingAgencyBasename: string,
): FullTestFile {
  const file = parseTestFileFull(jsonText, jsonFilename);
  const refuse = (what: string): never => {
    throw new Error(`${jsonFilename}: ${what}`);
  };
  for (const field of EVAL_HARNESS_REFUSED_FILE_FIELDS) {
    if (file[field] !== undefined) refuse(`${field} is not allowed in an eval harness`);
  }
  if (file.sourceFile !== undefined && file.sourceFile !== siblingAgencyBasename) {
    refuse(
      `declares sourceFile ${JSON.stringify(file.sourceFile)}, but an eval harness tests its sibling ${siblingAgencyBasename}`,
    );
  }
  // An empty harness would grade every submission as perfect.
  const cases = file.tests ?? [];
  if (cases.length === 0) refuse("an eval harness must have a non-empty tests array");
  cases.forEach((testCase, i) => {
    const where = `test ${i + 1} (${testCase.nodeName})`;
    for (const field of EVAL_HARNESS_REFUSED_CASE_FIELDS) {
      if (testCase[field] !== undefined) {
        refuse(
          field === "interruptHandlers"
            ? `${where}: interruptHandlers are not allowed in an eval harness (grading rejects every effect before a scripted answer could apply)`
            : `${where}: ${field} is not allowed in an eval harness`,
        );
      }
    }
    const criteria = testCase.evaluationCriteria;
    if (criteria?.length !== 1 || criteria[0].type !== "exact") {
      refuse(
        `${where}: evaluationCriteria must be exactly [{ "type": "exact" }] in an eval harness`,
      );
    }
  });
  return file;
}

function parseJsonOrThrow(jsonText: string, jsonFilename: string): unknown {
  try {
    return JSON.parse(jsonText);
  } catch (e) {
    throw new Error(
      `${jsonFilename} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      if (issue.code === "unrecognized_keys") {
        // The CLI's `input` string is the one field people will reach for.
        const hint = issue.keys.includes("input")
          ? ' (input is not supported in sandboxed test files; pass named arguments as args: { "n": 10 })'
          : "";
        return `${where}unsupported field(s): ${issue.keys.join(", ")}${hint}`;
      }
      return `${where}${issue.message}`;
    })
    .join("; ");
}
