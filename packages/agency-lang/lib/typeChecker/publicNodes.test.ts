import { describe, expect, it } from "vitest";
import { typeCheckSource } from "../compiler/typecheck.js";

const CALLER =
  "type Caller = { name: string; verified: boolean; address: string; callback: string | null }\n";

const errorsWith = (source: string, code: string) =>
  typeCheckSource(CALLER + source).errors.filter((e) => (e as { code?: string }).code === code);

describe("public nodes", () => {
  it("refuses a public node with any other name", () => {
    const [err] = errorsWith('public node status(caller: Caller) {\n  return "ok"\n}\n', "AG7009");
    expect(err?.message).toBe("Only nodes named `tools` and `chat` can be public.");
  });

  it("refuses a public tools node with no caller", () => {
    const [err] = errorsWith("public node tools() {\n  return []\n}\n", "AG7010");
    expect(err?.message).toBe("A public `tools` node takes one parameter, `caller: Caller`.");
  });

  it("refuses a public chat node with no caller", () => {
    const [err] = errorsWith(
      "public node chat(message: string) {\n  return message\n}\n",
      "AG7010",
    );
    expect(err?.message).toBe(
      "A public `chat` node takes two parameters, `caller: Caller` and `message: string`.",
    );
  });

  it("refuses a caller of another type", () => {
    expect(
      errorsWith("public node tools(caller: string) {\n  return []\n}\n", "AG7010"),
    ).toHaveLength(1);
  });

  it("accepts tools and chat with the right parameters", () => {
    const source =
      "public node tools(caller: Caller) {\n  return []\n}\n\n" +
      "public node chat(caller: Caller, message: string) {\n  return message\n}\n";
    expect(errorsWith(source, "AG7009")).toHaveLength(0);
    expect(errorsWith(source, "AG7010")).toHaveLength(0);
  });

  it("says nothing about an ordinary node named tools", () => {
    const source = "node tools() {\n  return []\n}\n";
    expect(errorsWith(source, "AG7009")).toHaveLength(0);
    expect(errorsWith(source, "AG7010")).toHaveLength(0);
  });
});
