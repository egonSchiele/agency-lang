import type { AgencyNode, Assignment } from "../types.js";
import { walkNodes } from "../utils/node.js";
import { diagnostic } from "./diagnostics.js";
import type { TypeCheckerContext } from "./types.js";

/** The declaration in `secret KEY = f()` or `secret KEY = f() with approve`. */
function secretDeclaration(node: AgencyNode): Assignment | null {
  const statement = node.type === "withModifier" ? node.statement : node;
  return statement.type === "assignment" && statement.secret === true ? statement : null;
}

/**
 * The two checks on `secret NAME = f(args)`
 * (docs/dev/runtime/global-secrets.md):
 *
 * - The value is a call. Agency saves the call's arguments and makes the
 *   call again on a resume, which a literal or a method call cannot offer.
 * - No argument names a secret declared above. The arguments are saved as
 *   plain text.
 *
 * The runtime refuses the second as well, by value, for a program compiled
 * with the type checker off (`declareSecret`).
 */
export function checkSecrets(ctx: TypeCheckerContext): void {
  const declared: string[] = [];
  for (const node of ctx.programNodes) {
    const secret = secretDeclaration(node);
    if (secret === null) continue;
    const name = secret.variableName;
    if (secret.value.type !== "functionCall") {
      ctx.errors.push(diagnostic("secretNotACall", { name }, secret.loc ?? null));
    } else {
      for (const { node: inner } of walkNodes([secret.value])) {
        if (inner.type === "variableName" && declared.includes(inner.value)) {
          ctx.errors.push(
            diagnostic(
              "secretPassedToSecret",
              { name, passed: inner.value },
              inner.loc ?? secret.loc ?? null,
            ),
          );
        }
      }
    }
    declared.push(name);
  }
}
