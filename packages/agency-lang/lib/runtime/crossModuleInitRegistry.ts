/**
 * Process-global registry of per-module init functions, used by
 * compiled Agency modules to coordinate cross-module initialization
 * order across the import closure.
 *
 * Background: PR 2 ("per-variable topological sort + centralized init")
 * computes at COMPILE time which modules' statics + globals must run
 * before others. The codegen attaches that information to each
 * compiled module: a list of source modules whose init must complete
 * first. We need a place at RUNTIME to look those functions up by
 * moduleId — that's this registry.
 *
 * Workflow per compiled module:
 *   1. At module-load time (immediately after declaring
 *      `__initializeStatic` / `__initializeGlobals`), the module calls
 *      `__registerStaticInit(moduleId, fn)` /
 *      `__registerGlobalsInit(moduleId, fn)`.
 *   2. At agent-run time, before running its own body, a module's
 *      init function calls `await __awaitStaticInit(depModuleId, ctx)`
 *      for each module its topsort plan says it depends on.
 *
 * Cycle safety: ES module load order matches the file-import DAG, so
 * by the time any init function runs (which only happens during agent
 * execution), every module's registration has already happened.
 * Compile-time topsort guarantees no var-level cycles inside the init
 * graph, so the await chain always terminates.
 *
 * Resetting the registry between test cases is intentionally NOT
 * supported here — modules are registered at JS-load time and JS-load
 * happens once per process. Tests that need isolation between runs
 * should use the existing checkpoint reset machinery instead.
 */

import { refuseWhileModuleLoads, type Run } from "./asyncContext.js";

/** An init function the compiler wrote. It takes the run it is called under. */
type InitFn = (run: Run) => Promise<unknown>;

const staticInits: Record<string, InitFn> = {};
const globalsInits: Record<string, InitFn> = {};
const callbackInits: Record<string, InitFn> = {};
const secretRestores: Record<string, InitFn> = {};

/**
 * Register a module's `__initializeStatic` function under its absolute
 * moduleId. Called by every compiled module on JS-load.
 *
 * Last-write-wins semantics for the test-fixture case where the same
 * absolute path is loaded multiple times in a single process — the
 * previous fn is replaced. Production users do not hit this because
 * JS module caching ensures load-once.
 */
export function __registerStaticInit(moduleId: string, fn: InitFn): void {
  staticInits[moduleId] = fn;
}

export function __registerGlobalsInit(moduleId: string, fn: InitFn): void {
  globalsInits[moduleId] = fn;
}

/**
 * Register a module's `__registerTopLevelCallbacks` function under its
 * absolute moduleId. Called by every compiled module on JS-load, mirroring
 * `__registerGlobalsInit`. Last-write-wins for the test-fixture case where the
 * same absolute path loads twice in one process.
 */
export function __registerCallbacksInit(moduleId: string, fn: InitFn): void {
  callbackInits[moduleId] = fn;
}

/** A module that declares a global secret registers the function that
 *  reads its secrets again on a resume (lib/runtime/secrets.ts). */
export function __registerSecretsRestore(moduleId: string, fn: InitFn): void {
  secretRestores[moduleId] = fn;
}

/** Read the secrets of each module in `moduleIds` again, in that order. A
 *  module that is not loaded is passed over: the caller reports a secret
 *  that nothing read (`readSecretsAgain`). */
export async function __restoreRegisteredSecrets(run: Run, moduleIds: string[]): Promise<void> {
  for (const moduleId of moduleIds) {
    await secretRestores[moduleId]?.(run);
  }
}

/**
 * Run another module's static init and await it. Returns immediately
 * if the module hasn't registered yet (defensive: would only happen
 * if the import graph is broken so the codegen never had a chance to
 * register, in which case the PR-1 read-before-init trap fires as the
 * safety net).
 */
export async function __awaitStaticInit(moduleId: string, run: Run): Promise<void> {
  refuseWhileModuleLoads(run, "initialize an imported file");
  const fn = staticInits[moduleId];
  if (!fn) return;
  await fn(run);
}

export async function __awaitGlobalsInit(moduleId: string, run: Run): Promise<void> {
  refuseWhileModuleLoads(run, "initialize an imported file");
  const fn = globalsInits[moduleId];
  if (!fn) return;
  await fn(run);
}

/**
 * Shape of the `ctx` argument we care about here: enough to consult
 * the global store's per-execCtx "this module's globals already
 * initialized" flag. Keeps the registry independent of the full
 * RuntimeContext type (which lives elsewhere and would create a
 * circular import).
 */
type CtxWithGlobals = {
  globals?: {
    isInitialized(moduleId: string): boolean;
  };
};

