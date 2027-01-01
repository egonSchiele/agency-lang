import {
  nativeTypeReplacer,
  nativeTypeReviver,
  toTaggedJSON,
  toTaggedRecord,
} from "../revivers/index.js";
import {
  eachSecretReferenceIn,
  isSecretReference,
  type HeldSecret,
  type SecretReference,
  type SecretValues,
} from "./secretReferences.js";
import type { SecretRecord } from "../secrets.js";
import type { ObjectIds } from "../revivers/objectIds.js";
import { isRuntimeModule } from "./runtimeRecords.js";
// Value import only; redactForStatelog imports GlobalStore type-only, so this is
// a one-way runtime edge (no cycle). Keeps the default marker single-sourced.
import { REDACTED } from "../redactForStatelog.js";
import {
  objectRedaction,
  restoreFieldTags,
  setObjectRedaction,
  storedFieldTags,
  storeWithTags,
  type FieldTags,
  type TagRecord,
} from "./shadowMetadata.js";

export type GlobalStoreJSON = {
  store: Record<string, Record<string, any>>;
  initializedModules: string[];
  /** The tags of each module's variables, by module and then by name, when
   *  any has one (`shadowMetadata.ts`). */
  tags?: Record<string, FieldTags>;
};

/** Each secret's saved arguments, by module and then by name. */
type SecretRecords = Record<string, Record<string, SecretRecord>>;

export class GlobalStore {
  protected store: Record<string, Record<string, any>> = {};
  protected initializedModules: Set<string> = new Set();

  // The values `redact` was called on, for scrubbing log text. Text and
  // other primitives are kept by value in a Map under the __internal
  // module, so they ride toJSON/fromJSON/clone and a checkpoint: a redacted
  // string stays out of the logs after the variable that held it is gone.
  // The Map keeps the type of each key (1, "1" and true stay distinct). An
  // object's marker is kept beside the object (shadowMetadata.ts).
  //
  // This is apart from tags on purpose. Tags follow variables, and a log
  // event holds values, so the log cannot ask which variable a string came
  // from.
  private static readonly REDACTIONS_KEY = "__redactions";
  private static readonly OBJECT_REDACTION_FLAG_KEY = "__hasRedactedObjects";
  static readonly REDACT_TAG = "redact";

  private isRef(value: unknown): value is object {
    return (typeof value === "object" && value !== null) || typeof value === "function";
  }

  // bigint and symbol are left out on purpose: a bigint Map key throws
  // during serialization, and a symbol has no form a checkpoint can store.
  private isScrubbablePrimitive(value: unknown): boolean {
    const kind = typeof value;
    return kind === "string" || kind === "number" || kind === "boolean";
  }

  private redactions(create: boolean): Map<unknown, string | true> | undefined {
    let map = this.get(GlobalStore.INTERNAL_MODULE, GlobalStore.REDACTIONS_KEY);
    if (!(map instanceof Map)) {
      if (!create) return undefined;
      map = new Map();
      this.set(GlobalStore.INTERNAL_MODULE, GlobalStore.REDACTIONS_KEY, map);
    }
    return map as Map<unknown, string | true>;
  }

  /**
   * Mark a value for statelog redaction. An optional `label` replaces the
   * default "[REDACTED]" marker in logs. This is the only writer of the scrub
   * list. `redact()` in std::tag also sets a `redact` tag on the variable;
   * that tag is for the program to read and is not what the logs consult.
   */
  markRedacted(value: unknown, label?: string): void {
    const marker = label ?? true;
    if (this.isRef(value)) {
      setObjectRedaction(value, marker);
      this.setRedactedObjectFlag();
      return;
    }
    // A secret's value is never added to the saved list. It is already
    // hidden in the logs, because the run holds it (`heldSecrets`).
    if (this.holdsSecretValue(value)) {
      return;
    }
    if (this.isScrubbablePrimitive(value)) {
      this.redactions(true)!.set(value, marker);
    }
  }

  private markerFor(value: unknown): string | true | undefined {
    if (this.isRef(value)) return objectRedaction(value);
    if (this.holdsSecretValue(value)) return true;
    return this.redactions(false)?.get(value);
  }

