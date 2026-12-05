import type { AgencyNode, AgencyProgram } from "@/types.js";
import type { FunctionCall, FunctionParameter } from "@/types/function.js";
import type { GraphNodeDefinition } from "@/types/graphNode.js";
import { OFFERED_CALL_HELPER, OFFERED_CALL_NODE } from "@/runtime/blockNames.js";

/**
 * Adds one node to a program that has `public node tools`:
 *
 *     node __callOffered(tool: any, args: any) {
 *       return _invokeOffered(tool, args)
 *     }
 *
 * Why: the tools that node returns are functions, and a function run from
 * outside a node cannot pause, because a checkpoint names the node to
 * restart. `agency serve agent` runs a tool another agent called inside
 * this node, so an interrupt nobody settled pauses the run the ordinary
 * way. See docs/dev/hosting/agent-connections.md.
 *
 * The node is built as a tree and never parsed: the parser refuses every
 * name that starts with `__`, which is also why no program can define this
 * node itself. `_invokeOffered` comes from the prelude, as `_guard` does
 * for the guard construct.
 *
 * Returns a new program and leaves `program` as it was, like
 * `liftCallbackBlocks`.
 */
export function addOfferedCallNode(program: AgencyProgram): AgencyProgram {
  if (!program.nodes.some(isPublicToolsNode)) {
    return program;
  }
  return { ...program, nodes: [...program.nodes, offeredCallNode()] };
}

function isPublicToolsNode(node: AgencyNode): boolean {
  return node.type === "graphNode" && node.public === true && node.nodeName === "tools";
}

function anyParameter(name: string): FunctionParameter {
  return {
    type: "functionParameter",
    name,
    typeHint: { type: "primitiveType", value: "any" },
  };
}

function offeredCallNode(): GraphNodeDefinition {
  const call: FunctionCall = {
    type: "functionCall",
    functionName: OFFERED_CALL_HELPER,
    arguments: [
      { type: "variableName", value: "tool" },
      { type: "variableName", value: "args" },
    ],
    // The prelude import is what resolves the helper.
    scope: "imported",
  };
  return {
    type: "graphNode",
    nodeName: OFFERED_CALL_NODE,
    parameters: [anyParameter("tool"), anyParameter("args")],
    returnType: null,
    body: [{ type: "returnStatement", value: call }],
  };
}
