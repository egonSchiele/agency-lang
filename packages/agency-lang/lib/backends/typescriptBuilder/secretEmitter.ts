import type { TsNode } from "../../ir/tsIR.js";
import { ts } from "../../ir/builders.js";
import { descriptorOf, literalWithFieldTags } from "./tagEmitter.js";

/** The fields of a call descriptor that hold the call's arguments. */
const ARGUMENT_FIELDS = ["args", "positionalArgs", "namedArgs"];

export type SecretCode = {
  /** Module level: the call, taking its arguments from `__inputs`. */
  callDeclaration: TsNode;
  /** In the module's top-level code: the first run of the declaration. */
  declare: TsNode;
  /** In `__restoreSecrets`: a resume's call of the declaration. */
  restore: TsNode;
};

/**
 * The code for `secret KEY = env(config.name)`:
 *
 *     const __secret_KEY = async (__run, __inputs) =>
 *       await __call(__run, env, { type: "positional", args: __inputs.args });
 *
 *     // first run, in the top-level code
 *     await __declareSecret(__run, moduleId, "KEY", __secret_KEY,
 *       async (__run) => ({ args: [__run.globals.get(moduleId, "config").name] }));
 *
 *     // every resume, in __restoreSecrets
 *     await __restoreSecret(__run, moduleId, "KEY", __secret_KEY);
 *
 * The argument expressions are moved out of the call into the function the
 * first run evaluates. The runtime saves what they gave, and both the first
 * run and a resume make the call with the saved copy, so a resume never
 * evaluates `config.name` again. See lib/runtime/secrets.ts.
 *
 * `call` is the generated code for the call, and is changed in place.
 */
export function secretCode(opts: { moduleId: string; name: string; call: TsNode }): SecretCode {
  const descriptor = descriptorOf(opts.call);
  if (descriptor === null) {
    throw new Error(
      `The secret ${opts.name} must be the result of a call to an Agency function or an imported function.`,
    );
  }
  const written: Record<string, TsNode> = {};
  descriptor.entries = descriptor.entries.filter(
    (entry) => entry.spread || entry.computed || entry.key !== "tags",
  );
  for (const entry of descriptor.entries) {
    if (entry.spread || entry.computed || !ARGUMENT_FIELDS.includes(entry.key)) {
      continue;
    }
    // With their tags, so the runtime can refuse an argument that is
    // itself a secret.
    written[entry.key] = literalWithFieldTags(entry.value);
    entry.value = ts.raw(`__inputs.${entry.key}`);
  }

  const callName = `__secret_${opts.name}`;
  const identity = [ts.id("__run"), ts.str(opts.moduleId), ts.str(opts.name), ts.id(callName)];
  return {
    callDeclaration: ts.constDecl(
      callName,
      ts.arrowFn([{ name: "__run" }, { name: "__inputs" }], opts.call, { async: true }),
    ),
    declare: ts.awaitCall(ts.id("__declareSecret"), [
      ...identity,
      ts.arrowFn([{ name: "__run" }], ts.obj(written), { async: true }),
    ]),
    restore: ts.awaitCall(ts.id("__restoreSecret"), identity),
  };
}
