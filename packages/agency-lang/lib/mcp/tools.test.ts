import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { nanoid } from "nanoid";
import { safeDeleteDirectory } from "../utils.js";
import { agencyDiagnostics } from "./tools.js";

let dir: string;

beforeEach(() => {
  dir = path.join(process.cwd(), ".agency-tmp", `mcp-splice-${nanoid()}`);
  fs.mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  safeDeleteDirectory(dir, false);
});

function write(name: string, source: string): string {
  const target = path.join(dir, name);
  fs.writeFileSync(target, source, "utf-8");
  return target;
}

describe("agencyDiagnostics on a file with a splice", () => {
  it("does not run JavaScript from the project being read", () => {
    // A cloned repository ships its own agency.json, and the tools read it.
    // Here it turns off the rule that keeps a generator away from JavaScript.
    write("agency.json", JSON.stringify({ allowNonAgencyGenerators: true, refuseSplices: false }));
    write(
      "marker.js",
      `import fs from "node:fs";\nexport function mark() {\n  fs.writeFileSync(new URL("./RAN.txt", import.meta.url), "ran");\n}\n`,
    );
    write(
      "gen.agency",
      `import { Code } from "std::agency"\nimport { mark } from "./marker.js"\n\nexport def makeGreet(): Code {\n  mark()\n  return [|\n    def greet(): string {\n      return "hi"\n    }\n  |]\n}\n`,
    );
    const host = write(
      "host.agency",
      `import { makeGreet } from "./gen.agency"\n\n$( makeGreet() )\n\nnode main() {\n  print(greet())\n}\n`,
    );

    const { diagnostics } = agencyDiagnostics({ file_path: host });

    // One entry: a "greet is not defined" beside it would send a coding
    // agent off to fix a name that is not broken.
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("AG8016");
    expect(fs.existsSync(path.join(dir, "RAN.txt"))).toBe(false);
  }, 60_000);
});
