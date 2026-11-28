import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { describe, it, expect } from "vitest";
import { _resolveRunPolicy } from "./runPolicy.js";
import { builtinPolicy } from "../runtime/builtinPolicies.js";

describe("_resolveRunPolicy", () => {
  it("gives null when no flag is given", () => {
    expect(_resolveRunPolicy({}, "/x")).toEqual({ success: true, value: null });
  });

  it("approves what --approve names", () => {
    const result = _resolveRunPolicy({ approve: "std::read" }, "/x");
    expect(result.success && result.value?.["std::read"]).toEqual([{ action: "approve" }]);
  });

  it("gives a built-in policy's rules", () => {
    const result = _resolveRunPolicy({ policy: "minimal" }, "/x");
    expect(result.success && result.value).toEqual(builtinPolicy("minimal", "/x"));
  });

  it("fails on an unknown policy name", () => {
    const result = _resolveRunPolicy({ policy: "bogus" }, "/x");
    expect(!result.success && result.error).toMatch(/unknown policy "bogus"/);
  });
});

describe("_resolveRunPolicy with an agent home", () => {
  const strict = { "std::write": [{ action: "reject" }] };
  const saved = { "std::read": [{ action: "approve" }] };

  function withHome(fn: (home: string) => void): void {
    const home = mkdtempSync(path.join(tmpdir(), "named-policy-"));
    try {
      fn(home);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  function writePolicy(file: string, policy: unknown): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(policy));
  }

  it("--policy strict resolves the library file when home is given", () => {
    withHome((home) => {
      writePolicy(path.join(home, "policies", "strict.json"), strict);
      expect(_resolveRunPolicy({ policy: "strict" }, "/x", home)).toEqual({
        success: true,
        value: strict,
      });
    });
  });

  it("--policy default resolves policy.json when home is given", () => {
    withHome((home) => {
      writePolicy(path.join(home, "policy.json"), saved);
      expect(_resolveRunPolicy({ policy: "default" }, "/x", home)).toEqual({
        success: true,
        value: saved,
      });
    });
  });

  it("--policy default with no policy.json yet says so", () => {
    withHome((home) => {
      const result = _resolveRunPolicy({ policy: "default" }, "/x", home);
      expect(!result.success && result.error).toBe(
        `--policy default reads ${path.join(home, "policy.json")}, which doesn't exist yet.`,
      );
    });
  });

  it("--policy strict without home is still an unknown policy", () => {
    withHome((home) => {
      writePolicy(path.join(home, "policies", "strict.json"), strict);
      const result = _resolveRunPolicy({ policy: "strict" }, "/x");
      expect(!result.success && result.error).toMatch(/unknown policy "strict"/);
    });
  });

  it("a built-in name beats a library file of the same name", () => {
    withHome((home) => {
      writePolicy(path.join(home, "policies", "minimal.json"), strict);
      const result = _resolveRunPolicy({ policy: "minimal" }, "/x", home);
      expect(result.success && result.value).toEqual(builtinPolicy("minimal", "/x"));
    });
  });

  it("a library policy that is not valid fails, naming its file", () => {
    withHome((home) => {
      writePolicy(path.join(home, "policies", "broken.json"), { "std::write": "nope" });
      const result = _resolveRunPolicy({ policy: "broken" }, "/x", home);
      expect(!result.success && result.error).toMatch(/broken\.json/);
    });
  });
});
