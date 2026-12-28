/** Turns a call's arguments into the positions a compiled node takes. Shared
 *  by `agency test` (lib/cli/nodeCall.ts) and `run()` (ipc.ts). Keep it free
 *  of imports: nodeCall.ts runs beside a program that may have its own copy
 *  of the runtime. */

/** A node's arguments: by parameter name, or a list in parameter order. */
export type NodeArgs = Record<string, unknown> | unknown[];

/** One value per parameter, in order. A parameter the call leaves out is
 *  `undefined`, which is what makes its default apply. A value that no
 *  parameter takes is an error. */
export function bindNodeArgs(
  nodeName: string,
  params: string[],
  args: NodeArgs,
): { args: unknown[] } | { error: string } {
  if (Array.isArray(args)) {
    if (args.length > params.length) {
      return {
        error: `Node "${nodeName}" takes ${params.length} argument(s), but the call passes ${args.length}.`,
      };
    }
    return { args: params.map((_param, position) => args[position]) };
  }
  const unknown = Object.keys(args).find((name) => !params.includes(name));
  if (unknown !== undefined) {
    const known =
      params.length === 0 ? "It takes none" : `Its parameters are: ${params.join(", ")}`;
    return { error: `Node "${nodeName}" has no parameter "${unknown}". ${known}.` };
  }
  return { args: params.map((param) => (Object.hasOwn(args, param) ? args[param] : undefined)) };
}
