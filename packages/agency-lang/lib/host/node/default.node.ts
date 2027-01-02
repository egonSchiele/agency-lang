// The host a RuntimeContext gets when its caller passed none, on Node.
//
// The runtime imports this file as "#default-host", an entry in the
// "imports" field of package.json that resolves here by default and to
// default.browser.ts when a bundler builds for the browser. It is the one
// place that reads the environment variables the test runner uses to ask
// for a double of part of the host.

import { appendFileSync, readFileSync } from "fs";
import { FakeClock } from "../../runtime/clock.js";
import {
  CAPABILITY_LOG_SETTING,
  formatCapabilityLogLine,
  type CapabilityLogEntry,
} from "../../runtime/capabilityLog.js";
import { fetchMock } from "../../runtime/fetchMock.js";
import { nodeHost, type NodeHostOptions } from "./nodeHost.js";
import type { Capability, Host, HostNetwork, ShellSandbox } from "../host.js";

let mockNetwork: HostNetwork | null | undefined;

/** The network part that answers from the fetch mocks when
 *  AGENCY_FETCH_MOCKS_FILE names a file, read once per process, or null
 *  when it does not. The runner writes the resolved mocks (returnFile
 *  bodies already inlined) to a temp file and passes its path — a file,
 *  not an inline env value, so a large response body cannot blow the exec
 *  arg/env size limit (ARG_MAX). Independent of AGENCY_LLM_MOCKS — a test
 *  may mock the network while using a real LLM, or vice versa. */
function fetchMockNetwork(): HostNetwork | null {
  if (mockNetwork === undefined) {
    const mocksFile = process.env.AGENCY_FETCH_MOCKS_FILE;
    mockNetwork = mocksFile
      ? { fetch: fetchMock(JSON.parse(readFileSync(mocksFile, "utf-8"))) }
      : null;
  }
  return mockNetwork;
}

/** What the host that started this process may do, for a process that is a
 *  `run()` child. */
export type HostLimits = {
  capabilities?: Capability[];
  sandbox?: ShellSandbox | null;
  /** Whether this process was started in `sandbox`. */
  insideSandbox?: boolean;
};

let limits: HostLimits = {};

/**
 * Hold every default host this process builds from now on to `next`. The
 * child process of a `run()` calls it once, before it loads the program, so
 * the program's host can do no more than its parent's. See "What a child
 * inherits" in docs/dev/runtime/subprocess-ipc.md.
 */
export function limitDefaultHost(next: HostLimits): void {
  limits = next;
}

export function defaultHost(): Host {
  const options: NodeHostOptions = {};
  if (limits.capabilities !== undefined) {
    options.capabilities = limits.capabilities;
  }
  if (limits.sandbox != null) {
    options.sandbox = limits.sandbox;
    options.insideSandbox = limits.insideSandbox;
    // The parent found that this computer can apply it. Asking again could
    // answer no for a passing reason, and the commands would then run
    // outside the sandbox. This way they fail instead.
    options.sandboxProbe = () => true;
  }
  // Require exactly "1", not any truthy string. AGENCY_FAKE_CLOCK=0 must
  // disable, not enable — a non-empty "0" is truthy and would surprise. The
  // test runner sets the variable per test case (see lib/cli/util.ts).
  if (process.env.AGENCY_FAKE_CLOCK === "1") {
    options.clock = new FakeClock();
  }
  const network = fetchMockNetwork();
  if (network !== null) {
    options.network = network;
  }
  // `agency test --check-capabilities` names a file here. Every capability
  // function the host runs, and every function or node that starts or ends,
  // appends a line to it (lib/runtime/capabilityLog.ts). Read once, here:
  // a program that changes the variable later changes nothing.
  const capabilityLog = process.env[CAPABILITY_LOG_SETTING];
  if (capabilityLog) {
    const write = (entry: CapabilityLogEntry) =>
      appendFileSync(capabilityLog, formatCapabilityLogLine(entry) + "\n");
    options.onUse = (functionName, capability) => write({ kind: "use", functionName, capability });
    options.onCallable = write;
  }
  return nodeHost(options);
}
