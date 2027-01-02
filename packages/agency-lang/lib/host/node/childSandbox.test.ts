// The folders a contained child program gets on top of its host's sandbox.
// What the sandbox then stops is tested on a real one, in
// tests/agency-js-mac/contained-children.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShellSandbox } from "../host.js";
import { childSandbox, sandboxReads, type ChildPlace } from "./childSandbox.js";
import { seatbeltProfile } from "./seatbelt.js";

const hostSandbox: ShellSandbox = {
  writable: ["/work"],
  protected: ["/work/locked"],
  pinned: [],
  unreadable: ["/"],
  readable: ["/work"],
  hidden: ["/work/token"],
  environment: {},
};

let root: string;
let place: ChildPlace;
beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "child-sandbox-")));
  for (const folder of [
    "home/keys",
    "home/tmp/run-1",
    "app/node_modules/agency-lang",
    "pack/dist",
  ]) {
    mkdirSync(path.join(root, folder), { recursive: true });
  }
  writeFileSync(path.join(root, "pack/package.json"), "{}");
  place = {
    node: process.execPath,
    runDir: path.join(root, "home/tmp/run-1"),
    packageRoot: path.join(root, "app/node_modules/agency-lang"),
    agencyHome: path.join(root, "home"),
    signingKeys: path.join(root, "home/keys"),
    hostCode: [path.join(root, "pack/src"), path.join(root, "pack/dist")],
    loads: [path.join(root, "pack/dist")],
  };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("childSandbox", () => {
  it("adds code to read, and nothing to write", () => {
    const sandbox = childSandbox(hostSandbox, place);
    expect(sandbox.writable).toEqual(["/work"]);
    expect(sandbox.readable).toEqual(
      expect.arrayContaining([
        "/work",
        realpathSync(process.execPath),
        place.runDir,
        place.packageRoot,
        path.join(root, "app/node_modules"),
        path.join(root, "pack/dist"),
        path.join(root, "pack/package.json"),
      ]),
    );
    // The host's own code is not the child's to read unless it loads it.
    expect(sandbox.readable).not.toContain(path.join(root, "pack/src"));
    expect(sandbox.readable).not.toContain(place.agencyHome);
  });

  it("hides the signing keys, and protects Agency, its home and the host's code", () => {
    const sandbox = childSandbox({ ...hostSandbox, writable: [root] }, place);
    expect(sandbox.hidden).toEqual(["/work/token", place.signingKeys]);
    expect(sandbox.protected).toEqual([
      "/work/locked",
      place.agencyHome,
      ...place.hostCode,
      place.packageRoot,
      path.join(root, "app/node_modules"),
    ]);
    // Or the folder above could be renamed, and another put in its place.
    expect(sandbox.pinned).toContain(path.join(root, "pack"));
  });

  it("writes the denials after what they take away from", () => {
    const { profile } = seatbeltProfile(childSandbox(hostSandbox, place));
    const at = (rule: string): number => profile.indexOf(rule);
    expect(at('(allow file-read* (subpath (param "READABLE_0')).toBeLessThan(
      at('(deny file-read* (subpath (param "HIDDEN_0'),
    );
    expect(at('(allow file-write* (subpath (param "WRITABLE_0')).toBeLessThan(
      at('(deny file-write* (literal (param "PROTECTED_0'),
    );
  });
});

describe("sandboxReads", () => {
  it.each([
    ["/work", true],
    ["/work/deep/inside", true],
    ["/work/token", false],
    ["/elsewhere", false],
    ["/", true],
  ])("%s: %s", (folder, expected) => {
    expect(sandboxReads({ ...hostSandbox, listable: ["/"] }, folder)).toBe(expected);
  });

  it("reads everything when nothing is unreadable", () => {
    expect(sandboxReads({ ...hostSandbox, unreadable: [] }, "/elsewhere")).toBe(true);
  });
});
