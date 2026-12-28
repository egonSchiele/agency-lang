import { describe, it, expect } from "vitest";
import { liftParamDocs, paramDocs, stripBoundParams, withoutParamDocs } from "./paramDocs.js";

describe("stripBoundParams", () => {
  it("strips single @param line for bound param", () => {
    const description = `Read a file.
@param dir - The directory
@param filename - The file name`;
    const result = stripBoundParams(description, ["dir"]);
    expect(result).toBe(`Read a file.
@param filename - The file name`);
  });

  it("strips @param line without dash", () => {
    const description = `Do something.
@param dir The directory
@param filename The file`;
    const result = stripBoundParams(description, ["dir"]);
    expect(result).toBe(`Do something.
@param filename The file`);
  });

  it("strips multi-line @param entry until next @param", () => {
    const description = `Read a file.
@param dir - The directory to read from.
    Must be an absolute path.
@param filename - The file name`;
    const result = stripBoundParams(description, ["dir"]);
    expect(result).toBe(`Read a file.
@param filename - The file name`);
  });

  it("strips multi-line @param entry until blank line, preserving the blank line", () => {
    const description = `Read a file.

@param dir - The directory to read from.
    Must be absolute.

See also: writeFile`;
    const result = stripBoundParams(description, ["dir"]);
    expect(result).toBe(`Read a file.

See also: writeFile`);
  });

  it("passes through unchanged when no @param lines exist", () => {
    const description = "Read a file from a directory.";
    const result = stripBoundParams(description, ["dir"]);
    expect(result).toBe("Read a file from a directory.");
  });

  it("strips multiple bound params", () => {
    const description = `Do math.
@param a - First number
@param b - Second number
@param c - Third number`;
    const result = stripBoundParams(description, ["a", "c"]);
    expect(result).toBe(`Do math.
@param b - Second number`);
  });

  it("handles indented @param lines", () => {
    const description = `Read a file.
  @param dir - The directory
  @param filename - The file`;
    const result = stripBoundParams(description, ["dir"]);
    expect(result).toBe(`Read a file.
  @param filename - The file`);
  });

  it("returns empty string for empty input", () => {
    expect(stripBoundParams("", ["dir"])).toBe("");
  });

  it("handles empty boundParamNames array (no-op)", () => {
    const description = `@param dir - The directory`;
    expect(stripBoundParams(description, [])).toBe(description);
  });
});

describe("paramDocs", () => {
  it("reads each entry's name and text, in order, with or without the dash", () => {
    const description = `Read a file.
@param dir - The directory
@param filename The file name`;
    expect(paramDocs(description)).toEqual([
      { name: "dir", text: "The directory" },
      { name: "filename", text: "The file name" },
    ]);
  });

  it("joins an entry's continuation lines with a space, up to a blank line", () => {
    const description = `Read a file.
  @param dir - The directory to read from.
      Must be an absolute path.

See also: writeFile`;
    expect(paramDocs(description)).toEqual([
      { name: "dir", text: "The directory to read from. Must be an absolute path." },
    ]);
  });

  it("gives an empty text to an entry with nothing after its name", () => {
    expect(paramDocs("@param flag")).toEqual([{ name: "flag", text: "" }]);
  });

  it("finds no entries in a description without @param lines", () => {
    expect(paramDocs("Read a file from a directory.")).toEqual([]);
  });
});

describe("withoutParamDocs", () => {
  it("removes every entry, whatever its name, with the blank line that ends it", () => {
    const description = `Read a file.

@param dir - The directory to read from.
@param fielname - A misspelled entry

See also: writeFile`;
    expect(withoutParamDocs(description)).toBe(`Read a file.

See also: writeFile`);
  });
});

describe("parameter entries in Markdown examples", () => {
  it.each(["```", "~~~", "````"])("preserves entries inside %s fences", (fence) => {
    const example = `${fence}text\n@param input - Example only.\n${fence}`;
    const description = `Read text.\n\n${example}\n\n@param input - Actual input.\n`;
    expect(paramDocs(description)).toEqual([{ name: "input", text: "Actual input." }]);
    expect(stripBoundParams(description, ["input"])).toBe(`Read text.\n\n${example}\n`);
    expect(withoutParamDocs(description)).toBe(`Read text.\n\n${example}\n`);
  });

  it("does not end a fence at a shorter fence inside the example", () => {
    const description =
      "````text\n```\n@param input - Still an example.\n````\n\n@param input - Actual input.";
    expect(paramDocs(description)).toEqual([{ name: "input", text: "Actual input." }]);
  });

  it.each(["```", "~~~", "````"])("keeps a %s example inside its parameter entry", (fence) => {
    const pathEntry = [
      "@param path - The file. For example:",
      `${fence}text`,
      "first",
      "",
      "@param other - inside the example",
      fence,
      "The example belongs to path.",
    ].join("\n");
    const description = `Read a file.\n\n${pathEntry}\n@param other - Actual option.\n\nMore details.`;
    expect(paramDocs(description)).toEqual([
      {
        name: "path",
        text: `The file. For example: ${fence}text first  @param other - inside the example ${fence} The example belongs to path.`,
      },
      { name: "other", text: "Actual option." },
    ]);
    expect(stripBoundParams(description, ["other"])).toBe(
      `Read a file.\n\n${pathEntry}\nMore details.`,
    );
    expect(stripBoundParams(description, ["path"])).toBe(
      "Read a file.\n\n@param other - Actual option.\n\nMore details.",
    );
    expect(withoutParamDocs(description)).toBe("Read a file.\n\nMore details.");
  });
});

describe("inline code before parameter documentation", () => {
  it("does not treat backticks inside the opening line as a fenced example", () => {
    const prose = "```literal``` is inline code.";
    const description = prose + "\n@param input - Actual input.";
    expect(paramDocs(description)).toEqual([{ name: "input", text: "Actual input." }]);
    expect(stripBoundParams(description, ["input"])).toBe(prose);
  });
});

describe("liftParamDocs", () => {
  it("moves each named @param entry out of the text, continuation lines included", () => {
    const doc = [
      "Read a file.",
      "",
      "  @param filename - Path inside dir.",
      "  @param limit - Lines to return,",
      "    0 for the default.",
      "  @param ghost - Not a parameter.",
    ].join("\n");
    const lifted = liftParamDocs(doc, ["filename", "limit", "dir"]);
    expect({ ...lifted.params }).toEqual({
      filename: "Path inside dir.",
      limit: "Lines to return, 0 for the default.",
    });
    expect(lifted.description).toBe("Read a file.\n\n  @param ghost - Not a parameter.");
  });

  it("keeps the first entry when a name is documented twice", () => {
    const lifted = liftParamDocs("@param a - one\n@param a - two", ["a"]);
    expect({ ...lifted.params }).toEqual({ a: "one" });
    expect(lifted.description).toBe("@param a - two");
  });

  it("finds a parameter named like an Object property only when it has an entry", () => {
    const names = ["constructor", "toString"];
    const lifted = liftParamDocs("Build it.\n@param constructor - The class to build.", names);
    expect(lifted.params.constructor).toBe("The class to build.");
    expect(lifted.params.toString).toBeUndefined();
    expect(lifted.description).toBe("Build it.");
  });

  it("leaves an @param line inside a fenced example alone", () => {
    const example = "```text\n@param input - Example only.\n```";
    const lifted = liftParamDocs(`Read text.\n\n${example}\n\n@param input - Actual input.`, [
      "input",
    ]);
    expect({ ...lifted.params }).toEqual({ input: "Actual input." });
    expect(lifted.description).toBe(`Read text.\n\n${example}\n`);
  });
});