  /** True when a value is marked for redaction. */
  isRedacted(value: unknown): boolean {
    return this.markerFor(value) !== undefined;
  }

  /**
   * The marker string to substitute for a redacted value in state logs — the
   * custom label if one was given, otherwise the default — or `undefined` when
   * the value is not redacted.
   */
  redactionReplacement(value: unknown): string | undefined {
    const marker = this.markerFor(value);
    if (marker === true) return REDACTED;
    return marker;
  }

  /**
   * Scrub redacted string values that appear INSIDE a larger string — an email
   * body interpolating a presigned URL, a prompt embedding redacted base64.
   * Exact-match redaction cannot see composition: the composed string is a new
   * value, so without this both statelog paths would log the secret verbatim.
   * Longer secrets are replaced first so a secret containing another secret
   * cannot partially survive. Returns the scrubbed text, or `undefined` when
   * the text contains no redacted string.
   */
  redactContainedStrings(text: string): string | undefined {
    const secrets = this.redactedStringsIn(text);
    if (secrets.length === 0) return undefined;
    let out = text;
    for (const { value, label } of secrets) {
      // split/join, not replaceAll: the marker must be inserted literally
      // even if it ever contains replacement-pattern characters like `$`.
      out = out.split(value).join(label);
    }
    return out;
  }

  /** The redacted strings that appear in `text`, longest first, each with the
   *  marker that replaces it. */
  redactedStringsIn(text: string): { value: string; label: string }[] {
    const map = this.redactions(false) ?? new Map<unknown, string | true>();
    const secrets: { value: string; label: string }[] = [];
    for (const { value } of this.held) {
      if (!text.includes(value)) continue;
      secrets.push({ value, label: REDACTED });
    }
    for (const [key, marker] of map) {
      if (typeof key !== "string" || key.length === 0 || !text.includes(key)) continue;
      secrets.push({ value: key, label: marker === true ? REDACTED : marker });
    }
    return secrets.sort((a, b) => b.value.length - a.value.length);
  }

  /**
   * Copy every *primitive* redaction marker from this store into `target`. Used
   * at fork/race join: a primitive redacted inside a branch (e.g. binary output)
   * lives only in the branch's cloned store, so without this the parent would
   * serialize the branch's returned value for statelog unscrubbed. Only
   * redaction metadata moves — never program state — so global isolation is
   * unaffected.
   */
  copyPrimitiveRedactionsInto(target: GlobalStore): void {
    for (const secret of this.held) {
      target.holdSecret(secret);
    }
    const map = this.redactions(false);
    if (map === undefined) return;
    for (const [value, marker] of map) {
      target.markRedacted(value, marker === true ? undefined : marker);
    }
  }

  /**
   * Cheap "is anything redacted?" check so statelog can skip installing a
   * redaction replacer entirely when nothing is (the common case).
   */
  hasAnyRedaction(): boolean {
    if (this.hasRedactedObjectFlag() || this.held.length > 0) return true;
    const map = this.redactions(false);
    return map !== undefined && map.size > 0;
  }

  /** True when an object has been redacted in this store or in a branch that
   * joined it. Serialized under __internal, so it survives clone/fromJSON. */
  hasRedactedObjectFlag(): boolean {
    return this.get(GlobalStore.INTERNAL_MODULE, GlobalStore.OBJECT_REDACTION_FLAG_KEY) === true;
  }

  /** Record that an object has been redacted. Monotonic (never reset —
   * over-approximating costs one redaction pass, under-approximating leaks);
   * OR'd into the parent store when a branch settles (see runBatch). */
  setRedactedObjectFlag(): void {
    this.set(GlobalStore.INTERNAL_MODULE, GlobalStore.OBJECT_REDACTION_FLAG_KEY, true);
  }

  get(moduleId: string, varName: string): any {
    return this.store[moduleId]?.[varName];
  }

  // ---- Global secrets (lib/runtime/secrets.ts) ----

  private static readonly SECRETS_KEY = "__secrets";

  /** Each secret this store holds a value for, in the order they were
   *  declared. It is the one list the log scrubber and the checkpoint
   *  writer both read (`secretReferences.ts`). It is kept in memory only
   *  and never written to a checkpoint. `fromJSON` builds it again from
   *  the secrets' own globals. */
  private held: HeldSecret[] = [];

