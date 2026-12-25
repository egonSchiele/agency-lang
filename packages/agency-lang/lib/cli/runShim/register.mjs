// Tiny entry that registers the resolver hook with Node's module loader.
// Spawned via `node --import=<file-url-to-this-file>`.
//
// AGENCY_ONLY is set by `--agency-only` (lib/cli/childEnv.ts). The name and
// the value are written out here, and not imported from lib/constants.ts,
// because this file is loaded as it is, before anything else.
import { registerAgencyLangResolver } from "./registerResolver.mjs";

registerAgencyLangResolver({ installFirst: process.env.AGENCY_ONLY === "1" });
