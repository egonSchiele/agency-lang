import { describe, expect, it } from "vitest";
import { recommendedAutoApprovePolicy, withWritesPolicy } from "./builtinPolicies.js";
import { checkPolicyExplicit, type PolicyDirs } from "./policy.js";
import { SANDBOX_RULE, withSandboxRule } from "./sandboxRule.js";

const dirs: PolicyDirs = {
  cwd: "/work",
  agentHome: "/home/me/.agency-agent",
  home: "/home/me",
  agencyInstallDir: null,
};

const asked = (effect: string, data: object, origin = "std::safeBash") => ({
  effect,
  message: "",
  data,
  origin,
});

const policy = withSandboxRule(recommendedAutoApprovePolicy);
const leave = asked("std::bash::outsideSandbox", {
  command: "npm install",
  cwd: "/x",
  reason: "needs the registry",
});

describe("withSandboxRule", () => {
  it("approves a sandboxed command the policy has no rule for", () => {
    const question = asked("std::exec", { command: "pnpm", sandboxed: true });
    expect(checkPolicyExplicit(policy, question, dirs)?.type).toBe("approve");
  });

  it("leaves an unsandboxed one alone", () => {
    const question = asked("std::exec", { command: "pnpm", sandboxed: false });
    expect(checkPolicyExplicit(policy, question, dirs)).toBeNull();
  });

  it("does not approve another module's question", () => {
    const question = asked("std::exec", { command: "pnpm", sandboxed: true }, "./tool.agency");
    expect(checkPolicyExplicit(policy, question, dirs)).toBeNull();
  });

  it("does not approve leaving the sandbox by itself", () => {
    expect(checkPolicyExplicit(withSandboxRule({}), leave, dirs)).toBeNull();
    expect(checkPolicyExplicit(withSandboxRule(withWritesPolicy("/x")), leave, dirs)?.type).toBe(
      "approve",
    );
  });

  it("a reject rule for the effect wins", () => {
    const strict = withSandboxRule({
      ...recommendedAutoApprovePolicy,
      "std::exec": [{ match: { command: "pnpm" }, action: "reject" }],
    });
    const question = asked("std::exec", { command: "pnpm", sandboxed: true });
    expect(checkPolicyExplicit(strict, question, dirs)?.type).toBe("reject");
  });

  it("goes after the policy's own wildcard rules", () => {
    expect(withSandboxRule({ "*": [{ action: "reject" }] })["*"]).toEqual([
      { action: "reject" },
      SANDBOX_RULE,
    ]);
  });

  it("does not change the policy it was given, and adds the rule once", () => {
    const before = structuredClone(recommendedAutoApprovePolicy);
    const twice = withSandboxRule(withSandboxRule(recommendedAutoApprovePolicy));
    expect(recommendedAutoApprovePolicy).toEqual(before);
    expect(twice["*"]).toEqual([SANDBOX_RULE]);
  });
});

describe("leaving the sandbox", () => {
  it("recommended approves it", () => {
    expect(checkPolicyExplicit(recommendedAutoApprovePolicy, leave, dirs)?.type).toBe("approve");
  });
});
