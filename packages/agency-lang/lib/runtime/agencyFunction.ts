import { isAgencyOnly } from "./agencyOnlyFlag.js";
import { validNamesSentence } from "../utils/validNames.js";
import { aliasHint, canonicalKeys, type CanonicalKeysResult } from "../utils/parameterAliases.js";
import { z } from "zod";
import { stripBoundParams } from "../utils/paramDocs.js";
import { approve, pass } from "./interrupts.js";
import {
  assertUsable,
  callPlain,
  currentRun,
  withPushedHandler,
  type Run,
} from "./asyncContext.js";
import { withCallDepth } from "./callDepth.js";
import {
  secretMarkOf,
  setTagsAt,
  shadow,
  tagsAt,
  type TagPass,
  type TagRecord,
  type TagSubject,
} from "./state/shadowMetadata.js";
import { checkFailureArgs } from "./failurePropagation.js";
import { normalizeForeignResult } from "./result.js";
import { formatRequiredUnboundRuntimeError } from "./toolBlockDiagnostics.js";
import { enterCallable } from "./capabilities.js";
import type { Capability } from "../host/host.js";
import type { CreatedTool } from "./createdTool.js";
import {
  isJsonSchemaTool,
  jsonSchemaTool,
  objectSchema,
  withoutParameters,
} from "./jsonSchemaTool.js";

export const UNSET: unique symbol = Symbol("UNSET");

export type FuncParam = {
  name: string;
  hasDefault: boolean;
  defaultValue: unknown;
  variadic: boolean;
  /**
   * True when the parameter's declared type is (or contains) a function type
   * — e.g. `block: () => void`, a union with a function arm, or a variadic
   * whose element type is a function. Set by the codegen from the static
   * `isFunctionTyped` predicate; consumed by `validateToolForLLM`.
   *
   * Defaults to false on legacy/handcrafted FuncParam values so the runtime
   * backstop fails open (i.e. doesn't block valid tools).
   */
  isFunctionTyped?: boolean;
  /**
   * False when the parameter's declared type does NOT accept Result values —
   * i.e. it is not `Result`/`Result<...>`, not explicit `any`, and not a
   * union containing either. Set by codegen from the static
   * `paramAcceptsFailure` predicate (lib/typeChecker/utils.ts); consumed by
   * the failure-propagation check in invoke().
   *
   * Absent on legacy/handcrafted FuncParam values, and absence fails OPEN
   * (the param accepts failures) — same convention as `isFunctionTyped`.
   */
  acceptsResult?: boolean;
  /**
   * Other names a caller from outside the program may use for this
   * parameter, from `def fetch(baseUrl | url: string)`. Only a call whose
   * descriptor sets `forgiveAliases` gets them renamed; for everyone else
   * an alias is an unknown argument. Absent when there are none. See
   * `docs/dev/language/parameter-aliases.md`.
   */
  aliases?: string[];
  /**
   * True when `null` is a real value for this parameter, so a model's `null`
   * is kept even though the parameter has a default. Set for an MCP tool
   * whose schema allows `null` (lib/runtime/mcpTool.ts). Absent everywhere
   * else, where a `null` for a defaulted parameter means "left out".
   */
  acceptsNull?: boolean;
  boundValue?: unknown;
  /** The tags the bound value had where `.partial()` was called. */
  boundTags?: TagRecord;
  isBound?: boolean;
};

type CallShape =
  | { type: "positional"; args: unknown[] }
  | {
      type: "named";
      positionalArgs: unknown[];
      namedArgs: Record<string, unknown>;
      /** Trailing-block argument from `f(name: val) as { ... }` syntax.
       *
       *  In the positional case the block is simply appended to `args`
       *  (it's always the next positional slot), so no separate field
       *  is needed. In the named case earlier params may be filled by
       *  name and intermediate params may need UNSET padding, so the
       *  block must be bound by NAME to the last non-variadic
       *  parameter — appending it as positional[N] would mis-fill
       *  parameter N. resolveNamed synthesizes it into namedArgs under
       *  the last param's name so the rest of fill logic treats it
       *  uniformly. Without this, `f(name: val) as { ... }` silently
       *  dropped the block. */
      blockArg?: unknown;
      /** Set by a caller whose arguments come from outside the program: a
       *  model calling a tool, an HTTP body, the command line. Then an
       *  alias key is renamed to its parameter's name. A call compiled
       *  from Agency source never sets it, so there an alias is an unknown
       *  argument, whether or not the type checker ran. */
      forgiveAliases?: boolean;
    };

/**
 * The tags that travel with one call (`state/shadowMetadata.ts`). The caller
 * fills in what it knows about its arguments, and reads `result` when the
 * call is over. Generated code sets it only once some tag exists.
 *
 *     const copy = helper(first)
 *
 * passes `{ args: [tags of first] }`, and `copy` gets `result`.
 */
