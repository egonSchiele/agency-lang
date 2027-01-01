import { describe, expect, it } from "vitest";
import { typeCheckSource } from "../compiler/typecheck.js";

function errorsWith(code: string, source: string): { message: string }[] {
  return typeCheckSource(source).errors.filter((e) => (e as { code?: string }).code === code);
}

const READ_KEY = `def readKey(name: string): string | null {
  return name
}
`;

describe("AG2027: a secret must be the result of a call", () => {
  it("reports a literal", () => {
    const errors = errorsWith("AG2027", 'secret KEY = "sk-live-123"\n');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("The secret 'KEY' must be the result of a call");
  });

  it("reports a method call", () => {
    const source = 'const config = { name: "a" }\nsecret KEY = config.name.trim()\n';
    expect(errorsWith("AG2027", source)).toHaveLength(1);
  });

  it("does not report a call, with or without a handler", () => {
    expect(errorsWith("AG2027", `${READ_KEY}secret KEY = readKey("a")\n`)).toEqual([]);
    expect(errorsWith("AG2027", `${READ_KEY}secret KEY = readKey("a") with approve\n`)).toEqual([]);
  });
});

describe("AG2028: a secret cannot be another secret's argument", () => {
  it("reports a secret declared above, passed by position", () => {
    const source = `${READ_KEY}secret FIRST = readKey("a")\nsecret SECOND = readKey(FIRST)\n`;
    const errors = errorsWith("AG2028", source);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("The secret 'SECOND' passes the secret 'FIRST'");
  });

  it("reports one passed by name, inside a record, and under a handler", () => {
    const byName = `${READ_KEY}secret FIRST = readKey("a")\nsecret SECOND = readKey(name: FIRST)\n`;
    expect(errorsWith("AG2028", byName)).toHaveLength(1);

    const inRecord = `def readWith(options: any): string | null {
  return options.key
}
${READ_KEY}secret FIRST = readKey("a")
secret SECOND = readWith({ key: FIRST }) with approve
`;
    expect(errorsWith("AG2028", inRecord)).toHaveLength(1);
  });

  it("does not report an ordinary global, or a secret read inside the function", () => {
    const source = `${READ_KEY}let config = { name: "a" }
secret FIRST = readKey(config.name)
def readBoth(): string | null {
  return FIRST
}
secret SECOND = readBoth()
`;
    expect(errorsWith("AG2028", source)).toEqual([]);
  });
});
