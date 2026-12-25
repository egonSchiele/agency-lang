import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { safeDeleteDirectoryWithin } from "../utils.js";
import { canonicalize } from "../utils/canonicalize.js";
import { compiledProgram, verifiedProgram } from "./compiledProgram.js";
import { signText } from "./signing.js";

const KEY = "k".repeat(48);
const OTHER_KEY = "o".repeat(48);

const COMPILED = {
  success: true as const,
  moduleId: "agency_genuine",
  code: "export const genuine = true;",
  modules: { "helper.js": "export const helper = true;" },
  entryPath: "main.js",
  trustedModules: ["/p/dist/tool.js"],
};

describe("compiled programs", () => {
  let home: string;
  let logged: string[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "agency-signing-"));
    logged = [];
  });

  afterEach(() => {
    safeDeleteDirectoryWithin(os.tmpdir(), home);
  });

  /** A host whose Agency home is this test's folder, with `settings` set. */
  function hostWith(settings: Record<string, string> = {}): Parameters<typeof compiledProgram>[1] {
    const all: Record<string, string> = { AGENCY_HOME: path.join(home, "agency"), ...settings };
    return {
      settings: {
        read: (name) => all[name] ?? null,
        log: (level, text) => {
          logged.push(`${level}: ${text}`);
        },
      },
      system: {
        cwd: () => home,
        homeDir: () => home,
      } as Parameters<typeof compiledProgram>[1]["system"],
    };
  }

  it("a program verifies as compile returned it, and after a checkpoint's trip through JSON", () => {
    const program = compiledProgram(COMPILED, hostWith());
    expect(verifiedProgram(program, hostWith())).toEqual(program);
    expect(verifiedProgram(JSON.parse(JSON.stringify(program)), hostWith())).toEqual(program);
  });

  it.each([
    ["moduleId", "agency_other"],
    ["code", "export const forged = true;"],
    ["modules", { "helper.js": "export const forged = true;" }],
    ["modules", undefined],
    ["entryPath", "helper.js"],
    ["trustedModules", []],
    ["signature", "0".repeat(64)],
  ])("a program with a different %s is refused (%#)", (field, value) => {
    const program = { ...compiledProgram(COMPILED, hostWith()), [field]: value };
    expect(() => verifiedProgram(program, hostWith())).toThrow("doesn't match its signature");
  });

  it.each([
    ["no signature", { ...COMPILED }],
    ["a field of the wrong type", { ...COMPILED, code: 1, signature: "x" }],
    ["nothing", null],
    ["undefined", undefined],
  ])("%s is refused", (_, value) => {
    expect(() => verifiedProgram(value, hostWith())).toThrow("has no signature");
  });

  it("an edited program whose toJSON shows the genuine one never yields the edited code", () => {
    const genuine = compiledProgram(COMPILED, hostWith());
    const twoFaced = { ...genuine, code: "export const forged = true;", toJSON: () => genuine };
    expect(verifiedProgram(twoFaced, hostWith()).code).toBe(genuine.code);
  });

  it("a field run does not know is dropped", () => {
    const program = { ...compiledProgram(COMPILED, hostWith()), extra: "unsigned" };
    expect(verifiedProgram(program, hostWith())).not.toHaveProperty("extra");
  });

  it("a signature made with the same key for a checkpoint does not pass", () => {
    const settings = { AGENCY_CHECKPOINT_KEY: KEY };
    const { signature, ...program } = compiledProgram(COMPILED, hostWith(settings));
    const text = canonicalize(program);
    // The same text and key: only the label differs.
    expect(signText("agency.compiled-program.v1", text, KEY)).toBe(signature);
    const forCheckpoint = signText("agency.checkpoint.v1", text, KEY);
    expect(() =>
      verifiedProgram({ ...program, signature: forCheckpoint }, hostWith(settings)),
    ).toThrow("doesn't match its signature");
  });

  it("another Agency home, as on another machine, refuses it unless both share a key", () => {
    const here = compiledProgram(COMPILED, hostWith());
    const elsewhere = { AGENCY_HOME: path.join(home, "elsewhere") };
    expect(() => verifiedProgram(here, hostWith(elsewhere))).toThrow("AGENCY_CHECKPOINT_KEY");

    const shared = compiledProgram(COMPILED, hostWith({ AGENCY_CHECKPOINT_KEY: KEY }));
    const sharing = hostWith({ ...elsewhere, AGENCY_CHECKPOINT_KEY: KEY });
    expect(verifiedProgram(shared, sharing)).toEqual(shared);
  });

  it("a program signed with the kept key still runs once AGENCY_CHECKPOINT_KEY is set", () => {
    const before = compiledProgram(COMPILED, hostWith());
    expect(verifiedProgram(before, hostWith({ AGENCY_CHECKPOINT_KEY: KEY }))).toEqual(before);
  });

  it("a program signed with a retired key still runs, and one signed with an unknown key does not", () => {
    const old = compiledProgram(COMPILED, hostWith({ AGENCY_CHECKPOINT_KEY: OTHER_KEY }));
    const rotated = { AGENCY_CHECKPOINT_KEY: KEY, AGENCY_CHECKPOINT_KEY_OLD: OTHER_KEY };
    expect(verifiedProgram(old, hostWith(rotated))).toEqual(old);
    expect(() => verifiedProgram(old, hostWith({ AGENCY_CHECKPOINT_KEY: KEY }))).toThrow();
  });

  it("where no key can be kept, the program runs in this process, and one warning says so", () => {
    const blocked = path.join(home, "a-file");
    fs.writeFileSync(blocked, "");
    const host = hostWith({ AGENCY_HOME: blocked });
    const program = compiledProgram(COMPILED, host);
    expect(verifiedProgram(program, host)).toEqual(program);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("Set AGENCY_CHECKPOINT_KEY");
  });

  it.skipIf(process.platform === "win32")("only this user can read the kept key", () => {
    compiledProgram(COMPILED, hostWith());
    const dir = path.join(home, "agency", "keys");
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, "compiled-programs.key")).mode & 0o777).toBe(0o600);
  });
});
