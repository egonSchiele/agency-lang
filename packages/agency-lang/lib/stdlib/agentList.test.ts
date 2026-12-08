import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeHost } from "../host/node/nodeHost.js";
import { safeDeleteDirectoryWithin } from "../utils.js";
import { liveListEntries, otherAgents } from "./agentList.js";

/** A process id that no process has. */
const GONE_PID = 2 ** 22 + 12345;

describe("reading the list of agents through the host", () => {
  let home: string;
  const savedHome = process.env.AGENCY_HOME;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(process.cwd(), ".agency-tmp-agent-list-"));
    process.env.AGENCY_HOME = home;
  });

  afterEach(() => {
    process.env.AGENCY_HOME = savedHome;
    expect(safeDeleteDirectoryWithin(process.cwd(), home).success).toBe(true);
  });

  const agents = () => path.join(home, "agents");

  function write(name: string, fields: Record<string, unknown> = {}): void {
    const entry = {
      name,
      description: `The ${name} program.`,
      port: 8701,
      pid: process.ppid,
      folder: `/code/${name}`,
      key: `${name}-key`,
      ...fields,
    };
    fs.writeFileSync(path.join(agents(), `${name}.json`), JSON.stringify(entry), { mode: 0o600 });
  }

  it("is empty when there is no list, and never makes the folder", async () => {
    expect(await otherAgents(nodeHost())).toEqual([]);
    expect(fs.existsSync(agents())).toBe(false);
  });

  it("lists the other programs, without their keys and without the reader's own", async () => {
    fs.mkdirSync(agents(), { mode: 0o700 });
    write("bmo");
    write("mine", { pid: process.pid });
    expect(await otherAgents(nodeHost())).toEqual([
      { name: "bmo", description: "The bmo program.", folder: "/code/bmo" },
    ]);
  });

  it("cleans the description and the folder it reads", async () => {
    fs.mkdirSync(agents(), { mode: 0o700 });
    write("bmo", { description: "BMO\n\x1b[2J  here", folder: "/code/\nbmo\x07" });
    expect(await otherAgents(nodeHost())).toEqual([
      { name: "bmo", description: "BMO \uFFFD[2J here", folder: "/code/ bmo\uFFFD" },
    ]);
  });

  it("drops and removes the entry of a process that has gone", async () => {
    fs.mkdirSync(agents(), { mode: 0o700 });
    write("old", { pid: GONE_PID });
    write("bmo");
    expect((await liveListEntries(nodeHost())).map((each) => each.name)).toEqual(["bmo"]);
    expect(fs.existsSync(path.join(agents(), "old.json"))).toBe(false);
  });

  it("skips a file that is not an entry, and one that names another program", async () => {
    fs.mkdirSync(agents(), { mode: 0o700 });
    fs.writeFileSync(path.join(agents(), "errors.log"), "an error");
    fs.writeFileSync(path.join(agents(), "broken.json"), "{ not json");
    // bmo.json, holding an entry named billing.
    write("bmo", { name: "billing" });
    expect(await liveListEntries(nodeHost())).toEqual([]);
  });

  it("reads nothing from a folder other users can read", async () => {
    fs.mkdirSync(agents(), { mode: 0o700 });
    write("bmo");
    fs.chmodSync(agents(), 0o755);
    expect(await liveListEntries(nodeHost())).toEqual([]);
  });
});
