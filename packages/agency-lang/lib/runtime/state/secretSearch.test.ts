import { describe, expect, it } from "vitest";
import { findSecretText, secretTextError } from "./secretSearch.js";

const KEY = { name: "KEY", text: "sk-live-1234" };

describe("findSecretText", () => {
  it("finds nothing in data that does not hold the text", () => {
    const json = { stack: [{ locals: { city: "Rome", count: 3, none: null } }] };
    expect(findSecretText(json, [KEY])).toBeUndefined();
  });

  it("finds a value equal to the secret, and names where it is", () => {
    const json = { stack: { stack: [{ locals: { copy: "sk-live-1234" } }] } };
    expect(findSecretText(json, [KEY])).toEqual({
      name: "KEY",
      path: "stack.stack[0].locals.copy",
    });
  });

  it("finds the secret inside a longer string", () => {
    const json = { globals: { store: { "main.agency": { header: "Bearer sk-live-1234" } } } };
    expect(findSecretText(json, [KEY])?.path).toBe("globals.store.main.agency.header");
  });

  it("finds the secret inside a list and a nested record", () => {
    const json = { messages: [{ role: "user", content: [{ text: "use sk-live-1234 now" }] }] };
    expect(findSecretText(json, [KEY])?.path).toBe("messages[0].content[0].text");
  });

  it("finds the secret used as a field name", () => {
    const json = { locals: { lookup: { "sk-live-1234": true } } };
    expect(findSecretText(json, [KEY])).toEqual({
      name: "KEY",
      path: "locals.lookup (a field name)",
    });
  });

  it("names the secret that was found when there are several", () => {
    const other = { name: "OTHER", text: "tok-9" };
    expect(findSecretText({ a: "tok-9" }, [KEY, other])?.name).toBe("OTHER");
  });

  it("does not find a changed copy", () => {
    expect(findSecretText({ a: "SK-LIVE-1234" }, [KEY])).toBeUndefined();
  });

  it("ignores a secret whose text is empty", () => {
    expect(findSecretText({ a: "anything" }, [{ name: "EMPTY", text: "" }])).toBeUndefined();
  });

  it("searches a very deep value without overflowing the stack", () => {
    let deep: unknown = "sk-live-1234";
    for (let level = 0; level < 20000; level++) {
      deep = [deep];
    }
    expect(findSecretText(deep, [KEY])?.name).toBe("KEY");
  });
});

describe("secretTextError", () => {
  it("names the secret and the place, and not the text", () => {
    const message = secretTextError({ name: "KEY", path: "stack.stack[0].locals.header" }).message;
    expect(message).toContain("stack.stack[0].locals.header");
    expect(message).toContain("the secret KEY");
    expect(message).not.toContain("sk-live-1234");
  });
});
