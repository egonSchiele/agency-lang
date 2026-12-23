// The rule that approves a shell command Safe Bash runs in the host's
// sandbox. A program adds it to the policy it gives a run while its
// sandbox is on; no policy file holds it. docs/dev/stdlib/safe-bash.md,
// "The sandbox", says why it is safe and what it does not approve.

import { rulesFor, type Policy, type PolicyRule } from "./policy.js";

/** Approves a question Safe Bash raised for a step it runs sandboxed. The
 *  origin is set by the compiler from the module's path, so code outside
 *  the stdlib cannot raise a question this rule approves. */
export const SANDBOX_RULE: PolicyRule = {
  match: { sandboxed: "true", origin: "std::safeBash" },
  action: "approve",
};

/** `policy` with the sandbox rule last in its "*" rules, so the effect's
 *  own rules and the policy's own wildcard rules are read first. A new
 *  object; `policy` is not changed. */
export function withSandboxRule(policy: Policy): Policy {
  const wildcard = rulesFor(policy, "*").filter((rule) => !isSandboxRule(rule));
  return { ...policy, "*": [...wildcard, SANDBOX_RULE] };
}

function isSandboxRule(rule: PolicyRule): boolean {
  return JSON.stringify(rule) === JSON.stringify(SANDBOX_RULE);
}
