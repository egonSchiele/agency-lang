import { describe, expect, it } from "vitest";
import { reviveNative, toTaggedJSON } from "../revivers/index.js";
import {
  eachSecretIn,
  restoreFieldTags,
  SecretInListError,
  secretMarkOf,
  secretsAreHidden,
  secretTags,
  setTagsAt,
  tagsAt,
  withoutSecrets,
  withSecretsFilled,
  withSecretsHidden,
  type SecretMark,
} from "./shadowMetadata.js";

const MARK: SecretMark = { module: "m", name: "KEY" };

describe("a secret's mark", () => {
  it("cannot be put on an item of a list", () => {
    const list = ["sk-1"];
    expect(() => setTagsAt(list, 0, secretTags(MARK))).toThrow(SecretInListError);
    expect(tagsAt(list, 0)).toBeUndefined();
  });

  it("can be put on a field of a plain record", () => {
    const record = { token: "sk-1" };
    expect(() => setTagsAt(record, "token", secretTags(MARK))).not.toThrow();
    expect(secretMarkOf(tagsAt(record, "token"))).toEqual(MARK);
  });

  it("is read back from the tags secretTags makes", () => {
    expect(secretMarkOf(secretTags(MARK))).toEqual(MARK);
  });

  it("is not found in ordinary tags, in no tags, or in a malformed mark", () => {
    expect(secretMarkOf({ source: "guide" })).toBeUndefined();
    expect(secretMarkOf(undefined)).toBeUndefined();
    expect(secretMarkOf({ __secret: "x" })).toBeUndefined();
    expect(secretMarkOf({ __secret: { module: 1 } })).toBeUndefined();
  });
});

describe("withoutSecrets", () => {
  const fields = { KEY: secretTags(MARK), plain: { source: "guide" } };

  it("returns the values themselves when no checkpoint is being written", () => {
    const values = { KEY: "sk-1", plain: "a" };
    expect(withoutSecrets(values, fields)).toBe(values);
  });

  it("returns a copy with each marked name set to null while a checkpoint is written", () => {
    const values = { KEY: "sk-1", plain: "a" };
    const shown = withSecretsHidden(() => withoutSecrets(values, fields));
    expect(shown).not.toBe(values);
    expect(shown).toEqual({ KEY: null, plain: "a" });
    expect(values).toEqual({ KEY: "sk-1", plain: "a" });
  });

  it("returns a record with no marked field as it is, even while a checkpoint is written", () => {
    const values = { plain: "a" };
    expect(withSecretsHidden(() => withoutSecrets(values, { plain: { source: "guide" } }))).toBe(
      values,
    );
    expect(withSecretsHidden(() => withoutSecrets(values, undefined))).toBe(values);
  });
});

describe("withSecretsHidden", () => {
  it("hides only for the length of the call", () => {
    expect(secretsAreHidden()).toBe(false);
    expect(withSecretsHidden(() => secretsAreHidden())).toBe(true);
    expect(secretsAreHidden()).toBe(false);
  });

  it("puts the previous state back after a throw", () => {
    expect(() =>
      withSecretsHidden(() => {
        throw new Error("write failed");
      }),
    ).toThrow("write failed");
    expect(secretsAreHidden()).toBe(false);

    withSecretsHidden(() => {
      expect(() =>
        withSecretsHidden(() => {
          throw new Error("inner write failed");
        }),
      ).toThrow("inner write failed");
      expect(secretsAreHidden()).toBe(true);
    });
    expect(secretsAreHidden()).toBe(false);
  });
});

