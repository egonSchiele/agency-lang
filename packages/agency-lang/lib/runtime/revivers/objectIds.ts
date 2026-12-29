/** The ID of each object a run's checkpoints have written. An object keeps
 *  its ID for the life of the run, so two parts of a checkpoint written at
 *  different times agree on which values are one object.
 *
 *  A `WeakMap`, where the code guidelines ask for an object: a plain object
 *  cannot have an object as a key. The ID is kept here and not on the object
 *  because a frozen object cannot take a property, and because a copy must
 *  not carry the ID of the object it was copied from. */
export type ObjectIds = { byObject: WeakMap<object, number>; next: number };

export function newObjectIds(): ObjectIds {
  return { byObject: new WeakMap(), next: 1 };
}

export function idOf(ids: ObjectIds, object: object): number {
  const known = ids.byObject.get(object);
  if (known !== undefined) {
    return known;
  }
  const id = ids.next;
  ids.next += 1;
  ids.byObject.set(object, id);
  return id;
}

/** The objects one restore has built, by the ID each was stored with. The
 *  parts of a checkpoint that were written together are read with one table,
 *  so two parts that stored one object get one object back.
 *
 *  `newer` is the table of the parts written after this one. A paused branch
 *  is written when it raises, and its parent later, at the join, so a branch's
 *  frames are read with a table of their own (`earlierPartOf`). Its `newer`
 *  is the parent's table when the branch is the only one of its frame that
 *  goes on after the resume, and the table of the branch's own globals
 *  otherwise (`reviveBranch` in `stateStack.ts`). */
export type RestoreTable = { objects: Record<number, unknown>; newer?: RestoreTable };

export function newRestoreTable(): RestoreTable {
  return { objects: {} };
}

/** The table for a part of the checkpoint written before the parts read with
 *  `newer`. */
export function earlierPartOf(newer: RestoreTable): RestoreTable {
  return { objects: {}, newer };
}

/** The objects a restore met under one ID more than once. */
const restoredShared = new WeakSet<object>();

/** True when a restore built `value` once for two or more places that
 *  stored it. Such an object has other holders in the restored program. */
export function wasRestoredShared(value: unknown): boolean {
  return typeof value === "object" && value !== null && restoredShared.has(value);
}

function markShared<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    restoredShared.add(value);
  }
  return value;
}

/** The object a part written later stored under `id`, if any. */
function newerCopyOf(table: RestoreTable, id: number): { object: unknown } | undefined {
  for (let newer = table.newer; newer !== undefined; newer = newer.newer) {
    if (Object.hasOwn(newer.objects, id)) {
      return { object: newer.objects[id] };
    }
  }
  return undefined;
}

/** The object stored under `id`. With no table every copy is built by itself.
 *
 *  - The table has it: that object.
 *  - A newer part has it, and what this part stored equals it (`sameStored`):
 *    the newer part's object, so the two parts share it.
 *  - Otherwise: the object `build` makes.
 *
 *  The third case is a paused branch whose copy differs from its parent's. A
 *  sibling changed the object after the branch paused and before the
 *  checkpoint was written. The branch keeps the copy it paused with, because
 *  the question its interrupt asked was about that copy: a person who
 *  approved "Ship to Alice St?" must not find the address changed when the
 *  function goes on.
 *
 *  This check cannot see a change a sibling makes after the resume. The
 *  caller covers that one by what it passes as `newer`: a branch that goes on
 *  beside a sibling is given no link to its parent's objects. */
export function restoredById<T>(
  table: RestoreTable | undefined,
  id: unknown,
  build: () => T,
  sameStored: (newer: unknown, built: unknown) => boolean,
): T {
  if (table === undefined || typeof id !== "number") {
    return build();
  }
  if (Object.hasOwn(table.objects, id)) {
    return markShared(table.objects[id] as T);
  }
  const built = build();
  const newer = newerCopyOf(table, id);
  const shared = newer !== undefined && sameStored(newer.object, built);
  const kept = shared ? markShared(newer.object as T) : built;
  table.objects[id] = kept;
  return kept;
}

/** Containers a reviver built while writing a tag, such as the list of a
 *  `Set`'s values. The program holds none of them, and a new one is built at
 *  every write, so none gets an ID. */
const builtByReviver = new WeakSet<object>();

export function builtHere<T extends object>(container: T): T {
  builtByReviver.add(container);
  return container;
}

export function wasBuiltByReviver(value: object): boolean {
  return builtByReviver.has(value);
}
