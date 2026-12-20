import { describe, it, expect } from "vitest";
import { parseAgency } from "@/parser.js";
import { formatSource } from "@/formatter.js";
import { functionParser } from "@/parsers/parsers.js";
import type { FunctionDefinition } from "@/types/function.js";
import type { AgencyNode } from "@/types.js";
import {
  EXPECTED_NEEDS_RETURN_TYPE,
  EXPECTED_RAISES_MUST_LIST,
} from "./expectedFunctionLowering.js";

function parsedFunction(source: string, lower: boolean): FunctionDefinition {
  const parsed = parseAgency(source, {}, false, lower);
  if (!parsed.success) {
    throw new Error(parsed.message);
  }
  const found = parsed.result.nodes.find((node: AgencyNode) => node.type === "function");
  return found as FunctionDefinition;
}

function failureMessage(source: string): string {
  const parsed = parseAgency(source, {}, false, true);
  return parsed.success ? "" : (parsed.message ?? "");
}

/** The else branch of the if/else the lowering writes. */
function elseBranch(lowered: FunctionDefinition): AgencyNode[] {
  const branch = lowered.body[1] as unknown as { elseBody: AgencyNode[] };
  return branch.elseBody;
}

/** The then branch: the gates, then the call. */
function hostBranch(lowered: FunctionDefinition): AgencyNode[] {
  const branch = lowered.body[1] as unknown as { thenBody: AgencyNode[] };
  return branch.thenBody;
}

describe("parsing an expected def", () => {
  it("reads a declaration with no body", () => {
    const parsed = functionParser("expected def displayImage(path: string): string");
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.result.markers).toEqual({ expected: true });
      expect(parsed.result.noBody).toBe(true);
      expect(parsed.result.body).toEqual([]);
    }
  });

  it("leaves the next line for the next statement", () => {
    const source =
      "expected def displayImage(path: string): string\nnode main() {\n  return 1\n}\n";
    const parsed = parseAgency(source, {}, false, false);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      const types = parsed.result.nodes.map((node: AgencyNode) => node.type);
      expect(types).toContain("function");
      expect(types).toContain("graphNode");
    }
  });

  it("reads a raises clause on a declaration with no body", () => {
    const declared = parsedFunction(
      "expected def openUrl(url: string): string raises <app::open>\n",
      false,
    );
    expect(declared.noBody).toBe(true);
    expect(declared.raises).toBeDefined();
  });

  it("reads a body when there is one", () => {
    const declared = parsedFunction(
      'expected def displayImage(path: string): string {\n  return "shown"\n}\n',
      false,
    );
    expect(declared.noBody).toBeUndefined();
    expect(declared.body.length).toBeGreaterThan(0);
  });

  it("still requires a body on a plain def", () => {
    expect(() =>
      parseAgency("def displayImage(path: string): string\n", {}, false, true),
    ).not.toThrow();
    expect(failureMessage("def displayImage(path: string): string\n")).toContain(
      "Expected function body",
    );
  });

  it("accepts export and another marker", () => {
    const declared = parsedFunction(
      "export expected destructive def wipe(path: string): string\n",
      false,
    );
    expect(declared.exported).toBe(true);
    expect(declared.markers).toEqual({ expected: true, destructive: true });
  });

  it("keeps a variable named expected", () => {
    const parsed = parseAgency("node main() {\n  const expected = 5\n  return expected\n}\n");
    expect(parsed.success).toBe(true);
  });
});

describe("formatting an expected def", () => {
  it("prints a declaration with no body back with no braces", () => {
    const source = "expected def openUrl(url: string): string raises <app::open>\n";
    expect(formatSource(source)?.trim()).toBe(source.trim());
  });

  it("prints a fallback body back", () => {
    const source = 'expected def displayImage(path: string): string {\n  return "shown"\n}\n';
    expect(formatSource(source)?.trim()).toBe(source.trim());
  });
});

describe("lowering an expected def", () => {
  it("marks a declaration with no body as required", () => {
    const lowered = parsedFunction("expected def displayImage(path: string): string\n", true);
    expect(lowered.requiredFromHost).toBe(true);
    const missing = elseBranch(lowered)[0] as unknown as { value: { functionName: string } };
    expect(missing.value.functionName).toBe("__hostMissing");
  });

  it("treats a docstring-only body as no fallback", () => {
    const lowered = parsedFunction(
      'expected def displayImage(path: string): string {\n  """\n  Show an image.\n  """\n}\n',
      true,
    );
    expect(lowered.requiredFromHost).toBe(true);
    expect(lowered.docString).toBeDefined();
  });

  it("treats a docstring and a comment as no fallback", () => {
    const lowered = parsedFunction(
      'expected def displayImage(path: string): string {\n  """\n  Show an image.\n  """\n  // TODO: more\n}\n',
      true,
    );
    expect(lowered.requiredFromHost).toBe(true);
  });

  it("moves a fallback body into the else branch", () => {
    const lowered = parsedFunction(
      'expected def displayImage(path: string): string {\n  return "saved"\n}\n',
      true,
    );
    expect(lowered.requiredFromHost).toBeUndefined();
    expect(elseBranch(lowered)[0].type).toBe("returnStatement");
    const fallbackReturn = elseBranch(lowered)[0] as unknown as { value: { type: string } };
    expect(fallbackReturn.value.type).toBe("string");
  });

  it("writes one gate for each listed effect, then the call", () => {
    const lowered = parsedFunction(
      "expected def openUrl(url: string): Result<null> raises <app::open, app::net>\n",
      true,
    );
    const branch = hostBranch(lowered);
    expect(branch.map((node) => node.type)).toEqual(["ifElse", "ifElse", "returnStatement"]);
    const gate = branch[0] as unknown as { thenBody: { type: string; effect: string }[] };
    expect(gate.thenBody[0]).toMatchObject({ type: "interruptStatement", effect: "app::open" });
    const call = branch[2] as unknown as {
      value: {
        functionName: string;
        synthetic: boolean;
        arguments: { type: string; value?: boolean }[];
      };
    };
    expect(call.value.functionName).toBe("__hostCall");
    expect(call.value.synthetic).toBe(true);
    expect(call.value.arguments[3]).toMatchObject({ type: "boolean", value: true });
  });

  it("does not wrap a return type that is not a Result", () => {
    const lowered = parsedFunction("expected def displayImage(path: string): string\n", true);
    const call = hostBranch(lowered)[0] as unknown as {
      value: { arguments: { value?: boolean }[] };
    };
    expect(call.value.arguments[3].value).toBe(false);
  });

  it("refuses a declaration with no body and no return type", () => {
    expect(failureMessage("expected def displayImage(path: string)\n")).toContain(
      EXPECTED_NEEDS_RETURN_TYPE("displayImage"),
    );
  });

  it("refuses a raises clause that names an effect set", () => {
    expect(failureMessage("expected def openUrl(url: string): string raises <*>\n")).toContain(
      EXPECTED_RAISES_MUST_LIST("openUrl"),
    );
  });
});
