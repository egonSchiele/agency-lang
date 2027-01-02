import { describe, expect, it } from "vitest";
import type { ShellSandbox } from "./host.js";
import { blockedSitesNote, hiddenRefusalNote, sandboxNote } from "./sandboxNotes.js";

const sandbox: ShellSandbox = {
  writable: ["/work/proj"],
  protected: [],
  pinned: [],
  unreadable: [],
  readable: [],
  hidden: [],
  environment: {},
  hosts: [],
  localPorts: false,
};

describe("the note a line that exited 0 gets", () => {
  it("doesn't tell a program that can't leave the sandbox to run it outside", () => {
    const note = hiddenRefusalNote("x: Operation not permitted", false);
    expect(note).toContain("can't leave the sandbox");
    expect(note).not.toContain("outsideSandbox");
  });

  it("is there when stderr shows a refused file or a refused site", () => {
    const file = "fatal: Unable to create '.git/index.lock': Operation not permitted";
    for (const refusal of [file, blockedSitesNote(["github.com"])]) {
      expect(hiddenRefusalNote(`progress\n${refusal}\n`)).toContain("run only that part again");
    }
  });

  it("is not there for a warning, or for nothing", () => {
    expect(hiddenRefusalNote("npm warn deprecated glob@7.2.3")).toBe("");
    expect(hiddenRefusalNote("")).toBe("");
  });
});

// The note is what tells a model whether leaving the sandbox would help,
// so it has to say what this sandbox really allows.
describe("the note a failed sandboxed command gets", () => {
  it("says there is no network and no local ports when there are none", () => {
    const note = sandboxNote(sandbox, "run it again outside");
    expect(note).toContain("It can write only in /work/proj, and it cannot read");
    expect(note).toContain("It has no network, and it cannot open or reach local ports");
    expect(note).toContain("If that is why it failed, run it again outside.");
  });

  it("names every folder it can write in, up to twenty", () => {
    const writing = (writable: string[]): string => sandboxNote({ ...sandbox, writable }, "x");
    expect(writing(["/work/proj", "/private/tmp", "/work/memo"])).toContain(
      "only in /work/proj, /private/tmp, /work/memo, and",
    );
    const many = Array.from({ length: 22 }, (_, index) => `/w${index}`);
    expect(writing(many)).toContain("/w18, /w19 and 2 more, and");
    expect(writing([])).toContain("It can write in no folder, and");
  });

  it("names the sites it reaches", () => {
    const note = sandboxNote({ ...sandbox, hosts: ["registry.npmjs.org", "pypi.org"] }, "x");
    expect(note).toContain(
      "It reaches only these sites: registry.npmjs.org, pypi.org, and it cannot",
    );
    expect(note).not.toContain("has no network");
  });

  // The tool's own error blames the site's certificate.
  it("says the certificate service is off only for a sandbox with sites that lacks it", () => {
    const withSites = { ...sandbox, hosts: ["registry.npmjs.org"] };
    const words = "fails on https with a certificate error.";
    expect(sandboxNote(withSites, "x")).toContain(words);
    expect(sandboxNote({ ...withSites, certificateService: true }, "x")).not.toContain(words);
    expect(sandboxNote(sandbox, "x")).not.toContain(words);
  });

  // In a sandbox that cannot reach the registry, the sentence would tell
  // a model to ignore the error when the person needs to list the site.
  it("says pnpm reaches the registry another way only where it is sent that way", () => {
    const pnpm = "pnpm reaches the npm registry another way";
    const sent = {
      ...sandbox,
      hosts: ["registry.npmjs.org"],
      environment: { pnpm_config_userconfig: "/cache/agency-sandbox/pnpm-userconfig" },
    };
    expect(sandboxNote(sent, "x")).toContain(pnpm);
    expect(sandboxNote({ ...sandbox, hosts: ["example.com"] }, "x")).not.toContain(pnpm);
    // The registry is listed, and its file could not be written.
    expect(sandboxNote({ ...sandbox, hosts: ["registry.npmjs.org"] }, "x")).not.toContain(pnpm);
  });

  // pnpm's own refusal names two ways past the rule, so the note has to
  // say they are not to be taken, and that leaving is not the fix.
  it("says how old a new package version must be, and not to get it another way", () => {
    const aged = { ...sandbox, hosts: ["registry.npmjs.org"], packageAgeDays: 7 };
    const note = sandboxNote(aged, "run it again outside");
    expect(note).toContain("A new package version must be 7 days old to be installed here.");
    expect(note).toContain("not outside the sandbox");
    expect(note).toContain("`minimumReleaseAgeExclude`");
    expect(note).toContain("not by rewriting the lockfile");
    expect(note.indexOf("run it again outside")).toBeLessThan(note.indexOf("A new package"));
    expect(sandboxNote({ ...aged, packageAgeDays: 1 }, "x")).toContain("must be 1 day old");
  });

  it("ends with the caller's note about refused programs, only when some are refused", () => {
    const note = "Web browsers can't start in the sandbox.";
    const refusing = {
      ...sandbox,
      refusedPrograms: { paths: ["/Applications/Firefox.app"], note },
    };
    expect(sandboxNote(refusing, "x").endsWith(` ${note}`)).toBe(true);
    const none = { ...sandbox, refusedPrograms: { paths: [], note } };
    for (const without of [sandbox, none]) {
      expect(sandboxNote(without, "x")).not.toContain(note);
    }
  });

  it("says nothing of a package age when there is none", () => {
    for (const none of [sandbox, { ...sandbox, packageAgeDays: 0 }]) {
      expect(sandboxNote(none, "x")).not.toContain("package version");
    }
  });

  it("says local ports are on when they are", () => {
    const note = sandboxNote({ ...sandbox, localPorts: true }, "x");
    expect(note).toContain("It has no network, and it can use local ports.");
  });

  it("says the person can turn local ports on when they are off", () => {
    expect(sandboxNote(sandbox, "x")).toContain("(the person can turn that on)");
  });
});
