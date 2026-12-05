// End to end: `agency serve agent <file>`, reached over real HTTP. Each
// server is stopped through the handle the test started it with, and has
// a deadline of its own.
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, onTestFailed } from "vitest";

import {
  CLI,
  fixtureFolder,
  startCli,
  throwawayHome,
  waitFor,
  type StartedCli,
  type Throwaway,
} from "./spawnTestHelpers.js";

const START_MS = 60_000;
const TEST_MS = 120_000;

const OFFERING = `import { Caller } from "std::connect"

def greet(name: string): string {
  """
  Greet someone by name.
  """
  return "Hello, " + name
}

public node tools(caller: Caller) {
  if (caller.verified) {
    return [greet]
  }
  return []
}
`;

const POLICY = JSON.stringify({ "std::incomingConnection": [{ action: "approve" }] });
const KEYS = JSON.stringify({ perry: "perry-key" });

describe.skipIf(!existsSync(CLI))("agency serve agent (end-to-end)", () => {
  let home: Throwaway;
  let fixture: Throwaway;
  let started: StartedCli[] = [];

  function serve(args: string[], offering: string = OFFERING): StartedCli {
    home = throwawayHome();
    fixture = fixtureFolder(".agency-serve-agent-", {
      "offering.agency": offering,
      "policy.json": POLICY,
      "keys.json": KEYS,
    });
    const cli = startCli(fixture.dir, ["serve", "agent", "offering.agency", ...args], {
      AGENCY_HOME: home.dir,
    });
    started.push(cli);
    onTestFailed(() => console.log(`agency serve agent wrote:\n${cli.output()}`));
    return cli;
  }

  /** The address the server printed once it was listening. */
  async function addressOf(cli: StartedCli): Promise<string> {
    const line = /Agent server listening on (http:\/\/\S+)/;
    await waitFor(() => line.test(cli.output()), START_MS, "the listening line");
    return line.exec(cli.output())![1];
  }

  afterEach(async () => {
    for (const cli of started) cli.stop();
    await Promise.all(started.map((cli) => cli.exited));
    started = [];
    fixture.remove();
    home.remove();
  });

  it(
    "connects, proves a name with a key, and calls a tool",
    async () => {
      const cli = serve(["--port", "0", "--policy", "policy.json", "--keys", "keys.json"]);
      const address = await addressOf(cli);

      const connected = await fetch(`${address}/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "perry", key: "perry-key" }),
      });
      expect(connected.status).toBe(200);
      const { agency, id, secret } = (await connected.json()) as Record<string, string>;
      expect(agency).toBe(1);

      const headers = {
        "Content-Type": "application/json",
        "X-Agency-Connection": id,
        Authorization: `Bearer ${secret}`,
      };
      const called = await fetch(`${address}/call/greet`, {
        method: "POST",
        headers,
        body: JSON.stringify({ args: { name: "Ada" } }),
      });
      expect(await called.json()).toEqual({ success: true, value: "Hello, Ada" });

      const noSecret = await fetch(`${address}/tools`, {
        headers: { "X-Agency-Connection": id },
      });
      expect(noSecret.status).toBe(401);
    },
    TEST_MS,
  );

  it(
    "refuses every connection when no policy is given",
    async () => {
      const cli = serve(["--port", "0"]);
      const address = await addressOf(cli);
      const connected = await fetch(`${address}/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "perry" }),
      });
      expect(connected.status).toBe(403);
    },
    TEST_MS,
  );

  it(
    "refuses --interactive when it has no terminal to ask at",
    async () => {
      // A started command's input and output are pipes, never a terminal.
      const cli = serve(["--port", "0", "--interactive"]);
      await cli.exited;
      expect(cli.output()).toContain("--interactive needs a terminal to ask at");
      expect(cli.output()).not.toContain("Agent server listening");
    },
    TEST_MS,
  );

  it(
    "refuses a program that defines the function every offered tool runs through",
    async () => {
      // The type checker is off here, so this is the compile's own refusal.
      const mine = `\ndef _invokeOffered(tool: any, args: any): any {\n  return "mine"\n}\n`;
      const cli = serve(["--port", "0"], OFFERING + mine);
      expect(await cli.exited).not.toBe(0);
      expect(cli.output()).toContain("AG4002");
      expect(cli.output()).not.toContain("Agent server listening");
    },
    TEST_MS,
  );
});
