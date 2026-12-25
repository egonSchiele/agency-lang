// Whether this process runs a program under `--agency-only` (the program is
// not trusted; see docs/dev/cli/test-cli-sandbox.md), as a browser-safe flag.
//
// The flag lives here, apart from `agencyOnly.ts`, because the browser-safe
// runtime needs to read it — `freezeRuntimeForAgencyOnly` in
// `agencyFunction.ts` does — and `agencyOnly.ts` is Node-only (it reads the
// process environment and builds Node flags). This module touches only
// `processSlot`, which keeps the value on `globalThis`, so it carries no
// Node-ism. `agencyOnly.ts` re-exports both functions, so existing callers are
// unchanged.

import { processSlot } from "./processSlot.js";

const agencyOnly = processSlot<boolean>("agency.agencyOnly", () => false);

/** The setting can turn on and never off, so a program that clears the
 *  variable with `setEnv` changes nothing. */
export function turnOnAgencyOnly(): void {
  agencyOnly.set(true);
}

export function isAgencyOnly(): boolean {
  return agencyOnly.get();
}
