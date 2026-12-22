import { BaseNode } from "./base.js";
import type { FunctionCall } from "./function.js";
import type { ValueAccess } from "./access.js";
import type { VariableNameLiteral } from "./literals.js";

export type TryExpression = BaseNode & {
  type: "tryExpression";
  call: FunctionCall | ValueAccess;
  /** Set by the hoist pass, never by the parser. The temps that hold this
   *  try's lifted argument calls, in evaluation order. See
   *  docs/dev/compiler/hoist-calls.md. */
  argumentTemps?: VariableNameLiteral[];
  /** Set by the hoist pass: this try is one of those temps. */
  isArgument?: boolean;
};
