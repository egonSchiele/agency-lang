import { describe, expect, it } from "vitest";
import type { ShellSandbox } from "../host.js";
import { SANDBOX_EXEC, allowedServices, sandboxedTarget, seatbeltProfile } from "./seatbelt.js";

const sandbox: ShellSandbox = {
  writable: ['/work/my "proj")', "/private/tmp"],
  protected: ['/work/my "proj")/.git/hooks'],
  pinned: ['/work/my "proj")/.git'],
  unreadable: ["/Users/me"],
  readable: ['/work/my "proj")', "/Users/me/.nvm/versions/node/v25.1.0"],
  hidden: ["/Users/me/.cargo/credentials.toml"],
  environment: {},
  hosts: [],
  localPorts: false,
};

describe("seatbelt profile, the network", () => {
  const networkRules = (profile: string): string[] =>
    profile.split("\n").filter((line) => /\(allow[^)]*network/.test(line));

  it("allows one outbound address, the proxy's port", () => {
    const { profile } = seatbeltProfile({ ...sandbox, hosts: ["registry.npmjs.org"] }, 51234);
    expect(networkRules(profile)).toEqual([
      '(allow network-outbound (remote ip "localhost:51234"))',
    ]);
    // The sites are the proxy's to check: none is in the profile.
    expect(profile).not.toContain("registry.npmjs.org");
  });

  // The service fetches what a certificate tells it to, from outside the
  // sandbox, so sites alone must not open it.
  it("allows the certificate service only when the sandbox asks for it", () => {
    const withSites = { ...sandbox, hosts: ["registry.npmjs.org"] };
    expect(seatbeltProfile(withSites, 51234).profile).not.toContain("com.apple.trustd.agent");
    const asked = seatbeltProfile({ ...withSites, certificateService: true }, 51234);
    expect(asked.profile).toContain('(allow mach-lookup (global-name "com.apple.trustd.agent"))');
    // And never for a sandbox with no proxy running.
    const noProxy = seatbeltProfile({ ...sandbox, certificateService: true });
    expect(noProxy.profile).not.toContain("com.apple.trustd.agent");
  });

  it("allows nothing for a sandbox with sites whose proxy is not running", () => {
    const { profile } = seatbeltProfile({ ...sandbox, hosts: ["registry.npmjs.org"] });
    expect(networkRules(profile)).toEqual([]);
    expect(profile).not.toContain("com.apple.trustd.agent");
  });

  it("allows binding, accepting and reaching loopback with local ports on", () => {
    const { profile } = seatbeltProfile({ ...sandbox, localPorts: true });
    expect(networkRules(profile)).toEqual([
      '(allow network-bind (local ip "localhost:*"))',
      '(allow network-inbound (local ip "localhost:*"))',
      '(allow network-outbound (remote ip "localhost:*"))',
    ]);
    expect(profile).not.toContain("com.apple.trustd.agent");
  });

  it("passes the proxy's port through `sandboxedTarget`", () => {
    const target = sandboxedTarget({ file: "/bin/ls", args: [] }, sandbox, 51234);
    expect(target.args.join(" ")).toContain("localhost:51234");
  });
});

describe("seatbelt profile", () => {
  it("puts no path in the profile text", () => {
    const { profile, params } = seatbeltProfile(sandbox);
    for (const value of Object.values(params)) expect(profile).not.toContain(value);
    expect(Object.values(params)).toContain('/work/my "proj")');
  });
  it("names every path as a parameter", () => {
    const { profile, params } = seatbeltProfile(sandbox);
    for (const name of Object.keys(params)) expect(profile).toContain(`(param "${name}")`);
    expect(Object.keys(params)).toHaveLength(8);
  });
  it("starts from deny default and never allows the network", () => {
    const { profile } = seatbeltProfile(sandbox);
    expect(profile).toContain("(deny default)");
    expect(profile).not.toMatch(/\(allow[^)]*network/);
  });
  it("lets a command signal only processes in its own sandbox", () => {
    const { profile } = seatbeltProfile(sandbox);
    expect(profile).toContain("(allow signal (target same-sandbox))");
    expect(profile).not.toMatch(/\(allow[^)]*\bsignal\b(?! \(target same-sandbox\))/);
  });
  it("orders the rules so the later one wins", () => {
    const { profile } = seatbeltProfile(sandbox);
    const at = (text: string) => profile.indexOf(text);
    expect(at("(deny file-read*")).toBeLessThan(
      at('(allow file-read* (subpath (param "READABLE_0")'),
    );
    expect(at("(allow file-write*")).toBeLessThan(at("(deny file-write*"));
    expect(at('(allow file-read* (subpath (param "READABLE_0")')).toBeLessThan(
      at('(deny file-read* (subpath (param "HIDDEN_0")'),
    );
  });
  it("pins a path without protecting what it holds", () => {
    const { profile } = seatbeltProfile(sandbox);
    expect(profile).toContain('(literal (param "PINNED_0"))');
    expect(profile).not.toContain('(subpath (param "PINNED_0"))');
    expect(profile).toContain('(subpath (param "PROTECTED_0"))');
  });
  it("denies writes to what git runs, by name, after every allow", () => {
    const { profile } = seatbeltProfile(sandbox);
    const rule = profile.lastIndexOf('(regex #"/\\.git$")');
    expect(rule).toBeGreaterThan(profile.indexOf("(allow file-write*"));
    expect(profile.slice(rule)).not.toContain("(allow");
  });
  // CI runs on Linux, where `seatbelt.mac.test.ts` is skipped, so this is
  // the only check there that a worktree's git folder is covered.
  it("names a worktree's git folder, its pointers and its submodules", () => {
    const { profile } = seatbeltProfile(sandbox);
    for (const pattern of [
      "/\\.git/worktrees(/[^/]+)?$",
      "/\\.git/worktrees/[^/]+/(commondir|config\\.worktree)$",
      "/\\.git/worktrees/[^/]+/modules(/|$)",
    ]) {
      expect(profile).toContain(`(regex #"${pattern}")`);
    }
  });
  it("wraps a command", () => {
    const wrapped = sandboxedTarget({ file: "/bin/bash", args: ["-c", "echo hi"] }, sandbox);
    expect(wrapped.file).toBe(SANDBOX_EXEC);
    expect(wrapped.args.slice(-3)).toEqual(["/bin/bash", "-c", "echo hi"]);
    expect(wrapped.args).toContain('WRITABLE_0=/work/my "proj")');
  });
  it("refuses to start the programs it names, and only with some named", () => {
    const refusing = {
      ...sandbox,
      refusedPrograms: { paths: ["/Applications/Google Chrome.app", "/usr/bin/true"], note: "x" },
    };
    const { profile, params } = seatbeltProfile(refusing);
    expect(profile).toContain(
      '(deny process-exec (subpath (param "REFUSED_0")) (subpath (param "REFUSED_1")))',
    );
    expect(params.REFUSED_0).toBe("/Applications/Google Chrome.app");
    // The base's allow comes first, so the deny wins.
    expect(profile.indexOf("(allow process-exec)")).toBeLessThan(
      profile.indexOf("(deny process-exec"),
    );
    const none = { ...sandbox, refusedPrograms: { paths: [], note: "x" } };
    for (const without of [sandbox, none]) {
      expect(seatbeltProfile(without).profile).not.toContain("(deny process-exec");
    }
  });
  it("pins the list of system services", () => {
    expect(allowedServices()).toMatchInlineSnapshot(`
      [
        "com.apple.PowerManagement.control",
        "com.apple.system.opendirectoryd.libinfo",
      ]
    `);
  });
});
