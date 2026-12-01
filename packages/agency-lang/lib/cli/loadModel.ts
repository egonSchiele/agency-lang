import { PoolRefusal, type ModelPlan, type ModelPool } from "./modelPool.js";
import type { ChatRuntime, ServeKind } from "./localServe.js";
import { servedModelFor } from "./mlxServer.js";
import type { ServedModel } from "../local/serveConfig.js";
import type { Backend } from "../stdlib/modelBackend.js";
import { _mlxServedName, _resolveModel } from "../stdlib/localModels.js";

/** The served name `name` stands for: `name` itself when it is served (or
 *  `default_model` on a one-model server), else the name it resolves to,
 *  when that is served. Undefined otherwise. It resolves without planning:
 *  nothing is downloaded and a name that resolves to nothing is not served.
 *  Requests do not use this; they name a served model. */
export function servedNameOf(served: string[], name: string): string | undefined {
  const listed = servedModelFor(served, name);
  if (listed !== undefined) {
    return listed;
  }
  let resolved: string;
  try {
    resolved = _mlxServedName(_resolveModel(name));
  } catch {
    return undefined;
  }
  return served.includes(resolved) ? resolved : undefined;
}

/** How a served model is served: the entry it was served with, and what
 *  planning made of it. The entry may leave the kind, backend and runtime
 *  to the model's files, so those are kept as planned. */
export type ServedAs = {
  entry: ServedModel;
  kind: ServeKind;
  backend: Backend;
  runtime: ChatRuntime | null;
};

export type LoaderDeps = {
  pool: ModelPool;
  /** Plans an entry as `serve` would. Throws for an entry `serve` refuses. */
  plan: (entry: ServedModel) => { plan: ModelPlan; servedAs: ServedAs };
  /** Why the planned model's program cannot run here (a Python without its
   *  modules, no `llama-server`), or null. */
  checkRuntime: (plan: ModelPlan) => string | null;
  /** How each served model is served, by served name. The loader adds the
   *  models it adds, and drops one whose first load fails. */
  servedAs: Record<string, ServedAs>;
};

/** The entry fields compared with the served entry when a load names a
 *  model that is served already. The kind, backend and runtime are
 *  compared with the plan instead (see `conflictOf`). `lazy` is not
 *  compared: a load from the route is always lazy. */
const ENTRY_FIELDS = [
  "draft",
  "draftTokens",
  "reasoningBudget",
  "hedgeLimit",
  "repeatLimit",
  "limitAnswers",
  "prefillStep",
] as const;

/** Why `entry` cannot load the model as `served` serves it, or null. Only
 *  the fields the entry sets are compared: a field it leaves out matches. */
function conflictOf(entry: ServedModel, served: ServedAs): string | null {
  if (entry.kind !== undefined && entry.kind !== served.kind) {
    return `it is served as ${served.kind}, and the load asks for ${entry.kind}`;
  }
  if (entry.backend !== undefined && entry.backend !== served.backend) {
    return `its backend is ${served.backend}, and the load asks for ${entry.backend}`;
  }
  if (entry.vlm !== undefined && entry.vlm !== (served.runtime === "mlx-vlm")) {
    return `it is served on ${served.runtime ?? "no chat runtime"}, and the load asks for vlm: ${entry.vlm}`;
  }
  for (const field of ENTRY_FIELDS) {
    if (entry[field] !== undefined && entry[field] !== served.entry[field]) {
      const has = served.entry[field] === undefined ? "none" : String(served.entry[field]);
      return `it is served with ${field} ${has}, and the load asks for ${String(entry[field])}`;
    }
  }
  return null;
}

/** A failure as the pool's refusal, so the route can give its status. */
function asRefusal(err: unknown): PoolRefusal {
  return err instanceof PoolRefusal ? err : new PoolRefusal("load-failed", (err as Error).message);
}

/** Loads a model into the running server, adding it when it is not served,
 *  and resolves with its served name. A model served already is loaded as
 *  it is served: an entry that asks for it another way is a `conflict`.
 *  Every failure is a `PoolRefusal`. Two loads of one new model share one
 *  add, since the pool lists the model as loading from the moment it is
 *  added. */
export function createLoader(deps: LoaderDeps): (entry: ServedModel) => Promise<string> {
  const { pool, servedAs } = deps;

  async function loadServed(name: string, entry: ServedModel): Promise<string> {
    const served = servedAs[name];
    const conflict = served === undefined ? null : conflictOf(entry, served);
    if (conflict !== null) {
      throw new PoolRefusal(
        "conflict",
        `${name} is served already, and a load never changes how: ${conflict}.`,
      );
    }
    try {
      await pool.load(name);
    } catch (err) {
      throw asRefusal(err);
    }
    return name;
  }

  async function addNew(entry: ServedModel): Promise<string> {
    let planned: { plan: ModelPlan; servedAs: ServedAs };
    try {
      planned = deps.plan(entry);
    } catch (err) {
      throw new PoolRefusal("invalid", (err as Error).message);
    }
    const name = planned.plan.model;
    if (pool.plan(name) !== undefined) {
      // Another spelling of a model served already.
      return loadServed(name, entry);
    }
    const missing = deps.checkRuntime(planned.plan);
    if (missing !== null) {
      throw new PoolRefusal("load-failed", missing);
    }
    servedAs[name] = planned.servedAs;
    try {
      await pool.add(planned.plan);
    } catch (err) {
      if (pool.plan(name) === undefined) {
        delete servedAs[name];
      }
      throw asRefusal(err);
    }
    return name;
  }

  return async (entry) => {
    const name = servedNameOf(pool.models(), entry.model);
    return name === undefined ? addNew(entry) : loadServed(name, entry);
  };
}
