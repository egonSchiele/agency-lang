import { runInNewContext } from "node:vm";
import { escapeGlob } from "./index.js";
import { describe, it, expect, vi } from "vitest";
import {
  checkPolicy as checkPolicyWith,
  checkPolicyExplicit,
  folderAndBelow,
  FROM_KEYS,
  MAX_PATTERN_LENGTH,
  PolicySchema,
  validatePolicy,
  type Policy,
} from "./policy.js";
import type { InterruptSource } from "./interrupts.js";
import {
  resolveDotDirPattern,
  expandAgencyInstallDir,
  expandAgentHomeDir,
  expandHomeDir,
  resolvePolicyDirs,
} from "./policyDirs.js";
import { nodeHost } from "../host/node/nodeHost.js";
import { getStdlibDir } from "../importPaths.js";
import { safeDeleteDirectoryWithin } from "../utils.js";

// The matcher takes the directories a run resolved when it started. These
// tests resolve them per call, through a nodeHost, so a test that changes
// the working directory or AGENCY_AGENT_HOME sees the change.
function checkPolicy(policy: Policy, interrupt: Parameters<typeof checkPolicyWith>[1]) {
  return checkPolicyWith(policy, interrupt, resolvePolicyDirs(nodeHost()));
}
import path from "path";
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync } from "fs";
import os, { tmpdir } from "os";
import picomatch from "picomatch";

