// Whether this process runs a program under `--agency-only`, which means the
// program is not trusted (docs/dev/cli/test-cli-sandbox.md). A program it
// compiles gets the same name checks, and a child process it starts gets the
// same Node flags.

import { AGENCY_CARRIER_ON, AGENCY_ONLY } from "../constants.js";
import { isAgencyOnly, turnOnAgencyOnly } from "./agencyOnlyFlag.js";

// The flag itself is browser-safe and lives in `agencyOnlyFlag.ts`; re-exported
// here so callers keep importing it from this module. `agency debug` calls
// `turnOnAgencyOnly`, since it runs the program in its own process.
export { isAgencyOnly, turnOnAgencyOnly };

/** Makes `eval` and the `Function` constructor throw. The compile-time name
 *  check cannot see a property key built at run time, as in `m[a + b]` where
 *  `a + b` is `"constructor"`. See docs/dev/security/roadmap.md, A1. */
const NO_CODE_FROM_STRINGS = "--disallow-code-generation-from-strings";

/** Freezes JavaScript's built-in objects and their prototypes, so a program
 *  that walks to `Array.prototype` (through a runtime-built `__proto__` key
 *  the name check cannot see) cannot replace a method the rest of the process
 *  relies on. Layer 3; see docs/dev/security/roadmap.md, A1. This freezes only
 *  what the language defines: the runtime's own classes are frozen separately
 *  (`AgencyFunction`), and Node's classes (`Buffer`, `URL`, …) and the global
 *  bindings stay writable. No route to them is known: layer 1 refuses the
 *  global names, and no stdlib function hands a program one of Node's
 *  objects to walk from. */
const FROZEN_INTRINSICS = "--frozen-intrinsics";

/** `--frozen-intrinsics` is experimental, so Node prints a warning for it.
 *  This silences it. It silences every experimental warning in the child, not
 *  only this one — an accepted trade for a quiet untrusted run. */
const SILENCE_EXPERIMENTAL = "--disable-warning=ExperimentalWarning";

/** The extra Node flags for a process that runs a program under
 *  `--agency-only`, and none for any other. */
export function agencyOnlyNodeFlags(on: boolean): string[] {
  return on ? [NO_CODE_FROM_STRINGS, FROZEN_INTRINSICS, SILENCE_EXPERIMENTAL] : [];
}

// Read as the file loads, which is before any of the program's code runs.
if (process.env[AGENCY_ONLY] === AGENCY_CARRIER_ON) {
  turnOnAgencyOnly();
}
