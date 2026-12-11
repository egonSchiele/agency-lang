// End to end: `agency listen <file>`, reached over real HTTP. Each
// server is stopped through the handle the test started it with, and has
// a deadline of its own.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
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
const REJECT_PERRY = JSON.stringify({
  "std::incomingConnection": [{ match: { name: "perry" }, action: "reject" }],
});

describe.skipIf(!existsSync(CLI))("agency listen (end-to-end)", () => {
  let home: Throwaway;
  let fixture: Throwaway;
  let started: StartedCli[] = [];

  function serve(args: string[], offering: string = OFFERING): StartedCli {
    home = throwawayHome();
    fixture = fixtureFolder(".agency-serve-agent-", {
      "offering.agency": offering,
      "policy.json": POLICY,
      "keys.json": KEYS,
      "reject-perry.json": REJECT_PERRY,
    });
    const cli = startCli(fixture.dir, ["listen", "offering.agency", ...args], {
      AGENCY_HOME: home.dir,
    });
    started.push(cli);
    onTestFailed(() => console.log(`agency listen wrote:\n${cli.output()}`));
    return cli;
  }

  /** The address the server printed once it was listening. */
  async function addressOf(cli: StartedCli): Promise<string> {
    const line = /Agent server listening on (http:\/\/\S+)/;
    await waitFor(() => line.test(cli.output()), START_MS, "the listening line");
    return line.exec(cli.output())![1];
  }

  /** The entry `agency listen` wrote in the list of agents, or null. */
  function entryOf(name: string): { key: string; description: string } | null {
    const file = path.join(home.dir, "agents", `${name}.json`);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  }

  /** The entry, once it is there. The server prints its listening line
   *  before it writes the entry, so a test that reads the entry straight
   *  after `addressOf` can find none. */
  async function writtenEntry(name: string): Promise<{ key: string; description: string }> {
    await waitFor(() => entryOf(name) !== null, START_MS, `the list entry of ${name}`);
    return entryOf(name)!;
  }

  /** The status of a Connect as `name` with `key`. */
  async function connectStatus(address: string, name: string, key: string): Promise<number> {
    const connected = await fetch(`${address}/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, key }),
    });
    return connected.status;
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

  // Skipped: fails now and then in CI. ADI-403 is to fix it and turn it back on.
  it.skip(
    "adds itself to the list of agents, and lets in a caller with the list key",
    async () => {
      const cli = serve(["--port", "0", "--description", "Greets people."]);
      const address = await addressOf(cli);
      const entry = await writtenEntry("offering");
      expect(entry.description).toBe("Greets people.");
      expect(await connectStatus(address, "perry", entry.key)).toBe(200);
      expect(await connectStatus(address, "perry", "not-the-key")).toBe(403);
    },
    TEST_MS,
  );

  it(
    "still rejects a name its policy rejects, when it sends the list key",
    async () => {
      const cli = serve(["--port", "0", "--name", "bmo", "--policy", "reject-perry.json"]);
      const address = await addressOf(cli);
      const key = (await writtenEntry("bmo")).key;
      expect(await connectStatus(address, "perry", key)).toBe(403);
      expect(await connectStatus(address, "finn", key)).toBe(200);
    },
    TEST_MS,
  );

  // Skipped: fails now and then in CI. ADI-403 is to fix it and turn it back on.
  it.skip(
    "refuses the list key for a name that has a key in --keys",
    async () => {
      const cli = serve(["--port", "0", "--policy", "policy.json", "--keys", "keys.json"]);
      const address = await addressOf(cli);
      const listKey = (await writtenEntry("offering")).key;
      expect(await connectStatus(address, "perry", listKey)).toBe(403);
      expect(await connectStatus(address, "perry", "perry-key")).toBe(200);
    },
    TEST_MS,
  );

  it(
    "is in no list with --no-list, and refuses a caller the policy does not approve",
    async () => {
      const cli = serve(["--port", "0", "--no-list"]);
      const address = await addressOf(cli);
      expect(existsSync(path.join(home.dir, "agents"))).toBe(false);
      expect(await connectStatus(address, "perry", "any-key")).toBe(403);
    },
    TEST_MS,
  );

  it(
    "is in no list when it listens on another address",
    async () => {
      const cli = serve([
        "--port",
        "0",
        "--host",
        "0.0.0.0",
        "--allowed-host",
        "bmo.example",
        "--policy",
        "policy.json",
      ]);
      await addressOf(cli);
      expect(existsSync(path.join(home.dir, "agents"))).toBe(false);
    },
    TEST_MS,
  );
});