describe("checkPolicy", () => {
  // Names every object inherits. An effect may have any of them.
  const INHERITED_NAMES = ["constructor", "toString", "hasOwnProperty", "__proto__"];

  it.each(INHERITED_NAMES)(
    "propagates an effect named %s that the policy has no rules for",
    (effect) => {
      const interrupt = { effect, message: "", data: {}, origin: "" };
      expect(checkPolicy({}, interrupt)).toEqual({ type: "propagate" });
      const withOtherRules: Policy = { "std::read": [{ action: "approve" }] };
      expect(checkPolicy(withOtherRules, interrupt)).toEqual({ type: "propagate" });
    },
  );

  it("reads the rules a policy holds under its own key named constructor", () => {
    const policy: Policy = JSON.parse('{ "constructor": [{ "action": "approve" }] }');
    const interrupt = { effect: "constructor", message: "", data: {}, origin: "" };
    expect(checkPolicy(policy, interrupt)).toEqual({ type: "approve" });
  });

  // A policy built by hand can hold a key with no list. It reads as no rules.
  it.each([null, undefined])("reads an own key holding %s as no rules", (held) => {
    const policy = { "std::read": held, "*": [{ action: "approve" }] } as unknown as Policy;
    const interrupt = { effect: "std::read", message: "", data: {}, origin: "" };
    expect(checkPolicy(policy, interrupt)).toEqual({ type: "approve" });
    expect(checkPolicy({ "std::read": held } as unknown as Policy, interrupt)).toEqual({
      type: "propagate",
    });
  });

  it("returns propagate when no rules exist for the kind", () => {
    const policy = {};
    const interrupt = {
      effect: "std::read",
      message: "msg",
      data: { filename: "foo" },
      origin: "std::fs",
    };
    const result = checkPolicy(policy, interrupt);
    expect(result).toEqual({ type: "propagate" });
  });

  it("matches exact field value (glob with no wildcards)", () => {
    const policy = {
      "test::greet": [
        { match: { name: "Alice" }, action: "approve" as const },
        { action: "reject" as const },
      ],
    };
    expect(
      checkPolicy(policy, {
        effect: "test::greet",
        message: "",
        data: { name: "Alice" },
        origin: "",
      }),
    ).toEqual({ type: "approve" });
    expect(
      checkPolicy(policy, {
        effect: "test::greet",
        message: "",
        data: { name: "Bob" },
        origin: "",
      }),
    ).toEqual({ type: "reject" });
  });

  it("matches glob patterns with *", () => {
    const policy = {
      "test::cmd": [
        { match: { command: "ls *" }, action: "approve" as const },
        { action: "reject" as const },
      ],
    };
    expect(
      checkPolicy(policy, {
        effect: "test::cmd",
        message: "",
        data: { command: "ls -la" },
        origin: "",
      }),
    ).toEqual({ type: "approve" });
    expect(
      checkPolicy(policy, {
        effect: "test::cmd",
        message: "",
        data: { command: "rm -rf" },
        origin: "",
      }),
    ).toEqual({ type: "reject" });
  });

  it("matches glob patterns with ** for paths", () => {
    const policy = {
      "test::read": [
        { match: { path: "src/**" }, action: "approve" as const },
        { action: "reject" as const },
      ],
    };
    expect(
      checkPolicy(policy, {
        effect: "test::read",
        message: "",
        data: { path: "src/foo/bar.ts" },
        origin: "",
      }),
    ).toEqual({ type: "approve" });
    expect(
      checkPolicy(policy, {
        effect: "test::read",
        message: "",
        data: { path: "dist/foo.js" },
        origin: "",
      }),
    ).toEqual({ type: "reject" });
  });

  it("uses first-match-wins ordering", () => {
    const policy = {
      "test::greet": [
        { match: { name: "Alice" }, action: "reject" as const },
        { match: { name: "Ali*" }, action: "approve" as const },
      ],
    };
    expect(
      checkPolicy(policy, {
        effect: "test::greet",
        message: "",
        data: { name: "Alice" },
        origin: "",
      }),
    ).toEqual({ type: "reject" });
  });

  it("skips rules when match field is missing from data", () => {
    const policy = {
      "test::greet": [
        { match: { email: "alice@*" }, action: "reject" as const },
        { action: "approve" as const },
      ],
    };
    expect(
      checkPolicy(policy, {
        effect: "test::greet",
        message: "",
        data: { name: "Alice" },
        origin: "",
      }),
    ).toEqual({ type: "approve" });
  });

  it("skips rules when the match field is null in the data", () => {
    const policy = {
      "std::grep": [
        { match: { file: "*" }, action: "approve" as const },
        { action: "reject" as const },
      ],
    };
    expect(
      checkPolicy(policy, {
        effect: "std::grep",
        message: "",
        data: { dir: "/anywhere", file: null },
        origin: "",
      }),
    ).toEqual({ type: "reject" });
  });

  it("matches on origin (special key)", () => {
    const policy = {
      "std::read": [
        { match: { origin: "std::*" }, action: "approve" as const },
        { action: "reject" as const },
      ],
    };
    expect(
      checkPolicy(policy, { effect: "std::read", message: "", data: {}, origin: "std::fs" }),
    ).toEqual({ type: "approve" });
    expect(
      checkPolicy(policy, {
        effect: "std::read",
        message: "",
        data: {},
        origin: "./myfile.agency",
      }),
    ).toEqual({ type: "reject" });
  });

  it("matches on message (special key)", () => {
    const policy = {
      "test::x": [
        { match: { message: "Are you sure*" }, action: "approve" as const },
        { action: "reject" as const },
      ],
    };
    expect(
      checkPolicy(policy, {
        effect: "test::x",
        message: "Are you sure about this?",
        data: {},
        origin: "",
      }),
    ).toEqual({ type: "approve" });
  });

  it("ANDs all match fields together", () => {
    const policy = {
      "test::cmd": [
        { match: { command: "rm *", dir: "/tmp/*" }, action: "approve" as const },
        { action: "reject" as const },
      ],
    };
    expect(
      checkPolicy(policy, {
        effect: "test::cmd",
        message: "",
        data: { command: "rm foo", dir: "/tmp/x" },
        origin: "",
      }),
    ).toEqual({ type: "approve" });
    expect(
      checkPolicy(policy, {
        effect: "test::cmd",
        message: "",
        data: { command: "rm foo", dir: "/home/x" },
        origin: "",
      }),
    ).toEqual({ type: "reject" });
  });

  it("catch-all rule (no match) matches everything", () => {
    const policy = {
      "test::x": [{ action: "approve" as const }],
    };
    expect(
      checkPolicy(policy, {
        effect: "test::x",
        message: "",
        data: { anything: "whatever" },
        origin: "",
      }),
    ).toEqual({ type: "approve" });
  });

  it("reject action produces reject result", () => {
    const policy = {
      "test::x": [{ action: "reject" as const }],
    };
    const result = checkPolicy(policy, { effect: "test::x", message: "", data: {}, origin: "" });
    expect(result).toEqual({ type: "reject" });
  });

  it("a reject rule's rejectMessage rides on the result", () => {
    const policy = {
      "std::bash": [{ action: "reject" as const, rejectMessage: "Use safeBash instead" }],
    };
    const result = checkPolicy(policy, { effect: "std::bash", message: "", data: {}, origin: "" });
    expect(result).toEqual({
      type: "reject",
      message: "Use safeBash instead",
      value: "Use safeBash instead",
    });
  });

  it("only the MATCHED rule's rejectMessage applies (first-match-wins)", () => {
    const policy = {
      "std::bash": [
        { match: { command: "rm *" }, action: "reject" as const, rejectMessage: "no deletes" },
        { action: "reject" as const, rejectMessage: "Use safeBash instead" },
      ],
    };
    const forRm = checkPolicy(policy, {
      effect: "std::bash",
      message: "",
      data: { command: "rm -rf foo" },
      origin: "",
    });
    expect(forRm).toEqual({ type: "reject", message: "no deletes", value: "no deletes" });
    const forLs = checkPolicy(policy, {
      effect: "std::bash",
      message: "",
      data: { command: "ls" },
      origin: "",
    });
    expect(forLs).toEqual({
      type: "reject",
      message: "Use safeBash instead",
      value: "Use safeBash instead",
    });
  });

  it("a wildcard reject rule's rejectMessage rides too", () => {
    const policy = { "*": [{ action: "reject" as const, rejectMessage: "nothing allowed" }] };
    const result = checkPolicy(policy, { effect: "any::thing", message: "", data: {}, origin: "" });
    expect(result).toEqual({
      type: "reject",
      message: "nothing allowed",
      value: "nothing allowed",
    });
  });

  describe('"*" wildcard catch-all', () => {
    it("approve-all: applies to every effect, including unlisted ones", () => {
      const policy = { "*": [{ action: "approve" as const }] };
      for (const effect of ["std::write", "std::bash", "std::remove", "anything::else"]) {
        expect(
          checkPolicy(policy, { effect, message: "", data: { dir: "/etc" }, origin: "" }),
        ).toEqual({ type: "approve" });
      }
    });

    it("effect-specific rules take precedence over the wildcard", () => {
      const policy = {
        "std::bash": [{ action: "reject" as const }],
        "*": [{ action: "approve" as const }],
      };
      expect(
        checkPolicy(policy, { effect: "std::bash", message: "", data: {}, origin: "" }),
      ).toEqual({ type: "reject" });
      // An effect with no specific rule falls through to the wildcard.
      expect(
        checkPolicy(policy, { effect: "std::write", message: "", data: {}, origin: "" }),
      ).toEqual({ type: "approve" });
    });

    it("falls back to the wildcard when a specific effect's rules all miss", () => {
      const policy = {
        "std::write": [{ match: { dir: "/app/**" }, action: "approve" as const }],
        "*": [{ action: "reject" as const }],
      };
      // Inside /app: matched by the specific rule.
      expect(
        checkPolicy(policy, {
          effect: "std::write",
          message: "",
          data: { dir: "/app/x" },
          origin: "",
        }),
      ).toEqual({ type: "approve" });
      // Outside /app: the specific rule misses, so the wildcard rejects.
      expect(
        checkPolicy(policy, {
          effect: "std::write",
          message: "",
          data: { dir: "/etc/x" },
          origin: "",
        }),
      ).toEqual({ type: "reject" });
    });

    it("still propagates when neither the effect nor the wildcard matches", () => {
      const policy = {
        "*": [{ match: { dir: "/app/**" }, action: "approve" as const }],
      };
      expect(
        checkPolicy(policy, {
          effect: "std::write",
          message: "",
          data: { dir: "/etc/x" },
          origin: "",
        }),
      ).toEqual({ type: "propagate" });
    });
  });

  describe("./ prefix normalization (picomatch workaround)", () => {
    // picomatch.isMatch returns false for patterns starting with `./`
    // when combined with `**` or brace expansions — e.g.
    //   isMatch("./docs/guide",      "./docs/guide{,/**}") === false
    //   isMatch("./docs/guide/x.md", "./docs/guide{,/**}") === false
    // Stripping a leading `./` from both value and pattern normalizes
    // the path so the match succeeds. These tests pin the desired
    // behavior so we notice if picomatch ever changes (and the
    // workaround can be removed).
    it("matches ./path against ./path{,/**} pattern (scoped approve)", () => {
      const policy = {
        "std::read": [
          { match: { dir: "./docs/guide{,/**}" }, action: "approve" as const },
          { action: "reject" as const },
        ],
      };
      expect(
        checkPolicy(policy, {
          effect: "std::read",
          message: "",
          data: { dir: "./docs/guide" },
          origin: "",
        }),
      ).toEqual({ type: "approve" });
    });

    it("matches ./path/sub against ./path{,/**} pattern", () => {
      const policy = {
        "std::read": [
          { match: { dir: "./docs/guide{,/**}" }, action: "approve" as const },
          { action: "reject" as const },
        ],
      };
      expect(
        checkPolicy(policy, {
          effect: "std::read",
          message: "",
          data: { dir: "./docs/guide/sub" },
          origin: "",
        }),
      ).toEqual({ type: "approve" });
    });

    it("matches bare path against ./path pattern (asymmetric ./)", () => {
      const policy = {
        "std::read": [
          { match: { dir: "./docs" }, action: "approve" as const },
          { action: "reject" as const },
        ],
      };
      expect(
        checkPolicy(policy, {
          effect: "std::read",
          message: "",
          data: { dir: "docs" },
          origin: "",
        }),
      ).toEqual({ type: "approve" });
    });

    it("does NOT match sibling dirs with shared prefix", () => {
      // Regression guard: stripping `./` should NOT make `./docs/guide`
      // match `./docs/guidance{,/**}` or vice versa.
      const policy = {
        "std::read": [
          { match: { dir: "./docs/guide{,/**}" }, action: "approve" as const },
          { action: "reject" as const },
        ],
      };
      expect(
        checkPolicy(policy, {
          effect: "std::read",
          message: "",
          data: { dir: "./docs/guidance" },
          origin: "",
        }),
      ).toEqual({ type: "reject" });
    });

    it("does NOT match unrelated paths", () => {
      const policy = {
        "std::read": [
          { match: { dir: "./docs/guide{,/**}" }, action: "approve" as const },
          { action: "reject" as const },
        ],
      };
      expect(
        checkPolicy(policy, {
          effect: "std::read",
          message: "",
          data: { dir: "./src" },
          origin: "",
        }),
      ).toEqual({ type: "reject" });
    });

    it("absolute paths still work (no ./ to strip)", () => {
      const policy = {
        "std::read": [
          { match: { dir: "/abs/path{,/**}" }, action: "approve" as const },
          { action: "reject" as const },
        ],
      };
      expect(
        checkPolicy(policy, {
          effect: "std::read",
          message: "",
          data: { dir: "/abs/path/x" },
          origin: "",
        }),
      ).toEqual({ type: "approve" });
    });
  });
});

