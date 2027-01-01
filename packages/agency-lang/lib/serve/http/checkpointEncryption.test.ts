import { expect, it } from "vitest";
import * as fs from "node:fs";
import path from "node:path";
import { compile } from "../../compiler/defaultSession.js";
import { memoryHost } from "../../host/memoryHost.js";
import { safeDeleteDirectoryWithin } from "../../utils.js";
import { createLogger } from "../../logger.js";
import { createServeHandler } from "../createServeHandler.js";
import type { RouteResult } from "./adapter.js";

const source = `effect test::gate { step: number }

def act(step: number): Result<string> {
  raise test::gate("act?", { step: step })
  return success("acted")
}

def outer(intr) {
  if (intr.data.step == 3) {
    return reject("outer refused")
  }
  return pass()
}

node main() {
  const token = "test-credential"
  handle {
    const first = act(1)
    const second = act(2)
    const third = act(3) with approve
  } with outer
  if (isFailure(third)) {
    return third.error
  }
  return "should not run"
}
`;

function paused(result: RouteResult) {
  expect(result.interrupted, JSON.stringify(result.body)).toBe(true);
  expect(JSON.stringify(result)).not.toContain("test-credential");
  const { interrupts, state } = JSON.parse(JSON.stringify(result.body)).value;
  expect(JSON.parse(state)).toEqual(interrupts);
  expect(interrupts[0].checkpoint.encryptedCheckpoint).toBeDefined();
  return { interrupts, responses: [{ type: "approve" }] };
}

it("isolates concurrent hosts and preserves the outer handler across two encrypted resumes", async () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".agency-encrypted-http-"));
  try {
    const program = path.join(dir, "main.agency");
    fs.writeFileSync(program, source);
    compile({}, program);
    const logged: string[] = [];
    const handler = await createServeHandler(path.join(dir, "main.js"), {
      logger: { ...createLogger("error"), error: (message) => logged.push(message) },
      moduleId: program,
      exportedNodeNames: ["main"],
      version: "1",
    });
    const hosts = ["ab", "cd"].map((pair) => ({
      host: memoryHost({ variables: { AGENCY_CHECKPOINT_ENCRYPTION_KEY: pair.repeat(32) } }),
    }));
    const [first, other] = await Promise.all(
      hosts.map((options) => handler("POST", "/node/main", {}, options).then(paused)),
    );
    const resume = (body: unknown) => handler("POST", "/resume", body, hosts[0]);
    expect((await resume(other)).status).toBe(400);
    expect(logged).toEqual([expect.stringContaining("Unable to decrypt checkpoint")]);
    const item = first.interrupts[0];
    for (const checkpoint of [undefined, { stack: {} }, other.interrupts[0].checkpoint]) {
      const inconsistent = { ...item, interruptId: "another", checkpoint, checkpointId: 1 };
      const refused = await resume({
        interrupts: [item, inconsistent],
        responses: [...first.responses, ...first.responses],
      });
      expect(refused.status).toBe(400);
    }
    const next = paused(await resume(first));
    const done = await resume(next);
    expect(done.body).toEqual({ success: true, value: expect.stringContaining("outer refused") });
  } finally {
    expect(safeDeleteDirectoryWithin(process.cwd(), dir).success).toBe(true);
  }
});
