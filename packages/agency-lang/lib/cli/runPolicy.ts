import { existsSync, readFileSync } from "fs";
import path from "path";
import type { Policy } from "@/runtime/policy.js";
import { validatePolicy } from "@/runtime/policy.js";
import { builtinPolicy, builtinPolicyNames } from "@/runtime/builtinPolicies.js";
import { layerPolicy, policyOverlayFromFlags } from "@/runtime/policyFlags.js";
import { _libraryPolicyFile } from "@/stdlib/agentPolicyLibrary.js";

export type RunPolicyFlags = {
  policy?: string;
  approve?: string;
  reject?: string;
  interactive?: boolean;
  waitForResponse?: boolean;
  /** `--agency-only`: the program is not trusted, so anything the person's
   *  policy does not decide goes to the person. */
  agencyOnly?: boolean;
  cwd: string;
  /** The agent home. With it, `default` means its policy.json, and a
   *  named policy's id means `policies/<id>.json` in it. */
  home?: string;
};

/** The file `--policy` names in the agent home, after the built-ins:
 *  `default` is policy.json, and an id with a file is that named policy.
 *  Null when it names neither, so the argument is read as a path. */
function fileInHome(policy: string, home: string | undefined): string | null {
  if (home === undefined) return null;
  if (policy === "default") {
    const saved = path.join(home, "policy.json");
    if (!existsSync(saved)) {
      throw new Error(`--policy default reads ${saved}, which doesn't exist yet.`);
    }
    return saved;
  }
  const named = _libraryPolicyFile({ home, id: policy });
  return named.success && existsSync(named.value) ? named.value : null;
}

function loadBase(policy: string | undefined, cwd: string, home?: string): Policy {
  if (!policy) return {};
  const builtin = builtinPolicy(policy, cwd);
  if (builtin) {
    // Clone so inline overlay never mutates the shared built-in object.
    return JSON.parse(JSON.stringify(builtin));
  }
  const inHome = fileInHome(policy, home);
  if (inHome !== null) {
    return loadBase(inHome, cwd);
  }
  if (!existsSync(policy)) {
    throw new Error(
      `unknown policy "${policy}": not a built-in (${builtinPolicyNames().join(
        ", ",
      )}) or a readable file`,
    );
  }
  let raw: string;
  try {
    raw = readFileSync(policy, "utf-8");
  } catch (e) {
    // A read failure (permissions, an ENOENT race after existsSync) is a
    // distinct failure mode from bad JSON — report it as such.
    throw new Error(`could not read policy file ${policy}: ${String(e)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`policy file ${policy} is not valid JSON: ${String(e)}`);
  }
  const valid = validatePolicy(parsed);
  if (!valid.success) {
    throw new Error(`invalid policy file ${policy}: ${valid.error}`);
  }
  return parsed as Policy;
}

/** The rules `--agency-only` puts after the person's own: an interrupt no
 *  rule of theirs decided goes to them, so an approval in the program's own
 *  code settles nothing. The second rule covers interrupts another agent
 *  sent back, which a rule with no `from.` key never matches. */
function undecidedGoesToThePerson(): Policy {
  return {
    "*": [{ action: "propagate" }, { match: { "from.connection": "*" }, action: "propagate" }],
  };
}

/** The resolved run policy. `policyJson` is threaded into the subprocess
 *  environment (AGENCY_RUN_POLICY); `policy` is the same object, exposed so
 *  in-process callers (e.g. `remote call`'s decider) use it without re-parsing
 *  the JSON or rebuilding the policy. */
export type ResolvedRunPolicy = {
  policy: Policy;
  policyJson: string;
  interactive: boolean;
  /** `--wait-for-response`: hold an interrupt nobody settled. */
  waitForResponse: boolean;
};

export function resolveRunPolicy(flags: RunPolicyFlags): ResolvedRunPolicy | null {
  const hasAny =
    !!flags.policy ||
    !!flags.approve ||
    !!flags.reject ||
    !!flags.interactive ||
    !!flags.waitForResponse ||
    !!flags.agencyOnly;
  if (!hasAny) return null;

  // The overlay semantics (rule order, reject-over-approve) live in
  // policyOverlayFromFlags, shared with the agent's flags.
  const fromFlags = policyOverlayFromFlags(
    flags.approve,
    flags.reject,
    loadBase(flags.policy, flags.cwd, flags.home),
  );
  const policy = flags.agencyOnly
    ? layerPolicy({ top: fromFlags, base: undecidedGoesToThePerson() })
    : fromFlags;

  return {
    policy,
    policyJson: JSON.stringify(policy),
    interactive: !!flags.interactive,
    waitForResponse: !!flags.waitForResponse,
  };
}