export type CallTags = {
  /** The tags of each positional argument, in order. */
  args?: (TagRecord | undefined)[];
  /** The tags of each named argument. */
  named?: Record<string, TagRecord | undefined>;
  /** Where the first argument is held in the caller. Set only for a call
   *  to a function of `std::tag`, which changes the caller's variable. */
  subject?: TagSubject;
  /** The tags of the value the call returned. Written by the call. */
  result?: TagRecord;
  /** For `return f(args)`: the returning function's own pass, which gets
   *  the tags of what `f` returned, so its caller reads them. */
  forward?: TagPass;
};

export type CallType = CallShape & { tags?: CallTags };

/** A tag record, as opposed to the `UNSET` or the list that can sit in an
 *  argument slot. */
function isTagRecord(value: unknown): value is TagRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type ToolDefinition = {
  name: string;
  description: string;
  schema: unknown;
};

/** Markers carried on a registered tool. Inline shape so the runtime
 *  stays decoupled from the compiler's AST types. */
export type ToolMarkers = {
  destructive?: boolean;
  idempotent?: boolean;
  /** Called as a tool, this function continues the caller's conversation.
   *  Read by the tool loop in prompt.ts. */
  handoff?: boolean;
  /** Declared `decorator def`. Carried for completeness; the runtime does
   *  nothing with it. */
  decorator?: boolean;
};

/**
 * The body of an `AgencyFunction`. Its first parameter is the run it is
 * called under, and the function's own arguments follow:
 *
 *   fn: (run, name: string, age: number) => `${name} is ${age}`
 *
 * This holds for every body, whether the compiler wrote it or a person did.
 * A body that needs nothing from the run still declares the parameter, or
 * declares none at all. A body that puts one of its own typed parameters
 * first does not compile.
 */
export type AgencyFunctionBody = (run: Run, ...args: any[]) => any;

/** Builds the zod schema of what a call returns. */
export type ReturnSchema = () => unknown;

export type AgencyFunctionOpts = {
  name: string;
  module: string;
  fn: AgencyFunctionBody;
  params: FuncParam[];
  toolDefinition: ToolDefinition | null;
  /** Makes the zod schema of the value a call returns: the declared return
   *  type, or the success type inside a `Result`. A thunk, so nothing is
   *  built at module load. Absent for a def that is not exported or declares
   *  no return type, or whose return type holds a function or a `regex`
   *  (which JSON Schema cannot express) or names a type its module cannot
   *  reach at run time (#1371). */
  returnSchema?: ReturnSchema | null;
  exported?: boolean;
  markers?: ToolMarkers;
  isPreapproved?: boolean;
  registeredName?: string;
  /** What the function's own `@capabilities` tag names. Checked against the
   *  run's host on every call, before the body. Empty when untagged. */
  capabilities?: Capability[];
  /** Definition and registered executor for a callable built at runtime. */
  created?: CreatedTool;
  /** The JSON Schema each `.withParamSchema` call gave a parameter, by
   *  name, kept so a checkpoint can restore it. Never zod: zod does not
   *  serialize. */
  paramSchemas?: Record<string, unknown>;
  /** The absolute path of the `.agency` file this function was defined in,
   *  resolved when its compiled module loaded. Null for a function with no
   *  source file, such as a block, a builtin, or code compiled for a
   *  subprocess. */
  sourceFile?: string | null;
};

/** The marker and the label as own properties that cannot be reassigned
 *  (strict mode throws) or redefined. */