  heldSecrets(): HeldSecret[] {
    return this.held;
  }

  /** Hold `secret`, in place of any value held for the same declaration. */
  holdSecret(secret: HeldSecret): void {
    if (secret.value.length === 0) return;
    const at = this.held.findIndex(
      (other) => other.module === secret.module && other.name === secret.name,
    );
    if (at === -1) {
      this.held.push(secret);
    } else {
      this.held[at] = secret;
    }
  }

  private holdsSecretValue(value: unknown): boolean {
    return typeof value === "string" && this.held.some((secret) => secret.value === value);
  }

  /** The value of each held secret, for a `restore(cp)` inside the run:
   *  the program already has its secrets and does not read them again. */
  secretValues(): SecretValues {
    const values: SecretValues = {};
    for (const { module, name, value } of this.held) {
      values[module] = { ...values[module], [name]: value };
    }
    return values;
  }

  private secretRecords(): SecretRecords {
    return this.store[GlobalStore.INTERNAL_MODULE]?.[GlobalStore.SECRETS_KEY] ?? {};
  }

  /** What the checkpoint keeps for a declaration: its saved arguments, and
   *  whether the call gave a string. */
  secretRecord(moduleId: string, name: string): SecretRecord | undefined {
    return this.secretRecords()[moduleId]?.[name];
  }

  recordSecret(moduleId: string, name: string, record: SecretRecord): void {
    const records = { ...this.secretRecords() };
    records[moduleId] = { ...records[moduleId], [name]: record };
    this.set(GlobalStore.INTERNAL_MODULE, GlobalStore.SECRETS_KEY, records);
  }

  /** The files that declare a secret this run holds a value for, in the
   *  order their first secret was declared. */
  modulesWithSecrets(): string[] {
    return GlobalStore.modulesWithSecretsIn(this.secretRecords());
  }

  private static modulesWithSecretsIn(records: SecretRecords): string[] {
    return Object.keys(records).filter((moduleId) =>
      Object.keys(records[moduleId] ?? {}).some((name) => records[moduleId][name]?.present),
    );
  }

  /** The record of every secret's arguments in a stored checkpoint, or
   *  undefined when it has none. */
  static secretRecordsIn(json: GlobalStoreJSON): SecretRecords | undefined {
    return json.store?.[GlobalStore.INTERNAL_MODULE]?.[GlobalStore.SECRETS_KEY];
  }

  /** The declarations in a stored checkpoint whose call gave a string, in
   *  the order they were declared. */
  static presentSecretsIn(json: GlobalStoreJSON): { module: string; name: string }[] {
    const records = GlobalStore.secretRecordsIn(json) ?? {};
    const present: { module: string; name: string }[] = [];
    for (const module of GlobalStore.modulesWithSecretsIn(records)) {
      for (const name of Object.keys(records[module])) {
        if (records[module][name]?.present === true) present.push({ module, name });
      }
    }
    return present;
  }

  set(moduleId: string, varName: string, value: any): void {
    if (!this.store[moduleId]) this.store[moduleId] = {};
    this.store[moduleId][varName] = value;
  }

  /** `set` for runtime code, which has to say what tags the new value has.
   *  Generated code calls `set` and writes the tags on the next line. */
  setWithTags(
    moduleId: string,
    varName: string,
    value: unknown,
    tags: TagRecord | undefined,
  ): void {
    storeWithTags(this.moduleRecord(moduleId), varName, value, tags);
  }

  isInitialized(moduleId: string): boolean {
    return this.initializedModules.has(moduleId);
  }

  markInitialized(moduleId: string): void {
    this.initializedModules.add(moduleId);
  }

  private contents(): GlobalStoreJSON {
    const contents: GlobalStoreJSON = {
      store: this.store,
      initializedModules: [...this.initializedModules],
    };
    const tags: Record<string, FieldTags> = {};
    for (const moduleId of Object.keys(this.store)) {
      const fields = storedFieldTags(this.store[moduleId]);
      if (fields !== undefined) tags[moduleId] = fields;
    }
    if (Object.keys(tags).length > 0) contents.tags = tags;
    return contents;
  }

