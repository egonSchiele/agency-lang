import { describe, it, expect } from "vitest";
import { memoryHost } from "@/host/memoryHost.js";
import type { HostFunctions } from "@/host/host.js";
import { abortHostCalls, answerHostMessage, type HostCallSession } from "./childHostCalls.js";
import type { IpcHostResultMessage } from "./ipcChild.js";

function sessionOn(functions: HostFunctions): HostCallSession {
  return { ctx: { host: memoryHost({ functions }) }, hostCalls: {}, settled: false };
}

/** A host function that ends only when its signal aborts, and says so. */
function waitsForAbort(ended: string[]): HostFunctions {
  return {
    wait: {
      run: (_args, call) =>
        new Promise((_resolve, reject) => {
          call.signal.addEventListener("abort", () => {
            ended.push("aborted");
            reject(new Error("the wait was aborted"));
          });
        }),
    },
  };
}

const callOf = (name: string, requestId: string) =>
  ({ type: "hostCall", requestId, name, args: { path: "/tmp/chart.png" } }) as const;

describe("answering a child's host call", () => {
  it("replies with what the function returned", async () => {
    const session = sessionOn({ displayImage: { run: ({ path }) => `shown ${path}` } });
    const replies: IpcHostResultMessage[] = [];
    await answerHostMessage(session, callOf("displayImage", "r1"), (reply) => replies.push(reply));
    expect(replies).toEqual([
      { type: "hostResult", requestId: "r1", value: "shown /tmp/chart.png" },
    ]);
    expect(session.hostCalls).toEqual({});
  });

  it("replies with the error text when the function throws", async () => {
    const session = sessionOn({
      displayImage: {
        run: () => {
          throw new Error("no window is open");
        },
      },
    });
    const replies: IpcHostResultMessage[] = [];
    await answerHostMessage(session, callOf("displayImage", "r1"), (reply) => replies.push(reply));
    expect(replies).toEqual([{ type: "hostResult", requestId: "r1", error: "no window is open" }]);
  });

  it("refuses a name the host does not provide", async () => {
    const replies: IpcHostResultMessage[] = [];
    await answerHostMessage(sessionOn({}), callOf("displayImage", "r1"), (reply) =>
      replies.push(reply),
    );
    expect(replies[0].error).toContain("needs the host function displayImage");
  });

  it("aborts one call when the child cancels it", async () => {
    const ended: string[] = [];
    const session = sessionOn(waitsForAbort(ended));
    const replies: IpcHostResultMessage[] = [];
    const answered = answerHostMessage(session, callOf("wait", "r1"), (reply) =>
      replies.push(reply),
    );
    await answerHostMessage(session, { type: "hostCancel", requestId: "r1" }, () => {});
    await answered;
    expect(ended).toEqual(["aborted"]);
    expect(replies[0].error).toBe("the wait was aborted");
  });

  it("aborts every call when the child ends, and sends no reply", async () => {
    const ended: string[] = [];
    const session = sessionOn(waitsForAbort(ended));
    const replies: IpcHostResultMessage[] = [];
    const first = answerHostMessage(session, callOf("wait", "r1"), (reply) => replies.push(reply));
    const second = answerHostMessage(session, callOf("wait", "r2"), (reply) => replies.push(reply));
    session.settled = true;
    abortHostCalls(session.hostCalls);
    await Promise.all([first, second]);
    expect(ended).toEqual(["aborted", "aborted"]);
    expect(replies).toEqual([]);
  });
});
