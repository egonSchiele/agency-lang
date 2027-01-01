import { describe, expect, it } from "vitest";
import { jsonSnapshot, SecretError } from "./secrets.js";

const WHAT = "The arguments";

function refusal(value: unknown): string {
  try {
    jsonSnapshot(value, WHAT);
  } catch (error) {
    expect(error).toBeInstanceOf(SecretError);
    return (error as Error).message;
  }
  throw new Error("jsonSnapshot did not refuse the value");
}

describe("jsonSnapshot: what it copies", () => {
  it("returns a deep copy of nested records and lists", () => {
    const original = { outer: { items: [1, { name: "a" }] }, flag: true };
    const copy = jsonSnapshot(original, WHAT);
    expect(copy).toEqual({ outer: { items: [1, { name: "a" }] }, flag: true });
    expect(copy).not.toBe(original);

    original.outer.items.push(3);
    (original.outer.items[1] as { name: string }).name = "changed";
    original.flag = false;
    expect(copy).toEqual({ outer: { items: [1, { name: "a" }] }, flag: true });
  });

  it("turns undefined into null and keeps an explicit null", () => {
    expect(jsonSnapshot(undefined, WHAT)).toBeNull();
    expect(jsonSnapshot(null, WHAT)).toBeNull();
    expect(jsonSnapshot({ a: undefined, b: null, c: [undefined] }, WHAT)).toEqual({
      a: null,
      b: null,
      c: [null],
    });
  });

  it("keeps a key named __proto__ as data", () => {
    const original = JSON.parse('{"__proto__": {"a": 1}}');
    const copy = jsonSnapshot(original, WHAT) as object;
    expect(Object.getOwnPropertyDescriptor(copy, "__proto__")?.value).toEqual({ a: 1 });
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(JSON.stringify(copy)).toBe('{"__proto__":{"a":1}}');
  });

  it("keeps a key named __nativeType as data", () => {
    const original = { __nativeType: "Date", value: "2020-01-01" };
    expect(jsonSnapshot(original, WHAT)).toEqual({ __nativeType: "Date", value: "2020-01-01" });
  });
});

describe("jsonSnapshot: what it refuses", () => {
  it("refuses a function", () => {
    expect(refusal(() => 1)).toContain("it is a function");
  });

  it("refuses a Date", () => {
    expect(refusal(new Date(0))).toContain("not a plain record");
  });

  it("refuses a Map", () => {
    expect(refusal(new Map())).toContain("not a plain record");
  });

  it("refuses NaN and Infinity", () => {
    expect(refusal(NaN)).toContain("not a finite number");
    expect(refusal(Infinity)).toContain("not a finite number");
  });

  it("refuses a bigint", () => {
    expect(refusal(10n)).toContain("it is a bigint");
  });

  it("refuses a symbol", () => {
    expect(refusal(Symbol("s"))).toContain("it is a symbol");
  });

  it("refuses a list with a hole", () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(refusal([1, , 3])).toContain("no item at index 1");
  });

  it("refuses a record with a getter, without reading it", () => {
    let reads = 0;
    const record = {
      get token(): string {
        reads++;
        return "sk-1";
      },
    };
    expect(refusal(record)).toContain('its field "token" is computed when read');
    expect(reads).toBe(0);
  });

  it("refuses a record that contains itself", () => {
    const record: Record<string, unknown> = { name: "a" };
    record.self = record;
    const message = refusal(record);
    expect(message).toContain(".self");
    expect(message).toContain("it contains itself");
  });

  it("refuses a toJSON field as a function and never calls it", () => {
    let calls = 0;
    const record = {
      name: "a",
      toJSON: () => {
        calls++;
        return "replaced";
      },
    };
    const message = refusal(record);
    expect(message).toContain(".toJSON");
    expect(message).toContain("it is a function");
    expect(calls).toBe(0);
  });

  it("refuses a string equal to a held secret, naming the path and the secret", () => {
    const held = [{ module: "m", name: "KEY", value: "sk-live-123" }];
    try {
      jsonSnapshot({ headers: { Authorization: "sk-live-123", Accept: "json" } }, WHAT, held);
      throw new Error("jsonSnapshot did not refuse the value");
    } catch (error) {
      expect(error).toBeInstanceOf(SecretError);
      const message = (error as Error).message;
      expect(message).toContain(".headers.Authorization");
      expect(message).toContain("is the secret KEY");
      expect(message).not.toContain("sk-live-123");
    }
  });

  it("keeps a string that only contains a held secret", () => {
    const held = [{ module: "m", name: "KEY", value: "sk-live-123" }];
    expect(jsonSnapshot(["Bearer sk-live-123"], WHAT, held)).toEqual(["Bearer sk-live-123"]);
  });

  it("names the path in the error and never the value", () => {
    const message = refusal({ outer: { items: ["fine", 123456789n] } });
    expect(message).toContain(`${WHAT}.outer.items[1]`);
    expect(message).not.toContain("123456789");

    const second = refusal({ outer: { when: new Date("2020-05-06T00:00:00Z") } });
    expect(second).toContain(`${WHAT}.outer.when`);
    expect(second).not.toContain("2020");
  });
});
