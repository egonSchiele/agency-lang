import { describe, it, expect } from "vitest";
import { nodeHost } from "../host/node/nodeHost.js";
import { writeFileSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { resolveRunPolicy } from "./runPolicy.js";
import { readScopeRules } from "../runtime/builtinPolicies.js";
import { checkPolicy, checkPolicyExplicit } from "../runtime/policy.js";
import { builtinPolicy } from "../runtime/builtinPolicies.js";
import { agentHomeDir } from "../runtime/agentHome.js";
import { resolvePolicyDirs } from "../runtime/policyDirs.js";

describe("resolveRunPolicy", () => {
  it("returns null when no policy flags are set", () => {
    expect(resolveRunPolicy({ cwd: "/x" })).toBeNull();
  });

  it("resolves a built-in name", () => {
    const r = resolveRunPolicy({ policy: "recommended", cwd: "/x" });
    const p = JSON.parse(r!.policyJson);
    expect(p["std::grep"]).toEqual(readScopeRules());
    expect(r!.interactive).toBe(false);
  });

  it("loads and validates a policy file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pol-"));
    const file = path.join(dir, "p.json");
    writeFileSync(file, JSON.stringify({ "std::read": [{ action: "approve" }] }));
    const r = resolveRunPolicy({ policy: file, cwd: "/x" });
    expect(JSON.parse(r!.policyJson)["std::read"]).toEqual([{ action: "approve" }]);
  });

  it("throws on an unknown name that is not a file", () => {
    expect(() => resolveRunPolicy({ policy: "bogus", cwd: "/x" })).toThrow(/bogus/);
  });

  it("throws on an invalid policy file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pol-"));
    const file = path.join(dir, "bad.json");
    writeFileSync(file, JSON.stringify({ "std::read": "nope" }));
    expect(() => resolveRunPolicy({ policy: file, cwd: "/x" })).toThrow();
  });

  it("builds a standalone policy from inline --approve/--reject", () => {
    const r = resolveRunPolicy({
      approve: "std::read, std::ls",
      reject: "std::write",
      cwd: "/x",
    });
    const p = JSON.parse(r!.policyJson);
    expect(p["std::read"]).toEqual([{ action: "approve" }]);
    expect(p["std::ls"]).toEqual([{ action: "approve" }]);
    expect(p["std::write"]).toEqual([{ action: "reject" }]);
  });

  it("splits effect lists on commas and/or whitespace", () => {
    const r = resolveRunPolicy({ approve: "std::read std::ls,std::grep", cwd: "/x" });
    const p = JSON.parse(r!.policyJson);
    expect(p["std::read"]).toEqual([{ action: "approve" }]);
    expect(p["std::ls"]).toEqual([{ action: "approve" }]);
    expect(p["std::grep"]).toEqual([{ action: "approve" }]);
  });

  it("layers inline over a built-in base, inline first", () => {
    const r = resolveRunPolicy({
      policy: "recommended",
      reject: "std::read",
      cwd: "/x",
    });
    const p = JSON.parse(r!.policyJson);
    // reject rule prepended ahead of the built-in's approve rules
    expect(p["std::read"].slice(0, 1 + readScopeRules().length)).toEqual([
      { action: "reject" },
      ...readScopeRules(),
    ]);
  });

  it("rejects on overlap: reject rule sits ahead of approve", () => {
    const r = resolveRunPolicy({
      approve: "std::write",
      reject: "std::write",
      cwd: "/x",
    });
    const p = JSON.parse(r!.policyJson);
    expect(p["std::write"][0]).toEqual({ action: "reject" });
  });

  it("installs a handler for --interactive alone (empty base)", () => {
    const r = resolveRunPolicy({ interactive: true, cwd: "/x" });
    expect(r).not.toBeNull();
    expect(JSON.parse(r!.policyJson)).toEqual({});
    expect(r!.interactive).toBe(true);
  });

  // The empty policy is what installs the root handler, and so what keeps
  // the endpoint from reporting the interrupt and exiting.
  it("installs a handler for --wait-for-response alone (empty base)", () => {
    const r = resolveRunPolicy({ waitForResponse: true, cwd: "/x" });
    expect(r).not.toBeNull();
    expect(JSON.parse(r!.policyJson)).toEqual({});
    expect(r!.waitForResponse).toBe(true);
    expect(r!.interactive).toBe(false);
  });

  // with-writes is built on `.`, which the matcher reads as the run's
  // folder, so the home-folder guard covers a run started in `~`.
  it("builds the 'with-writes' scope on `.`, the run's folder", () => {
    const r = resolveRunPolicy({ policy: "with-writes", cwd: "/work" });
    const p = JSON.parse(r!.policyJson);
    // The project scope, and the agent's scratch folders, the one write
    // `recommended` underneath approves. The rules ahead of them leave the
    // agent's policy files to the prompt.
    const write: { action: string; match?: Record<string, string> }[] = p["std::write"];
    expect(write.filter((rule) => rule.action === "approve")).toEqual([
      { match: { dir: "{<agent-home>/scratch/*,<agent-home>/scratch/*/**}" }, action: "approve" },
      { match: { dir: "{.,./**}" }, action: "approve" },
    ]);
    expect(write[write.length - 1]).toEqual({
      match: { dir: "{.,./**}" },
      action: "approve",
    });
  });

  it("leaves base rules for unaffected effects untouched", () => {
    const r = resolveRunPolicy({
      policy: "recommended",
      reject: "std::read",
      cwd: "/x",
    });
    const p = JSON.parse(r!.policyJson);
    // std::grep (in base, not in inline flags) keeps its built-in rules
    expect(p["std::grep"]).toEqual(readScopeRules());
    // The flag goes in front of the base rules rather than replacing
    // them. Its catch-all reject matches first, so `--reject std::read`
    // still rejects the settings read `recommended` approves on its own.
    expect(p["std::read"][0]).toEqual({ action: "reject" });
    expect(p["std::read"].length).toBe(readScopeRules().length + 2);
    expect(
      checkPolicy(
        p,
        {
          effect: "std::read",
          message: "read settings?",
          data: { dir: agentHomeDir(nodeHost()), filename: "settings.json" },
          origin: "test",
        },
        resolvePolicyDirs(nodeHost()),
      ),
    ).toEqual({ type: "reject" });
  });

  it("exposes the parsed policy, matching its JSON, for in-process callers", () => {
    const result = resolveRunPolicy({ approve: "std::read", cwd: process.cwd() });
    expect(result).not.toBeNull();
    // Same object the JSON was serialized from — built once, not re-parsed.
    expect(result!.policy).toEqual(JSON.parse(result!.policyJson));
    expect(result!.policy["std::read"]).toEqual([{ action: "approve" }]);
  });
});

