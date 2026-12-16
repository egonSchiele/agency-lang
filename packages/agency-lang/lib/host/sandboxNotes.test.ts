import { describe, expect, it } from "vitest";
import type { ShellSandbox } from "./host.js";
import { sandboxNote } from "./sandboxNotes.js";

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

// The note is what tells a model whether leaving the sandbox would help,
// so it has to say what this sandbox really allows.
describe("the note a failed sandboxed command gets", () => {
  it("says there is no network and no local ports when there are none", () => {
    const note = sandboxNote(sandbox, "run it again outside");
    expect(note).toContain("It can write only in /work/proj and temp folders");
    expect(note).toContain("It has no network, and it cannot open or reach local ports");
    expect(note).toContain("If that is why it failed, run it again outside.");
  });

  it("names the sites it reaches", () => {
    const note = sandboxNote({ ...sandbox, hosts: ["registry.npmjs.org", "pypi.org"] }, "x");
    expect(note).toContain(
      "It reaches only these sites: registry.npmjs.org, pypi.org, and it cannot",
    );
    expect(note).not.toContain("has no network");
  });

  // A download that waits for the service hangs with no error to read.
  it("says the certificate service is off only for a sandbox with sites that lacks it", () => {
    const withSites = { ...sandbox, hosts: ["registry.npmjs.org"] };
    expect(sandboxNote(withSites, "x")).toContain("such as pnpm 12, hangs on a download. If that");
    expect(sandboxNote({ ...withSites, certificateService: true }, "x")).not.toContain("pnpm 12");
    expect(sandboxNote(sandbox, "x")).not.toContain("pnpm 12");
  });

  it("says local ports are on when they are", () => {
    const note = sandboxNote({ ...sandbox, localPorts: true }, "x");
    expect(note).toContain("It has no network, and it can use local ports.");
  });

  it("says the person can turn local ports on when they are off", () => {
    expect(sandboxNote(sandbox, "x")).toContain("(the person can turn that on)");
  });
});
