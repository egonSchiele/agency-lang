import { declaredName } from "../types/hole.js";
import type { FunctionParameter } from "../types/function.js";
import type { AgencyNode } from "../types.js";
import { diagnostic } from "./diagnostics.js";
import type { TypeCheckError, TypeCheckerContext } from "./types.js";

type ExpectedParam = { name: string; typeName: string };

/** The two nodes another agent can reach, and the parameters the agent
 *  handler passes each one. See docs/dev/hosting/agent-connections.md. */
const PUBLIC_NODES: Record<string, { params: ExpectedParam[]; expected: string }> = {
  tools: {
    params: [{ name: "caller", typeName: "Caller" }],
    expected: "one parameter, `caller: Caller`",
  },
  chat: {
    params: [
      { name: "caller", typeName: "Caller" },
      { name: "message", typeName: "string" },
    ],
    expected: "two parameters, `caller: Caller` and `message: string`",
  },
};

function typeNameOf(param: FunctionParameter): string | null {
  const hint = param.typeHint;
  if (hint?.type === "typeAliasVariable") {
    return hint.aliasName;
  }
  if (hint?.type === "primitiveType") {
    return hint.value;
  }
  return null;
}

function paramsMatch(actual: FunctionParameter[], expected: ExpectedParam[]): boolean {
  return (
    actual.length === expected.length &&
    expected.every(
      (want, index) =>
        actual[index].name === want.name && typeNameOf(actual[index]) === want.typeName,
    )
  );
}

/**
 * A `public` node is an entry point another agent can call. Only `tools`
 * and `chat` have a meaning, and the handler passes each a fixed set of
 * arguments, so both the name and the parameters are checked here.
 *
 * This needs only the tree, so the compile paths call it before codegen
 * even when the type checker is off, as they do for `unwrapRefusals`. What
 * a program offers to other agents must not depend on a setting.
 */
export function publicNodeRefusals(programNodes: AgencyNode[]): TypeCheckError[] {
  const refusals: TypeCheckError[] = [];
  for (const node of programNodes) {
    if (node.type !== "graphNode" || !node.public) {
      continue;
    }
    const name = declaredName(node.nodeName);
    const shape = Object.hasOwn(PUBLIC_NODES, name) ? PUBLIC_NODES[name] : null;
    if (!shape) {
      refusals.push(diagnostic("publicNodeName", {}, node.loc ?? null));
    } else if (!paramsMatch(node.parameters, shape.params)) {
      refusals.push(
        diagnostic("publicNodeParams", { name, expected: shape.expected }, node.loc ?? null),
      );
    }
  }
  return refusals;
}

export function checkPublicNodes(ctx: TypeCheckerContext): void {
  ctx.errors.push(...publicNodeRefusals(ctx.programNodes));
}
