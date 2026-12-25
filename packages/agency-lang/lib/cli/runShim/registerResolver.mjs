// Registers resolver.mjs with Node's module loader, so `agency-lang` resolves
// for a module outside any `node_modules` tree. register.mjs calls this for
// `node --import`, grading's fallback calls it in the CLI process, and so does
// `agency debug --agency-only`. `installFirst` is described in resolver.mjs.
import * as nodeModule from "node:module";
import { resolverFor } from "./resolver.mjs";

export function registerAgencyLangResolver({ installFirst }) {
  if (typeof nodeModule.registerHooks === "function") {
    nodeModule.registerHooks({ resolve: resolverFor(installFirst) });
  } else {
    // Node 22.13 and 22.14 predate registerHooks and are still supported.
    // This API runs the hook on a thread of its own, so the choice is sent
    // there as data.
    nodeModule.register("./resolver.mjs", import.meta.url, { data: { installFirst } });
  }
}
