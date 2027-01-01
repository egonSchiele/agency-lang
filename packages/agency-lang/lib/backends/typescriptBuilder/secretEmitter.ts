import type { TsNode } from "../../ir/tsIR.js";
import { ts } from "../../ir/builders.js";

export type SecretCode = {
  /** In the module's top-level code: the first run of the declaration. */
  declare: TsNode;
  /** In `__restoreSecrets`: a resume's call of the declaration. */
  restore: TsNode;
};

/**
 * The code for `secret KEY = env(config.name)`:
 *
 *     // first run, in the top-level code
 *     await __declareSecret(__run, moduleId, "KEY", env,
 *       async (__run) => ({ type: "positional", args: [__run.globals.get(moduleId, "config").name] }));
 *
 *     // every resume, in __restoreSecrets
 *     await __restoreSecret(__run, moduleId, "KEY", env);
 *
 * The compiler hands the runtime the function and a way to evaluate the
 * arguments record. The runtime evaluates it once, saves what it gave, and
 * makes the call with the saved copy on the first run and on every resume.
 * So a resume never evaluates `config.name` again. See
 * lib/runtime/secrets.ts.
 */
export function secretCode(opts: {
  moduleId: string;
  name: string;
  callee: TsNode;
  descriptor: TsNode;
}): SecretCode {
  const identity = [ts.runtime.run, ts.str(opts.moduleId), ts.str(opts.name), opts.callee];
  return {
    declare: ts.awaitCall(ts.id("__declareSecret"), [
      ...identity,
      ts.arrowFn([{ name: "__run" }], opts.descriptor, { async: true }),
    ]),
    restore: ts.awaitCall(ts.id("__restoreSecret"), identity),
  };
}
