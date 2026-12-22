import { describe, it, expect } from "vitest";
import { parseAgency } from "../parser.js";
import { TypeScriptBuilder } from "./typescriptBuilder.js";
import { TypescriptPreprocessor } from "@/preprocessors/typescriptPreprocessor.js";
import { buildCompilationUnit } from "@/compilationUnit.js";
import { printTs } from "../ir/prettyPrint.js";
import type { AgencyConfig } from "@/config/config.js";

type Files = { outputFile: string; configDir: string };

function generate(source: string, config?: Partial<AgencyConfig>, files?: Files): string {
  const parseResult = parseAgency(source, {}, false);
  if (!parseResult.success) throw new Error(`Failed to parse: ${parseResult.message}`);
  const info = buildCompilationUnit(parseResult.result);
  const preprocessor = new TypescriptPreprocessor(parseResult.result, {}, info);
  const pre = preprocessor.preprocess();
  const builder = new TypeScriptBuilder(
    config as AgencyConfig,
    info,
    "test.agency",
    files?.outputFile,
    undefined,
    files?.configDir,
  );
  return printTs(builder.build(pre));
}

const PROGRAM = "node main() {\n  const x = 1\n}\n";

describe("providerModules codegen", () => {
  it("bakes client.providerModules into the RuntimeContext args", () => {
    const out = generate(PROGRAM, {
      client: { providerModules: ["./llama-setup.mjs", "/abs/two.mjs"] },
    });
    expect(out).toContain("providerModules");
    expect(out).toContain('"./llama-setup.mjs"');
    expect(out).toContain('"/abs/two.mjs"');
  });

  it("omits providerModules when not configured", () => {
    const out = generate(PROGRAM);
    expect(out).not.toContain("providerModules");
  });
});

describe("sandbox.trustedModules codegen", () => {
  const config = {
    sandbox: { trustedModules: [{ source: "src/agent", compiled: "dist/agent" }] },
  };

  it("bakes each path from the compiled file, read against the config's folder", () => {
    const out = generate(PROGRAM, config, { outputFile: "/p/dist/main.js", configDir: "/p" });
    expect(out).toContain('source: path.join(__dirname, "../src/agent")');
    expect(out).toContain('compiled: path.join(__dirname, "agent")');
  });

  it("reads the entries against the config's folder for a file in a nested folder", () => {
    const out = generate(PROGRAM, config, {
      outputFile: "/p/examples/demo/main.js",
      configDir: "/p",
    });
    expect(out).toContain('source: path.join(__dirname, "../../src/agent")');
  });

  it("bakes none for code with no output file", () => {
    expect(generate(PROGRAM, config)).not.toContain("trustedModules");
  });

  it("omits trustedModules when not configured", () => {
    expect(generate(PROGRAM)).not.toContain("trustedModules");
  });
});