describe("validatePolicy", () => {
  it("accepts a valid policy", () => {
    const result = validatePolicy({
      "std::read": [{ match: { filename: "*.md" }, action: "approve" }],
    });
    expect(result.success).toBe(true);
  });

  it("rejects invalid action strings", () => {
    const result = validatePolicy({
      "std::read": [{ action: "yolo" }],
    });
    expect(result.success).toBe(false);
  });

  it("rejects non-array rule values", () => {
    const result = validatePolicy({
      "std::read": "allow",
    });
    expect(result.success).toBe(false);
  });

  it("accepts rejectMessage on a reject rule", () => {
    const result = validatePolicy({
      "std::bash": [{ action: "reject", rejectMessage: "Use safeBash instead" }],
    });
    expect(result.success).toBe(true);
  });

  it("refuses rejectMessage on a non-reject rule (dead config)", () => {
    for (const action of ["approve", "propagate"]) {
      const result = validatePolicy({
        "std::read": [{ action, rejectMessage: "unused" }],
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain("rejectMessage");
    }
  });

  it("refuses an empty rejectMessage (a blank reason would replace the defaults)", () => {
    const result = validatePolicy({
      "std::bash": [{ action: "reject", rejectMessage: "" }],
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("rejectMessage");
  });
});

describe("checkPolicy for mcp::call", () => {
  const intr = (data: any) => ({
    effect: "mcp::call",
    message: "m",
    data,
    origin: "o",
  });

  it("matches on server and on server+tool; args is not matchable", () => {
    const rejectGithub = {
      "mcp::call": [{ match: { server: "github" }, action: "reject" as const }],
    };
    expect(checkPolicy(rejectGithub, intr({ server: "github", tool: "x", args: {} })).type).toBe(
      "reject",
    );

    const approveRead = {
      "mcp::call": [{ match: { server: "fs", tool: "read_file" }, action: "approve" as const }],
    };
    expect(
      checkPolicy(approveRead, intr({ server: "fs", tool: "read_file", args: { path: "/a" } }))
        .type,
    ).toBe("approve");

    // A rule that tries to match on args does NOT match (nested object) → propagate.
    const argsRule = {
      "mcp::call": [{ match: { args: "anything" }, action: "approve" as const }],
    };
    expect(
      checkPolicy(argsRule, intr({ server: "fs", tool: "read_file", args: { path: "/a" } })).type,
    ).toBe("propagate");
  });
});

describe("dot dir patterns", () => {
  const write = (dir: string) => ({
    effect: "std::write",
    message: "m",
    data: { dir, filename: "out.txt" },
    origin: "std::fs",
  });

  it("`.` in a dir pattern means the launch directory", () => {
    const policy = {
      "std::write": [{ match: { dir: "." }, action: "approve" as const }],
    };
    expect(checkPolicy(policy, write(process.cwd())).type).toBe("approve");
    expect(checkPolicy(policy, write("/somewhere/else")).type).toBe("propagate");
  });

  it("resolves `.` inside brace alternatives and path prefixes", () => {
    const policy = {
      "std::write": [{ match: { dir: "{.,./**}" }, action: "approve" as const }],
    };
    expect(checkPolicy(policy, write(process.cwd())).type).toBe("approve");
    expect(checkPolicy(policy, write(process.cwd() + "/sub/deeper")).type).toBe("approve");
    expect(checkPolicy(policy, write("/somewhere/else")).type).toBe("propagate");
  });

  // `**` reaches dot-led subdirectories below the launch dir too; see
  // "dot folders" for that and for the home-folder exception.

  it("does not resolve `.` in non-dir fields", () => {
    const policy = {
      "std::exec": [{ match: { command: "./run.sh" }, action: "approve" as const }],
    };
    const intr = {
      effect: "std::exec",
      message: "m",
      data: { command: "./run.sh" },
      origin: "std::shell",
    };
    // stripDotSlash normalizes both sides, so the literal pattern still matches raw.
    expect(checkPolicy(policy, intr).type).toBe("approve");
  });
});

describe("<agency> dir patterns", () => {
  const read = (dir: string) => ({
    effect: "std::read",
    message: "m",
    data: { dir, filename: "x" },
    origin: "std::fs",
  });
  const policy = {
    "std::read": [
      { match: { dir: "{<agency>/stdlib/**,<agency>/dist/**}" }, action: "approve" as const },
    ],
  };

  it("`<agency>` means the install root, resolved at match time", () => {
    const stdlib = getStdlibDir();
    expect(checkPolicy(policy, read(path.join(stdlib, "docs", "guide"))).type).toBe("approve");
    expect(checkPolicy(policy, read(path.join(stdlib, "agents", "skills", "verifier"))).type).toBe(
      "approve",
    );
    expect(
      checkPolicy(policy, read(path.join(path.dirname(stdlib), "dist", "lib", "agents"))).type,
    ).toBe("approve");
    // The package root itself, its parent, and a home directory: not covered.
    expect(checkPolicy(policy, read(path.dirname(stdlib))).type).toBe("propagate");
    expect(checkPolicy(policy, read(path.dirname(path.dirname(stdlib)))).type).toBe("propagate");
    expect(checkPolicy(policy, read("/Users/someone")).type).toBe("propagate");
  });

  it("escapes the root so glob characters in the install path stay literal", () => {
    expect(expandAgencyInstallDir("<agency>/stdlib/**", () => "/opt/v*1")).toBe(
      "/opt/v\\*1/stdlib/**",
    );
  });

  it("leaves the token unresolved, and nothing thrown, when the root cannot be found", () => {
    const unresolvable = () => {
      throw new Error("no package.json");
    };
    expect(expandAgencyInstallDir("<agency>/stdlib/**", unresolvable)).toBe("<agency>/stdlib/**");
    expect(expandAgencyInstallDir("/plain/**", unresolvable)).toBe("/plain/**");
  });
});

describe("<agent-home> dir patterns", () => {
  const read = (dir: string) => ({
    effect: "std::read",
    message: "m",
    data: { dir, filename: "x" },
    origin: "std::fs",
  });
  const policy = {
    "std::read": [
      {
        match: {
          dir: "{<agent-home>/skills,<agent-home>/skills/**,<agent-home>/tools,<agent-home>/tools/**}",
        },
        action: "approve" as const,
      },
    ],
  };

  function withAgentHome<T>(value: string | undefined, body: () => T): T {
    const previous = process.env.AGENCY_AGENT_HOME;
    if (value === undefined) delete process.env.AGENCY_AGENT_HOME;
    else process.env.AGENCY_AGENT_HOME = value;
    try {
      return body();
    } finally {
      if (previous === undefined) delete process.env.AGENCY_AGENT_HOME;
      else process.env.AGENCY_AGENT_HOME = previous;
    }
  }

  it("expands to the injected home", () => {
    expect(expandAgentHomeDir("<agent-home>/skills/**", () => "/custom/home")).toBe(
      "/custom/home/skills/**",
    );
  });

  it("escapes glob characters in the resolved home", () => {
    // Only braces need the dots changed. File limits read the rest as bash does.
    expect(expandAgentHomeDir("<agent-home>/{x,y}/**", () => "/opt/a..b")).toBe(
      "/opt/a..b/{x,y}/**",
    );
    expect(expandAgentHomeDir("<agent-home>/skills/**", () => "/opt/v*1")).toBe(
      "/opt/v\\*1/skills/**",
    );
  });

  it("leaves a pattern without the token untouched", () => {
    expect(expandAgentHomeDir("/plain/**", () => "/custom/home")).toBe("/plain/**");
  });

  it("resolves a relative AGENCY_AGENT_HOME to an absolute path", () => {
    withAgentHome("./my-profile", () => {
      expect(expandAgentHomeDir("<agent-home>/skills/**")).toBe(
        `${path.resolve("./my-profile")}/skills/**`,
      );
    });
  });

  it("treats an empty AGENCY_AGENT_HOME as unset", () => {
    withAgentHome("", () => {
      expect(expandAgentHomeDir("<agent-home>/skills/**")).toBe(
        `${path.join(os.homedir(), ".agency-agent")}/skills/**`,
      );
    });
  });

  it("expands to the realpath of the home, the spelling file effects report", () => {
    const base = mkdtempSync(path.join(tmpdir(), "policy-home-"));
    try {
      const real = path.join(base, "real-home");
      mkdirSync(real);
      const link = path.join(base, "linked-home");
      symlinkSync(real, link);
      withAgentHome(link, () => {
        expect(expandAgentHomeDir("<agent-home>/skills/**")).toBe(
          `${realpathSync(real)}/skills/**`,
        );
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("matches reads under the home's skills and tools and nothing else", () => {
    const base = mkdtempSync(path.join(tmpdir(), "policy-home-"));
    try {
      const home = realpathSync(base);
      withAgentHome(home, () => {
        // The roots themselves: what a catalog scan of the whole
        // directory puts in its payload.
        expect(checkPolicy(policy, read(`${home}/skills`)).type).toBe("approve");
        expect(checkPolicy(policy, read(`${home}/tools`)).type).toBe("approve");
        expect(checkPolicy(policy, read(`${home}/skills/explorer`)).type).toBe("approve");
        expect(checkPolicy(policy, read(`${home}/tools/hnTop`)).type).toBe("approve");
        expect(checkPolicy(policy, read(home)).type).toBe("propagate");
        expect(checkPolicy(policy, read("/Users/someone")).type).toBe("propagate");
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps a comma in the home literal inside a brace group", () => {
    withAgentHome("/nowhere/a,b", () => {
      expect(checkPolicy(policy, read("/nowhere/a,b/skills/x")).type).toBe("approve");
      // An unescaped comma would split the brace group and approve these.
      expect(checkPolicy(policy, read("/nowhere/a")).type).toBe("propagate");
      expect(checkPolicy(policy, read("b/skills")).type).toBe("propagate");
    });
  });

  it("matches a pattern that mixes <agency> and <agent-home> in one brace group", () => {
    const mixed = {
      "std::read": [
        {
          match: { dir: "{<agency>/stdlib/**,<agent-home>/skills/**}" },
          action: "approve" as const,
        },
      ],
    };
    withAgentHome("/nowhere/agent-home", () => {
      expect(checkPolicy(mixed, read("/nowhere/agent-home/skills/x")).type).toBe("approve");
      expect(checkPolicy(mixed, read(path.join(getStdlibDir(), "docs"))).type).toBe("approve");
    });
  });

  it("resolves the placeholder in a remove's target and a copy's or move's src and dest", () => {
    const pathRules: Policy = {
      "std::remove": [{ match: { target: "<agent-home>/policy.json" }, action: "approve" }],
      "std::copy": [
        { match: { src: "<agent-home>/a", dest: "<agent-home>/b" }, action: "approve" },
      ],
      // Any other field matches the pattern as written.
      "std::exec": [{ match: { cwd: "<agent-home>" }, action: "approve" }],
    };
    const raised = (effect: string, data: Record<string, string>) => ({
      effect,
      message: "m",
      data,
      origin: "std::fs",
    });
    withAgentHome("/nowhere/agent-home", () => {
      expect(
        checkPolicy(pathRules, raised("std::remove", { target: "/nowhere/agent-home/policy.json" }))
          .type,
      ).toBe("approve");
      expect(
        checkPolicy(
          pathRules,
          raised("std::copy", { src: "/nowhere/agent-home/a", dest: "/nowhere/agent-home/b" }),
        ).type,
      ).toBe("approve");
      expect(checkPolicy(pathRules, raised("std::exec", { cwd: "/nowhere/agent-home" })).type).toBe(
        "propagate",
      );
    });
  });
});

describe("resolveDotDirPattern escaping", () => {
  // A cwd under a directory that does not exist keeps its spelling, so the
  // expected paths are the ones written here. (Under /tmp, macOS would
  // resolve the parent to /private/tmp.)
  it("treats glob characters in the launch path as literal", () => {
    const resolved = resolveDotDirPattern("{.,./**}", "/no-such-dir/cwd*");
    expect(picomatch.isMatch("/no-such-dir/cwd*", resolved)).toBe(true);
    expect(picomatch.isMatch("/no-such-dir/cwd*/sub/deep", resolved)).toBe(true);
    // Without escaping, the `*` in the path would approve this sibling.
    expect(picomatch.isMatch("/no-such-dir/cwd-neighbor", resolved)).toBe(false);
  });

  it("escapes brackets and braces in the launch path", () => {
    const resolved = resolveDotDirPattern("./**", "/no-such-dir/v[1]{a,b}");
    expect(picomatch.isMatch("/no-such-dir/v[1]{a,b}/x", resolved)).toBe(true);
    expect(picomatch.isMatch("/no-such-dir/v1a/x", resolved)).toBe(false);
  });

  it("inserts a cwd containing replacement-string metacharacters literally", () => {
    const resolved = resolveDotDirPattern("./**", "/no-such-dir/a$&b");
    expect(picomatch.isMatch("/no-such-dir/a$&b/x", resolved)).toBe(true);
    expect(picomatch.isMatch("/no-such-dir/a.b/x", resolved)).toBe(false);
  });

  it("keeps glob syntax live in the user-written suffix", () => {
    const resolved = resolveDotDirPattern("./sub/**", "/no-such-dir/plain");
    expect(picomatch.isMatch("/no-such-dir/plain/sub/a/b", resolved)).toBe(true);
    expect(picomatch.isMatch("/no-such-dir/plain/other", resolved)).toBe(false);
  });
});

describe("dot expansion canonicalizes the launch directory", () => {
  it("a symlinked cwd resolves to its real directory in the pattern", () => {
    const base = mkdtempSync(path.join(tmpdir(), "policy-dot-"));
    try {
      const real = path.join(base, "real");
      mkdirSync(real);
      const link = path.join(base, "link");
      symlinkSync(real, link);
      const resolved = resolveDotDirPattern("{.,./**}", link);
      const realRoot = realpathSync(real);
      expect(picomatch.isMatch(realRoot, resolved)).toBe(true);
      expect(picomatch.isMatch(path.join(realRoot, "sub", "deep"), resolved)).toBe(true);
      expect(picomatch.isMatch(path.join(base, "outside"), resolved)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("is wired through checkPolicy, not only the resolver", () => {
    const base = mkdtempSync(path.join(tmpdir(), "policy-dot-"));
    const cwdSpy = vi.spyOn(process, "cwd");
    try {
      const real = path.join(base, "real");
      mkdirSync(real);
      const link = path.join(base, "link");
      symlinkSync(real, link);
      cwdSpy.mockReturnValue(link);
      const policy = { "std::write": [{ match: { dir: "{.,./**}" }, action: "approve" as const }] };
      const intr = (dir: string) => ({
        effect: "std::write",
        message: "",
        data: { dir, filename: "x.txt" },
        origin: "",
      });
      expect(checkPolicy(policy, intr(realpathSync(real))).type).toBe("approve");
      expect(checkPolicy(policy, intr(path.join(base, "outside"))).type).toBe("propagate");
    } finally {
      cwdSpy.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps the lexical cwd when realpath fails, with escaping intact", () => {
    const resolved = resolveDotDirPattern("./**", "/nonexistent-policy-cwd*");
    expect(picomatch.isMatch("/nonexistent-policy-cwd*/x", resolved)).toBe(true);
    expect(picomatch.isMatch("/nonexistent-policy-cwdX/x", resolved)).toBe(false);
  });
});

describe("escapeGlob", () => {
  const intr = (effect: string, data: Record<string, string>) => ({
    effect,
    message: "",
    data,
    origin: "test",
  });

  it("makes a literal value match only itself", () => {
    const policy = {
      "std::bash": [{ match: { command: escapeGlob("ls *.md") }, action: "approve" as const }],
    };
    expect(checkPolicy(policy, intr("std::bash", { command: "ls *.md" })).type).toBe("approve");
    expect(checkPolicy(policy, intr("std::bash", { command: "ls a.md" })).type).not.toBe("approve");
  });

  it.each(["approve", "reject"] as const)("keeps quoted values literal in %s rules", (action) => {
    for (const value of ['"a"', '"*"', 'say "hello"']) {
      const policy = { "example::write": [{ match: { id: escapeGlob(value) }, action }] };
      expect(checkPolicy(policy, intr("example::write", { id: value })).type).toBe(action);
      const unquoted = value.replaceAll('"', "");
      // A reject rule reads a value as a glob too, and the value `*` names
      // every name that does not start with a dot, the quoted one included.
      const expected = action === "reject" && unquoted === "*" ? "reject" : "propagate";
      expect(checkPolicy(policy, intr("example::write", { id: unquoted })).type).toBe(expected);
    }
  });

  it.each(["id", "dir", "message", "origin"])("matches an empty %s without throwing", (field) => {
    for (const action of ["approve", "reject"] as const) {
      const policy = { "example::write": [{ match: { [field]: escapeGlob("") }, action }] };
      const empty = { ...intr("example::write", { id: "", dir: "" }), origin: "" };
      expect(checkPolicy(policy, empty).type).toBe(action);
      const nonempty = {
        ...intr("example::write", { id: "other", dir: "other" }),
        message: "other",
        origin: "other",
      };
      expect(checkPolicy(policy, nonempty).type).toBe("propagate");
      if (field === "id" || field === "dir") {
        expect(checkPolicy(policy, intr("example::write", {})).type).toBe("propagate");
      }
    }
  });

  it("keeps a brace-expanded subpath scope working around an escaped base", () => {
    const policy = {
      "std::read": [{ match: { dir: folderAndBelow("/tmp/[x]") }, action: "approve" as const }],
    };
    expect(checkPolicy(policy, intr("std::read", { dir: "/tmp/[x]/sub" })).type).toBe("approve");
    expect(checkPolicy(policy, intr("std::read", { dir: "/tmp/x/sub" })).type).not.toBe("approve");
  });

  it.each(["..", "a..z", "v1..v2", "a...b", "/srv/a..b", "/srv/*..[x]"])(
    "covers the folder %s and what is below it, and nothing else",
    (folder) => {
      const policy = {
        "std::read": [{ match: { dir: folderAndBelow(folder) }, action: "approve" as const }],
      };
      const decides = (dir: string) => checkPolicy(policy, intr("std::read", { dir })).type;
      expect(decides(folder)).toBe("approve");
      expect(decides(`${folder}/sub`)).toBe("approve");
      for (const other of ["/", "a", "q", "z", "v", "/etc", "/srv", "/srv/q"]) {
        expect(decides(other), other).toBe("propagate");
      }
    },
  );

  it("does not let a `..` part climb out of a covered folder", () => {
    for (const folder of ["notes", "/srv/notes", "..", "/srv/../notes"]) {
      const policy = {
        "std::read": [{ match: { dir: folderAndBelow(folder) }, action: "approve" as const }],
      };
      for (const climb of ["/..", "/../..", "/../../etc", "/a/../../../etc"]) {
        const dir = folder + climb;
        expect(checkPolicy(policy, intr("std::read", { dir })).type, dir).toBe("propagate");
      }
    }
  });

  it("covers the run's own folders when their names hold `..`, inside braces and out", () => {
    const dirs = {
      cwd: "/work/v1..v2",
      home: "/Users/m..e",
      agentHome: "/Users/m..e/.agency-agent",
      agencyInstallDir: "/opt/a..b",
    };
    const patterns: [string, string][] = [
      ["{.,./**}", dirs.cwd],
      ["./**", dirs.cwd],
      ["{/other,<home>/x/**}", `${dirs.home}/x`],
      ["{<agent-home>/a/**,<agent-home>/b/**}", `${dirs.agentHome}/b`],
      ["{<agency>/stdlib/**,<agency>/dist/**}", `${dirs.agencyInstallDir}/dist`],
      ["<agency>/dist/**", `${dirs.agencyInstallDir}/dist`],
    ];
    for (const [pattern, folder] of patterns) {
      for (const action of ["approve", "reject"] as const) {
        const policy: Policy = { "std::read": [{ match: { dir: pattern }, action }] };
        const decides = (dir: string) =>
          checkPolicyWith(policy, intr("std::read", { dir }), dirs).type;
        expect(decides(`${folder}/sub`), pattern).toBe(action);
        for (const other of ["/", "/etc", "/work", "/work/v1", "/Users"]) {
          expect(decides(other), `${pattern} ${other}`).toBe("propagate");
        }
      }
    }
  });
});

describe("a value that holds backslashes", () => {
  /** Runs `check`, and throws when it takes over five seconds. A glob that
   *  never finishes would hang the test run, and vitest cannot stop it. */
  const within = <T>(check: () => T): T =>
    runInNewContext("check()", { check }, { timeout: 5000 }) as T;
  const approves = (pattern: string, id: string): boolean => {
    const policy: Policy = { "x::y": [{ match: { id: pattern }, action: "approve" }] };
    const intr = { effect: "x::y", message: "", data: { id }, origin: "" };
    return within(() => checkPolicy(policy, intr).type) === "approve";
  };

  it.each([
    "a/b\\\\",
    "(a)\\\\",
    '"a"\\\\',
    "[a]\\\\\\",
    "{a}\\\\",
    "\\-",
    "\\\\server\\share",
    "C:\\Users\\me",
    "a\\*b",
    "a\ue000\\b",
  ])("is matched by the rule saved for %j, and only as written", (value) => {
    const literal = escapeGlob(value);
    const folder = `{${literal},${literal}/**}`;
    expect(approves(literal, value)).toBe(true);
    expect(approves(folder, value)).toBe(true);
    expect(approves(folder, `${value}/below`)).toBe(true);
    expect(approves(literal, value.replaceAll("\\", ""))).toBe(false);
    expect(approves(literal, value.replaceAll("\\", "\ue000"))).toBe(false);
    expect(approves(literal, `${value}\\`)).toBe(false);
  });

  it("keeps the wildcards of a pattern that also holds an escaped backslash", () => {
    expect(approves("C:\\\\Users\\\\**", "C:\\Users\\me")).toBe(true);
    expect(approves("C:\\\\Users\\\\**", "C:\\Windows")).toBe(false);
  });

  /** `count` different characters, from the first private-use one up. */
  const characters = (count: number): string =>
    Array.from({ length: count }, (_, index) => String.fromCodePoint(0xe000 + index)).join("");
  const PRIVATE_USE_COUNT = 6400;
  const EVERY_PRIVATE_USE = characters(PRIVATE_USE_COUNT);

  const decides = (action: "approve" | "reject", pattern: string, id: string): string => {
    const policy: Policy = { "x::y": [{ match: { id: pattern }, action }] };
    const intr = { effect: "x::y", message: "", data: { id }, origin: "" };
    return within(() => checkPolicy(policy, intr).type);
  };

  it.each(["approve", "reject"] as const)(
    "is compared exactly by a %s rule, and soon, when it holds every private-use character",
    (action) => {
      for (const text of [EVERY_PRIVATE_USE, characters(200_000)]) {
        expect(decides(action, "C:\\\\**", `C:\\${text}`)).toBe(action);
        expect(decides(action, "C:\\\\**", `C:${text}`)).toBe("propagate");
        expect(decides(action, "C:\\\\**", `D:\\${text}`)).toBe("propagate");
      }
    },
  );

  it("is never approved, and always rejected, when the pattern leaves no character free", () => {
    // One free character is not enough: the value may hold it.
    for (const text of [EVERY_PRIVATE_USE, EVERY_PRIVATE_USE.slice(1)]) {
      const pattern = `${text}\\\\*`;
      expect(decides("approve", pattern, `${text}\\a`)).toBe("propagate");
      expect(decides("reject", pattern, `${text}\\a`)).toBe("reject");
    }
    const twoFree = EVERY_PRIVATE_USE.slice(2);
    expect(decides("approve", `${twoFree}\\\\*`, `${twoFree}\\a`)).toBe("approve");
    expect(decides("approve", `${twoFree}\\\\*`, `${twoFree}\ue000a`)).toBe("propagate");
  });

  it("still matches a pattern written the same as the value", () => {
    expect(approves("\\\\server\\share", "\\\\server\\share")).toBe(true);
  });
});

describe("<home> dir patterns", () => {
  const read = (dir: string) => ({
    effect: "std::read",
    message: "m",
    data: { dir, filename: "x" },
    origin: "std::fs",
  });
  const policy = {
    "std::read": [{ match: { dir: "<home>/.claude/skills/**" }, action: "approve" as const }],
  };

  function withHome<T>(value: string, body: () => T): T {
    const previous = process.env.HOME;
    process.env.HOME = value;
    try {
      return body();
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  }

  it("expands to the injected home", () => {
    expect(expandHomeDir("<home>/.claude/skills/**", () => "/Users/a")).toBe(
      "/Users/a/.claude/skills/**",
    );
  });

  it("escapes glob characters in the resolved home", () => {
    expect(expandHomeDir("<home>/.claude/skills/**", () => "/opt/v*1")).toBe(
      "/opt/v\\*1/.claude/skills/**",
    );
  });

  it("matches reads under the home's skills folder and nothing else in the home", () => {
    const base = mkdtempSync(path.join(tmpdir(), "policy-user-home-"));
    try {
      const home = realpathSync(base);
      withHome(home, () => {
        expect(checkPolicy(policy, read(`${home}/.claude/skills/review-pr`)).type).toBe("approve");
        expect(checkPolicy(policy, read(`${home}/other`)).type).toBe("propagate");
        expect(checkPolicy(policy, read(home)).type).toBe("propagate");
      });
    } finally {
      safeDeleteDirectoryWithin(tmpdir(), base);
    }
  });
});

describe("dot folders", () => {
  const dirs = {
    cwd: "/Users/me/perry",
    home: "/Users/me",
    agentHome: "/Users/me/.agency-agent",
    agencyInstallDir: null,
  };
  const fileAsk = (effect: string, dir: string) => ({
    effect,
    message: "",
    data: { dir },
    origin: "",
  });
  const decide = (policy: Policy, interrupt: ReturnType<typeof fileAsk>, at = dirs) =>
    checkPolicyWith(policy, interrupt, at).type;
  const home = { ...dirs, cwd: "/Users/me" };

  it("a . rule reaches a dot folder under the run's folder", () => {
    const policy: Policy = { "std::write": [{ match: { dir: "{.,./**}" }, action: "approve" }] };
    expect(decide(policy, fileAsk("std::write", "/Users/me/perry/.worktrees/x/src"))).toBe(
      "approve",
    );
  });

  it("an absolute rule reaches a dot folder and its contents, and not its siblings", () => {
    const policy: Policy = {
      "std::read": [{ match: { dir: "{/p/.w,/p/.w/**}" }, action: "approve" }],
    };
    expect(decide(policy, fileAsk("std::read", "/p/.w/a/.build/x"))).toBe("approve");
    expect(decide(policy, fileAsk("std::read", "/p/.wx/a"))).toBe("propagate");
  });

  it("a reject rule reaches a dot folder", () => {
    const policy: Policy = { "std::read": [{ match: { dir: "/p/**" }, action: "reject" }] };
    expect(decide(policy, fileAsk("std::read", "/p/.cache/x"))).toBe("reject");
  });

  it("a . rule in a run started in the home folder skips dot folders", () => {
    const policy: Policy = { "std::read": [{ match: { dir: "{.,./**}" }, action: "approve" }] };
    expect(decide(policy, fileAsk("std::read", "/Users/me/.ssh"), home)).toBe("propagate");
    expect(decide(policy, fileAsk("std::read", "/Users/me/code/a"), home)).toBe("approve");
  });

  it("a . rule in a run started above the home folder skips dot folders", () => {
    const policy: Policy = { "std::read": [{ match: { dir: "{.,./**}" }, action: "approve" }] };
    const above = { ...dirs, cwd: "/Users" };
    expect(decide(policy, fileAsk("std::read", "/Users/me/.ssh"), above)).toBe("propagate");
  });

  it("an absolute rule has no home exception", () => {
    const policy: Policy = { "std::read": [{ match: { dir: "/Users/me/**" }, action: "approve" }] };
    expect(decide(policy, fileAsk("std::read", "/Users/me/.ssh"), home)).toBe("approve");
  });

  // Read raw, `./**` would lose its `./` and become `**`, which matches
  // every absolute path. A pattern that names `.` is left to the `.` branch.
  it("a ./** rule in a run started in the home folder does not reach ~/.ssh", () => {
    const policy: Policy = { "std::read": [{ match: { dir: "./**" }, action: "approve" }] };
    expect(decide(policy, fileAsk("std::read", "/Users/me/.ssh/x"), home)).toBe("propagate");
  });

  it("a ./** rule covers the run's folder and nothing outside it", () => {
    const policy: Policy = { "std::read": [{ match: { dir: "./**" }, action: "approve" }] };
    const proj = { ...dirs, cwd: "/Users/me/proj" };
    expect(decide(policy, fileAsk("std::read", "/Users/me/.ssh/x"), proj)).toBe("propagate");
    expect(decide(policy, fileAsk("std::read", "/etc"), proj)).toBe("propagate");
    expect(decide(policy, fileAsk("std::read", "/Users/me/proj/src/a"), proj)).toBe("approve");
  });

  it("a rule that mixes . with a placeholder keeps the placeholder's alternative", () => {
    const policy: Policy = {
      "std::read": [{ match: { dir: "{./secrets/**,<home>/.ssh/**}" }, action: "reject" }],
    };
    expect(decide(policy, fileAsk("std::read", "/Users/me/.ssh/id"))).toBe("reject");
    expect(decide(policy, fileAsk("std::read", "/Users/me/perry/secrets/k"))).toBe("reject");
    expect(decide(policy, fileAsk("std::read", "/Users/me/perry/src/a"))).toBe("propagate");
  });

  it("a ./sub/** rule still covers that folder of the run's folder", () => {
    const policy: Policy = { "std::read": [{ match: { dir: "./sub/**" }, action: "approve" }] };
    expect(decide(policy, fileAsk("std::read", "/Users/me/perry/sub/a"))).toBe("approve");
    expect(decide(policy, fileAsk("std::read", "/Users/me/perry/other/a"))).toBe("propagate");
  });

  it("an old rule with matchDotFolders: false still loads, and matches dot folders", () => {
    const policy = {
      "std::read": [{ match: { dir: "/p/**" }, action: "approve", matchDotFolders: false }],
    };
    expect(validatePolicy(policy).success).toBe(true);
    expect(decide(policy as Policy, fileAsk("std::read", "/p/.cache"))).toBe("approve");
  });

  it("a list item glob matches a dot-led argument", () => {
    const policy: Policy = {
      "std::exec": [{ match: { command: "cat", args: ["*"] }, action: "approve" }],
    };
    const exec = {
      effect: "std::exec",
      message: "",
      origin: "",
      data: { command: "cat", args: [".env"] },
    };
    expect(checkPolicyWith(policy, exec, dirs).type).toBe("approve");
  });
});

describe("a reject rule and a value that is a glob", () => {
  const read = (filename: string) => ({
    effect: "std::read",
    message: "",
    origin: "",
    data: { dir: "/proj/config", filename },
  });
  const holed = (action: "reject" | "propagate" | "approve", filename: string): Policy => ({
    "std::read": [
      { match: { dir: "/proj/config", filename }, action },
      { match: { dir: "/proj/config" }, action: "approve" },
    ],
  });
  const decide = (policy: Policy, filename: string) => checkPolicy(policy, read(filename)).type;

  it("matches a value that, as a glob, names the rule's file", () => {
    expect(decide(holed("reject", "secrets.json"), "*.json")).toBe("reject");
  });

  it("does not match a glob that cannot name the rule's file", () => {
    expect(decide(holed("reject", "secrets.json"), "*.ts")).toBe("approve");
  });

  it("does not match a plain value that names another file", () => {
    expect(decide(holed("reject", "secrets.json"), "notes.json")).toBe("approve");
  });

  it("does not let `*` name a file that starts with a dot", () => {
    expect(decide(holed("reject", ".env"), "*")).toBe("approve");
  });

  it("leaves an approve rule as it was", () => {
    const settings: Policy = {
      "std::read": [{ match: { filename: "settings.json" }, action: "approve" }],
    };
    expect(decide(settings, "*.json")).toBe("propagate");
    const json: Policy = { "std::read": [{ match: { filename: "*.json" }, action: "approve" }] };
    expect(decide(json, "*.json")).toBe("approve");
  });

  it("applies to a propagate rule too", () => {
    expect(decide(holed("propagate", "secrets.json"), "*.json")).toBe("propagate");
  });

  it("does not read a list value as a glob", () => {
    const policy: Policy = {
      "std::exec": [
        { match: { args: "secrets.json" }, action: "reject" },
        { match: { command: "cat" }, action: "approve" },
      ],
    };
    const intr = {
      effect: "std::exec",
      message: "",
      origin: "",
      data: { command: "cat", args: ["*.json"] },
    };
    expect(checkPolicy(policy, intr).type).toBe("approve");
  });

  it("reads the value as a bash glob, without picomatch's wider syntax", () => {
    const policy = holed("reject", "secrets.json");
    expect(decide(policy, "!notes.md")).toBe("approve");
    expect(decide(policy, "{a,secrets}.json")).toBe("approve");
    expect(decide(policy, "(a|secrets).json")).toBe("approve");
    expect(decide(policy, "x".repeat(70000))).toBe("approve");
  });

  it("matches a value whose bracket holds a character class", () => {
    expect(decide(holed("reject", "secrets.json"), "[[:alpha:]]ecrets.json")).toBe("reject");
  });

  it("reads a value of any length as a glob", () => {
    const longBracket = "*.jso[" + "n".repeat(70000) + "]";
    expect(decide(holed("reject", "secrets.json"), longBracket)).toBe("reject");
  });

  it("decides quickly on a value built to make a matcher backtrack", () => {
    const policy = holed("propagate", "{policy.json,session-policy.json}");
    expect(decide(policy, "*?".repeat(14) + "Z")).toBe("approve");
  });

  it("does not reject a `!` command a reject rule has nothing to do with", () => {
    const policy: Policy = { "std::bash": [{ match: { command: "*rm -rf*" }, action: "reject" }] };
    const intr = {
      effect: "std::bash",
      message: "",
      origin: "",
      data: { command: "! grep -q TODO notes.md && echo none" },
    };
    expect(checkPolicy(policy, intr).type).toBe("propagate");
  });
});

describe("list fields", () => {
  const exec = (args: unknown) => ({
    effect: "std::exec",
    message: "",
    origin: "",
    data: { command: "pnpm", args },
  });
  const rule = (args: string | string[]): Policy => ({
    "std::exec": [{ match: { command: "pnpm", args }, action: "approve" }],
  });
  const decide = (args: string | string[], value: unknown) =>
    checkPolicy(rule(args), exec(value)).type;

  it("matches a list pattern by position", () => {
    expect(decide(["run", "build"], ["run", "build"])).toBe("approve");
    expect(decide(["run", "build"], ["run", "build", "-w"])).toBe("propagate");
    expect(decide(["run", "build"], ["run"])).toBe("propagate");
  });

  it("reads a last `**` as any items after it, or none", () => {
    expect(decide(["run", "**"], ["run"])).toBe("approve");
    expect(decide(["run", "**"], ["run", "a", "b/c"])).toBe("approve");
    expect(decide(["run", "**"], ["test"])).toBe("propagate");
  });

  it("reads `**` away from the last place as an ordinary glob for one item", () => {
    expect(decide(["**", "build"], ["run", "build"])).toBe("approve");
    expect(decide(["**", "build"], ["a", "b", "build"])).toBe("propagate");
  });

  it("matches an escaped star, and an escaped `**`, only as themselves", () => {
    expect(decide([escapeGlob("*")], ["anything"])).toBe("propagate");
    expect(decide([escapeGlob("*")], ["*"])).toBe("approve");
    expect(decide([escapeGlob("**")], ["a", "b"])).toBe("propagate");
  });

  it("reads a string pattern against a list as every item matching", () => {
    expect(decide("src/**", ["src/a.ts", "src/b/c.ts"])).toBe("approve");
    expect(decide("src/**", ["src/a.ts", "lib/b.ts"])).toBe("propagate");
  });

  it("does not match an empty list with a string pattern", () => {
    // `git add --all` raises with an empty `paths`; a rule for `src/**`
    // must not approve it.
    expect(decide("src/**", [])).toBe("propagate");
  });

  it("never matches the shapes that do not fit", () => {
    expect(decide(["run"], "run")).toBe("propagate");
    expect(decide(["run"], undefined)).toBe("propagate");
    expect(decide("*", [{ a: 1 }])).toBe("propagate");
    expect(decide("*", { a: 1 })).toBe("propagate");
  });

  it("compares items as written, a leading ./ included, in both directions", () => {
    expect(decide(["x"], ["./x"])).toBe("propagate");
    expect(decide([escapeGlob("./x")], ["x"])).toBe("propagate");
    expect(decide([escapeGlob("./x")], ["./x"])).toBe("approve");
  });

  it("no longer compares a list as its comma-joined text", () => {
    expect(decide("a,b", ["a", "b"])).toBe("propagate");
  });

  it("is accepted by validatePolicy as a list of strings, and refused with a number", () => {
    expect(validatePolicy(rule(["run", "**"])).success).toBe(true);
    expect(
      validatePolicy({ e: [{ match: { args: ["run", 1] }, action: "approve" }] }).success,
    ).toBe(false);
  });

  it("refuses a pattern longer than the limit picomatch accepts", () => {
    const long = "a".repeat(MAX_PATTERN_LENGTH + 1);
    const asString = validatePolicy(rule(long));
    const asItem = validatePolicy(rule(["run", long]));
    expect(asString.success).toBe(false);
    expect(asItem.success).toBe(false);
    expect(asString.error).toContain(String(MAX_PATTERN_LENGTH));
    expect(validatePolicy(rule("a".repeat(MAX_PATTERN_LENGTH))).success).toBe(true);
  });
});

describe("`.` in every path field", () => {
  const dirs = {
    cwd: "/work/app",
    agentHome: "/home/me/.agency-agent",
    home: "/home/me",
    agencyInstallDir: null,
  };
  const check = (policy: Policy, effect: string, data: Record<string, unknown>) =>
    checkPolicyWith(policy, { effect, message: "m", data, origin: "std::fs" }, dirs).type;
  const scoped = (effect: string, fields: string[]): Policy => ({
    [effect]: [
      {
        match: Object.fromEntries(fields.map((field) => [field, "{.,./**}"])),
        action: "approve" as const,
      },
    ],
  });

  it("reads . as the run's folder in target, src, dest and cwd", () => {
    expect(
      check(scoped("std::remove", ["target"]), "std::remove", { target: "/work/app/a.txt" }),
    ).toBe("approve");
    expect(
      check(scoped("std::move", ["src", "dest"]), "std::move", {
        src: "/work/app/a",
        dest: "/work/app/b",
      }),
    ).toBe("approve");
    expect(
      check(scoped("std::git::commit", ["cwd"]), "std::git::commit", { cwd: "/work/app" }),
    ).toBe("approve");
    expect(
      check(scoped("std::remove", ["target"]), "std::remove", { target: "/work/other/a.txt" }),
    ).toBe("propagate");
  });

  it("a hand-written reject on target ./secrets/** now rejects removes there", () => {
    const policy: Policy = {
      "std::remove": [{ match: { target: "./secrets/**" }, action: "reject" as const }],
    };
    expect(check(policy, "std::remove", { target: "/work/app/secrets/key.pem" })).toBe("reject");
    expect(check(policy, "std::remove", { target: "/work/app/src/a.ts" })).toBe("propagate");
  });
});

describe("rules for other agents", () => {
  const dirs = {
    cwd: "/work/app",
    agentHome: "/h/.agency-agent",
    home: "/h",
    agencyInstallDir: null,
  };
  const hawkAddress = "http://mini.tailnet.ts.net:8700";
  const hawk: InterruptSource = {
    address: hawkAddress,
    groups: ["workers", "daytona"],
    connection: "conn-1",
    name: "Hawk",
    via: [],
  };
  const relayed: InterruptSource = {
    address: null,
    groups: [],
    connection: null,
    name: "Hawk",
    via: [],
  };

  type Raised = Parameters<typeof checkPolicyExplicit>[1];

  function bash(command: string, from?: InterruptSource): Raised {
    return {
      effect: "std::bash",
      message: "Run this?",
      data: { command },
      origin: "std::shell",
      ...(from === undefined ? {} : { from }),
    };
  }

  function decided(policy: Policy, interrupt: Raised): string | null {
    return checkPolicyExplicit(policy, interrupt, dirs)?.type ?? null;
  }

  it("names the three keys", () => {
    expect(FROM_KEYS).toEqual(["from.address", "from.group", "from.connection"]);
  });

  it("a rule with no from key is for the program's own code only", () => {
    const policy: Policy = { "std::bash": [{ action: "approve" }] };
    expect(decided(policy, bash("ls"))).toBe("approve");
    expect(decided(policy, bash("ls", hawk))).toBeNull();
    expect(decided(policy, bash("ls", relayed))).toBeNull();
    const scoped: Policy = { "std::bash": [{ match: { command: "ls" }, action: "approve" }] };
    expect(decided(scoped, bash("ls"))).toBe("approve");
    expect(decided(scoped, bash("ls", hawk))).toBeNull();
  });

  it("an empty match is a rule with no from key", () => {
    const policy: Policy = { "std::bash": [{ match: {}, action: "reject" }] };
    expect(decided(policy, bash("ls"))).toBe("reject");
    expect(decided(policy, bash("ls", hawk))).toBeNull();
  });

  it("an approve-all policy approves nothing of another agent's", () => {
    const policy: Policy = { "*": [{ action: "approve" }] };
    expect(decided(policy, bash("ls"))).toBe("approve");
    expect(decided(policy, bash("ls", hawk))).toBeNull();
    expect(checkPolicyWith(policy, bash("ls", hawk), dirs)).toEqual({ type: "propagate" });
  });

  it("a reject rule with no from key does not reject another agent's interrupt", () => {
    const policy: Policy = { "*": [{ action: "reject" }] };
    expect(decided(policy, bash("ls", hawk))).toBeNull();
  });

  it("a rule with a from key never matches the program's own interrupt", () => {
    for (const key of FROM_KEYS) {
      const policy: Policy = { "std::bash": [{ match: { [key]: "*" }, action: "approve" }] };
      expect(decided(policy, bash("ls"))).toBeNull();
    }
  });

  it("from.group matches when any one group matches", () => {
    const policy: Policy = {
      "std::bash": [{ match: { "from.group": "daytona" }, action: "approve" }],
    };
    expect(decided(policy, bash("ls", hawk))).toBe("approve");
    expect(decided(policy, bash("ls", { ...hawk, groups: ["workers"] }))).toBeNull();
    expect(decided(policy, bash("ls", { ...hawk, groups: [] }))).toBeNull();
  });

  it("from.group is a glob, and a list pattern never matches", () => {
    const glob: Policy = { "std::bash": [{ match: { "from.group": "day*" }, action: "approve" }] };
    expect(decided(glob, bash("ls", hawk))).toBe("approve");
    const any: Policy = { "std::bash": [{ match: { "from.group": "*" }, action: "approve" }] };
    expect(decided(any, bash("ls", { ...hawk, groups: [] }))).toBeNull();
    const list: Policy = {
      "std::bash": [{ match: { "from.group": ["workers", "daytona"] }, action: "approve" }],
    };
    expect(decided(list, bash("ls", hawk))).toBeNull();
  });

  it("from.connection: * matches any agent this program connected to", () => {
    const policy: Policy = {
      "std::bash": [{ match: { "from.connection": "*" }, action: "approve" }],
    };
    expect(decided(policy, bash("ls", hawk))).toBe("approve");
    expect(decided(policy, bash("ls", { ...hawk, connection: "conn-2" }))).toBe("approve");
    expect(decided(policy, bash("ls"))).toBeNull();
    expect(decided(policy, bash("ls", relayed))).toBeNull();
  });

  it("from.connection matches one connection", () => {
    const policy: Policy = {
      "std::bash": [{ match: { "from.connection": "conn-1" }, action: "approve" }],
    };
    expect(decided(policy, bash("ls", hawk))).toBe("approve");
    expect(decided(policy, bash("ls", { ...hawk, connection: "conn-2" }))).toBeNull();
  });

  it("from.address is a glob and never matches a null address", () => {
    const exact: Policy = {
      "std::bash": [{ match: { "from.address": escapeGlob(hawkAddress) }, action: "approve" }],
    };
    expect(decided(exact, bash("ls", hawk))).toBe("approve");
    expect(
      decided(exact, bash("ls", { ...hawk, address: "http://fridge.ts.net:8700" })),
    ).toBeNull();
    const glob: Policy = {
      "std::bash": [{ match: { "from.address": "http://*.tailnet.ts.net:*" }, action: "approve" }],
    };
    expect(decided(glob, bash("ls", hawk))).toBe("approve");
    const any: Policy = { "std::bash": [{ match: { "from.address": "**" }, action: "approve" }] };
    expect(decided(any, bash("ls", hawk))).toBe("approve");
    expect(decided(any, bash("ls", relayed))).toBeNull();
    // A `*` does not cross a `/`. "Any agent" is `from.connection: "*"`.
    const star: Policy = { "std::bash": [{ match: { "from.address": "*" }, action: "approve" }] };
    expect(decided(star, bash("ls", hawk))).toBeNull();
  });

  it("a from key and a data key must both match", () => {
    const policy: Policy = {
      "std::bash": [
        { match: { "from.group": "daytona", command: "git status*" }, action: "approve" },
      ],
    };
    expect(decided(policy, bash("git status -s", hawk))).toBe("approve");
    expect(decided(policy, bash("rm -rf /", hawk))).toBeNull();
    expect(decided(policy, bash("git status", { ...hawk, groups: ["workers"] }))).toBeNull();
    expect(decided(policy, bash("git status"))).toBeNull();
  });

  it("two from keys must both match", () => {
    const policy: Policy = {
      "std::bash": [
        { match: { "from.group": "daytona", "from.connection": "conn-9" }, action: "approve" },
      ],
    };
    expect(decided(policy, bash("ls", hawk))).toBeNull();
    expect(decided(policy, bash("ls", { ...hawk, connection: "conn-9" }))).toBe("approve");
  });

  it("the agent's name is never matched", () => {
    const policy: Policy = { "std::bash": [{ match: { "from.name": "*" }, action: "approve" }] };
    expect(decided(policy, bash("ls", hawk))).toBeNull();
    expect(decided(policy, bash("ls"))).toBeNull();
    const withKey: Policy = {
      "std::bash": [{ match: { "from.connection": "*", "from.name": "Hawk" }, action: "approve" }],
    };
    expect(decided(withKey, bash("ls", hawk))).toBeNull();
  });

  it("data named like a from key is never read for one", () => {
    const policy: Policy = {
      "std::bash": [{ match: { "from.group": "daytona" }, action: "approve" }],
    };
    const spoofed: Raised = {
      ...bash("ls"),
      data: { command: "ls", "from.group": "daytona", "from.name": "x" },
    };
    expect(decided(policy, spoofed)).toBeNull();
    expect(decided(policy, { ...spoofed, from: { ...hawk, groups: [] } })).toBeNull();
    const byName: Policy = { "std::bash": [{ match: { "from.name": "x" }, action: "approve" }] };
    expect(decided(byName, spoofed)).toBeNull();
    expect(decided(byName, { ...spoofed, from: hawk })).toBeNull();
  });

  it("the rules of the guide's example each decide their own interrupts", () => {
    const policy: Policy = {
      "std::bash": [
        { match: { "from.group": "daytona" }, action: "approve" },
        { match: { "from.address": "http://fridge.tailnet.ts.net:8700" }, action: "reject" },
        { match: { "from.connection": "*", command: "git status*" }, action: "approve" },
        { match: { command: "git status*" }, action: "approve" },
      ],
    };
    const fridge = { ...hawk, groups: [], address: "http://fridge.tailnet.ts.net:8700" };
    const other = { ...hawk, groups: [], address: "http://other.tailnet.ts.net:8700" };
    expect(decided(policy, bash("rm x", hawk))).toBe("approve");
    expect(decided(policy, bash("git status", fridge))).toBe("reject");
    expect(decided(policy, bash("git status", other))).toBe("approve");
    expect(decided(policy, bash("rm x", other))).toBeNull();
    expect(decided(policy, bash("git status"))).toBe("approve");
    expect(decided(policy, bash("rm x"))).toBeNull();
  });

  // Why the keys are in `match` and not in a field of their own: an Agency
  // from before these keys reads the same policy file. Its schema keeps
  // `match` whole and drops a field it does not know, and its matcher reads
  // every key of `match` from the interrupt's data. So it reads a rule for
  // another agent as a rule that matches nothing, where a separate `from`
  // field would have been dropped and the rule read as one for everything.
  it("an Agency from before these keys reads such a rule as matching nothing", () => {
    const written = {
      "std::bash": [{ match: { "from.group": "daytona" }, action: "approve", from: "dropped" }],
    };
    const parsed = PolicySchema.parse(written);
    expect(parsed["std::bash"][0]).toEqual({
      match: { "from.group": "daytona" },
      action: "approve",
    });
    // The older matcher: every key of `match` is looked up in the data.
    const local = bash("ls");
    const olderMatch = Object.keys(parsed["std::bash"][0].match ?? {}).every(
      (key) => (local.data as Record<string, unknown>)[key] !== undefined,
    );
    expect(olderMatch).toBe(false);
    // Today's matcher agrees for the program's own interrupt.
    expect(checkPolicyExplicit(parsed, local, dirs)).toBeNull();
  });

  it("validatePolicy accepts the keys as ordinary keys of match", () => {
    expect(
      validatePolicy({
        "std::bash": [{ match: { "from.connection": "*", command: "ls" }, action: "approve" }],
      }),
    ).toEqual({ success: true });
  });
});
