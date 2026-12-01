import type { ModelPool } from "./modelPool.js";
import { formatGB } from "../stdlib/localModels.js";

/** The warning `agency local serve` prints when the models it loads
 *  together add up to more than the machine has. It warns and goes on:
 *  the size on disk is an estimate, and the person may know better. */

/** What the warning counts of a planned model: its size, and its draft's,
 *  which the same process loads. */
export type SizedModel = { sizeBytes: number; lazy: boolean; draft?: { sizeBytes: number } };

/** A line to print when the models add up to more than the machine has.
 *  Null when they fit. The caller prints it and continues. */
export function memoryWarning(sizesBytes: number[], totalMemBytes: number): string | null {
  const total = sizesBytes.reduce((sum, n) => sum + n, 0);
  if (total <= totalMemBytes) {
    return null;
  }
  return `Warning: these models total ${formatGB(total)} and this machine has ${formatGB(totalMemBytes)} of memory.`;
}

/** The bytes a planned model takes once loaded. */
export function loadedBytes(model: SizedModel): number[] {
  return model.draft === undefined ? [model.sizeBytes] : [model.sizeBytes, model.draft.sizeBytes];
}

/** A pinned model is never stopped to make room, and gets no memory check
 *  when it loads: the app that owns the server may pin what it likes. So a
 *  model the handle adds pinned gets the warning startup prints, counted
 *  with every model loaded or loading now. A lazy model is checked when it
 *  loads, and gets none. */
export function warnIfPinnedDoesNotFit(args: {
  model: SizedModel;
  pool: ModelPool;
  sizedByName: Record<string, SizedModel>;
  totalMemBytes: number;
  log: (line: string) => void;
}): void {
  const { model, pool, sizedByName } = args;
  if (model.lazy) {
    return;
  }
  const loaded = pool
    .status()
    .filter((row) => row.state === "ready" || row.state === "loading")
    .map((row) => sizedByName[row.model])
    .filter((other) => other !== undefined);
  const warning = memoryWarning([...loaded, model].flatMap(loadedBytes), args.totalMemBytes);
  if (warning !== null) {
    args.log(warning);
  }
}
