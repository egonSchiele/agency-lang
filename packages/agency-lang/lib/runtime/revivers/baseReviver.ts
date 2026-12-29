export interface BaseReviver<T> {
  nativeTypeName(): string;
  isInstance(value: unknown): value is T;
  serialize(value: T): Record<string, unknown>;
  validate(value: Record<string, unknown>): boolean;
  revive(value: Record<string, unknown>): T;
  /** False for a value that needs no object ID in a checkpoint. A reviver
   *  without this method gives every value one. */
  hasIdentity?(value: T): boolean;
}
