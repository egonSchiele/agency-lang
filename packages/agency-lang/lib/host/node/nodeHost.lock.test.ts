import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { nodeHost } from "./nodeHost.js";
import { safeDeleteDirectoryWithin } from "../../utils.js";

// Every compiled program makes a host of its own, and an app can serve two
// programs in one process. They write one disk, so a lock on a path has to
// hold across all of them.

let work: string;

beforeEach(() => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agency-host-lock-")));
});

afterEach(() => {
  safeDeleteDirectoryWithin(os.tmpdir(), work);
});

describe("withLock across hosts", () => {
  it("makes two hosts in one process take turns on one path", async () => {
    const first = nodeHost();
    const second = nodeHost();
    const order: string[] = [];
    const slow = first.files.withLock(await first.files.root(work), "shared", async () => {
      order.push("first start");
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("first end");
    });
    const fast = second.files.withLock(await second.files.root(work), "shared", async () => {
      order.push("second");
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["first start", "first end", "second"]);
  });

  it("does not make two paths wait for each other", async () => {
    const host = nodeHost();
    const root = await host.files.root(work);
    const order: string[] = [];
    const slow = host.files.withLock(root, "one", async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("one");
    });
    const fast = host.files.withLock(root, "two", async () => {
      order.push("two");
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["two", "one"]);
  });
});