describe("restoreFieldTags with a secret", () => {
  const stored = () => ({ KEY: secretTags(MARK), copy: secretTags(MARK) });

  it("puts the secret's value at each marked name while a restore fills", () => {
    const container = { KEY: null, copy: null, other: 1 };
    withSecretsFilled({ m: { KEY: "value" } }, () => restoreFieldTags(container, stored()));
    expect(container).toEqual({ KEY: "value", copy: "value", other: 1 });
    expect(secretMarkOf(tagsAt(container, "KEY"))).toEqual(MARK);
    expect(secretMarkOf(tagsAt(container, "copy"))).toEqual(MARK);
  });

  it("throws for a marked name when the restore has no value for the secret", () => {
    const container = { KEY: null, copy: null };
    expect(() => withSecretsFilled({}, () => restoreFieldTags(container, stored()))).toThrow(
      /secret KEY from m/,
    );
  });

  it("leaves the stored value alone when no restore is filling", () => {
    const container = { KEY: null, copy: "kept", other: 1 };
    restoreFieldTags(container, stored());
    expect(container).toEqual({ KEY: null, copy: "kept", other: 1 });
    expect(secretMarkOf(tagsAt(container, "KEY"))).toEqual(MARK);
  });
});

describe("eachSecretIn", () => {
  type Found = { container: object; name: string; mark: SecretMark; underList: boolean };

  function find(value: unknown): Found[] {
    const found: Found[] = [];
    eachSecretIn(value, (container, name, mark, underList) => {
      found.push({ container, name, mark, underList });
    });
    return found;
  }

  it("finds a marked field at the top level", () => {
    const record = { token: "sk-1", other: 1 };
    setTagsAt(record, "token", secretTags(MARK));
    expect(find(record)).toEqual([
      { container: record, name: "token", mark: MARK, underList: false },
    ]);
  });

  it("finds a marked field inside a nested record", () => {
    const headers = { Authorization: "sk-1" };
    setTagsAt(headers, "Authorization", secretTags(MARK));
    const found = find({ request: { headers } });
    expect(found).toHaveLength(1);
    expect(found[0].container).toBe(headers);
    expect(found[0]).toMatchObject({ name: "Authorization", mark: MARK, underList: false });
  });

  it("finds a marked field of a record held in a list, and says it is under a list", () => {
    const entry = { token: "sk-1" };
    setTagsAt(entry, "token", secretTags(MARK));
    const found = find({ entries: [{ token: "plain" }, entry] });
    expect(found).toHaveLength(1);
    expect(found[0].container).toBe(entry);
    expect(found[0]).toMatchObject({ name: "token", mark: MARK, underList: true });
  });

  it("ends on a record that contains itself", () => {
    const record: Record<string, unknown> = { token: "sk-1" };
    record.self = record;
    setTagsAt(record, "token", secretTags(MARK));
    expect(find(record)).toEqual([
      { container: record, name: "token", mark: MARK, underList: false },
    ]);
  });

  it("finds nothing in a value that is not a record or a list", () => {
    expect(find("sk-1")).toEqual([]);
    expect(find(null)).toEqual([]);
  });
});

describe("a marked field through the serializer", () => {
  function headers(): { Authorization: string; Accept: string } {
    const record = { Authorization: "sk-1", Accept: "json" };
    setTagsAt(record, "Authorization", secretTags(MARK));
    return record;
  }

  it("is written with no value while a checkpoint is written", () => {
    const record = headers();
    const written = withSecretsHidden(() => toTaggedJSON(record));
    const text = JSON.stringify(written);
    expect(text).not.toContain("sk-1");
    expect(text).toContain("json");
    expect(record.Authorization).toBe("sk-1");
  });

  it("is written with its value when nothing is hidden, as for a fork branch's copy", () => {
    expect(JSON.stringify(toTaggedJSON(headers()))).toContain("sk-1");
  });

  it("gets the value of its secret back when the hidden form is revived", () => {
    const written = withSecretsHidden(() => toTaggedJSON(headers()));
    const revived = withSecretsFilled({ m: { KEY: "sk-2" } }, () => reviveNative(written));
    expect(revived).toEqual({ Authorization: "sk-2", Accept: "json" });
    expect(secretMarkOf(tagsAt(revived, "Authorization"))).toEqual(MARK);
  });
});
