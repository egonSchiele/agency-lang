import { describe, it, expect } from "vitest";
import { writeFileSync, unlinkSync } from "fs";
import path from "path";
import os from "os";
import { parseAgency } from "../parser.js";
import { SymbolTable } from "../symbolTable.js";
import { buildCompilationUnit } from "../compilationUnit.js";
import { typeCheck } from "./index.js";
import type { TypeCheckError } from "./types.js";

function errorsFrom(source: string): TypeCheckError[] {
  const file = path.join(
    os.tmpdir(),
    `tc-builtinnamed-${Date.now()}-${Math.random().toString(36).slice(2)}.agency`,
  );
  writeFileSync(file, source);
  try {
    const absPath = path.resolve(file);
    const symbolTable = SymbolTable.build(absPath, {});
    const parseResult = parseAgency(source, {});
    if (!parseResult.success) throw new Error("Parse failed");
    const program = parseResult.result;
    const info = buildCompilationUnit(program, symbolTable, absPath, source);
    return typeCheck(program, {}, info).errors;
  } finally {
    unlinkSync(file);
  }
}

describe("builtin named-arg validation (fork/race shared:)", () => {
  it("accepts shared: true on fork", () => {
    const errors = errorsFrom(
      `node main() { let r = fork([1, 2], shared: true) as _ { return 1 }\n print(r) }`,
    );
    expect(errors).toHaveLength(0);
  });

  it("accepts shared: false on race", () => {
    const errors = errorsFrom(
      `node main() { let r = race([1, 2], shared: false) as _ { return 1 }\n print(r) }`,
    );
    expect(errors).toHaveLength(0);
  });

  it("rejects unknown named arg on fork", () => {
    const errors = errorsFrom(
      `node main() { let r = fork([1, 2], shore: true) as _ { return 1 }\n print(r) }`,
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /shore/.test(e.message))).toBe(true);
  });

  it("rejects duplicate named arg on fork (Copilot #3)", () => {
    const errors = errorsFrom(
      `node main() { let r = fork([1, 2], shared: true, shared: false) as _ { return 1 }\n print(r) }`,
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /duplicate/i.test(e.message) && /shared/.test(e.message))).toBe(true);
  });

  it("rejects duplicate named arg on race (Copilot #3)", () => {
    const errors = errorsFrom(
      `node main() { let r = race([1, 2], shared: true, shared: true) as _ { return 1 }\n print(r) }`,
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /duplicate/i.test(e.message) && /shared/.test(e.message))).toBe(true);
  });

  it("rejects non-boolean shared: value on fork (Copilot #4)", () => {
    const errors = errorsFrom(
      `node main() { let r = fork([1, 2], shared: "yes") as _ { return 1 }\n print(r) }`,
    );
    expect(errors.length).toBeGreaterThan(0);
    // Should mention the expected type
    expect(errors.some((e) => /boolean/i.test(e.message))).toBe(true);
  });

  it("rejects non-boolean shared: value on race (Copilot #4)", () => {
    const errors = errorsFrom(
      `node main() { let r = race([1, 2], shared: 42) as _ { return 1 }\n print(r) }`,
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /boolean/i.test(e.message))).toBe(true);
  });
});

