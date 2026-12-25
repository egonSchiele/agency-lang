// Whether this process runs a program under `--agency-only`, which means the
// program is not trusted (docs/dev/cli/test-cli-sandbox.md). A program it
// compiles gets the same name checks, and a child process it starts gets the
// same Node flag.

import { AGENCY_CARRIER_ON, AGENCY_ONLY } from "../constants.js";
import { processSlot } from "./processSlot.js";

/** Makes `eval` and the `Function` constructor throw. The compile-time name
 *  check cannot see a property key built at run time, as in `m[a + b]` where
 *  `a + b` is `"constructor"`. See docs/dev/security/roadmap.md, A1. */
const NO_CODE_FROM_STRINGS = "--disallow-code-generation-from-strings";

const agencyOnly = processSlot<boolean>("agency.agencyOnly", () => false);

/** The setting can turn on and never off, so a program that clears the
 *  variable with `setEnv` changes nothing. `agency debug` calls this, since
 *  it runs the program in its own process. Every other process reads the
 *  variable below. */
export function turnOnAgencyOnly(): void {
  agencyOnly.set(true);
}

export function isAgencyOnly(): boolean {
  return agencyOnly.get();
}

/** The extra Node flags for a process that runs a program under
 *  `--agency-only`, and none for any other. */
export function agencyOnlyNodeFlags(on: boolean): string[] {
  return on ? [NO_CODE_FROM_STRINGS] : [];
}

// Read as the file loads, which is before any of the program's code runs.
if (process.env[AGENCY_ONLY] === AGENCY_CARRIER_ON) {
  turnOnAgencyOnly();
}
