import { memoryReserve, type MemorySnapshot } from "./availableMemory.js";
import { fitTargetMiB, readLlamaContext, type LlamaServerLocator } from "./llamaServer.js";
import { _listModelNames, _resolveModel } from "../stdlib/localModels.js";

/** How much context `agency local serve` gives a model, and what it knows
 *  of it afterwards: the margin a GGUF model's `llama-server` keeps free
 *  when it fits its context to memory, the context it chose, and the
 *  context Agency knows for an MLX model. */

/** The context each GGUF model got the last time it loaded, by served
 *  name, as its `llama-server` reported it. */
export type LearnedContexts = Record<string, number>;

/** Notes the context a GGUF model's `llama-server` chose, and logs it, so
 *  the person running the server sees what fit. */
export async function learnLlamaContext(args: {
  model: string;
  port: number;
  learned: LearnedContexts;
  deps: { fetch: typeof fetch; log: (line: string) => void };
}): Promise<void> {
  const context = await readLlamaContext(args.port, args.deps.fetch);
  if (context === null) {
    delete args.learned[args.model];
    return;
  }
  args.learned[args.model] = context;
  args.deps.log(`  ${args.model}: ${context.toLocaleString("en-US")} tokens of context`);
}

/** The margin llama.cpp keeps free for a GGUF model about to start, from
 *  the memory available now, less `keepBytes`: what the config's other
 *  models, not loaded yet, are expected to need. A missing `llama-server`
 *  gets the floor; the spawn refuses it anyway. */
export async function llamaFitTarget(args: {
  llamaServer: LlamaServerLocator;
  keepBytes: number;
  deps: { availableMemory: () => Promise<MemorySnapshot> };
}): Promise<number> {
  const located = args.llamaServer();
  const memory = await args.deps.availableMemory();
  return fitTargetMiB({
    deviceFreeMiB: "missing" in located ? null : located.deviceFreeMiB,
    availableBytes: memory.available,
    reserveBytes: memoryReserve(memory) + args.keepBytes,
    sharedMemory: process.platform === "darwin",
  });
}

/** The context window Agency knows for a model: the `contextWindow` of the
 *  catalog entry or alias that resolves to the same files. Null when none
 *  does, or the name cannot be resolved. */
export function catalogContextWindowOf(value: string): number | null {
  try {
    const { target } = _resolveModel(value);
    const known = _listModelNames().find((entry) => entry.target === target);
    return known?.contextWindow ?? null;
  } catch {
    return null;
  }
}