describe("builtin named-arg validation (llm options)", () => {
  it.each([
    "openAiCompat",
    "openRouter",
    "deepInfra",
    "liteLlm",
    "mlx",
    "ollama",
    "typesafe",
    "laya",
  ])("accepts a per-call %s base URL in an options object and named argument", (provider) => {
    for (const options of [
      `{ baseUrl: { ${provider}: "http://localhost:8000/v1" } }`,
      `baseUrl: { ${provider}: "http://localhost:8000/v1" }`,
    ]) {
      expect(errorsFrom(`node main() { let r = llm("hi", ${options})\n print(r) }`)).toEqual([]);
    }
  });

  it.each(['"http://localhost:8000/v1"', "{ openAiCompat: 42 }"])(
    "rejects an invalid baseUrl value: %s",
    (value) => {
      expect(
        errorsFrom(`node main() { let r = llm("hi", { baseUrl: ${value} }) }`).length,
      ).toBeGreaterThan(0);
    },
  );

  it("accepts the key and URL for a local decision server on one call", () => {
    expect(
      errorsFrom(`node main() {
      const spam: boolean = llm("Is this spam?", {
        model: "english", provider: "typesafe",
        baseUrl: { typesafe: "http://localhost:8000" },
        apiKey: { typesafe: "unused" }
      })
      print(spam)
    }`),
    ).toEqual([]);
  });

  it("accepts rawAttributes as an option and a named argument", () => {
    for (const options of [
      `{ rawAttributes: { provider: { order: ["z-ai"] } } }`,
      `rawAttributes: { top_k: 5 }`,
    ]) {
      expect(errorsFrom(`node main() { let r = llm("hi", ${options})\n print(r) }`)).toEqual([]);
    }
  });

  it("accepts every openRouter provider preference", () => {
    // Lists each field of smoltalk's OpenRouterProviderPreferences once, so a
    // field added there and forgotten in builtins.ts fails here.
    expect(
      errorsFrom(`node main() {
      let r = llm("hi", { openRouter: { provider: {
        order: ["z-ai", "fireworks"], only: ["z-ai"], ignore: ["open-inference"],
        allowFallbacks: false, requireParameters: true, dataCollection: "deny",
        sort: "throughput", quantizations: ["fp8"]
      } } })
      print(r)
    }`),
    ).toEqual([]);
  });

  it.each([`{ provider: { sort: "cheapest" } }`, `{ provider: { order: "z-ai" } }`])(
    "rejects bad openRouter options: %s",
    (value) => {
      expect(
        errorsFrom(`node main() { let r = llm("hi", { openRouter: ${value} }) }`).length,
      ).toBeGreaterThan(0);
    },
  );

  it("accepts a known option as a named arg", () => {
    const errors = errorsFrom(`node main() { let r = llm("hi", model: "gpt-4o-mini")\n print(r) }`);
    expect(errors).toHaveLength(0);
  });

  it("accepts several known options as named args", () => {
    const errors = errorsFrom(
      `node main() { let r = llm("hi", model: "gpt-4o-mini", maxTokens: 50, hostedTools: ["web_search"])\n print(r) }`,
    );
    expect(errors).toHaveLength(0);
  });

  it("rejects an unknown option named arg", () => {
    const errors = errorsFrom(`node main() { let r = llm("hi", modle: "gpt-4o-mini")\n print(r) }`);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /modle/.test(e.message))).toBe(true);
  });

  it("rejects a wrongly-typed option named arg", () => {
    const errors = errorsFrom(`node main() { let r = llm("hi", maxTokens: "big")\n print(r) }`);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /number/i.test(e.message))).toBe(true);
  });

  it("rejects prototype-chain names as options (no prototype pollution)", () => {
    const errors = errorsFrom(`node main() { let r = llm("hi", __proto__: "x")\n print(r) }`);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /__proto__/.test(e.message))).toBe(true);
  });

  it("rejects 'constructor' as an option (no prototype-chain match)", () => {
    const errors = errorsFrom(`node main() { let r = llm("hi", constructor: "x")\n print(r) }`);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => /constructor/.test(e.message))).toBe(true);
  });
});

describe("llm() messages option", () => {
  it("accepts messages: as a named argument", () => {
    const errors = errorsFrom(
      `node main() { let r = llm("hi", messages: [{ role: "user", content: "earlier" }])\n print(r) }`,
    );
    expect(errors).toHaveLength(0);
  });

  it("accepts messages: in the options object", () => {
    const errors = errorsFrom(
      `node main() { let r = llm("hi", { messages: [{ role: "user", content: "earlier" }] })\n print(r) }`,
    );
    expect(errors).toHaveLength(0);
  });

  it("rejects a message without a role", () => {
    const errors = errorsFrom(
      `node main() { let r = llm("hi", messages: [{ content: "earlier" }])\n print(r) }`,
    );
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe("llm() validationRetries option", () => {
  it("accepts validationRetries on llm()", () => {
    const errors = errorsFrom(
      `node main() {\n  const r: string = llm("hi", { validationRetries: 2 })\n  print(r)\n}`,
    );
    const unknown = errors.filter((e) => e.message.includes("Unknown property"));
    expect(unknown).toHaveLength(0);
  });

  it("accepts validationRetries on setLlmOptions", () => {
    const errors = errorsFrom(
      `import { setLlmOptions } from "std::llm"\nnode main() {\n  setLlmOptions({ validationRetries: 2 })\n}`,
    );
    const unknown = errors.filter((e) => e.message.includes("Unknown property"));
    expect(unknown).toHaveLength(0);
  });

  it("accepts stream on setLlmOptions", () => {
    const errors = errorsFrom(
      `import { setLlmOptions } from "std::llm"\nnode main() {\n  setLlmOptions({ stream: true })\n}`,
    );
    const unknown = errors.filter((e) => e.message.includes("Unknown property"));
    expect(unknown).toHaveLength(0);
  });
});

describe("builtin named-arg validation (the type option)", () => {
  it("accepts type in an options object and as a named argument", () => {
    for (const options of [`{ type: "decision" }`, `type: "text"`]) {
      const source = `node main() {\n  const spam: boolean = llm("Is this spam?", ${options})\n  print(spam)\n}`;
      expect(errorsFrom(source)).toEqual([]);
    }
  });

  it("refuses a type that is neither decision nor text", () => {
    const errors = errorsFrom(`node main() { let r = llm("hi", { type: "yes" }) }`);
    expect(errors.map((e) => e.message)).toEqual([
      expect.stringContaining(`Argument type '{ type: "yes" }' is not assignable`),
    ]);
  });

  it("refuses type on setLlmOptions, where it would turn every later call into one", () => {
    const errors = errorsFrom(
      `import { setLlmOptions } from "std::llm"\nnode main() {\n  setLlmOptions({ type: "decision" })\n}`,
    );
    expect(errors.map((e) => e.message)).toEqual([
      "Unknown property 'type' on type 'LlmDefaults' (call to 'setLlmOptions').",
    ]);
  });
});
