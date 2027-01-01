import { describe, expect, it } from "vitest";
import type { Run } from "./asyncContext.js";
import { __registerSecretsRestore, __restoreRegisteredSecrets } from "./crossModuleInitRegistry.js";

describe("__restoreRegisteredSecrets", () => {
  it("reads the files in the order it is given, not the order they registered in", async () => {
    const read: string[] = [];
    // Registered in the opposite order to the one the first run declared.
    __registerSecretsRestore("order-test/second.agency", async () => {
      read.push("second");
    });
    __registerSecretsRestore("order-test/first.agency", async () => {
      read.push("first");
    });
    await __restoreRegisteredSecrets({} as Run, [
      "order-test/first.agency",
      "order-test/second.agency",
    ]);
    expect(read).toEqual(["first", "second"]);
  });

  it("passes over a file that is not loaded, and one that was not asked for", async () => {
    const read: string[] = [];
    __registerSecretsRestore("order-test/loaded.agency", async () => {
      read.push("loaded");
    });
    __registerSecretsRestore("order-test/not-asked.agency", async () => {
      read.push("not asked");
    });
    await __restoreRegisteredSecrets({} as Run, [
      "order-test/not-loaded.agency",
      "order-test/loaded.agency",
    ]);
    expect(read).toEqual(["loaded"]);
  });
});
