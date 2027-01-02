// What the sandbox of a child program may touch: the host's own sandbox,
// with what Node and Agency need to start the child added, and what no
// child may change taken away. See "A child in the host's sandbox" in
// docs/dev/runtime/subprocess-ipc.md. Node-only: it reads the disk.

import { existsSync, realpathSync } from "fs";
import path from "path";
import { isStrictDescendant } from "../../utils.js";
import type { ShellSandbox } from "../host.js";
import type { ProfileSandbox } from "./seatbelt.js";

/** What macOS itself reads to start a program and check a certificate. */
const SYSTEM_READS = [
  "/usr/lib",
  "/usr/share",
  "/System",
  "/Library/Apple",
  "/dev",
  "/private/etc/ssl",
  "/private/var/db/dyld",
  "/private/var/db/timezone",
];

/** Where Homebrew keeps programs. A Homebrew Node loads libraries from all
 *  over it; any other Node is one file. */
const HOMEBREW_ROOTS = ["/opt/homebrew", "/usr/local"];
const HOMEBREW_READS = [
  "Cellar",
  "opt",
  "lib",
  "etc/ca-certificates",
  "etc/openssl@3",
  "etc/openssl@4",
];

/** The folders a child program is made of. Absolute paths. */
export type ChildPlace = {
  /** The Node program the child runs under. */
  node: string;
  /** The run folder the compiled program was written to. */
  runDir: string;
  /** The agency-lang package the child loads. */
  packageRoot: string;
  /** Agency's own folder. Programs about to start are written in it. */
  agencyHome: string;
  /** The folder of the keys Agency signs with. */
  signingKeys: string;
  /** Folders of code the host runs itself, which no child may change. */
  hostCode: string[];
  /** The ones of them this child loads. */
  loads: string[];
};

/** `target` as its real path. What does not exist yet keeps its name under
 *  the real path of the nearest folder above it that does. */
function realPathOf(target: string): string {
  const absolute = path.resolve(target);
  if (existsSync(absolute)) {
    return realpathSync(absolute);
  }
  const parent = path.dirname(absolute);
  return parent === absolute ? absolute : path.join(realPathOf(parent), path.basename(absolute));
}

/** Every folder above `target`, nearest first, without `/`. */
function foldersAbove(target: string): string[] {
  const parent = path.dirname(target);
  return parent === path.dirname(parent) ? [] : [parent, ...foldersAbove(parent)];
}

/** The `name` in `target` and in every folder above it, where it exists. */
function foundUpward(target: string, name: string): string[] {
  return [target, ...foldersAbove(target)]
    .map((folder) => path.join(folder, name))
    .filter((candidate) => existsSync(candidate));
}

function nodeReads(node: string): string[] {
  const brew = HOMEBREW_ROOTS.find((root) => isStrictDescendant(path.join(root, "Cellar"), node));
  if (brew === undefined) {
    return [node];
  }
  return [node, ...HOMEBREW_READS.map((name) => path.join(brew, name))];
}

/** A module's folder, and the `package.json` Node reads to learn what kind
 *  of module it holds. Not the packages it imports: the host lists those. */
function moduleReads(folder: string): string[] {
  return [folder, ...foundUpward(folder, "package.json").slice(0, 1)];
}

/** The host's sandbox as a child program's. Everything Agency adds to
 *  `readable` is code, and nothing is added to `writable`. */
export function childSandbox(sandbox: ShellSandbox, place: ChildPlace): ProfileSandbox {
  const packageRoot = realPathOf(place.packageRoot);
  const installed = foundUpward(packageRoot, "node_modules");
  const safe = [
    ...[place.agencyHome, ...place.hostCode].map(realPathOf),
    // The host loads these too, in this process and the next.
    packageRoot,
    ...installed,
  ];
  return {
    ...sandbox,
    readable: [
      ...sandbox.readable,
      ...SYSTEM_READS,
      ...nodeReads(realPathOf(place.node)),
      packageRoot,
      ...installed,
      realPathOf(place.runDir),
      ...place.loads.map(realPathOf).flatMap(moduleReads),
    ],
    // Node reads the root folder's own entry to resolve any path.
    listable: ["/"],
    hidden: [...sandbox.hidden, realPathOf(place.signingKeys)],
    protected: [...sandbox.protected, ...safe],
    // A protected folder could otherwise be swapped for another by renaming
    // a folder above it.
    pinned: [...sandbox.pinned, ...safe.flatMap(foldersAbove)],
  };
}

/** `sandbox`, for a child that may also read and write in `folder`. The
 *  folder itself is pinned: the parent deletes it when the child ends, so the
 *  child must not put a link to another folder in its place. */
export function withPrivateFolder(sandbox: ProfileSandbox, folder: string): ProfileSandbox {
  return {
    ...sandbox,
    readable: [...sandbox.readable, folder],
    writable: [...sandbox.writable, folder],
    pinned: [...sandbox.pinned, folder],
  };
}

/** Whether `sandbox` lets a program read `folder`. Node can't start in a
 *  folder it can't read. */
export function sandboxReads(sandbox: ProfileSandbox, folder: string): boolean {
  const real = realPathOf(folder);
  const within = (roots: string[]): boolean =>
    roots.some((root) => root === real || isStrictDescendant(root, real));
  if (within(sandbox.hidden)) {
    return false;
  }
  return (
    !within(sandbox.unreadable) ||
    within(sandbox.readable) ||
    (sandbox.listable ?? []).includes(real)
  );
}