function defineLabel(
  target: AgencyFunction,
  label: {
    __agencyFunction: true;
    name: string;
    module: string;
    registeredName: string;
    sourceFile: string | null;
  },
): void {
  for (const [key, value] of Object.entries(label)) {
    Object.defineProperty(target, key, {
      value,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  }
}

export class AgencyFunction {
  /** The brand `isBranded` checks. A private field cannot be set from an
   *  object literal, through an `any` cast, or from JSON, and a copy of the
   *  object's properties does not carry it. */
  #brand = true;
  /** The marker `isAgencyFunction` checks. Unlike the brand, it is the same
   *  in every copy of the runtime a process has loaded. Defined in the
   *  constructor as non-writable and non-configurable, with the label. */
  declare readonly __agencyFunction: true;
  /** The label: the name, module, registered name, and source file that
   *  `toolRefs` turns into an import line. Own data properties that cannot
   *  be reassigned or redefined, so code that holds a function cannot point
   *  it at another file or name. */
  declare readonly name: string;
  declare readonly module: string;
  readonly params: FuncParam[];
  readonly toolDefinition: ToolDefinition | null;
  readonly returnSchema: ReturnSchema | null;
  private readonly _fn: AgencyFunctionBody;
  private readonly _unboundParams: FuncParam[];
  private readonly _nonVariadicUnbound: FuncParam[];
  private readonly _hasVariadic: boolean;
  /** Whether any unbound parameter has aliases. Almost none do, so a
   *  named call skips the alias pass when this is false. */
  private readonly _hasAliases: boolean;
  private readonly _isBound: boolean;
  private readonly _checksFailures: boolean;
  readonly exported: boolean;
  readonly markers: ToolMarkers;
  readonly capabilities: Capability[];
  private readonly _isPreapproved: boolean;
  /** The key this function's registered ancestor is stored under in the
   *  function registry. `.rename()` changes `name` but not this, and the
   *  other derivations carry it forward — `.partial()` and `.preapprove()`
   *  directly, `.describe()` via `withToolDefinition()` — so a serialized
   *  ref to any derived copy can find its registry entry again. Equal to
   *  `name` for functions never renamed. */
  declare readonly registeredName: string;
  readonly created?: CreatedTool;
  readonly paramSchemas: Record<string, unknown>;
  declare readonly sourceFile: string | null;

  constructor(opts: AgencyFunctionOpts) {
    defineLabel(this, {
      __agencyFunction: true,
      name: opts.name,
      module: opts.module,
      registeredName: opts.registeredName ?? opts.name,
      sourceFile: opts.sourceFile ?? null,
    });
    this._fn = opts.fn;
    this.created = opts.created;
    this.paramSchemas = opts.paramSchemas ?? {};
    this.params = opts.params;
    this.toolDefinition = opts.toolDefinition;
    this.returnSchema = opts.returnSchema ?? null;
    this.exported = opts.exported ?? false;
    this.markers = opts.markers ?? {};
    this.capabilities = opts.capabilities ?? [];
    this._isPreapproved = opts.isPreapproved ?? false;
    this._unboundParams = opts.params.filter((p) => !p.isBound);
    this._nonVariadicUnbound = this._unboundParams.filter((p) => !p.variadic);
    this._hasVariadic =
      this._unboundParams.length > 0 &&
      this._unboundParams[this._unboundParams.length - 1].variadic;
    this._hasAliases = this._unboundParams.some((p) => (p.aliases ?? []).length > 0);
    this._isBound = opts.params.some((p) => p.isBound);
    this._checksFailures = opts.params.some((p) => p.acceptsResult === false);
  }

  get isPreapproved(): boolean {
    return this._isPreapproved;
  }

  get description(): string {
    return this.toolDefinition?.description ?? "";
  }

  get boundArgs(): { indices: number[]; values: unknown[]; originalParams: FuncParam[] } | null {
    if (!this._isBound) return null;
    const indices: number[] = [];
    const values: unknown[] = [];
    for (let i = 0; i < this.params.length; i++) {
      if (this.params[i].isBound) {
        indices.push(i);
        values.push(this.params[i].boundValue);
      }
    }
    return { indices, values, originalParams: this.params };
  }

  /** This function's options, as they would be passed to the constructor.
   *  `derive` spreads them under a change, so a derived copy carries every
   *  field by construction and a new field needs adding in one place. */
  #options(): AgencyFunctionOpts {
    return {
      name: this.name,
      module: this.module,
      fn: this._fn,
      params: this.params,
      toolDefinition: this.toolDefinition,
      returnSchema: this.returnSchema,
      exported: this.exported,
      markers: this.markers,
      isPreapproved: this._isPreapproved,
      registeredName: this.registeredName,
      capabilities: this.capabilities,
      created: this.created,
      paramSchemas: this.paramSchemas,
      sourceFile: this.sourceFile,
    };
  }

  /** A copy with `overrides` applied. Every derivation (`partial`,
   *  `rename`, `describe`, `preapprove`) goes through here. */
  #derive(overrides: Partial<AgencyFunctionOpts>): AgencyFunction {
    return new AgencyFunction({ ...this.#options(), ...overrides });
  }

  withToolDefinition(toolDefinition: ToolDefinition | null): AgencyFunction {
    return this.#derive({ toolDefinition });
  }

  getOriginalParams(): FuncParam[] {
    return this.params;
  }

  getUnboundParams(): FuncParam[] {
    return this._unboundParams;
  }

  /** The full resolved argument list received by a body, by canonical
   *  parameter name. Omitted defaults stay absent; an explicit undefined
   *  is still present. A variadic already occupies one array slot. */
  namedArguments(resolved: readonly unknown[]): Record<string, unknown> {
    return Object.fromEntries(
      this.params.flatMap((param, index) =>
        index < resolved.length && resolved[index] !== UNSET ? [[param.name, resolved[index]]] : [],
      ),
    );
  }

  async invoke(outerRun: Run, descriptor: CallType): Promise<unknown> {
    // Guard every Agency call against runaway recursion. `invoke()` is the
    // single chokepoint all calls pass through, so counting logical nesting
    // here catches the async-recursion case that never trips V8's stack but
    // grows the promise chain until the process OOMs. The limit (config-
    // overridable `maxCallDepth`) is resolved from the active execution context
    // inside `withCallDepth`, once per lineage. See lib/runtime/callDepth.ts.
    assertUsable(outerRun, `call ${this.name}()`);
    // The host is checked before anything else: a function the run's host
    // cannot serve returns the host's refusal here, and its body, with the
    // handlers the body would push, never begins. See capabilities.ts.
    return withCallDepth(outerRun, this.name, (run) =>
      enterCallable(run, this.name, this.capabilities, () => this.run(run, descriptor)),
    );
  }

  /** Argument resolution, failure propagation, and the body, under a run
   *  whose host has already been checked. */
  private async run(run: Run, descriptor: CallType): Promise<unknown> {
    let args: unknown[];
    try {
      args = this._isBound
        ? this.mergeWithBound(this.resolveArgs(descriptor))
        : this.resolveArgs(descriptor);
    } catch (err) {
      // Argument binding failed — the function body never began. Tag the
      // error so the tool loop maps it to the "nothing was executed"
      // tier (its sole source of neverStarted: true).
      if (err && typeof err === "object") {
        (err as { preExecution?: boolean }).preExecution = true;
      }
      throw err;
    }
    // Failure propagation: a failure landing on a param that does not
    // accept Results skips the body and returns the original failure
    // (spec: docs/superpowers/specs/2026-07-08-failure-propagation-design.md).
    // `args` is aligned with `this.params` in both branches: mergeWithBound
    // rebuilds the full list, and in the unbound case params ARE the
    // unbound list (variadic slot = gathered array). Skipping the body
    // also skips its pushHandler calls — safe for the same reason pipe
    // short-circuiting is safe: the call never begins, so no partial run
    // can raise an effect past an unregistered handler.
    if (this._checksFailures) {
      const propagated = checkFailureArgs(run, this.name, this.params, args);
      if (propagated !== null) {
        return propagated;
      }
    }
    // Always set, so a call never sees the tags of the call around it.
    // A call to a function of `std::tag` carries its subject even before
    // any tag exists: it may be the call that sets the first one.
    const carriesTags = shadow.on || descriptor.tags?.subject !== undefined;
    const tagPass = carriesTags ? this.tagPassFor(descriptor, args) : undefined;
    run.tagPass = tagPass;
    // `_fn` may be imported TypeScript that built a Result by hand.
    const result = normalizeForeignResult(await this._fn(run, ...args));
    if (descriptor.tags !== undefined) {
      descriptor.tags.result = tagPass?.result;
      if (descriptor.tags.forward !== undefined) {
        descriptor.tags.forward.result = tagPass?.result;
      }
    }
    return result;
  }

  /** What this call carries to the function's frame: the tags of each
   *  argument by parameter name, found with the same binding pass as the
   *  values. A variadic parameter's tags go straight onto the list that
   *  holds its values. */
  private tagPassFor(descriptor: CallType, args: unknown[]): TagPass {
    const tags = descriptor.tags;
    const tagPass: TagPass = { subject: tags?.subject };
    if (tags === undefined || (tags.args === undefined && tags.named === undefined)) {
      if (this._isBound) tagPass.args = this.argTagsByName([], args, true);
      return tagPass;
    }
    let bound: unknown[];
    try {
      bound = this.resolveArgs(this.tagDescriptor(descriptor, tags));
    } catch {
      // The values bound, so this does not happen. If it did, the call
      // would go on with no tags, which only ever hides less from a log.
      return tagPass;
    }
    tagPass.args = this.argTagsByName(bound, args, this._isBound);
    return tagPass;
  }

  /** `descriptor` with each argument's tags where its value was. */
  private tagDescriptor(descriptor: CallType, tags: CallTags): CallType {
    const positional = (count: number): unknown[] =>
      Array.from({ length: count }, (_, index) => tags.args?.[index]);
    if (descriptor.type === "positional") {
      return { type: "positional", args: positional(descriptor.args.length) };
    }
    const named: Record<string, unknown> = {};
    for (const name of Object.keys(descriptor.namedArgs)) {
      const value = descriptor.namedArgs[name];
      // A variadic bound by name: its list's own index tags.
      named[name] = Array.isArray(value)
        ? value.map((_, index) => tagsAt(value, index))
        : tags.named?.[name];
    }
    return {
      type: "named",
      positionalArgs: positional(descriptor.positionalArgs.length),
      namedArgs: named,
      blockArg: descriptor.blockArg === undefined ? undefined : false,
    };
  }

  private argTagsByName(
    unbound: unknown[],
    args: unknown[],
    merge: boolean,
  ): Record<string, TagRecord> {
    const slots = merge ? this.mergeWithBound(unbound, (param) => param.boundTags) : unbound;
    const byName: Record<string, TagRecord> = Object.create(null);
    this.params.forEach((param, index) => {
      const slot = slots[index];
      if (param.variadic && Array.isArray(slot) && Array.isArray(args[index])) {
        slot.forEach((record, position) => {
          if (isTagRecord(record)) setTagsAt(args[index], position, record);
        });
      } else if (isTagRecord(slot)) {
        byName[param.name] = slot;
      }
    });
    return byName;
  }

  /**
   * The value of every unbound parameter for a call that passes `record`
   * by name and nothing by position: the record's value, UNSET for an
   * absent defaulted parameter, [] for an absent variadic. `keep` holds the
   * current values of the parameters a record cannot carry (the function's
   * block-typed ones), by name; a record that names one of them is refused.
   * Throws what a call throws: an unknown name, a missing required
   * argument. Null and undefined are the empty record; any other
   * non-object is refused.
   *
   * This is how a decorator's block rebinds the decorated function's
   * parameters (lib/runtime/rebind.ts). That function's module-level
   * constant is never partially applied, so `_unboundParams` is all of its
   * parameters.
   */
  bindRecord(record: unknown, keep: Record<string, unknown> = {}): Record<string, unknown> {
    const isRecord = typeof record === "object" && !Array.isArray(record);
    if (record !== null && record !== undefined && !isRecord) {
      throw new Error(
        `block() in '${this.name}' takes a record of arguments, got ${JSON.stringify(record)}`,
      );
    }
    const given: Record<string, unknown> = { ...(record ?? {}) };
    const kept = Object.keys(keep).find((name) => Object.hasOwn(given, name));
    if (kept !== undefined) {
      throw new Error(`'${kept}' is a block parameter of '${this.name}' and cannot be rebound`);
    }
    let values: unknown[];
    try {
      values = this.resolveNamed([], { ...given, ...keep });
    } catch (error) {
      if (isCallRecord(given)) {
        throw new Error(
          `block() in '${this.name}' was given the call record itself. Pass its arguments: block(call.args).`,
        );
      }
      throw error;
    }
    const bound: Record<string, unknown> = {};
    this._unboundParams.forEach((param, index) => {
      bound[param.name] = values[index];
    });
    return bound;
  }

  partial(
    bindings: Record<string, unknown>,
    tags: Record<string, TagRecord | undefined> = {},
  ): AgencyFunction {
    if (Object.keys(bindings).length === 0) return this;

    // A bound value is saved with the function, with no variable to keep
    // its mark, so a secret would be saved as plain text.
    for (const name of Object.keys(tags)) {
      const mark = secretMarkOf(tags[name]);
      if (mark !== undefined) {
        throw new Error(
          `.partial() cannot bind the secret ${mark.name} to '${name}'. Pass it when the function is called.`,
        );
      }
    }

    // Single pass: validate bindings against full param list. Variadic
    // binding via the named-array form (`.partial(rest: [1,2])`) is allowed;
    // the supplied value must be an array. Runtime backstop only — the
    // type checker rejects shape mismatches earlier.
    for (const name of Object.keys(bindings)) {
      // By canonical name only: `.partial()` is Agency code, and an alias
      // is for a caller that guessed. See docs/dev/language/parameter-aliases.md.
      const param = this.params.find((p) => p.name === name);
      if (!param) {
        throw new Error(`Unknown parameter '${name}' in .partial() call`);
      }
      if (param.isBound) {
        throw new Error(`Parameter '${name}' is already bound`);
      }
      if (param.variadic && !Array.isArray(bindings[name])) {
        throw new Error(
          `Variadic parameter '${name}' must be bound to an array in .partial(); got ${typeof bindings[name]}`,
        );
      }
    }

    // Build new params with bound values set
    const newParams = this.params.map((p) => {
      if (p.name in bindings) {
        return { ...p, isBound: true, boundValue: bindings[p.name], boundTags: tags[p.name] };
      }
      return p;
    });

    const unboundParams = newParams.filter((p) => !p.isBound);

    // Build reduced tool definition if one exists
    const boundNames = Object.keys(bindings);
    const newToolDef = this.toolDefinition
      ? {
          ...this.toolDefinition,
          description: stripBoundParams(this.toolDefinition.description, boundNames),
          schema: buildReducedSchema(this.toolDefinition.schema, unboundParams),
        }
      : null;

    const paramSchemas = Object.fromEntries(
      Object.entries(this.paramSchemas).filter(([name]) => !boundNames.includes(name)),
    );
    return this.#derive({ params: newParams, toolDefinition: newToolDef, paramSchemas });
  }

  preapprove(): AgencyFunction {
    if (this._isPreapproved) return this;
    // Wrap `_fn` in a `withPushedHandler` that installs an
    // auto-approve handler for the duration of every call. The handler
    // intercepts any `request_approval` interrupt the body raises so
    // preapproved tools never bubble approval prompts up to the user.
    // Doing the wrap here — rather than branching inside `invoke()` —
    // keeps the per-call hot path branch-free.
    const original = this._fn;
    // The auto-approve must PASS on std::guard interrupts (guard trips,
    // once guards raise them): approving work is meaningful, but a bare
    // approve on a trip is approve({}) — no budget granted — which the
    // trip machinery treats as a runtime error. Budget questions are for
    // outer handlers or the user, never a tool's auto-approve wrapper.
    //
    // TODO(owner, resumable-guards PR 2): revisit this branch once the
    // trip approve semantics land — the owner flagged it as possibly
    // temporary. The case to re-check before removing it: a lone
    // approve({}) (nobody else granting) must not turn a trip into the
    // useless-approval runtime error where a pass would have let it
    // propagate to someone who can actually grant budget.
    const autoApprove = async (intr: { effect: string }) =>
      intr.effect === "std::guard" ? pass() : approve();
    // liveGuardIds: [] is an explicit decision, not a default — this
    // handler conceptually registers above any guard (its body never
    // spends, so the hide-everything reading is also harmless).
    const wrapped: AgencyFunctionBody = (run, ...args) =>
      withPushedHandler(
        run.ctx,
        autoApprove,
        () => Promise.resolve(original(run, ...args)),
        [],
        run.stack,
      );
    return this.#derive({ fn: wrapped, isPreapproved: true });
  }

  describe(description: string): AgencyFunction {
    const newToolDef = this.toolDefinition
      ? { ...this.toolDefinition, description }
      : { name: this.name, description, schema: null };
    return this.withToolDefinition(newToolDef);
  }

  /**
   * Return a copy of this function with a new name. The name is BOTH what the
   * LLM sees as the tool name and what tool-call dispatch matches against
   * (`prompt.ts` looks up the handler by `fn.name`), so `name` and
   * `toolDefinition.name` are updated together.
   *
   * `.partial()` and `.describe()` deliberately preserve the base name, so
   * deriving several tools from one function (e.g. `read.partial(dir)` as
   * `skillsDir` does) produces several tools that all share that base name.
   * Passing such a list to `llm({ tools })` is rejected by providers that
   * require unique tool names (Anthropic returns a 400). `.rename(...)` gives
   * each derived tool a distinct name.
   */
  /**
   * Return a copy whose `name` parameter is described to the model by
   * `jsonSchema`, a JSON Schema document, instead of the schema its
   * declaration gave it. For a parameter whose type is only known at run
   * time, such as a saved tool's request. The parameter must be unbound,
   * and the other parameters keep the schemas they have.
   */
  withParamSchema(name: string, jsonSchema: unknown): AgencyFunction {
    const param = this.params.find((p) => p.name === name);
    if (!param || param.isBound) {
      throw new Error(`Unknown or bound parameter '${name}' in .withParamSchema() call`);
    }
    const current = this.toolDefinition?.schema as { shape?: Record<string, z.ZodType> } | null;
    const shape: Record<string, z.ZodType> = { ...(current?.shape ?? {}) };
    shape[name] = z.fromJSONSchema(jsonSchema as Parameters<typeof z.fromJSONSchema>[0]);
    const base = this.toolDefinition ?? { name: this.name, description: "", schema: null };
    return this.#derive({
      toolDefinition: { ...base, schema: z.object(shape) },
      paramSchemas: { ...this.paramSchemas, [name]: jsonSchema },
    });
  }

  rename(newName: string): AgencyFunction {
    const newToolDef = this.toolDefinition ? { ...this.toolDefinition, name: newName } : null;
    // The registry never learns the new name, so serialization keeps the
    // registered name for revival (see FunctionRefReviver); `derive`
    // carries it over.
    return this.#derive({ name: newName, toolDefinition: newToolDef });
  }

  private mergeWithBound(
    unboundArgs: unknown[],
    boundSlot: (param: FuncParam) => unknown = (param) => param.boundValue,
  ): unknown[] {
    const fullArgs: unknown[] = [];
    let unboundIdx = 0;
    for (const param of this.params) {
      if (param.isBound) {
        fullArgs.push(boundSlot(param));
      } else {
        fullArgs.push(unboundArgs[unboundIdx++]);
      }
    }
    return fullArgs;
  }

  /**
   * The arguments with alias keys renamed to their parameter's name, the
   * list of renames, and the conflict message if two keys name one
   * parameter. Never throws, and idempotent: the tool loop calls it before
   * the invoke (for the repeat key) and `resolveNamed` calls it again.
   */
  canonicalizeNamedArgs(namedArgs: Record<string, unknown>): CanonicalKeysResult {
    if (!this._hasAliases) {
      return { args: namedArgs, corrections: [], conflict: null };
    }
    return canonicalKeys(namedArgs, this._unboundParams, this.name);
  }

  private resolveArgs(descriptor: CallType): unknown[] {
    if (descriptor.type === "positional") {
      return this.resolvePositional(descriptor.args);
    }
    return this.resolveNamed(
      descriptor.positionalArgs,
      this.namedArgsWithoutAliases(descriptor),
      descriptor.blockArg,
    );
  }

  /** The one place that decides what an alias key means for a caller. A
   *  forgiven caller gets the rename, or the conflict if two keys name one
   *  parameter. Any other caller gets an error naming the parameter, so
   *  Agency code cannot use an alias even with the type checker off. */
  private namedArgsWithoutAliases(descriptor: {
    namedArgs: Record<string, unknown>;
    forgiveAliases?: boolean;
  }): Record<string, unknown> {
    if (!this._hasAliases) {
      return descriptor.namedArgs;
    }
    const corrected = this.canonicalizeNamedArgs(descriptor.namedArgs);
    if (descriptor.forgiveAliases) {
      if (corrected.conflict !== null) {
        throw new Error(corrected.conflict);
      }
      return corrected.args;
    }
    const [firstCorrection] = corrected.corrections;
    if (firstCorrection) {
      throw new Error(aliasHint(firstCorrection.from, firstCorrection.to, this.name));
    }
    return descriptor.namedArgs;
  }

  private resolvePositional(args: unknown[]): unknown[] {
    // Fast path: exact arg count, no variadics — no work needed
    if (args.length === this._nonVariadicUnbound.length && !this._hasVariadic) {
      return args;
    }

    // Pad missing optional args with UNSET
    let result = args;
    if (args.length < this._nonVariadicUnbound.length) {
      result = [...args];
      for (let i = args.length; i < this._nonVariadicUnbound.length; i++) {
        if (!this._nonVariadicUnbound[i].hasDefault) break;
        result.push(UNSET);
      }
    }

    // Wrap trailing args for variadic param
    if (this._hasVariadic) {
      const nonVariadicCount = this._nonVariadicUnbound.length;
      const regularArgs = result.slice(0, nonVariadicCount);
      const variadicArgs = result.slice(nonVariadicCount);
      regularArgs.push(variadicArgs);
      return regularArgs;
    }

    return result;
  }

  private resolveNamed(
    positionalArgs: unknown[],
    namedArgs: Record<string, unknown>,
    blockArg?: unknown,
  ): unknown[] {
    // The variadic — if any — is in `_unboundParams` but not in
    // `_nonVariadicUnbound`. Named lookups search the full unbound list
    // so `foo(rest: [1,2])` finds the variadic; conflict-with-positional
    // checks use the non-variadic position index. Keep in sync with the
    // compile-time resolver in `namedArgsResolver.ts :: resolveNamedArgs`.
    const variadicParam = this._hasVariadic
      ? this._unboundParams[this._unboundParams.length - 1]
      : undefined;

    // Validate named args: no unknowns, no conflicts with positional
    for (const name of Object.keys(namedArgs)) {
      const paramIdx = this._nonVariadicUnbound.findIndex((p) => p.name === name);
      const targetsVariadic = variadicParam && variadicParam.name === name;
      if (paramIdx === -1 && !targetsVariadic) {
        // Name the valid parameters so a model that guessed wrong gets it
        // right on the next round instead of guessing again. Function-typed
        // parameters are left out: the tool schema hides them from the model
        // (it cannot supply a function), so listing one would invite a
        // guess it has no way to fill.
        const valid = this._unboundParams.filter((p) => !p.isFunctionTyped).map((p) => p.name);
        throw new Error(
          `Unknown named argument '${name}' in call to '${this.name}'. ${validNamesSentence(valid)}`,
        );
      }
      if (paramIdx !== -1 && paramIdx < positionalArgs.length) {
        throw new Error(
          `Named argument '${name}' conflicts with positional argument at position ${paramIdx + 1} in call to '${this.name}'`,
        );
      }
    }

    // Mixed positional + named-variadic rule: when the variadic is bound by
    // name, no positional may exist past the fixed (non-variadic) param
    // count. Mirrors the compile-time check; runs as a backstop for
    // generated TS / direct runtime callers that bypass the type checker.
    if (variadicParam && Object.hasOwn(namedArgs, variadicParam.name)) {
      if (positionalArgs.length > this._nonVariadicUnbound.length) {
        throw new Error(
          `Positional argument cannot feed variadic parameter '${variadicParam.name}' when it is also bound by name in call to '${this.name}'`,
        );
      }
      const value = namedArgs[variadicParam.name];
      if (!Array.isArray(value)) {
        throw new Error(
          `Variadic parameter '${variadicParam.name}' must be bound to an array; got ${typeof value} in call to '${this.name}'`,
        );
      }
    }

    // A trailing block argument (from `f(name: val) as { ... }` syntax)
    // binds to the LAST non-variadic unbound parameter. By convention
    // that's the block-typed param. We synthesize it into namedArgs
    // here so the rest of the fill logic treats it uniformly.
    const hasBlock = blockArg !== undefined;
    if (hasBlock) {
      const lastParam = this._nonVariadicUnbound[this._nonVariadicUnbound.length - 1];
      if (!lastParam) {
        throw new Error(
          `Call to '${this.name}' passed a trailing block but the function takes no parameters`,
        );
      }
      if (Object.hasOwn(namedArgs, lastParam.name)) {
        throw new Error(
          `Trailing block conflicts with named argument '${lastParam.name}' in call to '${this.name}'`,
        );
      }
      namedArgs = { ...namedArgs, [lastParam.name]: blockArg };
    }

    // Build result: positional args first, then fill from named args in parameter order
    const result: unknown[] = [...positionalArgs];

    for (let i = positionalArgs.length; i < this._nonVariadicUnbound.length; i++) {
      const param = this._nonVariadicUnbound[i];
      if (Object.hasOwn(namedArgs, param.name)) {
        result.push(namedArgs[param.name]);
      } else if (param.hasDefault) {
        const hasLaterNamedArg =
          this._nonVariadicUnbound.slice(i + 1).some((p) => p.name in namedArgs) ||
          (variadicParam !== undefined && Object.hasOwn(namedArgs, variadicParam.name));
        if (hasLaterNamedArg) {
          result.push(UNSET);
        } else {
          break;
        }
      } else {
        throw new Error(`Missing required argument '${param.name}' in call to '${this.name}'`);
      }
    }

    // If the variadic was bound by name, splat its array into the trailing
    // slot so resolvePositional gathers it back into a single-array param.
    // This is the runtime mirror of the typescript builder behavior.
    if (variadicParam && Object.hasOwn(namedArgs, variadicParam.name)) {
      const arr = namedArgs[variadicParam.name] as unknown[];
      for (const v of arr) result.push(v);
    }

    // Apply variadic wrapping and default padding
    return this.resolvePositional(result);
  }

  /**
   * Runtime backstop invoked once per tool by `runPrompt` immediately before
   * issuing the LLM request. Throws if any required function-typed param is
   * unbound — duplicating (intentionally) the type checker's check at the
   * `llm(...)` site so dynamically-assembled tool arrays (`tools: [...base,
   * x]`) are also covered. The error wording uses the same builder as the
   * compile-time diagnostic so users see one consistent message.
   */
  validateForLLM(): void {
    for (const p of this.params) {
      if (!p.isFunctionTyped) continue;
      if (p.isBound) continue;
      if (p.hasDefault) continue;
      throw new Error(formatRequiredUnboundRuntimeError(this.name, p.name));
    }
  }

  // Serialization handled by FunctionRefReviver — toJSON() would conflict with the replacer pattern.

  /** Whether `value` can be called as a function. This is the runtime's own
   *  check, and it accepts an instance from another copy of the runtime. A
   *  record made from JSON cannot pass, since JSON holds no `invoke`. */
  static isAgencyFunction(value: unknown): value is AgencyFunction {
    return (
      typeof value === "object" &&
      value !== null &&
      (value as any).__agencyFunction === true &&
      typeof (value as any).invoke === "function"
    );
  }

  /** Whether `value` is an instance this runtime built. Nothing made from
   *  data passes: not an object literal, a JSON value, or a copy of an
   *  instance's properties. `toolRefs` uses this, since a tool's label is
   *  written into an import. */
  static isBranded(value: unknown): value is AgencyFunction {
    return typeof value === "object" && value !== null && #brand in value;
  }

  static create(
    opts: AgencyFunctionOpts,
    registry: Record<string, AgencyFunction>,
  ): AgencyFunction {
    const fn = new AgencyFunction(opts);
    // Composite `${module}:${name}` key so two helpers with the same
    // name in different modules can coexist in the shared global
    // registry that `FunctionRefReviver` reads from.
    registry[`${opts.module}:${opts.name}`] = fn;
    return fn;
  }
}