describe("resolveRunPolicy under --agency-only", () => {
  const TO_THE_PERSON = [
    { action: "propagate" },
    { match: { "from.connection": "*" }, action: "propagate" },
  ];
  const dirs = resolvePolicyDirs(nodeHost());
  const raised = (effect: string) => ({ effect, message: "m", data: {}, origin: "test" });
  const fromAnAgent = (effect: string) => ({
    ...raised(effect),
    from: { name: "other", connection: "c1", address: "http://x", groups: [], via: [] },
  });

  it("with no policy flag, sends every interrupt to the person", () => {
    const resolved = resolveRunPolicy({ agencyOnly: true, cwd: "/x" });
    expect(resolved!.policy).toEqual({ "*": TO_THE_PERSON });
    expect(checkPolicyExplicit(resolved!.policy, raised("std::write"), dirs)).toEqual({
      type: "propagate",
    });
    expect(checkPolicyExplicit(resolved!.policy, fromAnAgent("std::bash"), dirs)).toEqual({
      type: "propagate",
    });
  });

  it("puts the two rules after the person's own, so --reject '*' still rejects", () => {
    const resolved = resolveRunPolicy({ agencyOnly: true, reject: "*", cwd: "/x" });
    expect(resolved!.policy["*"]).toEqual([{ action: "reject" }, ...TO_THE_PERSON]);
    expect(checkPolicyExplicit(resolved!.policy, raised("std::write"), dirs)).toEqual({
      type: "reject",
    });
    expect(checkPolicyExplicit(resolved!.policy, fromAnAgent("std::write"), dirs)).toEqual({
      type: "propagate",
    });
  });

  it("keeps an approve rule, and sends what it does not cover to the person", () => {
    const resolved = resolveRunPolicy({ agencyOnly: true, approve: "std::read", cwd: "/x" });
    expect(resolved!.policy["std::read"]).toEqual([{ action: "approve" }]);
    expect(checkPolicyExplicit(resolved!.policy, raised("std::read"), dirs)).toEqual({
      type: "approve",
    });
    expect(checkPolicyExplicit(resolved!.policy, raised("std::write"), dirs)).toEqual({
      type: "propagate",
    });
  });

  it("leaves every rule of a named policy as it is", () => {
    const base = builtinPolicy("recommended", "/x")!;
    const resolved = resolveRunPolicy({ agencyOnly: true, policy: "recommended", cwd: "/x" });
    const { "*": catchAll, ...named } = resolved!.policy;
    const { "*": baseCatchAll, ...baseNamed } = base;
    expect(named).toEqual(baseNamed);
    expect(catchAll).toEqual([...(baseCatchAll ?? []), ...TO_THE_PERSON]);
  });

  it("adds nothing without the flag", () => {
    expect(resolveRunPolicy({ agencyOnly: false, cwd: "/x" })).toBeNull();
    expect(resolveRunPolicy({ approve: "std::read", cwd: "/x" })!.policy["*"]).toBeUndefined();
  });
});
