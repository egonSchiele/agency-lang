import { describe, it, expect } from "vitest";
import { parseAgency } from "@/parser.js";
import { buildCompilationUnit } from "@/compilationUnit.js";
import { TypescriptPreprocessor } from "@/preprocessors/typescriptPreprocessor.js";
import { TypeScriptBuilder } from "../typescriptBuilder.js";
import { printTs } from "../../ir/prettyPrint.js";

function compileSource(src: string): string {
  const parsed = parseAgency(src, {}, false);
  if (!parsed.success) throw new Error(parsed.message ?? "parse failed");
  const info = buildCompilationUnit(parsed.result);
  const preprocessor = new TypescriptPreprocessor(parsed.result, {}, info);
  const preprocessed = preprocessor.preprocess();
  const builder = new TypeScriptBuilder(undefined, info, "test.agency");
  return printTs(builder.build(preprocessed));
}

// A function of `std::tag` changes the variable its caller named. These are
// the calls that name no variable the compiler can see, which used to
// compile, do nothing, and report success.
describe("calls to std::tag that cannot work", () => {
  it("refuses tag() on a static", () => {
    const source = `import { tag } from "std::tag"
static const FIXED = "fixed"
node main() {
  tag(FIXED, "kind", "credential")
  return FIXED
}
`;
    expect(() => compileSource(source)).toThrow("cannot change the tags of the static 'FIXED'");
  });

  it("refuses it under the name the function was imported as", () => {
    const source = `import { setTags as mark } from "std::tag"
static const FIXED = "fixed"
node main() {
  mark(FIXED, { kind: "credential" })
  return FIXED
}
`;
    expect(() => compileSource(source)).toThrow("mark() cannot change the tags of the static");
  });

  it("allows getTags() and redact() on a static", () => {
    const source = `import { getTags, redact } from "std::tag"
static const FIXED = "fixed"
node main() {
  redact(FIXED)
  return getTags(FIXED)
}
`;
    expect(() => compileSource(source)).not.toThrow();
  });

  it("refuses a std::tag function stored in a variable", () => {
    const source = `import { tag } from "std::tag"
node main() {
  const city = "Rome"
  const tagFunction = tag
  tagFunction(city, "kind", "place")
  return city
}
`;
    expect(() => compileSource(source)).toThrow("can only be called directly");
  });

  it("refuses a std::tag function given to a model as a tool", () => {
    const source = `import { tag } from "std::tag"
node main() {
  const reply = llm("Tag the city", { tools: [tag] })
  return reply
}
`;
    expect(() => compileSource(source)).toThrow("can only be called directly");
  });

  it("leaves a program's own function named tag alone", () => {
    const source = `def tag(value: string): string {
  return value
}
node main() {
  const tagFunction = tag
  return tagFunction("Rome")
}
`;
    expect(() => compileSource(source)).not.toThrow();
  });
});