/**
 * Closure-wide bootstrap: ensure every JS-loaded Agency module has
 * been initialized on this ctx before user code runs.
 *
 * Called from {@link runNode} on every fresh agent run, BEFORE the
 * entry module's own `initializeGlobals`. Iterates only the
 * `globalsInits` registry — each module's `__initializeGlobals`
 * internally does `markInitialized(moduleId)` first, then
 * `await __initializeStatic(__ctx)`, then its global-init
 * statements. Driving Phase A through `__initializeGlobals` (rather
 * than calling `__initializeStatic` directly here) is required for
 * correctness: every Agency function body has a per-function lazy
 * prelude that calls `__initializeGlobals(__ctx)` if its own module
 * isn't marked yet. If we called `__initializeStatic` first without
 * marking the module, that prelude would re-enter
 * `__initializeGlobals` from inside the IIFE that owns the pending
 * `__staticInitPromise` — and the inner `await __initializeStatic`
 * would receive the still-pending IIFE promise. Net result: a
 * subtle deadlock-or-skip ordering bug where statics end up with
 * the wrong values. Going through `__initializeGlobals` guarantees
 * `markInitialized` runs before the IIFE starts, so the per-function
 * prelude sees `isInitialized=true` and skips re-entry.
 *
 * Iteration order doesn't matter for correctness:
 *   • Phase A is deduped per process via the `__staticInitPromise`
 *     guard in each module's emitted `__initializeStatic`.
 *   • Phase B is deduped per execCtx via the
 *     `ctx.globals.isInitialized(...)` early-return baked into
 *     `__initializeGlobals` (current codegen) AND the same check
 *     here at the registry call site (safety net for compiled
 *     output that doesn't include its own per-execCtx guard).
 *   • Each module's `__initializeGlobals` has its own
 *     `await __awaitGlobalsInit(...)` prelude for its dep modules,
 *     so any cross-module dep edges from the compile-time dep graph
 *     are honored even if we visit a module before one of its deps.
 *
 * Why this exists: the per-variable dep graph in `compileClosure`
 * only sees references in *initializer expressions*. A `static const`
 * read from inside a function/node body doesn't show up there, so
 * if the entry module never directly references one of its
 * dependencies' statics in an initializer, that dependency's init
 * would never get triggered — and the read inside the function body
 * would hit `__UNINIT_STATIC` and throw at runtime. This loop closes
 * that hole by treating "imported into the closure" as enough reason
 * to initialize.
 */
export async function __initAllRegistered(run: Run): Promise<void> {
  const globals = (run.ctx as CtxWithGlobals).globals;
  for (const moduleId of Object.keys(globalsInits)) {
    // Skip modules already initialized on this execCtx. Without this
    // guard, an older / non-conforming `__initializeGlobals` (one
    // missing the codegen-emitted early-return guard) would re-run
    // its body and double-execute every top-level global / bare
    // statement. The codegen-emitted guard makes this redundant for
    // current output; the registry-level check is the safety net.
    if (globals?.isInitialized(moduleId)) continue;
    await globalsInits[moduleId](run);
  }
}

/**
 * Run every JS-loaded module's static init. A resume calls this on a
 * copy of the checkpoint's globals: the checkpoint holds the globals but
 * not the statics, which live in module bindings, so a resume in a new
 * process has to compute them. Each module's `__initializeStatic` runs
 * once per process, so this costs nothing when the process already ran
 * them.
 *
 * Global init runs first, and is a no-op for every module the copy marks
 * initialized. A module the paused run never loaded is not marked, and
 * gets its whole init the way a fresh run gives it. Going through global
 * init marks the module before its statics run, so a static initializer
 * can call a function in its own module without waiting on itself.
 *
 * Modules are visited in the order they registered, which is the order
 * they loaded. A module loads after the modules it imports, so a static
 * initializer that calls an imported function finds that module's
 * statics already set.
 */
export async function __initAllRegisteredStatics(run: Run): Promise<void> {
  for (const moduleId of Object.keys(staticInits)) {
    await __awaitGlobalsInit(moduleId, run);
    await staticInits[moduleId](run);
  }
}

/**
 * Closure-wide top-level-callback registration: clear any previously
 * registered callbacks once, then run every JS-loaded module's
 * `__registerTopLevelCallbacks` so callbacks defined in imported modules fire,
 * not just those in the entry module.
 *
 * Called from the fresh-run, resume, and rewind paths in place of the old
 * "entry module only" registration. The single reset lives HERE (not in each
 * per-module function) so one module's registration never clobbers another's.
 *
 * Process = closure for both real runs (one process per `agency run`) and the
 * test runner (one spawned node subprocess per test case), so iterating the
 * whole registry registers exactly the entry's import closure. The one
 * theoretical exception — a long-lived process loading several unrelated
 * closures — matches the documented globals-registry limitation above.
 */
export async function __initAllRegisteredCallbacks(run: Run): Promise<void> {
  (run.ctx as { topLevelCallbacks: unknown[] }).topLevelCallbacks = [];
  for (const moduleId of Object.keys(callbackInits)) {
    await callbackInits[moduleId](run);
  }
}
