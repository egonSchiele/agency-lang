import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { compile, resetCompilationCache } from "@/compiler/defaultSession.js";
import { projectTarget, readConfig } from "@/config/target.js";
import { safeDeleteDirectoryWithin } from "@/utils.js";

// A project whose agency.json trusts src/agent, with a nested folder that
// has an agency.json of its own. Compiled with the outer config, every
// module names the outer folders by a path from its own compiled file.
describe("sandbox.trustedModules in compiled output", () => {
  const packageRoot = path.resolve(__dirname, "../..");
  const projectDir = path.join(packageRoot, ".agency-tmp", "trusted-relative");
  const mainAgency = path.join(projectDir, "main.agency");
  const nestedAgency = path.join(projectDir, "examples", "demo", "demo.agency");
  const written = { source: "src/agent", compiled: "dist/agent" };

  beforeAll(() => {
    fs.mkdirSync(path.join(projectDir, "src", "agent"), { recursive: true });
    fs.mkdirSync(path.dirname(nestedAgency), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "agency.json"),
      JSON.stringify({ sandbox: { trustedModules: [written] } }),
    );
    fs.writeFileSync(path.join(path.dirname(nestedAgency), "agency.json"), "{}");
    fs.writeFileSync(
      path.join(projectDir, "src", "agent", "tools.agency"),
      "export def shout(text: string): string {\n  return text\n}\n",
    );
    fs.writeFileSync(
      mainAgency,
      'import { shout } from "./src/agent/tools.agency"\n\nnode main() {\n  return shout("hi")\n}\n',
    );
    fs.writeFileSync(nestedAgency, 'node main() {\n  return "demo"\n}\n');
  });

  afterAll(() => {
    safeDeleteDirectoryWithin(packageRoot, projectDir);
  });

  const compiled = (agencyFile: string): string => {
    const loaded = readConfig(projectTarget(projectDir)).config;
    resetCompilationCache();
    compile(loaded, agencyFile, undefined, { configDir: projectDir, quiet: true });
    return fs.readFileSync(agencyFile.replace(/\.agency$/, ".js"), "utf8");
  };

  it("names the trusted folders by a path from each compiled file", () => {
    const mainJs = compiled(mainAgency);
    expect(mainJs).toContain('source: path.join(__dirname, "src/agent")');
    expect(mainJs).toContain('compiled: path.join(__dirname, "dist/agent")');
  });

  it("reads the entries against the config's folder, not a nested agency.json", () => {
    expect(compiled(nestedAgency)).toContain('source: path.join(__dirname, "../../src/agent")');
  });

  it("writes no folder name of the build machine", () => {
    const outputs = [compiled(mainAgency), compiled(nestedAgency)];
    for (const text of outputs) {
      expect(text).not.toContain(projectDir);
      expect(text).not.toContain(packageRoot);
    }
  });

  it("leaves the loaded config as written", () => {
    expect(readConfig(projectTarget(projectDir)).config.sandbox?.trustedModules).toEqual([written]);
  });
});
