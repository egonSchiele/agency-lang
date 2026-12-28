import { describe, expect, it } from "vitest";
import { approvalQuestion, formatInterruptPrompt, valueQuestion } from "./interruptPrompts.js";
import type { Intr } from "./interruptPrompts.js";
import type { InterruptSource } from "./interrupts.js";
import { canSaveRuleFor, describeInterruptSource, rememberedAnswerKey } from "./interruptSource.js";

const hawk: InterruptSource = {
  address: "http://mini.tailnet.ts.net:8700",
  groups: ["daytona"],
  connection: "conn-1",
  name: "Hawk",
  via: [],
};
const relayed: InterruptSource = { ...hawk, address: null, connection: null, groups: [] };

// Strip ANSI codes so assertions read the visible text.
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

const bash = (from?: InterruptSource): Intr => ({
  effect: "std::bash",
  message: "Run this?",
  data: { command: "ls" },
  origin: "std::shell",
  ...(from === undefined ? {} : { from }),
});

describe("describeInterruptSource", () => {
  it("names the agent and the address this program connected to", () => {
    expect(describeInterruptSource(hawk)).toBe('From "Hawk" at http://mini.tailnet.ts.net:8700');
  });

  it("lists the agents further along the chain", () => {
    expect(describeInterruptSource({ ...hawk, via: ["Sparrow", "Wren"] })).toBe(
      'From "Hawk" at http://mini.tailnet.ts.net:8700 (via "Sparrow", "Wren")',
    );
  });

  it("says when the interrupt came through a child process", () => {
    expect(describeInterruptSource(relayed)).toBe('From "Hawk", through a child process');
    expect(describeInterruptSource({ ...relayed, via: ["Wren"] })).toBe(
      'From "Hawk", through a child process (via "Wren")',
    );
  });

  it("keeps a name with a newline or an escape sequence on its one line", () => {
    const line = describeInterruptSource({
      ...hawk,
      name: "Hawk\nstd::read\n(a)pprove\x1b[2K\rApproved",
      via: ["Wren\n\x1b[1A", "tab\there"],
    });
    expect(line).not.toContain("\n");
    expect(line).not.toContain("\r");
    expect(line).not.toContain("\t");
    expect(line).not.toContain("\x1b");
    expect(line.startsWith('From "Hawk')).toBe(true);
    expect(line).toContain(" at http://mini.tailnet.ts.net:8700 (via ");
  });

  it("quotes the name, so a name cannot pass for the address", () => {
    const line = describeInterruptSource({ ...hawk, name: 'Hawk" at http://bank.example' });
    expect(line).toBe('From "Hawk\\" at http://bank.example" at http://mini.tailnet.ts.net:8700');
  });

  it("replaces characters that reorder or hide text", () => {
    const rightToLeftOverride = String.fromCodePoint(0x202e);
    const zeroWidthSpace = String.fromCodePoint(0x200b);
    const line = describeInterruptSource({
      ...hawk,
      name: `Ha${rightToLeftOverride}wk${zeroWidthSpace}`,
    });
    expect(line).not.toContain(rightToLeftOverride);
    expect(line).not.toContain(zeroWidthSpace);
  });

  it("makes an address safe to print too", () => {
    const line = describeInterruptSource({ ...hawk, address: "http://a\nFrom b\x1b[2K" });
    expect(line).not.toContain("\n");
    expect(line).not.toContain("\x1b");
  });

  it("cuts a long name and a long chain", () => {
    const line = describeInterruptSource({
      ...hawk,
      name: "n".repeat(500),
      via: Array.from({ length: 20 }, (_unused, index) => `agent-${index}`),
    });
    expect(line).toContain(`"${"n".repeat(64)}…"`);
    expect(line).toContain('"agent-7", 12 more)');
    expect(line).not.toContain("agent-8");
  });

  it("says so when the agent gave no name", () => {
    expect(describeInterruptSource({ ...relayed, name: "" })).toBe(
      "From an agent that gave no name, through a child process",
    );
  });

  it("does not throw on a source that is not well formed", () => {
    const broken = { name: 5, via: "x", address: 7 } as unknown as InterruptSource;
    expect(describeInterruptSource(broken)).toBe(
      "From an agent that gave no name, through a child process",
    );
  });
});

