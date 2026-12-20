// Lowers an `expected def` into an ordinary function. See
// docs/dev/language/expected-functions.md.
//
// The host supplies the body of an expected function, so the body the
// compiler writes asks the host for it:
//
//   expected def openUrl(url: string): Result<null> raises <perry::openUrl> {
//     print("no browser here")
//   }
//
// becomes
//
//   def openUrl(url: string): Result<null> raises <perry::openUrl> {
//     const __hostGate = __hostEntry("openUrl")
//     if (__hostGate != null) {
//       if (__hostGate.effect == "perry::openUrl") {
//         interrupt perry::openUrl(__hostGate.message, { url: url })
//       }
//       return __hostCall("openUrl", { url: url }, ["perry::openUrl"], true, __hostGate)
//     } else {
//       print("no browser here")
//     }
//   }
//
// Two things follow from writing it as Agency statements:
//
// - The gate is a real `interrupt` statement, one per effect the `raises`
//   clause lists. So every analysis that reads a function's effects sees
//   them, and a pause and resume work as for any interrupt.
// - `__hostGate` is a local, saved with the frame, and an if/else goes back
//   to the branch it took. A resume continues in the branch the call paused
//   in, whatever the host looks like by then.

import { HOST_ENTRY_LOCAL, HOST_FUNCTION_CALLS } from "../constants.js";
import type { AgencyNode, Expression, VariableType } from "../types.js";
import type { SourceLocation } from "../types/base.js";
import type { FunctionCall, FunctionDefinition } from "../types/function.js";
import { LoweringError } from "./loweringError.js";

/** Node types that are not statements: a body holding only these has no
 *  fallback. */
const TRIVIA_TYPES: string[] = ["comment", "multiLineComment", "newLine"];

export const EXPECTED_NEEDS_RETURN_TYPE = (name: string): string =>
  `The expected function '${name}' has no body, so it must say what it returns: \`expected def ${name}(...): Type\`.`;

export const EXPECTED_RAISES_MUST_LIST = (name: string): string =>
  `The \`raises\` clause of the expected function '${name}' must list its effects by name, as in \`raises <app::open>\`. It lists the effects the host may ask approval with.`;

export const EXPECTED_NAME_IS_A_HOLE =
  "An expected function needs a name the host can look up, so its name cannot be a template hole.";

/** Rewrite every `expected def` among `nodes`. Other nodes are returned as
 *  they are. */
export function lowerExpectedFunctions<Node extends AgencyNode>(nodes: Node[]): Node[] {
  return nodes.map((node) => {
    if (node.type !== "function" || node.markers?.expected !== true) {
      return node;
    }
    return lowerExpectedFunction(node) as Node;
  });
}

function lowerExpectedFunction(node: FunctionDefinition): FunctionDefinition {
  if (typeof node.functionName !== "string") {
    throw new LoweringError(EXPECTED_NAME_IS_A_HOLE, node.loc);
  }
  const name = node.functionName;
  const fallback = node.body;
  const required = !fallback.some((statement) => !TRIVIA_TYPES.includes(statement.type));
  if (required && (node.returnType === undefined || node.returnType === null)) {
    throw new LoweringError(EXPECTED_NEEDS_RETURN_TYPE(name), node.loc);
  }
  const effects = listedEffects(name, node.raises, node.loc);
  const loc = node.loc;
  const hostBranch: AgencyNode[] = [
    ...effects.map((effect) => gateFor(effect, node, loc)),
    {
      type: "returnStatement",
      value: hostCall(
        HOST_FUNCTION_CALLS.call,
        [
          text(name),
          argumentsObject(node),
          { type: "agencyArray", items: effects.map(text) },
          { type: "boolean", value: node.returnType?.type === "resultType" },
          { type: "variableName", value: HOST_ENTRY_LOCAL },
        ],
        loc,
      ),
      loc,
    } as AgencyNode,
  ];
  const missingBranch: AgencyNode[] = [
    {
      type: "returnStatement",
      value: hostCall(HOST_FUNCTION_CALLS.missing, [text(name)], loc),
      loc,
    } as AgencyNode,
  ];
  const body: AgencyNode[] = [
    {
      type: "assignment",
      declKind: "const",
      variableName: HOST_ENTRY_LOCAL,
      value: hostCall(HOST_FUNCTION_CALLS.entry, [text(name)], loc),
      loc,
    } as AgencyNode,
    {
      type: "ifElse",
      condition: {
        type: "binOpExpression",
        operator: "!=",
        left: { type: "variableName", value: HOST_ENTRY_LOCAL },
        right: { type: "variableName", value: "null" },
      },
      thenBody: hostBranch,
      elseBody: required ? missingBranch : fallback,
      loc,
    } as AgencyNode,
  ];
  const lowered: FunctionDefinition = { ...node, body };
  if (required) {
    lowered.requiredFromHost = true;
  }
  return lowered;
}

/** The effects a `raises` clause names. An effect set's name or `<*>`
 *  cannot be listed out here, where no other declaration is in reach. */
function listedEffects(
  name: string,
  raises: VariableType | undefined,
  loc: SourceLocation | undefined,
): string[] {
  if (raises === undefined) {
    return [];
  }
  const members = raises.type === "unionType" ? raises.types : [raises];
  return members.map((member) => {
    if (member.type !== "stringLiteralType") {
      throw new LoweringError(EXPECTED_RAISES_MUST_LIST(name), loc);
    }
    return member.value;
  });
}

/** `if (__hostGate.effect == "<effect>") { interrupt <effect>(__hostGate.message, { ...args }) }` */
function gateFor(
  effect: string,
  node: FunctionDefinition,
  loc: SourceLocation | undefined,
): AgencyNode {
  return {
    type: "ifElse",
    condition: {
      type: "binOpExpression",
      operator: "==",
      left: entryField("effect"),
      right: text(effect),
    },
    thenBody: [
      {
        type: "interruptStatement",
        effect,
        arguments: [entryField("message"), argumentsObject(node)],
        loc,
      },
    ],
    loc,
  } as AgencyNode;
}

function entryField(field: string): Expression {
  return {
    type: "valueAccess",
    base: { type: "variableName", value: HOST_ENTRY_LOCAL },
    chain: [{ kind: "property", name: field }],
  } as Expression;
}

/** `{ url: url, rest: rest }`: every parameter under its own name. */
function argumentsObject(node: FunctionDefinition): Expression {
  return {
    type: "agencyObject",
    entries: node.parameters.map((parameter) => ({
      key: parameter.name,
      value: { type: "variableName", value: parameter.name },
    })),
  } as Expression;
}

function text(value: string): Expression {
  return { type: "string", segments: [{ type: "text", value }], delimiter: '"' } as Expression;
}

function hostCall(
  functionName: string,
  args: Expression[],
  loc: SourceLocation | undefined,
): FunctionCall {
  return { type: "functionCall", functionName, arguments: args, synthetic: true, loc };
}
