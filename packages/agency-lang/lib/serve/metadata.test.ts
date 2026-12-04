import { describe, expect, it, afterAll, beforeAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { collectServeMetadata } from "./metadata.js";
import { moduleIdFor } from "../config/moduleId.js";

// A small self-contained agent: one exported node that raises a structured
// interrupt effect (app::confirm). No stdlib import needed, LLM-free.
// Verified by running the full type-check pipeline (SymbolTable.build →
// parseAgency → buildCompilationUnit → typeCheck) on this exact source from an
// os.tmpdir() file with an empty config: it yields
// interruptEffectsByFunction.main = [{ effect: "app::confirm" }]. (The parser
// alone — `pnpm run ast` — does NOT produce the effect map; the type checker
// does, so it must be verified there.)
const AGENT_SOURCE = `
export node main(x: string) {
  raise app::confirm("proceed?")
  return x
}

export def helper(n: number): number {
  return n
}
`;

let tmpDir: string;
let filePath: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "serve-meta-"));
  filePath = path.join(tmpDir, "agent.agency");
  fs.writeFileSync(filePath, AGENT_SOURCE, "utf-8");
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("collectServeMetadata", () => {
  it("returns the exported node names", () => {
    const meta = collectServeMetadata({ filePath, config: {} });
    expect(meta.exportedNodeNames).toContain("main");
  });

  it("returns the exported function names", () => {
    const meta = collectServeMetadata({ filePath, config: {} });
    expect(meta.exportedFunctionNames).toEqual(["helper"]);
    expect(meta.exportedNodeNames).not.toContain("helper");
  });

  it("returns the id the compiler bakes into the compiled file, from any folder", () => {
    // Discovery keeps a function only when its compiled `module` equals this
    // id. A server started from a subfolder of the project must still get
    // the path from the project's root, or it would serve no endpoints.
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "serve-meta-root-"));
    try {
      fs.mkdirSync(path.join(projectDir, "src"));
      fs.writeFileSync(path.join(projectDir, "package.json"), "{}");
      const nested = path.join(projectDir, "src", "agent.agency");
      fs.writeFileSync(nested, AGENT_SOURCE, "utf-8");
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(path.join(projectDir, "src"));
      try {
        expect(collectServeMetadata({ filePath: nested, config: {} }).moduleId).toBe(
          moduleIdFor(nested),
        );
        expect(moduleIdFor(nested)).toBe("src/agent.agency");
      } finally {
        cwd.mockRestore();
      }
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("returns an interruptEffectsByName map (main raises app::confirm)", () => {
    const meta = collectServeMetadata({ filePath, config: {} });
    expect(meta.interruptEffectsByName).toBeTypeOf("object");
    const mainEffects = (meta.interruptEffectsByName["main"] ?? []).map((e) => e.effect);
    expect(mainEffects).toContain("app::confirm");
  });
});
