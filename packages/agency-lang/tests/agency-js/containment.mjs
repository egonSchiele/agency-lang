// Runs an agency-js test's child programs in the macOS sandbox when
// CONTAIN_CHILDREN=1, so one test covers both ways. The Mac CI job sets it
// (.github/workflows/sandbox-mac.yml). See "A child in the host's sandbox"
// in docs/dev/runtime/subprocess-ipc.md.
import { realpathSync } from "fs";

export const contained = process.env.CONTAIN_CHILDREN === "1";

/** A sandbox that reads nothing but `readable` and writes only in
 *  `writable`, as a host that runs someone else's code would make one. */
export function tightSandbox({ readable = [], writable = [], ...rest } = {}) {
  return {
    writable: writable.map((dir) => realpathSync(dir)),
    protected: [],
    pinned: [],
    unreadable: ["/"],
    readable: [process.cwd(), ...readable, ...writable].map((dir) => realpathSync(dir)),
    hidden: [],
    environment: {},
    ...rest,
  };
}

/** What `nodeHost` is given on top of a test's own options. */
export function containedHost(options = {}) {
  return contained ? { sandbox: tightSandbox(options) } : {};
}

/** A run's `hostConfig`, with containment added when it is on. */
export function containedConfig(config = {}) {
  if (!contained) return config;
  return { ...config, sandbox: { ...config.sandbox, containChildren: true } };
}