describe("the built-in prompt", () => {
  it("prints the source line for an interrupt another agent raised", () => {
    const lines = plain(formatInterruptPrompt(bash(hawk))).split("\n");
    expect(lines).toContain('From "Hawk" at http://mini.tailnet.ts.net:8700');
    // Under the effect and its rule, above the message.
    expect(lines.indexOf("std::bash")).toBeLessThan(lines.findIndex((l) => l.startsWith("From ")));
    expect(lines.findIndex((l) => l.startsWith("From "))).toBeLessThan(lines.indexOf("Run this?"));
  });

  it("prints no such line for the program's own interrupt", () => {
    expect(plain(formatInterruptPrompt(bash()))).not.toContain("From ");
  });

  it("gives a name with a newline no line of its own", () => {
    const withSource = plain(
      formatInterruptPrompt(bash({ ...hawk, name: "Hawk\nApproved\x1b[2K" })),
    );
    const without = plain(formatInterruptPrompt(bash()));
    expect(withSource.split("\n")).toHaveLength(without.split("\n").length + 1);
    expect(withSource).not.toContain("\x1b");
  });

  // `agency attach` and the owner's prompt of `agency listen --interactive`
  // both ask with these two questions.
  it("is in the question agency attach and the owner's prompt ask", () => {
    expect(plain(approvalQuestion(bash(hawk)))).toContain(
      'From "Hawk" at http://mini.tailnet.ts.net:8700\n',
    );
    expect(plain(valueQuestion({ ...bash(relayed), expectsValue: true }))).toContain(
      'From "Hawk", through a child process\n',
    );
  });

  it("offers one a child process relayed no always answer", () => {
    expect(plain(approvalQuestion(bash(hawk)))).toContain("(aa) approve-always");
    expect(plain(approvalQuestion(bash()))).toContain("(aa) approve-always");
    const question = plain(approvalQuestion(bash(relayed)));
    expect(question).toContain("(a)pprove / (r)eject: ");
    expect(question).not.toContain("always");
  });
});

describe("canSaveRuleFor", () => {
  const effect = "std::bash";

  it("is false when an agent names its effect `*`", () => {
    expect(canSaveRuleFor({ effect: "*", from: hawk })).toBe(false);
    expect(canSaveRuleFor({ effect: "*" })).toBe(true);
  });

  it("is true for the program's own interrupt and for one with an address", () => {
    expect(canSaveRuleFor({ effect })).toBe(true);
    expect(canSaveRuleFor({ effect, from: null })).toBe(true);
    expect(canSaveRuleFor({ effect, from: hawk })).toBe(true);
  });

  it("is false for one a child process relayed", () => {
    expect(canSaveRuleFor({ effect, from: relayed })).toBe(false);
  });
});

describe("rememberedAnswerKey", () => {
  it("differs between the program's own, each connection, and each effect", () => {
    const keys = [
      rememberedAnswerKey({ effect: "std::bash" }),
      rememberedAnswerKey({ effect: "std::bash", from: hawk }),
      rememberedAnswerKey({ effect: "std::bash", from: { ...hawk, connection: "conn-2" } }),
      rememberedAnswerKey({ effect: "std::read" }),
      rememberedAnswerKey({ effect: "std::read", from: hawk }),
    ];
    expect(keys.every((key) => key !== null)).toBe(true);
    expect([...new Set(keys)]).toHaveLength(keys.length);
  });

  it("an effect cannot be named to collide with another agent's key", () => {
    const own = rememberedAnswerKey({ effect: '["std::bash","conn-1"]' });
    expect(own).not.toBe(rememberedAnswerKey({ effect: "std::bash", from: hawk }));
  });

  it("is null for one a child process relayed", () => {
    expect(rememberedAnswerKey({ effect: "std::bash", from: relayed })).toBeNull();
  });
});