function buildReducedSchema(originalSchema: any, unboundParams: FuncParam[]): any {
  if (isJsonSchemaTool(originalSchema)) {
    const json = originalSchema.toJSONSchema();
    const unboundNames = unboundParams.map((p) => p.name);
    const bound = Object.keys(objectSchema(json).properties).filter(
      (name) => !unboundNames.includes(name),
    );
    return jsonSchemaTool(withoutParameters(json, bound));
  }
  if (!originalSchema || !originalSchema.shape) return originalSchema;
  const unboundNames = unboundParams.map((p) => p.name);
  const shape = originalSchema.shape;
  const reducedShape: Record<string, any> = {};
  for (const [key, value] of Object.entries(shape)) {
    if (unboundNames.includes(key)) {
      reducedShape[key] = value;
    }
  }
  return z.object(reducedShape);
}

/** Whether `record` is a decorator's `call` value, `{ name, args, id,
 *  inToolCall }`, which a decorator passes by mistake as `block(call)`
 *  instead of `block(call.args)`. */
function isCallRecord(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record).sort();
  return (
    keys.join(",") === "args,id,inToolCall,name" &&
    typeof record.name === "string" &&
    typeof record.args === "object" &&
    record.args !== null
  );
}

// Layer 3, the runtime's half. `--frozen-intrinsics` (added by
// `agencyOnlyNodeFlags`) freezes what JavaScript defines, but not a class
// agency-lang defines. Every function a program holds is an `AgencyFunction`,
// so a program under `--agency-only` can walk `someFn.__proto__` — through a
// runtime-built key the compile-time name check cannot see — to this prototype
// and plant on it, or replace `invoke`, for every function in the process, the
// stdlib's included. Freezing the prototype closes that. The class is frozen
// too: the same kind of walk (`someFn.constructor`, key built at run time)
// reaches it, and its statics are checks the runtime relies on. A program
// could otherwise assign `isAgencyFunction` over `isBranded`, so an object
// literal passes the brand check for the rest of the process. Called at run start
// (after the root policy is installed, before any program code), not at module
// load: `AgencyFunction` is in a load-time import cycle, and the agency-only
// flag is only known once the process environment has been read. Idempotent.
// Guarded so a trusted run — which may legitimately touch the prototype, as a
// test spy does — is unchanged. Function objects themselves are not frozen
// yet: a program can still swap the `_fn` of any function it holds, the
// stdlib's included, and write to nested fields such as `markers`. That is a
// separate follow-up. See docs/dev/security/hardening/README.md.
export function freezeRuntimeForAgencyOnly(): void {
  if (isAgencyOnly()) {
    Object.freeze(AgencyFunction.prototype);
    Object.freeze(AgencyFunction);
  }
}
