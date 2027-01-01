import {
  nativeTypeReplacer,
  nativeTypeReviver,
  toTaggedJSON,
  toTaggedRecord,
} from "../revivers/index.js";
import type { HeldSecret } from "./secretSearch.js";
import type { SecretRecord } from "../secrets.js";
import type { ObjectIds } from "../revivers/objectIds.js";
import { isRuntimeModule } from "./runtimeRecords.js";
// Value import only; redactForStatelog imports GlobalStore type-only, so this is
// a one-way runtime edge (no cycle). Keeps the default marker single-sourced.
import { REDACTED } from "../redactForStatelog.js";
import {
  objectRedaction,
  eachSecretIn,
  restoreFieldTags,
  secretFields,
  secretMarkOf,
  tagsAt,
  withoutSecrets,
  type SecretMark,
  type SecretValues,
  setObjectRedaction,
  storedFieldTags,
  type FieldTags,
} from "./shadowMetadata.js";

export type GlobalStoreJSON = {
  store: Record<string, Record<string, any>>;
  initializedModules: string[];
  /** The tags of each module's variables, by module and then by name, when
   *  any has one (`shadowMetadata.ts`). */
  tags?: Record<string, FieldTags>;
};

export class GlobalStore {
  private store: Record<string, Record<string, any>> = {};
  private initializedModules: Set<string> = new Set();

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
    // A secret's text is never added to the saved list. It is already
    // hidden in the logs (`hideSecretInLogs`).
    if (typeof value === "string" && this.secretTexts.includes(value)) {
      return;
    }
    if (this.isScrubbablePrimitive(value)) {
      this.redactions(true)!.set(value, marker);
    }
  }

  private markerFor(value: unknown): string | true | undefined {
    if (this.isRef(value)) return objectRedaction(value);
    if (typeof value === "string" && this.secretTexts.includes(value)) return true;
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
    for (const secret of this.secretTexts) {
      if (!text.includes(secret)) continue;
      secrets.push({ value: secret, label: REDACTED });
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
    for (const text of this.secretTexts) {
      target.hideSecretInLogs(text);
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
  hasAnyTags(): boolean {
    if (this.hasDurableObjectTagFlag() || this.secretTexts.length > 0) return true;
    const map = this.redactions(false);
    return map !== undefined && map.size > 0;
  }

  /** True when an object has been redacted in this store or in a branch that
   * joined it. Serialized under __internal, so it survives clone/fromJSON. */
  hasDurableObjectTagFlag(): boolean {
    return this.get(GlobalStore.INTERNAL_MODULE, GlobalStore.OBJECT_REDACTION_FLAG_KEY) === true;
  }

  private setRedactedObjectFlag(): void {
    this.setDurableObjectTagFlag();
  }

  /** Set the durable-object-tag presence flag. Monotonic (never reset —
   * over-approximating costs one redaction pass, under-approximating leaks);
   * OR'd into the parent store when a branch settles (see runBatch). */
  setDurableObjectTagFlag(): void {
    this.set(GlobalStore.INTERNAL_MODULE, GlobalStore.OBJECT_REDACTION_FLAG_KEY, true);
  }

  get(moduleId: string, varName: string): any {
    if (this.repeatPass !== undefined) {
      return this.readDuringRepeatPass(moduleId, varName);
    }
    return this.store[moduleId]?.[varName];
  }

  // ---- Global secrets (lib/runtime/secrets.ts) ----

  private static readonly SECRETS_KEY = "__secrets";

  /** The text of each secret this store holds, for scrubbing the logs. It
   *  is kept in memory only and never written to a checkpoint: the durable
   *  list (`__redactions`) is saved as plain text. A restore rebuilds it
   *  from the values it fills in (`fromJSON`). */
  private secretTexts: string[] = [];

  /** Set on the copy of the globals a resume reads its secrets again on.
   *  `results` holds the secrets read so far. */
  private repeatPass: { results: SecretValues } | undefined;

  private secretRecords(): Record<string, Record<string, SecretRecord>> {
    return this.store[GlobalStore.INTERNAL_MODULE]?.[GlobalStore.SECRETS_KEY] ?? {};
  }

  /** What the checkpoint keeps for a declaration: its saved arguments, and
   *  whether the call gave a string. */
  secretRecord(moduleId: string, name: string): SecretRecord | undefined {
    return this.secretRecords()[moduleId]?.[name];
  }

  /** The files that declare a secret this run holds a value for. */
  modulesWithSecrets(): string[] {
    const records = this.secretRecords();
    return Object.keys(records).filter((moduleId) =>
      Object.keys(records[moduleId]).some((name) => records[moduleId][name].present),
    );
  }

  recordSecret(moduleId: string, name: string, record: SecretRecord): void {
    const records = { ...this.secretRecords() };
    records[moduleId] = { ...records[moduleId], [name]: record };
    this.set(GlobalStore.INTERNAL_MODULE, GlobalStore.SECRETS_KEY, records);
  }

  /** The declarations in a stored checkpoint whose call gave a string. */
  static presentSecretsIn(json: GlobalStoreJSON): SecretMark[] {
    const records: Record<string, Record<string, SecretRecord>> = json.store?.[
      GlobalStore.INTERNAL_MODULE
    ]?.[GlobalStore.SECRETS_KEY] ?? {};
    const present: SecretMark[] = [];
    for (const module of Object.keys(records)) {
      for (const name of Object.keys(records[module] ?? {})) {
        if (records[module][name]?.present === true) present.push({ module, name });
      }
    }
    return present;
  }

  /** The values this run holds for `marks`, for a `restore(cp)` inside the
   *  run: the program already has its secrets and does not read them again. */
  secretValuesFor(marks: SecretMark[]): SecretValues {
    const values: SecretValues = {};
    for (const { module, name } of marks) {
      const value = this.store[module]?.[name];
      if (typeof value !== "string") {
        throw new Error(
          `The checkpoint holds the secret ${name} from ${module}, and this run has no value for it.`,
        );
      }
      values[module] = { ...values[module], [name]: value };
    }
    return values;
  }

  /** Each secret this run holds a value for, by name. A checkpoint is
   *  searched for these texts before it is kept (`secretSearch.ts`). */
  heldSecrets(): HeldSecret[] {
    const held: HeldSecret[] = [];
    const records = this.secretRecords();
    for (const moduleId of Object.keys(records)) {
      for (const name of Object.keys(records[moduleId])) {
        const text = this.store[moduleId]?.[name];
        if (records[moduleId][name].present && typeof text === "string") {
          held.push({ name, text });
        }
      }
    }
    return held;
  }

  /** Keep a secret's text out of the logs, without saving the text. */
  hideSecretInLogs(text: string): void {
    if (text.length > 0 && !this.secretTexts.includes(text)) {
      this.secretTexts.push(text);
    }
  }

  /** Start reading secrets again on this copy of a checkpoint's globals.
   *  Until a secret is read again, any read of it throws. */
  beginRepeatPass(): void {
    this.repeatPass = { results: {} };
  }

  /** The secrets read again, for the restore to fill in. */
  endRepeatPass(): SecretValues {
    const results = this.repeatPass?.results ?? {};
    this.repeatPass = undefined;
    return results;
  }

  /** Record the value a secret's call gave during a resume. */
  resolveSecret(mark: SecretMark, value: string): void {
    if (this.repeatPass === undefined) {
      throw new Error(`The secret ${mark.name} was read again outside a resume.`);
    }
    const results = this.repeatPass.results;
    results[mark.module] = { ...results[mark.module], [mark.name]: value };
    this.hideSecretInLogs(value);
  }

  /**
   * A read of a global while a resume reads its secrets again. The copy
   * holds null wherever a secret was. A location whose secret has been read
   * again gets its value here. A location whose secret has not been read
   * yet stops the resume: the function would otherwise see null where the
   * first run saw the secret.
   */
  private readDuringRepeatPass(moduleId: string, varName: string): any {
    const record = this.store[moduleId];
    if (record === undefined || moduleId === GlobalStore.INTERNAL_MODULE) {
      return record?.[varName];
    }
    const results = this.repeatPass!.results;
    const valueOf = (mark: SecretMark): string => {
      const value = results[mark.module]?.[mark.name];
      if (typeof value !== "string") {
        throw new Error(
          `${varName} in ${moduleId} holds the secret ${mark.name}, which this resume has not ` +
            `read again yet. A secret's function can read only the secrets declared before it.`,
        );
      }
      return value;
    };
    const own = secretMarkOf(tagsAt(record, varName));
    if (own !== undefined) {
      record[varName] = valueOf(own);
      return record[varName];
    }
    eachSecretIn(record[varName], (container, name, mark) => {
      container[name] = valueOf(mark);
    });
    return record[varName];
  }

  set(moduleId: string, varName: string, value: any): void {
    if (!this.store[moduleId]) this.store[moduleId] = {};
    this.store[moduleId][varName] = value;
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
      // A global that holds a secret is written as null (`withoutSecrets`).
      const record = withoutSecrets(contents.store[moduleId], contents.tags?.[moduleId]);
      store[moduleId] = toTaggedRecord(record, ownIds);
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
    gs.store = json.store || {};
    gs.initializedModules = new Set(json.initializedModules || []);
    for (const moduleId of Object.keys(json.tags ?? {})) {
      const record = gs.moduleRecord(moduleId);
      restoreFieldTags(record, json.tags![moduleId]);
      // A global that holds a secret is hidden in the logs again. Every
      // secret is in a global, at least the one it was declared as.
      for (const { name } of secretFields(json.tags![moduleId])) {
        if (typeof record[name] === "string") gs.hideSecretInLogs(record[name]);
      }
    }
    return gs;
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
    const copy = GlobalStore.fromJSON(this.toJSON());
    for (const text of this.secretTexts) copy.hideSecretInLogs(text);
    return copy;
  }
}
