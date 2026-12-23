import { rulesFor, type Policy, type PolicyRule } from "./policy.js";
import { builtinEffectSets, expandEffectNames } from "./effectSets.js";

/** Split a flag's effect list on commas and/or whitespace, so
 *  `--approve "std::read, std::ls"`, `--approve std::read,std::ls`, and
 *  `--approve "std::read std::ls"` all work. */
export function splitEffects(list: string | undefined): string[] {
  if (!list) {
    return [];
  }
  return list.split(/[\s,]+/).filter((s) => s.length > 0);
}

/** Joins the values of a flag given more than once, so
 *  `--approve std::read --approve std::write` means the same as
 *  `--approve std::read,std::write`. Commander calls this with each value
 *  and what the earlier ones joined to. Without it, commander keeps only
 *  the last value, and the effects named before it are dropped silently. */
export function joinEffectFlags(value: string, previous: string | undefined): string {
  return previous === undefined || previous === "" ? value : `${previous},${value}`;
}

/** Expand any built-in effect-set names in a flag's effect list to
 *  their member effects. A name with `::` is always a plain effect. A
 *  bare name that matches no set passes through as an effect name — bare
 *  effect declarations are legal, and the bare `interrupt("msg")` form
 *  raises the effect named "unknown", so an unmatched bare name must
 *  keep working; a near-miss of a set name gets a stderr warning. */
function expandSetNames(names: string[], flag: string): string[] {
  if (names.every((name) => name.includes("::"))) {
    return names;
  }
  const sets = builtinEffectSets();
  for (const name of names) {
    if (name.includes("::") || sets[name] !== undefined) {
      continue;
    }
    const near = nearMissSetName(name, Object.keys(sets));
    if (near !== null) {
      console.error(
        `Warning: "${name}" in ${flag} matches no built-in effect set. Did you mean ${near}? It was kept as a plain effect name.`,
      );
    }
  }
  return expandEffectNames(names);
}

/** A set name this one probably meant: a case-only mismatch, or one edit
 *  (insert, delete, or replace) away. Also used by `agency effects` for
 *  its unknown-name error. */
export function nearMissSetName(name: string, setNames: string[]): string | null {
  const exact = setNames.find((s) => s.toLowerCase() === name.toLowerCase());
  if (exact !== undefined) {
    return exact;
  }
  return setNames.find((s) => withinOneEdit(name.toLowerCase(), s.toLowerCase())) ?? null;
}

function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) {
    return false;
  }
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) {
    i += 1;
  }
  // Skip one edit at the first mismatch; the remainders must match.
  const restA = a.length > b.length ? a.slice(i + 1) : a.slice(a.length === b.length ? i + 1 : i);
  const restB = b.length > a.length ? b.slice(i + 1) : b.slice(a.length === b.length ? i + 1 : i);
  return restA === restB;
}

/** Overlay blanket rules from `--approve` / `--reject` flag values onto a
 *  base policy. Returns a new policy; `base` is not mutated. A flag value
 *  holds effect names and effect-set names; sets expand to their
 *  member effects (see expandSetNames).
 *
 *  Each affected effect's rule list is built in one construction so
 *  precedence is visible in the literal, not implied by statement order:
 *  reject rule, then approve rule, and `layerPolicy` puts the base's own
 *  rules after them. Reject-ahead-of-approve is how overlap resolves to
 *  reject under checkPolicy's first-match-wins — and you cannot break it
 *  by reordering statements.
 *
 *  Shared by `agency run` (via `resolveRunPolicy`) and the agent's flags. */
export function policyOverlayFromFlags(
  approve: string | undefined,
  reject: string | undefined,
  base: Policy,
): Policy {
  const approved = expandSetNames(splitEffects(approve), "--approve");
  const rejected = expandSetNames(splitEffects(reject), "--reject");
  // Null-prototype, for the reason `layerPolicy` gives.
  const flagRules: Policy = Object.create(null);
  const rejectRule: PolicyRule = { action: "reject" };
  const approveRule: PolicyRule = { action: "approve" };
  const affected = [...approved, ...rejected].filter((e, i, a) => a.indexOf(e) === i);
  for (const effect of affected) {
    flagRules[effect] = [
      ...(rejected.includes(effect) ? [rejectRule] : []),
      ...(approved.includes(effect) ? [approveRule] : []),
    ];
  }
  return layerPolicy({ top: flagRules, base });
}

/** `base` with `top`'s rules laid over it. For each effect `top` names,
 *  its rules go ahead of the base's own, so under first-match-wins they
 *  are tried first. An effect only `base` names keeps its rules. Returns a
 *  new policy; neither argument is changed.
 *
 *  ```ts
 *  layerPolicy({
 *    top: { "std::bash": [{ action: "approve" }] },
 *    base: { "std::bash": [{ action: "reject" }], "std::read": [...] },
 *  });
 *  // { "std::bash": [approve, reject], "std::read": [...] }
 *  ```
 *
 *  The result has a null prototype: effect names can come straight from a
 *  CLI flag, and on a plain object a name like "toString" would read an
 *  inherited function out of `policy[effect]` below, and "__proto__" would
 *  be a prototype write instead of a key. */
export function layerPolicy(args: { top: Policy; base: Policy }): Policy {
  const { top, base } = args;
  const policy: Policy = Object.assign(Object.create(null), base);
  for (const effect of Object.keys(top)) {
    policy[effect] = [...top[effect], ...rulesFor(policy, effect)];
  }
  return policy;
}