  /** The record that holds a module's variables: the object their tags are
   *  kept beside. Made if the module has no variable yet. */
  moduleRecord(moduleId: string): Record<string, any> {
    if (!this.store[moduleId]) this.store[moduleId] = {};
    return this.store[moduleId];
  }

  /** A copy that holds live values, for `clone`. A checkpoint stores
   *  `toTaggedJSON()` instead. */
  toJSON(): GlobalStoreJSON {
    // Each module's record is copied field by field, so its own tags travel
    // in `tags` and are put back by `fromJSON`.
    const contents = this.contents();
    const store: GlobalStoreJSON["store"] = {};
    for (const moduleId of Object.keys(contents.store)) {
      store[moduleId] = { ...contents.store[moduleId] };
    }
    return JSON.parse(
      JSON.stringify({ ...contents, store }, nativeTypeReplacer),
      nativeTypeReviver,
    );
  }

  /** The globals as a checkpoint stores them. */
  toTaggedJSON(ids?: ObjectIds): GlobalStoreJSON {
    return GlobalStore.tagged(this.contents(), ids);
  }

  /** `contents`, which holds live values, as a checkpoint stores it. With
   *  `ids`, each variable's value is stored with its object IDs. The
   *  runtime's own modules get none: the token counts and the agent's
   *  transcript in them are read straight from the stored JSON. */
  static tagged(contents: GlobalStoreJSON, ids?: ObjectIds): GlobalStoreJSON {
    const store: GlobalStoreJSON["store"] = {};
    for (const moduleId of Object.keys(contents.store ?? {})) {
      const ownIds = isRuntimeModule(moduleId) ? undefined : ids;
      store[moduleId] = toTaggedRecord(contents.store[moduleId], ownIds);
    }
    return { ...toTaggedJSON({ ...contents, store: {} }), store };
  }

  getTokenStats(): any {
    return this.get(GlobalStore.INTERNAL_MODULE, "__tokenStats");
  }

  restoreTokenStats(stats: any): void {
    this.set(GlobalStore.INTERNAL_MODULE, "__tokenStats", stats);
  }

  static readonly INTERNAL_MODULE = "__internal";

  static withTokenStats(): GlobalStore {
    const gs = new GlobalStore();
    gs.set(GlobalStore.INTERNAL_MODULE, "__tokenStats", {
      // Per-model usage breakdown, keyed by model name. Accumulated by
      // updateTokenStats on every LLM call (across all branches, which
      // pointer-share this object), so subagent spend lands here too.
      // Read by the REPL footer (distinct models used this turn) and
      // `/cost` (cumulative per-model breakdown). Null-prototype so a
      // provider-supplied model name (e.g. `__proto__`) can't pollute it.
      models: Object.create(null),
      // Cache reads (`cached*`) and cache writes (`cacheCreation*`) are
      // counted apart from ordinary input because providers price all three
      // differently. Reporting only input and output leaves most of an agent
      // run's spend unexplained.
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        totalTokens: 0,
      },
      cost: {
        inputCost: 0,
        outputCost: 0,
        cachedInputCost: 0,
        cacheCreationInputCost: 0,
        totalCost: 0,
        currency: "USD",
      },
    });
    return gs;
  }

  static tokenStatsFromJSON(json: GlobalStoreJSON): { totalTokens: number; totalCost: number } {
    const tokenStats = json.store?.[GlobalStore.INTERNAL_MODULE]?.["__tokenStats"];
    if (!tokenStats) return { totalTokens: 0, totalCost: 0 };
    return {
      totalTokens: tokenStats.usage?.totalTokens ?? 0,
      totalCost: tokenStats.cost?.totalCost ?? 0,
    };
  }

  static fromJSON(json: GlobalStoreJSON): GlobalStore {
    const gs = new GlobalStore();
    gs.load(json);
    return gs;
  }

  /** Take the contents of `json`, whose values are live. */
  protected load(json: GlobalStoreJSON): void {
    this.store = json.store || {};
    this.initializedModules = new Set(json.initializedModules || []);
    for (const moduleId of Object.keys(json.tags ?? {})) {
      restoreFieldTags(this.moduleRecord(moduleId), json.tags![moduleId]);
    }
    // The store holds each secret whose own global has its value. A
    // checkpoint that has not been given its secrets back has a reference
    // there (`secretReferences.ts`), and then nothing is held.
    for (const { module, name } of GlobalStore.presentSecretsIn(json)) {
      const value = this.store[module]?.[name];
      if (typeof value === "string") this.holdSecret({ module, name, value });
    }
  }

  /**
   * Deep-snapshot copy. Used by `runInBranchAlsFrame` so each fork /
   * parallel / race branch sees its own GlobalStore: at fork time the
   * branch starts with the parent's values, then reads/writes inside
   * the branch only touch the clone; the parent is untouched on
   * branch completion.
   *
   * `initializedModules` is preserved so the branch's module guards
   * (`!__globals()!.isInitialized(...)`) treat every module the
   * parent already initialized as still initialized — `__initialize
   * Globals` is a no-op in branches and inherited values stay intact.
   *
   * Implementation: round-trip through `toJSON` / `fromJSON`, which
   * already handles native types (Maps, Sets, Dates) via the shared
   * `nativeTypeReplacer` / `nativeTypeReviver`. If a perf hotspot
   * appears, `Stage 4` in the design doc covers a copy-on-write
   * variant — but for typical agent programs the clone is microseconds.
   */
  clone(): GlobalStore {
    return GlobalStore.fromJSON(this.toJSON());
  }
}

/**
 * The globals a resume reads its secrets again on: a copy of the
 * checkpoint's globals, thrown away once the secrets are read
 * (`initStaticsForResume` in lib/runtime/resumeSetup.ts).
 *
 * The copy still has a reference wherever a secret's value was
 * (`secretReferences.ts`). A secret's function may read a global that held
 * an earlier secret:
 *
 *     secret FIRST = readFirst() with approve
 *     secret SECOND = readSecond() with approve     // readSecond reads FIRST
 *
 * So a read here gives the new value of a secret that has been read again,
 * and stops the resume for one that has not. Without that, `readSecond`
 * would see a reference where the first run saw the key.
 *
 * The run's ordinary store has no such check. It never holds a reference:
 * a checkpoint is given its values back before it is restored.
 *
 * It is in this file because a class must be loaded before one that extends
 * it, and the files that use this one are part of an import cycle with
 * `GlobalStore`.
 */
export class ResumeGlobalStore extends GlobalStore {
  /** The secrets read again so far. A copy made for a fork branch shares
   *  this record, so the branch follows the same rule. */
  private read: SecretValues = {};

  /** `json` is a checkpoint's globals with live values
   *  (`reviveNative(checkpoint.globals)`). */
  static fromCheckpoint(json: GlobalStoreJSON): ResumeGlobalStore {
    const store = new ResumeGlobalStore();
    store.load(json);
    return store;
  }

  /** Record the value a secret's call gave during this resume. */
  secretRead(secret: HeldSecret): void {
    this.read[secret.module] = { ...this.read[secret.module], [secret.name]: secret.value };
    this.holdSecret(secret);
  }

  /** The secrets read again, for the restore to put back. */
  valuesRead(): SecretValues {
    return this.read;
  }

  private valueOf(reference: SecretReference, moduleId: string, varName: string): string {
    const value = this.read[reference.module]?.[reference.name];
    if (typeof value !== "string") {
      throw new Error(
        `${varName} in ${moduleId} holds the secret ${reference.name}, which this resume has not ` +
          `read again yet. A secret's function can read only the secrets declared before it.`,
      );
    }
    return value;
  }

  override get(moduleId: string, varName: string): any {
    const record = this.store[moduleId];
    if (record === undefined || moduleId === GlobalStore.INTERNAL_MODULE) {
      return record?.[varName];
    }
    const held = record[varName];
    if (isSecretReference(held)) {
      record[varName] = this.valueOf(held, moduleId, varName);
      return record[varName];
    }
    eachSecretReferenceIn(held, (container, name, reference) => {
      container[name] = this.valueOf(reference, moduleId, varName);
    });
    return held;
  }

  override clone(): ResumeGlobalStore {
    const copy = ResumeGlobalStore.fromCheckpoint(this.toJSON());
    copy.read = this.read;
    for (const secret of this.heldSecrets()) copy.holdSecret(secret);
    return copy;
  }
}
